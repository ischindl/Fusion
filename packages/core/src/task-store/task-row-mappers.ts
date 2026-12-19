/**
 * Task/PR/merge-queue row mappers and slim select serialization.
 *
 * FNXC:StoreModularization 2026-06-25-00:00:
 * Extracted from the monolithic packages/core/src/store.ts as a pure
 * behavior-preserving refactor. Each function receives the TaskStore
 * instance as its first parameter and performs byte-identical work.
 *
 * FNXC:CodeOrganization 2026-07-16-12:00:
 * Renamed from remaining-ops-3.ts (domain name: row mappers + persist select).
 */
import {TaskStore} from "../store.js";
import {TaskDeletedError} from "./errors.js";
import {randomUUID} from "node:crypto";
import {mkdir, writeFile, rename, unlink, readFile} from "node:fs/promises";
import {join} from "node:path";
import type {Task, RunAuditEvent, MergeQueueEntry, MergeRequestRecord, CompletionHandoffMarker, WorkflowWorkItem, PrEntity, PrConflictState, PrChecksRollup, PrReviewDecision} from "../types.js";
import "../builtin-traits.js";
import { normalizeTaskQueueBoost } from "../tasks/task-queue-order.js";
import { deriveTaskOwnership } from "../tasks/task-ownership.js";
import {fromJson} from "../db/db.js";
import {generateTaskLineageId} from "../tasks/task-lineage.js";
import {type TaskRow, type TaskPersistSerializationContext, type TaskColumnDescriptor, TASK_COLUMN_DESCRIPTORS, TASK_COLUMN_DESCRIPTOR_BY_COLUMN} from "../task-store/persistence.js";
import {__setTaskActivityLogLimitsForTesting} from "../task-store/comments.js";
import {createLogger} from "../process/logger.js";
import {readTaskRow as readTaskRowAsync} from "../task-store/async/async-persistence.js";
import {findArchivedTaskEntry} from "../task-store/async/async-archive-lineage.js";
import type {PrEntityRow, RunAuditEventRow, MergeQueueRow, MergeRequestRow, CompletionHandoffMarkerRow, WorkflowWorkItemRow} from "../task-store/row-types.js";

