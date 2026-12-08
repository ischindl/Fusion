import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BUILTIN_CODING_WORKFLOW_IR } from "@fusion/core";
import type { Settings, Task, WorkflowStepResult } from "@fusion/core";
import {
  __resetReviewLaneDeliveryGapEmitClaimsForTests,
  reconcileOrphanedPreMergeGateRows,
  reconcileReviewLaneMergeQueueGap,
  type ReviewLaneDeliveryGapDeps,
} from "../self-healing/reconcile-review-lane-delivery-gaps.js";

/*
FNXC:ReviewLaneDeliveryGaps 2026-11-27-19:55 (RUFU-1071, Steps 3-4):
Both owners are proven against the SAME fake store, because the two faces share their only load-bearing
reading — the card's own required-gate identity. The RUFU-1050 exemplar is reproduced exactly: a card that
lost Plan Review from its selection keeps its `plan-review / failed / REVISE` row while Code Review
approves, and the sweep must retire THAT row and nothing else. The refusals are asserted as emitted
records, not as console lines: a refusal the operator cannot see is the defect this card removes.
*/

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const STAMP = new Date(NOW).toISOString();

const AUTO_MERGE_ON = { autoMerge: true } as unknown as Settings;

function codingSelection(stepIds: string[]) {
  return { workflowId: "builtin:coding", stepIds };
}

function reviewRow(over: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: "code-review",
    status: "passed",
    verdict: "APPROVE",
    reviewKind: "content",
    completedAt: "2026-11-27T03:45:46.000Z",
    ...over,
  } as WorkflowStepResult;
}

function planReviewFailedRow(): WorkflowStepResult {
  return {
    workflowStepId: "plan-review",
    status: "failed",
    verdict: "REVISE",
    reviewKind: "plan",
    completedAt: "2026-11-16T17:19:40.000Z",
  } as WorkflowStepResult;
}

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1071",
    column: "in-review",
    steps: [],
    status: null,
    paused: false,
    pausedReason: null,
    userPaused: false,
    enabledWorkflowSteps: ["code-review"],
    workflowStepResults: [planReviewFailedRow(), reviewRow()],
    columnMovedAt: new Date(NOW - 3 * 60 * 60 * 1000).toISOString(),
    ...over,
  } as unknown as Task;
}

type FakeShape = {
  task?: Task | null;
  selection?: { workflowId: string; stepIds: string[] } | undefined;
  /** When set, the selection read rejects — the `read-failed` shape. */
  selectionThrows?: boolean;
  /** When false the store has NO selection reader at all — the `not-workflow-aware` shape. */
  workflowAware?: boolean;
  queue?: string[];
  enqueueThrows?: boolean;
  auditThrows?: boolean;
  historyThrows?: boolean;
  /** A live re-read whose row set differs from the observed one — the drift shape. */
  driftOnReread?: boolean;
  /** The concurrent-writer shape: the page still shows a failing row, the live row no longer does. */
  cleanOnReread?: boolean;
};

