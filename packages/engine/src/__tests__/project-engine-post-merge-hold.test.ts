import { describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { ProjectEngine } from "../project-engine.js";
import { executingTaskLock } from "../agents/active-session-registry.js";
import * as pushRecovery from "../merge/recover-confirmed-merge-push.js";

import {
  MAX_POST_MERGE_GATE_RESEED_ATTEMPTS,
} from "../merge/post-merge-gate-reseed.js";

/*
FNXC:PostMergeEvidenceHold 2026-10-03-23:32:
Exercise the actual shared sweep/pump admission methods: already-landed tasks must stop spinning
on existing post-merge evidence, without deleting results, fabricating approval, or losing merge proof.
*/
function fixture(status = "failed", verdict: string | undefined = "REVISE") {
  const task = {
    id: "FN-post-merge-hold", column: "in-review", status: "landing", updatedAt: "2026-10-03T23:32:00Z",
    steps: [], mergeDetails: { mergeConfirmed: true, commitSha: "landed" },
    enabledWorkflowSteps: ["post-merge-verification"],
    workflowStepResults: [{ workflowStepId: "post-merge-verification", phase: "post-merge", status, verdict }],
  } as unknown as Task;
  const selection = { workflowId: "builtin:coding", stepIds: task.enabledWorkflowSteps! };
  const store = {
    getTaskWorkflowSelection: () => selection,
    getTaskWorkflowSelectionAsync: async () => selection,
    updateTaskAtomic: vi.fn(async (_id: string, update: (task: Task) => Partial<Task> | null) => {
      const patch = update(task);
      return patch ? Object.assign(task, patch) : null;
    }),
    logEntry: vi.fn(async () => undefined),
  } as unknown as TaskStore;
  const self = {
    isMergePending: vi.fn(async () => false), mergeActive: new Set<string>(),
    mergeQueue: [] as string[], capacityDeferredMergeTaskIds: new Set<string>(),
  };
  const methods = ProjectEngine.prototype as unknown as {
    resolveMergeGateBlocker: (store: TaskStore, task: Task, settings: Settings) => Promise<string | undefined>;
    canMergeTask: (task: Task, budget: number, columns: undefined, backoff: boolean, blocker: string | undefined) => boolean;
  };
  const poll = async () => {
    const blocker = await methods.resolveMergeGateBlocker.call(self, store, task, {} as Settings);
    return methods.canMergeTask.call(self, task, 3, undefined, false, blocker);
  };
  return { task, store, self, poll };
}

describe("landed task post-merge holds", () => {
  it("checks remote delivery before failed evidence blocks merge admission", async () => {
    const recovery = vi.spyOn(pushRecovery, "recoverConfirmedMergePush").mockResolvedValue(undefined);
    try {
      const { task, store, poll } = fixture();
      expect(await poll()).toBe(false);
      expect(recovery).toHaveBeenCalledWith(store, task, {});
      expect(task.workflowStepResults![0].verdict).toBe("REVISE");
    } finally {
      recovery.mockRestore();
    }
  });

  it("schedules a due evidence recheck once while keeping the merge queue blocked", async () => {
    const { task, store, poll } = fixture();
    task.status = undefined;
    task.autoMerge = true;
    task.workflowStepResults![0].completedAt = new Date(Date.now() - 20 * 60_000).toISOString();
    const items: unknown[] = [];
    Object.assign(store, {
      getTask: vi.fn(async () => task), getSettings: vi.fn(async () => ({})),
      listWorkflowWorkItemsForTask: vi.fn(async () => items),
      seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(async (input) => {
        if (items.length) return { seeded: false };
        items.push(input); return { seeded: true };
      }),
    });
    for (let n = 0; n < 3; n++) expect(await poll()).toBe(false);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ nodeId: "post-merge-verification", sourceColumn: "in-review", targetColumn: "in-review" });
    expect(task.workflowStepResults![0]).toMatchObject({ status: "failed", verdict: "REVISE" });
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
  });

  it.each(["failed", "pending", "skipped"])("does not repeatedly admit %s evidence or report active landing", async (status) => {
    const { task, store, poll } = fixture(status);
    const evidence = structuredClone(task.workflowStepResults);
    for (let i = 0; i < 5; i++) expect(await poll()).toBe(false);
    expect(task.status).toBeNull();
    expect(task.column).toBe("in-review");
    expect(task.mergeDetails).toEqual({ mergeConfirmed: true, commitSha: "landed" });
    expect(task.workflowStepResults).toEqual(evidence);
    expect(store.updateTaskAtomic).toHaveBeenCalledTimes(1);
    expect(store.logEntry).toHaveBeenCalledTimes(1);
  });

  it("keeps archived skipped evidence visible and outside merge admission", async () => {
    const { task, store, poll } = fixture("skipped");
    Object.assign(task.workflowStepResults![0], {
      remediationArchivedAt: "2026-10-04T03:11:56Z",
      remediationArchivedFromStatus: "failed",
    });
    const evidence = structuredClone(task.workflowStepResults);

    expect(await poll()).toBe(false);
    expect(task.column).toBe("in-review");
    expect(task.workflowStepResults).toEqual(evidence);
    expect((store as unknown as { seedWorkspaceCodeReviewContinuationIfIdle?: unknown }).seedWorkspaceCodeReviewContinuationIfIdle).toBeUndefined();
  });

  it("re-admits finalization only when the real gate produces approval", async () => {
    const { task, poll } = fixture();
    expect(await poll()).toBe(false);
    Object.assign(task.workflowStepResults![0], { status: "passed", verdict: "APPROVE" });
    expect(await poll()).toBe(true);
  });

  it("still admits absent evidence so existing graph-resume recovery can run", async () => {
    const { task, store, poll } = fixture();
    task.workflowStepResults = [];
    expect(await poll()).toBe(true);
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
  });

  it.each(["paused", "userPaused"] as const)("does not mutate a %s task", async (key) => {
    const { task, store, poll } = fixture();
    task[key] = true;
    expect(await poll()).toBe(false);
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
  });

  it("does not clear a live merge owner's activity", async () => {
    const { task, store, self, poll } = fixture();
    self.isMergePending.mockResolvedValue(true);
    expect(await poll()).toBe(false);
    expect(task.status).toBe("landing");
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
  });

  it("does not clear a live executor's activity", async () => {
    const { task, store, poll } = fixture();
    executingTaskLock.tryClaim(task.id);
    try {
      expect(await poll()).toBe(false);
      expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    } finally { executingTaskLock.release(task.id); }
  });

  it("keeps a merge claim that races the initial liveness read", async () => {
    const { task, store, self, poll } = fixture();
    store.updateTaskAtomic = vi.fn(async (_id, update) => {
      self.mergeActive.add(task.id);
      expect(update(task)).toBeNull();
      return null;
    }) as never;
    expect(await poll()).toBe(false);
    expect(task.status).toBe("landing");
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("does not admit duplicate gate results even if one is approved", async () => {
    const { task, poll } = fixture();
    task.workflowStepResults!.push({ ...task.workflowStepResults![0], status: "passed", verdict: "APPROVE" });
    expect(await poll()).toBe(false);
    expect(task.workflowStepResults).toHaveLength(2);
  });

  it("preserves a concurrent task-state change at the atomic write", async () => {
    const { task, store, poll } = fixture();
    store.updateTaskAtomic = vi.fn(async (_id, update) => {
      const current = { ...task, paused: true, updatedAt: "later" };
      expect(update(current)).toBeNull();
      return null;
    }) as never;
    expect(await poll()).toBe(false);
    expect(store.logEntry).not.toHaveBeenCalled();
    expect(task.status).toBe("landing");
  });
});

/*
FNXC:TerminalReseedSurface 2026-11-29-04:05 (RUFU-610 steps 4-5):
The merge pump is the lane that runs every tick for a landed card, and until now it threw the seam's result
away. These fixtures hold the paired contract for surfacing a terminal refusal HERE: the operator is told, the
blocker sentence gains the machine-readable terminal marker, and NOTHING about the card's lifecycle moves - no
completion, no column change, no pause, no fabricated approval - because the merge blocker must keep standing
so auto-merge defers rather than force-merging with the gate unanswered. The transient half is the other side
of the same contract: a card waiting on a live reviewer or a live checkout lease must keep the exact
unsuffixed sentence it shipped with, or every healthy card starts looking unreachable.
*/
describe("a terminal post-merge re-seed refusal at the merge pump", () => {
  const GATE = "post-merge-verification";
  const MINUTE = 60_000;

  /** Seam-provenance dead rows, all older than the card's `completedAt` minus `minutesBeforeNow`. */
  function doomedRows(count: number, minutesBeforeNow = 10) {
    return Array.from({ length: count }, (_, i) => ({
      kind: "task",
      nodeId: GATE,
      state: "failed",
      lastError: "workflow-continuation-failed",
      runId: `FN-post-merge-hold:post-merge-gate-reseed:${GATE}:${i}`,
      createdAt: new Date(Date.now() - (minutesBeforeNow - i) * MINUTE).toISOString(),
    }));
  }

  /** Wire a pump fixture that reaches the re-seed clamp: due rejected evidence plus a doomed population. */
  function seamFixture(rows: unknown[], opts: { completedMinutesAgo?: number } = {}) {
    const f = fixture();
    f.task.status = undefined;
    f.task.autoMerge = true;
    f.task.workflowStepResults![0].completedAt = new Date(
      Date.now() - (opts.completedMinutesAgo ?? 20) * MINUTE).toISOString();
    const mailbox: Array<{ content: string; metadata?: Record<string, unknown> }> = [];
    const noticeKeys: string[] = [];
    // The real mailbox dedupes on the idempotency key, so the fake must too: the bound this test is about is
    // the KEY (card + gate + refusal + cooldown bucket), not a process-local memo.
    const deliveredKeys = new Set<string>();
    const messageStore = {
      sendMessageOnce: vi.fn(async (msg: { content: string; metadata?: Record<string, unknown> }, key: string) => {
        noticeKeys.push(key);
        if (deliveredKeys.has(key)) return "deduped" as const;
        deliveredKeys.add(key);
        mailbox.push(msg);
        return "inserted" as const;
      }),
    };
    const seeds = vi.fn(async () => ({ seeded: false, reason: "post-merge-continuation-not-idle" }));
    Object.assign(f.store, {
      getTask: vi.fn(async () => f.task),
      getSettings: vi.fn(async () => ({})),
      listWorkflowWorkItemsForTask: vi.fn(async () => rows),
      seedWorkspaceCodeReviewContinuationIfIdle: seeds,
    });
    // The fake `this` stands in for a ProjectEngine, so the notice's mailbox accessor must exist on it.
    Object.assign(f.self, { getMessageStore: () => messageStore });
    const blocker = async () => await (ProjectEngine.prototype as unknown as {
      resolveMergeGateBlocker: (store: TaskStore, task: Task, settings: Settings) => Promise<string | undefined>;
    }).resolveMergeGateBlocker.call(f.self, f.store, f.task, {} as Settings);
    return { ...f, seeds, mailbox, noticeKeys, blocker };
  }

  it("tells the operator and marks the blocker when dispatches stopped producing evidence", async () => {
    const { task, store, seeds, mailbox, blocker } = seamFixture(doomedRows(3));
    const evidenceBefore = structuredClone(task.workflowStepResults);

    const reason = await blocker();

    // The operator handoff happened, naming this card and this refusal.
    expect(mailbox).toHaveLength(1);
    expect(mailbox[0]!.content).toContain(task.id);
    expect(mailbox[0]!.metadata).toMatchObject({ refusal: "rerun-budget-exhausted", workflowStepId: GATE });
    // The blocker keeps its original sentence and gains only the terminal marker suffix.
    expect(reason).toContain(`required post-merge evidence gate '${GATE}'`);
    expect(reason).toContain("[post-merge gate unreachable: ");
    expect(reason!.endsWith("rerun-budget-exhausted]")).toBe(true);
    // No seed, and no invented approval: the evidence row is exactly what the gate reported.
    expect(seeds).not.toHaveBeenCalled();
    expect(task.workflowStepResults).toEqual(evidenceBefore);
    // No lifecycle move of any kind. The card stays in review with its merge proof, unpaused and unfailed.
    expect(task.column).toBe("in-review");
    expect(task.paused).toBeFalsy();
    expect(task.userPaused).toBeFalsy();
    expect(task.status ?? null).toBeNull();
    expect(task.mergeDetails).toEqual({ mergeConfirmed: true, commitSha: "landed" });
    expect((store as unknown as { moveTask?: unknown }).moveTask).toBeUndefined();
    // And it is still excluded from merge admission - the publish-target candidate list is unchanged.
    expect((ProjectEngine.prototype as unknown as {
      canMergeTask: (t: Task, b: number, c: undefined, bo: boolean, bl: string | undefined) => boolean;
    }).canMergeTask.call({ isMergePending: async () => false, mergeActive: new Set(), mergeQueue: [],
      capacityDeferredMergeTaskIds: new Set() }, task, 3, undefined, false, reason)).toBe(false);
  });

  it("announces once per cooldown window when the pump keeps polling the same refusal", async () => {
    const { mailbox, noticeKeys, blocker } = seamFixture(doomedRows(3));

    await blocker();
    await blocker();

    // The pump polls every tick, so the seam is asked twice. The bound is the durable idempotency key, and an
    // unchanged refusal must therefore produce ONE mailbox row for identical keys, not one per poll.
    expect(noticeKeys).toHaveLength(2);
    expect(noticeKeys[1]).toBe(noticeKeys[0]);
    expect(mailbox).toHaveLength(1);
    expect(mailbox[0]!.metadata).toMatchObject({ refusal: "rerun-budget-exhausted" });
  });

  it("keeps the unsuffixed blocker sentence while a reviewer is still running", async () => {
    const { mailbox, blocker } = seamFixture([{
      kind: "task", nodeId: GATE, state: "running", lastError: null,
      runId: `FN-post-merge-hold:${GATE}#reviewer`, createdAt: new Date().toISOString(),
    }]);

    const reason = await blocker();

    expect(reason).toBeTruthy();
    expect(reason).not.toContain("[post-merge gate unreachable:");
    expect(mailbox).toHaveLength(0);
  });

  it("keeps the unsuffixed blocker sentence while another worker holds the checkout lease", async () => {
    const { task, mailbox, blocker } = seamFixture([]);
    // A lease renewed elsewhere is live ownership with no in-process session, so this is a transient refusal.
    Object.assign(task, { checkoutRunId: "other-worker", checkoutLeaseRenewedAt: new Date().toISOString() });

    const reason = await blocker();

    expect(reason).toBeTruthy();
    expect(reason).not.toContain("[post-merge gate unreachable:");
    expect(mailbox).toHaveLength(0);
  });

  it("marks nothing on a pass that seeded a fresh dispatch", async () => {
    // A due recheck with an empty population: the seam seeds, so the blocker must stay byte-identical.
    const { seeds, mailbox, blocker } = seamFixture([]);

    const reason = await blocker();

    expect(seeds).toHaveBeenCalledTimes(1);
    expect(reason).toBeTruthy();
    expect(reason).not.toContain("[post-merge gate unreachable:");
    expect(mailbox).toHaveLength(0);
  });

  it("converges a card that has produced no report at all, instead of dispatching forever", async () => {
    /*
    The production shape this card was written for: a card whose post-merge dispatch dies on every pass. Its
    only durable trace is the dead row, so before this change the pump seeded a fresh attempt indefinitely and
    the card never announced itself. Here each pass leaves another dead row and never a report, so the charge
    walks 0,1,2 and the pass that would be the fourth dispatch is refused and told.
    */
    const rows: unknown[] = [];
    const { mailbox, blocker } = seamFixture(rows);

    for (let pass = 0; pass < MAX_POST_MERGE_GATE_RESEED_ATTEMPTS; pass += 1) {
      const reason = await blocker();
      // Under the bound the sentence stays exactly what it was: a deferred wait, not an unreachable gate.
      expect(reason).toBeTruthy();
      expect(reason).not.toContain("[post-merge gate unreachable:");
      expect(mailbox).toHaveLength(0);
      // This pass dispatched (or tried to), and the attempt died without ever answering.
      rows.push({ kind: "task", nodeId: GATE, state: "failed", lastError: "workflow-continuation-failed",
        runId: `FN-post-merge-hold:post-merge-gate-reseed:${GATE}:${pass}`,
        createdAt: new Date(Date.now() - (5 - pass) * MINUTE).toISOString() });
    }

    // Every dispatch was charged, so the next pass is refused and the operator is told, once.
    const finalReason = await blocker();
    expect(finalReason).toContain("[post-merge gate unreachable: rerun-budget-exhausted]");
    expect(mailbox).toHaveLength(1);
  });
});