export function getTaskSelectClauseImpl2(store: TaskStore, slim: boolean, tableAlias?: string): string {
    if (!slim) {
      return tableAlias ? `${tableAlias}.*` : "*";
    }

    const prefix = tableAlias ? `${tableAlias}.` : "";
    return [
      "id", "lineageId", "title", "description", "queueBoost", "\"column\"", "status", "size", "reviewLevel", "currentStep",
      "worktree", "targetRepository", "blockedBy", "overlapBlockedBy", "fileScopeLeaseRelease", "paused", "pausedReason", "wedgeNotification", "userPaused", "baseBranch", "branch", "autoMerge", "autoMergeProvenance", "executionStartBranch", "baseCommitSha",
      "modelPresetId", "modelProvider", "credentialInstanceId", "modelId",
      "validatorModelProvider", "validatorCredentialInstanceId", "validatorModelId",
      "planningModelProvider", "planningCredentialInstanceId", "planningModelId", "mergerModelProvider", "mergerCredentialInstanceId", "mergerModelId",
      "mergeRetries", "aiMergeReviewReconciliation", "workflowStepRetries", "stuckKillCount", "resumeLimboCount", "executeRequeueLoopCount", "graphResumeRetryCount", "consecutiveToolFailureRetryCount", "executorEscalationAttempted", "toolFailureDetectorLogCursor", "toolFailureRetryExhaustedAuditEmitted", "resumeLimboTipSha", "resumeLimboStepSignature", "executeRequeueLoopSignature", "postReviewFixCount", "recoveryRetryCount", "recoveryDisposition", "sessionContentionHoldCount", "sessionContentionWaitReason", "taskDoneRetryCount", "bulkCompletionRefusalAt", "worktreeSessionRetryCount", "completionHandoffLimboRecoveryCount", "verificationFailureCount", "mergeConflictBounceCount", "mergeAuditBounceCount", "mergeTransientRetryCount", "branchConflictRecoveryCount", "reviewerContextRetryCount", "reviewerFallbackRetryCount", "reviewConvergenceStage", "reviewConvergenceEscalationCount", "nextRecoveryAt",
      "error", "summary", "recommendations", "thinkingLevel", "validatorThinkingLevel", "planningThinkingLevel", "mergerThinkingLevel", "executionMode",
      "tokenUsageInputTokens", "tokenUsageOutputTokens", "tokenUsageCachedTokens", "tokenUsageCacheWriteTokens", "tokenUsageTotalTokens", "tokenUsageFirstUsedAt", "tokenUsageLastUsedAt", "tokenUsageModelProvider", "tokenUsageModelId", "tokenUsagePerModel", "tokenBudgetSoftAlertedAt", "tokenBudgetHardAlertedAt", "tokenBudgetOverride",
      "createdAt", "updatedAt", "columnMovedAt", "firstExecutionAt", "cumulativeActiveMs", "cumulativePlanningMs", "planningStartedAt", "cumulativePausedMs", "pausedStartedAt", "executionStartedAt", "executionCompletedAt",
      "dependencies", "steps", "stepReports", "customFields", "comments", "review", "reviewState", "workflowStepResults", "steeringComments",
      "attachments", "prInfo", "prInfos", "issueInfo", "githubTracking", "sourceIssueProvider", "sourceIssueRepository", "sourceIssueExternalIssueId", "sourceIssueNumber", "sourceIssueUrl", "sourceIssueClosedAt", "mergeDetails", "workspaceWorktrees", "repositoryScope", "externalBlock", "planningFailure", "humanPlanApproval", "humanMergeApproval",
      "noCommitsExpected", "enabledWorkflowSteps", "modifiedFiles", "declaredSymbols",
      "missionId", "sliceId", "scopeOverride", "scopeOverrideReason", "scopeAutoWiden", "assignedAgentId", "pausedByAgentId", "assigneeUserId", "nodeId", "effectiveNodeId", "effectiveNodeSource", "executedNodeId", "plannedNodeId",
      "sourceType", "sourceAgentId", "sourceRunId", "sourceSessionId", "sourceMessageId", "sourceParentTaskId", "sourceMetadata", "proposalClaimId",
      "checkedOutBy", "checkedOutAt", "checkoutNodeId", "checkoutRunId", "checkoutLeaseRenewedAt", "checkoutLeaseEpoch", "deletedAt", "allowResurrection",
      // FNXC:WorkflowIrPin 2026-07-19-03:10 (U9b / KTD-3): the IR pin and its node entry MUST be
      // in the slim projection — restart recovery and the self-healing sweeps read tasks slim,
      // and a pin absent from the projection reads as "unpinned", which is exactly the
      // drift-blind traversal the pin exists to prevent.
      "workflowIrPin", "workflowIrPinNodeId", "workflowIrPinColumnId",
      // FNXC:LegacyAdoption 2026-07-19-03:10 (U9b / KTD-8): the startup adoption sweep lists tasks
      // slim, so the idempotency stamp must be visible there or every restart re-adopts every row.
      "legacyAdoptedAt",
      // `log` is fetched in slim mode so the server can aggregate
      // `timedExecutionMs` from `[timing] … in <N>ms` entries before
      // returning. The log itself is stripped from the response —
      // see `listTasks()` slim post-processing.
      "log",
    ].map((column) => `${prefix}${column}`).join(", ");
  }

export function createTaskPersistSerializationContextImpl(store: TaskStore, task: Task, existingRow?: Pick<TaskRow, "lineageId">,): TaskPersistSerializationContext {
    return {
      lineageId: task.lineageId ?? existingRow?.lineageId ?? generateTaskLineageId(),
    };
  }

export function getTaskPersistValuesImpl(store: TaskStore, task: Task, existingRow?: Pick<TaskRow, "lineageId">): unknown[] {
    const context = store.createTaskPersistSerializationContext(task, existingRow);
    return TASK_COLUMN_DESCRIPTORS.map((descriptor) => descriptor.serialize(task, context));
  }

export function getTaskPatchDescriptorsImpl(store: TaskStore, changedColumns: Iterable<keyof TaskRow>): TaskColumnDescriptor[] {
    const descriptors: TaskColumnDescriptor[] = [];
    for (const column of changedColumns) {
      const descriptor = TASK_COLUMN_DESCRIPTOR_BY_COLUMN.get(column);
      if (!descriptor) {
        throw new Error(`Unknown task column for partial patch: ${String(column)}`);
      }
      descriptors.push(descriptor);
    }
    return descriptors;
  }