function makeFakeStore(shape: FakeShape = {}) {
  const task = shape.task === undefined ? makeTask() : shape.task;
  const auditEvents: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  const history: Array<{ taskId: string; action: string; dedupeKey: string }> = [];
  const writes: Array<Record<string, unknown>> = [];
  const enqueued: string[] = [];
  let queue = new Set(shape.queue ?? []);

  const store = {
    async listTasks() {
      // The slim page still carries workflowStepResults, which the page-cheap pre-filter reads.
      return task ? [{ ...task }] : [];
    },
    async getTask(id: string) {
      if (!task || id !== task.id) return null;
      if (shape.driftOnReread) {
        // A second gate row appeared between the pre-filter read and the fenced clear.
        return { ...task, workflowStepResults: [...(task.workflowStepResults ?? []), planReviewFailedRow()] };
      }
      if (shape.cleanOnReread) {
        // Another writer retired the row between the page read and the re-read: nothing is left to retire.
        return {
          ...task,
          workflowStepResults: (task.workflowStepResults ?? []).map((row) => (
            row.workflowStepId === "plan-review" ? { ...row, supersededAt: STAMP } : row
          )),
        };
      }
      return task;
    },
    ...(shape.workflowAware === false ? {} : {
      getTaskWorkflowSelection: () => shape.selection,
      ...(shape.selectionThrows
        ? { getTaskWorkflowSelectionAsync: async () => { throw new Error("workflow selection read failed"); } }
        : {}),
    }),
    async getWorkflowDefinition(id: string) {
      return id === "builtin:coding" ? { ir: BUILTIN_CODING_WORKFLOW_IR } : undefined;
    },
    async updateTaskAtomic(id: string, updater: (live: Task) => Record<string, unknown> | null) {
      const patch = updater(task as Task);
      if (patch === null) return null;
      writes.push(patch);
      Object.assign(task as Task, patch);
      return task;
    },
    async updateTask(id: string, patch: Record<string, unknown>) {
      writes.push(patch);
      Object.assign(task as Task, patch);
      return task;
    },
    async logEntryOnce(id: string, input: { action: string; dedupeKey: string }) {
      if (shape.historyThrows) throw new Error("history sink unavailable");
      history.push({ taskId: id, action: input.action, dedupeKey: input.dedupeKey });
      return true;
    },
    async recordRunAuditEvent(input: { mutationType: string; metadata: Record<string, unknown> }) {
      if (shape.auditThrows) throw new Error("audit sink unavailable");
      auditEvents.push(input);
      return 1;
    },
    async peekMergeQueue() {
      return [...queue].map((taskId) => ({ taskId }));
    },
    async enqueueMergeQueue(id: string) {
      if (shape.enqueueThrows) throw new Error("merge queue write refused");
      queue.add(id);
      return { taskId: id };
    },
  };

  const deps = (over: Partial<ReviewLaneDeliveryGapDeps> = {}): ReviewLaneDeliveryGapDeps => ({
    store: store as unknown as ReviewLaneDeliveryGapDeps["store"],
    settings: AUTO_MERGE_ON,
    isSessionLive: () => false,
    isMergeLaneOwned: async () => false,
    canRecoverMergeRequest: async () => true,
    requeueForAutoMerge: async () => true,
    now: () => NOW,
    ...over,
  });

  return { store, deps, task, auditEvents, history, writes, enqueued, queue: () => queue };
}

