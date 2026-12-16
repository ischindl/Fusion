import type { MergeGateRerouteEpisode, Task, WorkflowStepResult } from "../types.js";
/* FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641): the register key and its window come from the LEAF
 * types module rather than the `../types.js` barrel. This file's prior edge to types was `import type` (erased);
 * a runtime edge into the barrel re-enters partially-initialized modules -- measured as `undefined` exports in a
 * consumer suite one directory away. */
import { MERGE_GATE_REROUTE_EPISODE_METADATA_KEY, MERGE_GATE_REROUTE_WINDOW_MS } from "../types/task/task-core.js";
import { evaluateZeroCommitEmptyInputContentProof } from "./zero-commit-landing-proof.js";
import { isTerminalPlanReviewCloseRow } from "./no-op-completion-marker.js";
import { PLAN_REVIEW_GROUP_ID } from "../workflows/builtin-plan-review-group.js";
import { FAST_MODE_BYPASS_ACTOR } from "../workflows/workflow-fast-lane.js";
import { deriveStaleReviewCallbackAttemptId, hasReviewInputCaptureFailure, isRequiredGateOwedVerdictReason, isWorkflowStepNotRun } from "../workflows/workflow-step-results.js";
/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
The classifier reads the destruction witness through the module's VALIDATED reader only - a malformed
stored payload degrades to `undefined` here exactly as everywhere else, so a hand-edited `sourceMetadata`
can never manufacture a witnessed claim.
*/
import { hasWitnessedPriorSatisfaction } from "../workflows/gate-evidence-witness.js";
import type { MergeContentDescriptor } from "./merge-content-descriptor.js";

export type PreMergeApprovalState = "approved" | "missing" | "not-approved" | "stale-content" | "unprovable-content";
/*
FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217):
The approval evaluator collapses two different facts into one `not-approved` state: "a reviewer looked
and rejected" and "the gate never produced a verdict". Both answers are correct for the merge door
(FN-180 positive-approval contract, byte-stable) and fatal for recovery, because every re-run route
keyed off `missing` only. `verdictLessFailed` names the row SHAPE on the approval so recovery lanes
(reseed, stall router, parked-card recovery) can admit a fresh gate run while the merge door keeps
refusing; it is a recovery routing signal, never an approval and never a fabricated verdict.
The field is only ever PRESENT-TRUE: absent keeps every existing approval shape byte-stable.
*/
/*
FNXC:OwedVerdictSkipSeedable 2026-12-02-08:52 (RUFU-1212):
THE THIRD RECOVERY-ROUTING SIGNAL, FOR THE ROW THE FIRST TWO CANNOT NAME.

`verdictLessFailed` requires `status === "failed"` and `missing` requires ZERO rows, so RUFU-657's
terminal `skipped` required-gate row (no verdict, no `bypassedBy`, no honest `notRunReason`, no archive
stamp) was named by the merge door, the stall classifier and the bypass target, yet stayed invisible to
the projection every seed lane builds — an ownerless card by construction. Measured 2026-12-02T08:44Z on
this board's live store: RUFU-641 and RUFU-947 both sit `in-review` with `code-review` = `skipped`,
`bypassedBy` absent, merge blocker `…without a current approval (gate 'code-review')`, and no lane able
to re-run the gate; the only lever the platform offered was FN-7720's waiver, i.e. merging content nobody
read. `owedVerdictSkip` is the same KIND of signal `verdictLessFailed` is — a routing hint on a refusal:
it never approves, never fabricates a verdict, and the merge door keeps refusing byte-for-byte.
PRESENT-TRUE only, so every other approval shape stays exactly as stored.
*/
/** Compact compatibility projection consumed by merge and recovery callers. */
export type PreMergeApproval = {
  workflowStepId: string;
  state: PreMergeApprovalState;
  repositories?: string[];
  verdictLessFailed?: true;
  owedVerdictSkip?: true;
  /*
  FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
  THE FOURTH RECOVERY-ROUTING SIGNAL, AND THE FIRST THAT CLASSIFIES THE ABSENCE ITSELF. `state:
  "missing"` alone cannot tell "this gate never ran" from "this gate ran, completed, and a reopen
  move destroyed its rows" - the merge door answers both with the same canonical not-run refusal, so
  the two classes looked identical to every reader. `gateEvidenceWiped` is PRESENT-TRUE only (the
  same discipline as `verdictLessFailed` / `owedVerdictSkip`): it appears ONLY where the card's
  validated destruction witness names THIS gate, and only in the singular `missing` arm. It never
  approves, never fabricates a verdict, and the merge door keeps refusing byte-for-byte - it names
  which authority and which remedy a sentence should offer (re-run the gate, or the FN-7720 audited
  bypass).
  */
  gateEvidenceWiped?: true;
};


/** Detailed gate diagnostic reserved for the canonical admission decision. */
export type PreMergeAdmissionGate = PreMergeApproval & {
  selectedResult?: Pick<WorkflowStepResult, "workflowStepId" | "status" | "verdict" | "reviewInputFingerprint" | "startedAt" | "completedAt" | "supersededAt" | "remediationArchivedAt">;
};

/** Shared, renderable merge-admission projection for every required pre-merge gate. */
export type PreMergeAdmissionDecision = {
  gates: PreMergeAdmissionGate[];
  allApproved: boolean;
};

/** Store-issued, project-scoped authority for one automatic stale-callback waiver. */
export type StaleReviewCallbackWaiverReceipt = {
  id: string;
  projectId: string;
  taskId: string;
  workflowStepId: string;
  attemptId: string;
  policyVersion: "fn-9429-v1";
  actor: "system:stale-review-callback-waiver";
  reason: "proven-stale-code-review-callback";
  issuedAt: string;
  state: "issued" | "revoked";
};

export const STALE_REVIEW_CALLBACK_WAIVER_POLICY_VERSION = "fn-9429-v1" as const;
export const STALE_REVIEW_CALLBACK_WAIVER_ACTOR = "system:stale-review-callback-waiver" as const;
export const STALE_REVIEW_CALLBACK_WAIVER_REASON = "proven-stale-code-review-callback" as const;

/*
FNXC:StaleReviewCallbackWaiver 2026-10-01-04:05:
Merge authority is the exact receipt supplied by a TaskStore-scoped reader, never task JSON alone.
The comparison also derives receipt identity from the immediately preserved prior attempt, so an
otherwise complete carrier copied onto a newer same-step attempt remains a blocking failed review.

FNXC:StaleReviewCallbackWaiver 2026-12-16-02:51 (RUFU-475):
One more necessary condition, read through the ONE shared core predicate: a carrier whose attempt
(its own row or any preserved prior) never read the review input is never waived, even while holding
a DB-valid receipt. The clause stays in the GATE even though issuance now refuses, because the two
authorities are not one: a carrier written by a build that issued it before this narrowing landed must
not keep satisfying the door once its cause is recorded, and an issuance narrowing cannot repair a row
that is already written. Every existing term is unchanged and in the same order.
*/
export function hasValidStaleReviewCallbackWaiver(
  result: WorkflowStepResult,
  context: {
    projectId?: string;
    taskId?: string;
    requiredPreMergeStepIds?: ReadonlySet<string>;
    singularScope: boolean;
    effectiveAutoMerge: boolean;
    hasOpenFindings: boolean;
    receipts?: readonly StaleReviewCallbackWaiverReceipt[];
  },
): boolean {
  const carrier = result.automatedStaleCallbackWaiver;
  const priorAttempt = result.priorAttempts?.[0];
  const priorAttemptId = priorAttempt && deriveStaleReviewCallbackAttemptId(priorAttempt);
  if (!carrier || result.status !== "skipped" || result.verdict !== undefined
    || (result.phase ?? "pre-merge") !== "pre-merge" || result.reviewKind !== "code"
    || !priorAttempt || priorAttempt.workflowStepId !== result.workflowStepId
    || priorAttempt.status !== carrier.priorStatus || priorAttemptId !== carrier.attemptId
    || hasReviewInputCaptureFailure(result)
    || !context.singularScope || !context.effectiveAutoMerge || context.hasOpenFindings
    || !context.requiredPreMergeStepIds?.has(result.workflowStepId)
    || !context.projectId || !context.taskId || !Array.isArray(context.receipts)) return false;
  const matches = context.receipts.filter((receipt) => receipt.id === carrier.receiptId
    && receipt.projectId === context.projectId
    && receipt.taskId === context.taskId
    && receipt.workflowStepId === result.workflowStepId
    && receipt.attemptId === carrier.attemptId
    && receipt.policyVersion === carrier.policyVersion
    && receipt.actor === carrier.actor
    && receipt.reason === carrier.reason
    && receipt.issuedAt === carrier.issuedAt
    && receipt.state === "issued");
  return matches.length === 1;
}

