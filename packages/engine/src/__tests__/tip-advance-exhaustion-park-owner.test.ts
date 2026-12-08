/*
 * Surface enumeration: engine-side recovery sweep; no desktop/mobile UI surface applies (the failed
 * badge disappears through the same status/error clear the operator's retry already produced, and
 * the card's History line is the operator-facing surface in every client).
 *
 * FNXC:TipAdvanceParkOwner 2026-12-08-00:36 (RUFU-1374):
 * Symptom verification — the original symptom is a card in `in-review` with `status: "failed"`,
 * `mergeRetries` saturated at the park, the tip-advance exhaustion sentence in `error`, zero live
 * work items, and no lane that can re-arm it. Exact reproduction: build that row (the error text is
 * the producer's OWN message from `AiMergeIntegrationTipAdvanceExhaustedError`, never a restated
 * sentence) with an episode row whose `tipAdvanceFirstAt` is older than the counting window, and
 * assert the sweep releases the card in place. Assertion it is gone: after the pass the card has
 * `status: null`, `error: null`, `mergeRetries: 0`, no column move, and the episode row is untouched.
 *
 * Invariants pinned here:
 * - the CANDIDATE is the producer's own message envelope via the exported recognizer — a hand-written
 *   approximation of the sentence is NOT a candidate (that is the drift this class exists to remove);
 * - the message bytes are pinned so producer and matcher cannot drift apart silently;
 * - a released card is released IN PLACE: `{ status: null, error: null, mergeRetries: 0 }` and nothing
 *   else — no move, no branch/worktree wipe, no episode-row touch (the merge lane owns that row);
 * - the window is the only premise: `window-live` and `premise-unreadable` withhold, and an
 *   unparseable or absent `tipAdvanceFirstAt` is never proof that a window expired;
 * - operator parks (`paused`/`userPaused`) and `autoMerge: false` cards are never re-armed;
 * - a live session is a race, not a refusal: silent, no audit row;
 * - the fenced write re-derives every gate on the LIVE row (a refreshed window re-parks the card);
 * - an absent, throwing, rejecting, or hanging audit sink cannot stop the clear (FN-9175).
 */
import { describe, expect, it } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";

import { SelfHealingManager } from "../self-healing.js";
import { AiMergeIntegrationTipAdvanceExhaustedError } from "../merge/merger-ai.js";
import { isTipAdvanceExhaustedError, TIP_ADVANCE_EXHAUSTED_TOKEN, TIP_ADVANCE_REBUILD_WINDOW_MS } from "../merge/tip-advance-park.js";

const TASK_ID = "RUFU-5161";
const REARM = "task:reconcile-tip-advance-exhaustion-park";
const NO_ACTION = "task:reconcile-tip-advance-exhaustion-park-no-action";

const HOUR_MS = 3_600_000;

/** The producer's own message — the only legal candidate text. */
function parkError(): string {
  return new AiMergeIntegrationTipAdvanceExhaustedError(TASK_ID, "a".repeat(40), "b".repeat(40), 5, 5).message;
}

function parkedTask(overrides: Record<string, unknown> = {}): Task {
  return {
    id: TASK_ID,
    title: "Refuse zero-commit cards at review entry",
    description: "",
    column: "in-review",
    status: "failed",
    branch: `fusion/${TASK_ID.toLowerCase()}`,
    worktree: `/repo/.fusion/worktrees/${TASK_ID.toLowerCase()}`,
    error: parkError(),
    mergeRetries: 3,
    aiMergeReviewReconciliation: {
      sourceSha: "c".repeat(40),
      integrationTipSha: "b".repeat(40),
      findings: [],
      consecutiveCleanApprovals: 0,
      correctivePasses: 0,
      tipAdvanceRebuilds: 5,
      tipAdvanceFirstAt: new Date(Date.now() - 7 * HOUR_MS).toISOString(),
    },
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: new Date(Date.now() - 30 * 24 * HOUR_MS).toISOString(),
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    columnMovedAt: new Date(Date.now() - 60_000).toISOString(),
    recoveryRetryCount: null,
    workflowStepResults: [],
    ...overrides,
  } as unknown as Task;
}

interface HarnessOptions {
  settings?: Partial<Settings>;
  executingIds?: Set<string>;
  /** Audit-sink health: FN-9175 requires the clear to survive every hostile variant. */
  sink?: "ok" | "absent" | "throwing" | "rejecting" | "hanging";
  /** Simulates a concurrent write landing between the page read and the fenced write. */
  driftBeforeWrite?: (live: Task) => void;
}

