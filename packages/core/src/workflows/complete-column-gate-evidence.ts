import {
  getPostMergeEvidenceGateStatuses,
} from "../merge/confirmed-merge-reconciliation.js";
import {
  isAuditedOperatorBypass,
  isVerdictLessSkippedOwedVerdictRow,
  requiresAuthoredReviewVerdict,
} from "../merge/pre-merge-approval.js";
import { isTerminalPlanReviewCloseRow } from "../merge/no-op-completion-marker.js";
import { resolveRequiredPreMergeStepIds } from "../merge/required-pre-merge-steps.js";
import { TransitionRejectionError } from "../task-store/errors.js";
import type { TransitionRejection } from "../tasks/transition-types.js";
import type { Task, WorkflowStepResult } from "../types.js";
import { resolveFastLaneRoute } from "./workflow-fast-lane.js";
import type { WorkflowIr } from "./workflow-ir-types.js";
import {
  isWorkflowOptionalGroupEnabled,
  resolveWorkflowOptionalSteps,
} from "./workflow-optional-steps.js";
import { isWorkflowStepNotRun, isSupersededStepResult } from "./workflow-step-results.js";
import {
  readOutsideWorkflowClosure,
  type OutsideWorkflowClosureRecord,
} from "./closure-disposition.js";

/*
FNXC:CompleteColumnGateEvidence 2026-10-11-17:20 (RUFU-406):
Measured 2026-09-29 on two cards: RUFU-389 reached `done` through a `todo → in-progress → done`
CLI chain run from an agent's bash, with ZERO `code-review` rows and no merge, and RUFU-337 sits
in the same shape with `noCommitsExpected: true`. Neither was refused, because the only complete-bound
refusal at the move seam is the MERGE blocker (`getTaskMergeBlocker`), and that resolver is consulted
only when the SOURCE column carries the `merge-blocker` trait — a `todo → done` move never asks it.
So a card could be terminal while every gate that verifies its work had said nothing about it.

This module is the missing gate-EVIDENCE half of that boundary: given the already-resolved workflow IR
and the card, it reports which required gates have no approving evidence. It is pure (no store, no
clock, no I/O) so the move seam, the tests, and any future graph-entry owner (RUFU-349 owns
`workflow-column-boundary.ts` node entry) read ONE classifier instead of writing parallel copies.

Deliberate boundaries:
- Identity of "required" is delegated to `resolveRequiredPreMergeStepIds` — this file never re-derives
  which gates are owed, so the merge door and this guard can never disagree about the SET.
- The waiver predicate is delegated to `isAuditedOperatorBypass` (FN-7720): the sanctioned override
  stays the audited bypass, which refuses every automated actor, so a machine `skipped` never reads
  as a human decision.
- Missing MERGE evidence is not this guard's subject. "Not merged yet" remains the exclusive authority
  of `getTaskMergeBlocker`; this file never reads `mergeDetails`.
*/

/** Which lane a required gate belongs to. Post-merge gates are owed AFTER landing. */
export type CompleteColumnGateLane = "pre-merge" | "post-merge";

/*
FNXC:CompleteColumnGateEvidence 2026-11-28-15:11 (RUFU-1144):
`closure-discharged` is the FIRST new state this classifier has had, and it is a passing state for
exactly one refusing shape. An outside-workflow closure (RUFU-1144) is a registered DECISION by an
authorized principal that the card's delivery happened outside Fusion, so the gate that never spoke
can no longer hold the card out of its terminal lane. It is a DISCHARGE, not evidence: no verdict is
authored, no `workflowStepResult` row is written, and `mergeDetails` is untouched. Discharging any
other state would silently overrule a gate that DID speak here, so `in-flight` and `not-approved`
refuse with a closure present exactly as they refuse without one. RUFU-1405 (2026-12-10) later added
one narrow member to the discharge set inside `unwaived-skip`: the SILENT shape — an ownerless
verdict-less owed-verdict skip, the same never-spoke fact `missing` rests on. Every skip shape that
carries a verdict, a waiver, an archive stamp, an arbitration decision, or arrives without a
validated record still refuses.
*/
/*
FNXC:GateRowRetirement 2026-12-03-17:42 (RUFU-1232):
`retired` is the SECOND state this classifier has gained, and it widens the discharge's REACH, not its
rule: a row stamped `supersededAt` has already been declared not-current by the engine that stamped it,
so discharging it overrules nothing that is still speaking. The set a closure may never overrule —
`in-flight`, `not-approved`, `unwaived-skip` — is unchanged by THIS change (RUFU-1405, 2026-12-10,
later discharged one narrow shape inside `unwaived-skip`: the silent ownerless verdict-less skip, at
the `case "skipped"` site below).
*/

