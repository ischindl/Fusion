import {
  buildTaskExternalBlockClearPatch,
  computeWorkflowIrPin,
  emitBoundedRunAudit,
  isOperatorClosureDisposition,
  isTaskExternallyBlocked,
  resolveWorkflowIrForTask,
  type Task,
  type TaskStore,
  type WorkflowWorkItem,
} from "@fusion/core";
import { clearWorktreeDependencyDeterministicStop, generateSyntheticRunId, resolveColumnResumeNode } from "@fusion/engine";
import { conflict, notFound } from "../api-error.js";

const EXTERNAL_BLOCK_RESUME_RUN_SEGMENT = ":external-block-resume:";

type ExternalBlockResumeStore = TaskStore & {
  listWorkflowWorkItemsForTask(taskId: string): Promise<WorkflowWorkItem[]>;
};

export type ResumeExternallyBlockedTaskResult =
  | { kind: "not-blocked" }
  | { kind: "resumed"; task: Task; nodeId: string };

function isPendingExternalBlockResume(item: WorkflowWorkItem): boolean {
  return item.kind === "task"
    && (item.state === "runnable" || item.state === "running" || item.state === "held")
    && typeof item.runId === "string"
    && item.runId.includes(EXTERNAL_BLOCK_RESUME_RUN_SEGMENT);
}

/*
FNXC:ExternalBlockResume 2026-08-28-04:56:
Retry for an external block is a continuation publication, never a stage restart. It retains every
implementation artifact, keeps the durable pause raised until the successor continuation exists,
and refuses a duplicate request while that continuation is still pending so rapid operator clicks
cannot replay or discard the interrupted step.
*/
export async function resumeExternallyBlockedTask(params: {
  store: ExternalBlockResumeStore;
  taskId: string;
}): Promise<ResumeExternallyBlockedTaskResult> {
  const { store, taskId } = params;
  return store.withPlanningLifecycleLock(taskId, async () => {
    const task = await store.getTask(taskId);
    if (!task) throw notFound(`Task ${taskId} not found`);

    const existingItems = await store.listWorkflowWorkItemsForTask(taskId);
    /*
    FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
    This route is THE operator door for a terminal-until-human park, so it must answer to the FENCE
    FIELD and not to the `status === "blocked"` conjunction. Every pause-lift lever now refuses to
    clear the fence, but a row written by an older build can already carry `externalBlock` with its
    mirrors wiped - and on such a row the conjunction answers "not blocked", which would send the
    operator's Retry into the generic retry path and half-clear the card. One door, keyed on what is
    actually true about the row.
    */
    if (!isTaskExternallyBlocked(task) && !isOperatorClosureDisposition(task)) {
      if (existingItems.some(isPendingExternalBlockResume)) {
        throw conflict("External-block Retry has already resumed this task");
      }
      return { kind: "not-blocked" };
    }

    const externalBlock = task.externalBlock;
    if (!externalBlock) throw conflict("External-block Retry requires durable obstacle metadata");
    const ir = await resolveWorkflowIrForTask(store, task.id);
    /*
    FNXC:ResumeNodeFallback 2026-12-10-11:48 (RUFU-1140):
    A frozen resume.nodeId is not guaranteed to be a workflow IR node id: fn_task_park_for_operator
    copies task.effectiveNodeId into resume.nodeId, and on a card task-overridden to a MESH node that
    value is a mesh node id (node_xxx) present in no IR. The find()-miss used to be a hard 409
    ("cannot resolve a workflow node"), which made the operator's Blocked-panel Retry permanently
    unusable for exactly those cards - measured on RUFU-1140, where every Retry died on the frozen
    mesh id and the only surviving door was a human lane move. The column-based resolver below is
    the honest fallback: resume.column is always recorded at park time, and it is the same resolver
    used when nodeId is absent. A named node that exists in the IR still wins; only a dead
    reference falls through, so valid FN-209 and dependency-readiness resumes are unchanged.
    */
    const resumeNode = (externalBlock.resume.nodeId
      ? ir.nodes.find((node) => node.id === externalBlock.resume.nodeId)
      : undefined) ?? resolveColumnResumeNode(ir, externalBlock.resume.column);
    if (!resumeNode) {
      throw conflict(`External-block Retry cannot resolve a workflow node for column ${externalBlock.resume.column}`);
    }

    // Dependency readiness blocks are retryable only after their durable repeat stop is cleared.
    // Clearing is best-effort because a missing worktree must not make the operator Retry unusable.
    if (externalBlock.source === "dependency-readiness") {
      for (const worktreePath of [task.worktree, ...Object.values(task.workspaceWorktrees ?? {}).map((entry) => entry?.worktreePath)].filter((value): value is string => Boolean(value))) {
        try { clearWorktreeDependencyDeterministicStop(worktreePath); } catch { /* scratch record cleanup is non-blocking */ }
      }
    }

    const continuationSequence = existingItems.length;
    const runId = `${taskId}${EXTERNAL_BLOCK_RESUME_RUN_SEGMENT}${resumeNode.id}:${continuationSequence}`;

    // Publish the successor behind the still-intact external-block fence.
    await store.replaceActiveTaskWorkflowContinuation({
      taskId,
      nodeId: resumeNode.id,
      kind: "task",
      state: "runnable",
      waitReason: null,
      blockedReason: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      retryAfter: null,
      sourceColumn: task.column,
      targetColumn: task.column,
      continuationSequence,
      stableWorkflowRunId: `${taskId}:${ir.name}`,
      runId,
      irHash: computeWorkflowIrPin(ir, resumeNode.id).irHash,
    });

    // The continuation now owns resumption, so the obstacle and durable pause can clear together.
    await store.updateTask(taskId, buildTaskExternalBlockClearPatch());
    await store.logEntry(taskId, `External block cleared by dashboard Retry; resuming workflow at ${resumeNode.id}`);
    void emitBoundedRunAudit(store, {
      taskId,
      agentId: "dashboard-api",
      runId: generateSyntheticRunId("external-block-resume", taskId),
      domain: "database",
      mutationType: "task:external-block-cleared",
      target: taskId,
      metadata: {
        taskId,
        origin: externalBlock.origin,
        code: externalBlock.code,
        source: externalBlock.source,
        column: task.column,
        resumeNodeId: resumeNode.id,
      },
    });

    const updated = await store.getTask(taskId);
    if (!updated) throw notFound(`Task ${taskId} not found after external-block Retry`);
    return { kind: "resumed", task: updated, nodeId: resumeNode.id };
  });
}
