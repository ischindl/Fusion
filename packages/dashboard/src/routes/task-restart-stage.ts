import { rm } from "node:fs/promises";
import {
  CODE_REVIEW_GROUP_ID,
  computeWorkflowIrPin,
  disposeTaskBeforeReset,
  invalidateReviewerRunsForTask,
  isOperatorClosureDisposition,
  isVerdictLessFailedGateRow,
  OPERATOR_PLANNING_LIFECYCLE_LOCK_TIMEOUT_MS,
  OPERATOR_CLOSE_REQUIRED,
  OPERATOR_CLOSURE_CLEAR_ACTION,
  planTaskColumnRestart,
  recordApprovalDestroyingRetryRefusal,
  REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX,
  RESTART_STAGE_FENCE_REASON,
  resolveTaskSymbolsForTask,
  resolveWorkflowIrForTask,
  type Task,
  type TaskStore,
} from "@fusion/core";
import { isMergeActiveStatus, isStaleMergeActiveStatus, filterContinuationHoldLedgerGates, openContinuationHoldRerunEpisode, openVerdictlessGateRerunEpisode, optionalStepRevisionResetOutcome, REVIEW_DISPATCH_BUDGET_KEY, resolveColumnResumeNode } from "@fusion/engine";
import { badRequest, conflict, notFound } from "../api-error.js";
import { withOperatorPlanningLock } from "./task-planning-lock.js";

interface RestartTaskStageEngine {
  clearTaskPauseAbortState?: (taskId: string) => void | Promise<void>;
}

type RestartTaskStageStore = TaskStore & {
  clearWorkflowRunStepInstancesAsync?: (taskId: string) => Promise<void>;
};

export interface RestartTaskStageDeps {
  store: RestartTaskStageStore;
  engine?: RestartTaskStageEngine;
  taskId: string;
  confirm?: boolean;
  onRefusal?: "throw" | "signal";
  /*
  FNXC:ColumnRestart 2026-09-17-09:16:
  FN-499: opt-in operator choice to replay the current step without discarding in-flight work. The
  planner honours it only for the WIP scope, so this relay refuses a non-implementation request
  before the publication fence is raised — no durable write may happen for a request the planner
  cannot satisfy, otherwise the operator's card would be destructively restarted against intent.
  */
  preserveWork?: boolean;
  activeMergeTaskId?: string | null;
  getActiveMergeTaskId?: () => string | null;
  staleMergingStatusMinAgeMs?: number;
}

export type RestartTaskStageResult = Task | Extract<ReturnType<typeof planTaskColumnRestart>, { kind: "refused" }>;

export function restartStageRefusalError(plan: Extract<ReturnType<typeof planTaskColumnRestart>, { kind: "refused" }>) {
  if (plan.reason === "no-entry-node-in-column") {
    const later = plan.detail?.resolvedEntryNodeColumn;
    return badRequest(later
      ? `The ${later} workflow node is later than the task's ${plan.detail?.resolvedEntryNodeColumn === later ? "current" : ""} column; this stage cannot be retried in place`
      : "This column has no workflow entry node and cannot be retried in place");
  }
  /*
  FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4):
  A refusal whose remedy is a different action is a conflict, not a malformed request: the operator's click was
  well-formed, the card's evidence is what makes it destructive. The sentence names the waiver because a Retry
  that would erase an approval while leaving the blocker standing is exactly the loop RUFU-284 / RUFU-304
  measured as hours of re-burned review cycles.
  */
  if (plan.reason === "approval-destroying-retry") {
    return conflict(plan.detail?.retryRefusal?.sentence
      ?? "Retry is refused: this restart would discard approving gate evidence while a blocker it cannot re-run survives");
  }
  return badRequest(`Retry is unavailable: ${plan.reason}`);
}

