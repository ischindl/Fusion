/**
 * merge-queue-ops operations.
 *
 * FNXC:StoreModularization 2026-06-25-00:00:
 * Extracted from the monolithic packages/core/src/store.ts as a pure
 * behavior-preserving refactor. Each function receives the TaskStore
 * instance as its first parameter and performs byte-identical work.
 */
import {TaskStore, storeLog} from "../store.js";
import {existsSync} from "node:fs";
import type {Task, MergeResult, MergeQueueEntry, MergeQueueAcquireOptions} from "../types.js";
import {assertNotWorkspaceTaskMerge} from "../types.js";
import "../builtin-traits.js";
import {getTaskMergeBlocker, isPreMergeStepsNotRunBlocker, PreMergeStepsNotRunError, resolveTaskMergeTarget} from "../merge/task-merge.js";
import {deriveRequiredPreMergeStepIds, resolvePreMergeGateForTask} from "../merge/required-pre-merge-steps.js";
import {resolveTaskLifecycleColumns} from "../workflows/workflow-lifecycle-traits.js";
import {__setTaskActivityLogLimitsForTesting} from "../task-store/comments.js";
import {assertSafeGitBranchName, assertSafeAbsolutePath} from "../task-store/shell-safety.js";
import {isFusionDeletableBranch} from "../branch/branch-assignment.js";
import {acquireMergeQueueLease as acquireMergeQueueLeaseAsync} from "../task-store/async/async-merge-coordination.js";
import {appendTaskStepReport} from "../workflows/task-step-reports.js";
import {buildStepLedgerReopenLog, evaluateStepLedgerSeal, STEP_LEDGER_REFUSAL_MARKER_PREFIX} from "./step-ledger-seal.js";
import {validateStepDependencies, auditStoredStepListIntegrity, stepIntegrityDriftWarning} from "../tasks/step-parsers.js";
import {copyPromptSteps, shouldWarnPromptParseFailure} from "./task-artifacts-ops.js";
import {measureDefaultBranchLandingProofWithRunner, createArgvGitLandingRunner} from "../merge/default-branch-landing-proof-probe.js";
import {describeDefaultBranchLandingRefusal, LANDING_PROOF_UNPROVEN_ERROR_PREFIX} from "../merge/default-branch-landing-proof.js";
import {resolveTaskLandingPrVehicleOpen} from "../merge/landing-pr-vehicle.js";

export type StepStartDisposition = "started" | "resumed" | "blocked" | "terminal";

export interface StepStartResult {
  task: Task;
  accepted: boolean;
  disposition: StepStartDisposition;
  blockingStepIndex?: number;
}

/**
 * Step state is written from more places than an agent's explicit
 * `fn_task_update` call: workflow projection, review auto-approval, restart
 * reconciliation, and self-healing all use the same store mutation. Keep the
 * baseline task-chat narration here so those legitimate transitions cannot be
 * invisible just because they took a different execution path.
 */
function proactiveStepStatusMessage(
  stepIndex: number,
  stepName: string,
  previousStatus: import("../types.js").StepStatus,
  status: import("../types.js").StepStatus,
): string | null {
  if (previousStatus === status) return null;
  // FNXC:ProactiveChatStatus 2026-07-23-10:30:
  // Chat narration must display 1-based step numbers to match the task card's "N/M steps"
  // counting; stepIndex stays 0-based in the store/tool contract (see proactive-status.ts).
  const display = stepIndex + 1;
  const label = stepName.trim() || `Step ${display}`;
  switch (status) {
    case "in-progress":
      return `Starting Step ${display}: ${label}`;
    case "done":
      return `Step ${display} finished — ${label}.`;
    case "skipped":
      return `Step ${display} was skipped — ${label}.`;
    case "pending":
      return `Step ${display} was returned to pending — ${label}.`;
  }
}

async function appendProactiveStepStatus(store: TaskStore, taskId: string, message: string | null): Promise<void> {
  if (!message) return;
  if ((await store.getSettingsFast()).proactiveTaskChatEnabled !== true) return;
  // The task mutation is authoritative. Chat narration is an observational,
  // best-effort companion and must never make a lifecycle transition fail.
  await store.appendAgentLog(taskId, message, "status", undefined, "executor");
}

