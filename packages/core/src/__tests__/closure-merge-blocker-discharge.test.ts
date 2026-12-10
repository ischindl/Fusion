import { describe, expect, it } from "vitest";
import { getTaskHardMergeBlocker, getTaskMergeBlocker, PRE_MERGE_STEPS_NOT_RUN_BLOCKER } from "../merge/task-merge.js";
import type { Task } from "../types.js";
import { OUTSIDE_WORKFLOW_CLOSURE_KEY, type OutsideWorkflowClosureRecord } from "../workflows/closure-disposition.js";
import { REVIEW_GATE_REMEDIATION_UNSCHEDULED_PARK_PREFIX } from "../tasks/review-gate-park.js";

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
The single most dangerous line in this card is one word inside `getTaskMergeBlocker`: a closure that
discharged the wrong arm would make unlanded content mergeable, which is a delivery lie with a green
board on top of it. These cases pin the confinement from both sides — the `missing` arm clears for a card
carrying a VALID record, and the arms the closure does NOT discharge still refuse that same card.

FNXC:ReviewGatePark 2026-12-10-13:04 (RUFU-1405): the discharge set has grown since 11-30 — the
blocking-status arm (W2), the incomplete-steps arm (W3) and the ownerless skipped-row arm (W4) each
discharge under a closure record, each pinned in its own describe below. What stays in force is
narrowed to what the record cannot answer: a pause, a dirty merge record, an authored REVISE, a
pending gate row, an answered gate.
*/

const RECORD = {
  kind: "delivered-outside-workflow",
  at: "2026-11-30T08:12:00.000Z",
  reason: "delivered by hand",
  authorizedBy: { principal: "operator-session", actorKind: "operator" },
  authorization: { operatorCommentId: "cmt-1" },
  proof: [{ surface: "worktree", verdict: "empty" }],
} satisfies OutsideWorkflowClosureRecord;

const REQUIRED_GATE = { requiredPreMergeStepIds: new Set(["code-review"]) };

function reviewTask(args: { record?: unknown; rows?: Record<string, unknown>[] } = {}): Task {
  return {
    id: "RUFU-1144",
    column: "in-review",
    paused: false,
    status: undefined,
    error: undefined,
    steps: [],
    workflowStepResults: (args.rows ?? []) as unknown as Task["workflowStepResults"],
    repositoryScope: undefined,
    mergeDetails: undefined,
    ...(args.record === undefined
      ? {}
      : { sourceMetadata: { [OUTSIDE_WORKFLOW_CLOSURE_KEY]: args.record } }),
  } as unknown as Task;
}

