/**
 * FNXC:MergePhasePoints 2026-12-06-00:58 (RUFU-1341 third half):
 * Pure projection from the merge-progress payload (`GET /api/tasks/:id/merge-progress`, half 1 of this
 * card) into the affordance the In Review lane asks for: how many of THIS card's merge phases are
 * behind it, which one it is standing in and for how long, which phases had to be run again, and how
 * exposed the card is to the integration branch moving.
 *
 * No fetch and no new read lives here. The payload already carries `phases[]`, `rebuilds{}` and `tip{}`;
 * this module only decides what those numbers may honestly be called. Three readings are the design:
 *
 * 1. A phase's span is the span of its OWN records, never work time. RUFU-780's pass ran 400 min, its
 *    review phase wrote two verdict rows 47 min apart, and `deps-sync` wrote one row 2 min 52 s after
 *    `clean-room` wrote its own — while the successor phase's start would bill those two minutes with
 *    the 2 hours the review agents then took. Three different numbers for one phase on ONE card, so
 *    every duration rendered from here is labelled a record span and never "worked for".
 *
 * 2. `rowCount` is not a repeat count. Measured on this board's own rows, `merge:ai-worktree-cleanup`
 *    writes one row per teardown sub-step (`metadata.phase` ∈ `pre-merge-prune`, `git-remove`, `fs-rm`,
 *    `git-prune`): 3.56 cleanup rows per (task, merge run) on average, 18 at the extreme, and RUFU-1104
 *    carries 11 cleanup rows across 2 merge runs for 3 actual worktree removals. **All 479 cards that
 *    carry any cleanup row have `rowCount` > distinct runs**, so on this board a marker built from row
 *    counts would over-report every single one. A count built from row counts would announce ×11 discards
 *    on a card that bounced 3 times. The durable account of "the work was thrown away" is the
 *    `merge:ai-tip-advance-rebuild` row, so a phase repeats once per rebuild whose own timestamp falls
 *    inside that phase's window. That is a LOWER bound by construction — a re-run that wrote no row is
 *    invisible — and `rebuilds.count` stays on the surface as the total.
 *
 * 3. The card stands in the phase of its NEWEST row (`currentPhaseId`), which need not be a phase the
 *    projection marked open: after a bounce the card re-enters `clean-room`, whose window already closed
 *    once. So "what is in flight" is answered from `currentPhaseId` plus the return that restarted it,
 *    never from "the first phase with no successor".
 */
import type { MergeProgressPhaseId, TaskMergeProgress } from "@fusion/core";

/*
FNXC:MergePhasePoints 2026-12-06-00:58 (RUFU-1341):
Cadence of the branch this card is trying to land onto, re-measured rather than remembered:

    git log -n 401 --format='%ct' main | sort -n \
      | awk 'NR>1{printf "%.1f\n", ($0-p)/60} {p=$0}' | sort -n \
      | awk '{a[NR]=$1} END{printf "n=%d median=%.1f p25=%.1f\n", NR, a[int(NR*0.5)], a[int(NR*0.25)]}'
      → n=400 median=56.4 p25=27.2                       (measured 2026-12-06T00:08Z, this checkout)
    git log -n 401 --format='%ct' main                  → 400 commits over 577.7 h = 0.69 commit/h

It is a code constant, not a live git read: a lane card must not shell out to git on a poll, and the
number's only job is to convert a duration into "how many moves could fit inside it". The fast quartile
is what the operator actually fears — the median gap is a whole-hour lull that makes every card look
safe, while a quarter of `main`'s commits land within 27 minutes of the previous one.

Re-running that same command an hour later read `median=54.4 p25=26.4` (measured 2026-12-06T01:45Z), so
the pair is a snapshot of one fixed 400-commit window and drifts by a few percent as `main` moves —
about ±0.1 on a printed `~0.8 moves`. That is the accepted cost of the constant, and the reason it stays a
code value: a figure re-rolled on every poll would make the same card read differently for reasons that
have nothing to do with the card, and the worked examples the surface and its tests quote (47 min → ~0.8,
90 min → ~1.6) would move under anyone reading them. Retuning it is a deliberate change to this file and to
those examples, never a side effect of a refresh.
*/
export const MAIN_TIP_CADENCE = {
  medianGapMs: 56.4 * 60_000,
  fastQuartileGapMs: 27.2 * 60_000,
  /** Where the two numbers came from, so a surface can name its source instead of asserting it. */
  basis: "git log -n 401 --format=%ct main — 400 commit gaps, measured 2026-12-06T00:08Z",
} as const;

