/*
FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4, RUFU-472 / RUFU-474 / RUFU-284 / RUFU-304):
One Retry erased the approval that remained the card's only remedy. Each reported card had a required pre-merge
gate whose APPROVE still stood plus a blocker no Retry can re-produce — a post-merge gate holding a never-ran or
verdict-less carrier on an already-landed delivery, or a review the convergence ladder already escalated to a
human. The restart discards this column's gate rows, so the Retry destroyed the approval, left the blocker
standing, and re-burned review cycles RUFU-284 and RUFU-304 measured in hours.

The predicate answers from a TASK and an IR (not a row pair), because four surfaces ask it and only two of them
own a discard list. Pinned here:
  - the refusal needs all three halves: a review lane, a waiver this Retry cannot re-run, and an approving row
    belonging to THIS column;
  - a waiver on a gate the restarted column replays is a legitimate Retry, not a refusal;
  - an already-waived post-merge row offers no waiver, so nothing is refused;
  - a card outside a review lane, or with no approval in its own column, keeps its Retry;
  - the one restart planner refuses exactly what the classifier refuses (one predicate, not one CLI branch).
*/
import { describe, expect, it } from "vitest";
import {
  classifyApprovalDestroyingRetry,
  classifyReviewEvidenceRetry,
  classifyStrandedGateRetry,
  findApprovalDestroyingRetry,
  planTaskColumnRestart,
  REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE,
  type Task,
  type WorkflowIr,
  type WorkflowStepResult,
} from "@fusion/core";

