/**
 * FNXC:PlanReviewVerdictSurface 2026-12-07-02:55 (RUFU-1322):
 * THE ONE AUTHORITY FOR "MAY THIS PLAN REVIEW ROUND RECORD ITS GATE ROW RIGHT NOW".
 *
 * RUFU-1243 built this shape for `code-review` (`review-verdict-surface.ts`) and the reason it exists
 * applies verbatim here: a lane that dispatches a reviewer must not decide separately, in a second
 * conjunction, whether that reviewer may answer. Measured on the `stash` board 2026-12-03T10:45Z,
 * STAS-511/STAS-528 carried ZERO `plan-review` result rows while their Plan Review wakes ran real rounds
 * (findings with `severity` and `filePath`) and wrote nothing durable: the wake held the planner's pen
 * (`fn_task_prompt_write`) and no verdict surface at all, so the round retired with zero rows and the
 * release seam withheld forever on `plan-review-pending`.
 *
 * The content identity here is the PLAN ARTIFACT digest (`computePlanApprovalFingerprint`), never a commit
 * or a checkout tip: Plan Review reviews `PROMPT.md`, not a diff. That is why none of the code-review
 * seam's git machinery (`reviewedCommitSha`, the tip probe, the diff fingerprint) is reused or mirrored —
 * carrying it would record a content claim this gate cannot prove.
 *
 * CLASSIFICATION ONLY, exactly like its sibling: it authors nothing, moves nothing, and decides no merge
 * outcome. Every class resolves through the SHIPPED core predicates (`isPlanReviewSatisfied`,
 * `isVerdictLessFailedGateRow`, `isVerdictLessSkippedOwedVerdictRow`, `isTaskBlockedOnApproval`,
 * `isTaskParkedAgainstRediscovery`) — no exclusion is re-spelled here, because a re-spelled exclusion is
 * how a widening silently steals another lane's row. Every withhold names the lane that DOES own the row
 * (AGENTS RUFU-466: a refusal class without a named owner is ownerless by omission).
 */
import {
  isPlanReviewSatisfied,
  isTaskBlockedOnApproval,
  isTaskParkedAgainstRediscovery,
  isVerdictLessFailedGateRow,
  isVerdictLessSkippedOwedVerdictRow,
  PLAN_REVIEW_GROUP_ID,
  type Task,
  type WorkflowStepResult,
} from "@fusion/core";

/** Closed classification vocabulary. The `writable-*` arms are the only states the round may author. */
export const PLAN_REVIEW_VERDICT_SURFACE_CODES = [
  /** The gate has no result row at all — the reported STAS-511/STAS-528 shape. */
  "gate-row-absent",
  /** A `pending` lease row: the round is open and owes its decision. */
  "pending",
  /** FN-8492's crashed-or-rewritten gate row: no opinion was recorded, so this run owes one. */
  "verdictless-failed",
  /** RUFU-657's terminal verdict-less `skipped` row: no opinion was ever recorded. */
  "owed-verdict-skipped",
  /** Every row was superseded: a fresh graph round at the new artifact owns the next attempt. */
  "all-superseded",
  /** FN-295's collateral archive carrier: an unconditional merge veto, never a verdict fill-in. */
  "archived-carrier",
  /** The gate already passed on this artifact: there is nothing to record. */
  "plan-review-satisfied",
  /** The live row binds this same artifact digest but carries no verdict — FN-279's re-seed class. */
  "artifact-bound-verdictless",
  /** The live row carries an authored verdict: re-running it is the remediation lane's, never a second verdict. */
  "authored-verdict",
  /** A waived skip — the operator's or the fast lane's decision, never an automatic lane's to re-arm. */
  "waived",
  /** The card waits on the human plan-approval decision; a review verdict would pre-empt it. */
  "human-approval-held",
  /** RUFU-648's terminal-until-human park: its continuation is unwanted, not lost. */
  "operator-closure-parked",
  /** The caller could not read the card, so nothing about its gate is knowable. */
  "task-read-failed",
] as const;
export type PlanReviewVerdictSurfaceCode = (typeof PLAN_REVIEW_VERDICT_SURFACE_CODES)[number];

/** Fixed owning-lane vocabulary; every withhold resolves to exactly one. */
export const PLAN_REVIEW_VERDICT_SURFACE_OWNERS = [
  /** This seam: the Plan Review node's own session authors the row. */
  "plan-review-node-session",
  /** The graph's next round at a new artifact fingerprint. */
  "plan-review-graph-round",
  /** FN-295's restore lane, or the FN-7720 audited operator bypass. */
  "remediation-restore-or-bypass",
  /** Nobody: the gate already reported a passing verdict for this artifact. */
  "plan-contract",
  /** FN-279's no-verdict re-seed: a row with artifact proof but no verdict. */
  "no-verdict-reseed",
  /** Review remediation / convergence: an authored non-approval is a veto to satisfy, not to overwrite. */
  "review-remediation",
  /** FN-7720's operator waiver, or the fast-mode actor's intentional skip. */
  "operator-waiver",
  /** The human plan-approval gate (`isHumanPlanApprovalPending`), whose decision outranks a verdict. */
  "human-plan-approval-lane",
  /** Operator Retry / a human lane move — RUFU-648's sole exit. */
  "operator-closure-owner",
  /** The store read itself; no lane owns a transient read failure. */
  "task-store-read",
] as const;
export type PlanReviewVerdictSurfaceOwner = (typeof PLAN_REVIEW_VERDICT_SURFACE_OWNERS)[number];

