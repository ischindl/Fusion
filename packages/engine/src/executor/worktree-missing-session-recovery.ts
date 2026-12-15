/**
 * FNXC:CodeOrganization 2026-08-03-16:05:
 * recoverMissingWorktreeSessionStartFailure peeled from TaskExecutor (U4 Slice B).
 *
 * FNXC:MissingWorktreeRecovery 2026-07-16-18:35:
 * Returns the recovery outcome (not a bare boolean) so the FN-7996 graph-failure router can
 * distinguish "requeued for clean retry" (handled — stop failure processing) from
 * "escalate-exhausted" (fall through to the visible terminal park for human inspection).
 * Existing session-start callers treat any truthy outcome as handled, unchanged.
 */
import { resolve as resolvePath } from "node:path";
import { isWorkspaceTask, loadWorkspaceConfig, type Task, type TaskStore } from "@fusion/core";
import { resolveTaskRepositoryRoot } from "../worktree/worktree-repository.js";
import {
  classifyMissingWorktreeSessionStartFailure,
  extractMissingWorktreePathFromSessionStartFailure,
  isMissingWorktreeSessionStartFailure,
} from "../healing/restart-recovery-coordinator.js";
import {
  isInsideWorktreesDir,
  removeWorktree,
  RemovalReason,
} from "../worktree/worktree-pool.js";
// FNXC:WorktreePreservation 2026-11-08-05:25 (RUFU-278): the preservation leaf, not the pool barrel, so doubling the
// barrel in a test cannot make a protection read as a failure on this path.
import { settlePreservedWorktreeRemoval } from "../worktree/worktree-preservation.js";
import {
  autoRecoverWorktreeSessionStartFailure,
  MAX_WORKTREE_SESSION_RETRIES,
} from "../self-healing.js";
import { executorLog, formatError } from "../logger.js";
import type { EngineRunContext, RunAuditor } from "../util/run-audit.js";
import {
  isTransientMissingTaskJsonError,
  TRANSIENT_WORKTREE_TASK_JSON_ENOENT_PATTERN,
} from "./requeue-loop.js";

export type MissingSessionRecoveryDeps = {
  rootDir: string;
  store: TaskStore;
  getRunContextFor: (taskId: string) => EngineRunContext | undefined;
  hasActiveWorktreeBinding: (taskId: string, worktreePath: string) => boolean;
  markGraphExecuteSelfRequeued: (taskId: string) => void;
};

