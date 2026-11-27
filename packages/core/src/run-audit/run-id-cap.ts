/*
FNXC:RunAuditRunIdCap 2026-11-24-19:06 (RUFU-881):
`project.run_audit_events.run_id` was unbounded and unsanitised, so an FN-8869 workflow-container
instance-id accretion episode (2026-08-08..11) minted 18,229 rows whose run_id is 1,025-82,889 characters.
Measured on the real developer database that holds them: the table carries 808,462,553 characters of run_id
text across 2,946,607 rows, and 675,561,385 of those characters (83.6 %) sit past the cap in 17,833 episode
rows. A whole-table read of that column streamed 278 MB over a 35 s socket before the dashboard's
`res.json()` serialised the entire result with no LIMIT and no projection - 4.5 MB of V8 heap per card. The
unbounded value also reached the column through four independent writers plus the sink writer, none of which
shaped it.

Two facts make a code-owned cap the right instrument rather than a setting:
1. A setting is the wrong instrument for a storage invariant. Its own default could be misconfigured to 0 or
   to a value larger than the incident, and a per-project override would make the read guarantee
   project-dependent — while the guarantee this file exists to provide must hold for every reader of a shared
   table. The existing settings keys in this family are per-kind *retention windows* (how long rows live),
   which is a different question from how wide one column may be.
2. The cap must be measured, not guessed. See RUN_AUDIT_RUN_ID_MAX_CHARS for the census.

The cap is enforced on BOTH sides of storage: normalisation at every insert chokepoint (so a new row cannot be
born over-long) and SQL projection at every read (so the 18,217 historical rows answer within the cap without
waiting for the neutraliser to reach them). The neutraliser converges the stored bytes; the projection bounds
what a reader can ever observe. Neither is a substitute for the other — the projection is the guarantee, the
neutraliser is the cleanup.
*/

import { createHash } from "node:crypto";

/**
 * Maximum length, in Unicode code points, that `run_audit_events.run_id` may carry.
 *
 * The derivation rule is: the next power of two above the longest LEGITIMATE run id the census measures,
 * floored at 512. The measurement that sets it (RUFU-881, PostgreSQL 18.6, the real developer database
 * `fusion` with 2,946,607 `run_audit_events` rows — not a replica):
 *
 * FNXC:RunAuditRunIdCap 2026-11-26-19:52 (RUFU-881):
 * An earlier revision of this comment derived the cap from enumerating producer *templates* in
 * `packages/{engine,core}/src` and concluded "max 117 characters, zero producer shapes exceed 512". That
 * method was wrong, and the database is what caught it: a template read shows the shape of an id, never what
 * a loop puts inside it. Grouping the real column by the id's first `:` segment instead measures every shape
 * some lane has actually ever emitted:
 * - `ALFA-059` 16,571 rows (max 82,889) and `ALFA-007` 1,658 rows (max 8,309) — the 2026-08-08 FN-8869
 *   accretion episode, 18,229 rows, and the only population that is pathological.
 * - `overlap-acquisition-park` **756** characters, and it is *live*: 13 rows over 512 dated 2026-11-05,
 *   11-16, 11-22 and 11-23 in this very project. Its producer
 *   (`executor/overlap-acquisition-park.ts` `episodeKey()`) joins **every** overlapping episode hash into
 *   the key, so its length is unbounded in the number of blockers and no template read could have sized it.
 *   `store` = 96, `overlap-wait-release` = 95, the synthetic `sweep:*` ids = 86.
 * - Measured legitimate maximum therefore **756**, and **zero** legitimate rows over 1024 (p99.9 excluding
 *   the episode = 84). The next power of two above 756 is 1024, so a cap of 512 would have truncated a live
 *   producer's identifiers on every day of the measurement week — which is what a cap must never do.
 * - Cost of the wider constant, on the same table: 17,833 episode rows are over 1024 (vs 18,050 over 512),
 *   and the 217 episode rows in (512, 1024] that a narrower cap would also have neutralised hold ≤ 222 KB
 *   between them — 0.03 % of the 675 MB of run_id text the 1024 cap still removes. The read guarantee does
 *   not depend on the choice at all, because the SQL projection bounds every returned id at this same
 *   constant whichever value it holds.
 *
 * Changing this number does NOT re-neutralise history: stored rows keep whatever the build that wrote them
 * allowed, which is why the read path projects independently of this constant.
 */
export const RUN_AUDIT_RUN_ID_MAX_CHARS = 1024;
/**
 * The value stored when no lane supplied a run id.
 *
 * This is the placeholder every writer already used (`runId: audit?.runId ?? "unknown"` across the merge
 * coordination lane, and the dead-letter replay's `row.runId ?? "unknown"`), gathered here so the neutraliser
 * and the insert paths cannot disagree about what "absent" looks like. It is deliberately not empty: the
 * column is NOT NULL and an empty string is unanswerable by the query filter, which matches on equality.
 */
