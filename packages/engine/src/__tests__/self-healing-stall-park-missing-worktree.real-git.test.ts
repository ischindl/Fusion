/*
 * Surface enumeration: this covers the engine absent-branch sweep's RUFU-403 arm (the singular
 * engine-stall-park class with a missing recorded worktree); no desktop/mobile UI applies. The negative
 * twins (userPaused, a foreign pause reason) are the shapes the arm must NOT touch, asserted at the card
 * level so a widened admission cannot pass silently.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { EventEmitter } from "node:events";
import { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON } from "@fusion/core";

/*
FNXC:StallParkMergeRecovery 2026-12-09-15:00 (RUFU-403):
The not-landed leg's worktree re-creation goes through `acquireTaskWorktree`, whose real seam owns the
worktree registry, backend resolution and dependency bootstrap — none of which a bounded engine test may
drive. The mock captures the call contract (the leg hands the card to acquisition and treats a throw as
`worktree-recreate-failed`); the park clear, the History line, the merge re-enqueue and the audit outcome
under test here are the leg's OWN statements, executed for real against the fake store and real git.
*/
const acquireTaskWorktree = vi.fn(async () => ({ path: "/repo/wt", branch: "fusion/fn-test-403b" }));
vi.mock("../worktree/worktree-acquisition.js", () => ({
  acquireTaskWorktree: (opts: unknown) => acquireTaskWorktree(opts as never),
}));

const { SelfHealingManager } = await import("../self-healing.js");

const describeIfGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0 ? describe : describe.skip;
const git = (cwd: string, command: string) => execSync(command, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

type TaskMap = Map<string, Task>;

function makeTask(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return {
    id: overrides.id, title: overrides.id, description: overrides.id, column: "in-review",
    dependencies: [], steps: [], currentStep: 0, log: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...overrides,
  } as Task;
}

/** The RUFU-403 class premise: the engine's own stall park, singular, worktree pointer gone. */
function stallParked(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return makeTask({
    paused: true,
    pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
    status: "failed",
    error: "In-review stall deadlock: identical in-review stall observations in one unchanged episode (stall observations, not merge attempts).",
    ...overrides,
  });
}

function createStore(tasks: TaskMap): TaskStore & EventEmitter {
  const emitter = new EventEmitter();
  const settings = { globalPause: false, enginePaused: false, autoMerge: true, taskStuckTimeoutMs: 60_000 } as Settings;
  return Object.assign(emitter, {
    getSettings: vi.fn(async () => settings),
    getTask: vi.fn(async (id: string) => tasks.get(id)),
    listTasks: vi.fn(async ({ column }: { column?: string } = {}) => [...tasks.values()].filter((task) => !column || task.column === column)),
    updateTask: vi.fn(async (id: string, patch: Partial<Task>) => {
      const next = { ...tasks.get(id)!, ...patch, updatedAt: new Date().toISOString() } as Task;
      tasks.set(id, next); return next;
    }),
    updateTaskAtomic: vi.fn(async (id: string, updater: (task: Task) => Partial<Task> | null) => {
      const patch = updater(tasks.get(id)!);
      if (!patch) return null;
      const next = { ...tasks.get(id)!, ...patch, updatedAt: new Date().toISOString() } as Task;
      tasks.set(id, next); return next;
    }),
    moveTask: vi.fn(async (id: string, column: string) => {
      tasks.set(id, { ...tasks.get(id)!, column, updatedAt: new Date().toISOString() } as Task);
    }),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore & EventEmitter;
}

describeIfGit("RUFU-403: singular stall park with a missing worktree", () => {
  const repos: string[] = [];
  afterEach(() => {
    acquireTaskWorktree.mockClear();
    repos.splice(0).forEach((repo) => rmSync(repo, { recursive: true, force: true }));
  });

  it("finalizes the landed leg and clears all four park fields in the sweep's own pass", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-403-landed-"));
    repos.push(repo);
    git(repo, "git init -b main && git config user.email test@example.com && git config user.name Test");
    writeFileSync(path.join(repo, "file.txt"), "base\n");
    git(repo, "git add . && git commit -m base");
    writeFileSync(path.join(repo, "file.txt"), "landed\n");
    git(repo, "git add . && git commit -m landed -m 'Fusion-Task-Id: FN-TEST-403'");
    const sha = git(repo, "git rev-parse HEAD");
    // The branch is RETAINED (the class is a missing worktree, not a deleted branch).
    git(repo, "git branch fusion/fn-test-403");
    const tasks: TaskMap = new Map([["FN-TEST-403", stallParked({ id: "FN-TEST-403", branch: "fusion/fn-test-403", baseBranch: "main", worktree: null })]]);
    const store = createStore(tasks);
    const manager = new SelfHealingManager(store, { rootDir: repo, getExecutingTaskIds: () => new Set() });

    await manager.recoverBranchMisboundInReviewTasks();

    const after = tasks.get("FN-TEST-403")!;
    expect(after).toMatchObject({
      mergeDetails: { mergeConfirmed: true, commitSha: sha },
      paused: false,
      pausedReason: null,
      status: null,
      error: null,
      branch: null,
    });
    expect((store as unknown as { recordRunAuditEvent: ReturnType<typeof vi.fn> }).recordRunAuditEvent)
      .toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "task:reconcile-absent-branch-park-repaired",
        metadata: expect.objectContaining({ taskId: "FN-TEST-403", outcome: "landed-finalized" }),
      }));
  });

  it("the not-landed leg clears the park, re-creates the worktree through acquisition, and re-enqueues the merge", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-403-recreate-"));
    repos.push(repo);
    git(repo, "git init -b main && git config user.email test@example.com && git config user.name Test && git commit --allow-empty -m base");
    /*
    FNXC:StallParkMergeRecovery 2026-12-09-15:00 (RUFU-403):
    The branch carries a task-owned trailer commit that is NOT on main: the tip is provably the task's
    (so `misbound` is false and the arm fires) while the fence's landed proof stays null (so the outcome
    is `not-landed` and the recovery leg runs). A branch without the trailer would read as MISBOUND and
    the pre-existing fall-through would own the card instead — a fixture artifact, not this arm's shape.
    */
    git(repo, "git checkout -b fusion/fn-test-403b");
    writeFileSync(path.join(repo, "work.txt"), "task work\n");
    git(repo, "git add . && git commit -m task -m 'Fusion-Task-Id: FN-TEST-403B'");
    git(repo, "git checkout main");
    const tasks: TaskMap = new Map([["FN-TEST-403B", stallParked({ id: "FN-TEST-403B", branch: "fusion/fn-test-403b", baseBranch: "main", worktree: null })]]);
    const store = createStore(tasks);
    const enqueueMerge = vi.fn(() => true);
    const manager = new SelfHealingManager(store, { rootDir: repo, getExecutingTaskIds: () => new Set(), enqueueMerge });

    await manager.recoverBranchMisboundInReviewTasks();

    const after = tasks.get("FN-TEST-403B")!;
    // The park is cleared wholly — a half-cleared park is a park no guard can classify.
    expect(after).toMatchObject({ paused: false, pausedReason: null, status: null, error: null });
    expect(acquireTaskWorktree).toHaveBeenCalledTimes(1);
    expect(enqueueMerge).toHaveBeenCalledWith("FN-TEST-403B");
    expect((store as unknown as { recordRunAuditEvent: ReturnType<typeof vi.fn> }).recordRunAuditEvent)
      .toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "task:reconcile-absent-branch-park-repaired",
        metadata: expect.objectContaining({ taskId: "FN-TEST-403B", outcome: "cleared-requeued" }),
      }));
  });

  it("a failed re-creation after the clear records the honest outcome and never enqueues", async () => {
    acquireTaskWorktree.mockRejectedValueOnce(new Error("acquisition refused"));
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-403-fail-"));
    repos.push(repo);
    git(repo, "git init -b main && git config user.email test@example.com && git config user.name Test && git commit --allow-empty -m base");
    git(repo, "git checkout -b fusion/fn-test-403c");
    writeFileSync(path.join(repo, "work.txt"), "task work\n");
    git(repo, "git add . && git commit -m task -m 'Fusion-Task-Id: FN-TEST-403C'");
    git(repo, "git checkout main");
    const tasks: TaskMap = new Map([["FN-TEST-403C", stallParked({ id: "FN-TEST-403C", branch: "fusion/fn-test-403c", baseBranch: "main", worktree: null })]]);
    const store = createStore(tasks);
    const enqueueMerge = vi.fn(() => true);
    const manager = new SelfHealingManager(store, { rootDir: repo, getExecutingTaskIds: () => new Set(), enqueueMerge });

    await manager.recoverBranchMisboundInReviewTasks();

    expect(enqueueMerge).not.toHaveBeenCalled();
    expect((store as unknown as { recordRunAuditEvent: ReturnType<typeof vi.fn> }).recordRunAuditEvent)
      .toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "task:reconcile-absent-branch-park-repaired",
        metadata: expect.objectContaining({ taskId: "FN-TEST-403C", outcome: "worktree-recreate-failed" }),
      }));
  });

  it.each([
    ["userPaused", { userPaused: true }],
    ["a foreign pause reason", { pausedReason: "operator-hold" }],
  ] as const)("never touches a %s card", async (_label, overrides) => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-403-negative-"));
    repos.push(repo);
    git(repo, "git init -b main && git config user.email test@example.com && git config user.name Test && git commit --allow-empty -m base");
    // The branch carries the task's own trailer commit: the arm's git premise IS satisfied, so the
    // ONLY thing keeping the card untouched must be the pause shape under test.
    git(repo, "git checkout -b fusion/fn-test-403-neg");
    writeFileSync(path.join(repo, "work.txt"), "task work\n");
    git(repo, "git add . && git commit -m task -m 'Fusion-Task-Id: FN-TEST-403-NEG'");
    git(repo, "git checkout main");
    const before = stallParked({ id: "FN-TEST-403-NEG", branch: "fusion/fn-test-403-neg", baseBranch: "main", worktree: null, ...overrides });
    const tasks: TaskMap = new Map([[before.id, before]]);
    const store = createStore(tasks);
    const enqueueMerge = vi.fn(() => true);
    const manager = new SelfHealingManager(store, { rootDir: repo, getExecutingTaskIds: () => new Set(), enqueueMerge });

    await manager.recoverBranchMisboundInReviewTasks();

    expect(tasks.get(before.id)).toMatchObject({ paused: true, pausedReason: before.pausedReason, status: "failed", column: "in-review" });
    expect(enqueueMerge).not.toHaveBeenCalled();
    expect(acquireTaskWorktree).not.toHaveBeenCalled();
    const audits = (store as unknown as { recordRunAuditEvent: ReturnType<typeof vi.fn> }).recordRunAuditEvent.mock.calls
      .map((call) => (call[0] as { mutationType?: string }).mutationType);
    expect(audits).not.toContain("task:reconcile-absent-branch-park-repaired");
  });

  it("treats an existing usable worktree path as PRESENT, so the arm cannot fire on a healthy checkout", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-403-present-"));
    repos.push(repo);
    git(repo, "git init -b main && git config user.email test@example.com && git config user.name Test && git commit --allow-empty -m base");
    git(repo, "git branch fusion/fn-test-403-p");
    // A REAL registered worktree: `isUsableTaskWorktree` answers for a git worktree, not for a bare
    // directory, so the healthy-checkout premise must be one the product can actually create.
    const wtPath = path.join(repo, ".fusion", "worktrees", "fn-test-403-p");
    git(repo, `git worktree add ${JSON.stringify(wtPath)} fusion/fn-test-403-p`);
    const tasks: TaskMap = new Map([["FN-TEST-403P", stallParked({ id: "FN-TEST-403P", branch: "fusion/fn-test-403-p", baseBranch: "main", worktree: wtPath })]]);
    const store = createStore(tasks);
    const enqueueMerge = vi.fn(() => true);
    const manager = new SelfHealingManager(store, { rootDir: repo, getExecutingTaskIds: () => new Set(), enqueueMerge });

    // The premise probe itself: a registered usable worktree reads as present, a NULL pointer as missing.
    await expect((manager as unknown as { isStallParkedWorktreeMissing(task: Task): Promise<boolean> })
      .isStallParkedWorktreeMissing(tasks.get("FN-TEST-403P")!)).resolves.toBe(false);
    await expect((manager as unknown as { isStallParkedWorktreeMissing(task: Task): Promise<boolean> })
      .isStallParkedWorktreeMissing({ worktree: null } as Task)).resolves.toBe(true);
  });
});