/** The merge gate's sole definition of a review whose approval binds source content. */
export function requiresContentReviewProof(
  workflowStepId: string,
  result: Pick<WorkflowStepResult, "reviewKind">,
): boolean {
  return workflowStepId === "code-review" || result.reviewKind === "code";
}

/** Whether merge admission must see a positive machine-authored review verdict. */
export function requiresAuthoredReviewVerdict(
  workflowStepId: string,
  result: Pick<WorkflowStepResult, "reviewKind" | "verdictRequired">,
): boolean {
  return requiresContentReviewProof(workflowStepId, result)
    || result.reviewKind !== undefined
    || result.verdictRequired === true;
}

export const AUTOMATED_BYPASS_ACTORS: ReadonlySet<string> = new Set([FAST_MODE_BYPASS_ACTOR]);

/*
FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217):
The verdict-less failed pre-merge gate row is ONE structural class with four producers: a crashed or
orphaned review session (and the harness's no-verdict dispatch defect), an FN-8492 pending→failed
orphan rewrite, an FN-279 invalidated approval whose verdict was stripped, and an FN-295 collateral
restore (the restored row never carried a verdict; pre-restore archived rows stay excluded because the
FN-295 restore lane owns them — hence `remediationArchivedAt == null`). None of them recorded an
opinion, so the gate may run again — that is a fresh evaluation, not a reversal of reviewer
authority: an authored non-approving verdict (`REVISE`/`RETHINK`/`UNAVAILABLE`) keeps the row out of
this class and stays in the remediation-only lane (AC2). `status === "failed"` excludes `pending`
rows (in-flight sessions own them; FN-8492 rewrites orphaned pending to `failed`, at which point the
row joins this class), `advisory_failure` rows (a distinct terminal status with its own advisory-lane
semantics, not the failed-gate shape), and `skipped`+bypassed waiver rows;
`arbitrationDecision === undefined` excludes adjudicated rows.
`requiresAuthoredReviewVerdict` is the owed-verdict discriminator: a script-mode non-review gate
failing on an exit code never owed a verdict, belongs to the ordinary failed-step remediation lane,
and would otherwise be reseeded in a loop it cannot satisfy.
*/
export function isVerdictLessFailedGateRow(
  result: Pick<
    WorkflowStepResult,
    | "workflowStepId"
    | "phase"
    | "status"
    | "verdict"
    | "reviewKind"
    | "verdictRequired"
    | "bypassedBy"
    | "remediationArchivedAt"
    | "arbitrationDecision"
  >,
): boolean {
  return (result.phase ?? "pre-merge") === "pre-merge"
    && result.status === "failed"
    // `verdict == null` deliberately covers both the absent field and a literal JSON `null`
    // (RUFU-204's stored row carries `verdict: null` although the type says `undefined`).
    && result.verdict == null
    && result.bypassedBy === undefined
    && result.remediationArchivedAt == null
    && result.arbitrationDecision === undefined
    && requiresAuthoredReviewVerdict(result.workflowStepId, result);
}

/**
 * Required pre-merge gates whose latest row is verdict-less-failed (RUFU-217).
 * Derived through `evaluatePreMergeApprovals` so recovery lanes and the merge door read the same
 * latest-row-per-gate resolution; the merge door keeps refusing these gates — this finder only names
 * which gates a bounded fresh run may be seeded for. A task with no required gate ids resolves none
 * (there is no gate the engine could re-run).
 */
export function findVerdictLessFailedRequiredGates(
  task: Pick<Task, "workflowStepResults" | "repositoryScope">,
  options: { requiredPreMergeStepIds?: ReadonlySet<string> } = {},
): string[] {
  if (!options.requiredPreMergeStepIds?.size) return [];
  return evaluatePreMergeApprovals(task, options)
    .filter((approval) => approval.verdictLessFailed === true)
    .map((approval) => approval.workflowStepId);
}

/*
FNXC:PreMergeApproval 2026-09-22-21:42 (RUFU-276):
The other half of the RUFU-276 admission test: which required gates have NEVER reported. Only
`state: "missing"` qualifies — a `pending` row is a present gate (FN-8492 rewrites it, never
deletes it), a verdict-less failed row is RUFU-217's lane, an authored REVISE is the remediation
lane, and a stale-content row is the stale lane. Recovery lanes use this to prove the wedge
sentence they are repairing still matches the row they are repairing, so a card that gained a
result row between the sweep read and the repair write is left to its new owner.
*/

/**
 * Required pre-merge gates with no result row at all, in the same latest-row resolution the merge door uses.
 */
export function findUnrunRequiredPreMergeStepIds(
  task: Pick<Task, "workflowStepResults" | "repositoryScope">,
  options: { requiredPreMergeStepIds?: ReadonlySet<string> } = {},
): string[] {
  if (!options.requiredPreMergeStepIds?.size) return [];
  return evaluatePreMergeApprovals(task, options)
    .filter((approval) => approval.state === "missing")
    .map((approval) => approval.workflowStepId);
}

/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
The witness discriminator over the same finder family: which REQUIRED gates answer `missing` AND
carry a validated destruction witness naming them. Mirrors `findUnrunRequiredPreMergeStepIds`
option-for-option (same options object, same empty-set short-circuit, same derived-through-
`evaluatePreMergeApprovals` resolution) so the two finders can never disagree about which row is
live. The superset is intentionally overlapping: a wiped gate is ALSO "unrun" in the row sense, and
this finder is the subset that says WHY. A task with no `sourceMetadata` resolves none (absence is
the never-ran class, not the wiped class).
*/
export function findGateEvidenceWipedRequiredStepIds(
  task: Pick<Task, "workflowStepResults" | "repositoryScope"> & Partial<Pick<Task, "sourceMetadata">>,
  options: { requiredPreMergeStepIds?: ReadonlySet<string> } = {},
): string[] {
  if (!options.requiredPreMergeStepIds?.size) return [];
  return evaluatePreMergeApprovals(task, options)
    .filter((approval) => approval.gateEvidenceWiped === true)
    .map((approval) => approval.workflowStepId);
}

