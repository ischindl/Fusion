import { describe, expect, it } from "vitest";
import {
  getTaskMergeBlocker,
  hasFailedPreMergeWorkflowStepRow,
  isPreMergeGateFailedBlocker,
  PRE_MERGE_STEPS_FAILED_BLOCKER,
} from "../merge/task-merge.js";
import type { MergeContentDescriptor } from "../merge/merge-content-descriptor.js";

/*
FNXC:OrphanGateRowScope 2026-11-27-16:55 (RUFU-1071, Step 1) — Symptom Verification face (a).
The RUFU-1050 exemplar, as measured: `plan-review / status=failed / verdict=REVISE` authored
2026-11-16T17:19:40Z, Plan Review removed from the card at 2026-11-17T00:53Z, Code Review APPROVEd at
03:45:46Z on commit bcf5352a52, and the merge refused for 6.5 hours with
`AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-1050: task has failed pre-merge workflow steps`.
`selectTaskWorkflowImpl` rewrites `enabledWorkflowSteps` and deletes the prior selection's step
definitions but never touches `workflow_step_results`, so the row outlived its gate and every lane that
could clear it (FN-295, FN-279, RUFU-217) disowned it because none asks whether the gate is still
required on the card.

The invariant asserted here is two-sided, and the second half is the one that keeps the first honest:
narrowing is allowed ONLY where a NON-EMPTY required-gate identity proves the row is not this card's
evidence. `undefined` and an empty set are results-only inputs and keep today's refusal byte-for-byte —
an empty set is also the `not-workflow-aware`, active-fast-lane, and plain-prompt-node-gate answer, so
reading it as "no gates required" would release a merge whose only gate is a prompt node.
*/

const base = {
  column: "in-review",
  paused: false,
  steps: [],
  repositoryScope: undefined,
} as const;

/** Code Review's approving row, as the exemplar card carried it at 03:45:46Z. */
const approvedCodeReview = {
  workflowStepId: "code-review",
  workflowStepName: "Code Review",
  phase: "pre-merge" as const,
  status: "passed" as const,
  verdict: "APPROVE" as const,
  reviewKind: "code" as const,
  reviewInputFingerprint: "reviewed-content",
  completedAt: "2026-11-17T03:45:46.000Z",
};

/** The orphan: a pre-merge `failed` row whose gate is absent from the card's required identity. */
const orphanPlanReviewFailed = {
  workflowStepId: "plan-review",
  workflowStepName: "Plan Review",
  phase: "pre-merge" as const,
  status: "failed" as const,
  verdict: "REVISE" as const,
  reviewKind: "plan" as const,
  startedAt: "2026-11-16T17:19:00.000Z",
  completedAt: "2026-11-16T17:19:40.000Z",
};

const exemplar = [approvedCodeReview, orphanPlanReviewFailed];
const requiredCodeReviewOnly = new Set(["code-review"]);
const mergeContent: MergeContentDescriptor = {
  kind: "singular",
  diff: { state: "fingerprint", fingerprint: "reviewed-content" },
};

