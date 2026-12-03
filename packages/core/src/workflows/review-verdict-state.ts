import { isSupersededStepResult } from "./workflow-step-results.js";
import { CODE_REVIEW_GROUP_ID } from "./builtin-code-review-group.js";

/*
FNXC:ReviewVerdictState 2026-10-19-12:20 (RUFU-369):
"Has a code-review verdict already been recorded for this card?" and "did this card ever ask for a code review?"
were private to `scheduling/review-dispatch-sweep.ts`, which is the DISPATCH authority. RUFU-369 found the same
question being answered by a second authority — the reviewer lane's heartbeat wake — with no answer at all: a
reviewer-capability agent holding a bind on a card whose lifecycle cannot carry an open `code-review` gate was
woken anyway (RUFU-350: `done`, landed, gate already approved; RUFU-365/366: `todo`, zero steps run,
`**No commits expected:** true`), and a reviewer session has no verdict surface after U10, so the wake burned a
whole session on a gate that does not exist.

The two predicates live here so the dispatch sweep and the wake seam answer from ONE implementation and cannot
drift. STATE, not authority: `review-verdict-authority.ts` answers "must this step author a structured verdict",
and `merge/required-pre-merge-steps.ts` answers "which gates must the merge door see"; this module answers only
"does the row already carry one".
*/

/**
 * The lane's own authority on "review happened": a non-superseded code-review step result that
 * carries an authored outcome.
 *
 * FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review G2), premise corrected 2026-11-30 by RUFU-872:
 * `skipped` counts when a named authority skipped the step (`bypassedBy`, FN-7720) — that is a recorded
 * human decision — or, since RUFU-872, when the CALLER brings back the merge authority's own answer that a
 * store-issued stale-callback waiver satisfied this exact gate on current content
 * (`waivedGateApproved`, see `hasCodeReviewWaiverCarrier`).
 *
 * THE SENTENCE THIS CORRECTS: this block used to justify excluding every other `skipped` by claiming "the
 * merge gate refuses to approve on it for exactly the same reason". That premise died on 2026-10-01, when
 * the receipt-verified waiver arrived (RUFU-369's own card missed that arm). The merge door now approves
 * TWO `skipped` shapes: one with `bypassedBy`, and one whose waiver receipt the store attests and whose
 * content binding the door accepts. The honest statement of the excluded shape is therefore narrower than
 * the old one: a `skipped` carrying a `notRunReason` with neither `bypassedBy` nor a waiver carrier is the
 * MISSING-review shape this sweep exists to rescue, because then no authority — merge included — has
 * accepted the gate. Keeping that shape excluded is what preserves the rescue layer.
 *
 * `failed`/`advisory_failure` are authored review outcomes: their re-run belongs to the bounded
 * remediation authority (failed-pre-merge-step recovery, FN-7720 bypass), and dispatching a second
 * review here would race it. Superseded results (a newer commit invalidated them) and `pending`
 * results (dispatched, verdict never delivered) must not count, or the sweep would call an
 * unanswered review a completed one.
 *
 * @param waivedGateApproved The merge authority's answer for THIS card, produced by asking
 * `hasValidStaleReviewCallbackWaiver` over the store's receipt rows and then confirming the gate stands
 * `approved` in `evaluatePreMergeApprovals` over the card's CURRENT content descriptor. The default is
 * `false`, which means "nobody asked", and that is deliberately today's behavior: an unevaluated waiver is
 * not a verdict, and the fail-closed direction costs one wasted reviewer session rather than producing a
 * card the review lane can never release. Core never derives it — core has no store, no git, and no
 * descriptor; the caller that can reach the merge door supplies the answer, and
 * `hasCodeReviewWaiverCarrier` refuses to honour it for a row that carries no carrier, so a caller cannot
 * launder a `notRunReason` skip into a verdict by passing `true`.
 */