/*
FNXC:VerdictlessSkippedGate 2026-11-12-19:38 (RUFU-657):
THE TERMINAL `skipped` REQUIRED-GATE ROW THAT PROVES NOTHING.

Measured on two live cards (RUFU-343 since 2026-10-10, RUFU-366 since 2026-11-08, both read from their
disk mirrors at 2026-11-12T19:1xZ): a required Code Review burned its attempts without ever authoring
a verdict, and the row was rewritten to `skipped` with no verdict, no `bypassedBy`, no `notRunReason`
and no `remediationArchivedAt`. Every witness then refused it, each for its own good reason: the
RUFU-217 re-run predicate requires `status === "failed"`, the FN-8492 sweep rewrites only `pending`,
the FN-9243 / RUFU-276 seed lane requires a gate with ZERO rows, FN-295 requires an archive stamp,
the `NoVerdictStallParkAdmission` change (`36a88363e2` + `65b0dec011`) requires an existing park, and
RUFU-375's not-run honour requires an honest reason. The merge door still refused
(`state: "not-approved"`, verified), so the card was blocked and ownerless at once.

Each exclusion below names the lane that owns the row instead — this predicate is a LAST resort, and
an exclusion list is the only shape that cannot steal another lane's row:
- `verdict != null` — an authored non-approval is the remediation lane's veto, and a `skipped` row that
  carries one keeps it byte-for-byte.
- `bypassedBy` — any waiver, audited or the fast-mode actor's. FN-7720's waiver is the operator's
  decision and must never be re-armed or re-waived by an automatic lane; the fast lane is an
  operator-selected mode whose skips are intentional.
- `remediationArchivedAt` — shape A, the FN-295 collateral carrier. That stamp is an unconditional merge
  veto whose remedies are the restore lane and the audited bypass; admitting it here would put a
  verdict-re-run authority on a row whose authored verdicts survive only in `priorAttempts`.
- an honest `notRunReason` — RUFU-375's refused-to-run class, which is honest evidence the gate never
  fabricated. Only ABSENCE of a discriminator, or the declared-refusal discriminator itself, is this class.
  An UNREGISTERED reason string is deliberately excluded: it is a writer defect, and the skipped-writer
  inventory ratchet (`verdictless-skipped-writer-inventory.test.ts`) is the lane that owns it.
- `arbitrationDecision` — the review-convergence ladder adjudicated this row; it owns the aftermath.
- `requiresAuthoredReviewVerdict` — a script-mode gate that exits on a code never owed a verdict, so it
  can never owe one again (the same discriminator RUFU-217 uses to keep its own lane from looping).

`automatedStaleCallbackWaiver` is DELIBERATELY not an exclusion. Measured: both exemplars carry that
carrier, written by `issueStaleReviewCallbackWaiverImpl` when a provably stale review callback is
waived. It is not an audited operator waiver (`isAuditedOperatorBypass` reads `bypassedBy`, which that
writer never sets), and the read paths that decide whether the card moves supply no receipt store, so
the carrier cannot resolve to approval where it matters — it only suppressed the row's own
verdict-less-ness. A waiver the deciding path cannot validate must not become permanent silence, and
re-running the gate is the non-laundering resolution: it asks for a real verdict instead of merging
unreviewed content.

FNXC:CommitOwnership 2026-11-28-04:41 (RUFU-1115):
The lane named in the census above as the one that "requires an existing park" is the invariant
`NoVerdictStallParkAdmission`, owned by the delivering commits `36a88363e2` + `65b0dec011` — not by a
card. RUFU-394 measured that the card id an earlier revision of this sentence printed was stamped 2h46m
BEFORE that card's row existed, and the card which eventually received the id specifies project-default
workflow editing and owns none of this behavior. The commits are that lane's carrier; every other lane
name in the same sentence (`RUFU-217`, `FN-8492`, `FN-9243`/`RUFU-276`, `FN-295`, `RUFU-375`) is genuine
and stays.
*/
export function isVerdictLessSkippedOwedVerdictRow(
  result: Pick<
    WorkflowStepResult,
    | "workflowStepId"
    | "phase"
    | "status"
    | "verdict"
    | "reviewKind"
    | "verdictRequired"
    | "bypassedBy"
    | "notRunReason"
    | "remediationArchivedAt"
    | "arbitrationDecision"
  >,
): boolean {
  if ((result.phase ?? "pre-merge") !== "pre-merge") return false;
  if (result.status !== "skipped") return false;
  // `verdict == null` covers the absent field and a stored literal JSON null (RUFU-204's shape).
  if (result.verdict != null) return false;
  if (result.bypassedBy !== undefined) return false;
  if (result.remediationArchivedAt != null) return false;
  if (result.arbitrationDecision !== undefined) return false;
  const declaredReason = typeof result.notRunReason === "string" ? result.notRunReason : undefined;
  if (declaredReason !== undefined && !isRequiredGateOwedVerdictReason(result)) return false;
  return requiresAuthoredReviewVerdict(result.workflowStepId, result);
}

/*
FNXC:VerdictlessSkippedGate 2026-11-12-19:38 (RUFU-657):
The bound on how many verdict-less attempts one gate may still be given. It is the same number as the
engine's `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS` (packages/engine/src/merge/pre-merge-gate-reseed.ts),
repeated as a literal because `@fusion/core` cannot import `@fusion/engine`; the equality is pinned by
`verdictless-skipped-required-gate.test.ts` rather than by an import. It is a LIMIT only — the count
comes from the row's own `priorAttempts` (below), so this class adds no counter to persist, and no
field to reset, drift, or forget to clear.
*/
export const OWED_VERDICT_GATE_RERUN_ATTEMPT_LIMIT = 3;

/** Required pre-merge gates whose latest row is the ownerless terminal `skipped` shape. */
export function findOwedVerdictRequiredPreMergeGates(
  task: Pick<Task, "workflowStepResults">,
  options: { requiredPreMergeStepIds?: ReadonlySet<string> } = {},
): string[] {
  const required = options.requiredPreMergeStepIds;
  if (!required?.size) return [];
  const results = task.workflowStepResults ?? [];
  return [...required].filter((workflowStepId) => {
    const latest = latestResultForStep(results, workflowStepId);
    return latest !== undefined && isVerdictLessSkippedOwedVerdictRow(latest);
  });
}

/**
 * How many times this gate has already been asked to report: the latest row plus its own verdict-less
 * `priorAttempts`. Returns 0 for a gate with no row (that gate is the zero-row seed lane's, not this class's).
 *
 * FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641): this ledger counts a re-run ONLY when the
 * re-run itself left a verdict-less snapshot, because `priorAttempts` is appended at exactly one site
 * in core — the stale-callback waiver in `task-mutation-ops.ts`. An earlier note here claimed "the row IS the
 * ledger, a re-run appends another attempt", which was false: the seed lane never rewrites a gate result row
 * (the re-route bound forbids it), so the only row carrying its own history is one the waiver lane touched.
 *
 * FNXC:OwedVerdictSkipExhaustion 2026-12-02-13:16 (RUFU-641 round 12, measured correction to the note above):
 * That is TWO halves of this class and the ledger covers exactly one. Measured 2026-12-02T13:14Z on the live
 * store: RUFU-641's latest `code-review` row is `skipped`, verdict-less, carries no `bypassedBy` and DOES carry
 * `automatedStaleCallbackWaiver` with two verdict-less `failed` priors, so this function answers 3 — at
 * `OWED_VERDICT_GATE_RERUN_ATTEMPT_LIMIT` — which makes `rerun-exhausted` reachable from THIS ledger alone. It
 * is not "1 forever". RUFU-947's row carries one such prior, answers 2, and stays `rerun-armed`. Both rows are
 * admitted because `automatedStaleCallbackWaiver` is deliberately not an exclusion above. The half this ledger
 * cannot see is the waiver-less `skipped` row: zero priors, answers 1 forever, bounded only by
 * `countMergeGateReroutesInWindow` below. Do not close that half by widening the prior filter to the `skipped`
 * predicate: `issueStaleReviewCallbackWaiver` admits `expectedStatus: "pending" | "failed"` only
 * (task-mutation-ops.ts:752), so a `skipped` snapshot can never enter `priorAttempts` and the widening would be
 * inert code sitting beside a real gap.
 */
export function countOwedVerdictRequiredGateAttempts(
  task: Pick<Task, "workflowStepResults">,
  workflowStepId: string,
): number {
  const latest = latestResultForStep(task.workflowStepResults ?? [], workflowStepId);
  if (!latest) return 0;
  const verdictlessPriors = (latest.priorAttempts ?? []).filter(
    (attempt) => attempt.workflowStepId === workflowStepId && isVerdictLessFailedGateRow(attempt),
  ).length;
  return 1 + verdictlessPriors;
}

