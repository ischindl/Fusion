/*
FNXC:MemoryIndexTruth 2026-11-24-10:40 (RUFU-927):
The operator surface for a project index that stopped belonging to its workspace. Before this, the memory
status said "qmd is installed" — a true sentence about a binary — while the lane it vouched for was reading
a directory the workspace used to occupy, because the collection NAME derives from the old absolute path and
survives the move. Every project-lane read answered empty and nothing anywhere said why.

These cases drive the real route handler over a scripted `qmd` child and assert three things the operator
cannot reconstruct from anything else: the verdict is carried, BOTH directory paths ride with a drift (a
binding is repaired by naming where it points), and the status is a pure read — no `collection add` may ever
be issued by a page that only reports.
*/
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";
import { qmdMemoryCollectionName } from "@fusion/core";
import { registerSettingsMemoryRoutes } from "../register-settings-memory-routes.js";

const roots: string[] = [];
type Handler = (req: unknown, res: { json: (v: never) => void }) => Promise<void>;

function setup(settings: Record<string, unknown>, rootDir: string) {
  const handlers = new Map<string, Handler>();
  const router = {
    get: vi.fn((path: string, handler: Handler) => handlers.set(path, handler)),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  } as unknown as Router;
  const scopedStore = {
    getSettings: async () => settings,
    getProjectSettings: async () => settings,
    getRootDir: () => rootDir,
  };
  registerSettingsMemoryRoutes(
    {
      router,
      store: scopedStore as never,
      options: { engineManager: { getAllEngines: () => new Map() } } as never,
      runtimeLogger: { warn: vi.fn() } as never,
      getProjectContext: vi.fn(async () => ({ store: scopedStore })),
      rethrowAsApiError: (error: unknown): never => {
        throw error;
      },
    } as never,
    {
      validateModelPresets: () => undefined,
      sanitizeBooleanSetting: () => undefined,
      sanitizeOverlapIgnorePaths: () => undefined,
      discoverDashboardPiExtensions: async () => ({ entries: [] }) as never,
    } as never,
  );
  return handlers;
}

/** Script the `qmd` child the status probe spawns, and record every argv it was asked to run. */
function stubQmd(onCall: (args: string[]) => { stdout?: string; stderr?: string; exitCode?: number }) {
  const calls: string[][] = [];
  vi.doMock("node:child_process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:child_process")>();
    return {
      ...actual,
      spawn: (file: string, args: string[], options: unknown) => {
        const argv = Array.isArray(args) ? args : [];
        calls.push(argv);
        const scripted = onCall(argv);
        const body = [
          `process.stdout.write(${JSON.stringify(scripted.stdout ?? "")});`,
          `process.stderr.write(${JSON.stringify(scripted.stderr ?? "")});`,
          `process.exit(${scripted.exitCode ?? 0});`,
        ].join(" ");
        return actual.spawn(process.execPath, ["-e", body], options as Record<string, unknown>);
      },
    };
  });
  return calls;
}

async function readStatus(handlers: Map<string, Handler>) {
  const handler = handlers.get("/memory/backend");
  expect(handler, "the memory backend status route must be registered").toBeTruthy();
  let payload: Record<string, unknown> = {};
  await handler!({}, {
    json: (value: never) => {
      payload = value as unknown as Record<string, unknown>;
    },
  });
  return payload;
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.resetModules();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("memory backend status reports the qmd index binding", () => {
  it("carries the drift with BOTH directory paths", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-927-route-"));
    roots.push(rootDir);
    mkdirSync(join(rootDir, ".fusion", "memory"), { recursive: true });
    const staleDir = join(rootDir, "..", "old-checkout-location", ".fusion", "memory");
    const calls = stubQmd(() => ({ stdout: `Collection: x\n  Path:     ${staleDir}\n` }));

    const payload = await readStatus(setup({ memoryBackendType: "qmd" }, rootDir));
    const qmdIndex = payload.qmdIndex as Record<string, unknown> | undefined;

    expect(qmdIndex?.verdict).toBe("drifted");
    expect(qmdIndex?.collectionName).toBe(qmdMemoryCollectionName(rootDir));
    // The pair IS the diagnosis; either one alone leaves the operator unable to act.
    expect(qmdIndex?.reportedPath).toBe(staleDir);
    expect(qmdIndex?.memoryDir).toBe(join(rootDir, ".fusion", "memory"));
    // One sentence, operator-readable, core-authored (the route does not paraphrase the measurement).
    expect(String(qmdIndex?.sentence)).toMatch(/Project memory index .* instead of /);
    // Reporting must never mutate: the page may not create or re-register an index.
    expect(calls.map((args) => args.join(" ")).some((line) => line.includes("collection add"))).toBe(false);
    expect(calls.every((args) => !/\b(drop|delete|remove|rename|clear|wipe)\b/i.test(args.join(" ")))).toBe(true);
  });

  it("reports a healthy binding without inventing a repair", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-927-route-"));
    roots.push(rootDir);
    mkdirSync(join(rootDir, ".fusion", "memory"), { recursive: true });
    const calls = stubQmd(() => ({ stdout: `Collection: x\n  Path:     ${join(rootDir, ".fusion", "memory")}\n` }));

    const payload = await readStatus(setup({ memoryBackendType: "qmd" }, rootDir));
    const qmdIndex = payload.qmdIndex as Record<string, unknown> | undefined;

    expect(qmdIndex?.verdict).toBe("bound");
    expect(qmdIndex?.failureCode).toBeUndefined();
    // The route also asks whether qmd is installed; of the COLLECTION commands exactly one ran, and it
    // was the read. A second one would mean the status page repaired what it came to report on.
    const collectionCalls = calls.filter((args) => args.includes("collection"));
    expect(collectionCalls).toHaveLength(1);
    expect(collectionCalls[0].join(" ")).toContain("show");
  });

  it("names an unregistered collection as absent rather than reporting nothing", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "rufu-927-route-"));
    roots.push(rootDir);
    mkdirSync(join(rootDir, ".fusion", "memory"), { recursive: true });
    stubQmd(() => ({ stderr: `Collection not found: ${qmdMemoryCollectionName(rootDir)}`, exitCode: 1 }));

    const payload = await readStatus(setup({ memoryBackendType: "qmd" }, rootDir));
    const qmdIndex = payload.qmdIndex as Record<string, unknown> | undefined;

    expect(qmdIndex?.verdict).toBe("absent");
    expect(qmdIndex?.reportedPath).toBeNull();
    expect(String(qmdIndex?.sentence)).toMatch(/does not exist/);
  });
});