export function normalizeTaskFromDiskImpl(store: TaskStore, task: Task): Task {
    if (!Array.isArray(task.log)) task.log = [];
    if (!Array.isArray(task.dependencies)) task.dependencies = [];
    if (!Array.isArray(task.steps)) task.steps = [];
    /* FNXC:TaskQueueOrder 2026-09-17-12:07: a resumed task.json may carry a legacy `priority`
       string or a malformed `queueBoost`. Reading stays tolerant — the legacy field is dropped
       rather than re-emitted, and unusable rank data degrades to "no boost" instead of throwing. */
    delete (task as { priority?: unknown }).priority;
    const normalizedBoost = normalizeTaskQueueBoost(task.queueBoost);
    if (normalizedBoost) task.queueBoost = normalizedBoost;
    else delete (task as { queueBoost?: unknown }).queueBoost;
    return task;
  }

/*
FNXC:MirrorAuthority 2026-12-12-18:20 (RUFU-997):
Invariant: a `task.json` compatibility mirror is written by the store that owns the row it mirrors,
and it never silently disagrees with that row. Measured incident: a one-shot CLI process with
DATABASE_URL unset booted the per-user embedded PostgreSQL, minted ids the production board already
used (RUFU-928/RUFU-929), and wrote those foreign card bodies into the production checkout's mirror
folders while the authoritative production rows stayed intact — the exact mirror-without-row shape
RUFU-283 reports.

This function is the ONLY rename onto `task.json` in packages/core/src (the sole write funnel: every
one of the ~25 production `store.writeTaskJsonFile` callers plus `atomicWriteTaskJsonImpl2` in
workflow-task-create-ops.ts ends here), so one guard covers the CLI, engine, dashboard, merger and
agent-tool lanes at zero extra cost. The agent/extension lanes are covered HERE rather than by the
CLI pre-flight on purpose: a readdir plus a presence query per tool call is a hot-path cost, and the
CLI pre-flight only exists where the tree-to-database pairing is known.

The two rules and why neither may be stricter:
1. REFUSE a foreign body: when the directory's card id (derived the way `getTaskIdFromDirImpl`
derives it — the directory's last path segment) parses as a task id and differs from `task.id`, no
card's body may be written into another card's folder. The existing mirror is left byte-identical
and one warning carries the token `MIRROR-AUTHORITY-REFUSAL` (ids and directory only, never bodies).
   What a refusal leaves behind for the restore/reset/resurrect/`task-id-integrity.ts`/orphan-reconcile
callers: their writes target a directory whose name IS the row's own id (they move or rewrite a card
under its own id), so a refusal only fires when a DIFFERENT id's body is being pushed in — which none
of them does. A same-id write is never refused.
2. ANNOUNCE, then CONVERGE: ids match but `createdAt` disagrees at whole-second granularity → log
   `MIRROR-AUTHORITY-DISAGREEMENT` and write from the row as today. NOT a refusal, deliberately:
   PostgreSQL is authoritative and the compatibility mirror is repaired best-effort after commit
   (`reset-lifecycle.ts` states exactly that). Refusing here would have blocked the operator's own
   recorded remediation of RUFU-928/929 (a production-store `fn task log` overwriting a stale mirror)
   and would strand a poisoned mirror with no automated remedy while the row is correct. This seam
   cannot tell "wrong board" from "my mirror was stale"; the refusal lives where the tree-to-database
   pairing is known (the CLI pre-flight and the mint assert), and this seam supplies the loud,
   greppable, testable signal for lanes the CLI never gates.

Absent mirror, matching identity, and unparseable existing content all keep today's behaviour. Cost:
one extra read and parse per mirror write, beside the existing stringify, write and rename.
*/
const MIRROR_TASK_ID_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/;
const mirrorAuthorityLog = createLogger("core-mirror-authority");

