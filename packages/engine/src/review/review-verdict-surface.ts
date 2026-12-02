/**
 * FNXC:ReviewVerdictSurface 2026-11-28-06:34 (RUFU-1243):
 * THE ONE AUTHORITY FOR "MAY A WOKEN REVIEWER WRITE THIS GATE ROW RIGHT NOW".
 *
 * Two authorities used to answer related questions and never compared notes. The DISPATCH authority
 * (`classifyReviewCard` in `scheduling/review-dispatch-sweep.ts`) wakes a reviewer whenever
 * `hasRecordedCodeReviewVerdict(task)` is false, and the OFFER authority
 * (`heartbeatReviewVerdictGateOpens` in `review/record-review-verdict.ts`) decided separately whether to
 * hand that woken reviewer a verdict tool. Their status arms disagreed: dispatch counts a `skipped` row as
 * a verdict only when it carries `bypassedBy`, while the offer's status test was
 * `pending || isVerdictLessFailedGateRow(row)` and `isVerdictLessFailedGateRow` requires `failed`. So a
 * card whose last `code-review` row is the terminal verdict-less `skipped` shape was dispatched AND denied
 * the means to answer — 26 individually recorded wakes on 2026-11-27, each burning one of
 * `DEFAULT_REVIEW_MAX_ATTEMPTS = 3` and ending with a task document plus a History line instead of a gate
 * row. Measured live at planning time: RUFU-947, RUFU-927, and RUFU-1015 all sat in exactly that shape.
 *
 * This module owns the question so the two authorities cannot drift again. It is CLASSIFICATION ONLY:
 * it authors nothing, moves nothing, and decides no merge outcome. Every class is decided through the
 * SHIPPED core predicates (`isVerdictLessSkippedOwedVerdictRow`, `isVerdictLessFailedGateRow`,
 * `isWorkflowStepNotRun`, `isCodeReviewExcluded`, `hasNoCommitReviewExclusion`,
 * `describeMergeContentShape`) — no exclusion is re-spelled here, because a re-spelled exclusion is how a
 * widening silently steals another lane's row. Each withheld class additionally names the lane that DOES
 * own the row, so a refusal is answerable rather than merely recorded.
 *
 * Deliberately NOT surface classes: `task-not-owned` (needs the calling agent), `content-drift` and
 * `tip-state-unavailable` (need git), `fingerprint-unavailable` and `worktree-missing` (need the checkout
 * or the probe). Those stay refusals inside `recordHeartbeatReviewVerdict`, which remains the only place a
 * verdict is decided — the same boundary `heartbeatReviewVerdictGateOpens` already respected, and the
 * reason offer-parity here is asserted over structural candidacy only.
 */
import {
  CODE_REVIEW_GROUP_ID,
  describeMergeContentShape,
  hasNoCommitReviewExclusion,
  isCodeReviewExcluded,
  isVerdictLessFailedGateRow,
  isVerdictLessSkippedOwedVerdictRow,
  isWorkflowStepNotRun,
  WORKFLOW_STEP_NOT_RUN_REASONS,
  type Task,
  type WorkflowStepResult,
} from "@fusion/core";

/**
 * The closed classification vocabulary. The three `writable-*` members are the only states a woken
 * reviewer may author; every other member is a withhold that names its owning lane in `owner`.
 */
