import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ExecException } from "node:child_process";

/*
FNXC:SelectionBatchRead 2026-12-01-19:33 (RUFU-1298):
The two board-wide git-churn scans used to resolve a workflow IR per card with no selection cache, so the
resolver's live-per-call branch issued one awaited SELECT per card per pass (1 348 050 ms @1066 cards).
These tests pin the read SHAPE, not the duration: one batched read per pass, zero single reads, and the
per-card live read retained when the batched read is unavailable or fails. Duration is the dependent
variable and a timing assertion would be a flake, so every assertion here counts store calls.
*/

vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  const execSyncFn = vi.fn();
  const execFn: any = vi.fn((cmd: string, opts: unknown, cb: unknown) => {
    const callback = (typeof opts === "function" ? opts : cb) as
      | ((err: ExecException | null, stdout: string, stderr: string) => void)
      | undefined;
    try {
      const out = execSyncFn(cmd, {});
      callback?.(null, out === undefined ? "" : out.toString(), "");
    } catch (err) {
      callback?.(err as ExecException, "", String(err));
    }
  });
  execFn[promisify.custom] = (cmd: string, opts?: unknown) =>
    new Promise((resolve, reject) =>
      execFn(cmd, opts, (err: ExecException | null, stdout: string, stderr: string) => {
        if (err) {
          (err as Record<string, unknown>).stdout = stdout;
          (err as Record<string, unknown>).stderr = stderr;
          reject(err);
        } else resolve({ stdout, stderr });
      }),
    );
  return { execSync: execSyncFn, exec: execFn, execFile: execFn };
});

vi.mock("../worktree/worktree-paths.js", () => ({
  isInsideConfiguredWorktreesDir: vi.fn(() => true),
  isReclaimableWorktreeCandidate: vi.fn().mockResolvedValue(true),
  isWorktreeContainerDir: vi.fn((name: string) => name === ".ai-merge" || name === ".fusion-recovery" || name === ".fusion-worktree-locks" || name === ".fusion-verification-legs"),
  resolveWorktreesDirScanRoots: vi.fn((rootDir: string) => [`${rootDir}/.worktrees`]),
}));

vi.mock("../worktree/worktree-prune.js", () => ({
  pruneWorktreeAdminEntries: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../worktree/worktree-desktop-artifacts.js", () => ({
  removeDesktopBuildArtifacts: vi.fn().mockResolvedValue({ removed: [], skipped: [], failures: [] }),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn().mockReturnValue(true),
  lstatSync: vi.fn().mockReturnValue({ isDirectory: () => true, isSymbolicLink: () => false }),
  readdirSync: vi.fn().mockReturnValue([]),
  readFileSync: vi.fn().mockReturnValue(""),
  rmSync: vi.fn(),
  realpathSync: vi.fn((path: string) => path),
}));

import { execSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { scanIdleWorktrees, scanOrphanedBranches } from "../worktree/worktree-pool";

const mockedExecSync = vi.mocked(execSync);
const mockedReaddir = vi.mocked(readdirSync);

const ROOT = "/root";

function makeTask(id: string, worktree: string) {
  return {
    id,
    title: id,
    description: "",
    status: "todo",
    column: "todo",
    priority: 0,
    labels: [],
    dependencies: [],
    worktree: worktree ? `${ROOT}/.worktrees/${worktree}` : "",
    branch: `fusion/${id.toLowerCase()}`,
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as any;
}

/** Store fake that counts the two selection-read shapes the resolver can take. */
function makeStore(tasks: any[], opts: { batchThrows?: boolean; noBatchMethod?: boolean } = {}) {
  const counters = { batched: 0, singles: 0 };
  const store: any = {
    listTasks: vi.fn().mockResolvedValue(tasks),
    counters,
    getTaskWorkflowSelectionAsync: vi.fn(async (id: string) => {
      counters.singles += 1;
      void id;
      return undefined;
    }),
    getTaskWorkflowSelection: vi.fn((id: string) => {
      counters.singles += 1;
      void id;
      return undefined;
    }),
  };
  if (!opts.noBatchMethod) {
    store.getTaskWorkflowSelectionsAsync = vi.fn(async (ids: string[]) => {
      counters.batched += 1;
      if (opts.batchThrows) throw new Error("batch read refused");
      return new Map<string, undefined>(ids.map((id) => [id, undefined]));
    });
  }
  return store;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedReaddirSyncRestore();
  mockedExecSync.mockImplementation((cmd: any) => {
    const c = String(cmd);
    if (c.includes("branch --list")) return Buffer.from("fusion/rufu-1\nfusion/rufu-2\nfusion/rufu-3\n");
    if (c.includes("rev-parse --git-common-dir")) return Buffer.from(`${ROOT}/.git\n`);
    if (c === "git worktree list --porcelain") {
      return [
        `worktree ${ROOT}`,
        "HEAD abc123",
        "branch refs/heads/main",
        "",
        ...THREE.map((id) => `worktree ${ROOT}/.worktrees/${id.toLowerCase()}
HEAD def456
branch refs/heads/fusion/${id.toLowerCase()}
`),
      ].join("\n") as any;
    }
    return Buffer.from("");
  });
});

/** `vi.clearAllMocks()` empties the fs factory's return value; restore the walk. */
function mockedReaddirSyncRestore() {
  mockedReaddir.mockReturnValue(
    THREE.map((id) => ({ name: id.toLowerCase(), isDirectory: () => true })) as any,
  );
}

const THREE = ["RUFU-1", "RUFU-2", "RUFU-3"];

describe("board-wide churn scans read workflow selections once per pass (RUFU-1298)", () => {
  it("scanOrphanedBranches issues ONE batched selection read and ZERO per-card reads", async () => {
    const store = makeStore(THREE.map((id) => makeTask(id, id.toLowerCase())));

    await scanOrphanedBranches(ROOT, store);

    expect(store.counters.batched).toBe(1);
    expect(store.counters.singles).toBe(0);
  });

  it("scanIdleWorktrees issues ONE batched selection read and ZERO per-card reads", async () => {
    const store = makeStore(THREE.map((id) => makeTask(id, id.toLowerCase())));

    await scanIdleWorktrees(ROOT, store);

    expect(store.counters.batched).toBe(1);
    expect(store.counters.singles).toBe(0);
  });

  it("does not read selections at all when no card records a worktree", async () => {
    const store = makeStore(THREE.map((id) => makeTask(id, "")));

    await scanIdleWorktrees(ROOT, store);

    expect(store.counters.batched).toBe(0);
    expect(store.counters.singles).toBe(0);
  });

  it("keeps the per-card live read when the batched read throws (RUFU-588 fallback intact)", async () => {
    const store = makeStore(THREE.map((id) => makeTask(id, id.toLowerCase())), { batchThrows: true });

    await expect(scanOrphanedBranches(ROOT, store)).resolves.toBeInstanceOf(Array);

    expect(store.counters.batched).toBe(1);
    expect(store.counters.singles).toBe(THREE.length);
  });

  it("falls back to the per-card live read when the store has no batch method", async () => {
    const store = makeStore(THREE.map((id) => makeTask(id, id.toLowerCase())), { noBatchMethod: true });

    await expect(scanOrphanedBranches(ROOT, store)).resolves.toBeInstanceOf(Array);

    expect(store.counters.singles).toBe(THREE.length);
  });
});
