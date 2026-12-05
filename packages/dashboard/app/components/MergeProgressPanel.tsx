import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { MergeProgressPhaseId, TaskMergeProgress } from "@fusion/core";
import { AlertTriangle, Check, Loader, RotateCw } from "lucide-react";
import { formatDurationMs } from "../utils/taskTiming";
import { useLiveTimeTicker } from "../hooks/useLiveTimeTicker";
import "./MergeProgressPanel.css";

/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
The merge phase, its age, the tip the review actually ran against, and the work a tip rebuild threw
away — for a card that is being merged and currently says nothing but free-text History lines.

Three things this panel deliberately is not:
- NOT `MergeDetails`. That panel is the landed record (`mergeDetails`) and renders only in a complete
  lane; this one reads the live audit trail and stops mattering once landing is recorded. Neither
  repeats the other: no commit sha, no shortstat, no publish fact is rendered here.
- NOT the History tab. Plan/Code/Review come from workflow step results there; no merge phase is
  duplicated into it.
- NOT a progress claim about the workflow gates. A merge phase is not a gate verdict — the merge running
  says nothing about whether Code Review approved.
*/

/**
 * Closed display vocabulary, exported so the lane card and the detail panel cannot grow two word sets
 * for the same phase. A phaseId the merge lane adds later renders its raw id rather than vanishing.
 */
export const PHASE_LABEL_KEYS: Record<MergeProgressPhaseId, { key: string; fallback: string }> = {
  queued: { key: "mergeProgress.phase.queued", fallback: "Queued for merge" },
  "worktree-state": { key: "mergeProgress.phase.worktree-state", fallback: "Checked the working copy" },
  "clean-room": { key: "mergeProgress.phase.clean-room", fallback: "Built the clean room" },
  "deps-sync": { key: "mergeProgress.phase.deps-sync", fallback: "Installed dependencies" },
  "local-sync": { key: "mergeProgress.phase.local-sync", fallback: "Synced the candidate" },
  review: { key: "mergeProgress.phase.review", fallback: "AI review" },
  "tip-rebuild": { key: "mergeProgress.phase.tip-rebuild", fallback: "Rebuilt on the new tip" },
  "ref-advance": { key: "mergeProgress.phase.ref-advance", fallback: "Advanced the integration ref" },
  landed: { key: "mergeProgress.phase.landed", fallback: "Landed" },
  cleanup: { key: "mergeProgress.phase.cleanup", fallback: "Cleaned up the merge workspace" },
};

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "—";
}

function parseMs(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

interface PhaseRowProps {
  phaseId: MergeProgressPhaseId;
  firstAt: string;
  endedAt: string | null;
  rowCount: number;
  /** Ticking "now" for the one phase that has not ended; frozen for every finished phase. */
  nowMs: number;
}

/** Module scope, never declared inside the panel: a nested component remounts its subtree each render. */
function PhaseRow({ phaseId, firstAt, endedAt, rowCount, nowMs }: PhaseRowProps) {
  const { t } = useTranslation("app");
  const label = PHASE_LABEL_KEYS[phaseId];
  const running = endedAt === null;
  const startMs = parseMs(firstAt);
  const endMs = parseMs(endedAt);
  const elapsedMs = startMs === null ? null : (endMs ?? nowMs) - startMs;

  return (
    <li
      className={`merge-progress-phase${running ? " merge-progress-phase--running" : ""}`}
      data-phase-id={phaseId}
      data-running={running || undefined}
    >
      <span className="merge-progress-phase-icon" aria-hidden="true">
        {running ? <Loader size={12} /> : <Check size={12} />}
      </span>
      <span className="merge-progress-phase-label">
        {t(label.key, label.fallback)}
        {rowCount > 1 ? (
          <span className="merge-progress-phase-count"> ×{rowCount}</span>
        ) : null}
      </span>
      <span className="merge-progress-phase-duration">
        {elapsedMs === null || elapsedMs < 0
          ? t("mergeProgress.unknownDuration", "—")
          : formatDurationMs(elapsedMs)}
      </span>
    </li>
  );
}

interface RebuildRowProps {
  at: string;
  priorTipSha: string | null;
  liveTipSha: string | null;
  index: number;
}

/** One discarded review pass, as a loss with a time — not another neutral History bullet. */
function RebuildRow({ at, priorTipSha, liveTipSha, index }: RebuildRowProps) {
  const { t } = useTranslation("app");
  const when = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <li className="merge-progress-loss" data-rebuild-index={index}>
      <span className="merge-progress-loss-icon" aria-hidden="true">
        <RotateCw size={12} />
      </span>
      <span className="merge-progress-loss-text">
        {t("mergeProgress.rebuildEntry", "{{when}} — review redone against {{tip}}", {
          when,
          tip: shortSha(liveTipSha),
        })}
      </span>
      <span className="merge-progress-loss-tip" title={priorTipSha ?? undefined}>
        {shortSha(priorTipSha)} → {shortSha(liveTipSha)}
      </span>
    </li>
  );
}

export interface MergeProgressPanelProps {
  progress: TaskMergeProgress | null;
}