export const REVIEW_VERDICT_SURFACE_CODES = [
  /** A dispatched gate awaiting its callback. */
  "pending",
  /** FN-8492's / RUFU-217's crashed-or-rewritten gate row: no opinion was recorded, so a fresh run is owed. */
  "verdictless-failed",
  /** RUFU-657's terminal verdict-less `skipped` row — the class RUFU-1243 makes writable. */
  "owed-verdict-skipped",
  /** The gate has no result row at all: FN-9243 / RUFU-276's idle-seed lane's row to create. */
  "gate-row-absent",
  /** Every row was superseded (content moved); the dispatch sweep re-dispatches at the new fingerprint. */
  "all-superseded",
  /** FN-295's collateral archive carrier: an unconditional merge veto whose remedy is restore or bypass. */
  "archived-carrier",
  /** The live row already carries `reviewInputFingerprint`: FN-279's no-verdict re-seed lane owns it. */
  "already-proven",
  /** RUFU-375's refused-to-run class: an honest `notRunReason` is evidence, not a missing verdict. */
  "honest-not-run",
  /** A `notRunReason` outside the registered vocabulary: a writer defect, not a state to fill in. */
  "not-run-reason-unregistered",
  /** A waived skip — the operator's or the fast lane's decision, never an automatic lane's to re-arm. */
  "waived",
  /** The row carries an authored verdict: re-running it is the remediation lane's, never a second verdict. */
  "authored-verdict",
  /** Residual (e.g. `advisory_failure`): owned by failed-pre-merge-step recovery. */
  "gate-state-not-writable",
  /** A workspace gate is a per-repository rollup no single fingerprint can prove. */
  "workspace-unsupported",
  /** The card's own plan excluded code review (review level 0, or an explicit step list without it). */
  "review-excluded",
  /** The card declares `No commits expected`, so it has no reviewable diff by its own contract. */
  "no-commits-expected",
  /** The wake could not read the card, so nothing about its gate is knowable. */
  "task-read-failed",
] as const;
export type ReviewVerdictSurfaceCode = (typeof REVIEW_VERDICT_SURFACE_CODES)[number];

/**
 * The fixed owning-lane vocabulary. Every withheld class must resolve to one, because the standing rule
 * (AGENTS RUFU-466) is that a refusal class without a named recovery owner is ownerless by omission —
 * the exact defect this card removes.
 */
export const REVIEW_VERDICT_SURFACE_OWNERS = [
  /** This seam: the heartbeat reviewer lane authors the row itself. */
  "heartbeat-review-lane",
  /** FN-9243 / RUFU-276: seeds a gate that has never reported. */
  "merge-gate-seed",
  /** `scheduling/review-dispatch-sweep.ts`: opens the next attempt at the current content. */
  "review-dispatch-sweep",
  /** FN-295's restore lane, or the FN-7720 audited operator bypass. */
  "remediation-restore-or-bypass",
  /** FN-279's no-verdict re-seed: a row with content proof but no verdict. */
  "no-verdict-reseed",
  /** RUFU-375: the honest not-run refusal, which is the gate's own final answer. */
  "not-run-refusal",
  /** The skipped-writer inventory ratchet, which owns unregistered discriminator strings. */
  "skipped-writer-inventory",
  /** FN-7720's operator waiver, or the fast-mode actor's intentional skip. */
  "operator-waiver",
  /** Review remediation / convergence: an authored non-approval is a veto to satisfy, not to overwrite. */
  "review-remediation",
  /** Failed-pre-merge-step recovery and the bounded re-run routers. */
  "failed-gate-remediation",
  /** The workspace review lane: its `repositoryReviewOutcomes` verdict surface is separate unbuilt work. */
  "workspace-review-lane",
  /** Nobody: the card's own plan contract said this gate is not wanted. */
  "plan-contract",
  /** The store read itself; no lane owns a transient read failure, so the wake simply performs no action. */
  "task-store-read",
] as const;
export type ReviewVerdictSurfaceOwner = (typeof REVIEW_VERDICT_SURFACE_OWNERS)[number];

export interface ReviewVerdictSurfaceDecision {
  /** True exactly when a woken reviewer may author the gate row right now. */
  writable: boolean;
  code: ReviewVerdictSurfaceCode;
  owner: ReviewVerdictSurfaceOwner;
}

/**
 * FNXC:ReviewVerdictSurface 2026-11-28-07:05 (RUFU-1243):
 * The withholds that must stay SILENT, declared as a named list rather than derived as a negation, so a
 * class added to `REVIEW_VERDICT_SURFACE_CODES` defaults to being narrated on the card (the RUFU-351
 * suppression-list discipline: an unanswered refusal is a bug, so suppression is what has to be explicit).
 *
 * - `review-excluded` / `no-commits-expected`: the card's own plan contract said it wants no code review, so
 *   a surface that is absent there is correct and announcing it would be noise. AC4 exists precisely to keep
 *   this silence, and it is keyed on the shipped exclusion predicates because the intake's own exemplar
 *   (RUFU-1015) was labelled "Plan Only" while its `enabledWorkflowSteps` actually contained `code-review` —
 *   a review-level NUMBER is not this discriminator.
 * - `task-read-failed`: a transient the wake cannot describe, because the sentence would have to name a class
 *   it just proved it cannot read. The next wake re-derives from the row, and a History line per read blip on
 *   every task-bound wake is noise the admission-fails-open rule already rejects elsewhere.
 */
