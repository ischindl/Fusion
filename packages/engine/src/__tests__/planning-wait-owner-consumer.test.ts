/*
FNXC:PlanningWaitOwnerReachability 2026-12-13-09:44 (RUFU-1075):
The symptom gate for the reported defect, asserted end to end on the two surfaces that decide a
planning wait's fate: the CLASSIFIER (`classifyUnclaimedWorkForTask`) and the CONSUMER the
classifier is required to name (the continuation drain, reached through
`resolvePlanningContinuationCandidate` / `drainDuePlanningContinuations`).

The row shape is RUFU-1044's exactly: `status: "queued"` on the planning lane, one runnable
`waitReason: "planning"` row with neither a stale `retryAfter` nor a lease, no queue wait anywhere.
Before this card the classifier answered `owned-elsewhere` / `hold-release-sweep` from the status
word alone, and the hold/release sweep's only row read is the capacity gate, which refuses release
for anything but a `capacity` wait - the named consumer provably could not act on the row, and the
card waited 22 h while 170 siblings sat in the identical state.

Per-surface counterparts live in their own harnesses and are NOT duplicated here: the pure
decision ladder is pinned by `workflows/__tests__/unclaimed-graph-work.test.ts`, the self-healing
pass half by `__tests__/self-healing-unclaimed-graph-work.test.ts` (queued + drain-window and
queued + overlapBlockedBy naming owners there), and the release sentence by
`__tests__/hold-release-unclaimed-admission.test.ts`. This file proves the two named facts the
acceptance criteria require: a consumer exists for the reported shape, and one verdict feeds both
read-side consumers without disagreement.
*/
import { describe, it, expect, vi, afterEach } from "vitest";
import type { Task, WorkflowIr, WorkflowWorkItem } from "@fusion/core";
import { PLAN_REVIEW_GROUP_ID } from "@fusion/core";
import {
  classifyUnclaimedWorkForTask,
} from "../workflows/unclaimed-graph-work-for-task.js";
import {
  resolvePlanningContinuationCandidate,
  drainDuePlanningContinuations,
} from "../runtimes/in-process-runtime.js";
import {
  planningContinuationDispatchLeaseOwner,
  isPlanningContinuationDispatchClaim,
} from "../agents/planning-execution-liveness.js";
import {
  notePlanningContinuationDrainProgress,
  resetPlanningContinuationDrainProgress,
} from "../workflows/continuation-drain-progress.js";

const NOW = Date.parse("2026-12-13T09:00:00.000Z");
const AGED = new Date(NOW - 60 * 60_000).toISOString();

function workflowIr(): WorkflowIr {
  return {
    version: "v2",
    id: "custom:rufu-1075",
    name: "RUFU-1075 consumer proof",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "in-review", name: "Review", traits: [{ trait: "review" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      {
        id: PLAN_REVIEW_GROUP_ID,
        name: "Plan Review",
        kind: "optional-group",
        column: "todo",
        config: { defaultOn: true, template: { nodes: [], edges: [] } },
      },
      { id: "execute", kind: "prompt", column: "in-progress", config: { prompt: "execute" } },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [],
  } as unknown as WorkflowIr;
}

/** The reported row: runnable planning wait, no lease, no stale retry, no blocked mirror. */
function reportedRow(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "WI-1",
    runId: "RUN-1",
    taskId: "RUFU-1044",
    nodeId: PLAN_REVIEW_GROUP_ID,
    kind: "task",
    state: "runnable",
    attempt: 0,
    retryAfter: null,
    deferredSince: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastError: null,
    blockedReason: null,
    stableWorkflowRunId: "RUN-1",
    continuationSequence: 1,
    waitReason: "planning",
    sourceColumn: "todo",
    targetColumn: "in-progress",
    irHash: null,
    principalAgentId: null,
    workflowRole: "triage",
    authorityKind: "role-pool",
    nodeInstanceId: null,
    createdAt: AGED,
    updatedAt: AGED,
    ...overrides,
  } as WorkflowWorkItem;
}

/** The reported card: planning lane, queued, no queue wait anywhere. */
function reportedCard(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1044",
    title: "A queued planning wait with no consumer",
    description: "The row must be consumed by someone the classifier names.",
    column: "todo",
    status: "queued",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    approvedPlanFingerprint: "97a89ca8c84c61ec000000000000000000000000000000000000000000000000",
    enabledWorkflowSteps: ["plan-review"],
    workflowStepResults: [],
    createdAt: AGED,
    updatedAt: AGED,
    columnMovedAt: AGED,
    ...overrides,
  } as Task;
}

/**
 * The narrowest store the classifier's read side can drive: rows and settings are injected, so the
 * due-page probe is answered by the caller's own `reachedByDueWindow` verdict exactly as a real
 * pass does (it reads the page once and hands the answer down).
 */
