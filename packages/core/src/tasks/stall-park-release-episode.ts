/*
FNXC:StallParkReleaseBound 2026-11-23-03:52 (RUFU-877):
Both halves of one decision in one module, so the park-time writer and the release-time reader can never
drift apart — the shape RUFU-273 established for `planAdmissionStall` and RUFU-393 for `wipAdmissionStall`.

WHAT THIS BOUNDS. The stall detector parks an `in-review` card on `pausedReason =
"in-review-stall-deadlock"`; five automatic arms then lift that pause (two `route*GateParkBackToReview`
methods, the recoverable-unrun-gate clear-before-seed, the RUFU-391 no-verdict delegation, and RUFU-343's
stale-content re-seed branch). Each arm had its own bound or none, so the PARK was bounded while the
release / re-park oscillation was not: a card could be un-paused, stall again with nothing ever attempted,
and be un-paused again forever, with every release looking like progress. RUFU-398 made that loop
countable (`priorParkCount`, `episodeHasMergeAttempt` on `task:in-review-stall-deadlock-disposed`) and
changed no decision; this module is what consumes it.

THE UNIT IS PARKS, NOT RELEASES, and the field says so (`noAttemptParkCount`). Clearing the pause is not a
release: a release counts only once a merge attempt actually ran, and that fact is decidable only AT PARK
TIME from `mergeRetries`, because every arm that lifts this pause zeroes `mergeRetries` alongside the four
park fields. At release time the same evidence reads back as `(live.mergeRetries ?? 0) > 0`.

THE ARITHMETIC (the one spelling of it; `docs/architecture.md` quotes this table and nothing restates it):

| event                                        | `noAttemptParkCount` | guarded release |
| -------------------------------------------- | -------------------- | --------------- |
| 1st park of an episode, nothing attempted    | 1                    | admitted        |
| release #1 runs, no attempt, 2nd park        | 2                    | REFUSED         |
| any release, a merge attempt ran, next park  | 1 (streak broken)    | admitted        |
| next park with no attempt after that         | 2                    | refused         |
| park under a different code/reason           | 1 (fresh signature)  | admitted        |

So exactly ONE automatic release per unbroken no-attempt streak, and the refusal lands precisely on the
state the operator described (`priorParkCount >= 1` with `episodeHasMergeAttempt: false`). Why the bound
sits at 2 and not 1: refusing at 1 would freeze a card at its very first park, and a merge attempt is
unreachable WHILE the card is parked, so the first release is the only thing that makes an attempt
possible at all.

WHY A DURABLE REGISTER AND NOT THE RUN-AUDIT ROWS: an accepted audit emit is not a durable row (RUFU-453
buffers it below the emit seam), and telemetry-as-lifecycle is the anti-pattern the FN-9175 line of work
removed. The disposition authors this episode in the SAME fenced statement as the park, so the count and
the park cannot disagree.

FAIL-OPEN IS DELIBERATE. A missing, malformed, hand-edited, or unreadable register means ADMIT, as does a
pre-upgrade row that never carried the key. Under-arming reproduces today's behavior; over-arming invents a
new freeze, which is the failure mode RUFU-343 / RUFU-386 / RUFU-504 / RUFU-521 are fighting. Nothing here
may convert a guard anomaly into a refusal, and nothing here parses prose or performs I/O.

OPERATOR DOOR: `buildManualRetryResetPatch` nulls this key exactly as it nulls RUFU-395's register — a
Retry that left the count standing would re-refuse the card it just released.
*/
import { STALL_PARK_EPISODE_METADATA_KEY, type StallParkReleaseEpisode } from "../types.js";

/**
 * The bound: how many parks of one unbroken no-attempt streak a guarded automatic release arm may still
 * act on. At `>=` this value the release is withheld and escalated instead of performed silently.
 *
 * 2 means one automatic release per streak. It is a code-owned safety constant, not a setting: the
 * board-wide disarm already exists upstream (`inReviewStallDeadlockThreshold: 0` stops parking at all),
 * so a setting would add a five-surface knob whose only extra power is to arm the guard below its useful
 * value — a limit of 1 freezes every card at its first park, which is the freeze this card's own
 * adjudication rejected.
 */
export const STALL_PARK_NO_ATTEMPT_PARK_LIMIT = 2;

/**
 * Episode identity: a short digest of `code + "\n" + reason`, NOT the pair itself.
 *
 * The stall reason sentence embeds the blocker text, and this key rides every task hydration, so storing
 * the raw pair would accumulate varying prose on the row for a value that only needs to answer "same
 * episode or not". The digest is a pure string hash (no `node:crypto`: this barrel reaches the browser
 * bundle) and a collision would merely merge two of a card's own stall streaks, which is bounded by the
 * same limit that gates the release.
 */
export function stallParkEpisodeSignature(code: string, reason: string): string {
  const input = `${code}\n${reason}`;
  let fnv = 0x811c9dc5;
  let djb = 0x2000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    fnv = Math.imul(fnv ^ ch, 0x01000193) >>> 0;
    djb = (Math.imul(djb, 33) ^ ch) >>> 0;
  }
  return `${fnv.toString(16).padStart(8, "0")}${djb.toString(16).padStart(8, "0")}`;
}