/*
FNXC:MergePhasePoints 2026-12-06-00:58 (RUFU-1341):
Which phases a tip-advance bounce really re-runs. Measured over the 54 board cards that carry a
`merge:ai-tip-advance-rebuild` row — for each phase, does the SAME card write it again on BOTH sides of
the first bounce. The query is reproduced below and re-run against production at 2026-12-06T01:45Z, which
returned these same seven numbers:

    merge:ai-clean-room 49/54 · merge:ai-deps-sync 49/54 · merge:ai-worktree-cleanup 24/54
    merge:ai-review-verdict 22/54 · merge:ai-local-sync 0/54 · merge:integration-ref-advance 0/54
    merge:ai-landed 0/54

    WITH reb AS (SELECT task_id, min(timestamp::timestamptz) first_reb FROM run_audit_events
                 WHERE mutation_type = 'merge:ai-tip-advance-rebuild' GROUP BY 1)
    SELECT e.mutation_type, count(*) FILTER (WHERE before AND after) FROM (... bool_or(ts < first_reb)
      AS before, bool_or(ts > first_reb) AS after ... GROUP BY task_id, mutation_type) GROUP BY 1;

`local-sync`, `ref-advance` and `landed` never recur — they belong to the single landing burst that
follows the final approval. `cleanup` does recur, but as the teardown of the clean room that was just
discarded, and by the time a card is cleaning up the landing already happened. The work a moving tip can
destroy is therefore exactly the work of these three phases, and only these three make a card sensitive.
*/
const TIP_ADVANCE_RERUN_PHASES: ReadonlySet<MergeProgressPhaseId> = new Set<MergeProgressPhaseId>([
  "clean-room",
  "deps-sync",
  "review",
]);

export interface MergePhasePoint {
  phaseId: MergeProgressPhaseId;
  /** True when a later, different phase proves this one ended. */
  finished: boolean;
  /** True while no successor has appeared. Several phases can satisfy this at once. */
  running: boolean;
  /** True for the phase of the card's newest merge row — where it is standing right now. */
  isCurrent: boolean;
  firstAt: string;
  lastAt: string;
  endedAt: string | null;
  /*
  `lastAt - firstAt`: the span in which THIS phase wrote records. Never a successor's start —
  measuring to the next phase would bill the review agents' 2 hours to `deps-sync`, which wrote one row
  and finished in under 3 minutes (both numbers are real on RUFU-780). It is a record span, not work
  time: a phase that wrote a single row has a span of 0, which is "we cannot see its length", not "it
  was instant".
  */
  recordSpanMs: number | null;
  /** Returns whose rebuild row fell inside this window: how many times the phase had to start again. */
  repeatCount: number;
  /** `repeatCount + 1`. */
  runs: number;
  /**
   * Start of this phase's latest run: `firstAt`, or the latest return inside the window, because a
   * bounce restarts the phase rather than continuing it.
   */
  runStartedAt: string;
  /**
   * `nowMs - runStartedAt`, computed ONLY for the current phase. Any other phase's in-flight time is
   * unknowable from the payload, and `null` is what stops the surface from ageing a frozen row.
   */
  inFlightMs: number | null;
  /** Raw audit rows behind the phase. Rendered as rows, never as a repeat count. */
  rowCount: number;
}

/**
 * What a move of the integration branch would cost this card right now.
 *
 * `expectedMovesAtMedian` answers "how many moves fit in a window this long" for the window the card has
 * ALREADY spent, which is the quantity the payload can prove. It is deliberately NOT an estimate of the
 * remaining merge time: the payload carries no per-phase expected duration and the merge lane records no
 * ETA, so a remaining-time figure would be invented and the surface would print a number it cannot
 * source. `not-measurable` is that refusal and it carries the reason the surface must say.
 */
export type MergeTipSensitivity =
  | {
      kind: "exposed";
      phaseId: MergeProgressPhaseId;
      /** Time the current run has been standing: the work a bounce would restart. */
      exposureMs: number;
      expectedMovesAtMedian: number;
      expectedMovesAtFastQuartile: number;
    }
  | {
      /** Landing is recorded, so no later move can discard this card's review. */
      kind: "settled";
      expectedMovesAtMedian: 0;
      expectedMovesAtFastQuartile: 0;
    }
  | {
      kind: "not-measurable";
      reason: MergeTipSensitivityReason;
    };

export type MergeTipSensitivityReason =
  | "audit-store-unavailable"
  | "no-merge-rows"
  | "no-exposed-phase"
  | "no-readable-phase-clock";

export interface MergePhaseProgressView {
  phases: MergePhasePoint[];
  /** k — phases a successor proved finished. */
  completedCount: number;
  /** M — the phases THIS card's merge has written, not a fixed pipeline. */
  pipelineCount: number;
  /** 0-100, for the bar only. A pass that has written one phase is 0 %, never 100 %. */
  percent: number;
  /** The phase of the newest merge row, or null when nothing phase-bearing was written. */
  currentPhase: MergePhasePoint | null;
  rebuildCount: number;
  /** The read page may have trimmed the front of the pass. */
  windowTrimmed: boolean;
  tipMovedAfterReview: boolean;
  sensitivity: MergeTipSensitivity;
}