function storeStub() {
  return {
    getSettings: vi.fn(async () => ({ maxConcurrent: 4, autoMerge: true })),
  } as never;
}

afterEach(() => {
  resetPlanningContinuationDrainProgress();
});

describe("the reported shape has a named consumer (RUFU-1075 symptom gate)", () => {
  it("names a consumer that is not the hold/release sweep for a queued planning wait", async () => {
    // The drain demonstrably lags (last observed 5 minutes ago, past the grace floor), so the row
    // genuinely sits in the drain's window and the classifier must fall through to it.
    notePlanningContinuationDrainProgress(NOW - 5 * 60_000);

    const decision = await classifyUnclaimedWorkForTask(
      storeStub(),
      reportedCard(),
      workflowIr(),
      { items: [reportedRow()], reachedByDueWindow: true, now: NOW, hasDurableSpec: true, liveness: "idle" },
    );

    expect(decision.owner).not.toBe("hold-release-sweep");
    expect(decision.action).toBe("redrive");
    expect(decision.code).toBe("due-unclaimed");
  });

  it("resolves the same row as actionable through the drain's own candidate predicate", () => {
    const resolution = resolvePlanningContinuationCandidate(reportedRow(), reportedCard());

    expect(resolution.kind).toBe("actionable");
  });

  it("hands the row to the drain pass, which dispatches it instead of deferring it", async () => {
    const dispatch = vi.fn(async () => true);
    const defer = vi.fn(async () => undefined);
    const cancelOrphan = vi.fn(async () => undefined);
    const row = reportedRow();

    await drainDuePlanningContinuations({
      listDue: async () => [row],
      getTask: async () => reportedCard(),
      cancelOrphan,
      defer,
      dispatch,
      nowMs: () => NOW,
      warn: () => undefined,
    });

    // The consumer the classifier names really consumes the row: dispatched once, never stamped,
    // never orphaned. This is the durable half of "the row has an owner".
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(reportedCard(), row);
    expect(defer).not.toHaveBeenCalled();
    expect(cancelOrphan).not.toHaveBeenCalled();
  });

  it("keeps the dispatch-lease helper's contract on a leaseless row", () => {
    const row = reportedRow();

    // The lease owner is DERIVED from the row's id and attempt; a null lease neither throws nor
    // changes it, and a runnable row is not a dispatch claim. Both facts are what the sweep's
    // redrive CAS and the drain's claim reader rely on.
    expect(planningContinuationDispatchLeaseOwner(row)).toBe("planning-continuation-dispatch:WI-1:0");
    expect(isPlanningContinuationDispatchClaim(row)).toBe(false);
  });
});

describe("one verdict, both read-side consumers (cross-surface agreement)", () => {
  it("names the drain window when the due page refuses the row", async () => {
    const decision = await classifyUnclaimedWorkForTask(
      storeStub(),
      reportedCard(),
      workflowIr(),
      { items: [reportedRow()], reachedByDueWindow: false, now: NOW, hasDurableSpec: true, liveness: "idle" },
    );

    // Pure seam. The sweep surface asserts the same owner in
    // `__tests__/self-healing-unclaimed-graph-work.test.ts` ("records the drain window when the
    // FIFO page refuses the queued card's own row").
    expect(decision.code).toBe("behind-drain-window");
    expect(decision.owner).toBe("drain-window");
    expect(decision.owner).not.toBe("hold-release-sweep");
  });

  it("names the queue-release pass when a live card column explains the wait", async () => {
    const decision = await classifyUnclaimedWorkForTask(
      storeStub(),
      reportedCard({ overlapBlockedBy: "RUFU-524" }),
      workflowIr(),
      { items: [reportedRow()], reachedByDueWindow: true, now: NOW, hasDurableSpec: true, liveness: "idle" },
    );

    // Pure seam. The sweep surface asserts the same owner in
    // `__tests__/self-healing-unclaimed-graph-work.test.ts` ("names the queue-release pass when a
    // live card column explains the wait").
    expect(decision.owner).toBe("queue-release-sweep");
    expect(decision.owner).not.toBe("hold-release-sweep");
  });

  it("keeps the RUFU-1177 WIP verdict a release-sweep owner when the queue wait is live", async () => {
    // RUFU-1177's shape survives untouched: a WIP-lane card with a queue wait names the seam that
    // can release it, which for a LIVE column is the queue-release pass, never the hold/release sweep.
    const decision = await classifyUnclaimedWorkForTask(
      storeStub(),
      reportedCard({ column: "in-progress", overlapBlockedBy: "RUFU-524" }),
      workflowIr(),
      { items: [reportedRow({ waitReason: null })], reachedByDueWindow: true, now: NOW, hasDurableSpec: true, liveness: "idle" },
    );

    expect(decision.owner).toBe("queue-release-sweep");
  });
});