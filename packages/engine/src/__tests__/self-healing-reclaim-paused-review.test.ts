import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import * as branchConflicts from "../execution/branch-conflicts.js";
import {
  isUsableTaskWorktree,
  relocateReclaimableWorktreeIntoRoot,
  removeWorktree,
} from "../worktree/worktree-pool.js";
import { withBranchWriteProvenance } from "./branch-write-provenance-store-stub.js";

/*
FNXC:EngineTests 2026-07-20-23:55:
Reclaim runs real worktree remove/relocate unless the pool is mocked. Mirror the
self-healing suite mocks so these unit tests stay hermetic.
*/
vi.mock("../worktree/worktree-pool.js", () => ({
  isUsableTaskWorktree: vi.fn().mockResolvedValue(true),
  classifyTaskWorktree: vi.fn().mockResolvedValue({ ok: false, classification: "missing", reason: "test" }),
  removeWorktree: vi.fn().mockResolvedValue(undefined),
  relocateReclaimableWorktreeIntoRoot: vi.fn(async ({ sourcePath }: { sourcePath: string }) => ({
    kind: "ready",
    path: sourcePath,
    relocated: false,
  })),
  getRegisteredWorktreePaths: vi.fn().mockReturnValue([]),
  getRegisteredWorktreeBranchMap: vi.fn().mockReturnValue(new Map()),
  resolveWorktreeBackend: vi.fn().mockReturnValue({ kind: "native" }),
  scanIdleWorktrees: vi.fn().mockResolvedValue([]),
  scanOrphanedBranches: vi.fn().mockResolvedValue([]),
}));

function createStore(): TaskStore & EventEmitter {
  const emitter = new EventEmitter() as TaskStore & EventEmitter;
  (emitter as any).getSettings = vi.fn().mockResolvedValue({ globalPause: false, enginePaused: false, autoMerge: true });
  (emitter as any).listTasks = vi.fn();
  (emitter as any).getTask = vi.fn().mockResolvedValue({ column: "in-review" });
  (emitter as any).updateTask = vi.fn(withBranchWriteProvenance(async () => undefined));
  /*
  FNXC:BranchConflictRecoveryFence 2026-10-08-13:30 (merge origin/main): this spy is restored from the merge base.
  This line deleted it together with its own call-site assertion; upstream FN-9512's refusal test needs the spy to
  EXIST in order to assert that no atomic write happened. A missing spy makes `not.toHaveBeenCalled()` throw
  "undefined is not a spy", which reads as a code failure rather than a proven absence.
  */
  (emitter as any).updateTaskAtomic = vi.fn(async (id: string, updater: (task: Task) => Partial<Task> | null) => {
    const suffix = id.toLowerCase();
    const current = {
      id,
      branch: `fusion/${suffix}`,
      worktree: `/tmp/${suffix}`,
      status: "failed",
      error: undefined,
      paused: true,
      pausedReason: "branch-conflict-unrecoverable",
      userPaused: undefined,
    } as Task;
    const patch = updater(current);
    if (patch) await (emitter as any).updateTask(id, patch);
    return { ...current, ...patch };
  });
  (emitter as any).moveTask = vi.fn().mockResolvedValue(undefined);
  (emitter as any).handoffToReview = vi.fn().mockImplementation(async (taskId: string) => {
    await (emitter as any).moveTask(taskId, "in-review");
  });
  (emitter as any).logEntry = vi.fn().mockResolvedValue(undefined);
  (emitter as any).recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
  /*
  FNXC:BranchConflictRecoveryFence 2026-10-07-17:53 (RUFU-308):
  FN-9434 moved the sweep's unrecoverable-pause write behind `updateTaskAtomic` so a refusal never
  burns recovery budget the fence did not spend, but this shared fixture factory was never given the
  seam. Every task reaching the pause branch therefore threw `this.store.updateTaskAtomic is not a
  function`, the sweep's own catch swallowed it, and the reclaim returned 0 before its handoff — the
  foreign-conflict case below could never observe its re-park. Red at base d97aab25c0, independent of
  RUFU-308.

  The real method re-reads the row inside the transaction, so the fixture resolves the live row from
  the same rows the sweep was handed by `listTasks` (its most recent resolutions, newest first) and
  falls back to `getTask`. That keeps the guard's live-row comparison honest without editing each test.
  */
  (emitter as any).updateTaskAtomic = vi.fn(async (_id: string, updater: (current: any) => any) => {
    const results = (emitter as any).listTasks.mock.results as Array<{ value: unknown }>;
    let current: any = undefined;
    for (const result of [...results].reverse()) {
      const rows = (await result.value) as Array<{ id: string }> | undefined;
      const hit = Array.isArray(rows) ? rows.find((row) => row?.id === _id) : undefined;
      if (hit) {
        current = hit;
        break;
      }
    }
    if (!current) current = await (emitter as any).getTask(_id);
    const updates = updater(current ?? {});
    if (updates) Object.assign(current ?? {}, updates);
    return current;
  });
  // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
  (emitter as any).workflowDefinitionEpoch = vi.fn(() => 0);
  return emitter;
}

