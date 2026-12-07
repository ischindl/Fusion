import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import type { MergeProgressPhaseId, TaskMergeProgress } from "@fusion/core";
import { formatDurationMs } from "../utils/taskTiming";
import {
  MAIN_TIP_CADENCE,
  formatCadenceGap,
  formatExpectedTipMoves,
  projectMergePhaseProgress,
  type MergePhasePoint,
} from "../utils/mergePhaseProgress";
import { PHASE_LABEL_KEYS } from "./MergeProgressPanel";
import { UiButton } from "./ui";
import "./TaskMergePhasePoints.css";

/*
FNXC:MergePhasePoints 2026-12-06-00:32 (RUFU-1341 third half):
What the In Review lane owed the operator: the same shape the In Progress lane already has — a count,
the item that is open right now, a bar, and a duration per item — built from merge PHASES instead of
workflow steps, plus the question the merge lane never answered: if someone moves `main` now, how much
of this card's work goes away.

Precedence on the card face, stated once so the affordances cannot fight over one slot:
- the WIP lane's step affordance (`unifiedProgress` behind `showProgressSection`) owns In Progress and is
  not consulted here at all;
- the half-1 strip (`.card-merge-progress`) owns the one-line state sentence "which phase, how old, how
  many discards", and `TaskCard` renders it directly above this block;
- this component owns the phase POINTS: the `k/M` count, the bar, each phase's record span, the repeat
  marker, the two tip values, and the sensitivity line. It never re-renders that head sentence, and the
  detail panel keeps the full rebuild timeline.

Nothing renders for a card with no merge rows: the projection returns null and so does this component.
No empty frame, no orphan toggle, no dangling label — at every breakpoint, because the absence is a
render-time decision rather than a media query.
*/

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "—";
}

/** Label for one phase, falling back to its raw id rather than vanishing when the lane adds a phase. */
function phaseLabel(
  phaseId: MergeProgressPhaseId,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const label = PHASE_LABEL_KEYS[phaseId];
  return label ? t(label.key, label.fallback) : phaseId;
}

interface PhasePointRowProps {
  point: MergePhasePoint;
}

/** Module scope: a component declared in here would remount the whole list on every live tick. */
function PhasePointRow({ point }: PhasePointRowProps) {
  const { t } = useTranslation("app");
  const spanLabel = point.recordSpanMs === null || point.recordSpanMs <= 0
    ? t("mergeProgress.unknownDuration", "—")
    : formatDurationMs(point.recordSpanMs);

  return (
    <li
      className="merge-phase-row"
      data-phase-id={point.phaseId}
      data-state={point.isCurrent ? "current" : point.finished ? "finished" : "open"}
      data-repeat-count={point.repeatCount}
    >
      <span className="merge-phase-dot" aria-hidden="true" />
      <span className="merge-phase-name">{phaseLabel(point.phaseId, t)}</span>
      {point.repeatCount > 0 ? (
        <span
          className="merge-phase-repeat"
          title={t(
            "mergeProgress.ranAgain",
            "Ran {{times}} times after the tip moved underneath it",
            { times: point.runs },
          )}
        >
          {t("mergeProgress.card.rebuilds", "⟳{{times}}", { times: point.runs })}
        </span>
      ) : null}
      {/*
      FNXC:MergeProgressUI 2026-12-06-17:55:
      The span is this phase's own first record to its last record. It is never "worked for": a phase
      that wrote one row has no visible length, which is what the em dash says, and the row count is
      beside it because rows are not repeats either (`cleanup` writes three rows per teardown).
      Braces are load-bearing here: a bare block comment sits in JSX CHILD position, where React renders
      it as text, so this sentence appeared once per phase row on every merging card (measured on RUFU-215
      with 6 phases) while lint, typecheck and build stayed green.
      */}
      <span
        className="merge-phase-span"
        title={t(
          "mergeProgress.phaseRecordSpan",
          "Record span {{span}} over {{rows}} rows — a window between records, not work time",
          { span: spanLabel, rows: point.rowCount },
        )}
      >
        {spanLabel}
      </span>
      {point.inFlightMs !== null ? (
        <span className="merge-phase-live" data-testid="merge-phase-live">
          {formatDurationMs(point.inFlightMs)}
        </span>
      ) : null}
    </li>
  );
}

interface MergeTipPairProps {
  progress: TaskMergeProgress;
}

/** The two tip values as separate readings; a missing one is named, never guessed. */
function MergeTipPair({ progress }: MergeTipPairProps) {
  const { t } = useTranslation("app");
  /*
  FNXC:MergePhasePoints 2026-12-07-01:26 (RUFU-1341, found on RUFU-1380):
  This guard reads `tip.basis`, and it can only do that because `no-merge-rows` no longer lies. It used to
  be returned for a pass that HAD written phase rows and merely never reached a verdict, so RUFU-1380 —
  one `merge:ai-clean-room` row carrying a real `tipSha` — had its recorded tip withheld while the card
  sat in the lane showing no progress at all. Now that state answers to `phase-rows-only`, and
  `no-merge-rows` means the single thing this line needs to be silent about: no merge-family row exists.
  Each side is still rendered and separately named when missing, because naming an unrecorded value is
  the whole point of splitting the pair; a dropped label would hide the absence instead of reporting it.
  */
  if (progress.tip.basis === "no-merge-rows") return null;
  return (
    <p className="merge-phase-tip-pair" data-tip-basis={progress.tip.basis}>
      <span className="merge-phase-tip-label">{t("mergeProgress.reviewRanAgainst", "Review ran against")}</span>
      <code className="merge-phase-sha" data-testid="merge-phase-reviewed-tip">
        {shortSha(progress.tip.reviewRanAgainstSha)}
      </code>
      <span className="merge-phase-tip-label">{t("mergeProgress.currentTip", "Current tip")}</span>
      <code className="merge-phase-sha" data-testid="merge-phase-live-tip">
        {shortSha(progress.tip.liveTipSha)}
      </code>
      {progress.tip.reviewRanAgainstSha === null ? (
        <span className="merge-phase-tip-unknown" data-testid="merge-phase-tip-unknown">
          {t("mergeProgress.tipUnknown", "no clean-room row recorded the tip")}
        </span>
      ) : null}
      {progress.tip.liveTipSha === null ? (
        <span className="merge-phase-tip-unknown" data-testid="merge-phase-live-tip-unknown">
          {t("mergeProgress.liveTipUnknown", "no tip-advance row recorded the live tip")}
        </span>
      ) : null}
    </p>
  );
}