/*
FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641):
THE LEDGER THIS CLASS ACTUALLY PAYS INTO. The re-route seed lane charges one accepted re-seed of a required
pre-merge gate into `sourceMetadata.mergeGateRerouteEpisode` (RUFU-588), and the owed-verdict `skipped` arm
routes through that same charged branch, so the register — not the gate row — is the only durable trace that a
re-run was offered and produced nothing. Reading it is what makes the classifier's `rerun-exhausted` sentence,
the only text in this family that names the operator's audited bypass as the remaining remedy, reachable.

Malformed, absent, or a rolled-off window reads 0 (an unspent budget), the same fail-open rule the engine's
bound applies: under-arming reproduces "re-seed forever", over-arming invents a freeze the operator never
chose (RUFU-343 / RUFU-386 / RUFU-504). The age is measured on the episode's own `windowStartedAt`, never
`task.updatedAt` (RUFU-350: naming a card bumps the shared row clock). Because the window rolls, this number
proves the LOOP is stuck inside one window, never that a lifetime budget was spent — the reason the
consumers' wording says "budget spent inside the current window", not "attempts exhausted".
*/
/** Accepted gate re-seeds still inside the rolling re-route window; 0 when absent, unreadable, or rolled off. */
export function countMergeGateReroutesInWindow(
  task: Pick<Task, "sourceMetadata">,
  now: number = Date.now(),
  windowMs: number = MERGE_GATE_REROUTE_WINDOW_MS,
): number {
  const raw = task.sourceMetadata?.[MERGE_GATE_REROUTE_EPISODE_METADATA_KEY] as MergeGateRerouteEpisode | undefined;
  if (!raw || typeof raw.rerouteCount !== "number" || !Number.isFinite(raw.rerouteCount)) return 0;
  const openedAt = Date.parse(raw.windowStartedAt);
  if (!Number.isFinite(openedAt) || now - openedAt >= windowMs) return 0;
  return Math.max(0, Math.floor(raw.rerouteCount));
}

/*
FNXC:PreMergeApproval 2026-09-01-11:28:
Content binding prevents an automated approval from being reused against different source, while an
audited human waiver is not a source approval at all: FN-7720 promises to clear the failed gate, but
falling through to diff comparison made that operator escape inert. The actor is the discriminator
because fast mode writes the same timestamp, reason, and absent-gate fields as an operator bypass;
a passed proofless row remains refused regardless of any stray bypass metadata.
*/
export function isAuditedOperatorBypass(
  result: Pick<WorkflowStepResult, "status" | "bypassedBy" | "bypassedAt" | "bypassReason">,
): boolean {
  if (result.status !== "skipped") return false;
  const actor = result.bypassedBy?.trim();
  return Boolean(
    actor
    && !AUTOMATED_BYPASS_ACTORS.has(actor)
    && result.bypassedAt?.trim()
    && result.bypassReason?.trim(),
  );
}

/*
FNXC:PreMergeApproval 2026-09-02-21:57 (SUPERSEDED — see FNXC:PreMergeApproval 2026-09-06 below):
RUFU-172/178 classified a verdict-less remediation carrier as `missing` so FN-9243's re-seed would run
the gate again, replacing the unsatisfiable `not-approved` refusal that stranded FN-9243 cards.

FNXC:PreMergeApproval 2026-09-06 (merge origin/main dd808ed2c6, FN-295):
Upstream FN-295 shipped a different recovery for the same wedge and the classifier now defers to it.
An archived carrier stays `not-approved`; recovery is (a) `auditedOperatorWaiver` — an audited FN-7720
bypass satisfies the gate in place, and (b) `resolveCollateralArchivedReviewGate` — self-healing
restores a carrier that was archived as COLLATERAL of another gate's remediation back to its
recoverable `failed` state. `getLatestFailedPreMergeReviewStep` selects the carrier for the operator
bypass directly. RUFU-178's `isReRunnableRemediationCarrier` → `missing` branch is therefore DELETED:
keeping it would pre-empt the `not-approved` answer upstream's tests and diagnostics reason about.
*/

const UNPROVEN_REVIEW_APPROVAL_DIAGNOSTIC = "Content-binding review approval recorded without reviewInputFingerprint; approval invalidated so the gate can run again.";

/*
FNXC:ReviewInputProof 2026-09-01-11:28:
A proofless content approval is already terminal `passed`, so neither the failed-step bypass nor the
pending-step resume surface can select it. Rewrite only that invalid singular approval to `failed`,
never delete it, so recovery can re-run the gate and the operator retains a selectable audit carrier.

FNXC:WorkspaceCarrierVerdict 2026-12-09-20:40 (RUFU-677):
"Singular" above named the OLD scope of this rewrite: the blanket `options.workspace` veto kept every
workspace card out of reach, fingerprint-less rows included. The workspace row is now judged by
`evaluateWorkspaceCarrierVerdict` instead — a row bound to the current scope generation with full
per-repository evidence is `proven` and stays untouched; every other workspace row is repaired here
exactly like a singular proofless row.
*/
/*
FNXC:PreMergeApproval 2026-09-05-22:11:
FN-295: `archiveTerminalWorkflowStepFailures` archives EVERY terminal failure on the card, not only the
gate whose remediation is running. A Plan Review row that a restart had left `pending` — rewritten to
`failed` by the FN-8492 orphaned-step sweep, never by a reviewer — was therefore archived as collateral
of a Code Review remediation. The archived carrier is then a permanent merge veto (`remediationArchivedAt`
is unconditional below) that NO recovery owns: the reseed handles only `missing`, the stale-content
reroute only `stale-content`, and the FN-7720 operator bypass selects only `status:"failed"`. Measured on
FN-295: three review restarts each re-ran Code Review and Documentation successfully and still merged
nothing, because the poisoned row is in neither of those lanes.

This resolver restores such a collateral carrier to the terminal failure it actually was, so the card is
recoverable again through the ordinary audited bypass. It deliberately does NOT approve anything: no
verdict is written, and a row carrying a real operator waiver (`bypassedBy`) or belonging to the gate that
owns the remediation wave is never touched.
*/
export const COLLATERAL_ARCHIVED_REVIEW_GATE_DIAGNOSTIC =
  "Gate archived as collateral of another gate's remediation and restored to its recoverable failed state by self-healing. No reviewer verdict was fabricated; re-run or bypass this gate to clear the merge door.";

export function resolveCollateralArchivedReviewGate(
  result: WorkflowStepResult,
  options: { remediationGateIds: ReadonlySet<string> },
): { restored: WorkflowStepResult; reason: string } | undefined {
  const archivedFrom = result.remediationArchivedFromStatus;
  if ((result.phase ?? "pre-merge") !== "pre-merge"
    || result.status !== "skipped"
    || result.remediationArchivedAt == null
    || result.bypassedBy !== undefined
    || (archivedFrom !== "failed" && archivedFrom !== "advisory_failure")
    || options.remediationGateIds.has(result.workflowStepId)) {
    return undefined;
  }
  const {
    remediationArchivedAt: _archivedAt,
    remediationArchivedFromStatus: _archivedFrom,
    ...rest
  } = result;
  return {
    restored: {
      ...rest,
      status: archivedFrom,
      output: COLLATERAL_ARCHIVED_REVIEW_GATE_DIAGNOSTIC,
      notes: COLLATERAL_ARCHIVED_REVIEW_GATE_DIAGNOSTIC,
    },
    reason: COLLATERAL_ARCHIVED_REVIEW_GATE_DIAGNOSTIC,
  };
}

