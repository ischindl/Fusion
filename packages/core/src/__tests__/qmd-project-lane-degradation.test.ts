/**
 * RUFU-927: a project-memory index that did not answer must say so on the way out of the qmd lane.
 *
 * The reported failure this card removes: `searchWithQmd` swallowed every child failure and returned the
 * same `[]` an empty project produces, so the caller's next sentence was "every word token was searched".
 * These tests drive the REAL `QmdMemoryBackend.search` over a mocked `spawn` (the default executor's own
 * primitive — the harness `qmd-search-unref.test.ts` already proves reaches the executor) and assert the
 * verdict that leaves the lane, in the two shapes the operator's card actually showed:
 *  - the index was never queried (the test-environment arm), and
 *  - the index was queried but answers about a DIFFERENT directory (a drifted collection).
 *
 * A drifted collection is the case that must refuse rather than warn: qmd happily searches the workspace
 * that used to live at this path and returns confident, wrong rows.
 *
 * FNXC:MemoryIndexTruth 2026-11-24-07:45 (RUFU-927).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { qmdMemoryCollectionName } from "../memory/memory-backend.js";
import type { MemoryProjectLaneVerdict } from "../memory/memory-surface-truth.js";

const tempDirs: string[] = [];

function useTempRoot(): string {
  const rootDir = mkdtempSync(join(tmpdir(), "rufu-927-lane-"));
  tempDirs.push(rootDir);
  mkdirSync(join(rootDir, ".fusion", "memory"), { recursive: true });
  writeFileSync(
    join(rootDir, ".fusion", "memory", "MEMORY.md"),
    "## Lane fixture\n\nThe project keeps a durable rule about qmd bindings here.\n",
    "utf-8",
  );
  return rootDir;
}

/**
 * Install a fake `qmd` in front of the default executor and script its answers per subcommand.
 * `onCall` receives the argv and returns what the child should print / which exit code it should use.
 */