/**
 * Evidence state of one required gate, as read from its LATEST result row.
 *
 * `satisfied`/`advisory`/`waived`/`not-run`/`closure-discharged` are passing states; `missing`/
 * `retired`/`in-flight`/`not-approved`/`unwaived-skip` refuse. The split is exhaustive over
 * `WorkflowStepResult["status"]` plus the absent-row case and the retired-row case, so an unknown
 * status fails closed.
 */
export type CompleteColumnGateEvidenceState =
  /** Approving evidence exists (`passed` with an approving verdict, or a status-only `passed` that owed none). */
  | "satisfied"
  /** `advisory_failure` — a terminal advisory outcome, deliberately non-blocking at this boundary. */
  | "advisory"
  /** `skipped` carrying an audited operator waiver (`bypassedBy`/`bypassedAt`/`bypassReason`). */
  | "waived"
  /** Honest non-run carrier (`skipped` + valid `notRunReason`) for a gate that owed no authored verdict. */
  | "not-run"
  /** Zero result rows: the required gate never ran. */
  | "missing"
  /**
   * The LATEST row exists but carries `supersededAt`: the engine retired it, so it is not current
   * evidence and satisfies no gate (RUFU-1232). Refuses without a closure exactly like `missing`, and
   * the refusal sentence says retired rather than "no result recorded" because a row DID run — the
   * honest difference matters to whoever reads the sentence. Discharged by a closure for the same
   * reason `missing` is: the gate has no current say.
   */
  | "retired"
  /**
   * The card carries a valid outside-workflow closure record and the gate's evidence is SILENT: zero
   * result rows (RUFU-1144), a row the engine retired (RUFU-1232), or an ownerless verdict-less
   * owed-verdict skip (RUFU-1405). The only state that converts a refusing finding into a pass, and
   * the conversion is a registered discharge authorized by a named principal — never an invented gate
   * result, and never around a gate that spoke.
   */
  | "closure-discharged"
  /** Latest row `pending` — an in-flight session owns it; a move must not pre-empt the verdict. */
  | "in-flight"
  /** A durable negative opinion: `failed`, a non-approving verdict, or a `passed` row that owed one. */
  | "not-approved"
  /**
   * `skipped` with no audited waiver — including a review-domain skip that owed an authored verdict.
   * The ownerless verdict-less sub-shape converts to `closure-discharged` under a validated record
   * (RUFU-1405); without one it refuses here like every other member of the state.
   */
  | "unwaived-skip";

/** States that refuse entry into a complete-trait column. */
const REFUSING_STATES: readonly CompleteColumnGateEvidenceState[] = [
  "missing",
  "retired",
  "in-flight",
  "not-approved",
  "unwaived-skip",
];

/** Human-readable clause per refusing state, for the deterministic refusal sentence. */
const STATE_CLAUSES: Readonly<Record<CompleteColumnGateEvidenceState, string>> = {
  satisfied: "approved",
  advisory: "recorded an advisory failure",
  waived: "waived by an audited operator bypass",
  "not-run": "reported it could not run",
  missing: "has no result recorded",
  retired: "has only a RETIRED result row (superseded, so it is not current evidence)",
  "closure-discharged": "was discharged by an operator-authorized outside-workflow closure",
  "in-flight": "is still running",
  "not-approved": "did not approve",
  "unwaived-skip": "was skipped without an audited operator waiver",
};

export interface CompleteColumnGateFinding {
  gateId: string;
  lane: CompleteColumnGateLane;
  state: CompleteColumnGateEvidenceState;
}