/*
FNXC:TaskRecoveryVocabulary 2026-08-28-00:38:
Retry is the operator name for this in-place stage restart. The module name and
`RESTART_STAGE_FENCE_REASON` remain stable internal/durable identifiers so already parked cards
with `restart-stage-publishing` are recognized and can safely resume publication.

FNXC:ColumnRestart 2026-08-27-23:23:
Restart publishes task state and a workflow continuation through separate durable writes, so write
ordering alone cannot prevent a dispatcher from observing stale artifacts with a new continuation,
or a discarded row through an old continuation. A durable pause is the publication fence every
existing dispatcher and merge gate already honours: W1 raises it before cancellation and W6 lowers
it only after the successor is armed. Re-read the task after W1 before disposing its runtime owner;
production reads materialize a new row, so the pre-fence validation snapshot cannot prove that the
disposer operates behind the durable fence.

A crash between those writes intentionally leaves `restart-stage-publishing` parked and visible.
No automatic sweep owns this reason; rerunning the operator action reuses the same filter and
replace primitive. PROMPT.md deletion is W4, after the durable plan patch and before arm/unfence,
so neither an unmarked plan nor a freshly replanned prompt can be removed. This route adds no new
run-audit mutation: reset/retry use task log entries and pause lifecycle records already provide
the operator audit trail.

FNXC:MergeReliability 2026-08-28-15:15:
The restart fence uses `isMergeActiveStatus` from
`packages/engine/src/merge/merge-active-status.ts` so every merge phase, including the long-running
AI review phase, shares one definition and cannot drift open. The stale-stamp bypass is unchanged:
an orphaned stamp in any phase remains retryable after the shared liveness and age proof passes.

FNXC:MergeReliability 2026-08-28-15:51:
The initial merge check is only an early refusal; a merger can claim the task before Retry raises
its durable pause. Claim the publication fence with `updateTaskAtomic` and classify the exact
lock-held snapshot with the same active/stale predicate and a fresh in-process lease read before
disposing any runtime or publishing restart artifacts. If that snapshot or lease is merge-active,
restore the prior pause fields and return the same conflict so Retry never interrupts a merger that
won the race. The ordinary `pauseTask` write still follows for admitted retries so pause lifecycle
logging and WIP/review presentation remain unchanged.
*/
/*
FNXC:PlanningLifecycleRetryBudget 2026-11-11-17:35 (RUFU-600 Step 4, reporter's step 1):
The operator's Retry used to inherit the automated lanes' 5-second acquisition budget while sitting behind
holds that are measured in tens of seconds (the reported case: a 46-second hold), so a click made while a
legitimate lane was mid-flight died as a failure rather than waiting. Retry is a human answering a button,
so it gets the operator budget — the same constant the diagnose/release surface uses — and it names itself
(`retry`) so the holder on the other end of that wait is identifiable instead of an anonymous pid. The
longer wait is paid for with a hard hold bound: a granted Retry that runs past 30s ends its own session
instead of becoming the next unbounded holder. Publication is fenced and idempotent by design (`Retry
publication parked at <step>; rerun Retry safely`), so a bounded death leaves the card parked and
re-runnable rather than half-published, which is strictly better than the freeze it replaces.
*/
const RETRY_PLANNING_LIFECYCLE_LOCK_OPTIONS = {
  holderLabel: "retry" as const,
  timeoutMs: OPERATOR_PLANNING_LIFECYCLE_LOCK_TIMEOUT_MS,
  maxHoldMs: 30_000,
};

function isLiveMergeRestart(task: Task, deps: RestartTaskStageDeps): boolean {
  const activeMergeTaskId = deps.getActiveMergeTaskId?.() ?? deps.activeMergeTaskId ?? null;
  if (activeMergeTaskId === task.id) return true;
  return isMergeActiveStatus(task.status) && !isStaleMergeActiveStatus(task, {
    activeMergeTaskId,
    minAgeMs: deps.staleMergingStatusMinAgeMs,
  });
}