async function mutateStepImpl(store: TaskStore, id: string, stepIndex: number, status: import("../types.js").StepStatus, options?: { source?: "graph"; summary?: string; operatorOverride?: boolean },): Promise<{ task: Task; startResult?: Omit<StepStartResult, "task"> }> {
    // FNXC:WorkflowStepOrdering 2026-07-20-20:05:
    // Step-inversion projection discipline (U6/KTD-7). A `source: "graph"` write
    // is the workflow-graph executor projecting a foreach instance's lifecycle
    // (in-progress / done / pending) onto Task.steps[] with EXPLICIT indices. Three
    // behaviors diverge from a legacy write with no explicit dependency metadata:
    //   (a) the out-of-order start/completion guard uses DEPENDENCY order (an
    //       in-progress or done write is legal when every dependsOn step —
    //       default: the immediately-preceding step — is done/skipped, KTD-11).
    //       Explicit dependsOn metadata is
    //       authoritative for every writer, not only graph-tagged writes;
    //   (b) a guard that DOES suppress a graph write logs an audit warning loudly
    //       (legacy stays silent — a graph suppression is a projection bug);
    //   (c) the auto-reinit-from-PROMPT.md path is bypassed (the graph pinned the
    //       step count at foreach expansion; re-parsing here would desync, KTD-3).
    const graphSource = options?.source === "graph";
    return store.withTaskLock(id, async () => {
      const dir = store.taskDir(id);
      const task = await store.readTaskJson(dir);

      // Auto-initialize steps from PROMPT.md if empty. Bypassed for graph-source
      // writes (U6/KTD-3): the graph owns explicit indices pinned at expansion.
      // FNXC:TaskDetailPromptResilience 2026-07-10-15:00 (merge port from main):
      // step auto-init is best-effort — an unreadable PROMPT.md must not fail
      // updateStep; proceed with the persisted (empty) steps.
      //
      // FNXC:ListReadPromptParseCache 2026-11-09-11:28 (RUFU-495 residual pass): two invariants sit here.
      // (1) COPY BEFORE MUTATING: this block assigns the parse result onto `task.steps` and the function
      //     later writes `task.steps[stepIndex].status = status` IN PLACE, so the array assigned here must
      //     be owned by this call. `parseStepsFromPrompt` already hands out a defensive copy; the explicit
      //     `copyPromptSteps` at the call site names that rule where the mutation happens, so a future
      //     change to the memo cannot silently turn this write into a write-back on shared cache state.
      // (2) ONE REPORT PER CARD PER PROCESS: this warning used to be the only ungated one, so a card
      //     already explained by a list read could be re-announced from here every few seconds.
      let promptStepsUnavailable: string | undefined;
      if (task.steps.length === 0 && !graphSource) {
        try {
          task.steps = copyPromptSteps(await store.parseStepsFromPrompt(id));
        } catch (err) {
          // Remember WHY steps couldn't be resolved so the range check below
          // attributes the failure to the unreadable PROMPT.md rather than a
          // misleading "0 steps".
          promptStepsUnavailable = err instanceof Error ? err.message : String(err);
          const detail = `failed to auto-init steps from PROMPT.md for ${id}: ${promptStepsUnavailable}`;
          if (shouldWarnPromptParseFailure(store, id, detail)) storeLog.warn(`[task-detail] ${detail}`);
        }
      }

      // FNXC:StepDependencyValidation 2026-10-01-01:59: Direct and raced writes must not
      // treat malformed persisted dependency metadata as a sequential fallback.
      try {
        validateStepDependencies(task.steps);
      } catch (error) {
        const diagnostic = error instanceof Error ? error.message : String(error);
        const timestamp = new Date().toISOString();
        task.log ??= [];
        task.log.push({ timestamp, action: `[integrity-error] invalid step dependencies: ${diagnostic}` });
        await store.atomicWriteTaskJson(dir, task);
        if (store.isWatching) store.taskCache.set(id, { ...task });
        store.emit("task:updated", task);
        return { task, startResult: { accepted: false, disposition: "terminal" as const } };
      }

      // Initialize log array if missing (for legacy tasks)
      if (!task.log) {
        task.log = [];
      }

      /*
      FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
      The step-lifecycle persist surface read-modify-writes the WHOLE task, so it is exactly where a
      whole-list validator would have frozen the 59 measured drifted cards mid-progress: a status
      transition changes neither `name` nor `remediation`/`replay`, so the delta this write introduces is
      always empty and the write stays accepted. What the seam owes the operator instead is visibility —
      one deduplicated warning naming the rows the stored list carries — because the invariant
      (`steps = PROMPT.md headings + remediation rows + marked replay occurrences`) is otherwise only
      countable by running the audit by hand.
      */
      const stepIntegrity = auditStoredStepListIntegrity(task.steps);
      if (stepIntegrity.tolerated.length > 0) {
        const driftAction = stepIntegrityDriftWarning(stepIntegrity.tolerated);
        if (!task.log.some((entry) => entry.action === driftAction)) {
          task.log.push({ timestamp: new Date().toISOString(), action: driftAction });
        }
      }

      if (stepIndex < 0 || stepIndex >= task.steps.length) {
        // FNXC:TaskDetailPromptResilience 2026-07-10-16:30 (merge port from main):
        // when the range failure is caused by an unreadable PROMPT.md (not a
        // genuinely stepless task), surface the real cause.
        if (promptStepsUnavailable !== undefined && task.steps.length === 0) {
          throw new Error(
            `Cannot update step ${stepIndex} for ${id}: its steps are defined in PROMPT.md, which could not be read (${promptStepsUnavailable}).`,
          );
        }
        throw new Error(
          `Step ${stepIndex} out of range (task has ${task.steps.length} steps)`,
        );
      }

      // Guard against agents (or stale tool calls) regressing completed work
      // by re-marking a done/skipped step as "in-progress". Overwriting the
      // step status would silently undo progress, and the currentStep
      // rewind below would discard the task's place in the plan.
      const currentStatus = task.steps[stepIndex].status;
      const isTransition = status !== currentStatus;
      if (
        status === "in-progress" &&
        (currentStatus === "done" || currentStatus === "skipped")
      ) {
        const ts = new Date().toISOString();
        task.updatedAt = ts;
        task.log.push({
          timestamp: ts,
          action: `Ignored ${currentStatus}→in-progress regression for step ${stepIndex} (${task.steps[stepIndex].name})`,
        });
        await store.atomicWriteTaskJson(dir, task);
        if (store.isWatching) store.taskCache.set(id, { ...task });
        store.emit("task:updated", task);
        return {
          task,
          startResult: {
            accepted: false,
            disposition: "terminal",
          },
        };
      }

      if (status === "done" || status === "in-progress") {
        // The set of predecessor steps that must be done/skipped before this step
        // may start or finish. Explicit dependency metadata is authoritative
        // regardless of which execution surface performs the write: parallel
        // step sessions and graph foreach instances share the same Task.steps[]
        // contract. When metadata is absent, legacy callers retain strict index
        // order while a graph-source write defaults to the immediately preceding
        // step (KTD-11).
        const explicitDependencies = task.steps[stepIndex]?.dependsOn;
        const hasExplicitDependencies = Array.isArray(explicitDependencies);
        const validExplicitDependencies =
          hasExplicitDependencies &&
          explicitDependencies.every(
            (dependency) =>
              Number.isInteger(dependency) &&
              dependency >= 0 &&
              dependency < stepIndex,
          );
        const dependencyOrdered =
          validExplicitDependencies || (!hasExplicitDependencies && graphSource);

        if (hasExplicitDependencies && !validExplicitDependencies) {
          const ts = new Date().toISOString();
          task.log.push({
            timestamp: ts,
            action:
              `[integrity-warning] invalid dependsOn metadata for step ${stepIndex} ` +
              `(${task.steps[stepIndex].name}); using strict index-order completion guard`,
          });
        }
        let blockingIndex = -1;
        let blockingStatus: import("../types.js").StepStatus | undefined;
        if (dependencyOrdered) {
          const depIndices =
            validExplicitDependencies
              ? explicitDependencies!
              : stepIndex > 0
              ? [stepIndex - 1]
              : [];
          for (const i of depIndices) {
            const priorStatus = task.steps[i]?.status;
            if (priorStatus === "pending" || priorStatus === "in-progress") {
              blockingIndex = i;
              blockingStatus = priorStatus;
              break;
            }
          }
        } else {
          for (let i = 0; i < stepIndex; i++) {
            const priorStatus = task.steps[i].status;
            if (priorStatus === "pending" || priorStatus === "in-progress") {
              blockingIndex = i;
              blockingStatus = priorStatus;
              break;
            }
          }
        }
        if (blockingIndex !== -1) {
          const ts = new Date().toISOString();
          task.updatedAt = ts;
          const kind = dependencyOrdered ? "dependency-order" : "out-of-order";
          task.log.push({
            timestamp: ts,
            action:
              `Ignored ${kind} ${status} for step ${stepIndex} (${task.steps[stepIndex].name}) — ` +
              `${dependencyOrdered ? "dependency" : "earlier"} step ${blockingIndex} (${task.steps[blockingIndex].name}) is still ${blockingStatus}`,
          });
          // Graph-source suppression is a projection bug — surface it loudly in
          // the activity log (U6) rather than the legacy silent ignore.
          if (graphSource) {
            task.log.push({
              timestamp: ts,
              action:
                `[integrity-warning] graph-source updateStep suppressed: step ${stepIndex} ` +
                `(${task.steps[stepIndex].name}) → ${status} blocked by unmet dependency ` +
                `step ${blockingIndex} (${blockingStatus})`,
            });
          }
          await store.atomicWriteTaskJson(dir, task);
          if (store.isWatching) store.taskCache.set(id, { ...task });
          store.emit("task:updated", task);
          return {
            task,
            ...(status === "in-progress"
              ? {
                  startResult: {
                    accepted: false,
                    disposition: "blocked" as const,
                    blockingStepIndex: blockingIndex,
                  },
                }
              : {}),
          };
        }
      }

      const ledgerSeal = isTransition ? evaluateStepLedgerSeal(task.log) : { sealed: false };
      const admittedPostCompletionStart = currentStatus === "pending" && status === "in-progress";
      /*
      FNXC:StepLedgerIntegrity 2026-09-01-02:31:
      The completion seal prevents a FINISHED session from rewriting progress it already recorded;
      starting work that the durable ledger still shows as pending is implementation re-entry, not
      time travel. FN-272 measured the opposite at 2026-09-01T01:31:14: `steps#8:step-execute`
      rejected the pending Fix step before `runTaskStep` invoked its body, failed the whole foreach
      region, and routed the card away from the success edge that returns it to review. Admit only
      pending-to-in-progress here; stale pending-to-done and in-progress-to-done projections remain
      sealed, as does the earlier completed-step regression guard.
      */
      if (
        isTransition
        && status !== "pending"
        && !admittedPostCompletionStart
        && !options?.operatorOverride
        && ledgerSeal.sealed
      ) {
        const ts = new Date().toISOString();
        const stepName = task.steps[stepIndex].name;
        task.updatedAt = ts;
        task.log.push({
          timestamp: ts,
          action:
            `${STEP_LEDGER_REFUSAL_MARKER_PREFIX} ${status} for step ${stepIndex} (${stepName}) — ` +
            `implementation ended at "${ledgerSeal.markerAction}" and no new implementation session has started`,
        });
        if (graphSource) {
          task.log.push({
            timestamp: ts,
            action:
              `[integrity-warning] graph-source updateStep suppressed: step ${stepIndex} ` +
              `(${stepName}) → ${status} arrived after completion`,
          });
        }
        await store.atomicWriteTaskJson(dir, task);
        if (store.isWatching) store.taskCache.set(id, { ...task });
        store.emit("task:updated", task);
        return {
          task,
          ...(status === "in-progress"
            ? {
                startResult: {
                  accepted: false,
                  disposition: "terminal" as const,
                },
              }
            : {}),
        };
      }

      const reopenAfterCompletion = isTransition && ledgerSeal.sealed
        ? status === "pending"
          ? "pending"
          : options?.operatorOverride
            ? "operator"
            : admittedPostCompletionStart
              ? "start"
              : undefined
        : undefined;
      if (reopenAfterCompletion) {
        const stepName = task.steps[stepIndex].name;
        const reason = reopenAfterCompletion === "pending"
          ? `step ${stepIndex} (${stepName}) returned to pending after completion`
          : reopenAfterCompletion === "operator"
            ? `step ${stepIndex} (${stepName}) edited by operator after completion`
            : `step ${stepIndex} (${stepName}) started after completion`;
        task.log = buildStepLedgerReopenLog(task.log, reason) ?? task.log;
      }

      /*
      FNXC:StepLedgerIntegrity 2026-08-29-06:46:
      The task timeline must describe state transitions, never repeated writes. On mono-025, the
      graph step-runner start projection recorded the initial Preflight start, the implementation
      StepSessionExecutor onStepStart re-wrote that same status, and its fire-and-forget
      onStepComplete could write done after `Task marked done by agent`. A sealed completion window
      refuses stale engine transitions; pending resets, explicit operator edits, and starting a step
      still recorded pending append a reopen marker first, so genuine re-entry remains possible
      without time-traveling the ledger.
      */
      task.steps[stepIndex].status = status;
      task.updatedAt = new Date().toISOString();

      /*
      FNXC:TaskHistory 2026-08-28-02:23:
      The locked updateStep seam is the sole ledger writer: updateTask cannot rewrite implementation history. Suppressed regression and dependency-order writes return above this point, so they cannot manufacture reports for transitions that never landed.
      */
      if (status === "done" && options?.summary?.trim()) {
        task.stepReports = appendTaskStepReport(task.stepReports, {
          stepIndex,
          stepName: task.steps[stepIndex].name,
          summary: options.summary,
          recordedAt: task.updatedAt,
        });
      }

      // Recompute from the full list: an out-of-index parallel step may have
      // moved currentStep ahead of an earlier unfinished dependency branch.
      if (status === "done") {
        const firstUnfinished = task.steps.findIndex(
          (step) => step.status !== "done" && step.status !== "skipped",
        );
        task.currentStep = firstUnfinished === -1 ? task.steps.length : firstUnfinished;
      } else if (status === "in-progress") {
        task.currentStep = stepIndex;
      }

      /*
      FNXC:SelfHealing 2026-06-21-12:45:
      Forward progress clears the stuck-kill streak. stuckKillCount is otherwise a lifetime
      counter — incremented by self-healing on each stuck-kill (checkStuckBudget) and reset
      ONLY by a manual retry (manual-retry-reset) — so a long task that genuinely advances
      between intermittent stalls could still be terminalized by accumulation toward
      maxStuckKills (default 6). Resetting when a step reaches a terminal forward status
      (done/skipped) makes only CONSECUTIVE stalls count toward the budget. This does NOT
      rescue a task wedged re-running the same failing step (no step completes between those
      kills, so the streak keeps climbing and the task still terminalizes as designed); it
      bounds the budget to consecutive no-progress stalls. Complements the FN-5048
      verification-fan-out cap that keeps verification from being slow in the first place.
      */
      if ((status === "done" || status === "skipped") && (task.stuckKillCount ?? 0) > 0) {
        task.stuckKillCount = undefined;
        if (isTransition) {
          task.log.push({
            timestamp: task.updatedAt,
            action: `Reset stuck-kill streak (forward progress: step ${stepIndex} (${task.steps[stepIndex].name}) → ${status})`,
          });
        }
      }

      if (isTransition) {
        task.log.push({
          timestamp: task.updatedAt,
          action: `Step ${stepIndex} (${task.steps[stepIndex].name}) → ${status}`,
        });
      }

      await store.atomicWriteTaskJson(dir, task);
      if (store.isWatching) store.taskCache.set(id, { ...task });

      store.emit("task:updated", task);
      await appendProactiveStepStatus(
        store,
        id,
        proactiveStepStatusMessage(stepIndex, task.steps[stepIndex].name, currentStatus, status),
      ).catch(() => undefined);
      return {
        task,
        ...(status === "in-progress"
          ? {
              startResult: {
                accepted: true,
                disposition: currentStatus === "in-progress" ? "resumed" as const : "started" as const,
              },
            }
          : {}),
      };
    });
}