describe("reconcileOrphanedPreMergeGateRows", () => {
  it("retires the RUFU-1050 orphan row while the approving required row stays byte-identical", async () => {
    const { deps, task, auditEvents, history } = makeFakeStore({ selection: codingSelection(["code-review"]) });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileOrphanedPreMergeGateRows(deps());

    expect(result).toEqual({ repaired: 1, refused: 0 });
    const results = (task as Task).workflowStepResults ?? [];
    const orphan = results.find((row) => row.workflowStepId === "plan-review")!;
    const required = results.find((row) => row.workflowStepId === "code-review")!;
    expect(orphan.supersededAt).toBe(STAMP);
    // `supersededReason` is replanning's closed enum; this sweep stamps `supersededAt` and nothing else.
    expect(orphan.supersededReason).toBeUndefined();
    expect(required.supersededAt).toBeUndefined();
    expect(required.status).toBe("passed");
    expect(required.verdict).toBe("APPROVE");
    expect(auditEvents.map((event) => event.mutationType)).toEqual(["task:reconcile-orphaned-gate-row-repaired"]);
    expect(auditEvents[0]!.metadata.retiredRowCount).toBe(1);
    expect(history).toHaveLength(1);
    /*
    FNXC:OrphanGateRowScope 2026-12-08-07:10 (RUFU-1198, AC3): the retired-row History line must name
    the gate and the reason, so the operator reading the card can see WHICH row was retired and WHY.
    Pinned on RUFU-1071's existing writer — this card authors no second History writer, badge, or notice.
    */
    expect(history[0]!.action).toContain("plan-review");
    expect(history[0]!.action).toContain("no longer requires");
  });

  it("does NOT report `no-orphan-row` or `required-identity-empty` on the exemplar shape", async () => {
    const { deps, auditEvents } = makeFakeStore({ selection: codingSelection(["code-review"]) });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    await reconcileOrphanedPreMergeGateRows(deps());

    const codes = auditEvents.map((event) => String(event.metadata.code ?? ""));
    expect(codes).not.toContain("no-orphan-row");
    expect(codes).not.toContain("required-identity-empty");
  });

  it("refuses `required-gate-row` and changes nothing when the failing row names a required gate", async () => {
    const { deps, task, auditEvents, writes } = makeFakeStore({
      task: makeTask({ enabledWorkflowSteps: ["plan-review", "code-review"] }),
      selection: codingSelection(["plan-review", "code-review"]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileOrphanedPreMergeGateRows(deps());

    expect(result).toEqual({ repaired: 0, refused: 1 });
    expect(auditEvents[0]!.metadata.code).toBe("required-gate-row");
    expect(writes).toHaveLength(0);
    expect((task as Task).workflowStepResults![0]!.supersededAt).toBeUndefined();
  });

  it("refuses `required-identity-empty` rather than releasing every row the card carries", async () => {
    const { deps, task, auditEvents, writes } = makeFakeStore({
      task: makeTask({ enabledWorkflowSteps: [] }),
      selection: codingSelection([]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    await reconcileOrphanedPreMergeGateRows(deps());

    expect(auditEvents[0]!.metadata.code).toBe("required-identity-empty");
    expect(writes).toHaveLength(0);
    expect((task as Task).workflowStepResults!.every((row) => row.supersededAt == null)).toBe(true);
  });

  it.each([
    ["not-workflow-aware", { workflowAware: false } as FakeShape],
    ["read-failed", { selectionThrows: true } as FakeShape],
  ])("refuses `identity-unavailable` on the %s shape and retires nothing", async (_label, shape) => {
    const { deps, task, auditEvents, writes } = makeFakeStore({ ...shape, selection: codingSelection(["code-review"]) });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileOrphanedPreMergeGateRows(deps());

    expect(result.repaired).toBe(0);
    expect(auditEvents[0]!.metadata.code).toBe("identity-unavailable");
    expect(writes).toHaveLength(0);
    expect((task as Task).workflowStepResults!.every((row) => row.supersededAt == null)).toBe(true);
  });

  it.each([
    ["operator waiver", { bypassedBy: "operator@example.com" }],
    ["remediation carrier", { remediationArchivedAt: "2026-11-26T00:00:00.000Z" }],
  ])("protects a %s row instead of retiring it", async (_label, protect) => {
    const row = { ...planReviewFailedRow(), ...protect };
    const { deps, auditEvents, writes } = makeFakeStore({
      task: makeTask({ workflowStepResults: [row, reviewRow()] }),
      selection: codingSelection(["code-review"]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    await reconcileOrphanedPreMergeGateRows(deps());

    expect(writes).toHaveLength(0);
    expect(auditEvents[0]!.metadata.code).toBe(protect.bypassedBy ? "operator-waiver" : "remediation-carrier");
  });

  it("reports `no-orphan-row` when a concurrent writer retired the row first, and writes nothing", async () => {
    const { deps, auditEvents, writes } = makeFakeStore({
      task: makeTask(),
      selection: codingSelection(["code-review"]),
      cleanOnReread: true,
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileOrphanedPreMergeGateRows(deps());

    expect(result).toEqual({ repaired: 0, refused: 1 });
    expect(auditEvents[0]!.mutationType).toBe("task:reconcile-orphaned-gate-row-no-action");
    expect(auditEvents[0]!.metadata.code).toBe("no-orphan-row");
    expect(writes).toHaveLength(0);
  });

  it("aborts on a drifted re-read and leaves the row set unchanged", async () => {
    const { deps, task, auditEvents } = makeFakeStore({
      selection: codingSelection(["code-review"]),
      driftOnReread: true,
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileOrphanedPreMergeGateRows(deps());

    expect(result).toEqual({ repaired: 0, refused: 1 });
    expect(auditEvents[0]!.metadata.code).toBe("signature-drift");
    expect((task as Task).workflowStepResults!.every((row) => row.supersededAt == null)).toBe(true);
  });

  it.each([
    ["paused", { paused: true, pausedReason: "engine-paused" }],
    ["user-paused", { userPaused: true }],
  ])("refuses a %s card without touching it", async (_label, over) => {
    const { deps, task, auditEvents, writes } = makeFakeStore({
      task: makeTask(over),
      selection: codingSelection(["code-review"]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    await reconcileOrphanedPreMergeGateRows(deps());

    expect(auditEvents[0]!.metadata.code).toBe(_label === "paused" ? "paused" : "operator-held");
    expect(writes).toHaveLength(0);
  });

  it("skips a card outside its own review lanes without reporting it", async () => {
    const { deps, auditEvents, writes } = makeFakeStore({
      task: makeTask({ column: "in-progress" }),
      selection: codingSelection(["code-review"]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileOrphanedPreMergeGateRows(deps());

    expect(result).toEqual({ repaired: 0, refused: 0 });
    expect(auditEvents).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it("hostile audit and History sinks cannot change the row state or move the card", async () => {
    const { deps, task, auditEvents } = makeFakeStore({
      selection: codingSelection(["code-review"]),
      auditThrows: true,
      historyThrows: true,
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileOrphanedPreMergeGateRows(deps());

    expect(result.repaired).toBe(1);
    expect(auditEvents).toHaveLength(0);
    expect((task as Task).workflowStepResults!.find((row) => row.workflowStepId === "plan-review")!.supersededAt)
      .toBe(STAMP);
    expect((task as Task).column).toBe("in-review");
  });
});

describe("reconcileReviewLaneMergeQueueGap", () => {
  const clean = makeTask({ workflowStepResults: [reviewRow()] });

  it("enqueues a review-lane card that has no queue row and records the repair", async () => {
    const { deps, task, auditEvents, history, writes } = makeFakeStore({
      task: clean,
      selection: codingSelection(["code-review"]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileReviewLaneMergeQueueGap(deps());

    expect(result).toEqual({ repaired: 1, refused: 0 });
    expect(writes.some((patch) => "sourceMetadataPatch" in patch)).toBe(true);
    expect(auditEvents.map((event) => event.mutationType)).toEqual(["task:reconcile-review-lane-queue-gap-repaired"]);
    expect(auditEvents[0]!.metadata.reEnqueueCount).toBe(1);
    expect(history).toHaveLength(1);
    expect((task as Task).column).toBe("in-review");
  });

  it("admits a card whose only blocker is the gate-never-ran refusal", async () => {
    const { deps, auditEvents } = makeFakeStore({
      task: makeTask({ workflowStepResults: [] }),
      selection: codingSelection(["code-review"]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileReviewLaneMergeQueueGap(deps());

    expect(result.repaired).toBe(1);
    expect(auditEvents[0]!.metadata.mergeBlocker).toBe("gate-not-run");
  });

  it.each([
    ["already queued", null],
    ["young card", "not-aged"],
    ["no lane-move stamp", "not-aged"],
    ["merge-lane owned", "merge-owned"],
    ["auto-merge off", "auto-merge-off"],
    ["merge consent withheld by the seam", "merge-request-not-recoverable"],
    ["user-paused", "operator-held"],
    ["status held", "status-held"],
    ["awaiting approval", "awaiting-approval"],
  ])("refuses the %s shape", async (_label, expectedCode) => {
    const overrides: Record<string, Partial<Task>> = {
      "no lane-move stamp": { columnMovedAt: undefined },
      "young card": { columnMovedAt: new Date(NOW - 60_000).toISOString() },
      "status held": { status: "failed" },
      "awaiting approval": { status: "awaiting-approval" },
      "user-paused": { userPaused: true },
    };
    const task = makeTask({ ...clean, ...overrides[_label ?? ""] });
    const { deps, auditEvents, writes } = makeFakeStore({
      task,
      selection: codingSelection(["code-review"]),
      queue: _label === "already queued" ? ["RUFU-1071"] : [],
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileReviewLaneMergeQueueGap(deps({
      settings: _label === "auto-merge off" ? ({ autoMerge: false } as unknown as Settings) : AUTO_MERGE_ON,
      isMergeLaneOwned: async () => _label === "merge-lane owned",
      canRecoverMergeRequest: async () => _label !== "merge consent withheld by the seam",
    }));

    if (expectedCode === null) {
      expect(result).toEqual({ repaired: 0, refused: 0 });
      expect(auditEvents).toHaveLength(0);
    } else {
      expect(result.repaired).toBe(0);
      expect(auditEvents[0]!.metadata.code).toBe(expectedCode);
    }
    expect(writes.filter((patch) => "sourceMetadataPatch" in patch)).toHaveLength(0);
  });

  it("bounds its own re-enqueue cadence and stops at the declared maximum", async () => {
    const { deps, auditEvents, writes } = makeFakeStore({
      task: makeTask({
        ...clean,
        sourceMetadata: {
          reviewLaneQueueGapEpisode: { count: 3, firstAt: STAMP, lastAt: STAMP },
        },
      }),
      selection: codingSelection(["code-review"]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileReviewLaneMergeQueueGap(deps());

    expect(result.repaired).toBe(0);
    expect(auditEvents[0]!.metadata.code).toBe("re-enqueue-exhausted");
    expect(writes.filter((patch) => "sourceMetadataPatch" in patch)).toHaveLength(0);
  });

  /*
  FNXC:ReviewLaneDeliveryGaps 2026-11-29-05:30 (RUFU-1071, code-review P2):
  The ceiling's exit. A count that never expires means a card that was re-enqueued three times, moved BACK
  out of review by a Code Review `REVISE`, and re-handed-off later starts its next residency already at the
  bound and is refused forever. The bound counts re-enqueues within ONE review-lane residency, so an episode
  stamped before the card entered the lane it now sits in reads as absent and the budget starts fresh. The
  test above (`bounds its own re-enqueue cadence`) is the other half: its episode is stamped `NOW`, inside
  the residency that began at `NOW - 3h`, so the same count still refuses.
  */
  it("restarts the re-enqueue budget for a card that re-entered the review lane after the episode", async () => {
    const priorResidency = new Date(NOW - 4 * 60 * 60 * 1000).toISOString();
    const { deps, auditEvents, writes } = makeFakeStore({
      task: makeTask({
        ...clean,
        columnMovedAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
        sourceMetadata: {
          reviewLaneQueueGapEpisode: { count: 3, firstAt: priorResidency, lastAt: priorResidency },
        },
      }),
      selection: codingSelection(["code-review"]),
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileReviewLaneMergeQueueGap(deps());

    expect(result).toEqual({ repaired: 1, refused: 0 });
    expect(auditEvents.map((event) => event.metadata.code)).not.toContain("re-enqueue-exhausted");
    const episodeWrite = writes.find((patch) => "sourceMetadataPatch" in patch) as Record<string, unknown>;
    const episode = (episodeWrite.sourceMetadataPatch as Record<string, Record<string, unknown>>)
      .reviewLaneQueueGapEpisode;
    // A fresh episode: count restarts at 1 and firstAt is this pass, not the retired residency's stamp.
    expect(episode.count).toBe(1);
    expect(episode.firstAt).toBe(new Date(NOW).toISOString());
  });

  it("grows the episode only when the requeue was accepted", async () => {
    const { deps, writes } = makeFakeStore({ task: clean, selection: codingSelection(["code-review"]) });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileReviewLaneMergeQueueGap(deps({ requeueForAutoMerge: async () => false }));

    expect(result.repaired).toBe(0);
    expect(writes.filter((patch) => "sourceMetadataPatch" in patch)).toHaveLength(0);
  });

  it("hostile sinks cannot turn a withheld re-enqueue into a card move", async () => {
    const { deps, task, auditEvents } = makeFakeStore({
      task: makeTask({ ...clean, columnMovedAt: undefined }),
      selection: codingSelection(["code-review"]),
      auditThrows: true,
      historyThrows: true,
    });
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    const result = await reconcileReviewLaneMergeQueueGap(deps());

    expect(result.refused).toBe(1);
    expect(auditEvents).toHaveLength(0);
    expect((task as Task).column).toBe("in-review");
  });
  it("emits a withheld record once per window, not once per pass", async () => {
    const { deps, auditEvents } = makeFakeStore({
      task: makeTask({ ...clean, columnMovedAt: undefined }),
      selection: codingSelection(["code-review"]),
    });
    const store = deps();
    __resetReviewLaneDeliveryGapEmitClaimsForTests();

    await reconcileReviewLaneMergeQueueGap(store);
    await reconcileReviewLaneMergeQueueGap(store);
    // Still inside the same WEDGE_RENOTIFY_COOLDOWN_MS bucket: the standing refusal stays one row.
    await reconcileReviewLaneMergeQueueGap(deps({ now: () => NOW + 30 * 60 * 1000 }));
    expect(auditEvents.filter((event) => event.mutationType === "task:reconcile-review-lane-queue-gap-no-action"))
      .toHaveLength(1);

    // A later window re-announces the same standing refusal, so a sustained wedge stays countable.
    await reconcileReviewLaneMergeQueueGap(deps({ now: () => NOW + 30 * 24 * 60 * 60 * 1000 }));
    expect(auditEvents.filter((event) => event.mutationType === "task:reconcile-review-lane-queue-gap-no-action"))
      .toHaveLength(2);
  });
});

/*
FNXC:ReviewLaneDeliveryGaps 2026-11-27-21:40 (RUFU-1071):
A sweep that is not registered is a sweep that never runs, and nothing on the board would look different —
that is the exact failure this card removes. This is a CODE-CONSTRUCT guard, not an assertion about prose:
it counts the registration entries in each of the two lanes, so deleting either entry (or collapsing both
into one lane) fails here instead of silently orphaning finished work.
*/
describe("self-healing registration", () => {
  const selfHealingSource = readFileSync(resolve(__dirname, "../self-healing.ts"), "utf8");

  it.each([
    "reconcile-orphaned-pre-merge-gate-rows",
    "reconcile-review-lane-merge-queue-gap",
  ])("registers %s in startup recovery AND maintenance batch 1", (sweepName) => {
    const registrations = selfHealingSource
      .split("\n")
      .filter((line) => line.includes(`{ name: "${sweepName}"`));
    expect(registrations).toHaveLength(2);
    // Startup entries unwrap with `.then(() => undefined)`; maintenance batch 1 does not.
    expect(registrations.filter((line) => line.includes(".then(() => undefined)"))).toHaveLength(1);
  });
});