describe("merge door scopes its pre-merge row scans to the required gate identity (RUFU-1071)", () => {
  it("face (a): an orphan failed row outside the required identity no longer refuses the merge", () => {
    const task = { ...base, workflowStepResults: exemplar };

    expect(getTaskMergeBlocker(task, { requiredPreMergeStepIds: requiredCodeReviewOnly, mergeContent }))
      .toBeUndefined();
  });

  it("keeps refusing when the identity is OMITTED — recovery/discovery semantics unchanged", () => {
    const task = { ...base, workflowStepResults: exemplar };

    expect(getTaskMergeBlocker(task, { mergeContent })).toBe(PRE_MERGE_STEPS_FAILED_BLOCKER);
  });

  it("keeps refusing when the identity is an EMPTY set — an empty set is not \"no gates\"", () => {
    const task = { ...base, workflowStepResults: exemplar };

    expect(getTaskMergeBlocker(task, { requiredPreMergeStepIds: new Set<string>(), mergeContent }))
      .toBe(PRE_MERGE_STEPS_FAILED_BLOCKER);
  });

  it("never weakens the refusal for a row whose gate IS required, on either input shape", () => {
    const requiredGateFailed = [{
      ...orphanPlanReviewFailed,
      workflowStepId: "code-review",
      workflowStepName: "Code Review",
      reviewKind: "code" as const,
    }];
    const task = { ...base, workflowStepResults: requiredGateFailed };

    // Forwarded identity: the approval arm names the gate. Same refusal family, stricter sentence.
    const blocker = getTaskMergeBlocker(task, { requiredPreMergeStepIds: requiredCodeReviewOnly, mergeContent });
    expect(blocker).toContain("gate 'code-review'");
    expect(isPreMergeGateFailedBlocker(blocker)).toBe(true);

    // Results-only: the generic sentence this card must never stop returning for a required gate.
    expect(getTaskMergeBlocker(task, { mergeContent })).toBe(PRE_MERGE_STEPS_FAILED_BLOCKER);
  });

  it("drops the incomplete-steps sentence for an orphan pending row while a required gate keeps it", () => {
    const orphanPending = { ...orphanPlanReviewFailed, status: "pending" as const, verdict: undefined };
    const orphanCard = { ...base, workflowStepResults: [approvedCodeReview, orphanPending] };

    expect(getTaskMergeBlocker(orphanCard, { requiredPreMergeStepIds: requiredCodeReviewOnly, mergeContent }))
      .toBeUndefined();
    expect(getTaskMergeBlocker(orphanCard, { mergeContent }))
      .toBe("task has incomplete or failed pre-merge workflow steps");

    // A `pending` row belonging to a REQUIRED gate is still this scan's subject. The approval arm only
    // reads the LATEST row per gate, so an in-flight earlier attempt sitting below the approved row is
    // reported here rather than swallowed — narrowing must never hide a live required-gate attempt.
    const requiredPending = {
      ...base,
      workflowStepResults: [{ ...orphanPending, workflowStepId: "code-review" }, approvedCodeReview],
    };
    expect(getTaskMergeBlocker(requiredPending, { requiredPreMergeStepIds: requiredCodeReviewOnly, mergeContent }))
      .toBe("task has incomplete or failed pre-merge workflow steps");
  });

  it("stops counting a superseded row of an ORPHAN gate, for results-only callers too", () => {
    const supersededOrphan = { ...orphanPlanReviewFailed, supersededAt: "2026-11-17T00:53:00.000Z" };
    const task = { ...base, workflowStepResults: [approvedCodeReview, supersededOrphan] };

    expect(hasFailedPreMergeWorkflowStepRow(task)).toBe(false);
    expect(getTaskMergeBlocker(task, { mergeContent })).toBeUndefined();
    expect(getTaskMergeBlocker(task, { requiredPreMergeStepIds: requiredCodeReviewOnly, mergeContent }))
      .toBeUndefined();
  });

  it("still refuses a superseded row whose gate IS required — the approval arm owns that half", () => {
    const supersededRequired = {
      ...orphanPlanReviewFailed,
      workflowStepId: "code-review",
      workflowStepName: "Code Review",
      reviewKind: "code" as const,
      supersededAt: "2026-11-17T00:53:00.000Z",
    };
    const task = { ...base, workflowStepResults: [supersededRequired] };

    // The row predicate disowns it — that is what makes the retirement a repair, not a stamp…
    expect(hasFailedPreMergeWorkflowStepRow(task, requiredCodeReviewOnly)).toBe(false);
    // …while the gate's own approval evaluation refuses, because a `failed` row never approves and a
    // superseded row cannot approve. There is no green light in this shape.
    expect(hasFailedPreMergeWorkflowStepRow(task)).toBe(false);
    expect(getTaskMergeBlocker(task, { requiredPreMergeStepIds: requiredCodeReviewOnly, mergeContent }))
      .toContain("gate 'code-review'");
  });
});

describe("hasFailedPreMergeWorkflowStepRow keeps its unscoped answer for every recovery caller", () => {
  it("answers byte-identically to the pre-RUFU-1071 one-argument form", () => {
    const task = { workflowStepResults: exemplar };

    expect(hasFailedPreMergeWorkflowStepRow(task)).toBe(true);
    expect(hasFailedPreMergeWorkflowStepRow({ workflowStepResults: [] })).toBe(false);
    expect(hasFailedPreMergeWorkflowStepRow({})).toBe(false);
  });

  it("ignores non-pre-merge rows and empty identities, and narrows only on a populated identity", () => {
    const postMergeFailure = { ...orphanPlanReviewFailed, phase: "post-merge" as const };

    expect(hasFailedPreMergeWorkflowStepRow({ workflowStepResults: [postMergeFailure] })).toBe(false);
    expect(hasFailedPreMergeWorkflowStepRow({ workflowStepResults: exemplar }, new Set<string>())).toBe(true);
    expect(hasFailedPreMergeWorkflowStepRow({ workflowStepResults: exemplar }, requiredCodeReviewOnly)).toBe(false);
    expect(hasFailedPreMergeWorkflowStepRow(
      { workflowStepResults: exemplar },
      new Set(["code-review", "plan-review"]),
    )).toBe(true);
  });
});