/**
 * The narrow card facts this classifier reads. `workspaceWorktrees` is required by the post-merge
 * helpers' delivery-shape exemption (RUFU-429); the rest are the fast-lane and gate-selection facts.
 * `sourceMetadata` (optional on the row) is where the RUFU-1144 closure record lives — the record is
 * read through `readOutsideWorkflowClosure`, never from a field of its own.
 */
export type CompleteColumnGateTask = Pick<
  Task,
  "enabledWorkflowSteps" | "workflowStepResults" | "executionMode" | "humanPlanApproval" | "workspaceWorktrees" | "sourceMetadata"
>;

/**
 * Why a workflow-aware card resolved ZERO required pre-merge gates. Registered as an explicit
 * vocabulary because "nothing is owed" has genuinely different causes, and an empty set that came
 * from an unreadable IR must not be reported as the same fact as a fast-lane route.
 */
export type CompleteColumnEmptyReason =
  /** Fast mode bypasses every pre-merge group by design (the resolver returns an empty set). */
  | "fast-lane-route"
  /** The IR declares no pre-merge optional group at all. */
  | "no-pre-merge-gates-declared"
  /** Pre-merge groups exist but this card's selection has every non-reporting one disabled. */
  | "all-pre-merge-gates-disabled"
  /** Every pre-merge group is reporting-only, so no approval is owed by construction. */
  | "reporting-only-pre-merge-gates";

export interface CompleteColumnGateEvidence {
  /** True when at least one required gate is in a refusing state. */
  refuse: boolean;
  /** Refusing findings only, ordered pre-merge-then-post-merge and by gate id for byte stability. */
  findings: CompleteColumnGateFinding[];
  /** Present only when the required pre-merge set resolved empty, naming WHICH empty case this is. */
  emptyReason?: CompleteColumnEmptyReason;
  /**
   * Gate ids whose SILENT evidence was discharged by an outside-workflow closure (RUFU-1144 `missing`,
   * RUFU-1232 `retired`, RUFU-1405 ownerless verdict-less `skipped`). Absent, not empty, when no
   * closure record was in play, so a reader can tell "nothing was discharged" from "the vocabulary
   * exists and matched nothing".
   */
  closureDischargedGateIds?: string[];
  requiredPreMergeGateCount: number;
  requiredPostMergeGateCount: number;
}

/** The latest row for one gate, or `undefined` when it never ran. */
export function findLatestWorkflowStepResult(
  results: readonly WorkflowStepResult[] | undefined,
  stepId: string,
): WorkflowStepResult | undefined {
  return results?.filter((entry) => entry.workflowStepId === stepId).at(-1);
}

