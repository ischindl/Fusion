/*
 * Surface enumeration (RUFU-1466 AC1/AC2): this covers the engine absent-branch sweep's
 * status-none idle review re-arm (the UNPARKED sibling of the RUFU-403 stall-park arm) and the
 * engine-backed surfaces' immediate single-card hook. No desktop/mobile UI applies. The negative
 * twins are the shapes the arm must NOT touch (parked card, fresh card, auto-merge off, incomplete
 * steps, no approved gate), asserted at the audit-event level so a widened admission cannot pass
 * silently. AC2: the merge door's semantics are unchanged by construction — the arm restores the
 * checkout and re-enqueues; this file additionally asserts the arm fabricates no verdict, no
 * approval, and no mergeDetails of its own.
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
FNXC:StatusNoneIdleReviewRearm 2026-12-14-17:31 (RUFU-1466):
The worktree re-creation goes through `acquireTaskWorktree`, whose real seam owns the worktree
registry, backend resolution and dependency bootstrap — none of which a bounded engine test may
drive. The mock captures the call contract (the leg hands the card to acquisition and treats a throw
as `worktree-recreate-failed`); the episode write, the History line, the merge re-enqueue and the
audit outcome under test here are the leg's OWN statements, executed for real against the fake store
and real git. Same discipline as the RUFU-403 suite.
*/
const acquireTaskWorktree = vi.fn(async () => ({ path: "/repo/wt", branch: "fusion/fn-test-1466" }));
vi.mock("../worktree/worktree-acquisition.js", () => ({
  acquireTaskWorktree: (opts: unknown) => acquireTaskWorktree(opts as never),
}));

const { SelfHealingManager } = await import("../self-healing.js");

const describeIfGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0 ? describe : describe.skip;
const git = (cwd: string, command: string) => execSync(command, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

type TaskMap = Map<string, Task>;

/** The RUFU-1466 class premise: status-none, review finished, approved gate, worktree gone, idle. */
function idleReviewTask(overrides: Partial<Task> & Pick<Task, "id">): Task {
  const stale = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  return {
    id: overrides.id, title: overrides.id, description: overrides.id, column: "in-review",
    dependencies: [], currentStep: 0, log: [],
    createdAt: stale, updatedAt: stale,
    steps: [{ id: "s1", title: "implement", status: "done" }],
    status: null,
    error: null,
    branch: "fusion/fn-test-1466",
    baseBranch: "main",
    worktree: null,
    workflowStepResults: [{
      workflowStepId: "code-review",
      status: "passed",
      verdict: "APPROVE",
      reviewInputFingerprint: "a42dc9360672e810a93cc47f5d11afe3fd81810e9af654818955d3216818459e",
      completedAt: stale,
    }],
    ...overrides,
  } as Task;
}

/** The RUFU-403 class: the SAME shape but carrying the engine's own stall park. */
function stallParkedTwin(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return idleReviewTask({
    paused: true,
    pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
    status: "failed",
    error: "In-review stall deadlock: identical in-review stall observations in one unchanged episode (stall observations, not merge attempts).",
    ...overrides,
  });
}

function createStore(tasks: TaskMap, settingsOverrides: Partial<Settings> = {}): TaskStore & EventEmitter {
  const emitter = new EventEmitter();
  const settings = { globalPause: false, enginePaused: false, autoMerge: true, taskStuckTimeoutMs: 60_000, ...settingsOverrides } as Settings;
  return Object.assign(emitter, {
    getSettings: vi.fn(async () => settings),
    getTask: vi.fn(async (id: string) => tasks.get(id)),
    listTasks: vi.fn(async ({ column }: { column?: string } = {}) => [...tasks.values()].filter((task) => !column || task.column === column)),
    updateTask: vi.fn(async (id: string, patch: Partial<Task>) => {
      const current = tasks.get(id)!;
      const { sourceMetadataPatch, ...rest } = patch as Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> | null };
      const next = { ...current, ...rest, updatedAt: new Date().toISOString() } as Task;
      if (sourceMetadataPatch) {
        next.sourceMetadata = { ...(current.sourceMetadata ?? {}), ...sourceMetadataPatch };
      } else if (sourceMetadataPatch === null) {
        next.sourceMetadata = undefined;
      }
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
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): the sweep's IR cache reads
    // store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's catch.
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore & EventEmitter;
}

function makeManager(store: TaskStore & EventEmitter, rootDir: string, enqueueMerge: ReturnType<typeof vi.fn>) {
  return new SelfHealingManager(store, {
    rootDir,
    getExecutingTaskIds: () => new Set<string>(),
    isTaskActive: () => false,
    enqueueMerge,
  });
}

function auditCalls(store: TaskStore & EventEmitter) {
  return (store as unknown as { recordRunAuditEvent: ReturnType<typeof vi.fn> }).recordRunAuditEvent.mock.calls
    .map((call) => call[0] as { mutationType: string; metadata: Record<string, unknown> });
}

function historyLines(store: TaskStore & EventEmitter) {
  return (store as unknown as { logEntry: ReturnType<typeof vi.fn> }).logEntry.mock.calls
    .map((call) => String(call[1] ?? ""));
}

describeIfGit("RUFU-1466: status-none idle review card re-arm", () => {
  const repos: string[] = [];
  afterEach(() => {
    acquireTaskWorktree.mockClear();
    repos.splice(0).forEach((repo) => rmSync(repo, { recursive: true, force: true }));
  });

  function seedRepo(taskId: string): string {
    const repo = mkdtempSync(path.join(os.tmpdir(), "fn-1466-"));
    repos.push(repo);
    git(repo, "git init -b main && git config user.email test@example.com && git config user.name Test");
    writeFileSync(path.join(repo, "file.txt"), "base\n");
    git(repo, "git add . && git commit -m base");
    // The task branch starts at the BASE commit; the work commit lives on the BRANCH only, so the
    // card is genuinely NOT landed (a branch created from main's tip after the work commit would
    // make `check.landed` true and the fall-through finalize would own the card instead).
    // The ownership trailer must carry the task's FULL id verbatim (the ownership check is
    // case-sensitive: a lowercase trailer reads as `foreign-task-tip` and the sweep rejects the
    // tip before any recovery arm sees it).
    git(repo, `git checkout -b fusion/${taskId.toLowerCase()}`);
    writeFileSync(path.join(repo, "file.txt"), "work\n");
    git(repo, `git add . && git commit -m work -m 'Fusion-Task-Id: ${taskId}'`);
    git(repo, "git checkout main");
    return repo;
  }

  it("re-arms the idle card: acquisition runs, the merge lane is re-enqueued, the episode and audit land", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({ id: "FN-TEST-1466" })]]);
    const store = createStore(tasks);
    const enqueueMerge = vi.fn(() => true);
    const manager = makeManager(store, repo, enqueueMerge);

    const recovered = await manager.recoverBranchMisboundInReviewTasks();

    expect(recovered).toBe(1);
    expect(acquireTaskWorktree).toHaveBeenCalledTimes(1);
    const acquireOpts = acquireTaskWorktree.mock.calls[0][0] as { task: Task; runInitCommand: boolean };
    expect(acquireOpts.task.id).toBe("FN-TEST-1466");
    expect(acquireOpts.runInitCommand).toBe(false);
    expect(enqueueMerge).toHaveBeenCalledWith("FN-TEST-1466");
    const after = tasks.get("FN-TEST-1466")!;
    expect((after.sourceMetadata as Record<string, unknown>)?.statusNoneIdleReviewRearm).toMatchObject({ attempts: 1 });
    expect(historyLines(store).some((line) => line.includes("[status-none-rearm]") && line.includes("re-enqueued the merge lane"))).toBe(true);
    const rows = auditCalls(store).filter((row) => row.mutationType === "task:reconcile-status-none-idle-review-rearm");
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ taskId: "FN-TEST-1466", outcome: "rearmed" });
  });

  it("AC2: the arm fabricates no verdict, no approval, and no mergeDetails of its own", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const before = idleReviewTask({ id: "FN-TEST-1466" });
    const tasks: TaskMap = new Map([["FN-TEST-1466", before]]);
    const store = createStore(tasks);
    const manager = makeManager(store, repo, vi.fn(() => true));

    await manager.recoverBranchMisboundInReviewTasks();

    const after = tasks.get("FN-TEST-1466")!;
    expect(after.workflowStepResults).toEqual(before.workflowStepResults);
    expect(after.mergeDetails ?? null).toBeNull();
    expect(after.status ?? null).toBeNull();
  });

  it("leaves a stall-parked card to the RUFU-403 arm (no row from this class)", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", stallParkedTwin({ id: "FN-TEST-1466" })]]);
    const store = createStore(tasks);
    const manager = makeManager(store, repo, vi.fn(() => true));

    await manager.recoverBranchMisboundInReviewTasks();

    expect(auditCalls(store).filter((row) => row.mutationType === "task:reconcile-status-none-idle-review-rearm")).toHaveLength(0);
    expect(historyLines(store).filter((line) => line.includes("[status-none-rearm]"))).toHaveLength(0);
  });

  it("defers a card that just landed in the shape (staleness floor)", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({ id: "FN-TEST-1466", updatedAt: new Date().toISOString() })]]);
    const store = createStore(tasks);
    const manager = makeManager(store, repo, vi.fn(() => true));

    await manager.recoverBranchMisboundInReviewTasks();

    expect(acquireTaskWorktree).not.toHaveBeenCalled();
    expect(auditCalls(store).filter((row) => row.mutationType === "task:reconcile-status-none-idle-review-rearm")).toHaveLength(0);
  });

  it("stays inert when auto-merge is off", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({ id: "FN-TEST-1466" })]]);
    const store = createStore(tasks, { autoMerge: false });
    const manager = makeManager(store, repo, vi.fn(() => true));

    await manager.recoverBranchMisboundInReviewTasks();

    expect(acquireTaskWorktree).not.toHaveBeenCalled();
  });

  it("refuses a card whose steps are not finished", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({
      id: "FN-TEST-1466",
      steps: [{ id: "s1", title: "implement", status: "done" }, { id: "s2", title: "review", status: "pending" }],
    })]]);
    const store = createStore(tasks);
    const manager = makeManager(store, repo, vi.fn(() => true));

    await manager.recoverBranchMisboundInReviewTasks();

    expect(acquireTaskWorktree).not.toHaveBeenCalled();
  });

  it("refuses a card with no approved gate row (nothing to re-compare)", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({ id: "FN-TEST-1466", workflowStepResults: [] })]]);
    const store = createStore(tasks);
    const manager = makeManager(store, repo, vi.fn(() => true));

    await manager.recoverBranchMisboundInReviewTasks();

    expect(acquireTaskWorktree).not.toHaveBeenCalled();
  });

  it("goes quiet after the attempt budget and narrates it once", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const stale = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({
      id: "FN-TEST-1466",
      sourceMetadata: { statusNoneIdleReviewRearm: { attempts: 3, firstAt: stale, lastAt: stale } },
    })]]);
    const store = createStore(tasks);
    const manager = makeManager(store, repo, vi.fn(() => true));

    await manager.recoverBranchMisboundInReviewTasks();
    await manager.recoverBranchMisboundInReviewTasks();

    expect(acquireTaskWorktree).not.toHaveBeenCalled();
    const rows = auditCalls(store).filter((row) => row.mutationType === "task:reconcile-status-none-idle-review-rearm");
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ outcome: "attempt-budget-exhausted" });
    expect(historyLines(store).filter((line) => line.includes("[status-none-rearm]"))).toHaveLength(1);
  });

  it("records worktree-recreate-failed when acquisition throws (deduped)", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({ id: "FN-TEST-1466" })]]);
    const store = createStore(tasks);
    const enqueueMerge = vi.fn(() => true);
    const manager = makeManager(store, repo, enqueueMerge);
    acquireTaskWorktree.mockRejectedValueOnce(new Error("registry unreachable"));

    await manager.recoverBranchMisboundInReviewTasks();

    expect(enqueueMerge).not.toHaveBeenCalled();
    const rows = auditCalls(store).filter((row) => row.mutationType === "task:reconcile-status-none-idle-review-rearm");
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ outcome: "worktree-recreate-failed" });
    // The episode was spent BEFORE the action: a failed acquire does not refund the attempt.
    const after = tasks.get("FN-TEST-1466")!;
    expect((after.sourceMetadata as Record<string, unknown>)?.statusNoneIdleReviewRearm).toMatchObject({ attempts: 1 });
  });

  it("AC4: the engine-backed immediate hook re-arms one card without the staleness floor", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({ id: "FN-TEST-1466", updatedAt: new Date().toISOString() })]]);
    const store = createStore(tasks);
    const enqueueMerge = vi.fn(() => true);
    const manager = makeManager(store, repo, enqueueMerge);

    const rearmed = await manager.recoverStatusNoneIdleReviewTaskById("FN-TEST-1466");

    expect(rearmed).toBe(true);
    expect(acquireTaskWorktree).toHaveBeenCalledTimes(1);
    expect(enqueueMerge).toHaveBeenCalledWith("FN-TEST-1466");
    const rows = auditCalls(store).filter((row) => row.mutationType === "task:reconcile-status-none-idle-review-rearm");
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ outcome: "rearmed" });
  });

  it("AC4: the immediate hook refuses a card outside the class", async () => {
    const repo = seedRepo("FN-TEST-1466");
    const tasks: TaskMap = new Map([["FN-TEST-1466", idleReviewTask({ id: "FN-TEST-1466", status: "failed", error: "boom" })]]);
    const store = createStore(tasks);
    const manager = makeManager(store, repo, vi.fn(() => true));

    const rearmed = await manager.recoverStatusNoneIdleReviewTaskById("FN-TEST-1466");

    expect(rearmed).toBe(false);
    expect(acquireTaskWorktree).not.toHaveBeenCalled();
  });
});