/*
FNXC:MemoryTestInstrument 2026-12-14-22:21 (RUFU-1349):
The symptom verification, at the real handler seam. The original defect: POST /api/memory/test carried
no key distinguishing "semantic disabled by the 2-token gate" from "semantic enabled and running", and
no key stating the pre-merge lane sizes — so every measurement had to be reconstructed from
`docker logs stash-backend-1`, and two of those reconstructions were wrong (RUFU-1313's single-token
query read as the semantic-ON leg; RUFU-1337's empty log window read as a broken instrument).

Every case calls the captured handler directly (no server, no port); the "remote populated" case
serves Stash-shaped answers from a throwaway loopback server on a random port, and the "remote
unreachable" case uses the loopback discard address. No test reaches a real Stash server.
*/
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";
import {
  StashMemoryBackend,
  getStashVectorLaneState,
  stashProjectIdentityFor,
} from "@fusion/core";
import { registerSettingsMemoryRoutes } from "../register-settings-memory-routes.js";

const roots: string[] = [];
let fakeStash: Server | null = null;

function rootWithMemory(content: string): string {
  const rootDir = mkdtempSync(join(tmpdir(), "fusion-memory-instrument-"));
  roots.push(rootDir);
  mkdirSync(join(rootDir, ".fusion/memory"), { recursive: true });
  writeFileSync(join(rootDir, ".fusion/memory/MEMORY.md"), content, "utf8");
  return rootDir;
}

function setup(settings: Record<string, unknown>, rootDir: string) {
  const handlers = new Map<string, (req: { body?: Record<string, unknown> }, res: { json: (v: unknown) => void }) => Promise<void>>();
  const router = {
    get: vi.fn((path: string, handler: never) => handlers.set(path, handler as never)),
    post: vi.fn((path: string, handler: never) => handlers.set(path, handler as never)),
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
  return handlers.get("/memory/test")!;
}

async function callTest(handler: ReturnType<typeof setup>, query: string): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> = {};
  await handler({ body: { query } }, {
    json: (value: unknown) => {
      payload = value as Record<string, unknown>;
    },
  });
  return payload;
}