export async function writeTaskJsonFileImpl(store: TaskStore, dir: string, task: Task): Promise<void> {
    store.clearStartupSlimListMemo();
    const taskJsonPath = join(dir, "task.json");
    // FNXC:MirrorAuthority 2026-12-12-18:20 (RUFU-997): the two guard rules before the rename.
    // A failed guard read (ENOENT, malformed JSON) degrades to today's behaviour: the guard
    // refuses/announces on evidence it can read, never on a failed read.
    try {
      const dirId = store.getTaskIdFromDir(dir);
      const existingRaw = await readFile(taskJsonPath, "utf8");
      const existing = JSON.parse(existingRaw) as { id?: unknown; createdAt?: unknown };
      if (typeof dirId === "string" && MIRROR_TASK_ID_PATTERN.test(dirId) && dirId !== task.id) {
        mirrorAuthorityLog.warn(
          `MIRROR-AUTHORITY-REFUSAL: refusing to write card ${task.id} into directory ${dir} owned by card ${dirId}; the existing mirror is preserved untouched.`,
        );
        return;
      }
      if (
        dirId === task.id &&
        typeof existing?.createdAt === "string" &&
        typeof task.createdAt === "string" &&
        Math.floor(new Date(existing.createdAt).getTime() / 1000) !==
          Math.floor(new Date(task.createdAt).getTime() / 1000)
      ) {
        mirrorAuthorityLog.warn(
          `MIRROR-AUTHORITY-DISAGREEMENT: mirror for card ${task.id} in ${dir} disagrees with the row at whole-second createdAt granularity; converging the mirror from the authoritative row.`,
        );
      }
    } catch {
      // Absent mirror / unreadable existing content: keep today's behaviour (write from the row).
    }
    // Use a unique tmp filename per write so concurrent writers to the same task
    // don't race on a shared `task.json.tmp` (one rename consumes it, the other
    // ENOENTs). See FN-4122/FN-4123/FN-4148 for the reproducer.
    const tmpPath = join(dir, `task.json.${process.pid}.${randomUUID()}.tmp`);
    store.suppressWatcher(taskJsonPath);
    await mkdir(dir, { recursive: true });
    /*
    FNXC:TaskOwnershipRead 2026-12-18-19:46 (RUFU-1096):
    The mirror is the one object that carries the derived `ownership` key, recomputed from the row's
    ownership sources on EVERY write — the row-to-Task mapper turns a cleared `assignedAgentId` into
    an absent JSON key, so without this projection the card an executor demonstrably held read as
    identical to an unclaimed one at exactly the moment the answer mattered. A stale `ownership` key
    carried by a re-imported mirror is DROPPED and recomputed, never echoed: a mirror read must never
    write an old answer into a new file. The raw `assignedAgentId` emission is deliberately untouched
    — it already mirrors when valued, and a present raw key is not evidence that ownership was answered.
    `ownership` is NOT added to the Task domain interface and is not computed in rowToTask: hydrating
    it onto every row would change every task payload and every task fixture in the suite for one read.
    */
    const {ownership: _staleOwnership, ...mirrorFields} = task as Task & {ownership?: unknown};
    const mirrorPayload = {...mirrorFields, ownership: deriveTaskOwnership(mirrorFields)};
    await writeFile(tmpPath, JSON.stringify(mirrorPayload));
    try {
      await rename(tmpPath, taskJsonPath);
    } catch (err) {
      // Best-effort cleanup of our tmp on rename failure so we don't leave
      // orphaned `task.json.*.tmp` files behind.
      try {
        await unlink(tmpPath);
      } catch {
        // ignore — tmp may already be gone
      }
      throw err;
    }
  }

export function rowToPrEntityImpl(store: TaskStore, row: PrEntityRow): PrEntity {
    return {
      id: row.id,
      sourceType: row.sourceType,
      sourceId: row.sourceId,
      repo: row.repo,
      headBranch: row.headBranch,
      baseBranch: row.baseBranch ?? undefined,
      state: row.state,
      prNumber: row.prNumber ?? undefined,
      prUrl: row.prUrl ?? undefined,
      headOid: row.headOid ?? undefined,
      readiness: (row.readiness as PrEntity["readiness"] | null) ?? undefined,
      readinessProvider: row.readinessProvider ?? undefined,
      mergeable: (row.mergeable as PrConflictState | null) ?? undefined,
      checksRollup: (row.checksRollup as PrChecksRollup | null) ?? undefined,
      reviewDecision: (row.reviewDecision as PrReviewDecision) ?? undefined,
      autoMerge: Boolean(row.autoMerge),
      unverified: Boolean(row.unverified),
      failureReason: row.failureReason ?? undefined,
      responseRounds: row.responseRounds,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      closedAt: row.closedAt ?? undefined,
    };
  }

export function generatePrEntityIdImpl(_store: TaskStore): string {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = Math.random().toString(36).slice(2, 8).toUpperCase();
    return `PR-${timestamp}-${random}`;
  }

