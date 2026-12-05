import type { Task, TaskStepReport } from "@fusion/core";
import { getStepStartedAtMs } from "./taskTiming";

/*
FNXC:TaskStepProgress 2026-12-05-19:45 (RUFU-1341 second half):
The WIP card face needs one number and one name, and the whole value of this module is that it can only
answer about ONE set. `packages/dashboard/app/utils/taskProgress.ts` renders three sources as one list —
`steps`, plus `enabledWorkflowSteps` minus a hardcoded blocklist, plus `workflowStepResults` rows carrying
`source:"node"` — which is correct for the pipeline view and wrong for "how far through the executor's
work is this card". Measured 2026-12-05 on the live `in-progress` lane, all six cards happened to
contribute zero gate rows to that mixed denominator, so the existing fraction read correctly by
coincidence of workflow, not by rule.

The input type is therefore `Pick<Task, "steps">` (plus the log for the age, and the report ledger for the
replan basis). Asking for a gate field here is a compile error, not a review finding.
*/

/** Settled statuses for the executor's own ledger. `skipped` is settled: the step will not run again. */
const SETTLED_STEP_STATUSES: ReadonlySet<string> = new Set(["done", "skipped"]);

export interface TaskStepProgress {
  /** False when the card carries no steps at all — the surface then renders nothing, not an empty shell. */
  show: boolean;
  /** Executor steps only. Gate rows are not in this denominator by construction. */
  total: number;
  /** Steps already `done` or `skipped`. */
  doneCount: number;
  /** The single step the executor holds open, or null. A malformed snapshot can carry several; the lowest index wins so the label never flickers with array order. */
  runningStep: { index: number; name: string } | null;
  /**
   * Start of the running step's open window, or null. Null is the common answer and it is not a failure:
   * the stamp comes from the `Step N (…) → in-progress` task-log line, and the board feed strips `log`
   * (`task.log = []` on the slim read), so a lane card can never have one. See `getStepStartedAtMs` for
   * why this is never guessed and never zero.
   */
  runningSinceMs: number | null;
}

export function projectTaskStepProgress(task: Pick<Task, "steps"> & Partial<Pick<Task, "log">>): TaskStepProgress {
  const steps = task.steps ?? [];
  const total = steps.length;
  if (total === 0) {
    return { show: false, total: 0, doneCount: 0, runningStep: null, runningSinceMs: null };
  }

  let doneCount = 0;
  let runningIndex = -1;
  for (let index = 0; index < total; index += 1) {
    const step = steps[index];
    if (!step) continue;
    if (SETTLED_STEP_STATUSES.has(step.status)) doneCount += 1;
    else if (step.status === "in-progress" && runningIndex === -1) runningIndex = index;
  }

  const runningStep = runningIndex === -1
    ? null
    : { index: runningIndex, name: steps[runningIndex]?.name ?? "" };

  return {
    show: true,
    total,
    doneCount,
    runningStep,
    runningSinceMs: runningStep
      ? getStepStartedAtMs(task.log, runningStep.index, runningStep.name)
      : null,
  };
}

/*
FNXC:TaskStepProgress 2026-12-05-19:45 (RUFU-1341 second half):
A replan rewrites `task.steps` wholesale with every status reset to `pending`
(`packages/engine/src/workflow-node-runners/parse-steps-runner.ts` builds `{ name, status: "pending" }`
per parsed heading and `build-parse-steps-deps.ts` writes it through one `updateTask({ steps })`), and it
writes NO task-log line. So a card that had reported `3/9` legitimately displays `0/7` afterwards, and a
bare shrinking number reads as work that retreated. This names the change instead.

Two bases, deliberately not one, because the card face cannot reach the durable one:
* `step-reports` — `task.stepReports` is the append-only ledger that survives every replan by design
  (`packages/core/src/task/types/task/task-log.ts` states exactly that). A second attempt on any step, or
  a delivered step name that no longer exists in the current list, is proof the plan was rewritten.
* `observed-step-list-change` — the step list this card showed changed and the settled count fell. The
  board feed drops `stepReports` (BOARD_FEED_DROPPED_COLUMNS), so this is all a lane card has.

The register is module-level and keyed by task id rather than component-local: the board virtualises its
cards, so a `useRef` would be forgotten on every scroll and the notice would survive exactly zero renders.
*/
export type StepReplanBasis = "step-reports" | "observed-step-list-change";

export interface StepReplanObservation {
  replanned: boolean;
  basis: StepReplanBasis | null;
}

interface StepListRecord {
  signature: string;
  doneCount: number;
  replanned: boolean;
}

const stepListRecords = new Map<string, StepListRecord>();

function stepListSignature(steps: Task["steps"]): string {
  return (steps ?? []).map((step) => step.name).join("\u0000");
}

/**
 * Durable replan proof, available wherever `stepReports` survives (every full task read). A report whose
 * name is gone from the current list proves the ledger outlived a rewrite; `attempt > 1` proves the same
 * step was delivered twice. Both are read off rows, never inferred from a number getting smaller.
 */
export function findReplanEvidence(
  steps: Task["steps"],
  stepReports: TaskStepReport[] | undefined,
): boolean {
  if (!stepReports || stepReports.length === 0) return false;
  const currentNames = new Set((steps ?? []).map((step) => step.name));
  return stepReports.some((report) =>
    (typeof report.attempt === "number" && report.attempt > 1)
    || (typeof report.stepName === "string" && report.stepName.length > 0 && !currentNames.has(report.stepName)),
  );
}

/**
 * Observe this card's step ledger and report whether the plan was re-planned. Idempotent per step list:
 * the same signature answers the same way, so a re-render or a StrictMode double render cannot advance
 * the register and invent a second replan.
 */
export function observeStepReplan(
  taskId: string,
  task: Pick<Task, "steps"> & Partial<Pick<Task, "stepReports">>,
  progress: TaskStepProgress,
): StepReplanObservation {
  if (!progress.show) return { replanned: false, basis: null };

  const signature = stepListSignature(task.steps);
  const prior = stepListRecords.get(taskId);
  let record: StepListRecord;
  if (prior && prior.signature === signature) {
    record = prior;
  } else {
    record = {
      signature,
      doneCount: progress.doneCount,
      replanned: Boolean(prior) && progress.doneCount < (prior?.doneCount ?? 0),
    };
    stepListRecords.set(taskId, record);
  }

  if (record.replanned) return { replanned: true, basis: "observed-step-list-change" };
  if (findReplanEvidence(task.steps, task.stepReports)) return { replanned: true, basis: "step-reports" };
  return { replanned: false, basis: null };
}

/** Test seam: the register is per-session state, so a suite must be able to start from an empty one. */
export function resetStepReplanObservations(taskId?: string): void {
  if (taskId === undefined) stepListRecords.clear();
  else stepListRecords.delete(taskId);
}