/*
FNXC:CompleteColumnGateEvidence 2026-10-11-17:20 (RUFU-406) — divergence register vs merge authority:
This classifier is NOT `evaluatePreMergeApprovals` renamed. Two states deliberately differ, both in the
permissive direction, both required by this task's contract:
1. `advisory_failure` PASSES here. The merge door keeps it non-approved, so a card whose advisory gate
   failed can reach a terminal lane but still cannot publish — the stricter authority stays the merge
   door, which also owns content staleness this guard cannot see.
2. A non-review `skipped + notRunReason` carrier PASSES here, matching the merge door's honest-not-run
   reading; a skip on a gate that OWED an authored verdict (`requiresAuthoredReviewVerdict`) still
   refuses, so a `skipped` code-review can never masquerade as the honest tooling-unavailable shape.
   (RUFU-1405, 2026-12-10: under a validated closure record the ownerless verdict-less owed-verdict
   skip discharges as SILENCE — `closure-discharged`, never as the tooling-unavailable shape —
   mirroring the merge door's `owedVerdictSkip` arm; without a record it refuses exactly as before.)
Everything else agrees with the door because it reuses the door's own predicates
(`isAuditedOperatorBypass`, `requiresAuthoredReviewVerdict`). The parity test in
`__tests__/complete-column-gate-evidence.test.ts` pins both the agreement and these two exceptions,
so a future change to merge authority cannot silently move this gate.

FNXC:PlanCloseGateEvidence 2026-11-21-13:55 (RUFU-1097) — a third agreement, and one honest leftover:
An ACCEPTED terminal Plan Review close (`passed` + `CLOSE_NO_OP` + a leading sentinel) is the THIRD state
where this classifier and the merge door now answer the same thing, and it is an agreement, not a new
exception: both call the one exported identity, `isTerminalPlanReviewCloseRow` in
`merge/no-op-completion-marker.ts` (RUFU-599/SANE-532). Before this the
classifier refused that row (`passed` with a defined non-APPROVE verdict -> `not-approved`), which is why an
operator's manual move to a complete lane was refused for a card Plan Review had already closed — the same
row three authorities read three ways. Nothing is re-derived here.

One residue of that agreement is a genuine permissive divergence and is recorded rather than hidden: a close
carrying `remediationArchivedAt` classifies `satisfied` here (this switch never reads that field for any
shape) while the merge door still refuses it, because its archive suppression runs on `approved`. That is
the same direction as exception 1 — the terminal lane opens, publication does not — and the door stays the
stricter authority, so no content can merge on an archived carrier. It is pinned by name in the parity test
so widening the door's archive guard cannot silently widen this one too.
*/
/** Classify one required pre-merge gate from its latest row (delegating waiver/verdict-owed truth). */
export function classifyPreMergeGateEvidence(
  gateId: string,
  result: WorkflowStepResult | undefined,
  closure?: OutsideWorkflowClosureRecord | null,
): CompleteColumnGateEvidenceState {
  if (!result) {
    /*
    FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144):
    The ONE place a closure changes a verdict, and it is the no-current-row branch only (absent here,
    retired just below). The record is validated by `readOutsideWorkflowClosure` before it can reach
    here, so a malformed or reference-free blob in `sourceMetadata` discharges nothing — the discharge
    is reachable only through a record the store wrote after its own authorization and proof checks.
    */
    return closure ? "closure-discharged" : "missing";
  }
  // The audited override is the ONLY sanctioned way to pass a gate that never approved.
  if (isAuditedOperatorBypass(result)) return "waived";
  /*
  FNXC:GateRowRetirement 2026-12-03-17:42 (RUFU-1232):
  A row carrying `supersededAt` is the engine's own sentence that the verdict no longer governs its
  gate — `tasks/task-gate-evidence.ts` prints it as `superseded (not current evidence)`,
  `planner/plan-approval.ts` refuses to approve on it, and `workflows/review-verdict-state.ts` skips it.
  This classifier was the ONE authority that still read it as a live `not-approved`, so a card whose
  only plan-review row was retired by a dependency change could never be closed even with an
  operator-authorized outside-workflow closure in front of it, while the same card printed a marker
  declaring the row not current. Measured on RUFU-1232 at 17:28Z: one row, `failed/REVISE`,
  `supersededAt=2026-11-29T10:23:15.326Z reason=dependency-change`, work landed on main as f3939a1318,
  closure refused. A retired latest row is therefore the SAME question as an absent one — the gate has
  no current say — and never falls back to an older row, so a retired APPROVE cannot be resurrected as
  evidence either. The predicate is the shared `isSupersededStepResult`, not a re-expression.
  */
  if (isSupersededStepResult(result)) {
    return closure ? "closure-discharged" : "retired";
  }
  switch (result.status) {
    case "pending":
      return "in-flight";
    case "advisory_failure":
      return "advisory";
    case "passed": {
      if (result.verdict === "APPROVE" || result.verdict === "APPROVE_WITH_NOTES") return "satisfied";
      // RUFU-1097: the one accepted-close identity the merge door uses, so this lane cannot disagree with it.
      if (isTerminalPlanReviewCloseRow(result)) return "satisfied";
      if (result.verdict !== undefined) return "not-approved";
      // Status-only `passed`: a gate that owed no authored verdict is satisfied by its own pass.
      return requiresAuthoredReviewVerdict(gateId, result) ? "not-approved" : "satisfied";
    }
    case "failed":
      return "not-approved";
    case "skipped": {
      if (requiresAuthoredReviewVerdict(gateId, result)) {
        /*
        FNXC:CompleteColumnGateEvidence 2026-12-10-14:21 (RUFU-1405):
        The THIRD discharge, and the narrowest one: an OWNERLESS VERDICT-LESS owed-verdict skip. The
        gate owed an authored verdict and produced none — the row is SILENT, not dissenting, the exact
        fact RUFU-1144's `missing` and RUFU-1232's `retired` discharges both rest on. Measured on
        RUFU-1405 at 2026-12-10: the crashed reviewer (provider 402 RESOURCE_EXHAUSTED, prepayment
        credits depleted) left the latest `code-review` row `skipped` with no verdict, no `bypassedBy`,
        no honest `notRunReason`, no archive stamp, and no arbitration decision. The merge door already
        discharged that row under the closure record (the `owedVerdictSkip` arm, 651d22354f) while this
        guard refused the SAME row under the SAME record — the two-doors self-block RUFU-1327's rule
        exists for: the closure ladder's refusal sentence named an operator bypass as the remedy, and
        every door that records a bypass is operator-only and unreachable from the class that printed
        the sentence (the dashboard affordance did not render for the card, the HTTP door answered 401
        to the agent session by design, and the pi-extension tool is not an agent surface). The
        discharge consumes the SAME exported predicate the merge door routes on —
        `isVerdictLessSkippedOwedVerdictRow` — so the two doors cannot drift about which skip is
        silent (RefusalOwnership). Everything else keeps refusing with a closure present: a row
        carrying a verdict, a `bypassedBy`, a `remediationArchivedAt` archive stamp, an
        `arbitrationDecision`, a foreign `notRunReason`, the non-owed-verdict sub-branch below, and
        the whole state whenever no validated record is in front of it.
        */
        if (closure && isVerdictLessSkippedOwedVerdictRow(result)) return "closure-discharged";
        return "unwaived-skip";
      }
      return isWorkflowStepNotRun(result) ? "not-run" : "unwaived-skip";
    }
    default:
      // An unknown status is not evidence; fail closed rather than invent a pass.
      return "not-approved";
  }
}