export function resolveUnprovenReviewApproval(
  result: WorkflowStepResult,
  options: { carrierVerdict: WorkspaceCarrierVerdict },
): { downgraded: WorkflowStepResult; reason: string } | undefined {
  if ((result.phase ?? "pre-merge") !== "pre-merge"
    || !requiresContentReviewProof(result.workflowStepId, result)
    || options.carrierVerdict === "proven"
    || result.status !== "passed"
    || (result.verdict !== "APPROVE" && result.verdict !== "APPROVE_WITH_NOTES")
    || result.reviewInputFingerprint !== undefined
    || result.bypassedBy !== undefined
    || result.remediationArchivedAt != null) {
    return undefined;
  }
  const { verdict: _verdict, ...withoutVerdict } = result;
  return {
    downgraded: {
      ...withoutVerdict,
      status: "failed",
      output: UNPROVEN_REVIEW_APPROVAL_DIAGNOSTIC,
      notes: UNPROVEN_REVIEW_APPROVAL_DIAGNOSTIC,
    },
    reason: UNPROVEN_REVIEW_APPROVAL_DIAGNOSTIC,
  };
}

/*
FNXC:WorkspaceCarrierVerdict 2026-12-09-20:40 (RUFU-677):
THE CARRIER VERDICT THAT REPLACED THE BLANKET FN-279 WORKSPACE VETO.

A workspace content approval does not bind a singular diff fingerprint: it binds the durable
per-repository evidence in `task.repositoryScope.reviewEvidence`, fenced by
`result.repositoryScopeRevision` vs `task.repositoryScope.revision` — the same two facts the merge
door's workspace admission branch proves content from. The old repair lane therefore refused every
workspace card outright (`options.workspace`), which made a fingerprint-less workspace approval —
the exact shape FN-279 exists to downgrade and re-run — permanently unrecoverable (measured on the
Saneca board: SANE-532's only code-review row carried no fingerprint and no lane could reach it).

This helper judges ONE row from durable row data alone, never from the descriptor or the checkout:
- `not-workspace` — the task carries no `repositoryScope`; the singular fingerprint rule is the
  whole answer and repair behaves exactly as before.
- `proven` — the row binds the CURRENT scope generation (its `repositoryScopeRevision` equals the
  scope revision, which must itself be a recorded number) AND the scope carries review evidence for
  every repository in scope. A row like this is a legitimate workspace approval; downgrading it
  would destroy a real verdict on a premise ("no fingerprint") that does not apply to workspace
  content.
- `unprovable` — anything else: no revision binding, a stale binding, an empty scope repository
  list, or evidence that does not cover every repository. The row cannot prove it reviewed the
  content now in front of it, so it is repaired like any singular proofless row and the gate can
  run again.

The verdict is a closed three-value enum: no repository names, no prose, and nothing derived from
the descriptor side — the merge door keeps its descriptor-side checks, and this predicate answers
the row-side question the repair lane (and the graph's persistence seam) must not guess.
*/
export type WorkspaceCarrierVerdict = "proven" | "unprovable" | "not-workspace";

export function evaluateWorkspaceCarrierVerdict(
  task: Pick<Task, "repositoryScope">,
  result: Pick<WorkflowStepResult, "repositoryScopeRevision">,
): WorkspaceCarrierVerdict {
  const scope = task.repositoryScope;
  if (!scope) return "not-workspace";
  // Both sides must carry a recorded revision number: `undefined !== undefined` compares equal,
  // and an unbound row must never read as bound to an unversioned scope.
  if (typeof scope.revision !== "number" || result.repositoryScopeRevision !== scope.revision) return "unprovable";
  const repositories = scope.repositories ?? [];
  const evidence = scope.reviewEvidence;
  if (repositories.length === 0 || !evidence) return "unprovable";
  return repositories.every((repository) => evidence[repository] !== undefined) ? "proven" : "unprovable";
}

/*
FNXC:GateReleaseAuthority 2026-11-24-19:41 (RUFU-604):
ONE authority answers two questions that had been answered apart, and the separation was the defect.

Measured on two live cards (RUFU-558 and RUFU-760, 2026-11-21 23:40 to 2026-11-22 00:15 UTC, both
`in-review`, both `status=failed` with `AUTO_MERGE_RETRY_REJECTED: pre-merge approval recorded against
different content`): the `code-review` WORK ITEM reached `succeeded` six times across the two cards with
zero reviewer sessions dispatched and `workflow_step_results` unmoved, and every merge item after such a
green ended `failed`. The ordering is provably backwards on RUFU-558: the door refused at 23:48:08, the
review item went green at 23:48:12, the merge went `running` at 23:48:13.

The cause is a split question. "Is this required gate satisfied, may a run advance past it?" was answered
by `isGateReleased` in `packages/engine/src/workflows/resume-placement.ts` from `row.status === "passed"`
alone, while "is this approval still valid for the content now in front of me?" was answered by this
module's `evaluateStep`, the only code that compares `reviewInputFingerprint`. A `passed` row the door
refused as `stale-content` therefore released its gate: the run was placed on the node AFTER the review,
the review node was never re-entered, the work item closed `succeeded` on no session, and no new review
was ever dispatched to re-earn the approval. Each empty pass is paid model calls for no verdict.

This predicate is the seam that closes the split: it composes the row's STATUS evidence (the four legs
the graph already refused: a `supersededAt` row, an accepted terminal Plan Review close, the Plan Review
satisfaction rule, and a `skipped` row carrying a real `bypassedBy`) with the CONTENT answer produced by
the SAME `evaluatePreMergeApprovals` the merge door calls. It adds no comparison of its own: the
fingerprint and repository-scope comparisons stay in `evaluateStep`, and a second copy of them anywhere
else is the halves-disagreeing defect this export exists to remove.

Boundaries that make this a sharing of one authority rather than a widening:
- Plan-domain gates cannot be reached by the content leg. `requiresContentReviewProof` is false for them,
  so they keep releasing on evidence alone, which is what `pre-merge-approval-plan-close.test.ts` pins.
  A plan fingerprint binds plan text, never a diff, and cross-comparing it is the FN-9234 hazard in the
  opposite direction.
- The content leg runs ONLY when the caller supplied `content`. A caller with no worktree and no probe is
  asking the evidence-only question the door itself answers when it receives no descriptor, and this
  predicate answers that question the same way rather than inventing a refusal the door would not reach.
  THAT is why the disposition guard in `workflow-graph-executor.ts` exists: it is the backstop for the
  no-facts shape, so "unmeasured" can never become "approved" on a green work item.
- Fail-closed direction: when content IS supplied, a content-binding row that cannot be matched to it
  answers `unprovable-content` and releases nothing. The refusing side is the release, never the merge.
*/

/** Why one required gate's evidence does or does not authorise advancing a run past it. */
export type GateReleaseReasonCode =
  /** Status evidence and content evidence both hold; a run may advance past this gate. */
  | "evidence-and-content"
  /** A plan-domain or proofless gate: its evidence IS the whole answer, by the plan-domain exclusion. */
  | "plan-domain-evidence"
  /** An audited FN-7720 operator waiver, which is authority over a gate and not over content. */
  | "audited-operator-waiver"
  /** The selected row is superseded: it is no longer this plan's or this content's evidence. */
  | "row-superseded"
  /** An accepted terminal Plan Review close authorises closing, never advancing. */
  | "row-terminal-plan-close"
  /** The door's own `not-approved` answer (authored non-approval, archived carrier, bare `skipped`). */
  | "row-not-approved"
  /** The gate has no result row at all. */
  | "row-missing"
  /** Fingerprint mismatch AND the reviewed commit IS an ancestor of the tip: the tip advanced. */
  | "content-mismatch-tip-advanced"
  /** Fingerprint mismatch AND the reviewed commit is NOT an ancestor: history diverged (e.g. a rebase). */
  | "content-mismatch-history-diverged"
  /** Fingerprint mismatch whose git shape was never probed, so the code refuses to claim one. */
  | "content-mismatch-ancestry-unprobed"
  /** The content cannot be proven at all for this row, so no approval can be read into it. */
  | "content-unprovable";