describe("self-healing reclaim paused review", () => {
  let store: TaskStore & EventEmitter;
  let manager: SelfHealingManager;

  beforeEach(() => {
    store = createStore();
    manager = new SelfHealingManager(store, { rootDir: "/tmp/test" });
    vi.mocked(isUsableTaskWorktree).mockResolvedValue(true);
    vi.mocked(removeWorktree).mockResolvedValue(undefined as never);
    vi.mocked(relocateReclaimableWorktreeIntoRoot).mockImplementation(async ({ sourcePath }: { sourcePath: string }) => ({
      kind: "ready" as const,
      path: sourcePath,
      relocated: false,
    }));
    // FNXC:EngineTests 2026-07-20-23:55: in-review reclaim requires backward-move triple proof ok.
    vi.spyOn(manager as any, "evaluateBackwardMoveTripleProof").mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reclaims paused in-review branch conflict, clears paused state, and retains the card in its review lane with audit metadata", async () => {
    (store.listTasks as any)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "FN-4485", column: "in-review", checkedOutBy: null, branch: "fusion/fn-4485", worktree: "/tmp/fn-4485", paused: true, pausedReason: "branch-conflict-unrecoverable", status: "failed", lineageId: "lin-1" },
      ]);
    vi.spyOn(branchConflicts, "inspectBranchConflict").mockResolvedValueOnce({
      kind: "reclaimable",
      livePath: "/tmp/fn-4485",
      tipSha: "abc123def456",
      taskAttributedCommitCount: 0,
      strandedCommits: [],
    } as any);

    const recovered = await manager.reclaimSelfOwnedBranchConflicts();

    expect(recovered).toBe(1);
    expect(store.updateTask).toHaveBeenCalledWith("FN-4485", expect.objectContaining({ paused: false, pausedReason: undefined, status: null, error: null }));
    /*
    FNXC:LifecycleContainment 2026-09-13 (RUFU-231 test reconciliation):
    FN-207/FN-217 removed backward-move authority from recovery reasons: the reclaimed card is
    retained in its CURRENT lane (only a REVISE transition moves a card backward). The pre-
    containment `moveTask(FN-4485, "in-progress")` expectation asserted a move the lifecycle
    contract now refuses; the re-queue signal is the cleared paused/status/error state plus the
    retention log, and the checkout itself was destroyed by the reclaim.
    */
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.logEntry).toHaveBeenCalledWith("FN-4485", expect.stringContaining("Lifecycle recovery retained in 'in-review'"));
    expect(store.logEntry).toHaveBeenCalledWith("FN-4485", expect.stringContaining("[recovery] reclaim-paused-review"));
    expect((store as any).recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "branch:auto-reclaim",
      metadata: expect.objectContaining({ recoveredFromPaused: true, previousPausedReason: "branch-conflict-unrecoverable" }),
    }));
  });

  it("reclaims paused in-progress branch-conflict task without moving columns", async () => {
    const activeStore = { listActiveHeartbeatRuns: vi.fn().mockResolvedValue([{ startedAt: new Date().toISOString(), contextSnapshot: { taskId: "FN-9998" } }]) } as any;
    manager = new SelfHealingManager(store, { rootDir: "/tmp/test", agentStore: activeStore });
    vi.mocked(isUsableTaskWorktree).mockResolvedValue(true);
    vi.spyOn(manager as any, "evaluateBackwardMoveTripleProof").mockResolvedValue({ ok: true });

    (store.listTasks as any)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "FN-4486", column: "in-progress", checkedOutBy: null, branch: "fusion/fn-4486", worktree: "/tmp/fn-4486", paused: true, pausedReason: "branch-conflict-unrecoverable", status: "failed" },
        { id: "FN-9998", column: "in-progress", checkedOutBy: null, branch: "fusion/fn-9998", worktree: "/tmp/fn-9998", paused: true, pausedReason: "branch-conflict-unrecoverable", status: "failed" },
      ])
      .mockResolvedValueOnce([]);
    vi.spyOn(branchConflicts, "inspectBranchConflict").mockResolvedValueOnce({ kind: "fully-subsumed", livePath: "/tmp/fn-4486", tipSha: "abc123def456" } as any);

    const recovered = await manager.reclaimSelfOwnedBranchConflicts();

    expect(recovered).toBe(1);
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-4486", "todo", expect.anything());
    expect((store.updateTask as any).mock.calls.some((call: any[]) => call[0] === "FN-9998")).toBe(false);
  });

  it("leaves foreign conflicts parked", async () => {
    (store.listTasks as any)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "FN-4487", column: "in-review", checkedOutBy: null, branch: "fusion/fn-4487", worktree: "/tmp/fn-4487", paused: true, pausedReason: "branch-conflict-unrecoverable", status: "failed" },
      ]);
    vi.spyOn(branchConflicts, "inspectBranchConflict").mockResolvedValueOnce({
      kind: "live-foreign",
      livePath: "/tmp/foreign",
      error: new branchConflicts.BranchConflictError({
        branchName: "fusion/fn-4487",
        conflictingWorktreePath: "/tmp/foreign",
        existingTipSha: "abc123",
        strandedCommits: [{ sha: "abc123", subject: "foreign" }],
        startPoint: "main",
        recommendedAction: "manual",
      }),
    } as any);

    const recovered = await manager.reclaimSelfOwnedBranchConflicts();

    /*
     * FNXC:BranchConflictRecoveryFence 2026-10-06-17:44:
     * A foreign live conflict is refused before any recovery mutation. FN-9512 may reseed only
     * self-owned, fenced recoverable work; this fixture proves a foreign checkout remains untouched.
     */
    expect(recovered).toBe(0);
    expect((store as any).updateTaskAtomic).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("does not reclaim userPaused tasks without branch-conflict paused reason", async () => {
    (store.listTasks as any)
      .mockResolvedValueOnce([
        { id: "FN-4488", column: "todo", checkedOutBy: null, branch: "fusion/fn-4488", worktree: "/tmp/fn-4488", userPaused: true, paused: true, pausedReason: undefined },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const inspectSpy = vi.spyOn(branchConflicts, "inspectBranchConflict");
    const recovered = await manager.reclaimSelfOwnedBranchConflicts();

    expect(recovered).toBe(0);
    expect(inspectSpy).not.toHaveBeenCalled();
  });

  it("does not reclaim userPaused tasks even when pausedReason is branch-conflict-unrecoverable", async () => {
    (store.listTasks as any)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "FN-4490", column: "in-progress", checkedOutBy: null, branch: "fusion/fn-4490", worktree: "/tmp/fn-4490", userPaused: true, paused: true, pausedReason: "branch-conflict-unrecoverable" },
      ])
      .mockResolvedValueOnce([]);

    const inspectSpy = vi.spyOn(branchConflicts, "inspectBranchConflict");
    const recovered = await manager.reclaimSelfOwnedBranchConflicts();

    expect(recovered).toBe(0);
    expect(inspectSpy).not.toHaveBeenCalled();
  });
});