export async function readTaskForMoveImpl(store: TaskStore, id: string): Promise<Task> {
    // FNXC:RuntimeTaskOrchestrationAsync 2026-06-24-15:50:
    // Backend mode: read the task row directly via the async helper (without
    // acquiring the task lock). This method is called INSIDE withTaskLock from
    // moveTask/handoffToReview, so using getTask() (which also acquires the
    // lock) would deadlock. We read the raw row and convert it. Fall back to
    // archive lookup if the task is not in the live table.
        const layer = store.asyncLayer!;
    const pgRow = await readTaskRowAsync(layer, id, { includeDeleted: true });
    if (pgRow) {
      if (pgRow.deletedAt) {
        throw new TaskDeletedError(id, pgRow.deletedAt as string);
      }
      return store.rowToTask(store.pgRowToTaskRow(pgRow));
    }
    // Fall back to archive lookup (soft-deleted/archived tasks).
    const entry = await findArchivedTaskEntry(layer.db, id, layer.projectId);
    if (entry) {
      return store.archiveEntryToTask(entry, false);
    }
    throw new Error(`Task ${id} not found`);
}

export function rowToMergeQueueEntryImpl(store: TaskStore, row: MergeQueueRow): MergeQueueEntry {
    return {
      taskId: row.taskId,
      enqueuedAt: row.enqueuedAt,
      leasedBy: row.leasedBy,
      leasedAt: row.leasedAt,
      leaseExpiresAt: row.leaseExpiresAt,
      attemptCount: row.attemptCount,
      lastError: row.lastError,
    };
  }

export function rowToMergeRequestRecordImpl(store: TaskStore, row: MergeRequestRow): MergeRequestRecord {
    return {
      taskId: row.taskId,
      state: store.normalizeMergeRequestState(row.state),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      attemptCount: row.attemptCount,
      lastError: row.lastError,
    };
  }

export function rowToCompletionHandoffMarkerImpl(store: TaskStore, row: CompletionHandoffMarkerRow): CompletionHandoffMarker {
    return {
      taskId: row.taskId,
      acceptedAt: row.acceptedAt,
      source: row.source,
    };
  }

export function rowToWorkflowWorkItemImpl(store: TaskStore, row: WorkflowWorkItemRow): WorkflowWorkItem {
    return {
      id: row.id,
      runId: row.runId,
      taskId: row.taskId,
      nodeId: row.nodeId,
      kind: store.normalizeWorkflowWorkItemKind(row.kind),
      state: store.normalizeWorkflowWorkItemState(row.state),
      attempt: row.attempt,
      retryAfter: row.retryAfter,
      /* FNXC:StrandedContinuationDeferralHorizon 2026-11-02-12:27 (RUFU-299): keep the sync mapper shape-equal to the async one or the two surfaces disagree about the domain type. */
      deferredSince: row.deferredSince,
      leaseOwner: row.leaseOwner,
      leaseExpiresAt: row.leaseExpiresAt,
      lastError: row.lastError,
      blockedReason: row.blockedReason,
      stableWorkflowRunId: row.stableWorkflowRunId,
      continuationSequence: row.continuationSequence,
      waitReason: row.waitReason === "planning" || row.waitReason === "capacity" ? row.waitReason : null,
      sourceColumn: row.sourceColumn,
      targetColumn: row.targetColumn,
      irHash: row.irHash,
      principalAgentId: row.principalAgentId,
      workflowRole: row.workflowRole as WorkflowWorkItem["workflowRole"],
      authorityKind: row.authorityKind as WorkflowWorkItem["authorityKind"],
      nodeInstanceId: row.nodeInstanceId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

// FNXC:RunAuditRunIdCap 2026-11-24-19:26 (RUFU-881): exempt from the run-id projection on purpose - this is
// the SQLite/test-era SYNC mapper, and its reader (`getRunAuditEventsImpl`) returns [] in backend mode, so no
// production path can surface an unbounded id through it. The PostgreSQL read bound lives in
// `queryRunAuditEvents`'s SQL projection, which is where bytes are actually produced.
export function rowToRunAuditEventImpl(store: TaskStore, row: RunAuditEventRow): RunAuditEvent {
    return {
      id: row.id,
      timestamp: row.timestamp,
      taskId: row.taskId || undefined,
      agentId: row.agentId,
      runId: row.runId,
      domain: row.domain as RunAuditEvent["domain"],
      mutationType: row.mutationType,
      target: row.target,
      metadata: fromJson<Record<string, unknown>>(row.metadata),
    };
  }