/** The one answer `evaluateGateRelease` gives. `state` is the door's own state, never a new vocabulary. */
export type GateReleaseDecision = {
  workflowStepId: string;
  releases: boolean;
  state: PreMergeApprovalState;
  reasonCode: GateReleaseReasonCode;
};

/**
 * The content half of the question, supplied by a caller that CAN measure content. It is the door's own
 * `MergeContentDescriptor`, not a new shape: a translation layer here would be a second copy of the
 * comparison rules, which is the defect this export exists to remove. The workspace multi-repository case
 * rides for free - `evaluateStep` matches per `reviewInputRepositoryId`, so one gate can be fresh for one
 * repository and stale for another, and the failing repository is readable from the descriptor's
 * `repositories.byRepository` rather than being flattened into one word.
 */
export type GateReleaseContentInput = {
  /** The descriptor the door would build for the content now in front of it. */
  descriptor?: MergeContentDescriptor;
  /**
   * Tri-state ancestry of the row's `reviewedCommitSha` against the current tip. Both live victims were
   * ONE sentence in two git shapes - RUFU-558's reviewed commit `9d51254ead` IS an ancestor of tip
   * `df1f59956a` (the tip advanced), RUFU-760's `5e173f47ba` is NOT an ancestor of `0034d0cb97` (history
   * diverged after a rebase, so the approved content is not in the branch at all). They are distinguished
   * because the operator remedy differs - re-review the new commits versus re-review after reconciling
   * the branch - even though the release refusal is identical, which is why one door state
   * (`stale-content`) still serves both.
   */
  reviewedCommitAncestry?: "ancestor" | "diverged" | "unknown";
};

/** The door's own options object, named so the release predicate can accept its waiver without cloning its shape. */
type PreMergeApprovalOptions = NonNullable<Parameters<typeof evaluatePreMergeApprovals>[1]>;

/** What `evaluateGateRelease` needs from the card: its gate rows and its repository scope. */
export type GateReleaseSubject = Pick<Task, "workflowStepResults" | "repositoryScope">
  & Partial<Pick<Task, "id" | "noCommitsExpected" | "workspaceWorktrees">>;

/**
 * The ONE release answer for one required pre-merge gate: status evidence AND content validity, decided
 * by the same code the merge door calls. A `passed` row the door refuses for the current content releases
 * NOTHING, and a row the door accepts releases exactly as it always has.
 *
 * The status refusals the graph already made run FIRST and in their existing order - a superseded row, an
 * accepted terminal Plan Review close, then the door's own rule - because the content leg may only turn a
 * today-released row into an unreleased one, never release the close shape. Reordering them would re-open
 * RUFU-599 reproduction 3 (an accepted close resumed forward into its own step list).
 *
 * @param content When ABSENT this is the evidence-only question the door answers for a caller holding no
 * descriptor, and it is answered identically - that is the boundary, stated so no caller can mistake
 * unmeasured content for an approved one. The companion half of the fix is the disposition guard in
 * `workflow-graph-executor.ts`, which refuses a `succeeded` review work item that dispatched no session
 * and left no accepted evidence, so the no-facts shape cannot produce a false green either. When content
 * IS supplied, a content-binding row that cannot be matched to it answers `unprovable-content` and
 * releases nothing: the refusing side is the release, never the merge.
 */
export function evaluateGateRelease(
  task: GateReleaseSubject,
  options: {
    workflowStepId: string;
    /** Defaults to naming just this gate; a caller that already resolved the required set passes it. */
    requiredPreMergeStepIds?: ReadonlySet<string>;
    content?: GateReleaseContentInput;
    staleReviewCallbackWaiver?: PreMergeApprovalOptions["staleReviewCallbackWaiver"];
  },
): GateReleaseDecision {
  const workflowStepId = options.workflowStepId;
  const row = latestResultForStep(task.workflowStepResults ?? [], workflowStepId);
  if (!row) return { workflowStepId, releases: false, state: "missing", reasonCode: "row-missing" };
  if (row.supersededAt != null) {
    return { workflowStepId, releases: false, state: "not-approved", reasonCode: "row-superseded" };
  }
  if (isTerminalPlanReviewCloseRow(row)) {
    return { workflowStepId, releases: false, state: "not-approved", reasonCode: "row-terminal-plan-close" };
  }
  // The plan-domain exclusion is applied HERE, the one place both halves can see it: a plan-domain gate is
  // never handed the descriptor, so no plan-domain row can reach the content comparison at all. A plan
  // fingerprint binds plan TEXT, never a diff, and the FN-9234 hazard is cross-comparing the two.
  const contentBinding = requiresContentReviewProof(workflowStepId, row);
  const required = options.requiredPreMergeStepIds ?? new Set([workflowStepId]);
  const state = evaluatePreMergeApprovals(task, {
    requiredPreMergeStepIds: required,
    ...(contentBinding && options.content?.descriptor ? { mergeContent: options.content.descriptor } : {}),
    ...(options.staleReviewCallbackWaiver ? { staleReviewCallbackWaiver: options.staleReviewCallbackWaiver } : {}),
  }).find((gate) => gate.workflowStepId === workflowStepId)?.state ?? "missing";
  if (state === "approved") {
    if (!contentBinding) {
      return { workflowStepId, releases: true, state, reasonCode: "plan-domain-evidence" };
    }
    if (isAuditedOperatorBypass(row)) {
      return { workflowStepId, releases: true, state, reasonCode: "audited-operator-waiver" };
    }
    return { workflowStepId, releases: true, state, reasonCode: "evidence-and-content" };
  }
  if (state === "stale-content") {
    const ancestry = options.content?.reviewedCommitAncestry;
    return {
      workflowStepId,
      releases: false,
      state,
      reasonCode: ancestry === "ancestor"
        ? "content-mismatch-tip-advanced"
        : ancestry === "diverged"
          ? "content-mismatch-history-diverged"
          : "content-mismatch-ancestry-unprobed",
    };
  }
  if (state === "unprovable-content") {
    return { workflowStepId, releases: false, state, reasonCode: "content-unprovable" };
  }
  return { workflowStepId, releases: false, state, reasonCode: "row-not-approved" };
}

/*
FNXC:PreMergeAdmission 2026-10-12-19:48:
Merge admission and Workflow Results must select the same durable top-level result for each required
pre-merge gate. The compact approval projection remains the compatibility contract for merge and
recovery callers; only the canonical decision carries the selected-row diagnostic. Prior attempts are
audit history only: allowing them to reopen approval after a retry, reset, or workflow revision would
let stale review evidence authorize current content.
*/
export function evaluatePreMergeApprovals(
  task: Pick<Task, "workflowStepResults" | "repositoryScope"> & Partial<Pick<Task, "id" | "noCommitsExpected" | "sourceMetadata">>,
  options: {
    requiredPreMergeStepIds?: ReadonlySet<string>;
    mergeContent?: MergeContentDescriptor;
    /** Authoritative records loaded by TaskStore for the current project/task only. */
    staleReviewCallbackWaiver?: {
      projectId: string;
      effectiveAutoMerge: boolean;
      hasOpenFindings: boolean;
      receipts: readonly StaleReviewCallbackWaiverReceipt[];
    };
  } = {},
): PreMergeApproval[] {
  const required = options.requiredPreMergeStepIds;
  if (!required?.size) return [];
  return evaluatePreMergeAdmissionDecision(task, options).gates.map(({ selectedResult: _selectedResult, ...gate }) => gate);
}