export async function restartTaskStage(deps: RestartTaskStageDeps): Promise<RestartTaskStageResult> {
  const { store, engine, taskId, confirm } = deps;
  if (confirm !== true) {
    throw badRequest("Retry discards work produced in the current stage. Pass { \"confirm\": true } to proceed.");
  }

  /*
  FNXC:PlanningLockOperatorSurface 2026-11-11-17:35 (RUFU-600 Step 5, reporter's second step):
  The lane refuses with a conflict that names the holder instead of letting a planning-lock refusal travel
  to the browser as an unclassified 500. The route boundary classifies as well, because Retry can reach the
  same key through the external-block preflight and the legacy rebound before this lane is ever entered.
  */
  return withOperatorPlanningLock(store, taskId, async () => {
    let publicationStep = "validate";
    let fenced = false;
    try {
      const task = await store.getTask(taskId);
      if (!task) throw notFound(`Task ${taskId} not found`);
      /*
      FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
      A stage restart would publish a fresh continuation over a terminal-until-human park and then try
      to lower its own fence through `pauseTask(id, false)` - which the store now refuses, so the card
      would end up restarted-but-still-frozen with the fence orphaned from its mirrors. Refuse at entry
      instead: the operator door for this disposition is the Blocked-panel Retry, which clears the fence
      wholly and resumes at the retained node.
      */
      if (isOperatorClosureDisposition(task)) {
        throw conflict(`${taskId} is parked as Blocked for operator closure (${OPERATOR_CLOSE_REQUIRED}) and was not restarted. ${OPERATOR_CLOSURE_CLEAR_ACTION}`);
      }
      const ir = await resolveWorkflowIrForTask(store, task.id);
      const entryNode = resolveColumnResumeNode(ir, task.column);
      const plan = planTaskColumnRestart({ task, ir, entryNode, preserveWork: deps.preserveWork === true });
      if (plan.kind === "refused") {
        /*
        FNXC:ApprovalDestroyingRetry 2026-11-14-02:10 (RUFU-599 Step 7):
        Narrate the refusal on the card in BOTH refusal modes — thrown or signalled — because either way the
        operator's click produced no durable trace and the card still read as untouched. One shared core seam,
        deduped per gate pair inside a refresh window, so a caller that also narrates cannot double the line.
        */
        if (plan.detail?.retryRefusal) {
          await recordApprovalDestroyingRetryRefusal(store, taskId, plan.detail.retryRefusal, "dashboard-restart");
        }
        if (deps.onRefusal === "signal") return plan;
        throw restartStageRefusalError(plan);
      }
      if (deps.preserveWork === true && !plan.preservedWork) {
        throw badRequest("Retry can only preserve in-flight work while the card is being worked on");
      }
      if (isLiveMergeRestart(task, deps)) {
        throw conflict("Retry is unavailable while a merge is active");
      }

      publicationStep = "raise publication fence";
      let mergeActiveAtFence = false;
      let priorPaused: Task["paused"];
      let priorPausedReason: Task["pausedReason"];
      await store.updateTaskAtomic(taskId, (fenceSnapshot) => {
        priorPaused = fenceSnapshot.paused;
        priorPausedReason = fenceSnapshot.pausedReason;
        mergeActiveAtFence = isLiveMergeRestart(fenceSnapshot, deps);
        return {
          paused: true,
          pausedReason: RESTART_STAGE_FENCE_REASON,
        };
      });
      fenced = true;

      if (mergeActiveAtFence) {
        publicationStep = "release publication fence after merge claim";
        await store.updateTaskAtomic(taskId, (current) => {
          if (current.pausedReason !== RESTART_STAGE_FENCE_REASON) return null;
          return {
            paused: priorPaused ?? (null as unknown as Task["paused"]),
            pausedReason: priorPausedReason ?? (null as unknown as Task["pausedReason"]),
          };
        });
        fenced = false;
        throw conflict("Retry is unavailable while a merge is active");
      }

      await store.pauseTask(taskId, true, undefined, { pausedReason: RESTART_STAGE_FENCE_REASON });
      const fencedTask = await store.getTask(taskId);
      if (!fencedTask) throw notFound(`Task ${taskId} not found after fencing`);

      publicationStep = "dispose active runtime owner";
      await Promise.resolve(engine?.clearTaskPauseAbortState?.(taskId));
      await disposeTaskBeforeReset(store, fencedTask);

      publicationStep = "confirm restart target";
      const freshTask = await store.getTask(taskId);
      if (!freshTask || freshTask.column !== task.column || resolveColumnResumeNode(ir, freshTask?.column)?.id !== plan.entryNodeId) {
        await store.pauseTask(taskId, false);
        fenced = false;
        throw conflict("Retry target changed while cancellation was settling; retry safely");
      }

      publicationStep = "clear restart boundaries";
      await store.resetTerminalFailureAutoRecoveryBudget(taskId);
      await store.clearWorkflowRunStepInstancesAsync?.(taskId);
      if (plan.releaseSymbolLocks) {
        const symbols = resolveTaskSymbolsForTask(freshTask);
        if (symbols.resolvable) await store.releaseSymbolLocks?.(symbols.symbols, taskId);
      }

      publicationStep = "retire predecessor continuations";
      await store.cancelActiveWorkflowWorkItemsForTask(taskId, {
        kinds: ["task"],
        lastError: "restart-stage-fence",
      });

      publicationStep = "publish discarded stage artifacts";
      await store.updateTask(taskId, {
        ...plan.patch,
        paused: true,
        pausedReason: RESTART_STAGE_FENCE_REASON,
      });

      publicationStep = "remove superseded prompt";
      if (plan.deletePrompt) {
        const promptPath = `${store.getRootDir()}/.fusion/tasks/${taskId}/PROMPT.md`;
        await rm(promptPath, { force: true });
      }

      publicationStep = "arm workflow continuation";
      const continuationSequence = (await store.listWorkflowWorkItemsForTask(taskId)).length;
      await store.replaceActiveTaskWorkflowContinuation({
        taskId,
        nodeId: plan.entryNodeId,
        kind: "task",
        state: "runnable",
        waitReason: null,
        blockedReason: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: null,
        retryAfter: null,
        sourceColumn: freshTask.column,
        targetColumn: freshTask.column,
        continuationSequence,
        stableWorkflowRunId: `${taskId}:${ir.name}`,
        runId: `${taskId}:restart-stage:${plan.entryNodeId}:${continuationSequence}`,
        irHash: computeWorkflowIrPin(ir, plan.entryNodeId).irHash,
      });

      publicationStep = "lower publication fence";
      await store.pauseTask(taskId, false);
      fenced = false;
      const preservedWorkspaceRepositoryRecords = Object.keys(task.workspaceWorktrees ?? {}).length;
      const workMode = plan.preservedWork ? "preserved in-flight work" : "discarded in-flight work";
      await store.logEntry(taskId, `Retry requested from dashboard (${plan.scope} restart in ${task.column}, ${workMode}, discarded ${plan.discardedWorkflowStepIds.length} workflow step result(s), preserved ${preservedWorkspaceRepositoryRecords} workspace repository record(s), re-entering at ${plan.entryNodeId})`);
      /*
      FNXC:WorkflowRevisionBudget 2026-09-05-23:30:
      FN-1711: an explicit operator restart opens a NEW review episode, so the discarded gates start
      with a fresh revision budget. The budget is derived from the append-only task log, which the
      restart cannot rewrite; it appends a reset marker per discarded gate instead. Without it the
      restart re-ran the review at full model cost and the remediation was refused for a budget the
      previous episode had already spent — the card could never converge.
      */
      for (const workflowStepId of plan.discardedWorkflowStepIds) {
        await store.logEntry(
          taskId,
          `Revision budget reset for '${workflowStepId}' by operator retry`,
          optionalStepRevisionResetOutcome(workflowStepId),
        ).catch(() => undefined);
      }
      /*
      FNXC:VerdictlessRerunEpisode 2026-10-22-17:13 (measured on rtm3 2026-10-22, KUBE-190):
      The loop above resets the FN-1711 step-revision budget; it says nothing about the RUFU-217
      verdict-less re-run budget, and that is the one a crashed review gate has usually spent. Measured:
      14:48:26 operator Retry discarded the verdict-less `code-review` row, 14:48:29 wrote the revision
      reset, 14:48:54 the node really ran, 14:49:13 it died verdict-less again — and the gate could never
      be re-run by any lane again, because the three earlier strikes still stood. The operator's restart
      is the episode boundary that budget was missing, so it is recorded for the same discarded gates.
      Best-effort exactly like the marker above: a refused log write leaves the old episode's strikes
      standing, which is the pre-fix behavior rather than a new hazard.

      Scoped to the gates whose discarded row actually WAS verdict-less-failed. A restart that throws
      away an approved or in-flight gate reopens a budget that was never spent, which would both write
      noise into the card's ledger and quietly widen RUFU-449/RUFU-452's unattended bound past the
      operator action that caused it.
      */
      const verdictlessGateIds = plan.discardedWorkflowStepIds.filter((stepId) => {
        const rows = (task.workflowStepResults ?? []).filter((row) => row.workflowStepId === stepId);
        const latest = rows[rows.length - 1];
        return latest === undefined ? false : isVerdictLessFailedGateRow(latest);
      });
      await openVerdictlessGateRerunEpisode(store, taskId, verdictlessGateIds)
        .catch(() => undefined);
      /*
      FNXC:ContinuationHoldBudget 2026-11-11-09:52 (RUFU-490):
      The same operator action re-arms the SECOND hold ledger, for the same reason and with the same
      best-effort failure mode (a refused log write leaves the old episode's strikes standing, which is
      the pre-fix behavior rather than a new hazard). This retry cancelled the card's own continuations
      above, so a slot the abandoned holder was refusing is now seedable — and a spent ledger would
      refuse it anyway, which is precisely the permanent sentence a retry must be able to lift.
      Scoped by LEDGER rather than by verdict class: this route may discard a `passed` code-review row
      (an approved gate held by a zombie continuation is a thing operators restart), so the verdict-class
      filter its sibling above uses would miss the case this ledger exists for. A gate whose ledger
      holds no line is not mentioned at all, so the routine re-runs that pass through this route every
      day cost zero lines — the one line a re-arm may cost is spent only on a gate that was actually
      refused.
      */
      const holdLedgerGateIds = await filterContinuationHoldLedgerGates(store, taskId, plan.discardedWorkflowStepIds)
        .catch(() => [] as string[]);
      await openContinuationHoldRerunEpisode(store, taskId, holdLedgerGateIds)
        .catch(() => undefined);
      /*
      FNXC:ReviewDispatchBudgetEpoch 2026-11-28-12:12 (RUFU-532):
      This route already resets TWO budgets the same operator action spends (FN-1711 step revisions, RUFU-217
      verdict-less re-runs) plus the RUFU-490 continuation hold — and left the third one standing. The reviewer-run
      ledger in `project.task_reviewer_runs` is what `ReviewDispatchSweep.classifyReviewCard` counts against
      `maxAttempts`, so discarding the `code-review` row removed the evidence that the gate is owed while the
      attempts against it kept spending the budget: `parked`, zero gate rows, no dispatcher and no card-side record.
      The reasoned invalidation below is what the sweep exempts (see `isOperatorEpochClosedReviewerRun`); an
      unreasoned one would have been a no-op for the budget and is what `dispatch()` itself writes.

      Scoped to a discarded gate that IS the code-review gate, not to every discarded gate: the ledger records
      attempts at that one gate, so retiring attempts for another step would credit attempts nobody made.
      Best-effort like its three siblings — a refused write leaves the old episode's attempts standing, the pre-fix
      behavior rather than a new hazard.
      */
      if (plan.discardedWorkflowStepIds.includes(CODE_REVIEW_GROUP_ID)) {
        const epochReason = `${REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX} review restart in ${task.column} (${plan.scope})`;
        const retiredAttempts = await invalidateReviewerRunsForTask(
          store,
          taskId,
          new Date().toISOString(),
          epochReason,
        ).catch(() => 0);
        /*
        FNXC:ReviewDispatchBudgetEpoch 2026-11-28-14:08 (RUFU-532 step 2):
        Retiring the attempts is only half of what the operator asked for. The sweep grants ONE automatic epoch
        close per review episode, counted from this card's History under `REVIEW_DISPATCH_BUDGET_KEY`; without the
        reset marker below, a card that had already used its automatic chance would come back from Retry with the
        evidence gone and the automatic exit spent — dispatchable only because Retry itself closed the epoch, and
        the next verdict-less wave would park it again with nothing left to re-arm.

        The marker rides the OUTCOME argument of its own entry, alone: `resetIndexFor` reads only the FIRST reset
        marker in an outcome and compares only that line, so a second marker concatenated into an entry already
        carrying another key's marker is permanently unreadable — it lands, looks right on the card, re-arms
        nothing. Written whether or not anything was retired: "retry" means the automatic budget is re-armed too.
        */
        await store.logEntry(
          taskId,
          `Reviewer dispatch budget reset for '${CODE_REVIEW_GROUP_ID}' by operator retry (${retiredAttempts} attempt(s) retired as evidence of the discarded review)`,
          optionalStepRevisionResetOutcome(REVIEW_DISPATCH_BUDGET_KEY),
        ).catch(() => undefined);
      }
      const updated = await store.getTask(taskId);
      if (!updated) throw notFound(`Task ${taskId} not found after retry`);
      return updated;
    } catch (error) {
      if (fenced) {
        await store.logEntry(taskId, `Retry publication parked at ${publicationStep}; rerun Retry safely`).catch(() => undefined);
        if (error instanceof Error && ("status" in error)) throw error;
        throw conflict(`Retry paused at ${publicationStep}; the card is parked with ${RESTART_STAGE_FENCE_REASON} and can be retried safely`);
      }
      throw error;
    }
  }, RETRY_PLANNING_LIFECYCLE_LOCK_OPTIONS);
}