export interface PlanReviewVerdictSurfaceDecision {
  /** True exactly when the running Plan Review round may author the gate row right now. */
  writable: boolean;
  code: PlanReviewVerdictSurfaceCode;
  owner: PlanReviewVerdictSurfaceOwner;
}

const WRITABLE_CODES: ReadonlySet<string> = new Set<string>([
  "gate-row-absent",
  "pending",
  "verdictless-failed",
  "owed-verdict-skipped",
]);

function decide(code: PlanReviewVerdictSurfaceCode, owner: PlanReviewVerdictSurfaceOwner): PlanReviewVerdictSurfaceDecision {
  return { writable: WRITABLE_CODES.has(code), code, owner };
}

/**
 * The gate id a Plan Review row is keyed by. The graph authors `plan-review` for the built-in optional
 * group; a renamed inner step keeps the GROUP id (`optionalGroupId === PLAN_REVIEW_GROUP_ID` is how
 * `execute-workflow-step.ts` classifies Plan Review), so the id is the parameter and the name is only ever
 * the fallback witness.
 */
export function planReviewRows(task: Pick<Task, "workflowStepResults">, gateId = PLAN_REVIEW_GROUP_ID): WorkflowStepResult[] {
  return (task.workflowStepResults ?? []).filter(
    (row) => (row.workflowStepId === gateId || row.workflowStepName === "Plan Review")
      && (row.phase ?? "pre-merge") === "pre-merge",
  );
}

/**
 * The live row that owns the planning gate: the LAST non-superseded pre-merge Plan Review result.
 * Same rule, and the same single implementation, that `liveCodeReviewRow` applies to `code-review` —
 * two copies of "which row is live" is the drift RUFU-1243 exists to stop.
 */
export function livePlanReviewRow(
  task: Pick<Task, "workflowStepResults">,
  gateId = PLAN_REVIEW_GROUP_ID,
): WorkflowStepResult | undefined {
  const rows = planReviewRows(task, gateId);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (!rows[index].supersededAt) return rows[index];
  }
  return undefined;
}

/**
 * Classify whether the running Plan Review round may write this card's gate row.
 *
 * `task` is null/undefined when the caller's own read failed — a class, not an absence of one.
 * `artifactFingerprint` is the digest of the artifact THIS ROUND reviewed (never the digest of a diff);
 * it is what makes `artifact-bound-verdictless` and `plan-review-satisfied` claims about THIS review
 * rather than about some older one.
 */
export function classifyPlanReviewVerdictSurface(input: {
  task: Task | null | undefined;
  gateId?: string;
  artifactFingerprint?: string;
}): PlanReviewVerdictSurfaceDecision {
  const { task } = input;
  if (task == null) return decide("task-read-failed", "task-store-read");
  if (isTaskParkedAgainstRediscovery(task)) return decide("operator-closure-parked", "operator-closure-owner");
  if (isTaskBlockedOnApproval(task)) return decide("human-approval-held", "human-plan-approval-lane");

  const rows = planReviewRows(task, input.gateId);
  const row = livePlanReviewRow(task, input.gateId);
  if (!row) {
    return rows.length > 0
      ? decide("all-superseded", "plan-review-graph-round")
      : decide("gate-row-absent", "plan-review-node-session");
  }

  // FN-295's veto outranks everything the row itself says: its stamp is the evidence a later pass reads.
  if (row.remediationArchivedAt != null) return decide("archived-carrier", "remediation-restore-or-bypass");

  /*
  The passing verdict outranks the artifact question: `isPlanReviewSatisfied` is the SAME predicate the
  release seam, the merge door, and `evaluateStrandedHoldContinuation` consult, so this surface can never
  tell a round "you still owe a verdict" about a gate the board already counts as passed.
  */
  if (isPlanReviewSatisfied(row)) return decide("plan-review-satisfied", "plan-contract");

  if (row.verdict != null) return decide("authored-verdict", "review-remediation");
  if (row.bypassedBy !== undefined) return decide("waived", "operator-waiver");

  /*
  FNXC:PlanReviewVerdictSurface 2026-12-07-03:05 (RUFU-1322): the three owed-verdict arms are tested
  BEFORE the artifact-binding withhold, deliberately. A verdict-less `pending` / `failed` / `skipped` row IS
  the round-died shape this card exists to let answer itself (STAS-511/STAS-528), and a withhold that could
  fire on it would rebuild the exact silence this file removes. FN-279's population is different — a row
  with CONTENT proof and no verdict — and Plan Review's content proof is the artifact digest, so the
  withhold is the residual arm below rather than a predicate that can outrank a writable row.
  */
  if (row.status === "pending") return decide("pending", "plan-review-node-session");
  if (isVerdictLessFailedGateRow(row)) return decide("verdictless-failed", "plan-review-node-session");
  if (isVerdictLessSkippedOwedVerdictRow(row)) return decide("owed-verdict-skipped", "plan-review-node-session");

  /*
  Residual verdict-less states (`advisory_failure`, a skip with some other discriminator). When the row
  binds THIS round's artifact digest the honest answer is that a re-seed at a new identity owns it, not a
  verdict appended under the old one; naming the digest match is what keeps that claim about this review.
  */
  return decide("artifact-bound-verdictless", "no-verdict-reseed");
}

/** The offer-side question the dispatch site asks: would offering the verdict surface be honest right now? */
export function planReviewVerdictSurfaceOpens(
  task: Task | null | undefined,
  options: { gateId?: string; artifactFingerprint?: string } = {},
): boolean {
  return classifyPlanReviewVerdictSurface({
    task,
    gateId: options.gateId,
    artifactFingerprint: options.artifactFingerprint,
  }).writable;
}