export function MergeProgressPanel({ progress }: MergeProgressPanelProps) {
  const { t } = useTranslation("app");
  /*
  One live phase ages against the page-wide, visibility-gated ticker. Every finished phase keeps its
  frozen span, so the ticking is the card's current wait and never a number that drifts backwards.
  */
  const nowMs = useLiveTimeTicker(Boolean(progress && progress.phases.some((phase) => phase.endedAt === null)));

  const hasOpenPhase = Boolean(progress?.phases.some((phase) => phase.endedAt === null));
  const sortedRows = useMemo(() => progress?.rebuilds.entries ?? [], [progress]);

  if (!progress) return null;

  if (progress.availability === "audit-store-unavailable") {
    return (
      <div className="detail-section" data-testid="merge-progress-panel">
        <h4>{t("mergeProgress.title", "Merge progress")}</h4>
        <p className="merge-progress-unreadable" role="status">
          <span className="merge-progress-loss-icon" aria-hidden="true">
            <AlertTriangle size={12} />
          </span>
          {t(
            "mergeProgress.unreadable",
            "Merge activity cannot be read right now — this is not a report that nothing is happening.",
          )}
        </p>
      </div>
    );
  }

  const showBody =
    progress.phases.length > 0 || progress.rebuilds.count > 0 || progress.reviewInvalidations.length > 0;
  if (!showBody) return null;

  const tipDrifted = progress.tip.tipMovedAfterReview;

  return (
    <div className="detail-section" data-testid="merge-progress-panel">
      <h4>{t("mergeProgress.title", "Merge progress")}</h4>

      {progress.windowBasis === "row-limit" ? (
        <p className="merge-progress-window-note">
          {t(
            "mergeProgress.windowTrimmed",
            "The start of this merge may be trimmed — the record was read from a limited window.",
          )}
        </p>
      ) : null}

      {progress.phases.length > 0 ? (
        <ul className="merge-progress-phases">
          {progress.phases.map((phase) => (
            <PhaseRow
              key={`${phase.phaseId}-${phase.firstAt}`}
              phaseId={phase.phaseId}
              firstAt={phase.firstAt}
              endedAt={phase.endedAt}
              rowCount={phase.rowCount}
              nowMs={nowMs}
            />
          ))}
        </ul>
      ) : (
        <p className="merge-progress-window-note">
          {t("mergeProgress.phasesTrimmed", "Phases are outside the window that could be read.")}
        </p>
      )}

      <div className="merge-progress-tip" data-tip-drifted={tipDrifted || undefined}>
        <div className="merge-progress-tip-row">
          <span className="merge-progress-tip-label">{t("mergeProgress.reviewRanAgainst", "Review ran against")}</span>
          <code className="merge-progress-sha">{shortSha(progress.tip.reviewRanAgainstSha)}</code>
        </div>
        <div className="merge-progress-tip-row">
          <span className="merge-progress-tip-label">{t("mergeProgress.currentTip", "Current tip")}</span>
          <code className="merge-progress-sha">{shortSha(progress.tip.liveTipSha)}</code>
        </div>
        {tipDrifted ? (
          <p className="merge-progress-drift" data-testid="merge-progress-tip-drift">
            <span className="merge-progress-loss-icon" aria-hidden="true">
              <AlertTriangle size={12} />
            </span>
            {t(
              "mergeProgress.tipDrifted",
              "The tip moved after the review ran — this approval is against a different tip.",
            )}
          </p>
        ) : null}
        {progress.tip.basis === "no-verdict-row" ? (
          <p className="merge-progress-window-note">
            {t("mergeProgress.noVerdict", "No review verdict recorded yet, so tip drift is not measured.")}
          </p>
        ) : null}
      </div>

      {progress.rebuilds.count > 0 ? (
        <div className="merge-progress-losses" data-testid="merge-progress-rebuilds">
          <p className="merge-progress-losses-head">
            <span className="merge-progress-loss-count" data-rebuild-count={progress.rebuilds.count}>
              {t("mergeProgress.rebuildCount", "Review discarded ×{{times}}", {
                times: progress.rebuilds.count,
              })}
            </span>
            <span className="merge-progress-losses-why">
              {t("mergeProgress.rebuildWhy", "the integration tip moved underneath it")}
            </span>
          </p>
          <ul className="merge-progress-loss-list">
            {sortedRows.map((rebuild, index) => (
              <RebuildRow
                key={`${rebuild.at}-${index}`}
                at={rebuild.at}
                index={index}
                priorTipSha={rebuild.priorTipSha}
                liveTipSha={rebuild.liveTipSha}
              />
            ))}
          </ul>
        </div>
      ) : null}

      {progress.reviewInvalidations.length > 0 ? (
        <div className="merge-progress-invalidations" data-testid="merge-progress-invalidations">
          <p className="merge-progress-invalidations-head">
            {t("mergeProgress.invalidated", "Approval aged out against newer content")}
          </p>
          <ul className="merge-progress-invalidation-list">
            {progress.reviewInvalidations.map((invalidation, index) => (
              <li key={`${invalidation.at}-${index}`} className="merge-progress-invalidation">
                <span className="merge-progress-invalidation-when">
                  {new Date(invalidation.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
                <span className="merge-progress-invalidation-gate">
                  {invalidation.workflowStepId ?? t("mergeProgress.unknownGate", "gate")}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {hasOpenPhase ? null : (
        <p className="merge-progress-window-note">
          {t("mergeProgress.noOpenPhase", "No phase is still open — every recorded phase has a successor.")}
        </p>
      )}
    </div>
  );
}
