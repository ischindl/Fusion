/**
 * The one ceiling a graph merge node waits on its merge requester.
 *
 * Two merge surfaces race the requester against this wait: the `requestMerge` runtime primitive
 * (`executor/create-authoritative-workflow-primitives.ts`) and the legacy merge seam
 * (`executor/create-authoritative-workflow-seams.ts`). Both consumed their OWN `30 * 60 * 1000`
 * literal until this module; a duplicated literal is drift waiting to happen, and here it was
 * drift already landed (RUFU-1148 changed the merge lane's behaviour twice without either literal
 * moving). One export, two consumers.
 *
 * FNXC:MergeLatency 2026-12-02-02:09 (measured on the live board, 14-day window):
 * The ceiling sat BELOW the duration of the work it bounds, so the engine killed its own merges.
 * - 427 landed AI-merge attempts (`AI merge: merging …` → `AI merge: advanced|landed|finalized`):
 *   p50 2 362 s (39 min), p90 8 548 s (142 min), and 258 of 427 (60 %) ran longer than 30 min.
 * - 107 merge work items ended `failed` at 1 800–2 000 s, with a hard floor at 1 802 s and no
 *   failure between 1 580 s and 1 800 s — the signature of this timer, not of merge work.
 * - Of those 107, 61 had already begun real merge work (a `Syncing dependencies` / `AI merge:`
 *   History line) and 23 were killed having never been admitted; the mean offset of the first work
 *   line from the node's start was 1 091 s, i.e. ~18 of the 30 minutes were spent queueing.
 * Each kill costs a `merge-timeout` failure, a burned `mergeRetries` unit, and a re-enqueue behind
 * the same congestion, while `AUTO_MERGE_COOLDOWN_MS` (30 min, `project-engine.ts`) parks the
 * retry. The 30-minute wait was therefore mostly self-inflicted latency, which is what the
 * operator reads as "the merge process takes forever".
 *
 * Why raising it is honest rather than appeasement, and what still bounds the wait:
 * - The timer's stated job is a WEDGED requester ("a wedged merge queue must not strand the graph
 *   walk holding the routing claim"), not a slow-but-progressing one. A ceiling below the median
 *   successful attempt cannot discriminate between the two; it only fails the successful half.
 * - The ceiling is NOT what protects the integration branch. `INTEGRATION_LAND_CLAIM_TTL_MS`
 *   (5 min, renewed every 60 s, `merge/integration-land-claim.ts`) does, and a pass that ignores
 *   the abort keeps its claim, so the next pass meets `IntegrationLandClaimBusyError` and waits.
 * - Cancellation latency is untouched: a hard cancel is raced separately on the graph's own
 *   `AbortSignal` and collapses the node immediately (see
 *   `__tests__/workflow-merge-cancellation.test.ts`). A longer ceiling never lengthens a cancel.
 * - Above this ceiling the node still frees the lane, which remains the designed outcome for the
 *   p90 tail (142 min) — a merge that long holds the single-flight merge lane, and serialising the
 *   successor on the land claim is correct. Shortening the merge pass itself is a different defect
 *   and is NOT this constant's job; see RUFU-970 for tip-advance rebuild waste inside an episode.
 */
export const GRAPH_MERGE_TIMEOUT_MS = 90 * 60_000;

/**
 * The measured merge-pass figures this ceiling was calibrated against, kept next to the number it
 * justifies so a future change has to move a claim and not only an integer.
 */
export const GRAPH_MERGE_CALIBRATION = {
  /** Measured median landed merge attempt, seconds (p50 of 427 attempts, 2026-11-18…12-02). */
  measuredMedianMergePassS: 2_362,
  /** The prior ceiling, kept so the calibration test can state what the new one must exceed. */
  previousCeilingMs: 30 * 60_000,
} as const;