function stubQmd(onCall: (args: string[]) => { stdout?: string; stderr?: string; exitCode?: number }) {
  vi.resetModules();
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

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("qmd project lane reports the verdict instead of an unexplained empty page", () => {
  it("reports the index was not queried at all, rather than answering 'nothing matched'", async () => {
    // The test-environment arm: the index is never spawned, so `[]` here always meant "not queried".
    const calls = stubQmd(() => ({ stdout: "[]", exitCode: 0 }));
    const { QmdMemoryBackend } = await import("../memory/memory-backend.js");
    const backend = new QmdMemoryBackend();

    let verdict: MemoryProjectLaneVerdict | undefined;
    const results = await backend.search(useTempRoot(), {
      query: "qmd binding",
      limit: 5,
      onProjectLaneDegradation: (v) => {
        verdict = v;
      },
    });

    expect(verdict?.status).toBe("degraded");
    expect(verdict?.code).toBe("index-unverified");
    // The lane still fell back to the durable files, which is the behaviour that stays — only the
    // silence about WHAT answered is removed.
    expect(results.length).toBeGreaterThan(0);
    expect(verdict?.fallbackRowCount).toBe(results.length);
    // The test-environment arm never spawns a child at all.
    expect(calls).toEqual([]);
  });

  it("refuses to serve rows from a collection bound to another directory", async () => {
    vi.stubEnv("FUSION_ENABLE_QMD_REFRESH_IN_TESTS", "1");
    const rootDir = useTempRoot();
    const staleDir = join(rootDir, "..", "moved-away-workspace", ".fusion", "memory");
    stubQmd((args) => {
      if (args[0] === "collection" && args[1] === "show") {
        return { stdout: `Collection: ${qmdMemoryCollectionName(rootDir)}\n  Path:     ${staleDir}\n` };
      }
      // A drifted collection still SEARCHES. These rows are the trap: they are well-formed and belong
      // to a workspace that no longer exists at this path.
      return {
        stdout: JSON.stringify([{ path: ".fusion/memory/MEMORY.md", lineStart: 1, lineEnd: 3, snippet: "stale rule" }]),
      };
    });

    const { QmdMemoryBackend } = await import("../memory/memory-backend.js");
    const backend = new QmdMemoryBackend();

    let verdict: MemoryProjectLaneVerdict | undefined;
    const results = await backend.search(rootDir, {
      query: "qmd binding",
      limit: 5,
      onProjectLaneDegradation: (v) => {
        verdict = v;
      },
    });

    expect(verdict?.code).toBe("collection-drifted");
    expect(verdict?.indexVerdict).toBe("drifted");
    // Both paths travel with the verdict: an operator cannot re-point a binding they cannot name.
    expect(verdict?.memoryDir).toBe(join(rootDir, ".fusion", "memory"));
    expect(verdict?.reportedPath).toBe(staleDir);
    // The drifted rows were NOT served as this project's answer.
    expect(results.every((r) => !r.snippet.includes("stale rule"))).toBe(true);
  });

  it("classifies an exit-0 'Collection not found' printed on stdout as collection-not-found", async () => {
    // Measured qmd 2.9.0 shape: the refusal arrives on STDOUT with EXIT 0, so it surfaces as a JSON
    // parse failure and nothing else — the shape that used to be indistinguishable from an empty index.
    vi.stubEnv("FUSION_ENABLE_QMD_REFRESH_IN_TESTS", "1");
    const rootDir = useTempRoot();
    stubQmd((args) => {
      if (args[0] === "collection" && args[1] === "show") {
        return { stdout: `Collection: ${qmdMemoryCollectionName(rootDir)}\n  Path:     ${join(rootDir, ".fusion", "memory")}\n` };
      }
      return { stdout: `Collection not found: ${qmdMemoryCollectionName(rootDir)}\n`, exitCode: 0 };
    });

    const { QmdMemoryBackend } = await import("../memory/memory-backend.js");
    const backend = new QmdMemoryBackend();

    let verdict: MemoryProjectLaneVerdict | undefined;
    await backend.search(rootDir, {
      query: "qmd binding",
      limit: 5,
      onProjectLaneDegradation: (v) => {
        verdict = v;
      },
    });

    expect(verdict?.code).toBe("collection-not-found");
    // The name travels with the verdict: an absent collection the operator cannot name is not repairable.
    expect(verdict?.collectionName).toBe(qmdMemoryCollectionName(rootDir));
  });

  it("a caller that passes no out-param sees today's results unchanged", async () => {
    vi.stubEnv("FUSION_ENABLE_QMD_REFRESH_IN_TESTS", "1");
    const rootDir = useTempRoot();
    const staleDir = join(rootDir, "..", "moved-away-workspace", ".fusion", "memory");
    stubQmd((args) =>
      args[0] === "collection" && args[1] === "show"
        ? { stdout: `  Path:     ${staleDir}\n` }
        : { stdout: "[]" },
    );

    const { QmdMemoryBackend } = await import("../memory/memory-backend.js");
    const backend = new QmdMemoryBackend();

    // The untouched-caller witness is a COMPARISON, not an emptiness claim: the file lane still answers,
    // and what must not change is the page it hands back whether or not anyone asked for the verdict.
    const withCallback = await backend.search(rootDir, {
      query: "qmd binding",
      limit: 5,
      onProjectLaneDegradation: () => {},
    });
    const withoutCallback = await backend.search(rootDir, { query: "qmd binding", limit: 5 });

    expect(withoutCallback).toEqual(withCallback);
  });
});

// FNXC:MemoryIndexTruth 2026-11-24-10:45 (RUFU-927):
// The status read behind the operator surface is asserted here, not only through the route, because its
// distinguishing property is a COMMAND property rather than a response property: a page that reports must
// not create. A status endpoint that quietly registered the collection it was reporting on would make the
// dashboard responsible for mutating an index an operator was about to inspect — and `collection add`
// cannot be un-run, so the read-only variant has to be a different function and stay one.
describe("getQmdProjectMemoryIndexStatus is a pure read", () => {
  /** Records each argv and answers the collection read with a scripted body. */
  function fakeExecFile(calls: string[][], stdout: string) {
    return async (_cmd: string, args: string[]) => {
      calls.push(args);
      return { stdout, stderr: "" };
    };
  }

  it("asks only the collection read and reports a drift with both paths", async () => {
    const root = useTempRoot();
    const staleDir = join(root, ".fusion", "memory-stale");
    const calls: string[][] = [];

    const { getQmdProjectMemoryIndexStatus } = await import("../memory/memory-backend.js");
    const status = await getQmdProjectMemoryIndexStatus(root, {
      execFileAsync: fakeExecFile(calls, `Collection: x\n  Path:     ${staleDir}\n`) as never,
    });

    expect(status.verdict).toBe("drifted");
    expect(status.reportedPath).toBe(staleDir);
    expect(status.memoryDir).toBe(join(root, ".fusion", "memory"));
    expect(status.sentence).toContain("instead of");
    // A reporter issues no repair: exactly one command, and it is the read.
    expect(calls).toHaveLength(1);
    expect(calls[0].join(" ")).toContain("collection show");
    expect(
      calls.some((args) => args.some((a) => /\b(drop|delete|remove|rename|clear|wipe|prune|reset)\b/i.test(a))),
    ).toBe(false);
  });

  it("answers from the cache on a second call rather than spawning again", async () => {
    const root = useTempRoot();
    const calls: string[][] = [];
    const exec = fakeExecFile(calls, `Collection: x\n  Path:     ${join(root, ".fusion", "memory")}\n`) as never;

    const { getQmdProjectMemoryIndexStatus } = await import("../memory/memory-backend.js");
    const first = await getQmdProjectMemoryIndexStatus(root, { execFileAsync: exec });
    const second = await getQmdProjectMemoryIndexStatus(root, { execFileAsync: exec });

    expect(first.fromCache).toBe(false);
    // A cached row that reads as freshly measured is its own lie, so the flag has to travel.
    expect(second.fromCache).toBe(true);
    expect(second.checkedAt).toBe(first.checkedAt);
    expect(calls).toHaveLength(1);
  });

  it("stops growing when more roots than the ceiling have been probed", async () => {
    // The key space is a workspace root and every task worktree is one, so "it expires eventually" is not
    // a bound: nothing here deletes on its own. The observable consequence of the ceiling is that the
    // FIRST root stops being cached once enough later roots have pushed it out.
    const { getQmdProjectMemoryIndexStatus } = await import("../memory/memory-backend.js");
    const first = useTempRoot();
    const calls: string[][] = [];
    const exec = fakeExecFile(calls, `Collection: x\n  Path:     ${join(first, ".fusion", "memory")}\n`) as never;

    await getQmdProjectMemoryIndexStatus(first, { execFileAsync: exec });
    expect((await getQmdProjectMemoryIndexStatus(first, { execFileAsync: exec })).fromCache).toBe(true);

    for (let i = 0; i < 80; i += 1) {
      const other = mkdtempSync(join(tmpdir(), `rufu-927-ceiling-${i}-`));
      tempDirs.push(other);
      await getQmdProjectMemoryIndexStatus(other, { execFileAsync: exec });
    }

    calls.length = 0;
    expect((await getQmdProjectMemoryIndexStatus(first, { execFileAsync: exec })).fromCache).toBe(false);
    expect(calls).toHaveLength(1);
  });
});