export function hasRecordedCodeReviewVerdict(
  task: { workflowStepResults?: readonly WorkflowStepResultLike[] | null },
  waivedGateApproved = false,
): boolean {
  const authoredOutcomeRecorded = (task.workflowStepResults ?? []).some(
    (result) =>
      result.workflowStepId === CODE_REVIEW_GROUP_ID &&
      !isSupersededStepResult(result) &&
      (result.status === "passed" ||
        ((result.status === "failed" || result.status === "advisory_failure") &&
          carriesAuthoredReviewOutcome(result)) ||
        (result.status === "skipped" && result.bypassedBy != null)),
  );
  /*
  FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
  The waiver arm is evaluated over the TASK, not inside the `.some()` above, and the difference is load-bearing
  rather than stylistic. Reading `automatedStaleCallbackWaiver` per row would let an OLD waived row satisfy the
  gate after a newer row replaced it — the shape where a card re-runs Code Review, the retry lands `pending`,
  and the card silently stops being reviewable because a supersession-ineligible older carrier still matches.
  `hasCodeReviewWaiverCarrier` asks the merge door's question against the LIVE row (its array-last, matching
  `latestResultForStep`), so the answer can only ever be about the row the door itself would evaluate. A
  `bypassedBy` row stays in the arm above, which is why the two never both claim one row.
  */
  return authoredOutcomeRecorded || (waivedGateApproved && hasCodeReviewWaiverCarrier(task));
}

/*
FNXC:ReviewVerdictState 2026-11-30-04:04 (RUFU-872):
Which code-review row is the LIVE one. The merge authority answers from `latestResultForStep` — the
array-last row for the gate, not the array-first — and any second recipe for that question is how a
recovery lane and the door start disagreeing about which row is live. This is that one recipe, expressed
structurally so this module stays import-light, and it is shared for the same reason RUFU-369 shared the
other two predicates: the review lane and the engine's parity resolver must read the same row the door reads.

`supersededAt` is filtered HERE rather than left to callers because both consumers already exclude a
superseded row from counting a verdict; a helper that returned a superseded row would hand one consumer a
row its own predicate then refuses to trust.
*/
export function latestCodeReviewStepResult<T extends WorkflowStepResultLike>(task: {
  workflowStepResults?: readonly T[] | null;
}): T | undefined {
  return (task.workflowStepResults ?? [])
    .filter((result) => result.workflowStepId === CODE_REVIEW_GROUP_ID && !isSupersededStepResult(result))
    .at(-1);
}

/*
FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
THE CARRIER TEST, NOT THE WAIVER DECISION. Two authorities on this board answer "is this card's
`code-review` gate already satisfied?" and until this card they disagreed on one shape: a row the system
waived automatically after a proven-stale review callback. The merge door accepts it
(`merge/pre-merge-approval.ts` `hasValidStaleReviewCallbackWaiver` + the `skipped` arm of `evaluateStep`'
`approved` expression), while `hasRecordedCodeReviewVerdict` — read by the reviewer heartbeat wake
(`agents/wake-bind.ts`) and the review-dispatch sweep (`scheduling/review-dispatch-sweep.ts`) — saw only
`skipped` with no `bypassedBy` and called the same card unreviewed forever. RUFU-281 and RUFU-343 are the
measured cards: permanent review candidates, each wake burning a full session that after U10 has no
surface on which to record a verdict — the exact class RUFU-369 was created to kill, in the waiver arm it
missed.

This helper states the ONE thing core may decide alone: the row claims a waiver. It never decides whether
the claim is true — that answer is a store receipt read plus a content binding over the card's current
diff, neither of which exists in `@fusion/core`, and RUFU-475 forbids deciding a waiver from field
presence or prose. So the parity is composed at the engine seam (which asks the merge authority) and this
function only refuses to let that answer be attached to a row that never carried a waiver: the forgery
guard for the operator's negative control, a `notRunReason` skip that no caller may promote by passing
`true`. The `bypassedBy == null` term keeps an operator bypass counted by its own arm, so the two
authorities never both claim one row.
*/
export function hasCodeReviewWaiverCarrier(task: {
  workflowStepResults?: readonly WorkflowStepResultLike[] | null;
}): boolean {
  const latest = latestCodeReviewStepResult(task);
  return latest?.status === "skipped"
    && latest.bypassedBy == null
    && latest.automatedStaleCallbackWaiver != null;
}

