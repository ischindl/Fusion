/*
FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405):
ONE owner-side home for the `REVIEW_GATE_REMEDIATION_UNSCHEDULED:` refusal class — the terminal park
the graph-failure sink (`executor/handle-graph-failure.ts`) writes when a failed pre-merge step is
still blocking merge and no remediation owner could be scheduled for it.

The contract is NAME COUPLING, exactly the shape `tasks/workflow-drift-park.ts` (RUFU-1252)
established: the producer writes the token, every matcher calls
`isReviewGateRemediationUnscheduledParkError()`. The first consumer is the outside-workflow closure
ladder in `merge/task-merge.ts`, which discharges THIS park — and only this park, and only for a card
carrying a durable closure record whose checkout proof already measured nothing undelivered — so a
re-typed sentence on the matching side would silently orphan every card the producer parks under the
real wording (AGENTS.md → RefusalOwnership: a matcher that consumes a repeated literal is a drift).

The sentence varies (column, step name, decline clause); the class is the prefix alone. The prefix
heads BOTH the `tasks.error` park and the card's History line, so one grep counts the class.
*/

/** The class prefix the producer's sentence begins with. Matchers never re-type it. */
export const REVIEW_GATE_REMEDIATION_UNSCHEDULED_PARK_PREFIX = "REVIEW_GATE_REMEDIATION_UNSCHEDULED:";

/**
 * Is this `task.error` the review-gate remediation-unscheduled park class?
 *
 * Prefix-only by design: the producer interpolates the column, the step name, and the decline clause
 * into the rest of the sentence, so any structural conjunct beyond the prefix would be re-typed
 * prose. A card whose error merely mentions the token mid-sentence is NOT matched — the producer
 * heads every sentence it writes with the token.
 */
export function isReviewGateRemediationUnscheduledParkError(error: unknown): boolean {
  return typeof error === "string" && error.startsWith(REVIEW_GATE_REMEDIATION_UNSCHEDULED_PARK_PREFIX);
}