export async function recoverMissingWorktreeSessionStartFailure(
  deps: MissingSessionRecoveryDeps,
  task: Task,
  worktreePath: string,
  error: unknown,
  audit: RunAuditor,
): Promise<false | "requeue-todo" | "escalate-exhausted"> {
  const errorText = error instanceof Error ? error.message : String(error);
  const missingWorktreeFailure = isMissingWorktreeSessionStartFailure(errorText);
  const missingTaskJsonFailure = isTransientMissingTaskJsonError(error, task);
  if (!missingWorktreeFailure && !missingTaskJsonFailure) return false;

  const classification = classifyMissingWorktreeSessionStartFailure(errorText);
  const missingTaskJsonPath = errorText.match(TRANSIENT_WORKTREE_TASK_JSON_ENOENT_PATTERN)?.[1] ?? null;
  const staleWorktreePath = extractMissingWorktreePathFromSessionStartFailure(errorText)
    ?? (missingTaskJsonPath ? resolvePath(missingTaskJsonPath, "..", "..", "..") : null)
    ?? worktreePath;

  if (missingTaskJsonFailure) {
    executorLog.log(`[transient-task-json-suppressed] taskId=${task.id} elapsedMs=0 reason=missing-task-json-under-worktree path=${missingTaskJsonPath ?? "unknown"}`);
  }

  await audit.git({
    type: "worktree:incomplete-detected",
    target: staleWorktreePath,
    metadata: { classification, reason: errorText, source: "session-start", taskId: task.id },
  });

  let workspaceTask = isWorkspaceTask(task);
  if (!workspaceTask) {
    try {
      workspaceTask = ((await loadWorkspaceConfig(deps.rootDir))?.repos.length ?? 0) > 0;
    } catch { /* an unreadable config cannot authorize workspace cleanup */ }
  }
  let recoveryTask = task;
  if (workspaceTask) {
    /*
    FNXC:WorkspaceRootRouting 2026-08-19-12:15:
    A session-start failure naming a workspace-root path is stale routing metadata, not evidence
    that any declared repository checkout was lost. Normalize singular fields and preserve the
    durable sub-repository set before recovery; never remove or recreate the root checkout.
    */
    const normalize = (deps.store as TaskStore & {
      normalizeWorkspaceTaskWorktreeMetadata?: (id: string) => Promise<Task>;
    }).normalizeWorkspaceTaskWorktreeMetadata;
    if (typeof normalize === "function") recoveryTask = await normalize.call(deps.store, task.id);
  }

  /*
  FNXC:CrossRepoProvisioning 2026-09-05-03:10: STAS-286. This is the one destructive act in the
  recovery path, so the boundary is measured from the repository the card declared: the card's own
  stale lane there stays reclaimable, while an undeclared foreign lane in the board checkout remains
  outside the boundary and is refused exactly as before.
  */
  const staleLaneRepositoryRoot = resolveTaskRepositoryRoot(task, deps.rootDir);
  if (!workspaceTask && isInsideWorktreesDir(staleLaneRepositoryRoot, staleWorktreePath)) {
    try {
      await removeWorktree({
        rootDir: staleLaneRepositoryRoot,
        worktreePath: staleWorktreePath,
        settings: await deps.store.getSettings(),
        reason: RemovalReason.PoolPrune,
        taskId: task.id,
        audit,
        expectedOwnerTaskId: task.id,
        liveOwnerProbe: (path, ownerTaskId) => deps.hasActiveWorktreeBinding(ownerTaskId, path),
      });
    } catch (removeErr) {
      /*
      FNXC:WorktreePreservation 2026-11-08-05:25 (RUFU-278):
      The old line called this worktree "unusable" and said removal had failed. When the removal refused on content the
      sentence was doubly wrong: the checkout is usable (it holds the card's work) and nothing failed — a policy
      declined to delete it. A refusal now records the protection on the card; every other removal error keeps the
      existing warn and the unchanged recovery cadence below.
      */
      const settled = await settlePreservedWorktreeRemoval({
        store: deps.store,
        taskId: task.id,
        worktreePath: staleWorktreePath,
        reason: RemovalReason.PoolPrune,
        lane: "session-start-recovery",
        error: removeErr,
        runId: deps.getRunContextFor(task.id)?.runId,
      });
      if (!settled) {
        executorLog.warn(`${task.id}: failed to remove unusable session-start worktree ${staleWorktreePath}: ${formatError(removeErr)}`);
      }
    }
  }

  const recovery = await autoRecoverWorktreeSessionStartFailure(deps.store, recoveryTask, {
    failure: error,
    source: "executor-session-start",
    auditor: audit,
    rootDir: deps.rootDir,
  });
  if (recovery.outcome !== "escalate-exhausted") {
    deps.markGraphExecuteSelfRequeued(task.id);
  }

  await audit.git({
    type: "worktree:auto-recovered",
    target: staleWorktreePath,
    metadata: {
      classification: recovery.classification,
      action: recovery.outcome === "escalate-exhausted" ? "escalate-exhausted" : "requeue-todo",
      retries: recovery.retries,
      maxRetries: MAX_WORKTREE_SESSION_RETRIES,
      staleWorktree: staleWorktreePath,
      taskId: task.id,
    },
  });

  if (recovery.outcome === "escalate-exhausted") {
    await deps.store.logEntry(
      task.id,
      `Worktree session-start auto-recovery exhausted (${recovery.retries}/${MAX_WORKTREE_SESSION_RETRIES}); task left for human inspection`,
      undefined,
      deps.getRunContextFor(task.id),
    );
  } else {
    await deps.store.logEntry(
      task.id,
      `Worktree was ${classification} at session start; requeued to todo for clean retry (attempt ${recovery.retries}/${MAX_WORKTREE_SESSION_RETRIES})`,
      undefined,
      deps.getRunContextFor(task.id),
    );
  }
  return recovery.outcome === "escalate-exhausted" ? "escalate-exhausted" : "requeue-todo";
}