const ir: WorkflowIr = {
  version: "v2",
  name: "approval-destroying-retry",
  columns: [
    { id: "hold", name: "Hold", traits: [{ trait: "hold" }] },
    { id: "review", name: "Review", traits: [{ trait: "human-review" }, { trait: "merge-blocker" }] },
    { id: "merging", name: "Merging", traits: [{ trait: "merge-orchestration" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [
    { id: "plan-review", kind: "optional-group", column: "hold", config: { phase: "pre-merge", defaultOn: true, template: { nodes: [], edges: [] } } },
    { id: "implementation", kind: "prompt", column: "hold" },
    { id: "code-review", kind: "optional-group", column: "review", config: { phase: "pre-merge", defaultOn: true, template: { nodes: [{ id: "code-review-step", kind: "prompt", config: { gateMode: "gate", prompt: "review" } }], edges: [] } } },
    { id: "merge", kind: "merge", column: "merging" },
    { id: "ci-report", kind: "optional-group", column: "merging", config: { phase: "post-merge", defaultOn: true, template: { nodes: [{ id: "ci-report-step", kind: "script", config: { gateMode: "gate" } }], edges: [] } } },
  ],
  edges: [],
};

function row(stepId: string, over: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: stepId,
    workflowStepName: stepId,
    status: "passed",
    completedAt: "2026-11-14T10:00:00.000Z",
    ...over,
  } as unknown as WorkflowStepResult;
}

/** A landed card in its review lane: the shape every reported reproduction stood in. */
function task(results: WorkflowStepResult[], over: Partial<Task> = {}): Task {
  return {
    id: "RUFU-474",
    description: "retry",
    column: "review",
    steps: [],
    currentStep: 0,
    dependencies: [],
    mergeDetails: { mergeConfirmed: true },
    enabledWorkflowSteps: ["plan-review", "code-review", "ci-report"],
    workflowStepResults: results,
    ...over,
  } as Task;
}

/** RUFU-474's own blocker: an honest `ci-repository-unresolved` not-run carrier the door refuses on. */
const notRunPostMerge = row("ci-report", {
  phase: "post-merge",
  status: "skipped",
  notRunReason: "ci-repository-unresolved",
});

function restart(subject: Task) {
  return planTaskColumnRestart({
    task: subject,
    ir,
    entryNode: { id: "code-review", column: "review" },
    now: "2026-11-14T10:00:00.000Z",
  });
}

const APPROVED = [
  row("plan-review", { verdict: "APPROVE" }),
  row("implementation", { status: "passed" }),
  row("code-review", { verdict: "APPROVE" }),
];

describe("classifyApprovalDestroyingRetry, the one answer four surfaces ask", () => {
  it("refuses the RUFU-474 shape and names the waiver instead of Retry", () => {
    const refusal = findApprovalDestroyingRetry({
      task: task([...APPROVED, notRunPostMerge]),
      ir,
    });

    expect(refusal?.destroyedApproval.workflowStepId).toBe("code-review");
    expect(refusal?.waiver).toMatchObject({ workflowStepId: "ci-report", phase: "post-merge" });
    expect(refusal?.sentence).toContain("operator waiver");
    expect(refusal?.sentence).toContain("ci-report");
    // The sentence never offers Retry as the fix.
    expect(refusal?.sentence).toContain("Retry is refused");
  });

  it("refuses on a plain verdict-less skipped post-merge row too", () => {
    const refusal = findApprovalDestroyingRetry({
      task: task([...APPROVED, row("ci-report", { phase: "post-merge", status: "skipped" })]),
      ir,
    });
    expect(refusal?.waiver.workflowStepId).toBe("ci-report");
  });

  it("refuses on an audited-waiver approval being destroyed by the restart", () => {
    const refusal = findApprovalDestroyingRetry({
      task: task([
        row("plan-review", { verdict: "APPROVE" }),
        row("code-review", {
          status: "skipped",
          bypassedBy: "operator",
          bypassedAt: "2026-11-14T09:00:00.000Z",
          bypassReason: "reviewer unavailable",
        }),
        notRunPostMerge,
      ]),
      ir,
    });
    expect(refusal?.destroyedApproval.workflowStepId).toBe("code-review");
  });

  it("keeps an ordinary re-review Retry: no waiver is offered when every gate approved", () => {
    expect(classifyApprovalDestroyingRetry({ task: task(APPROVED), ir }).kind)
      .toBe("not-approval-destroying");
  });

  it("keeps the Retry whose waiver target sits in the column being replayed (a failed review re-runs)", () => {
    // `code-review` failed with no verdict: the restart replays that node, so Retry IS the remedy.
    const subject = task([
      row("plan-review", { verdict: "APPROVE" }),
      row("code-review", { status: "failed" }),
    ]);
    expect(findApprovalDestroyingRetry({ task: subject, ir })).toBeUndefined();
  });

  it("keeps the Retry when the gate the waiver names lives in a later column the card is not restarting", () => {
    // The card sits in `merging`: `code-review` is not this column's row to discard.
    const refusal = findApprovalDestroyingRetry({
      task: task([...APPROVED, notRunPostMerge], { column: "merging" }),
      ir,
    });
    expect(refusal).toBeUndefined();
  });

  it("keeps the Retry for a card outside every review lane", () => {
    const refusal = findApprovalDestroyingRetry({
      task: task([...APPROVED, notRunPostMerge], { column: "hold", status: "failed" }),
      ir,
    });
    expect(refusal).toBeUndefined();
  });

  it("keeps the Retry where an operator hold already suppresses the waiver itself", () => {
    // offer == refusal == Retry door: a hand-placed hold offers no waiver, so it refuses no Retry either.
    const refusal = findApprovalDestroyingRetry({
      task: task([...APPROVED, notRunPostMerge], { paused: true, userPaused: true }),
      ir,
    });
    expect(refusal).toBeUndefined();
  });

  it("keeps the Retry once the post-merge row carries a real verdict (the waiver is no longer offered)", () => {
    const refusal = findApprovalDestroyingRetry({
      task: task([...APPROVED, row("ci-report", { phase: "post-merge", status: "passed", verdict: "APPROVE" })]),
      ir,
    });
    expect(refusal).toBeUndefined();
  });

  it("keeps the Retry once an audited waiver has already been applied to the post-merge gate", () => {
    const refusal = findApprovalDestroyingRetry({
      task: task([...APPROVED, row("ci-report", {
        phase: "post-merge",
        status: "skipped",
        bypassedBy: "operator",
        bypassedAt: "2026-11-14T09:00:00.000Z",
        bypassReason: "reporter unavailable",
      })]),
      ir,
    });
    expect(refusal).toBeUndefined();
  });

  it("refuses nothing when the IR is unresolvable", () => {
    expect(findApprovalDestroyingRetry({ task: task([...APPROVED, notRunPostMerge]), ir: undefined })).toBeUndefined();
  });
});

describe("the one restart planner refuses exactly what the classifier refuses", () => {
  it("refuses the review restart that would erase the approval past an un-rerunnable blocker", () => {
    const plan = restart(task([...APPROVED, notRunPostMerge]));

    expect(plan.kind).toBe("refused");
    if (plan.kind !== "refused") return;
    expect(plan.reason).toBe("approval-destroying-retry");
    expect(plan.detail?.retryRefusal?.waiver.workflowStepId).toBe("ci-report");
    // The refusal is a pure decision: no patch, so nothing was staged for publication.
    expect((plan as { patch?: unknown }).patch).toBeUndefined();
  });

  it("still restarts the review stage when the approval is the only thing standing", () => {
    expect(restart(task(APPROVED)).kind).toBe("restart");
  });

  it("still restarts the review stage when the gate needing the waiver is this column's own to replay", () => {
    const plan = restart(task([
      row("plan-review", { verdict: "APPROVE" }),
      row("code-review", { status: "failed" }),
    ]));
    expect(plan.kind).toBe("restart");
  });
});

/*
FNXC:ReviewEvidenceRetry 2026-12-12-18:20 (RUFU-979, measured on RUFU-379):
the evidence-bearing sibling classification. Pinned here:
  - the RUFU-379 shape (two APPROVE rows + a liftable deadlock park) is `review-evidence-in-place`,
    never `held` and never a move;
  - an operator hold or a disallowed pause reason answers the fixed refusal code and the sentence names
    BOTH surviving authorities (a fresh code review, the audited bypass) and never Retry;
  - a failed-only card, a passed-without-verdict row, a superseded approval and a card outside a review
    lane all answer `not-review-evidence` (today's behavior unchanged);
  - lane disjointness: a card `classifyStrandedGateRetry` claims is never `review-evidence-*` and vice
    versa (including RUFU-402's zero-row review arm);
  - renamed boards resolve review lanes from traits, never the `"in-review"` literal;
  - the ordering contract: a card that could answer both keeps the RUFU-599 sentence because surfaces
    ask the waiver classifier first.
*/
describe("classifyReviewEvidenceRetry, the evidence-bearing sibling", () => {
  const rufu379 = task(APPROVED, {
    status: "failed",
    error: "merge retries exhausted",
    paused: true,
    pausedReason: "in-review-stall-deadlock" as Task["pausedReason"],
    mergeRetries: 3,
  });

  it("answers in-place for the RUFU-379 shape: liftable deadlock park with both approvals standing", () => {
    const classification = classifyReviewEvidenceRetry({ task: rufu379, ir });
    expect(classification.kind).toBe("review-evidence-in-place");
    if (classification.kind !== "review-evidence-in-place") return;
    expect(classification.preservedApprovals.map((a) => a.workflowStepId)).toEqual(["plan-review", "code-review"]);
  });

  it("answers held for an operator hold and names both surviving authorities", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task(APPROVED, { status: "failed", paused: true, userPaused: true }),
      ir,
    });
    expect(classification.kind).toBe("review-evidence-held");
    if (classification.kind !== "review-evidence-held") return;
    expect(classification.refusal.code).toBe(REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE);
    expect(classification.refusal.code).toBe("review-evidence-park-held");
    expect(classification.refusal.sentence).toContain("fn_task_bypass_review");
    expect(classification.refusal.sentence).toContain("review_gate_bypass");
    expect(classification.refusal.sentence).toContain("fresh code review");
    // The sentence never offers Retry as the fix.
    expect(classification.refusal.sentence).toContain("Retry is not one of them");
    expect(classification.refusal.preservedApprovals.map((a) => a.workflowStepId)).toEqual(["plan-review", "code-review"]);
  });

  it("answers held for a pause reason outside the engine allow-list", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task(APPROVED, {
        status: "failed",
        paused: true,
        pausedReason: "some-engine-reason-that-is-not-allowlisted" as Task["pausedReason"],
      }),
      ir,
    });
    expect(classification.kind).toBe("review-evidence-held");
  });

  it("lifts an engine-authored allow-listed park in place (not an operator hold)", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task(APPROVED, {
        status: "failed",
        paused: true,
        pausedReason: "branch-conflict-recovery-exhausted" as Task["pausedReason"],
      }),
      ir,
    });
    expect(classification.kind).toBe("review-evidence-in-place");
  });

  it("leaves a failed-only card alone: no approval anywhere is not-review-evidence", () => {
    const failedOnly = classifyReviewEvidenceRetry({
      task: task([
        row("plan-review", { status: "failed", verdict: "REVISE" }),
        row("code-review", { status: "failed", verdict: "REVISE" }),
      ], { status: "failed" }),
      ir,
    });
    expect(failedOnly.kind).toBe("not-review-evidence");
  });

  it("fires when one gate approved and another failed: the failed row is left alone, never dropped", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task([
        row("plan-review", { verdict: "APPROVE" }),
        row("code-review", { status: "failed", verdict: "REVISE" }),
      ], { status: "failed" }),
      ir,
    });
    expect(classification.kind).toBe("review-evidence-in-place");
    if (classification.kind !== "review-evidence-in-place") return;
    expect(classification.preservedApprovals.map((a) => a.workflowStepId)).toEqual(["plan-review"]);
  });

  it("does not read a bare passed row without an approving verdict as evidence", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task([
        row("plan-review", { status: "passed" }),
        row("code-review", { status: "passed" }),
      ], { status: "failed" }),
      ir,
    });
    expect(classification.kind).toBe("not-review-evidence");
  });

  it("does not read a superseded approval as standing evidence", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task([
        row("plan-review", { verdict: "APPROVE", supersededAt: "2026-11-12T06:00:00.000Z" }),
        row("code-review", { verdict: "APPROVE", supersededAt: "2026-11-12T06:00:00.000Z" }),
      ], { status: "failed" }),
      ir,
    });
    expect(classification.kind).toBe("not-review-evidence");
  });

  it("counts an audited operator waiver row as approving evidence", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task([
        row("plan-review", { verdict: "APPROVE" }),
        row("code-review", {
          status: "skipped",
          bypassedBy: "operator",
          bypassedAt: "2026-11-12T05:00:00.000Z",
          bypassReason: "reviewer unavailable",
        }),
      ], { status: "failed" }),
      ir,
    });
    expect(classification.kind).toBe("review-evidence-in-place");
  });

  it("never fires outside a review lane", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task(APPROVED, { column: "hold", status: "failed" }),
      ir,
    });
    expect(classification.kind).toBe("not-review-evidence");
  });

  it("resolves a renamed review lane from traits, not the in-review literal", () => {
    const renamedIr: WorkflowIr = {
      ...ir,
      columns: ir.columns.map((column) => (column.id === "review"
        ? { ...column, id: "verification", name: "Verification" }
        : column)),
      nodes: ir.nodes.map((node) => (node.column === "review" ? { ...node, column: "verification" } : node)),
    };
    const classification = classifyReviewEvidenceRetry({
      task: task(APPROVED, { column: "verification", status: "failed" }),
      ir: renamedIr,
    });
    expect(classification.kind).toBe("review-evidence-in-place");
  });

  it("is disjoint from the stranded-gate lane: RUFU-402's zero-row review arm is never review-evidence", () => {
    const zeroRow = task([], { column: "review", status: null });
    expect(classifyStrandedGateRetry({ task: zeroRow, ir }).kind).toBe("stranded-gate");
    expect(classifyReviewEvidenceRetry({ task: zeroRow, ir }).kind).toBe("not-review-evidence");
  });

  it("is disjoint from the stranded-gate lane: a hold-lane verdict-less card is never review-evidence", () => {
    const stranded = task([
      row("plan-review", { verdict: "APPROVE" }),
      row("code-review", { status: "failed", verdictRequired: true }),
    ], { column: "hold", status: "failed", approvedPlanFingerprint: "sha256:approved" });
    expect(classifyStrandedGateRetry({ task: stranded, ir }).kind).toBe("stranded-gate");
    expect(classifyReviewEvidenceRetry({ task: stranded, ir }).kind).toBe("not-review-evidence");
  });

  it("keeps the ordering contract: a card that could answer both keeps the RUFU-599 sentence first", () => {
    // Approvals in the card's own column AND an un-rerunnable post-merge waiver target: both classifiers
    // fire, so the surfaces' fixed order (waiver classifier first) is what makes RUFU-599 win.
    const both = task([...APPROVED, row("ci-report", { phase: "post-merge", status: "skipped" })]);
    expect(findApprovalDestroyingRetry({ task: both, ir })).toBeDefined();
    expect(classifyReviewEvidenceRetry({ task: both, ir }).kind).toBe("review-evidence-in-place");
  });

  it("answers not-review-evidence for a review-lane card with no gate rows at all", () => {
    const classification = classifyReviewEvidenceRetry({
      task: task([], { status: "failed" }),
      ir,
    });
    expect(classification.kind).toBe("not-review-evidence");
  });

  it("refuses nothing when the IR is unresolvable", () => {
    expect(classifyReviewEvidenceRetry({ task: rufu379, ir: undefined }).kind).toBe("not-review-evidence");
  });
});