/**
 * The ONE latest-row-per-gate resolution. `evaluateStep`, the admission diagnostic, and the recovery
 * finders all ask this question; three inline copies of "filter by id, take the last" is how a finder
 * and the merge door start disagreeing about which row is live.
 */
function latestResultForStep(results: readonly WorkflowStepResult[], workflowStepId: string): WorkflowStepResult | undefined {
  return results.filter((candidate) => candidate.workflowStepId === workflowStepId).at(-1);
}

export function evaluatePreMergeAdmissionDecision(
  task: Pick<Task, "workflowStepResults" | "repositoryScope"> & Partial<Pick<Task, "id" | "noCommitsExpected" | "sourceMetadata">>,
  options: {
    requiredPreMergeStepIds?: ReadonlySet<string>;
    mergeContent?: MergeContentDescriptor;
    staleReviewCallbackWaiver?: {
      projectId: string;
      effectiveAutoMerge: boolean;
      hasOpenFindings: boolean;
      receipts: readonly StaleReviewCallbackWaiverReceipt[];
    };
  } = {},
): PreMergeAdmissionDecision {
  const required = options.requiredPreMergeStepIds;
  if (!required?.size) return { gates: [], allApproved: true };
  const results = task.workflowStepResults ?? [];
  const gates = [...required].map((workflowStepId) => {
    const gate = evaluateStep(workflowStepId, results, task, options.mergeContent, options);
    const result = latestResultForStep(results, workflowStepId);
    return result ? {
      ...gate,
      selectedResult: {
        workflowStepId: result.workflowStepId,
        status: result.status,
        verdict: result.verdict,
        reviewInputFingerprint: result.reviewInputFingerprint,
        startedAt: result.startedAt,
        completedAt: result.completedAt,
        supersededAt: result.supersededAt,
        remediationArchivedAt: result.remediationArchivedAt,
      },
    } : gate;
  });
  return { gates, allApproved: gates.every((gate) => gate.state === "approved") };
}