export interface TaskMergePhasePointsProps {
  /** The merge-progress payload for this card; `null` renders nothing at all. */
  progress: TaskMergeProgress | null;
  /** The page-wide live clock, taken from the host so this block adds no second cadence. */
  nowMs: number;
}

export function TaskMergePhasePoints({ progress, nowMs }: TaskMergePhasePointsProps) {
  const { t } = useTranslation("app");
  const view = projectMergePhaseProgress(progress, nowMs);
  /*
  Open by default: the per-phase durations and the repeat markers ARE the answer, and an affordance that
  hides them behind a click has not been added. The toggle is there so a card that has finished
  explaining itself can stop taking the room.
  */
  const [showPhases, setShowPhases] = useState(true);

  if (!view || !progress) return null;

  const sensitivity = view.sensitivity;
  const sensitivityText =
    sensitivity.kind === "exposed"
      ? t(
          "mergeProgress.sensitivity.exposedCard",
          "{{window}} of {{phase}} would be lost · ~{{moves}} moves fit in that window",
          {
            window: formatDurationMs(sensitivity.exposureMs),
            phase: phaseLabel(sensitivity.phaseId, t),
            moves: formatExpectedTipMoves(sensitivity.expectedMovesAtMedian),
          },
        )
      : sensitivity.kind === "settled"
        ? t("mergeProgress.sensitivity.settledCard", "Landed — a later move can no longer discard this review")
        : sensitivity.reason === "no-exposed-phase"
          ? t("mergeProgress.sensitivity.noWorkInFlightCard", "No merge work in flight to lose")
          : t("mergeProgress.sensitivity.unmeasurableCard", "Tip exposure is not measured for this card");

  return (
    <div
      className="card-merge-phases"
      data-testid="card-merge-phase-points"
      data-tip-drifted={view.tipMovedAfterReview || undefined}
    >
      <div className="merge-phase-count-row">
        {/* Decorative bar: the count beside it is the accessible statement of the same number. */}
        <span className="merge-phase-bar" aria-hidden="true">
          <span className="merge-phase-fill" style={{ width: `${view.percent}%` }} />
        </span>
        {/*
        FNXC:MergeProgressUI 2026-12-06-18:05 (RUFU-1387, operator request):
        "phases this merge has written" was removed from the card face — it restated what the count and the bar
        already say, and this strip is where board space is scarcest. The number stays; the sentence moved into
        the count's accessible name, which costs no pixels and keeps the count from reading as a bare "5/6".
        Braced: a bare block comment here is a JSX CHILD and React renders it as text (the bug this card fixes).
        */}
        <span
          className="merge-phase-count"
          data-completed={view.completedCount}
          data-pipeline={view.pipelineCount}
          aria-label={t("mergeProgress.phaseCountAria", "{{completed}} of {{pipeline}} merge phases written", {
            completed: view.completedCount,
            pipeline: view.pipelineCount,
          })}
        >
          {view.completedCount}/{view.pipelineCount}
        </span>
        <UiButton
          type="button"
          className="merge-phase-toggle"
          aria-expanded={showPhases}
          aria-label={
            showPhases
              ? t("mergeProgress.hidePhases", "Hide merge phases")
              : t("mergeProgress.showPhases", "Show merge phases")
          }
          onClick={(event) => {
            event.stopPropagation();
            setShowPhases((current) => !current);
          }}
        >
          <ChevronDown size={12} className={`merge-phase-toggle-icon${showPhases ? " expanded" : ""}`} />
        </UiButton>
      </div>

      {showPhases ? (
        <ul className="merge-phase-list">
          {view.phases.map((point) => (
            <PhasePointRow key={`${point.phaseId}-${point.firstAt}`} point={point} />
          ))}
        </ul>
      ) : null}

      {showPhases ? <MergeTipPair progress={progress} /> : null}

      <p
        className="merge-phase-sensitivity"
        data-testid="merge-phase-sensitivity"
        data-sensitivity={sensitivity.kind}
        title={
          sensitivity.kind === "exposed"
            ? t(
                "mergeProgress.sensitivity.basis",
                "main moves about every {{median}} here (fastest quartile {{p25}})",
                {
                  median: formatCadenceGap(MAIN_TIP_CADENCE.medianGapMs),
                  p25: formatCadenceGap(MAIN_TIP_CADENCE.fastQuartileGapMs),
                },
              )
            : undefined
        }
      >
        {sensitivityText}
      </p>

      {view.windowTrimmed ? (
        <p className="merge-phase-note">
          {t("mergeProgress.windowTrimmed", "The start of this merge may be trimmed — the record was read from a limited window.")}
        </p>
      ) : null}
    </div>
  );
}
