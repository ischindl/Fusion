const PLAN_REVIEW_REVISION_SOURCE_MARKER = "Revision source: plan-review/";
const LEGACY_PLAN_REVIEW_FEEDBACK_PREFIX = "Plan Review requested a planning revision before execution.";

type ReviewResultLike = {
  workflowStepId?: string;
  workflowStepName?: string;
  verdict?: string;
  status?: string;
  output?: string;
  notes?: string;
  startedAt?: string;
  supersededAt?: string;
  planReviewAttemptCount?: number;
  planReviewArtifactFingerprint?: string;
  priorAttempts?: ReviewResultLike[];
};

type RevisionLogEntry = {
  action?: string;
  outcome?: string;
};

// FNXC:PlanReviewConvergence 2026-08-04-06:35 (FN-8768): Prompt history is
// bounded independently of persistence and retry accounting. Persisted attempts
// remain the raw budget ledger; only reviewer-facing prose is capped here.
export const PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT = 15;

function normalizeRevisionKey(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function feedbackText(result: ReviewResultLike): string | undefined {
  const text = result.notes?.trim() || result.output?.trim();
  return text || undefined;
}

function isPlanReviewRevision(result: ReviewResultLike): boolean {
  return result.verdict === "REVISE";
}

/*
 * FNXC:PlanReviewConvergence 2026-08-04-06:35 (FN-8768):
 * `priorAttempts` is persisted newest-first, so reverse the retained slice for
 * chronological rendering. A superseded attempt is the planning-episode
 * boundary: it and every older snapshot are excluded from both prose and count.
 */
function sameEpisodeRevisionAttempts(
  result: ReviewResultLike,
  includeCurrent: boolean,
): ReviewResultLike[] {
  const newestFirst: ReviewResultLike[] = [];
  for (const attempt of result.priorAttempts ?? []) {
    if (attempt.supersededAt) break;
    if (isPlanReviewRevision(attempt)) newestFirst.push(attempt);
  }
  const oldestFirst = newestFirst.reverse();
  if (includeCurrent && isPlanReviewRevision(result)) oldestFirst.push(result);
  return oldestFirst;
}

function matchesPlanReviewResult(result: ReviewResultLike, requestedKey: string): boolean {
  const resultKey = normalizeRevisionKey(result.workflowStepId);
  const isNamedPlanReview = normalizeRevisionKey(result.workflowStepName) === "plan review";
  return requestedKey ? resultKey === requestedKey : isNamedPlanReview || resultKey === "plan-review";
}

export function formatPlanReviewRevisionFeedback(revisionKey: string, status: string, feedback: string): string {
  return `${PLAN_REVIEW_REVISION_SOURCE_MARKER}${revisionKey}\n${LEGACY_PLAN_REVIEW_FEEDBACK_PREFIX}\n\nStatus: ${status}\nFeedback:\n${feedback}`;
}

export function isPlanReviewRevisionLog(entry: RevisionLogEntry): boolean {
  const outcome = entry.outcome?.trim() ?? "";
  return entry.action === "AI spec revision requested"
    && (outcome.startsWith(PLAN_REVIEW_REVISION_SOURCE_MARKER) || outcome.startsWith(LEGACY_PLAN_REVIEW_FEEDBACK_PREFIX));
}

/** Read same-episode Plan Review decisions for a bounded reviewer prompt. */
export function collectPlanReviewFeedbackHistory(
  results: ReviewResultLike[] | undefined,
  options: { revisionKey?: string; exclude?: string; includeCurrent?: boolean } = {},
): string[] {
  const requestedKey = normalizeRevisionKey(options.revisionKey);
  const excluded = options.exclude?.trim();
  const seen = new Set<string>();
  const history: string[] = [];

  for (const result of results ?? []) {
    if (result.supersededAt) continue;
    if (!matchesPlanReviewResult(result, requestedKey)) continue;

    for (const attempt of sameEpisodeRevisionAttempts(result, options.includeCurrent !== false)) {
      const feedback = feedbackText(attempt);
      if (!feedback || feedback === excluded || seen.has(feedback)) continue;
      seen.add(feedback);
      history.push(feedback);
    }
  }

  return history.slice(-PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT);
}

// FNXC:PlanReviewConvergence 2026-08-04-06:35 (FN-8768): Do not reuse the
// rendering cap here. Revision admission must count every same-episode REVISE,
// including duplicate prose, or attempts beyond the prompt window evade budgets.
export function countPlanReviewRevisionAttempts(
  results: ReviewResultLike[] | undefined,
  options: { revisionKey?: string; includeCurrent?: boolean } = {},
): number {
  const requestedKey = normalizeRevisionKey(options.revisionKey);
  let count = 0;
  for (const result of results ?? []) {
    if (result.supersededAt || !matchesPlanReviewResult(result, requestedKey)) continue;
    const persistedCount = result.planReviewAttemptCount;
    if (typeof persistedCount === "number" && Number.isInteger(persistedCount) && persistedCount >= 0) {
      const excludesCurrentRevision = options.includeCurrent === false && isPlanReviewRevision(result);
      count += Math.max(0, persistedCount - (excludesCurrentRevision ? 1 : 0));
      continue;
    }
    count += sameEpisodeRevisionAttempts(result, options.includeCurrent !== false).length;
  }
  return count;
}

/*
 * STAS-400: one identity predicate, consumed by the biller and by the remediation seam.
 *
 * A round only counts as "the same round again" when BOTH sides carry an identity and the
 * predecessor belongs to the same planning episode. Identity absent on either side is
 * unknown, and unknown is never evidence of equality: treating absence as equality is the
 * exact rechargeable-ceiling defect class that STAS-382 closed for code review.
 *
 * Each caller resolves its own predecessor with `newestSameEpisodeRejection` and passes it as
 * `previous`; a predecessor carrying `supersededAt` is an episode boundary, so the artifact
 * restarts its own count instead of freezing a new episode.
 */
export function isPlanReviewArtifactUnchanged(
  previous: ReviewResultLike | undefined,
  incoming: ReviewResultLike,
): boolean {
  if (!isPlanReviewRevision(incoming)) return false;
  if (!previous || previous.supersededAt) return false;
  if (!isPlanReviewRevision(previous)) return false;
  const previousIdentity = previous.planReviewArtifactFingerprint?.trim();
  const incomingIdentity = incoming.planReviewArtifactFingerprint?.trim();
  if (!previousIdentity || !incomingIdentity) return false;
  return previousIdentity === incomingIdentity;
}

/*
 * STAS-400: the ONE definition of "which round is the previous round", shared by the biller and
 * the remediation seam so the two can never disagree about what they compared.
 *
 * It is deliberately not `priorAttempts[0]`. That slice is newest-first retained history and mixes
 * shapes: a superseded boundary snapshot or a non-verdict failure snapshot can both sit at index 0,
 * and either one silently disarms a guard that only reads that index. The newest SAME-EPISODE
 * rejection is the only comparable predecessor, and the module's existing episode walk is what
 * finds it.
 *
 * `includeCurrent` is the single axis the two callers differ on. The biller receives the row being
 * REPLACED, which in production is this attempt's own `status: "pending"` lease — no verdict and no
 * artifact identity — so it must look through into history; when it is handed a terminal rejection
 * directly (triage's recorder, a fixture) that row IS the predecessor. The seam runs AFTER this
 * round's terminal row is persisted, so the row in its hand is the round being judged and only its
 * history holds a predecessor.
 */
export function newestSameEpisodeRejection(
  row: ReviewResultLike | undefined,
  includeCurrent: boolean,
): ReviewResultLike | undefined {
  if (!row) return undefined;
  const sameEpisode = sameEpisodeRevisionAttempts(row, includeCurrent);
  return sameEpisode[sameEpisode.length - 1];
}

/*
FNXC:PlanReviewUnbilledRound 2026-11-30-07:18 (RUFU-954):
The exemption is itself bounded, and this constant is the only bound for the shape this card
removes from the other two. Nothing else catches it today: `hasRepeatedUnchangedReview` is inert
for Plan Review (its `reviewInputSignature` keys on `reviewInputFingerprint`, which a plan row
provably never carries, and falls through to `repositoryReviewOutcomes`, which a plan row also has
none of), `reviewInputSignature` may not be widened because its values are STORED remediation-claim
witnesses that outlive a deploy (`persisted-signatures-are-storable.test.ts`), and routing the
convergence ladder's `repeat-unchanged` stop from a plan round would author
`awaitingApprovalReason: "code-review-non-convergence"` on a plan card. All three are why the bound
lives here instead.

The ceiling is code-owned rather than a new settings key for the same reason RUFU-1100 made
`MAX_TIP_ADVANCE_REBUILDS` a constant: the knob would hand the escape hatch back to the loop that
just proved it cannot self-limit. It counts ROUNDS, not turns: at most this many consecutive
same-episode rounds over one identical artifact are unbilled, and the next one bills and writes its
revision marker exactly as it did before this card, so the pre-existing `plan-review-replan-cap`
arithmetic stays the only ceiling.

What this bound provably does NOT catch, stated so nobody re-discovers it: a reviewer that
alternates DIFFERENT findings over a plan the planner rewrites every round is billed normally on
every round. That is the ordinary capped path, not a gap in this rule.
*/
export const MAX_UNCHANGED_PLAN_REVIEW_ROUNDS = 3;

/** Trailing run, newest-first, of same-episode REVISE rounds that carry exactly this artifact identity. */
function trailingIdenticalArtifactRounds(
  sameEpisodeOldestFirst: ReviewResultLike[],
  identity: string,
): number {
  let run = 0;
  for (let index = sameEpisodeOldestFirst.length - 1; index >= 0; index -= 1) {
    if (sameEpisodeOldestFirst[index]?.planReviewArtifactFingerprint?.trim() !== identity) break;
    run += 1;
  }
  return run;
}

/*
 * RUFU-954: THE single billing rule, shared by the biller and the remediation seam so a round can
 * never be unbilled on one ledger and counted on the other.
 *
 * A terminal Plan Review `REVISE` is unbilled when its artifact identity equals that of the last
 * comparable Plan Review round in the same episode, AND the run of consecutive identical-artifact
 * rounds has not yet passed MAX_UNCHANGED_PLAN_REVIEW_ROUNDS. Identity absent on either side is
 * unknown, and unknown bills: an un-instrumented history — every row written before this field
 * existed, including all eleven cards this card was filed for — must never launder a budget.
 *
 * The run length is derived from data that is already durable (`priorAttempts`, newest-first
 * snapshots of the same episode), so the rule adds no persisted counter and nothing to migrate.
 *
 * `row`/`includeCurrent` follow `newestSameEpisodeRejection`: the biller passes the row being
 * replaced and counts it when it is itself a rejection (triage's recorder, a fixture) because in
 * production that row is this attempt's identity-less pending lease; the seam passes the round
 * being judged and excludes it, because its terminal row is already persisted.
 */
export function isPlanReviewRoundUnbilled(
  row: ReviewResultLike | undefined,
  incoming: ReviewResultLike,
  includeCurrent: boolean,
): boolean {
  if (!row) return false;
  const sameEpisode = sameEpisodeRevisionAttempts(row, includeCurrent);
  if (!isPlanReviewArtifactUnchanged(newestSameEpisodeRejection(row, includeCurrent), incoming)) return false;
  const identity = incoming.planReviewArtifactFingerprint?.trim();
  if (!identity) return false;
  return trailingIdenticalArtifactRounds(sameEpisode, identity) <= MAX_UNCHANGED_PLAN_REVIEW_ROUNDS;
}

/*
 * FNXC:PlanReviewConvergence 2026-08-04-06:35 (FN-8768):
 * Advance the durable Plan Review counter while a result is upserted.
 * A pending result carries the completed-revision count forward; its terminal
 * REVISE transition increments once. Repeated writes for the same terminal
 * attempt are idempotent, and a superseded projection starts a new episode.
 */
export function nextPlanReviewAttemptCount(
  previous: ReviewResultLike | undefined,
  incoming: ReviewResultLike,
): number {
  const sameAttempt = previous?.startedAt !== undefined
    && incoming.startedAt !== undefined
    && previous.startedAt === incoming.startedAt;
  const previousCount = previous?.supersededAt
    ? 0
    : countPlanReviewRevisionAttempts(previous ? [previous] : undefined);

  if (!isPlanReviewRevision(incoming)) return previousCount;
  if (sameAttempt && previous && isPlanReviewRevision(previous)) return previousCount;
  // RUFU-954: a REVISE over the artifact the previous round already rejected is not a revision, so it
  // does not bill — for at most MAX_UNCHANGED_PLAN_REVIEW_ROUNDS consecutive rounds, after which the
  // exemption lapses and this arithmetic is back in force unchanged. The predecessor is resolved
  // through the shared helper because at this call site the row in hand is usually this attempt's own
  // pending lease. Nothing else about the arithmetic moves.
  if (isPlanReviewRoundUnbilled(previous, incoming, true)) return previousCount;
  return previousCount + 1;
}