/** Why the required pre-merge set is empty for a workflow-aware card. */
export function classifyEmptyRequiredPreMergeSet(
  ir: WorkflowIr,
  task: CompleteColumnGateTask,
): CompleteColumnEmptyReason {
  if (resolveFastLaneRoute(ir, task).active) return "fast-lane-route";
  const preMerge = resolveWorkflowOptionalSteps(ir).filter((step) => step.phase === "pre-merge");
  if (preMerge.length === 0) return "no-pre-merge-gates-declared";
  const owwable = preMerge.filter((step) => !step.reportingOnly);
  if (owwable.length === 0) return "reporting-only-pre-merge-gates";
  if (
    owwable.every(
      (step) => !isWorkflowOptionalGroupEnabled(task.enabledWorkflowSteps, step.templateId, step.defaultOn),
    )
  ) {
    return "all-pre-merge-gates-disabled";
  }
  // Unreachable for a resolver-consistent IR; report the narrowest honest cause.
  return "no-pre-merge-gates-declared";
}

/**
 * Evaluate the required-gate evidence a card presents before it may enter a complete-trait column.
 *
 * `ir` must already be resolved by the caller (the move seam resolves it inside KTD-5), which is why
 * this helper takes it as an argument instead of re-reading the store: a card whose workflow IR could
 * not be resolved never reaches here, so this file has no "read failed" branch to launder into either
 * a pass or a refusal.
 */
