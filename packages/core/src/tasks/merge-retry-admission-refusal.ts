/*
FNXC:MergeRetryAdmission 2026-12-16-02:50 (RUFU-1102):
A Retry refusal on a review-lane card used to be invisible in one direction and dishonest in the other.
Invisible: the refusal wrote no History line and no run-audit row, so a card whose only obstacle was a
missing host callback kept `status=null` with no error and no recovery sweep could see it. Dishonest: the
sentence carried the word `authoritative` and read as an engine verdict about merge authority, while its
condition (`if (!options.resetInReviewMergeRetry)`) measured only that the HOST assembling the tool had
not passed the engine-owned reset callback.

This module gives each refusal's real cause its own name and sentence:
- the two genuine merge-protection refusals (`merge-queue-pending`, `owner-probe-unavailable`) and the
  review-state race (`review-state-changed`) keep their exact current wording — they must keep protecting
  a live merge handoff byte-for-byte;
- the three no-verdict fence outcomes share today's one unchanged sentence but carry three reason codes;
- the two wiring deficits (`reset-provider-unwired`, `no-verdict-fence-unwired`) name the class and the
  actionable alternative instead of borrowing a merge verdict. The word `authoritative` is forbidden in
  this module's prose; a completion-criterion code scan pins that.

Every refusal records one deduplicated History line through the shared `retry-refusal-log` writer, so the
card remembers a refusal the operator only reached by clicking. The refusal's only write is that line:
zero lifecycle mutation rides with it.
*/

import {
  recordRetryRefusalNotice,
  type ApprovalDestroyingRetryRefusalSource,
  type RetryRefusalLogStore,
} from "./retry-refusal-log.js";

/**
 * The closed refusal-class set of the merge-retry admission seam. Each code owns exactly one sentence;
 * a host that assembles a Retry tool without the engine-owned providers answers `*-unwired`, never a
 * merge-authority verdict.
 */
export type MergeRetryAdmissionRefusalCode =
  /** The host did not wire the engine-owned merge-retry reset, so this surface cannot probe merge ownership. A wiring gap, not a card verdict. */
  | "reset-provider-unwired"
  /** ProjectEngine still owns the queued merge handoff; retrying now could clobber an active merge. */
  | "merge-queue-pending"
  /** The merge-ownership probe could not be read; retry is refused because it could clobber an active merge. */
  | "owner-probe-unavailable"
  /** The card's review state changed under the retry (the provider observed a race). */
  | "review-state-changed"
  /** The no-verdict review fence observed a pending merge handoff. */
  | "no-verdict-fence-pending"
  /** The no-verdict review fence's ownership probe was unavailable. */
  | "no-verdict-fence-unavailable"
  /** The no-verdict review fence observed the card's review state change. */
  | "no-verdict-fence-changed"
  /** This host surface exposes no no-verdict review reroute provider at all; the fence was skipped here. */
  | "no-verdict-fence-unwired";

/** The closed code set as data, so a test or a scanner can enumerate it without parsing the type. */
export const MERGE_RETRY_ADMISSION_REFUSAL_CODES: readonly MergeRetryAdmissionRefusalCode[] = [
  "reset-provider-unwired",
  "merge-queue-pending",
  "owner-probe-unavailable",
  "review-state-changed",
  "no-verdict-fence-pending",
  "no-verdict-fence-unavailable",
  "no-verdict-fence-changed",
  "no-verdict-fence-unwired",
];

/*
FNXC:MergeRetryAdmission 2026-12-16-02:50 (RUFU-1102):
The four merge-protection / race sentences and the three no-verdict fence outcomes are BYTE-IDENTICAL to
the strings this seam answered before this module existed — they are the load-bearing protections and the
existing test corpus asserts them. Only the two `*-unwired` sentences are new prose, and they name the
wiring class and the actionable alternative instead of a merge verdict.
*/

/** The refusal sentence for one code, with the card's id embedded exactly as the surfaces answered before. */
export function mergeRetryAdmissionRefusalSentence(
  code: MergeRetryAdmissionRefusalCode,
  taskId: string,
): string {
  switch (code) {
    case "reset-provider-unwired":
      return `Task ${taskId} was not retried because this host did not wire the engine-owned merge-retry reset callback, so this surface cannot tell whether a merge is queued or active. That is a wiring gap, not a judgement about the card. Use the running dashboard's Retry action, where ProjectEngine owns the merge queue.`;
    case "merge-queue-pending":
      return `Task ${taskId} cannot be retried while a merge is queued or active`;
    case "owner-probe-unavailable":
      return `Task ${taskId} cannot be retried because merge ownership is unavailable`;
    case "review-state-changed":
      return `Task ${taskId} cannot be retried because its review state changed`;
    case "no-verdict-fence-pending":
    case "no-verdict-fence-unavailable":
    case "no-verdict-fence-changed":
      return `Task ${taskId} cannot be retried because review recovery ownership is unavailable, active, or changed`;
    case "no-verdict-fence-unwired":
      return `Task ${taskId} was continued past the no-verdict review fence: this host surface exposes no rerouteFailedNoVerdictPreMergeReview provider, so a verdict-less failed gate was not re-seeded from here`;
  }
}

/**
 * Narrate one merge-retry admission refusal onto the card: one deduplicated History line keyed
 * `merge-retry-admission:<taskId>:<code>` inside the shared 15-minute refresh window. Fire-and-forget
 * safe: never rejects, and a lost line never changes the refusal.
 */
export async function recordMergeRetryAdmissionRefusal(
  store: RetryRefusalLogStore | undefined,
  taskId: string,
  code: MergeRetryAdmissionRefusalCode,
  source: ApprovalDestroyingRetryRefusalSource,
): Promise<void> {
  await recordRetryRefusalNotice(store, taskId, {
    sentence: mergeRetryAdmissionRefusalSentence(code, taskId),
    dedupeKey: `merge-retry-admission:${taskId}:${code}`,
  }, source);
}