describe("getTaskMergeBlocker — the missing-gate arm discharges under a record; pause and dirty-merge refusals stay in force", () => {
  it("refuses a silent required gate for a card that carries no record", () => {
    expect(getTaskMergeBlocker(reviewTask(), REQUIRED_GATE)).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
  });

  it("clears that one arm for a card carrying a valid closure record", () => {
    expect(getTaskMergeBlocker(reviewTask({ record: RECORD }), REQUIRED_GATE)).toBeUndefined();
  });

  it("still refuses a gate that answered, even after a silent sibling gate", () => {
    const task = reviewTask({
      record: RECORD,
      rows: [{ workflowStepId: "post-merge-verification", status: "passed", verdict: "APPROVE", at: "2026-11-30T08:13:00.000Z" },
        { workflowStepId: "code-review", status: "failed", verdict: "REVISE", at: "2026-11-30T08:13:00.000Z" }],
    });
    const blocker = getTaskMergeBlocker(task, REQUIRED_GATE);

    expect(blocker).toBeDefined();
    expect(blocker).not.toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    expect(blocker).toContain("code-review");
  });

  it("refuses on a malformed record rather than discharging from an unreadable one", () => {
    const noReference = { ...RECORD, authorization: {} };

    expect(getTaskMergeBlocker(reviewTask({ record: noReference }), REQUIRED_GATE)).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
  });

  /*
  FNXC:OutsideWorkflowClosure 2026-12-05-00:37 (RUFU-499):
  The record validator's carrier list must be the SAME closed set the closure ladder admits. RUFU-1270
  added the operator's chat message as a third carrier (`OutsideWorkflowClosureAuthorization`) and
  `closure-ops.ts:581` accepts it, so a chat-ordered closure wrote a record naming `msg-…` — while
  `isValidClosureRecord` still recognised only a comment or an approval request and returned null. Every
  production classifier reads the disposition through that one reader, so a chat-carried closure discharged
  NOTHING: measured on RUFU-499 (work landed as `6f8f71d6f7`, `code-review` zero rows, card in Review) the
  ladder passed its own authorization, pause and delivery legs, stamped the record on the move draft, and
  the move still threw `task has enabled pre-merge workflow steps that never ran`. Three already-closed
  cards (RUFU-1348/1351/1344) carried the same unreadable record and only escaped it because their source
  lane carries no merge-blocker trait, so the door never asked.
  */
  it("clears the same arm for a record carried by the operator's chat message", () => {
    const chatCarried = { ...RECORD, authorization: { operatorChatMessageId: "msg-d4d65b9b" } };

    expect(getTaskMergeBlocker(reviewTask({ record: chatCarried }), REQUIRED_GATE)).toBeUndefined();
  });

  it("still refuses an answered gate when the record is chat-carried", () => {
    const task = reviewTask({
      record: { ...RECORD, authorization: { operatorChatMessageId: "msg-d4d65b9b" } },
      rows: [{ workflowStepId: "code-review", status: "failed", verdict: "REVISE", at: "2026-12-05T00:37:00.000Z" }],
    });
    const blocker = getTaskMergeBlocker(task, REQUIRED_GATE);

    expect(blocker).toBeDefined();
    expect(blocker).not.toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
  });

  it("keeps every non-gate arm in force over a closed card", () => {
    const dirtyHold = reviewTask({ record: RECORD });
    dirtyHold.mergeDetails = { mergeConfirmed: false } as unknown as Task["mergeDetails"];
    dirtyHold.humanMergeApproval = { enabled: true, generation: 1 } as unknown as Task["humanMergeApproval"];

    expect(getTaskMergeBlocker(dirtyHold, REQUIRED_GATE)).toBeDefined();
    expect(getTaskMergeBlocker({ ...reviewTask({ record: RECORD }), paused: true }, REQUIRED_GATE)).toBeDefined();
    /*
    FNXC:ReviewGatePark 2026-12-10-13:04 (RUFU-1405, measured second wave):
    This assertion inverted with W2's widening: an ARBITRARY failed status now discharges under the
    record too — the record is the adjudication authority (it is only ever visible during a crossing
    the ladder admitted after its proof gate), not the error sentence. The stall sweep's overwrite of
    `error` proved the sentence-keyed matcher dies on re-parked cards. The pending-steps case moved
    out of this test earlier (FNXC:ClosureIncompleteSteps); the pause and dirty-merge assertions above
    are untouched by the widening and still confine it.
    */
    expect(getTaskMergeBlocker({ ...reviewTask({ record: RECORD }), status: "failed", error: "boom" }, REQUIRED_GATE)).toBeUndefined();
  });

  it("answers the same confined way through getTaskHardMergeBlocker", () => {
    expect(getTaskHardMergeBlocker(reviewTask(), REQUIRED_GATE)).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    expect(getTaskHardMergeBlocker(reviewTask({ record: RECORD }), REQUIRED_GATE)).toBeUndefined();
    const closedWithRejectedGate = reviewTask({
      record: RECORD,
      rows: [{ workflowStepId: "code-review", status: "failed", verdict: "REVISE", at: "2026-11-30T08:13:00.000Z" }],
    });
    expect(getTaskHardMergeBlocker(closedWithRejectedGate, REQUIRED_GATE)).toBeDefined();
  });
});

/*
FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405):
The measured card, arm by arm. Delivery on `main` (patch-equivalent branch tip), the operator ordered
the card closed, and the closure ladder refused at FOUR arms in sequence: the dead review lane's
crashed gate left an ownerless `skipped` row (W4), the graph-failure sink parked the card
`REVIEW_GATE_REMEDIATION_UNSCHEDULED:` (W2), step 1 sat `pending` behind a lane dead since 4.12 (W3),
and the recorded worktree path never existed on this host (W1, proven in
closure-absent-leg-branch-ref.test.ts). Each case below pins one widened discharge AND its negative
control: the discharge is the closure record, never a general amnesty for closed cards.

FNXC:ReviewGatePark 2026-12-10-13:04 (RUFU-1405, measured second wave):
W2's first cut keyed the discharge on the park's error sentence. Twelve minutes after that fix
deployed, the engine's stall sweep re-parked this very card and OVERWROTE `error` with the stall
sentence — the prefix matcher died on the exact card it was authored for. The record is the durable
authority now (it is only ever visible during a crossing the ladder admitted after its proof gate),
so the error sentence is no longer consulted: the two cases that pinned sentence shapes invert to
 discharge cases, and the no-record / pause controls stay exactly as they were.
*/

const PARK_SENTENCE = `${REVIEW_GATE_REMEDIATION_UNSCHEDULED_PARK_PREFIX} Workflow graph run ended in 'in-review' with failed pre-merge step 'Code Review' still blocking merge — no remediation owner could be scheduled`;