/** Throwaway Stash-shaped responder: answers by route family from the given row providers. */
async function startFakeStash(opts: {
  semantic: (path: string) => unknown;
  keyword: (path: string) => unknown;
}): Promise<string> {
  fakeStash = createServer((req, res) => {
    const path = req.url ?? "";
    const body = path.includes("semantic-search") ? opts.semantic(path) : opts.keyword(path);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => fakeStash!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(fakeStash.address() as AddressInfo).port}`;
}

/*
No diagnostics reset between cases: every case gets a fresh temp root, so each (server, project)
pair the vector-lane record is keyed by is one nothing else recorded — the same reasoning
register-settings-memory-stash-scope.test.ts states. The fake server URL is random per case and the
unreachable address never arms the negative capability cache (semantic is never attempted against it),
so no case can inherit another's verdict.
*/

afterEach(async () => {
  if (fakeStash) {
    await new Promise<void>((resolve) => fakeStash!.close(() => resolve()));
    fakeStash = null;
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("POST /memory/test answers what the probe measured (RUFU-1349)", () => {
  it("one-token probe self-labels: stashVectorSearch true, semanticLane reason single-token, lanes reported", async () => {
    const rootDir = rootWithMemory("geda context line\n");
    // Port 9 on loopback refuses instantly: the remote lane contributes nothing, the file lane runs.
    const handler = setup(
      { memoryBackendType: "stash", stashUrl: "http://127.0.0.1:9", stashVectorSearch: true },
      rootDir,
    );
    const payload = await callTest(handler, "geda");

    expect(payload.stashVectorSearch).toBe(true);
    expect(payload.semanticLane).toMatchObject({
      enabled: true,
      attempted: false,
      reason: "single-token",
      rowCount: 0,
      matchedCount: 0,
    });
    expect(payload.lanes).toMatchObject({ remoteCount: 0, fileCount: 1, mergedCount: 1, limit: 5 });
  });

  it("multi-word probe: the semantic lane's matched/dropped counts arrive, and privacy holds", async () => {
    const rootDir = rootWithMemory("geda project line context\n");
    const ownDiscriminator = stashProjectIdentityFor(rootDir).discriminator;
    const url = await startFakeStash({
      // The semantic answer carries ONE row belonging to another project: matched but dropped.
      semantic: () => ({
        results: [
          {
            id: "foreign-1",
            content: "TOP-SECRET other project line",
            session_id: "s-9",
            metadata: { discriminator: "VLLM-deadbeef00" },
          },
        ],
      }),
      keyword: () => ({
        results: [
          { id: "own-1", content: "own keyword line", session_id: "s-1", metadata: { discriminator: ownDiscriminator } },
        ],
      }),
    });
    const handler = setup({ memoryBackendType: "stash", stashUrl: url, stashVectorSearch: true }, rootDir);
    const payload = await callTest(handler, "geda project line");

    expect(payload.stashVectorSearch).toBe(true);
    expect(payload.semanticLane).toMatchObject({
      enabled: true,
      attempted: true,
      reason: "attempted",
      matchedCount: 1,
      ownCount: 0,
      droppedForeignCount: 1,
      droppedUnidentifiedCount: 0,
      rowCount: 0,
    });
    expect(payload.lanes).toMatchObject({ remoteCount: 1, fileCount: 1, mergedCount: 2, limit: 5 });

    /*
    The privacy contract: this payload is reachable without any credential, so the NEW instrument
    fields carry counts, booleans and enum strings only — never the recalled snippet, the other
    project's discriminator, or the configured Stash URL. (`results` keeps its pre-existing snippet
    shape; that is the probe's answer, not the instrument's.)
    */
    const json = JSON.stringify(payload);
    expect(json).not.toContain("TOP-SECRET");
    expect(json).not.toContain("VLLM-deadbeef00");
    expect(json).not.toContain(url);
  });

  it("non-Stash probe: semanticLane is null, never zeros", async () => {
    const rootDir = rootWithMemory("file backend line\n");
    const handler = setup({ memoryBackendType: "file" }, rootDir);
    const payload = await callTest(handler, "line");

    expect(payload.stashVectorSearch).toBe(false);
    expect(payload.semanticLane).toBeNull();
    // The file backend is a one-lane path: the two-lane callback never fires, so lanes stay null.
    expect(payload.lanes).toBeNull();
  });

  it("a record predating the probe is not echoed as this probe's verdict (freshness gate)", async () => {
    const rootDir = rootWithMemory("geda project line\n");
    const url = "http://memory-instrument-stale.test";
    // Seed the record the way a real read does: the backend itself classifies and counts.
    const seeding = new StashMemoryBackend({
      baseUrl: url,
      // A fixed past clock makes the seed's `at` deterministically older than any probe start, so
      // the freshness decision is the gate's, not a same-millisecond race.
      now: () => 1_000,
      vectorSearch: true,
      httpClient: (async (path: string) =>
        path.includes("semantic-search")
          ? { results: [{ id: "own-1", content: "seeded own line", session_id: "s-1", metadata: { discriminator: stashProjectIdentityFor(rootDir).discriminator } }] }
          : { results: [] }) as never,
    });
    await seeding.search(rootDir, { query: "geda project line", limit: 5 });
    expect(seededRecord(url, rootDir)).toMatchObject({ attempted: true, reason: "attempted" });

    /*
    The probe then runs with an UNSENDABLE configured scope: the read choke point refuses before the
    vector gate, so the probe writes NO record and the seeded one survives — exactly the window the
    freshness gate exists for. Echoing it would claim this probe ran semantic when it asked nothing.
    */
    const handler = setup(
      { memoryBackendType: "stash", stashUrl: url, stashVectorSearch: true, stashScopeUserId: "bad\nscope" },
      rootDir,
    );
    const payload = await callTest(handler, "geda project line");
    expect(payload.semanticLane).toBeNull();
  });

  it("the flag is reported exactly as the backend resolves it (strict === true)", async () => {
    const rootDir = rootWithMemory("line\n");
    const stringFlag = setup({ memoryBackendType: "stash", stashUrl: "http://127.0.0.1:9", stashVectorSearch: "true" }, rootDir);
    expect((await callTest(stringFlag, "line")).stashVectorSearch).toBe(false);

    const absent = setup({ memoryBackendType: "stash", stashUrl: "http://127.0.0.1:9" }, rootDir);
    expect((await callTest(absent, "line")).stashVectorSearch).toBe(false);
  });
});

/** Helper: read the seeded record back through the same getter the route uses. */
function seededRecord(url: string, rootDir: string) {
  return getStashVectorLaneState(url, stashProjectIdentityFor(rootDir).discriminator);
}