/** Structural validation of one candidate payload. Strict, never permissive: see the module note. */
function parseEpisode(raw: unknown): StallParkReleaseEpisode | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Partial<StallParkReleaseEpisode>;
  if (typeof candidate.signature !== "string" || candidate.signature.length === 0) return undefined;
  if (typeof candidate.code !== "string" || candidate.code.length === 0) return undefined;
  if (typeof candidate.noAttemptParkCount !== "number"
    || !Number.isFinite(candidate.noAttemptParkCount)
    || !Number.isInteger(candidate.noAttemptParkCount)
    || candidate.noAttemptParkCount < 1) return undefined;
  if (typeof candidate.firstParkAt !== "string" || typeof candidate.lastParkAt !== "string") return undefined;
  if (Number.isNaN(Date.parse(candidate.firstParkAt)) || Number.isNaN(Date.parse(candidate.lastParkAt))) return undefined;
  return {
    signature: candidate.signature,
    code: candidate.code,
    noAttemptParkCount: candidate.noAttemptParkCount,
    firstParkAt: candidate.firstParkAt,
    lastParkAt: candidate.lastParkAt,
  };
}

/**
 * Read the persisted episode off a row's `sourceMetadata`.
 *
 * Absent, `null`, or malformed degrades to `undefined` — "no facts", which every consumer admits. The
 * whole payload validates or nothing does: unlike RUFU-393's reader, which drops decorative holder
 * forensics and keeps the episode, every field here is load-bearing for a lifecycle bound, so a partial
 * value is not an episode at all.
 */
export function readStallParkReleaseEpisode(
  sourceMetadata: Record<string, unknown> | undefined,
): StallParkReleaseEpisode | undefined {
  return parseEpisode(sourceMetadata?.[STALL_PARK_EPISODE_METADATA_KEY]);
}

/**
 * Park-time writer: produce the key-level `sourceMetadataPatch` entry for the park being authored.
 *
 * Returns ONLY the one key, so every unrelated `sourceMetadata` provenance key survives. Semantics, one
 * line each: a park preceded by a merge attempt writes `noAttemptParkCount: 1` (the streak is broken by
 * delivery evidence, not by a release); a park with none writes the previous same-signature count + 1, or
 * 1 when no same-signature register exists; a new signature restarts at 1 and re-keys `firstParkAt`.
 *
 * `previous` is the raw stored value rather than a parsed episode so a malformed register degrades to a
 * first park of the streak (write 1) instead of refusing the write — the park itself is already decided
 * when this runs, and a counter anomaly must never change it.
 */
export function computeStallParkEpisode(input: {
  previous: unknown;
  code: string;
  reason: string;
  /** True when `mergeRetries > 0` at the park: a merge attempt really ran since the last park. */
  episodeHasMergeAttempt: boolean;
  now: number;
}): Record<typeof STALL_PARK_EPISODE_METADATA_KEY, StallParkReleaseEpisode> {
  const nowMs = Number.isFinite(input.now) ? input.now : Date.now();
  const iso = new Date(nowMs).toISOString();
  const signature = stallParkEpisodeSignature(input.code, input.reason);
  const prior = parseEpisode(input.previous);
  const continuesStreak = prior !== undefined && prior.signature === signature;
  const streak = input.episodeHasMergeAttempt || !continuesStreak
    ? 1
    : (prior?.noAttemptParkCount ?? 0) + 1;
  return {
    [STALL_PARK_EPISODE_METADATA_KEY]: {
      signature,
      code: input.code,
      noAttemptParkCount: streak,
      firstParkAt: continuesStreak ? prior?.firstParkAt ?? iso : iso,
      lastParkAt: iso,
    },
  };
}

/** The refusal carries the measurement it rested on, so the audit row and the notice quote one reading. */
export type StallParkReleaseAdmission =
  | { admitted: true }
  | { admitted: false; noAttemptParkCount: number; limit: number; code: string };

/**
 * The one predicate every guarded automatic release arm consults before lifting the engine's own
 * `in-review-stall-deadlock` pause.
 *
 * It refuses only when ALL THREE conjuncts hold, and admits on any doubt:
 * 1. `isEngineStallPark` — the pause is this class. The caller supplies it (computed with the existing
 *    single-sourced `isEngineAuthoredInReviewStallPark`) so core never duplicates the engine's
 *    error-prefix constant and this predicate stays free of I/O and prose parsing.
 * 2. `mergeRetries <= 0` — no merge attempt has run since the last release. This is the conjunct that
 *    makes a real attempt buy a fresh release.
 * 3. `noAttemptParkCount >= limit` — the streak the bound exists to stop. An absent or malformed register
 *    reads as no facts and admits.
 */
export function evaluateStallParkReleaseAdmission(input: {
  /** Raw stored register (or a parsed episode); anything unparseable admits. */
  episode: unknown;
  mergeRetries: number | null | undefined;
  isEngineStallPark: boolean;
  limit?: number;
}): StallParkReleaseAdmission {
  if (!input.isEngineStallPark) return { admitted: true };
  if ((input.mergeRetries ?? 0) > 0) return { admitted: true };
  const parsed = parseEpisode(input.episode);
  if (!parsed) return { admitted: true };
  const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
    ? Math.floor(input.limit)
    : STALL_PARK_NO_ATTEMPT_PARK_LIMIT;
  if (parsed.noAttemptParkCount < limit) return { admitted: true };
  return { admitted: false, noAttemptParkCount: parsed.noAttemptParkCount, limit, code: parsed.code };
}
