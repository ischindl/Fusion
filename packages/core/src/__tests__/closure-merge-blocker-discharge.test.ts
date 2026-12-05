import { describe, expect, it } from "vitest";
import { getTaskHardMergeBlocker, getTaskMergeBlocker, PRE_MERGE_STEPS_NOT_RUN_BLOCKER } from "../merge/task-merge.js";
import type { Task } from "../types.js";
import { OUTSIDE_WORKFLOW_CLOSURE_KEY, type OutsideWorkflowClosureRecord } from "../workflows/closure-disposition.js";

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
The single most dangerous line in this card is one word inside `getTaskMergeBlocker`: a closure that
discharged the wrong arm would make unlanded content mergeable, which is a delivery lie with a green
board on top of it. These cases pin the confinement from both sides — the `missing` arm clears for a card
carrying a VALID record, and every other arm still refuses that same card, including a gate that spoke
after the missing one.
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

describe("getTaskMergeBlocker — the missing-gate arm is the only thing a closure discharges", () => {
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
    expect(getTaskMergeBlocker({ ...reviewTask({ record: RECORD }), status: "failed", error: "boom" }, REQUIRED_GATE)).toBeDefined();
    expect(getTaskMergeBlocker(
      { ...reviewTask({ record: RECORD }), steps: [{ id: "implement", description: "x", status: "pending" }] as unknown as Task["steps"] },
      REQUIRED_GATE,
    )).toBeDefined();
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