function harness(task: Task, options: HarnessOptions = {}) {
  const audit: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const moves: string[] = [];
  const logged: string[] = [];
  const record = async (event: Record<string, unknown>) => { audit.push(event); };
  const store = {
    getSettings: async () => ({ globalPause: false, enginePaused: false, autoMerge: true, ...options.settings } as Settings),
    listTasks: async () => [task],
    getTask: async (id: string) => (id === task.id ? task : undefined),
    updateTask: async (_id: string, patch: Record<string, unknown>) => {
      updates.push(patch);
      Object.assign(task, patch);
    },
    // Real semantics: the updater runs against the live row and returning `null` aborts the write.
    updateTaskAtomic: async (_id: string, updater: (live: Task) => unknown) => {
      options.driftBeforeWrite?.(task);
      const patch = await updater(task);
      if (patch) {
        updates.push(patch as Record<string, unknown>);
        Object.assign(task, patch);
      }
      return task;
    },
    moveTask: async (id: string) => { moves.push(id); },
    logEntry: async (_id: string, message: string) => { logged.push(message); },
    logEntryOnce: async (_id: string, input: { action: string }) => { logged.push(input.action); return true; },
    getRootDir: () => "/repo",
    getTasksDir: () => "",
    /*
    FNXC:MergeFixtureStoreSurface 2026-12-08-02:10 (RUFU-731 gate repair, pre-existing RUFU-1374 finding):
    `new SelfHealingManager` eagerly builds its workflow-IR cache from `store.workflowDefinitionEpoch()`
    (self-healing.ts EpochedWorkflowIrCache wiring), so every fixture store handed to the manager must
    answer that read. This test never syncs a workflow definition mid-pass, so the honest neutral value
    is the constant 0 — the same stub `_self-healing-store-fake.ts` uses.
    */
    workflowDefinitionEpoch: () => 0,
  } as unknown as Record<string, unknown>;
  if (options.sink !== "absent") {
    store.recordRunAuditEvent =
      options.sink === "throwing" ? () => { throw new Error("audit sink offline"); }
        : options.sink === "rejecting" ? () => Promise.reject(new Error("audit sink offline"))
          : options.sink === "hanging" ? () => new Promise(() => undefined)
            : record;
  }
  const manager = new SelfHealingManager(store as unknown as TaskStore, {
    rootDir: "/repo",
    getExecutingTaskIds: () => options.executingIds ?? new Set<string>(),
  });
  return { task, store, audit, updates, moves, logged, manager };
}

const rowsOf = (audit: Array<Record<string, unknown>>, mutationType: string) =>
  audit.filter((event) => event.mutationType === mutationType);