export async function updateStepImpl(store: TaskStore, id: string, stepIndex: number, status: import("../types.js").StepStatus, options?: { source?: "graph"; summary?: string; operatorOverride?: boolean },): Promise<Task> {
  return (await mutateStepImpl(store, id, stepIndex, status, options)).task;
}

/*
FNXC:StepLifecycle 2026-07-22-10:30:
Execution must distinguish a dependency-blocked projection from a valid restart resume even when both return a task whose target step is already in-progress. Keep that verdict inside the same task lock as the dependency check; a caller-side pre-read would race and duplicate ordering policy.
*/
export async function startStepImpl(store: TaskStore, id: string, stepIndex: number, options?: { source?: "graph" },): Promise<StepStartResult> {
  const result = await mutateStepImpl(store, id, stepIndex, "in-progress", options);
  return {
    task: result.task,
    ...(result.startResult ?? {
      accepted: false,
      disposition: "terminal" as const,
    }),
  };
}

export async function acquireMergeQueueLeaseImpl(store: TaskStore, workerId: string, opts: MergeQueueAcquireOptions): Promise<MergeQueueEntry | null> {
        const layer = store.asyncLayer!;
    return acquireMergeQueueLeaseAsync(layer, workerId, opts);
}

export async function mergeTaskImpl(store: TaskStore, id: string): Promise<MergeResult> {
    return store.withTaskLock(id, async () => {
      const dir = store.taskDir(id);
      const task = await store.readTaskJson(dir);
      // FNXC:Workspace 2026-08-15-04:54:
      // `landWorkspaceTask` owns workspace-mode per-repository land. Keep this
      // single-repository merge door guard as defense-in-depth so a misrouted task
      // fails before git runs against the non-git workspace root. See the predicate's
      // FNXC:Workspace note in @fusion/core types.
      assertNotWorkspaceTaskMerge(task);
      const branch = task.branch || `fusion/${id.toLowerCase()}`;
      // Branch is derived from the task id (already validated at create time),
      // but assert as defense-in-depth against future id-format changes.
      assertSafeGitBranchName(branch);

      /*
      FNXC:WorkflowResolvedColumns 2026-07-31-15:30:
      THE GUARD MUST AGREE WITH THE WRITER. `moveToDoneImpl` short-circuits on
      `task.column === completeColumn`, resolved from the task's own workflow; this guard asked the
      same question with the `done` literal. On a renamed board they DISAGREED — the guard said "not
      finished" for a card already resting in the board's completion lane, so the merge path ran
      again against a branch that was already landed and deleted.

      Same resolution, same shape (a single first-match column, not membership), because the point is
      that these two answers cannot differ. A workflow declaring no complete lane resolves to
      `undefined`, which matches no column — the finaliser below refuses such a board explicitly.
      */
      const alreadyCompleteColumn = (await resolveTaskLifecycleColumns(store, id))?.complete ?? "done";
      if (task.column === alreadyCompleteColumn) {
        const result: MergeResult = {
          task,
          branch,
          merged: false,
          worktreeRemoved: false,
          branchDeleted: false,
        };

        const worktreePath = task.worktree;
        const changed = store.clearDoneTransientFields(task);

        if (worktreePath && existsSync(worktreePath)) {
          assertSafeAbsolutePath(worktreePath);
          // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): worktree path is stored data;
          // argv keeps it one inert element instead of a shell-interpolated string.
          const removeWorktree = await store.runGitArgvCommand(["worktree", "remove", worktreePath, "--force"], 120_000);
          if (removeWorktree.exitCode === 0) {
            result.worktreeRemoved = true;
          }
        }

        if (isFusionDeletableBranch(task, branch)) {
          const deleteBranch = await store.runGitArgvCommand(["branch", "-d", branch]);
          if (deleteBranch.exitCode === 0) {
            result.branchDeleted = true;
          } else {
            const forceDeleteBranch = await store.runGitArgvCommand(["branch", "-D", branch]);
            if (forceDeleteBranch.exitCode === 0) {
              result.branchDeleted = true;
            }
          }
        }

        if (changed) {
          task.updatedAt = new Date().toISOString();
          await store.atomicWriteTaskJson(dir, task);
          if (store.isWatching) store.taskCache.set(id, { ...task });
          store.emit("task:updated", task);
        }

        result.task = task;
        return result;
      }

      /*
      FNXC:PreMergeGateResolution 2026-08-23-07:58:
      Queue admission resolves the selected workflow with provenance. A selected workflow that
      falls back to the builtin graph is not evidence about its review lanes, so it defers rather
      than silently using the legacy result-only gate. An absent selection still uses builtin:coding.
      */
      let mergeGate;
      try {
        mergeGate = await resolvePreMergeGateForTask(store, id, task.enabledWorkflowSteps, task);
      } catch {
        throw new Error(`Cannot merge ${id}: merge gate could not resolve the task workflow`);
      }
      if (mergeGate.provenance === "default" && !mergeGate.selectionAbsent) {
        throw new Error(`Cannot merge ${id}: merge gate could not resolve the task workflow`);
      }
      const mergeBlocker = getTaskMergeBlocker(task, {
        reviewColumns: mergeGate.reviewColumns.size > 0 ? mergeGate.reviewColumns : new Set(["in-review"]),
        requiredPreMergeStepIds: deriveRequiredPreMergeStepIds(mergeGate),
      });
      if (mergeBlocker) {
        /* FNXC:RequiredPreMergeSteps 2026-08-22-22:40: an unrun enabled gate is a deferral (typed), not a failure. */
        if (isPreMergeStepsNotRunBlocker(mergeBlocker)) throw new PreMergeStepsNotRunError(id);
        throw new Error(`Cannot merge ${id}: ${mergeBlocker}`);
      }

      const worktreePath = task.worktree;
      const result: MergeResult = {
        task,
        branch,
        merged: false,
        worktreeRemoved: false,
        branchDeleted: false,
      };

      const settings = await store.getSettings();
      const normalizedIntegrationBranch =
        typeof settings.integrationBranch === "string" ? settings.integrationBranch.trim() : "";
      const normalizedBaseBranch = typeof settings.baseBranch === "string" ? settings.baseBranch.trim() : "";
      let projectDefaultBranch =
        normalizedIntegrationBranch.length > 0
          ? normalizedIntegrationBranch
          : normalizedBaseBranch.length > 0
            ? normalizedBaseBranch
            : "";
      if (!projectDefaultBranch) {
        const originHead = await store.runGitCommand("git symbolic-ref --short refs/remotes/origin/HEAD", 5_000);
        if (originHead.exitCode === 0) {
          projectDefaultBranch = originHead.stdout
            .trim()
            .replace(/^refs\/heads\//, "")
            .replace(/^refs\/remotes\/origin\//, "")
            .replace(/^origin\//, "");
        }
      }
      const mergeTarget = resolveTaskMergeTarget(task, {
        projectDefaultBranch: projectDefaultBranch || undefined,
      });

      /*
      FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077):
      The merge TARGET is the one value at this door whose shape does not originate
      inside this function — it comes from task.baseBranch / branch context / project
      settings via resolveTaskMergeTarget. The card's own branch is name-checked above;
      the target was not, so an operator-configured baseBranch with shell metacharacters
      used to reach `git checkout` as shell code. Name-check it at the door (the resolver
      stays pure): legitimate refnames (main, release/9.9, fusion/<id>) all pass, and a
      configured value with metacharacters is now refused by name before any git runs.
      */
      assertSafeGitBranchName(mergeTarget.branch);

      // 1. Check the branch exists
      const verifyBranch = await store.runGitArgvCommand(["rev-parse", "--verify", branch]);
      if (verifyBranch.exitCode !== 0) {
        // No branch — might have been manually merged. Just move to done.
        result.error = `Branch '${branch}' not found — moving to done without merge`;
        task.mergeDetails = {
          mergedAt: new Date().toISOString(),
          mergeConfirmed: false,
          prNumber: task.prInfo?.number,
          mergeTargetBranch: mergeTarget.branch,
          mergeTargetSource: mergeTarget.source,
        };
        await store.moveToDone(task, dir);
        /*
        FNXC:WorkflowResolvedColumns 2026-07-31-15:30:
        `moveToDone` already WROTE the resolved completion column onto this object
        (`task.column = completeColumn` in `moveToDoneImpl`). The `column: "done"` override put the
        literal back, so every `task:merged` listener — GitHub tracking, the auto-merge handoff —
        was told the card landed in `done` while the persisted row said `shipped`.

        Nothing to resolve here: read back what the writer set. A second resolution would be a second
        chance to disagree with it.
        */
        result.task = { ...task };
        store.emit("task:merged", result);
        return result;
      }

      const checkoutTarget = await store.runGitArgvCommand(["checkout", mergeTarget.branch], 120_000);
      if (checkoutTarget.exitCode !== 0) {
        throw new Error(`Unable to checkout merge target branch '${mergeTarget.branch}' for ${id}`);
      }

      // 2. Merge the branch
      const mergeCommitMessage = `feat(${id}): merge ${branch}`;
      const merge = await store.runGitArgvCommand(["merge", "--squash", branch], 120_000);
      // A single -m argv element also fixes the old shell form's inability to carry a `"` in the message.
      const commit = merge.exitCode === 0
        ? await store.runGitArgvCommand(["commit", "--no-edit", "-m", mergeCommitMessage], 120_000)
        : merge;

      if (merge.exitCode === 0 && commit.exitCode === 0) {
        result.merged = true;
        const mergeDetails = await store.collectMergeDetails(id, branch, task, mergeCommitMessage, mergeTarget);
        task.mergeDetails = mergeDetails;
        if (mergeDetails.landedFiles && mergeDetails.landedFiles.length > 0) {
          task.modifiedFiles = mergeDetails.landedFiles;
        }
        Object.assign(result, mergeDetails);

        /*
        FNXC:DefaultBranchLandingProof 2026-11-05-16:44 (RUFU-702):
        Ask the default branch before this door claims delivery. This queue path is the third landing
        authority (dashboard manual merge, `fn task merge`, `finalizeAlreadyReviewedTask`, self-healing) and
        until now it wrote `mergeDetails` after a squash it had just performed and moved the card to its
        completion lane having checked only that the merge command exited 0 — while the target it merged
        INTO came from `resolveTaskMergeTarget`, the same resolver that offered RUFU-294's lane
        `fusion/rufu-293` as an integration branch. So the check is against the RESOLVED project default
        computed above, never against `mergeTarget.branch`.

        Placement is load-bearing: it runs BEFORE worktree removal and branch deletion, so a refusal cannot
        destroy the tree it is refusing about, and before the completion move, so the card keeps its review
        lane. A refusal is a WAIT — the row error carries the shared machine-matchable prefix and no status
        is written; only a positive refusal stops, while an unreadable repository proceeds on today's rules
        rather than wedging every card a bare or mid-rebase checkout hosts.
        */
        const landingTruth = await measureDefaultBranchLandingProofWithRunner({
          /*
          FNXC:DefaultBranchLandingProof 2026-11-17-20:23 (RUFU-702, code-review P0):
          This call site used to hand the probe a shell string — `git ${args.map(a => `"${a}"`).join(" ")}` into
          `store.runGitCommand`, which spawns with `shell: true`. Double quotes do not stop a POSIX shell from
          expanding `$(…)`/`$VAR` inside them, and one of those argv elements is a path read back from
          `git show --name-only` on the commit this lane just made, so a committed filename carried code into
          the project checkout. It now injects the same argv-only runner the engine lanes use, so no landing
          lane executes a shell at all.
          */
          runGit: createArgvGitLandingRunner({ cwd: store.rootDir }),
          integrationBranch: projectDefaultBranch || "main",
          recordedSha: mergeDetails.commitSha ?? null,
          landedBranchTipSha: mergeDetails.landedBranchTipSha ?? null,
          mergeTargetBranch: mergeDetails.mergeTargetBranch ?? null,
          mergeTargetSource: mergeDetails.mergeTargetSource ?? null,
          prNumber: mergeDetails.prNumber ?? null,
          // Reachable now (code-review P1): an open PR entity is the sanctioned landing vehicle, so the door
          // must know whether it is watching a direct merge or a hosted one. Resolved through the ONE
          // predicate the engine's finalize door uses — a card whose PR-backed status differed by lane would
          // be the same two-oracles defect this card exists to remove.
          prStateOpen: await resolveTaskLandingPrVehicleOpen(
            store,
            task,
            mergeDetails.mergeTargetSource ?? null,
            mergeDetails.prNumber ?? null,
          ),
          noOpVerified: mergeDetails.noOpVerifiedShortCircuit === true,
          reportsNoOp: mergeDetails.noOpMerge === true,
        });
        if (landingTruth.verdict.disposition === "refused") {
          const refusal = describeDefaultBranchLandingRefusal(landingTruth.verdict, {
            taskId: id,
            integrationBranch: landingTruth.integrationBranch,
            recordedSha: mergeDetails.commitSha ?? null,
          });
          task.error = `${LANDING_PROOF_UNPROVEN_ERROR_PREFIX} ${refusal}`;
          task.updatedAt = new Date().toISOString();
          await store.atomicWriteTaskJson(dir, task);
          if (store.isWatching) store.taskCache.set(id, { ...task });
          store.emit("task:updated", task);
          await store.logEntry?.(id, `[merge-runner] REFUSED (${landingTruth.verdict.refusalCode}) integration=${landingTruth.integrationBranch} — ${refusal}`);
          result.error = `${LANDING_PROOF_UNPROVEN_ERROR_PREFIX} ${refusal}`;
          result.landingUnproven = {
            refusalCode: landingTruth.verdict.refusalCode,
            integrationBranch: landingTruth.integrationBranch,
            integrationRefReadable: landingTruth.integrationRefReadable,
            // True by construction: this refusal returns before step 3 (worktree removal) and step 4
            // (branch deletion) ever run, so nothing this verdict concerns was destroyed.
            worktreePathPreserved: true,
            refusalRecorded: true,
          };
          store.emit("task:merged", result);
          return result;
        }
      } else {
        // Squash conflict — reset and report
        await store.runGitCommand("git reset --merge");
        throw new Error(
          `Merge conflict merging '${branch}'. Resolve manually:\n` +
            `  cd ${store.rootDir}\n` +
            `  git merge --squash ${branch}\n` +
            `  # resolve conflicts, then: fn task move ${id} done`,
        );
      }

      // 3. Remove worktree
      if (worktreePath && existsSync(worktreePath)) {
        assertSafeAbsolutePath(worktreePath);
        // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): argv seam, same decision contract as the shell form.
        const removeWorktree = await store.runGitArgvCommand(["worktree", "remove", worktreePath, "--force"], 120_000);
        if (removeWorktree.exitCode === 0) {
          result.worktreeRemoved = true;
        }
      }

      // 4. Delete the branch
      if (isFusionDeletableBranch(task, branch)) {
        const deleteBranch = await store.runGitArgvCommand(["branch", "-d", branch]);
        if (deleteBranch.exitCode === 0) {
          result.branchDeleted = true;
        } else {
          // Branch might not be fully merged in some edge cases; try force.
          const forceDeleteBranch = await store.runGitArgvCommand(["branch", "-D", branch]);
          if (forceDeleteBranch.exitCode === 0) {
            result.branchDeleted = true;
          }
        }
      }

      // 5. Move task to done
      await store.moveToDone(task, dir);
      /* FNXC:WorkflowResolvedColumns 2026-07-31-15:30: read back what `moveToDone` wrote — see the
         same override on the no-branch path above. */
      result.task = { ...task };

      store.emit("task:merged", result);
      return result;
    });
  }