describe("getTaskMergeBlocker — a closure record discharges the engine's review-gate park (RUFU-1405 W2)", () => {
  it("refuses the park for a card carrying no record", () => {
    const task = { ...reviewTask(), status: "failed", error: PARK_SENTENCE } as Task;
    expect(getTaskMergeBlocker(task, REQUIRED_GATE)).toBe(`task is marked 'failed': ${PARK_SENTENCE}`);
  });

  it("clears the park for a card carrying a valid closure record", () => {
    const task = { ...reviewTask({ record: RECORD }), status: "failed", error: PARK_SENTENCE } as Task;
    expect(getTaskMergeBlocker(task, REQUIRED_GATE)).toBeUndefined();
  });

  it("discharges an unrelated failed status under a record — the record adjudicates, not the error sentence", () => {
    const task = { ...reviewTask({ record: RECORD }), status: "failed", error: "PLANNING_FAILED_EXHAUSTED: budget spent" } as Task;
    expect(getTaskMergeBlocker(task, REQUIRED_GATE)).toBeUndefined();
  });

  it("discharges the stall-sweep overwrite shape (the sentence the first cut's matcher could not see)", () => {
    const task = { ...reviewTask({ record: RECORD }), status: "failed", error: "In-review stall deadlock: rerun-exhausted — 3 identical in-review stall observations" } as Task;
    expect(getTaskMergeBlocker(task, REQUIRED_GATE)).toBeUndefined();
  });

  it("does not let the park discharge a pause", () => {
    const task = { ...reviewTask({ record: RECORD }), paused: true, status: "failed", error: PARK_SENTENCE } as Task;
    const blocker = getTaskMergeBlocker(task, REQUIRED_GATE);
    expect(blocker).toBeDefined();
    expect(blocker).toContain("paused");
  });

  it("discharges whatever the error sentence says — a mid-sentence token is no longer a refusal shape", () => {
    const task = { ...reviewTask({ record: RECORD }), status: "failed", error: `graph failed: ${PARK_SENTENCE}` } as Task;
    expect(getTaskMergeBlocker(task, REQUIRED_GATE)).toBeUndefined();
  });
});

describe("getTaskMergeBlocker — a closure record discharges dead-lane steps (RUFU-1405 W3)", () => {
  const pendingStep = [{ id: "implement", description: "x", status: "pending" }] as unknown as Task["steps"];

  it("refuses incomplete steps for a card carrying no record", () => {
    expect(getTaskMergeBlocker({ ...reviewTask(), steps: pendingStep } as Task, REQUIRED_GATE)).toBe("task has incomplete steps");
  });

  it("clears incomplete steps under a closure record", () => {
    expect(getTaskMergeBlocker({ ...reviewTask({ record: RECORD }), steps: pendingStep } as Task, REQUIRED_GATE)).toBeUndefined();
  });

  it("composes through getTaskHardMergeBlocker", () => {
    expect(getTaskHardMergeBlocker({ ...reviewTask({ record: RECORD }), steps: pendingStep } as Task, REQUIRED_GATE)).toBeUndefined();
  });
});

describe("getTaskMergeBlocker — a closure record discharges the ownerless skipped row (RUFU-1405 W4)", () => {
  const owedVerdictSkipRows = [{ workflowStepId: "code-review", status: "skipped", at: "2026-12-10T11:43:10.319Z" }];

  it("refuses the ownerless row for a card carrying no record", () => {
    const blocker = getTaskMergeBlocker(reviewTask({ rows: owedVerdictSkipRows }), REQUIRED_GATE);
    expect(blocker).toBeDefined();
    expect(blocker).toContain("code-review");
  });

  it("clears the ownerless row under a closure record", () => {
    expect(getTaskMergeBlocker(reviewTask({ record: RECORD, rows: owedVerdictSkipRows }), REQUIRED_GATE)).toBeUndefined();
  });

  it("keeps refusing an authored REVISE under a record", () => {
    const rows = [{ workflowStepId: "code-review", status: "failed", verdict: "REVISE", at: "2026-12-10T11:43:10.319Z" }];
    expect(getTaskMergeBlocker(reviewTask({ record: RECORD, rows }), REQUIRED_GATE)).toBeDefined();
  });

  it("keeps refusing a pending gate row under a record", () => {
    const rows = [{ workflowStepId: "code-review", status: "pending", at: "2026-12-10T11:43:10.319Z" }];
    expect(getTaskMergeBlocker(reviewTask({ record: RECORD, rows }), REQUIRED_GATE)).toBeDefined();
  });
});