export const RUN_AUDIT_RUN_ID_ABSENT_PLACEHOLDER = "unknown";

/**
 * How often the maintenance scheduler may run the bounded run-id neutralisation probe.
 *
 * Sized next to the operational-retention sweep's cadence because it is the same class of work — a bounded
 * cleanup pass over the operational history tables — and sits beside it in the batch for that reason. It is a
 * cadence bound, not a correctness guarantee: containment of new rows comes from write normalisation, so a
 * missed probe costs nothing but delayed convergence of already-stored bytes.
 */
export const RUN_AUDIT_RUN_ID_PROBE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * How far back the timer-driven neutralisation probe looks.
 *
 * The window is the load bound, and it is measured rather than assumed. On the developer database
 * (2,946,544 rows, PostgreSQL 18.6, 23,554 rows inside 24 h = 0.8 % of the table), the candidate statement
 * WITH the bound plans `Index Scan using "idxRunAuditEventsTimestamp"` with the floor as its Index Cond and
 * `project_id` + `char_length` as Filters — total cost 16,812. The SAME statement without the bound keeps the
 * node name but loses the Index Cond, so the scan walks the index in `timestamp` order checking the filter
 * against every row it visits: cost 607,010, 36x the windowed pass. Batch width is not the lever — the same
 * windowed statement at `LIMIT 1000` holds the identical Index Scan and Index Cond, only the Limit's cost
 * moves — so the width exists to bound rows per transaction, and the window alone bounds the scan.
 *
 * Narrowness costs nothing in coverage: new rows cannot be born over-long at all once write normalisation is
 * in place, so the probe exists to catch a *new* producer regression, and a day is more than enough to catch
 * one. Rows older than the window are the open-window backfill arm's work, never this arm's — structurally,
 * no probe window can ever reach the 2026-08-08 episode, whose 17,833 over-cap rows sit months outside every
 * window measured.
 */
export const RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How many candidate rows one neutralisation pass may rewrite.
 *
 * Chosen so the write side stays a bounded semi-join (`WHERE id IN (SELECT id … LIMIT n)` measures a
 * Nested Loop of 500 index lookups) and so an unfinished backlog is simply picked up by the next pass — the
 * predicate is stable, so repeated bounded passes converge without a completion signal. Census note: at
 * batch 500 with a 72-hour window the planner chose a Seq Scan under the `Limit`, and the same query at batch
 * 2,000 chose the Bitmap Index Scan; the batch size is itself an input to plan shape, which is why it is a
 * named constant rather than an inline number.
 */
export const RUN_AUDIT_RUN_ID_NEUTRALIZE_BATCH = 500;

/**
 * How many rows one `neutralizeOverlongRunAuditRunIds` CALL may rewrite, across its batches.
 *
 * The batch constant bounds one statement; this bounds one call, which is what keeps a scheduled pass off
 * holding a long write transaction against a hot table. Measured on the developer database: 17,833 rows over
 * the cap holding 675,561,385 characters, so the explicit backfill converges in four calls of this budget
 * (36 statements of 500). A pass that fills the budget reports
 * `hitRowBudget: true`, because "found nothing" and "stopped on budget" are different answers and only one of
 * them is allowed to look like convergence.
 */
export const RUN_AUDIT_RUN_ID_TRIM_PASS_ROW_BUDGET = 5_000;

/** Mutable out-flag accepted by {@link normalizeRunAuditRunId} so a caller can report truncation. */
export interface RunAuditRunIdNormalisation {
  /** Set to true when the input was shortened to the cap. Left untouched when it was not. */
  truncated?: boolean;
}

/**
 * Shape one run_id for storage: code-point truncation to the cap, with an absent value mapped to the
 * lane placeholder.
 *
 * Counts Unicode CODE POINTS (`Array.from`), not UTF-16 code units, so a supplementary-plane character
 * (which JS `String.slice` would happily split into a lone surrogate) cannot be cut in half. Run ids are
 * ASCII in every producer today, but the column accepts any text and a stored lone surrogate is a value no
 * reader can round-trip.
 *
 * Truncation is the correct repair rather than a refusal because run_id is a *diagnostic grouping key*, not
 * an identifier with a uniqueness contract: no consumer looks a row up by run_id alone and expects
 * completeness — `queryRunAuditEvents` filters by equality on a value the caller already holds, and a
 * truncated stored id simply stops matching a query for an id that no longer exists. Dropping the row
 * instead would destroy the mutation evidence the row carries, which is the more valuable half.
 *
 * @param value  the id a lane produced (any string, including empty/whitespace-only/undefined)
 * @param out    optional out-flag; `out.truncated` is set true only when bytes were dropped
 */