function parseMs(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function expectedMoves(windowMs: number, gapMs: number): number {
  if (gapMs <= 0) return 0;
  return windowMs / gapMs;
}

/**
 * Returns that fall inside the phase's own window, ascending. Bounded by the phase's LAST row on
 * purpose: a rebuild NEWER than that row is a bounce this phase has not re-run through yet, and
 * counting it would credit a repeat to work that never happened.
 */
function returnsInsideWindow(firstAt: string, lastAt: string, rebuildTimes: number[]): number[] {
  const firstMs = parseMs(firstAt);
  const lastMs = parseMs(lastAt);
  if (firstMs === null || lastMs === null) return [];
  return rebuildTimes.filter((at) => at > firstMs && at <= lastMs).sort((a, b) => a - b);
}

function deriveSensitivity(
  progress: TaskMergeProgress,
  currentPhase: MergePhasePoint | null,
): MergeTipSensitivity {
  if (progress.availability === "audit-store-unavailable") {
    return { kind: "not-measurable", reason: "audit-store-unavailable" };
  }
  if (progress.phases.length === 0) {
    return { kind: "not-measurable", reason: "no-merge-rows" };
  }
  /*
  A landed card is the one case whose remaining merge time is provable: it is zero. Everything after
  landing (post-merge evidence, worktree cleanup) survives a later move untouched, so 0 is arithmetic on
  a recorded fact rather than a forecast.
  */
  if (progress.landed !== null) {
    return { kind: "settled", expectedMovesAtMedian: 0, expectedMovesAtFastQuartile: 0 };
  }
  if (!currentPhase || !TIP_ADVANCE_RERUN_PHASES.has(currentPhase.phaseId)) {
    return { kind: "not-measurable", reason: "no-exposed-phase" };
  }
  if (currentPhase.inFlightMs === null) {
    return { kind: "not-measurable", reason: "no-readable-phase-clock" };
  }
  const exposureMs = currentPhase.inFlightMs;
  return {
    kind: "exposed",
    phaseId: currentPhase.phaseId,
    exposureMs,
    expectedMovesAtMedian: expectedMoves(exposureMs, MAIN_TIP_CADENCE.medianGapMs),
    expectedMovesAtFastQuartile: expectedMoves(exposureMs, MAIN_TIP_CADENCE.fastQuartileGapMs),
  };
}

/**
 * `null` when there is nothing to show: nothing was read, or the read found no merge rows and no
 * discards. An empty phase list is never rendered as a strip of zero points — a card that has not been
 * merged must look exactly as it did before this affordance existed. `audit-store-unavailable` still
 * produces no view either, because the surfaces that must report unreadability already own that sentence
 * (`MergeProgressPanel`, and the lane strip's own head line); this projection adds no second frame.
 */
export function projectMergePhaseProgress(
  progress: TaskMergeProgress | null,
  nowMs: number,
): MergePhaseProgressView | null {
  if (!progress) return null;
  if (progress.availability === "audit-store-unavailable") return null;
  if (progress.phases.length === 0) return null;

  const rebuildTimes: number[] = [];
  for (const entry of progress.rebuilds.entries) {
    const ms = parseMs(entry.at);
    if (ms !== null) rebuildTimes.push(ms);
  }

  const phases: MergePhasePoint[] = progress.phases.map((phase) => {
    const firstMs = parseMs(phase.firstAt);
    const lastMs = parseMs(phase.lastAt);
    const running = phase.endedAt === null;
    const recordSpanMs = firstMs === null || lastMs === null ? null : lastMs - firstMs;
    const returns = returnsInsideWindow(phase.firstAt, phase.lastAt, rebuildTimes);
    const lastReturnMs = returns.length > 0 ? returns[returns.length - 1] : null;
    const runStartedMs = lastReturnMs ?? firstMs;
    const isCurrent = phase.phaseId === progress.currentPhaseId;
    return {
      phaseId: phase.phaseId,
      finished: !running,
      running,
      isCurrent,
      firstAt: phase.firstAt,
      lastAt: phase.lastAt,
      endedAt: phase.endedAt,
      recordSpanMs: recordSpanMs !== null && recordSpanMs >= 0 ? recordSpanMs : null,
      repeatCount: returns.length,
      runs: returns.length + 1,
      runStartedAt:
        runStartedMs !== null
          ? new Date(runStartedMs).toISOString()
          : lastReturnMs !== null
            ? new Date(lastReturnMs).toISOString()
            : phase.firstAt,
      inFlightMs:
        isCurrent && runStartedMs !== null ? Math.max(0, nowMs - runStartedMs) : null,
      rowCount: phase.rowCount,
    };
  });

  const completedCount = phases.filter((point) => point.finished).length;
  const currentPhase = phases.find((point) => point.isCurrent) ?? null;

  return {
    phases,
    completedCount,
    pipelineCount: phases.length,
    percent: phases.length === 0 ? 0 : Math.round((completedCount / phases.length) * 100),
    currentPhase,
    rebuildCount: progress.rebuilds.count,
    windowTrimmed: progress.windowBasis === "row-limit",
    tipMovedAfterReview: progress.tip.tipMovedAfterReview,
    sensitivity: deriveSensitivity(progress, currentPhase),
  };
}

/** One decimal is all this number can claim: 0.8 moves means "usually none, sometimes one". */
export function formatExpectedTipMoves(moves: number): string {
  return (Math.round(moves * 10) / 10).toFixed(1);
}

/** Coarser than `formatDurationMs`: a cadence gap is a rule of thumb, not a measurement of this card. */
export function formatCadenceGap(gapMs: number): string {
  const minutes = Math.round(gapMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}
