import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { SelfHealingManager } from "../../self-healing.js";
import * as branchConflicts from "../../execution/branch-conflicts.js";
import * as worktreePool from "../../worktree/worktree-pool.js";
import { activeSessionRegistry } from "../../agents/active-session-registry.js";
import { withBranchWriteProvenance } from "../branch-write-provenance-store-stub.js";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-4763",
    title: "t",
    description: "d",
    column: "in-review",
    branch: "fusion/fn-4763",
    worktree: "/tmp/test/.worktrees/fn-4763",
    paused: true,
    pausedReason: "branch-conflict-unrecoverable",
    userPaused: false,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    prInfo: { url: "u", number: 1, status: "open", title: "p", headBranch: "h", baseBranch: "b", commentCount: 0, mergeable: "conflicting" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as Task;
}

function store(t: Task): TaskStore & EventEmitter {
  const emitter = new EventEmitter();
  const settings = { globalPause: false, enginePaused: false, autoRecovery: { mode: "deterministic-only", maxRetries: 3 } } as Settings;
  return Object.assign(emitter, {
    getSettings: vi.fn(async () => settings),
    getTask: vi.fn(async (id: string) => (id === t.id ? t : null)),
    listTasks: vi.fn(async ({ column }: { column?: string } = {}) => (column ? [t] : [t])),
    updateTask: vi.fn(withBranchWriteProvenance(async (_id: string, updates: Partial<Task>) => Object.assign(t, updates))),
    moveTask: vi.fn(async (_id: string, column: Task["column"]) => {
      t.column = column;
      return t;
    }),
    logEntry: vi.fn(async () => undefined),
    appendAgentLog: vi.fn(async () => undefined),
    clearStaleExecutionStartBranchReferences: vi.fn(() => []),
    recordRunAuditEvent: vi.fn(async () => undefined),
    walCheckpoint: vi.fn(() => ({ busy: 0, log: 0, checkpointed: 0 })),
    getRootDir: vi.fn(() => "/tmp/test"),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore & EventEmitter;
}

describe("reliability interaction: pr conflict reclaim", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    activeSessionRegistry.clear();
    vi.spyOn(worktreePool, "isUsableTaskWorktree").mockResolvedValue(true);
  });

  it("reclaims conflicting PR candidate during maintenance helper", async () => {
    const t = task();
    const s = store(t);
    vi.spyOn(branchConflicts, "inspectBranchConflict").mockResolvedValue({ kind: "stale" } as any);
    const manager = new SelfHealingManager(s as any, { rootDir: "/tmp/test" } as any);
    const count = await manager.reclaimPrConflicts();
    expect(count).toBe(0);
    expect(branchConflicts.inspectBranchConflict).toHaveBeenCalled();
  });

  it("skips active heartbeat-style session during pr conflict reclaim", async () => {
    const t = task();
    const s = store(t);
    activeSessionRegistry.registerPath(t.worktree!, { taskId: t.id, kind: "executor", ownerKey: t.id });
    const manager = new SelfHealingManager(s as any, { rootDir: "/tmp/test" } as any);
    const result = await manager.reclaimPrConflictForTask(t.id);
    expect(result).toEqual({ outcome: "skipped", reason: "active-session" });
  });

  it("keeps paused-review reclaim path resumable", async () => {
    const t = task({ updatedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
    const s = store(t);
    vi.spyOn(branchConflicts, "inspectBranchConflict").mockResolvedValue({ kind: "reclaimable", livePath: t.worktree, tipSha: "abc123", taskAttributedCommitCount: 2, strandedCommits: [{ sha: "abc123" }] } as any);
    const manager = new SelfHealingManager(s as any, { rootDir: "/tmp/test" } as any);
    const result = await manager.reclaimPrConflictForTask(t.id);
    expect(result.outcome).toBe("reclaimed");
    /*
    FNXC:LifecycleContainment 2026-09-13-00:25 (RUFU-231 stale-seam reconciliation):
    Pre-FN-217 a reclaimed paused-review card was moved backward to `in-progress` to re-run
    its steps. Recovery moves may no longer rehome a card out of a terminal-until-merged
    lane: the contained rebound retains it in `in-review` and resumability is carried by the
    preserved step progress, not by the lane. The reclaim itself (branch re-pin below) is
    unchanged.

    FNXC:LifecycleContainment 2026-10-04-15:20:
    origin/main independently converged on the same contained outcome — PR-conflict recovery
    repairs its checkout in the review role; it does not auto-move a review card backward.
    */
    expect(t.column).toBe("in-review");
    expect(s.updateTask).toHaveBeenCalledWith(t.id, expect.objectContaining({
      branch: "fusion/fn-4763",
      branchWriteOrigin: "engine",
    }));
  });
});