export const REVIEW_VERDICT_SURFACE_SILENT_CODES: readonly ReviewVerdictSurfaceCode[] = [
  "review-excluded",
  "no-commits-expected",
  "task-read-failed",
] as const;

const WRITABLE_CODES: ReadonlySet<string> = new Set<string>([
  "pending",
  "verdictless-failed",
  "owed-verdict-skipped",
]);

function decide(code: ReviewVerdictSurfaceCode, owner: ReviewVerdictSurfaceOwner): ReviewVerdictSurfaceDecision {
  return { writable: WRITABLE_CODES.has(code), code, owner };
}

/*
FNXC:ReviewVerdictSurface 2026-11-28-08:05 (RUFU-1243):
The withheld classes a reviewer is TOLD about, derived from the same closed vocabulary the classifier returns
instead of restated in the prompt. `HEARTBEAT_CRITICAL_RULES` interpolates this list, so the lane's own
instruction text cannot name a class that does not exist nor omit one that does — and a new class defaults to
being announced unless it is added to the silent list above, which is the RUFU-351 suppression discipline this
family already uses. Deriving it here is also what retires the old instruction to report the absence in prose,
which is what turned 26 wakes into prose-for-gate-row deliverables: the rule now points at the durable History
line this module writes, rather than asking the agent to narrate the same refusal in its own words.
*/
export const NARRATED_WITHHELD_VERDICT_SURFACE_CODES: readonly ReviewVerdictSurfaceCode[] =
  REVIEW_VERDICT_SURFACE_CODES.filter(
    (code) => !WRITABLE_CODES.has(code) && !REVIEW_VERDICT_SURFACE_SILENT_CODES.includes(code),
  );

/** Every pre-merge `code-review` result, in persisted order, superseded ones included. */
export function preMergeCodeReviewRows(task: Pick<Task, "workflowStepResults">): WorkflowStepResult[] {
  return (task.workflowStepResults ?? []).filter(
    (row) => row.workflowStepId === CODE_REVIEW_GROUP_ID && (row.phase ?? "pre-merge") === "pre-merge",
  );
}

/**
 * The live row that owns the merge door: the LAST pre-merge `code-review` result that is not superseded.
 * Moved out of `record-review-verdict.ts` verbatim so the classifier and the write path resolve the same
 * row from one implementation — two copies of "which row is live" is the drift this card exists to stop.
 */
export function liveCodeReviewRow(task: Pick<Task, "workflowStepResults">): WorkflowStepResult | undefined {
  const rows = preMergeCodeReviewRows(task);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (!rows[index].supersededAt) return rows[index];
  }
  return undefined;
}

/** `notRunReason` present but outside the registered vocabulary — a writer defect, not a gate state. */
function hasUnregisteredNotRunReason(row: WorkflowStepResult): boolean {
  const declared = typeof row.notRunReason === "string" ? row.notRunReason : undefined;
  if (declared === undefined) return false;
  return !(WORKFLOW_STEP_NOT_RUN_REASONS as readonly string[]).includes(declared);
}

/**
 * Classify whether a woken reviewer may write this card's `code-review` gate row.
 *
 * `task` is null/undefined when the wake's own read failed — that is a class, not an absence of one, so
 * the caller can name it instead of returning silently. The evaluation ORDER mirrors
 * `recordHeartbeatReviewVerdict`'s guard order exactly, which is what makes offer and write agree; a
 * reordering must be made on both sides in the same commit.
 */