/*
FNXC:ReviewDispatch 2026-10-04-17:25 (RUFU-343):
The `failed` / `advisory_failure` arm above used to count ANY row with that status, on the premise that such a
row is an authored reviewer outcome. Measured on production it is not always one: SANE-406/468/504/531 carry
`code-review -> {status: "failed", verdict: null, bypassedBy: null}` with ZERO completed reviewer runs
(`task_reviewer_runs`: 3 rows, 0 completed, 2 invalidated), while their `plan-review` row on the same card does
carry a real verdict. An evidence-free failure row is the exact shape this sweep exists to rescue, and counting
it as a verdict made the card invisible to BOTH authorities at once: dispatch said `verdict-recorded` while the
merge gate refused the same reason.
The authority split stays: a failure that carries its verdict (REVISE/RETHINK/UNAVAILABLE) or an operator bypass
is still authored work, owned by failed-pre-merge-step recovery and FN-7720, and must not be re-dispatched here.
Only the row with no authored evidence at all stops counting.
*/
export function carriesAuthoredReviewOutcome(result: { verdict?: unknown; bypassedBy?: unknown }): boolean {
  return result.verdict != null || result.bypassedBy != null;
}

/**
 * The step-result shape the predicates here read; declared structurally so the module stays import-light.
 *
 * FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
 * `automatedStaleCallbackWaiver` is typed `unknown` on purpose and is the reason it had to be listed at
 * all. This structural row previously omitted the field, so the module could not even NAME the shape it
 * must not decide alone — a widened `skipped` arm keyed on nothing would then have been the only edit
 * available, and that is the RUFU-475 violation: a waiver is authority only while the STORE attests its
 * receipt and the merge door attests its content binding. Naming the field and reading it solely as
 * "this row claims a waiver" is the honest use; `unknown` is what stops a caller from reading
 * `receiptId`, `attemptId`, or any other sub-field as a claim core understands.
 */
export interface WorkflowStepResultLike {
  workflowStepId?: string;
  status?: string;
  supersededAt?: string | null;
  verdict?: unknown;
  bypassedBy?: unknown;
  automatedStaleCallbackWaiver?: unknown;
}

/*
FNXC:ReviewVerdictState 2026-10-19-12:20 (RUFU-369):
`enabledWorkflowSteps` is the runtime source of truth for which optional review groups a card
wants (reviewLevel is creation-time only). An unset list means the card never restricted
itself, so only an explicit list without code-review counts as a deliberate exclusion.
*/
export function isCodeReviewExcluded(task: {
  reviewLevel?: number;
  enabledWorkflowSteps?: readonly string[] | null;
}): boolean {
  if (task.reviewLevel === 0) return true;
  const enabled = task.enabledWorkflowSteps;
  return Array.isArray(enabled) && !enabled.includes(CODE_REVIEW_GROUP_ID);
}

/**
 * The card's own durable authorization that it lands with zero commits — plan-declared
 * `**No commits expected:** true`, the same flag `merge/zero-commit-landing-proof.ts` accepts as the reason
 * git has nothing to show, and the flag `merge/no-commits-finalize-guard.ts` lets finalize a zero-diff lane
 * WITHOUT an approved code review. A card carrying it therefore has no reviewable diff by its own contract,
 * so it is excluded from reviewer dispatch on both authorities.
 */
export function hasNoCommitReviewExclusion(task: { noCommitsExpected?: boolean }): boolean {
  return task.noCommitsExpected === true;
}
