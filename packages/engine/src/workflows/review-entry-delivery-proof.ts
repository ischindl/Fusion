/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:09 (RUFU-516):
The review lane admits a card with ZERO own commits and NO written justification whenever a
scheduler release skips the execute seam: the card crosses `wip -> review` on graph node entry
alone, so the one place that knows whether the executor delivered anything is never consulted.
RUFU-290 was measured in exactly that state, and the REVISE that followed got neither a
remediation round nor a named owner.

This leaf is the PURE decision: it owns the verdict and the canonical refusal sentence and
nothing else. It never reads git, the store, the task row, or the prompt — the caller (the IO
adapter in `executor/review-entry-delivery-proof.ts`) fills the observations and the verdict is
a total function of them. Keeping the reads out of this file is what lets the breakout classes
be tested without a repository, and it is the reason a probe that cannot answer is representable
at all: `ownCommitsAhead === null` is "the probe did not answer", never a collapsed `0`.

The degrade-open rule is the whole safety contract. The failure mode this class is named for is
a REFUSAL nobody can repair, so a gate that cannot measure must allow: an empty `task.worktree`,
an unresolvable branch, or any git probe failure resolves to `proof-unavailable`, and the ONLY
refusal is a MEASURED zero own commits with no accepted written justification.
*/

/** Why a review-role crossing was allowed. A closed set: every allow names which proof carried it. */
export type ReviewEntryDeliveryProofAllowReason =
  /** The branch carries one or more own commits over the resolved base — real delivered work. */
  | "own-commits"
  /** The branch carries zero own commits, but the card's written no-commit justification was accepted
   *  by a shipped evaluator (the prompt-derived or task-field source-free class). */
  | "no-commit-claim"
  /** The own-commit probe could not answer (no recorded checkout, unresolvable branch, git failure).
   *  Degrade open: the card is allowed, and the reason is recorded so an operator can see the proof
   *  leg never measured rather than mistaking the allow for delivered work. */
  | "proof-unavailable";

/** The single refusal code. Zero measured own commits and no accepted written justification. */
export type ReviewEntryDeliveryProofRefusalCode = "no-commits-no-claim";

/**
 * The verdict. A discriminated union so a refusal can never carry an allow reason and an allow can
 * never be read as a refusal without inspecting `allowed`.
 */
export type ReviewEntryDeliveryProofVerdict =
  | { allowed: true; reason: ReviewEntryDeliveryProofAllowReason }
  | { allowed: false; code: ReviewEntryDeliveryProofRefusalCode };

/**
 * The observations the caller fills. `ownCommitsAhead` is the count of commits the task branch
 * carries over its resolved integration base; `null` is the honest "could not measure", which is
 * deliberately NOT collapsible into `0` (the RUFU-425 / RUFU-476 measurement-leg discipline).
 * `noCommitClaimAccepted` is only consulted when `ownCommitsAhead` is a measured `0`.
 */
export type ReviewEntryDeliveryProofObservations = {
  ownCommitsAhead: number | null;
  noCommitClaimAccepted: boolean;
};

/**
 * The pure verdict. Decision order, and why:
 *
 * 1. a MEASURED positive count is positive proof — `own-commits` wins over any justification;
 * 2. an UNMEASURED count (`null`) degrades open — `proof-unavailable`, regardless of any claim,
 *    because the own-commit leg never answered and the allow is not evidence of delivered work;
 * 3. a MEASURED zero consults the written justification — accepted means `no-commit-claim`;
 * 4. a MEASURED zero with no accepted justification is the ONLY refusal.
 *
 * This order is what keeps "the probe could not answer" from ever becoming a refusal: the refusal
 * requires a number, and `null` is not a number.
 */
export function evaluateReviewEntryDeliveryProof(
  observations: ReviewEntryDeliveryProofObservations,
): ReviewEntryDeliveryProofVerdict {
  const { ownCommitsAhead, noCommitClaimAccepted } = observations;

  if (ownCommitsAhead !== null && ownCommitsAhead > 0) {
    return { allowed: true, reason: "own-commits" };
  }
  if (ownCommitsAhead === null) {
    return { allowed: true, reason: "proof-unavailable" };
  }
  if (noCommitClaimAccepted) {
    return { allowed: true, reason: "no-commit-claim" };
  }
  return { allowed: false, code: "no-commits-no-claim" };
}

/** The canonical action string. Every surface that narrates this refusal groups under it verbatim,
 *  the `review-remediation-refusal-text.ts` rule: one condition, one action string, many owners. */
const REVIEW_ENTRY_DELIVERY_REFUSAL_ACTION = "Review-role entry refused — no delivery proof";

export type ReviewEntryDeliveryProofRefusalText = { action: string; outcome: string };

/**
 * Render the canonical card-level refusal text for one delivery-proof refusal.
 *
 * One canonical home for the sentence, named as the `review-remediation-refusal-text.ts` pattern:
 * both review-entry doors (graph node entry, handoff-to-review) and the graph-failure arm that
 * refuses a card outside the review lane render from here, so an operator can group every
 * "why was this card refused entry" line by its `action` string regardless of which door wrote it.
 *
 * The outcome names the gate, the code, the OWNER, and the REMEDY:
 * - owner for a refusal: the executor of this card's own plan steps — they are the ones who can
 *   land a commit or record the justification;
 * - retry path: an operator holding the privileged review bypass can clear a false refusal.
 *
 * Exhaustive by construction on the refusal code: adding a refusal code without a case is a
 * compile error, which is what keeps a new refusal from shipping mute.
 */
export function reviewEntryDeliveryRefusalText(input: {
  /** Human-readable gate that refused (node id for the entry door, `handoff-to-review`, etc.). */
  gate: string;
  code: ReviewEntryDeliveryProofRefusalCode;
}): ReviewEntryDeliveryProofRefusalText {
  const { gate, code } = input;
  switch (code) {
    case "no-commits-no-claim":
      return {
        action: `${REVIEW_ENTRY_DELIVERY_REFUSAL_ACTION} (${code})`,
        outcome:
          `Gate: ${gate}. Code: ${code}. `
          + "The card's branch carries no own commit over its resolved base and its specification carries no "
          + "accepted no-commit justification, so this review-role crossing would admit a card that delivered "
          + "nothing. Owner: the executor of this card's own plan steps — land at least one commit on the "
          + "branch, or record the no-commit justification in the specification. Retry path: an operator "
          + "holding the privileged review bypass may clear a false refusal.",
      };
  }
}