export function classifyReviewVerdictSurface(task: Task | null | undefined): ReviewVerdictSurfaceDecision {
  if (task == null) return decide("task-read-failed", "task-store-read");

  /*
  FNXC:ReviewVerdictSurface 2026-11-28-06:34 (RUFU-1243):
  The card's own intent outranks every row shape, and this is the AC4 guard: a Plan-Only or no-commits card
  must stay silent rather than become noise. It keys on the shipped predicates, NOT on a review-level number
  or a rendered wake label, because the intake's own exemplars carried two different labels —
  "Review Level: 1 (Plan and Code)" and "Review Level: 1 (Plan Only)" — under the SAME number 1, and a
  fourth (RUFU-1015) labelled Plan Only while its `enabledWorkflowSteps` actually contains `code-review`.
  `enabledWorkflowSteps` is the runtime source of truth; `reviewLevel` is creation-time only.
  */
  if (isCodeReviewExcluded(task)) return decide("review-excluded", "plan-contract");
  if (hasNoCommitReviewExclusion(task)) return decide("no-commits-expected", "plan-contract");

  if (describeMergeContentShape(task) === "workspace") return decide("workspace-unsupported", "workspace-review-lane");

  const rows = preMergeCodeReviewRows(task);
  const row = liveCodeReviewRow(task);
  if (!row) {
    // Superseded rows are real history: the sweep's next attempt owns them. Zero rows is the seed lane's.
    return rows.length > 0 ? decide("all-superseded", "review-dispatch-sweep") : decide("gate-row-absent", "merge-gate-seed");
  }

  // FN-295's veto outranks content proof: its stamp is the evidence a later pass reads to know what to fix.
  if (row.remediationArchivedAt != null) return decide("archived-carrier", "remediation-restore-or-bypass");

  // Content proof outranks the candidacy question: this seam appends nothing over a proven input.
  if (row.reviewInputFingerprint !== undefined) {
    return row.verdict == null
      ? decide("already-proven", "no-verdict-reseed")
      : decide("already-proven", "review-remediation");
  }

  if (row.status === "pending") return decide("pending", "heartbeat-review-lane");
  if (isVerdictLessFailedGateRow(row)) return decide("verdictless-failed", "heartbeat-review-lane");

  /*
  FNXC:ReviewVerdictSurface 2026-11-28-06:34 (RUFU-1243):
  The honest-not-run arms are checked BEFORE the owed-verdict predicate so each keeps its own name.
  `isVerdictLessSkippedOwedVerdictRow` already excludes an honest `notRunReason` and any unregistered
  string, so admitting it here cannot widen past what that predicate permits — but a withhold that answered
  only "gate-not-pending" would send an operator to the wrong lane: RUFU-375's refused-to-run row is the
  gate's FINAL honest answer, while an unregistered discriminator is a writer bug the inventory ratchet owns.
  */
  if (hasUnregisteredNotRunReason(row)) return decide("not-run-reason-unregistered", "skipped-writer-inventory");
  if (isWorkflowStepNotRun(row)) return decide("honest-not-run", "not-run-refusal");

  /*
  FNXC:ReviewVerdictSurface 2026-11-28-06:34 (RUFU-1243): THE WIDENING.
  RUFU-657's terminal verdict-less `skipped` row was the one owed-verdict state every witness refused:
  RUFU-217 needs `failed`, FN-8492 rewrites only `pending`, FN-9243 / RUFU-276 need ZERO rows, FN-295 needs
  an archive stamp, RUFU-391 needs an existing park, and RUFU-375 needs an honest reason. It was blocked and
  ownerless at once. Admitting it is not a reversal of reviewer authority — the class is defined by having
  recorded NO opinion (`verdict == null`), so a fresh evaluation at a fresh fingerprint asks for a verdict
  that never existed. Every exclusion that keeps this from stealing a sibling lane's row lives inside the
  shipped predicate (authored verdict, `bypassedBy`, `remediationArchivedAt`, `arbitrationDecision`, honest
  `notRunReason`, unregistered reason strings, script-mode gates) and is deliberately not restated here.
  */
  if (isVerdictLessSkippedOwedVerdictRow(row)) return decide("owed-verdict-skipped", "heartbeat-review-lane");

  if (row.bypassedBy !== undefined) return decide("waived", "operator-waiver");
  if (row.verdict != null) return decide("authored-verdict", "review-remediation");

  // Residual: `advisory_failure` and any other terminal state. Named, bounded, and owned — never silent.
  return decide("gate-state-not-writable", "failed-gate-remediation");
}
