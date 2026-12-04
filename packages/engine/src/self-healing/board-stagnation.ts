import {
  HOLD_RELEASE_STARVATION_METADATA_KEY,
  WIP_ADMISSION_STALL_METADATA_KEY,
  liveWithheldAdmissionEpisode,
  type Settings,
} from "@fusion/core";

/*
FNXC:BoardStagnationAlert 2026-12-03-11:05 (RUFU-1203 Steps 2+4):
One resolver owns how the three stagnation settings become a usable policy, for the reason RUFU-1168 gives for
its planning-recency twin: the sweep that reads them and the test that proves the default must not each
re-implement the clamp, or an operator's unusable value silently becomes the widest possible window instead of
the code default. The return is `null` when disabled rather than `{ enabled: false }`, so a caller cannot
evaluate a premise it was never authorised to evaluate, and the sweep returns before it reads anything.

Two windows rather than one because they measure different claims. The completion window asks "has anything been
DELIVERED", read from durable `task:move` rows naming a complete-role lane; the advance window asks "has anything
MOVED", read from durable rows naming a WIP or review lane. `columnMovedAt` is never either input: RUFU-933 proves
a same-column metadata rewrite refreshes that column, and RUFU-940 proves every engine-downtime reconciliation
bulk-bumps it, so a board whose engine restarted would read as freshly moving forever. RUFU-575's rebound trap is
the third reason: the admission machine pushes a withheld card back into its own lane and re-stamps the column, so
the stamp records the rebound, not the advance it overwrote.

The advance window is additionally clamped UP to never be shorter than the completion window. A config pair that
made them cross would make the completion conjunct unreachable - every pass that had been idle long enough to
complete-idle would already be inside the shorter advance window, whose rows are read over a different population -
which is exactly how a stated 24-hour window ends up inert.

The pair ships inert: `boardStagnationAlertingEnabled` defaults to false, so the first deploy after upgrade
notifies nothing until an operator asks for it.
*/

/** Upper bound on both windows: one week. Beyond that the setting is a mute wearing a number. */
export const MAX_STAGNATION_WINDOW_HOURS = 168;

/** Lower bound: one hour. A window below a maintenance cadence would alert on a single quiet pass. */
export const MIN_STAGNATION_WINDOW_HOURS = 1;

/** Used when the alert is on but a window value is absent or unusable. */
export const DEFAULT_STAGNATION_COMPLETE_WINDOW_HOURS = 24;
export const DEFAULT_STAGNATION_ADVANCE_WINDOW_HOURS = 72;

export interface BoardStagnationPolicy {
  /** Milliseconds without a recorded delivery (a card entering a complete-role lane) that count as completion-idle. */
  completionMs: number;
  /** Milliseconds without a recorded advance by a non-withheld card that count as movement-idle. */
  advanceMs: number;
  /** Effective completion window in hours, post-clamp, for the notice's own copy. */
  completionHours: number;
  /** Effective advance window in hours, post-clamp, for the notice's own copy. */
  advanceHours: number;
}

/**
 * Resolve the board-stagnation policy, or `null` when this project has not turned the notice on.
 *
 * A non-finite, zero, negative, or non-number window value falls back to that window's code default rather than
 * to the widest window: an operator who typed `0` into a number field meant "less", not "never".
 */
export function resolveBoardStagnationPolicy(
  settings: Pick<
    Settings,
    "boardStagnationAlertingEnabled" | "boardStagnationCompleteWindowHours" | "boardStagnationAdvanceWindowHours"
  > | undefined,
): BoardStagnationPolicy | null {
  if (!settings || settings.boardStagnationAlertingEnabled !== true) return null;
  const completionHours = clampHours(
    settings.boardStagnationCompleteWindowHours,
    DEFAULT_STAGNATION_COMPLETE_WINDOW_HOURS,
  );
  const declaredAdvanceHours = clampHours(
    settings.boardStagnationAdvanceWindowHours,
    DEFAULT_STAGNATION_ADVANCE_WINDOW_HOURS,
  );
  const advanceHours = Math.max(declaredAdvanceHours, completionHours);
  return {
    completionMs: completionHours * 60 * 60_000,
    advanceMs: advanceHours * 60 * 60_000,
    completionHours,
    advanceHours,
  };
}

function clampHours(declared: unknown, fallback: number): number {
  if (typeof declared !== "number" || !Number.isFinite(declared) || declared <= 0) return fallback;
  return Math.min(Math.max(declared, MIN_STAGNATION_WINDOW_HOURS), MAX_STAGNATION_WINDOW_HOURS);
}