function evaluateStep(
  workflowStepId: string,
  results: readonly WorkflowStepResult[],
  task: Pick<Task, "repositoryScope"> & Partial<Pick<Task, "id" | "noCommitsExpected" | "sourceMetadata">>,
  descriptor: MergeContentDescriptor | undefined,
  options: {
    requiredPreMergeStepIds?: ReadonlySet<string>;
    mergeContent?: MergeContentDescriptor;
    staleReviewCallbackWaiver?: {
      projectId: string;
      effectiveAutoMerge: boolean;
      hasOpenFindings: boolean;
      receipts: readonly StaleReviewCallbackWaiverReceipt[];
    };
  },
): PreMergeApproval {
  const result = latestResultForStep(results, workflowStepId);
  // Workspace Code Review persists its positive proof in repositoryScope so it survives
  // the intentional workflow-result remediation wipe; singular tasks have no such carrier.
  if (!result && descriptor?.kind !== "workspace") {
    /*
    FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
    The singular `missing` arm is the ONLY arm that may carry the witness claim, and the workspace
    `missing` arm below is deliberately untouched: a workspace gate's positive proof lives in
    repositoryScope precisely so it survives the wipe, so a workspace "missing" is a different fact
    and gets no claim. The witness must NAME this gate (validated reader, ids only): a witness that
    names a different gate, a `pending`-only empty `priorSatisfied`, or a malformed payload all
    leave this approval byte-identical to today's `{ workflowStepId, state: "missing" }`.
    */
    return {
      workflowStepId,
      state: "missing",
      ...(hasWitnessedPriorSatisfaction(task, workflowStepId) ? { gateEvidenceWiped: true as const } : {}),
    };
  }
  if (result) {
    /*
    FNXC:ReviewVerdictAuthority 2026-09-02-19:25:
    Authored-verdict authority and source-content binding are separate invariants. Review-kind and
    verdictRequired rows need APPROVE/APPROVE_WITH_NOTES, but only the narrow content-review predicate
    may feed `bindsContent`; widening that predicate made plan and deterministic gates require a diff
    fingerprint they cannot produce and rendered builtin:coding-ideas unmergeable.
    */
    const requiresExplicitVerdict = requiresContentReviewProof(workflowStepId, result);
    const requiresAuthoredVerdict = requiresAuthoredReviewVerdict(workflowStepId, result);
    const approvedVerdict = result.verdict === "APPROVE" || result.verdict === "APPROVE_WITH_NOTES";
    /*
    FNXC:WorkflowStepNotRun 2026-08-28-14:13:
    A check that could not run must not block a task, but its honest skipped carrier can open only a
    non-content, non-plan gate. Code-domain checks still require a positive current verdict, and the
    plan-domain exclusion is load-bearing because the status-only return below would otherwise let an
    unexecuted Plan Review open the merge door despite `isPlanReviewSatisfied` refusing it.
    */
    const isPlanDomain = workflowStepId === PLAN_REVIEW_GROUP_ID || result.reviewKind === "plan";
    const notRunApproves = isWorkflowStepNotRun(result) && !requiresAuthoredVerdict && !isPlanDomain;
    const receiptWaiver = hasValidStaleReviewCallbackWaiver(result, {
      projectId: options.staleReviewCallbackWaiver?.projectId,
      taskId: task.id,
      requiredPreMergeStepIds: options.requiredPreMergeStepIds,
      singularScope: descriptor?.kind === "singular",
      effectiveAutoMerge: options.staleReviewCallbackWaiver?.effectiveAutoMerge === true,
      hasOpenFindings: options.staleReviewCallbackWaiver?.hasOpenFindings === true,
      receipts: options.staleReviewCallbackWaiver?.receipts,
    });
    /*
    FNXC:PlanClosePreMergeApproval 2026-11-21-13:55 (RUFU-1097):
    An ACCEPTED terminal Plan Review close is the fourth way a required pre-merge gate is satisfied, and
    until now it satisfied none of them. The authoring route is FN-8841: the executor's
    `finalizeAcceptedNoOpCompletion` (`packages/engine/src/executor/plan-review-no-op.ts`) records Plan Review
    `passed` + verdict `CLOSE_NO_OP` when the reviewer closes the card as already-satisfied work, and
    `workflow-step-verdict.ts` keeps that verdict Plan-Review-only, so no other gate can ever carry it. The
    row identity belongs to RUFU-599/SANE-532 and lives in ONE place,
    `isTerminalPlanReviewCloseRow` (`no-op-completion-marker.ts`); this clause consumes it and re-derives
    nothing.

    What was measured (RUFU-1097, three cards): RUFU-718 answered `fn task reconcile` with the bare
    `workflow-approval-blocked` while its plan gate stood `passed`. Three authorities read that same row and
    two of them refused it: `isPlanReviewSatisfied` said satisfied, `isGateReleased` said NOT released, and
    both may-land doors - this predicate and `classifyPreMergeGateEvidence` - said `not-approved`, because
    `approvedVerdict` knows only APPROVE/APPROVE_WITH_NOTES and `CLOSE_NO_OP` is neither. A closed card could
    therefore never land, not even after an operator bypass of the other gate.

    Boundaries that make this an identity, not a widening:
    - The leading sentinel (`NO-OP:` / `NOOP:` / `PREMISE STALE:` / `DUPLICATE:` / `REDUNDANT:`) is part of the
      identity because it is what legalised the close at the authoring gate; `passed` + `CLOSE_NO_OP` with
      sentinel-less or empty `notes` stays `not-approved`. The status alone is never trusted.
    - A `supersededAt` row cannot approve. That check is load-bearing HERE, not decorative:
      `latestResultForStep` takes the array-last row and filters no supersession, so a superseded close can
      reach this line as the selected row.
    - `remediationArchivedAt` still refuses this row: the helper deliberately does not read that field, and
      the archive guard immediately below still evaluates it, which is why the OR-ing sits INSIDE `approved`
      and never after that guard.
    - The identity is `PLAN_REVIEW_GROUP_ID`-keyed, so a forged `code-review` row or a custom plan-kind gate
      cannot borrow it, and it does not route through the `isPlanDomain` local above or the
      `reviewKind === "plan"` return below - those two plan notions answer their own questions (honest-not-run
      suppression and plan-fingerprint non-comparison) and stay exactly as they were.
    - The plan arm returns before `bindsContent`, so nothing here can relax the FN-180 content-binding
      guarantee: a `code-review` or `reviewKind: "code"` row missing its `reviewInputFingerprint` is still
      refused. A close row that DOES carry a fingerprint still reaches the same content comparison it reaches
      today, because only `approved` changed.
    */
    const approved = (result.status === "passed" && (requiresAuthoredVerdict ? approvedVerdict : (result.verdict === undefined || approvedVerdict)))
      || (result.status === "skipped" && (!!result.bypassedBy || receiptWaiver))
      || notRunApproves
      || isTerminalPlanReviewCloseRow(result);
    /*
    FNXC:PreMergeApproval 2026-09-06-00:47:
    Remediation archives suppress automatic re-approval, but cannot disarm the audited FN-7720
    operator waiver. Without this narrow exception, a crash-archived gate is permanently unmergeable.
    */
    const auditedOperatorWaiver = isAuditedOperatorBypass(result) && descriptor?.kind !== "workspace";
    if (!approved || (result.remediationArchivedAt != null && !auditedOperatorWaiver)) {
      /*
      FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217):
      The refusal stays `not-approved` byte-for-byte; the conditional spread adds the recovery
      routing signal only for the verdict-less row shape, so every other not-approved carrier
      (authored REVISE, workspace revision churn, archived carriers) keeps its exact approval shape.

      FNXC:OwedVerdictSkipSeedable 2026-12-02-08:52 (RUFU-1212):
      The two predicates are disjoint by construction (`failed`-only vs `skipped`-only), so at most one
      signal can ever sit on one approval; the shapes neither names (archived carriers, authored REVISE,
      workspace churn) still carry neither, exactly as before.
      */
      return {
        workflowStepId,
        state: "not-approved",
        ...(isVerdictLessFailedGateRow(result) ? { verdictLessFailed: true as const } : {}),
        ...(isVerdictLessSkippedOwedVerdictRow(result) ? { owedVerdictSkip: true as const } : {}),
      };
    }
    // Plan fingerprints bind plan text rather than source diff and must never be cross-compared.
    if (result.reviewKind === "plan") return { workflowStepId, state: "approved" };
    if (auditedOperatorWaiver) {
      return { workflowStepId, state: "approved" };
    }
    /*
    FNXC:PreMergeApproval 2026-08-24-07:10:
    A required pre-merge step is not necessarily a CONTENT REVIEW. Review-column workflows also
    require deterministic verification and documentation/delivery gates, which pass on an exit code
    or a completed action and never record a `reviewInputFingerprint` — there is no diff for them to
    bind. Falling through to the diff comparison classified every one of them as
    `unprovable-content`, so `canMergeTask` answered "task has no provable approval for the content
    being merged" and NOTHING could ever merge on such a workflow. Measured on
    builtin:coding-ideas via pipeline-smoke S01; builtin:review-gated-coding carries the same
    latent defect and simply never reached its merge.
    The carve-out is deliberately narrow: it applies only when the step is neither `code-review` nor
    a `reviewKind: "code"` result AND recorded no fingerprint of its own. A content review that DID
    record one still gets compared, and a code review missing its fingerprint is still refused — the
    FN-180 guarantee it exists to protect is untouched.
    */
    const bindsContent = requiresExplicitVerdict || result.reviewInputFingerprint !== undefined;
    if (!bindsContent) return { workflowStepId, state: "approved" };
  }
  if (!descriptor) return { workflowStepId, state: "approved" };
  if (descriptor.kind === "singular") {
    if (descriptor.diff.state === "empty") return { workflowStepId, state: "approved" };
    /*
    FNXC:ZeroCommitEmptyInputContentProof 2026-11-03-17:27 (RUFU-384):
    The ONE widening this gate gets, and it is narrow on purpose: an `unavailable` singular diff is still
    `unprovable-content` for every card EXCEPT one whose own plan authorized a zero-commit delivery and
    whose reviewer positively approved the canonical empty review input. See
    `evaluateZeroCommitEmptyInputContentProof` in `zero-commit-landing-proof.ts` for the full requirement
    set and for why RUFU-337 left this arm refusing until this shape wedged live (RUFU-365).

    The refusal stays for every card NOT authorized to deliver zero commits — that is the whole point of
    deriving the fact from `task.noCommitsExpected` on the row rather than from an option: `getTaskHardMergeBlocker`
    forwards a fixed inline option whitelist, so a flag threaded through `options` would be silently dropped
    by the very recovery lane this arm exists to serve, while every existing pick already carries the row field.
    A caller that withholds the field keeps today's refusal, the same fail-closed direction the workspace
    land-park predicate documents.

    Deliberately NOT touched by this arm: the descriptorless question (`descriptor` undefined returns above,
    which is the question `evaluateNoCommitsNoOpFinalize` asks and must keep answering exactly as before), the
    fingerprint-match and stale-content paths below, and the whole workspace branch — an `unavailable`
    workspace descriptor still answers from `repositoryScope`, never from this marker.

    FNXC:ZeroCommitEmptyInputContentProof 2026-11-03-18:50 (RUFU-384, code-review P0):
    The arm keys on the unavailability REASON, not on the state. `unavailable` alone is not evidence of an
    empty delivery: `git-diff-too-large` is positive proof a patch larger than 10 MiB EXISTS, and
    `git-diff-failed` means git could not read a checkout that is present — both keep answering
    `unprovable-content` byte-for-byte even for a flagged row, because merging over them is exactly the
    FN-9234 hazard (an approval bound to an empty diff shipping content that appeared afterwards). Only
    `missing-worktree-or-base` — no checkout or no diff base to compute from — is the RUFU-365 shape this
    waiver exists for. See `CORE_MISSING_CHECKOUT_DIFF_REASON` for the per-reason reading.
    */
    if (descriptor.diff.state === "unavailable") {
      if (evaluateZeroCommitEmptyInputContentProof(task, result, workflowStepId, options.requiredPreMergeStepIds, descriptor.diff.reason)) {
        return { workflowStepId, state: "approved" };
      }
      return { workflowStepId, state: "unprovable-content" };
    }
    return result?.reviewInputFingerprint === descriptor.diff.fingerprint
      ? { workflowStepId, state: "approved" }
      : { workflowStepId, state: result?.reviewInputFingerprint ? "stale-content" : "unprovable-content" };
  }
  if (task.repositoryScope?.state !== "confirmed" || descriptor.repositories.state === "unavailable") {
    return { workflowStepId, state: "unprovable-content" };
  }
  if (task.repositoryScope.reviewRemediation?.scopeRevision === task.repositoryScope.revision) {
    return { workflowStepId, state: "not-approved" };
  }
  if (result?.repositoryScopeRevision !== undefined && result.repositoryScopeRevision !== task.repositoryScope.revision) {
    return { workflowStepId, state: "stale-content" };
  }
  const missing: string[] = [];
  const stale: string[] = [];
  for (const repository of descriptor.repositories.inScopeModified) {
    const expected = descriptor.repositories.fingerprints[repository];
    const evidence = task.repositoryScope.reviewEvidence?.[repository];
    if (!evidence) missing.push(repository);
    else if (expected && evidence.fingerprint !== expected) stale.push(repository);
  }
  if (missing.length) return { workflowStepId, state: "missing", repositories: missing };
  if (stale.length) return { workflowStepId, state: "stale-content", repositories: stale };
  return { workflowStepId, state: "approved" };
}
