/**
 * RUFU-1131 Step 3: checkout identity survives an execution-unwind teardown.
 *
 * Invariant: no automatic unwind path deletes a branch that holds commits over its recorded
 * base, and an `unknown` proof withholds destruction. Only a `proven-zero` branch may be
 * deleted. The dependency-abort cleanup is the driver: it used to `git branch -D` the task
 * branch and null the row's worktree pointer unconditionally.
 *
 * This file deliberately does NOT import ./executor-test-helpers.js: that harness mocks
 * node:child_process, which would fake both the real-git unmerged-work proof and the real
 * `git branch -D` under test. The store double is inline and minimal on purpose.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task, WorkflowIr } from "@fusion/core";
import { handleDepAbortCleanup } from "../executor/dep-abort-cleanup.js";
import { proveNoCommitsOverBase } from "../worktree/unmerged-work-proof.js";

const execFileAsync = promisify(execFile);

type Repo = {
  rootDir: string;
  baseSha: string;
  git: (...args: string[]) => Promise<string>;
};

async function makeRepo(): Promise<Repo> {
  const rootDir = await mkdtemp(join(tmpdir(), "rufu-1131-proof-"));
  const git = async (...args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync("git", args, { cwd: rootDir, encoding: "utf8" });
    return stdout.trim();
  };
  await git("init", "-b", "main");
  await git("config", "user.email", "rufu-1131@test.local");
  await git("config", "user.name", "RUFU-1131 test");
  await writeFile(join(rootDir, "file.txt"), "base\n");
  await git("add", ".");
  await git("commit", "-m", "base");
  const baseSha = await git("rev-parse", "HEAD");
  return { rootDir, baseSha, git };
}

const repos: string[] = [];
async function repo(): Promise<Repo> {
  const r = await makeRepo();
  repos.push(r.rootDir);
  return r;
}

afterEach(async () => {
  while (repos.length) await rm(repos.pop()!, { recursive: true, force: true });
});

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1131-TEST",
    title: "checkout identity card",
    description: "",
    column: "in-progress",
    branch: "fusion/rufu-1131-test",
    worktree: "/tmp/rufu-1131-test-wt",
    baseCommitSha: undefined,
    dependencies: [],
    log: [],
    steps: [],
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function depsFor(repo: Repo, task: Task) {
  const store = {
    getTask: vi.fn().mockResolvedValue(task),
    getSettings: vi.fn().mockResolvedValue({}),
    logEntry: vi.fn().mockResolvedValue(undefined),
    updateTask: vi.fn().mockResolvedValue(task),
    moveTask: vi.fn().mockResolvedValue(task),
    clearStaleExecutionStartBranchReferences: vi.fn().mockResolvedValue(undefined),
  };
  const removeOwnWorktreeWithReconcile = vi.fn(async () => undefined);
  const deps = {
    rootDir: repo.rootDir,
    store,
    activeWorktrees: new Map<string, unknown>([[task.id, {}]]),
    removeOwnWorktreeWithReconcile,
  };
  return { store, deps, removeOwnWorktreeWithReconcile };
}

function narrated(store: { logEntry: ReturnType<typeof vi.fn> }): string {
  return (store.logEntry.mock.calls as unknown[][])
    .map((call) => String(call[1]))
    .join("\n");
}

describe("RUFU-1131 unmerged-work proof (tri-state)", () => {
  it("answers has-work when the branch holds a commit over its recorded base", async () => {
    const r = await repo();
    await r.git("checkout", "-b", "fusion/rufu-1131-test");
    await writeFile(join(r.rootDir, "file.txt"), "base\nwork\n");
    await r.git("commit", "-am", "own work over base");

    await expect(
      proveNoCommitsOverBase({ rootDir: r.rootDir, branch: "fusion/rufu-1131-test", baseRef: r.baseSha }),
    ).resolves.toBe("has-work");
  });

  it("answers proven-zero when the branch sits exactly on its recorded base", async () => {
    const r = await repo();
    await r.git("branch", "fusion/rufu-1131-test");

    await expect(
      proveNoCommitsOverBase({ rootDir: r.rootDir, branch: "fusion/rufu-1131-test", baseRef: r.baseSha }),
    ).resolves.toBe("proven-zero");
  });

  it("answers proven-zero for an absent branch (nothing left to destroy)", async () => {
    const r = await repo();

    await expect(
      proveNoCommitsOverBase({ rootDir: r.rootDir, branch: "fusion/absent-branch", baseRef: r.baseSha }),
    ).resolves.toBe("proven-zero");
  });

  it("answers unknown when the recorded base cannot be resolved", async () => {
    const r = await repo();
    await r.git("branch", "fusion/rufu-1131-test");

    await expect(
      proveNoCommitsOverBase({ rootDir: r.rootDir, branch: "fusion/rufu-1131-test", baseRef: "deadbeef-dead-beef" }),
    ).resolves.toBe("unknown");
  });

  it("answers unknown when the repository cannot be read at all (fail-closed)", async () => {
    await expect(
      proveNoCommitsOverBase({
        rootDir: join(tmpdir(), "rufu-1131-no-such-repo"),
        branch: "fusion/rufu-1131-test",
        baseRef: "deadbeef-dead-beef",
      }),
    ).resolves.toBe("unknown");
  });
});

describe("RUFU-1131 dependency-abort teardown gate", () => {
  it("withholds the whole teardown when the branch holds commits over base", async () => {
    const r = await repo();
    await r.git("checkout", "-b", "fusion/rufu-1131-test");
    await writeFile(join(r.rootDir, "file.txt"), "base\nwork\n");
    await r.git("commit", "-am", "own work over base");
    const task = card({ baseCommitSha: r.baseSha });
    const { store, deps, removeOwnWorktreeWithReconcile } = depsFor(r, task);

    await handleDepAbortCleanup(deps as never, task.id, "/tmp/rufu-1131-test-wt");

    /* has-work withholds destruction: no worktree removal, no branch deletion, no pointer wipe. */
    expect(removeOwnWorktreeWithReconcile).not.toHaveBeenCalled();
    await expect(r.git("rev-parse", "--verify", "refs/heads/fusion/rufu-1131-test")).resolves.toBeTruthy();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(narrated(store)).toContain("teardown withheld");
    expect(narrated(store)).toContain("holds commits over its recorded base");
  });

  it("withholds the whole teardown when no base is recorded (unknown proof)", async () => {
    const r = await repo();
    await r.git("checkout", "-b", "fusion/rufu-1131-test");
    await writeFile(join(r.rootDir, "file.txt"), "base\nwork\n");
    await r.git("commit", "-am", "own work over base");
    const task = card({ baseCommitSha: undefined });
    const { store, deps, removeOwnWorktreeWithReconcile } = depsFor(r, task);

    await handleDepAbortCleanup(deps as never, task.id, "/tmp/rufu-1131-test-wt");

    expect(removeOwnWorktreeWithReconcile).not.toHaveBeenCalled();
    await expect(r.git("rev-parse", "--verify", "refs/heads/fusion/rufu-1131-test")).resolves.toBeTruthy();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(narrated(store)).toContain("could not be proven empty");
  });

  it("runs the full teardown only when the branch is proven-zero", async () => {
    const r = await repo();
    await r.git("branch", "fusion/rufu-1131-test");
    const task = card({ baseCommitSha: r.baseSha });
    const { store, deps, removeOwnWorktreeWithReconcile } = depsFor(r, task);

    await handleDepAbortCleanup(deps as never, task.id, "/tmp/rufu-1131-test-wt");

    /* proven-zero may delete: worktree removal ran, the branch is gone, the pointer was cleared. */
    expect(removeOwnWorktreeWithReconcile).toHaveBeenCalledOnce();
    await expect(r.git("rev-parse", "--verify", "refs/heads/fusion/rufu-1131-test")).rejects.toThrow();
    expect(store.updateTask).toHaveBeenCalledWith(task.id, { worktree: null, status: null });
  });
});