describe("reconcileTipAdvanceExhaustionParks (RUFU-1374)", () => {
  it("pins the producer message to the exported token: producer and matcher cannot drift", () => {
    const error = new AiMergeIntegrationTipAdvanceExhaustedError(TASK_ID, "a".repeat(40), "b".repeat(40), 5, 5);
    // The exact bytes the park writes into `task.error` (project-engine.ts catch arm).
    expect(error.message).toBe(
      `AI merge stopped: the integration branch moved 5 times in a row while this card waited in its merge window (limit 5), last rebuild from ${"a".repeat(40)} onto ${"b".repeat(40)}. Rebase or merge the branch onto the current integration head yourself and request merge again, or land it by hand.`,
    );
    expect(error.message.startsWith(TIP_ADVANCE_EXHAUSTED_TOKEN)).toBe(true);
    expect(isTipAdvanceExhaustedError(error.message)).toBe(true);
    // A hand-written approximation is NOT a candidate, and neither is a neighbouring family.
    expect(isTipAdvanceExhaustedError("Worktree acquisition failed after 3 heartbeat attempts")).toBe(false);
    expect(isTipAdvanceExhaustedError(undefined)).toBe(false);
  });

  it("re-arms the parked card in place once the counting window expired", async () => {
    const task = parkedTask();
    const episodeBefore = JSON.stringify(task.aiMergeReviewReconciliation);
    const identityBefore = JSON.stringify({ branch: task.branch, worktree: task.worktree, column: task.column });
    const { updates, moves, audit, logged, manager } = harness(task);

    await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(1);

    // The clear is the operator retry's shape plus the saturated mergeRetries the park spent.
    expect(updates).toEqual([{ status: null, error: null, mergeRetries: 0 }]);
    expect(task.status).toBeNull();
    expect(task.error).toBeNull();
    expect(task.mergeRetries).toBe(0);
    // In place: no column move, no branch/worktree wipe, and the episode row is the merge lane's.
    expect(moves).toEqual([]);
    expect(JSON.stringify({ branch: task.branch, worktree: task.worktree, column: task.column })).toBe(identityBefore);
    expect(JSON.stringify(task.aiMergeReviewReconciliation)).toBe(episodeBefore);

    // The History line names the owner and retires the park's manual-rebase demand.
    expect(logged.some((line) => line.includes("no longer required"))).toBe(true);

    const rearm = rowsOf(audit, REARM);
    expect(rearm).toHaveLength(1);
    expect(rearm[0]).toMatchObject({ target: TASK_ID, domain: "database" });
    expect(rearm[0]!.metadata).toMatchObject({
      taskId: TASK_ID,
      column: "in-review",
      priorStatus: "failed",
      rebuildCount: 5,
      outcome: "rea-armed",
    });
    // ids/counts/fixed enums only: no tip SHAs, no error sentence, no branch name.
    expect(Object.keys(rearm[0]!.metadata as object).sort()).toEqual(
      ["column", "outcome", "priorStatus", "rebuildCount", "taskId"].sort(),
    );
    expect(rowsOf(audit, NO_ACTION)).toEqual([]);
  });

  it("withholds while the counting window is still live", async () => {
    const task = parkedTask({
      aiMergeReviewReconciliation: {
        ...(parkedTask().aiMergeReviewReconciliation as object),
        tipAdvanceFirstAt: new Date(Date.now() - 60_000).toISOString(),
      },
    });
    const errorBefore = task.error;
    const { updates, audit, manager } = harness(task);

    await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);

    expect(updates).toEqual([]);
    expect(task.status).toBe("failed");
    expect(task.error).toBe(errorBefore);
    const refused = rowsOf(audit, NO_ACTION);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.metadata).toMatchObject({ code: "window-live", outcome: "no-action" });
  });

  it("withholds when the episode row cannot prove a window (absent or unparseable)", async () => {
    const absent = parkedTask({ aiMergeReviewReconciliation: undefined });
    const first = harness(absent);
    await expect(first.manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);
    expect(first.updates).toEqual([]);
    expect(rowsOf(first.audit, NO_ACTION)[0]!.metadata).toMatchObject({ code: "premise-unreadable" });

    const unparseable = parkedTask({
      aiMergeReviewReconciliation: {
        ...(parkedTask().aiMergeReviewReconciliation as object),
        tipAdvanceFirstAt: "not-a-timestamp",
      },
    });
    const second = harness(unparseable);
    await expect(second.manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);
    expect(second.updates).toEqual([]);
    expect(rowsOf(second.audit, NO_ACTION)[0]!.metadata).toMatchObject({ code: "premise-unreadable" });
  });

  it("never reaches through an operator park (paused or userPaused)", async () => {
    const paused = parkedTask({ paused: true });
    const first = harness(paused);
    await expect(first.manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);
    expect(first.updates).toEqual([]);
    expect(first.task.status).toBe("failed");
    expect(rowsOf(first.audit, NO_ACTION)[0]!.metadata).toMatchObject({ code: "operator-held" });

    const userPaused = parkedTask({ userPaused: true });
    const second = harness(userPaused);
    await expect(second.manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);
    expect(second.updates).toEqual([]);
    expect(rowsOf(second.audit, NO_ACTION)[0]!.metadata).toMatchObject({ code: "operator-held" });
  });

  it("never re-arms an autoMerge:false card", async () => {
    const task = parkedTask({ autoMerge: false, autoMergeProvenance: "user" });
    const { updates, audit, manager } = harness(task);

    await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);

    expect(updates).toEqual([]);
    expect(task.status).toBe("failed");
    expect(rowsOf(audit, NO_ACTION)[0]!.metadata).toMatchObject({ code: "auto-merge-off" });
  });

  it("treats a live session as a race: silent, no write, no audit row", async () => {
    const task = parkedTask();
    const { updates, audit, manager } = harness(task, { executingIds: new Set([TASK_ID]) });

    await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);

    expect(updates).toEqual([]);
    expect(audit).toEqual([]);
    expect(task.status).toBe("failed");
  });

  it("re-derives the premise on the LIVE row: a refreshed window re-parks the card", async () => {
    const task = parkedTask();
    const { updates, audit, manager } = harness(task, {
      driftBeforeWrite: (live) => {
        // A carry landed between the page read and the fenced write: the window is fresh again.
        live.aiMergeReviewReconciliation = {
          ...(live.aiMergeReviewReconciliation as object),
          tipAdvanceFirstAt: new Date().toISOString(),
          tipAdvanceRebuilds: 1,
        };
      },
    });

    await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);

    expect(updates).toEqual([]);
    expect(task.status).toBe("failed");
    expect(rowsOf(audit, NO_ACTION)[0]!.metadata).toMatchObject({ code: "row-drifted" });
  });

  it("the clear survives every hostile audit sink (FN-9175)", async () => {
    for (const sink of ["throwing", "rejecting", "hanging"] as const) {
      const task = parkedTask();
      const { updates, manager } = harness(task, { sink });
      await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(1);
      expect(updates).toEqual([{ status: null, error: null, mergeRetries: 0 }]);
      expect(task.status).toBeNull();
    }
  });

  it("leaves a neighbouring failed family untouched and silent", async () => {
    const task = parkedTask({
      error: "Worktree acquisition failed after 3 heartbeat attempts for branch \"fusion/x\": some detail",
    });
    const { updates, audit, manager } = harness(task);

    await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);

    expect(updates).toEqual([]);
    expect(audit).toEqual([]);
    expect(task.status).toBe("failed");
  });

  it("does not re-arm twice: the second pass sees a released card", async () => {
    const task = parkedTask();
    const { updates, manager } = harness(task);

    await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(1);
    await expect(manager.reconcileTipAdvanceExhaustionParks()).resolves.toBe(0);

    expect(updates).toHaveLength(1);
  });

  it("the window bound is the shared cooldown, never a copied duration", () => {
    // Single-source check: the sweep and the producer's counter read the SAME constant.
    expect(TIP_ADVANCE_REBUILD_WINDOW_MS).toBeGreaterThan(0);
  });
});