export function resolveCompleteColumnGateEvidence(args: {
  ir: WorkflowIr;
  task: CompleteColumnGateTask;
  /**
   * A closure record already validated by the caller (the move seam validates the incoming record
   * before it evaluates the guard over the draft task). When absent, the record is read from the
   * task's own `sourceMetadata` — the SAME validated reader, so the two sources cannot disagree.
   */
  closure?: OutsideWorkflowClosureRecord | null;
}): CompleteColumnGateEvidence {
  const { ir, task } = args;
  const closure = args.closure ?? readOutsideWorkflowClosure(task);
  const requiredPreMerge = resolveRequiredPreMergeStepIds(ir, task.enabledWorkflowSteps, task);
  const findings: CompleteColumnGateFinding[] = [];
  const closureDischargedGateIds: string[] = [];

  for (const gateId of requiredPreMerge) {
    const state = classifyPreMergeGateEvidence(
      gateId,
      findLatestWorkflowStepResult(task.workflowStepResults, gateId),
      closure,
    );
    if (state === "closure-discharged") closureDischargedGateIds.push(gateId);
    if (REFUSING_STATES.includes(state)) findings.push({ gateId, lane: "pre-merge", state });
  }

  /*
  FNXC:CompleteColumnGateEvidence 2026-10-11-17:20 (RUFU-406):
  Post-merge gates are checked for one thing only: a DURABLE NEGATIVE report. The post-merge helpers
  already fold the delivery-shape (RUFU-429) and no-reporter (RUFU-430) exemptions into their status, and
  they never report `not-approved` for an absent or honest not-run row — a card that has not merged yet
  simply has no post-merge evidence, which is the finalizer's and self-healing's domain, not a reason to
  refuse a move into the lane where that evidence would be produced. The engine-side evidence CONTRACT is
  deliberately not resolved here (it is async and provider-aware); the cost is that a CI-shaped gate on a
  reporter-less board reads `missing` instead of `not-applicable`, and `missing` never refuses.
  */
  const postMergeStatuses = getPostMergeEvidenceGateStatuses(task, ir, /* FNXC:PostMergeEvidenceContractRequired 2026-12-18-13:10 (RUFU-458): the contract argument is REQUIRED; this consumer is the tree's one deliberate unresolved read — the engine-side resolver is async and provider-aware and deliberately not reached from this synchronous core reader, so the explicit `undefined` states the fail-closed intent the FNXC block above describes. An upstream-shaped contract-less call is now a compile error. */ undefined);
  for (const status of postMergeStatuses) {
    if (status.state === "not-approved") findings.push({ gateId: status.gateId, lane: "post-merge", state: "not-approved" });
  }

  findings.sort((a, b) => (a.lane === b.lane ? a.gateId.localeCompare(b.gateId) : a.lane === "pre-merge" ? -1 : 1));

  return {
    refuse: findings.length > 0,
    findings,
    ...(requiredPreMerge.size === 0
      ? { emptyReason: classifyEmptyRequiredPreMergeSet(ir, task) }
      : {}),
    ...(closureDischargedGateIds.length > 0
      ? { closureDischargedGateIds: closureDischargedGateIds.sort((a, b) => a.localeCompare(b)) }
      : {}),
    requiredPreMergeGateCount: requiredPreMerge.size,
    requiredPostMergeGateCount: postMergeStatuses.length,
  };
}

/** Deterministic, surface-agnostic refusal sentence naming each silent gate and the remediation. */
export function describeCompleteColumnGateFindings(
  findings: readonly CompleteColumnGateFinding[],
  opts: { taskId: string; toColumn: string },
): string {
  const clauses = findings.map(
    (finding) =>
      `${finding.gateId} (${finding.lane}) ${STATE_CLAUSES[finding.state]}`,
  );
  return (
    `Required workflow gate evidence is missing for: ${clauses.join(", ")}. ` +
    `A card may not enter '${opts.toColumn}' until every required gate reports — run the gate, ` +
    // The remedy must be ACTIONABLE at the surface that reads it. There is no `fn task bypass-review`
    // subcommand — the audited waiver lives on the operator-only `fn_task_bypass_review` tool and the
    // card's Review menu (`POST /tasks/:id/bypass-review`) — so naming a CLI command here would hand an
    // agent a dead end and invite it to retry the move. `docs/cli-reference.md` documents the same pair.
    `or have an operator record the audited bypass with its reason (fn_task_bypass_review, `
    + `or POST /tasks/${opts.taskId}/bypass-review).`
  );
}

/**
 * The typed refusal for a complete-column move that lacks gate evidence.
 *
 * It is a `TransitionRejectionError` so every existing catcher (dashboard route, CLI, engine retry
 * router) keeps working by `instanceof`, while `.gateFindings` carries the structured facts for the
 * surfaces that want to name each gate without parsing prose.
 */
export class CompleteColumnGateEvidenceRejectionError extends TransitionRejectionError {
  readonly gateFindings: readonly CompleteColumnGateFinding[];
  constructor(rejection: TransitionRejection, message: string, gateFindings: readonly CompleteColumnGateFinding[]) {
    super(rejection, message);
    this.name = "CompleteColumnGateEvidenceRejectionError";
    this.gateFindings = gateFindings;
  }
}