/*
FNXC:BoardStagnationAlert 2026-12-03-11:40 (RUFU-1203 Step 4):
The aggregate premise. Three conjuncts, all measured from DURABLE rows, none from a card's own stamp:

1a. no `task:move` row whose `to` names a complete-role lane, authored by ANY card, inside the completion window.
1b. no `task:move` row whose `to` names a WIP or review lane authored by a card that does NOT itself carry a
    live withheld-admission episode, inside the advance window.
2.  at least one card carries a live `wip-admission` or `hold-release-starved` episode and is not held by an
    operator (paused / userPaused / autoMerge:false / the overseer's human-control classification).

Keeping the two move classes DISJOINT BY DESTINATION is what makes the 24 h window real. If 1b accepted every
column, the looser 72 h window would always dominate and the completion window would be inert - which is the
shape the pre-existing 72-hour review-stall floor already had.

Three measured traps this closes, each of which produced a wrong verdict somewhere in this family's history:
(a) `columnMovedAt` is not a witness in ANY role. RUFU-933 proves a same-column metadata rewrite refreshes it
    and RUFU-940 proves engine-downtime reconciliation bulk-bumps it, and the admission machine REBOUNDS a
    withheld card into its own lane (RUFU-575), so the stamp records the rebound and erases the advance the
    rebound overwrote. A row whose `to` names an intake or hold column therefore belongs to NEITHER class:
    that is where new intake lands and where a withheld card gets pushed back to.
(b) the withheld population's own advance rows prove nothing about aggregate drain (1b excludes them) while
    that same population's entry into a complete lane IS drain (1a counts them) - a delivered card is drain
    no matter who wrote it.
(c) an unreadable or under-retained row set yields a NAMED REFUSAL. "No progress" inferred from a period nobody
    could observe is a false alert, so an unavailable read refuses the verdict instead of returning an empty
    set, exactly like the lane-vocabulary refusal.
*/

/** The rows the premise reads: `task:move` audit rows, which core writes inside the move transaction. */
export interface BoardStagnationMoveRow {
  taskId?: string | null;
  from?: string;
  to?: string;
  timestamp?: string;
}

/** The card shape the premise needs, re-read per card because a slim list row may not carry `sourceMetadata`. */
export interface BoardStagnationCandidate {
  id: string;
  column: string;
  sourceMetadata?: Record<string, unknown>;
  paused?: boolean;
  userPaused?: boolean;
  autoMerge?: boolean | null;
  /** The overseer's human-control classification (auto-merge-off human-review contract). */
  humanControlled?: boolean;
}

export type BoardStagnationQuietReason =
  | "complete-window-progress"
  | "advance-window-progress"
  | "no-live-withheld-episode"
  | "withheld-population-suppressed"
  | "progress-witness-unavailable"
  | "lane-vocabulary-unreadable"
  | "disabled";

export interface BoardStagnationLaneVocabulary {
  /** Complete-role column ids, or `null` when the vocabulary could not be resolved. */
  complete: ReadonlySet<string> | null;
  /** WIP + review column ids, or `null` when the vocabulary could not be resolved. */
  wipOrReview: ReadonlySet<string> | null;
}

export type BoardStagnationVerdict =
  | { outcome: "refused"; reason: "progress-witness-unavailable" | "lane-vocabulary-unreadable"; withheldCount: number; advanceWitnessExcludedCount: number }
  | { outcome: "quiet"; reason: BoardStagnationQuietReason; withheldCount: number; advanceWitnessExcludedCount: number }
  | { outcome: "stagnant"; withheld: BoardStagnationCandidate[]; episodeKinds: string[]; advanceWitnessExcludedCount: number };

export interface BoardStagnationPremiseInput {
  policy: BoardStagnationPolicy;
  nowMs: number;
  lanes: BoardStagnationLaneVocabulary;
  /** Durable `task:move` rows since the earlier window opened, or `null` when the read failed. */
  moves: ReadonlyArray<BoardStagnationMoveRow> | null;
  candidates: ReadonlyArray<BoardStagnationCandidate>;
  /** Durable run-audit retention in ms, or `null` when unknown. Shorter than a window refuses the verdict. */
  retentionMs?: number | null;
}

