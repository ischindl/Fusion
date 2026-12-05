import { useTranslation } from "react-i18next";
import { useLiveTimeTicker } from "../hooks/useLiveTimeTicker";
import { formatDurationMs } from "../utils/taskTiming";
import type { StepReplanBasis, TaskStepProgress as TaskStepProgressValue } from "../utils/taskStepProgress";
import "./TaskStepProgress.css";

/*
FNXC:TaskStepProgress 2026-12-05-19:45 (RUFU-1341 second half):
On a WIP card the operator could see a bar, an untagged `3/9`, and an `N active` count — but not WHICH
step the executor holds open, because that name sat behind a disclosure button. This names it, and it
says out loud that its fraction is the executor's plan and not the workflow gates.

Three constraints the shape falls out of:
- A card with no steps renders NOTHING at all. No wrapper, no button, no `aria-label`, no zero badge.
- The age of the running step appears only when `runningSinceMs` is non-null. On the board feed
  `task.log` is stripped, so a lane card has no provable step start and therefore shows no clock — the
  card's live elapsed already exists on the runtime chip and is not repeated here.
- No second cadence: the age rides `useLiveTimeTicker`, the board's one process-wide ticker, and it
  subscribes only while an age is actually rendered.
*/

export interface TaskStepProgressProps {
  progress: TaskStepProgressValue;
  replanned: boolean;
  /** Which evidence said the plan was rewritten. Changes the sentence, never the numbers. */
  replannedBasis: StepReplanBasis | null;
}

/** Module scope, never declared inside another component: a nested definition remounts its subtree on every parent render. */
export function TaskStepProgress({ progress, replanned, replannedBasis }: TaskStepProgressProps) {
  const { t } = useTranslation("app");
  const nowMs = useLiveTimeTicker(progress.runningSinceMs !== null);

  if (!progress.show) return null;

  const ageMs = progress.runningSinceMs === null ? null : Math.max(0, nowMs - progress.runningSinceMs);
  const fraction = `${progress.doneCount}/${progress.total}`;
  const basisLabel = t("tasks.stepProgress.basis", "execution steps");
  const replannedLabel = t("tasks.stepProgress.replanned", "Steps re-planned");

  /*
  A `title` explains the two things a compact face cannot fit without saying them twice: that the
  denominator excludes the review gates, and whether the age is measured from a proven start. The
  wrapper deliberately carries no `aria-label` — an aria-label on a text-bearing element REPLACES that
  text for assistive tech, which would leave the visible numbers unspoken.
  */
  const title = [
    t("tasks.stepProgress.title.count", "{{done}} of {{total}} execution steps done — review gates are not counted here.", {
      done: progress.doneCount,
      total: progress.total,
    }),
    progress.runningStep
      ? t("tasks.stepProgress.title.running", "Running now: {{step}}", { step: progress.runningStep.name })
      : null,
    ageMs === null
      ? t("tasks.stepProgress.title.noAge", "No proven start time for this step, so no age is shown.")
      : t("tasks.stepProgress.title.ageFromLog", "Age measured from the step's recorded start."),
    replanned
      ? t("tasks.stepProgress.title.replanned", "The plan was re-planned, so earlier completed steps are not shown as a smaller number.")
      : null,
  ].filter(Boolean).join(" ");

  return (
    <span
      className={`card-step-progress${replanned ? " card-step-progress--replanned" : ""}`}
      data-testid="card-step-progress"
      data-step-progress-basis="executor-steps"
      data-step-replanned={replanned || undefined}
      data-replan-basis={replannedBasis ?? undefined}
      data-has-proven-age={ageMs !== null || undefined}
      title={title}
    >
      {progress.runningStep ? (
        <span className="card-step-progress-running" data-testid="card-step-progress-running">
          {progress.runningStep.name}
        </span>
      ) : null}
      {replanned ? (
        <span className="card-step-progress-replanned" data-testid="card-step-progress-replanned">
          {replannedLabel}
        </span>
      ) : null}
      <span className="card-step-progress-count">
        {fraction}
        {" "}
        <span className="card-step-progress-basis">{basisLabel}</span>
      </span>
      {ageMs === null ? null : (
        <span className="card-step-progress-age" data-testid="card-step-progress-age">
          {formatDurationMs(ageMs)}
        </span>
      )}
    </span>
  );
}