export function normalizeRunAuditRunId(
  value: string | null | undefined,
  out?: RunAuditRunIdNormalisation,
): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    // An absent id is not a violation of the cap, so the out-flag stays untouched — reporting truncation
    // for a value that was never long would make the flag lie about a different condition.
    return RUN_AUDIT_RUN_ID_ABSENT_PLACEHOLDER;
  }
  // Fast path: the overwhelmingly common case is a short id, and measuring it in code points costs an
  // array allocation per audit row. UTF-16 units are never FEWER than code points, so a string under the
  // cap in code units is under it in code points too.
  if (trimmed.length <= RUN_AUDIT_RUN_ID_MAX_CHARS) return trimmed;
  const codePoints = Array.from(trimmed);
  if (codePoints.length <= RUN_AUDIT_RUN_ID_MAX_CHARS) return trimmed;
  if (out) out.truncated = true;
  return codePoints.slice(0, RUN_AUDIT_RUN_ID_MAX_CHARS).join("");
}

/**
 * True when a stored/observed run_id is longer than the cap — the neutraliser's candidacy predicate.
 *
 * Deliberately expressed in code points to match {@link normalizeRunAuditRunId}. The SQL side of this
 * invariant uses `char_length()`, which PostgreSQL also defines in characters, so the two agree.
 */
export function isRunAuditRunIdOverCap(value: string | null | undefined): boolean {
  return value !== null && value !== undefined && Array.from(value).length > RUN_AUDIT_RUN_ID_MAX_CHARS;
}

/** `metadata` key holding how many characters the stored `runId` was BEFORE it was shortened. */
export const RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY = "runIdChars";
/** `metadata` key holding the fingerprint of the original (pre-truncation) run id. */
export const RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY = "runIdFingerprint";

/**
 * Width of {@link runAuditRunIdFingerprint}.
 *
 * 16 hex characters is 64 bits: enough that an investigator asking "did this row belong to run X?" gets a
 * collision-free answer over the population of ids any one deployment holds, and short enough that the two
 * evidence keys cost fewer bytes than the shortest pathological id (1,025 characters). The SQL side of the
 * neutraliser must use the same width — see the `left(..., 16)` in the update statement.
 */
export const RUN_AUDIT_RUN_ID_FINGERPRINT_HEX_CHARS = 16;

/**
 * The first 16 hex characters of the SHA-256 of `value` — the one fact that survives a head truncation.
 *
 * Prefix truncation destroys the tail of an id, and the tail is exactly where an accreted instance id keeps
 * its distinguishing segments. The digest restores the answer to the only question a historical audit row is
 * ever asked retrospectively — "is this the run I'm looking for?" — without storing the long value again.
 *
 * Computed over the ORIGINAL string, so it must be called before truncating.
 */
export function runAuditRunIdFingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, RUN_AUDIT_RUN_ID_FINGERPRINT_HEX_CHARS);
}

/** The minimum shape {@link applyRunAuditRunIdCap} understands: a run id plus an optional metadata bag. */
type RunAuditRunIdCarrier = {
  runId?: string | null;
  metadata?: Record<string, unknown> | null;
};

/**
 * Shape an insert payload for storage: cap `runId`, and record what was dropped in `metadata`.
 *
 * This is the durable half of the cap — {@link normalizeRunAuditRunId} bounds the bytes, this function keeps
 * the row answerable. Two keys are merged **only when the value was actually shortened**:
 * `runIdChars` (the original character count) and `runIdFingerprint` (the digest of the original). An
 * untruncated row is returned with its metadata untouched, because two keys asserting a truncation that never
 * happened would be worse than no keys: every consumer of `metadata` would have to second-guess them.
 *
 * Existing metadata keys win on collision and are never overwritten. The keys are written by the neutralising
 * SQL pass too, so an insert of an already-neutralised row must not rewrite the historical measurement with
 * the shorter stored value — that would silently re-date the evidence and destroy the original length.
 *
 * Total by construction (it cannot throw for any input shape), because it runs inside
 * {@link recordRunAuditEventWithinTransaction} where a throw would roll back the caller's real task mutation.
 *
 * Re-inserting an already-capped id is a byte-identical no-op: same id, same metadata, no new keys. That is
 * what makes the sink writer's buffer, the dead-letter spill, and a later replay of either one safe to run
 * more than once.
 */
export function applyRunAuditRunIdCap<T extends RunAuditRunIdCarrier>(input: T): T {
  const normalisation: RunAuditRunIdNormalisation = {};
  const original = input.runId ?? "";
  const runId = normalizeRunAuditRunId(input.runId, normalisation);
  if (!normalisation.truncated) return input;

  const existing = input.metadata ?? {};
  const metadata = {
    ...existing,
    [RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]:
      existing[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY] ?? Array.from(original).length,
    [RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY]:
      existing[RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY] ?? runAuditRunIdFingerprint(original),
  };
  // The spread preserves every other field of the concrete input type; the cast only tells the compiler that
  // widening through the carrier shape did not lose the caller's own keys.
  return { ...input, runId, metadata } as T;
}