export function evaluateBoardStagnationPremise(input: BoardStagnationPremiseInput): BoardStagnationVerdict {
  const { policy, nowMs, lanes, moves, candidates } = input;

  if (lanes.complete === null || lanes.wipOrReview === null) {
    return { outcome: "refused", reason: "lane-vocabulary-unreadable", withheldCount: 0, advanceWitnessExcludedCount: 0 };
  }
  const retentionMs = input.retentionMs;
  if (typeof retentionMs === "number" && Number.isFinite(retentionMs) && retentionMs < Math.max(policy.completionMs, policy.advanceMs)) {
    return { outcome: "refused", reason: "progress-witness-unavailable", withheldCount: 0, advanceWitnessExcludedCount: 0 };
  }
  if (moves === null) {
    return { outcome: "refused", reason: "progress-witness-unavailable", withheldCount: 0, advanceWitnessExcludedCount: 0 };
  }

  const withheld: Array<BoardStagnationCandidate & { withheldKinds: string[] }> = [];
  for (const candidate of candidates) {
    const kinds = withheldKindsOf(candidate.sourceMetadata, nowMs);
    if (kinds.length > 0) withheld.push({ ...candidate, withheldKinds: kinds });
  }
  const withheldIds = new Set(withheld.map((card) => card.id));

  let advanceWitnessExcludedCount = 0;
  for (const row of moves) {
    const authoredAt = parseRowInstant(row.timestamp);
    // A row nobody can date cannot prove the ABSENCE of progress, so it counts as progress rather than being
    // ignored: the honest failure direction is a quiet pass, never a false alert.
    if (authoredAt === null) return quiet("complete-window-progress", withheld, advanceWitnessExcludedCount);
    const age = nowMs - authoredAt;
    const to = typeof row.to === "string" ? row.to : "";
    if (to && lanes.complete.has(to) && age < policy.completionMs) {
      return quiet("complete-window-progress", withheld, advanceWitnessExcludedCount);
    }
    if (to && lanes.wipOrReview.has(to) && age < policy.advanceMs) {
      if (row.taskId && withheldIds.has(row.taskId)) {
        advanceWitnessExcludedCount += 1;
        continue;
      }
      return quiet("advance-window-progress", withheld, advanceWitnessExcludedCount);
    }
  }

  const nominable = withheld.filter((card) =>
    card.paused !== true && card.userPaused !== true && card.autoMerge !== false && card.humanControlled !== true);
  if (nominable.length === 0) {
    return quiet(withheld.length > 0 ? "withheld-population-suppressed" : "no-live-withheld-episode", withheld, advanceWitnessExcludedCount);
  }
  const episodeKinds = [...new Set(nominable.flatMap((card) => card.withheldKinds))];
  return { outcome: "stagnant", withheld: nominable, episodeKinds, advanceWitnessExcludedCount };
}

/**
 * Which withheld-admission kinds a row carries, asked of the ONE core predicate one key at a time.
 *
 * `liveWithheldAdmissionEpisode` returns the oldest-`firstAt` episode across all three keys, which is right for
 * the veto (any live refusal vetoes) but would let a card whose plan-admission wait is OLDER than its WIP wait
 * report only the planning kind - and planning alone is deliberately not nominable. Asking per key reuses the
 * predicate's own validation instead of restating it, which is what keeps the closed satisfying set honest.
 */
export function withheldKindsOf(
  sourceMetadata: Record<string, unknown> | undefined,
  nowMs: number,
): Array<"wip-admission" | "hold-release-starved"> {
  const meta = sourceMetadata ?? {};
  const kinds: Array<"wip-admission" | "hold-release-starved"> = [];
  if (liveWithheldAdmissionEpisode({ [WIP_ADMISSION_STALL_METADATA_KEY]: meta[WIP_ADMISSION_STALL_METADATA_KEY] }, nowMs)) kinds.push("wip-admission");
  if (liveWithheldAdmissionEpisode({ [HOLD_RELEASE_STARVATION_METADATA_KEY]: meta[HOLD_RELEASE_STARVATION_METADATA_KEY] }, nowMs)) kinds.push("hold-release-starved");
  return kinds;
}

/**
 * The longest live wait across the population, for the notice's own sentence (the spec requires the operator to
 * see how long the board has been stuck, not just how many cards). Asked per key for the same reason
 * `withheldKindsOf` does: the combined predicate returns one episode (the oldest `firstAt`) and one kind's wait
 * is not the board's longest wait.
 */
export function maxWithheldWaitMs(
  candidates: ReadonlyArray<{ sourceMetadata?: Record<string, unknown> }>,
  nowMs: number,
): number {
  let longest = 0;
  for (const candidate of candidates) {
    const meta = candidate.sourceMetadata ?? {};
    for (const key of [WIP_ADMISSION_STALL_METADATA_KEY, HOLD_RELEASE_STARVATION_METADATA_KEY]) {
      const episode = liveWithheldAdmissionEpisode({ [key]: meta[key] }, nowMs);
      if (episode && episode.waitedMs > longest) longest = episode.waitedMs;
    }
  }
  return longest;
}

function quiet(reason: BoardStagnationQuietReason, withheld: ReadonlyArray<unknown>, advanceWitnessExcludedCount: number): BoardStagnationVerdict {
  return { outcome: "quiet", reason, withheldCount: withheld.length, advanceWitnessExcludedCount };
}

function parseRowInstant(value: string | undefined): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
