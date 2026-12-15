/*
FNXC:MirrorAuthority 2026-12-12-18:20 (RUFU-997):
Regression set for the mirror-authority invariant at the single core write seam
(`writeTaskJsonFileImpl`, the only rename onto `task.json` in packages/core/src). The measured
incident: a one-shot CLI process with DATABASE_URL unset booted the per-user embedded PostgreSQL,
minted ids the production board already used (RUFU-928/RUFU-929), and wrote those foreign card
bodies into the production checkout's mirror folders while the authoritative production rows stayed
intact. These cases are pure-fs (a duck-typed store double in the shape of the prompt-write harness,
no PostgreSQL), so they always run in CI.

Assertions are on the logged token and the on-disk bytes only — never on a comment.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeTaskJsonFileImpl } from "../task-store/task-row-mappers.js";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";

/** Minimal store double: writeTaskJsonFileImpl only calls these three methods. */
function createMirrorStoreDouble(rootDir: string): TaskStore {
  return {
    clearStartupSlimListMemo: () => {},
    suppressWatcher: () => {},
    // Same derivation as getTaskIdFromDirImpl: the directory's last path segment.
    getTaskIdFromDir: (dir: string) => {
      const parts = dir.replace(/\\/g, "/").split("/");
      return parts[parts.length - 1];
    },
    // taskDir is supplied for harness parity with prompt-write-harness consumers.
    taskDir: (id: string) => join(rootDir, ".fusion", "tasks", id),
  } as unknown as TaskStore;
}

function taskFixture(id: string, createdAt: string, title = "fixture"): Task {
  return {
    id,
    title,
    description: "body",
    column: "todo",
    createdAt,
    updatedAt: createdAt,
  } as unknown as Task;
}

describe("writeTaskJsonFileImpl mirror authority (RUFU-997)", () => {
  let rootDir: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "rufu-997-mirror-"));
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function cardDir(id: string): string {
    const dir = join(rootDir, ".fusion", "tasks", id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it("refuses a foreign body in another card's folder and preserves the existing mirror byte for byte", async () => {
    const dir = cardDir("RUFU-928");
    const foreignBody = JSON.stringify({ id: "RUFU-928", createdAt: "2026-11-12T00:00:00.000Z", title: "foreign card" });
    writeFileSync(join(dir, "task.json"), foreignBody);

    const store = createMirrorStoreDouble(rootDir);
    await writeTaskJsonFileImpl(store, dir, taskFixture("RUFU-999", "2026-12-12T00:00:00.000Z", "different card"));

    expect(readFileSync(join(dir, "task.json"), "utf8")).toBe(foreignBody);
    const warned = warnSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(warned).toContain("MIRROR-AUTHORITY-REFUSAL");
    expect(warned).toContain("RUFU-999");
    expect(warned).toContain("RUFU-928");
    // The warning carries ids and the directory only — never card bodies.
    expect(warned).not.toContain("foreign card");
    expect(warned).not.toContain("different card");
  });

  it("replaces a same-identity mirror normally and logs nothing", async () => {
    const dir = cardDir("RUFU-928");
    const stale = JSON.stringify({ id: "RUFU-928", createdAt: "2026-11-12T00:00:00.000Z", title: "stale" });
    writeFileSync(join(dir, "task.json"), stale);

    const store = createMirrorStoreDouble(rootDir);
    const fresh = taskFixture("RUFU-928", "2026-11-12T00:00:00.000Z", "fresh");
    await writeTaskJsonFileImpl(store, dir, fresh);

    const written = JSON.parse(readFileSync(join(dir, "task.json"), "utf8"));
    expect(written.id).toBe("RUFU-928");
    expect(written.title).toBe("fresh");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("replaces a malformed existing mirror (the guard never locks a legitimate rewrite)", async () => {
    const dir = cardDir("RUFU-928");
    writeFileSync(join(dir, "task.json"), "{ this is not json");

    const store = createMirrorStoreDouble(rootDir);
    await writeTaskJsonFileImpl(store, dir, taskFixture("RUFU-928", "2026-12-12T00:00:00.000Z"));

    const written = JSON.parse(readFileSync(join(dir, "task.json"), "utf8"));
    expect(written.id).toBe("RUFU-928");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("converges an id-matched-but-disagreeing mirror and logs the disagreement token exactly once", async () => {
    // PostgreSQL is authoritative: a same-id rewrite is NEVER refused (the operator's own recorded
    // remediation of RUFU-928/929 was exactly this overwrite). The seam announces and converges.
    const dir = cardDir("RUFU-928");
    const stale = JSON.stringify({ id: "RUFU-928", createdAt: "2026-10-01T00:00:00.000Z", title: "poisoned" });
    writeFileSync(join(dir, "task.json"), stale);

    const store = createMirrorStoreDouble(rootDir);
    await writeTaskJsonFileImpl(store, dir, taskFixture("RUFU-928", "2026-12-12T00:00:00.000Z", "converged"));

    const written = JSON.parse(readFileSync(join(dir, "task.json"), "utf8"));
    expect(written.id).toBe("RUFU-928");
    expect(written.title).toBe("converged");
    const disagreements = warnSpy.mock.calls
      .map((call) => call.join(" "))
      .filter((line) => line.includes("MIRROR-AUTHORITY-DISAGREEMENT"));
    expect(disagreements).toHaveLength(1);
    expect(disagreements[0]).toContain("RUFU-928");
  });

  it("writes into a fresh directory (absent mirror) without logging anything", async () => {
    const dir = cardDir("RUFU-930");
    const store = createMirrorStoreDouble(rootDir);
    await writeTaskJsonFileImpl(store, dir, taskFixture("RUFU-930", "2026-12-12T00:00:00.000Z"));

    expect(existsSync(join(dir, "task.json"))).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("writes when the directory name is not a task id (staging-style directories keep today's behaviour)", async () => {
    const dir = join(rootDir, "staging");
    mkdirSync(dir, { recursive: true });
    const store = createMirrorStoreDouble(rootDir);
    await writeTaskJsonFileImpl(store, dir, taskFixture("RUFU-931", "2026-12-12T00:00:00.000Z"));

    expect(existsSync(join(dir, "task.json"))).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
