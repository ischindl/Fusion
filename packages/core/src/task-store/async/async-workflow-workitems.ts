/**
 * Async Drizzle workflow work-items / completion-handoff helpers (U14).
 *
 * FNXC:TaskStoreWorkflowWorkItems 2026-06-24-08:30:
 * Async equivalents of the sync SQLite workflow-work-item and completion-handoff
 * call sites in store.ts (`upsertWorkflowWorkItem`, `transitionWorkflowWorkItem`,
 * `getWorkflowWorkItem`, `listDueWorkflowWorkItems`, `recordCompletionHandoff`,
 * `getCompletionHandoffMarker`). These helpers target the PostgreSQL
 * `project.workflow_work_items` and `project.completion_handoff_markers` tables
 * via Drizzle.
 *
 * The workflow work-item upsert and transition both run inside a transaction
 * that also records a run-audit event, so the mutation and its audit row commit
 * or roll back together (the run-audit-event-within-transaction behavior).
 *
 * Terminal-state guard: a work item in a terminal state ('completed', 'failed',
 * 'cancelled') cannot be requeued or transitioned to a different state. This
 * mirrors the sync `isTerminalWorkflowWorkItemState` guard.
 *
 * Transition context (see library/taskstore-persistence-notes.md):
 *   `getDatabase()` still returns the sync `Database` until U15 flips it. The
 *   TaskStore facade keeps its sync workflow path (the gate depends on it).
 *   These helpers are the async target the migrating store and the PostgreSQL
 *   integration tests consume.
 */
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../../postgres/schema/index.js";
import type { AsyncDataLayer, DbTransaction } from "../../postgres/data-layer.js";
import { projectScopeFor, recordRunAuditEventWithinTransaction } from "../../postgres/data-layer.js";
// FNXC:EventDrivenDispatch 2026-09-18-00:40: FN-519 commit-correct advisory wake for continuations.
import { notifyDispatchWakeWithinTransaction } from "../../postgres/dispatch-wake.js";
import { taskQueueOrderBy } from "../task-queue-order-ops.js";
import { ACTIVE_WORKFLOW_WORK_ITEM_STATES } from "../../types.js";
import type {
  WorkflowWorkItem,
  WorkflowWorkItemDueFilter,
  WorkflowWorkItemState,
  WorkflowWorkItemTransitionPatch,
  WorkflowWorkItemUpsertInput,
  WorkflowStepResult,
} from "../../types.js";
import type { WorkflowWorkItemRow } from "../row-types.js";
import { isPlanReviewSatisfied } from "../../planner/plan-approval.js";
// FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6): the one claim-lapse decision an
// occupancy read may consult. Windows arrive as parameters; core holds no lease policy.
import type { WorkItemClaimLapseWindows, WorkItemClaimOccupancyReadOptions } from "../../types.js";
// FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315): the idle check consumes the SAME kind-and-state
// scope the unique index enforces — imported, not re-spelled, per RUFU-466.
import { defendsTaskContinuationSlot, isWorkItemClaimProvenNonLive, workItemClaimReadExclusionError } from "../work-item-claim-liveness.js";

/**
 * FNXC:TaskStoreWorkflowWorkItems 2026-06-24-08:35:
 * The set of terminal workflow-work-item states. A work item in a terminal
 * state cannot be requeued or transitioned to a different state (the sync
 * `isTerminalWorkflowWorkItemState` guard). This prevents a completed/failed
 * item from being silently resurrected.
 */
const TERMINAL_WORKFLOW_WORK_ITEM_STATES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

const ACTIVE_TASK_CONTINUATION_STATES: WorkflowWorkItemState[] = [...ACTIVE_WORKFLOW_WORK_ITEM_STATES];

/** A conditional recovery lost to a current workflow owner; no row was retired. */
export class ActiveTaskContinuationError extends Error {
  constructor(taskId: string) {
    super(`active task continuation exists for ${taskId}`);
    this.name = "ActiveTaskContinuationError";
  }
}

/**
 * FNXC:WorkflowSerialization 2026-07-26-12:00:
 * FN-8592 serializes a task's workflow continuation decisions on the logical
 * `(project_id, task_id)` key. This MUST be the first lock in a transaction;
 * callers never hold two task locks. A repair-only lock was rejected because it
 * cannot serialize competing writers, while a partial unique index, in-process
 * mutex, and SERIALIZABLE isolation respectively change valid multi-item
 * behavior, fail across processes, or require retries. PostgreSQL releases the
 * advisory transaction lock on commit/rollback; no migration is required.
 */
export async function withTaskWorkflowSerialization<T>(
  tx: DbTransaction,
  projectId: string | undefined,
  taskId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${projectId ?? ""}), hashtext(${taskId}))`);
  return fn();
}

/**
 * Normalize a workflow-work-item state string. Unknown values default to
 * 'runnable' (the sync `normalizeWorkflowWorkItemState` behavior).
 */
function normalizeWorkflowWorkItemState(state: string | null | undefined): WorkflowWorkItemState {
  if (!state) return "runnable";
  return state as WorkflowWorkItemState;
}

function isTerminalWorkflowWorkItemState(state: string | null | undefined): boolean {
  return state != null && TERMINAL_WORKFLOW_WORK_ITEM_STATES.has(state);
}

/**
 * Convert a raw `workflow_work_items` row into the public `WorkflowWorkItem`
 * shape. Mirrors the sync `rowToWorkflowWorkItem`.
 */
export function rowToWorkflowWorkItem(row: WorkflowWorkItemRow): WorkflowWorkItem {
  return {
    id: row.id,
    runId: row.runId,
    taskId: row.taskId,
    nodeId: row.nodeId,
    kind: row.kind as WorkflowWorkItem["kind"],
    state: normalizeWorkflowWorkItemState(row.state),
    attempt: row.attempt,
    retryAfter: row.retryAfter,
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

/**
 * Read a workflow work item by id. Returns `null` if not found.
 */
export async function getWorkflowWorkItem(
  db: AsyncDataLayer["db"] | DbTransaction,
  id: string,
  projectId?: string,
): Promise<WorkflowWorkItem | null> {
  const rows = await db
    .select()
    .from(schema.project.workflowWorkItems)
    .where(and(
      eq(schema.project.workflowWorkItems.id, id),
      projectScopeFor(schema.project.workflowWorkItems.projectId, projectId),
    ))
    .limit(1);
  const row = rows[0] as WorkflowWorkItemRow | undefined;
  return row ? rowToWorkflowWorkItem(row) : null;
}

/**
 * FNXC:TaskStoreWorkflowWorkItems 2026-06-24-08:40:
 * Upsert a workflow work item INSIDE a transaction, with a run-audit event
 * that commits/rolls back atomically (the run-audit-event-within-transaction
 * behavior). This is the async equivalent of `upsertWorkflowWorkItem`.
 *
 * The upsert is keyed on the composite unique constraint
 * (runId, taskId, nodeId, kind). A terminal-state work item cannot be
 * requeued to a different state (the terminal guard throws).
 *
 * @param layer The async data layer (the upsert runs in its own transaction).
 * @param input The work-item upsert input.
 * @returns The upserted work item.
 */
export async function upsertWorkflowWorkItem(
  layer: AsyncDataLayer,
  input: WorkflowWorkItemUpsertInput,
  existingTx?: DbTransaction,
): Promise<WorkflowWorkItem> {
  // FNXC:PostgresCutover 2026-06-27-10:15:
  // Accept an optional existing transaction so callers can thread an outer tx
  // through (e.g. handoff-to-review in moves.ts). If no tx is provided, a new
  // transactionImmediate is opened (preserving existing behavior).
  const doWork = async (tx: DbTransaction): Promise<WorkflowWorkItem> => {
    // Read the existing row (if any) keyed on the composite unique constraint.
    const existingRows = await tx
      .select()
      .from(schema.project.workflowWorkItems)
      .where(
        and(
          projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
          eq(schema.project.workflowWorkItems.runId, input.runId),
          eq(schema.project.workflowWorkItems.taskId, input.taskId),
          eq(schema.project.workflowWorkItems.nodeId, input.nodeId),
          eq(schema.project.workflowWorkItems.kind, input.kind),
        ),
      )
      .limit(1);
    const existing = existingRows[0] as WorkflowWorkItemRow | undefined;

    const now = input.now ?? new Date().toISOString();
    const existingState = existing ? normalizeWorkflowWorkItemState(existing.state) : null;
    const state = input.state ?? existingState ?? "runnable";

    // Terminal-state guard: a terminal item cannot be requeued.
    if (existingState && isTerminalWorkflowWorkItemState(existingState) && existingState !== state) {
      throw new Error(
        `Workflow work item ${existing?.id ?? input.id ?? input.nodeId} is terminal (${existingState}) and cannot be requeued as ${state}`,
      );
    }

    const id = existing?.id ?? input.id ?? randomUUID();

    await tx
      .insert(schema.project.workflowWorkItems)
      .values({
        id,
        runId: input.runId,
        taskId: input.taskId,
        nodeId: input.nodeId,
        kind: input.kind,
        state,
        attempt: input.attempt ?? existing?.attempt ?? 0,
        retryAfter: input.retryAfter === undefined ? existing?.retryAfter ?? null : input.retryAfter,
        leaseOwner: input.leaseOwner === undefined ? existing?.leaseOwner ?? null : input.leaseOwner,
        leaseExpiresAt:
          input.leaseExpiresAt === undefined ? existing?.leaseExpiresAt ?? null : input.leaseExpiresAt,
        lastError: input.lastError === undefined ? existing?.lastError ?? null : input.lastError,
        blockedReason:
          input.blockedReason === undefined ? existing?.blockedReason ?? null : input.blockedReason,
        stableWorkflowRunId: input.stableWorkflowRunId === undefined ? existing?.stableWorkflowRunId ?? null : input.stableWorkflowRunId,
        continuationSequence: input.continuationSequence === undefined ? existing?.continuationSequence ?? null : input.continuationSequence,
        waitReason: input.waitReason === undefined ? existing?.waitReason ?? null : input.waitReason,
        sourceColumn: input.sourceColumn === undefined ? existing?.sourceColumn ?? null : input.sourceColumn,
        targetColumn: input.targetColumn === undefined ? existing?.targetColumn ?? null : input.targetColumn,
        irHash: input.irHash === undefined ? existing?.irHash ?? null : input.irHash,
        // FNXC:WorkflowAgentRouting 2026-08-07-03:25:
        // Preserve a claimed principal on resume; a new route can only be
        // fenced by explicitly providing these fields before session creation.
        principalAgentId: input.principalAgentId === undefined ? existing?.principalAgentId ?? null : input.principalAgentId,
        workflowRole: input.workflowRole === undefined ? existing?.workflowRole ?? null : input.workflowRole,
        authorityKind: input.authorityKind === undefined ? existing?.authorityKind ?? null : input.authorityKind,
        nodeInstanceId: input.nodeInstanceId === undefined ? existing?.nodeInstanceId ?? null : input.nodeInstanceId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          schema.project.workflowWorkItems.projectId,
          schema.project.workflowWorkItems.runId,
          schema.project.workflowWorkItems.taskId,
          schema.project.workflowWorkItems.nodeId,
          schema.project.workflowWorkItems.kind,
        ],
        set: {
          state,
          attempt: input.attempt ?? existing?.attempt ?? 0,
          retryAfter: input.retryAfter === undefined ? existing?.retryAfter ?? null : input.retryAfter,
          leaseOwner:
            input.leaseOwner === undefined ? existing?.leaseOwner ?? null : input.leaseOwner,
          leaseExpiresAt:
            input.leaseExpiresAt === undefined ? existing?.leaseExpiresAt ?? null : input.leaseExpiresAt,
          lastError: input.lastError === undefined ? existing?.lastError ?? null : input.lastError,
          blockedReason:
            input.blockedReason === undefined ? existing?.blockedReason ?? null : input.blockedReason,
          stableWorkflowRunId: input.stableWorkflowRunId === undefined ? existing?.stableWorkflowRunId ?? null : input.stableWorkflowRunId,
          continuationSequence: input.continuationSequence === undefined ? existing?.continuationSequence ?? null : input.continuationSequence,
          waitReason: input.waitReason === undefined ? existing?.waitReason ?? null : input.waitReason,
          sourceColumn: input.sourceColumn === undefined ? existing?.sourceColumn ?? null : input.sourceColumn,
          targetColumn: input.targetColumn === undefined ? existing?.targetColumn ?? null : input.targetColumn,
          irHash: input.irHash === undefined ? existing?.irHash ?? null : input.irHash,
          principalAgentId: input.principalAgentId === undefined ? existing?.principalAgentId ?? null : input.principalAgentId,
          workflowRole: input.workflowRole === undefined ? existing?.workflowRole ?? null : input.workflowRole,
          authorityKind: input.authorityKind === undefined ? existing?.authorityKind ?? null : input.authorityKind,
          nodeInstanceId: input.nodeInstanceId === undefined ? existing?.nodeInstanceId ?? null : input.nodeInstanceId,
          updatedAt: now,
        },
      });

    const row = await getWorkflowWorkItem(tx, id, layer.projectId);
    if (!row) throw new Error(`Failed to upsert workflow work item ${id}`);

    /*
    FNXC:EventDrivenDispatch 2026-09-18-00:40:
    FN-519 — a continuation that a consumer can actually claim must wake that consumer, otherwise
    the row waits for the runtime's periodic relève (2 s). Published on THIS handle so the
    server's own NOTIFY semantics supply commit-correctness: nothing is delivered before an
    external caller's transaction commits, and nothing at all after a rollback.

    Restricted to claimable states: a row written `held`, `running`, or terminal gives its consumer
    nothing to do, and waking for it would be a wake per lease renewal.
    */
    if (row.state === "runnable" || row.state === "retrying") {
      await notifyDispatchWakeWithinTransaction(tx, {
        projectId: layer.projectId ?? "",
        reason: "continuation",
        taskId: row.taskId,
      });
    }

    // Run-audit event inside the same transaction (commits/rolls back together).
    await recordRunAuditEventWithinTransaction(tx, {
      taskId: row.taskId,
      agentId: "system",
      runId: row.runId,
      domain: "database",
      mutationType: "workflowWorkItem:upsert",
      target: row.id,
      metadata: {
        id: row.id,
        nodeId: row.nodeId,
        kind: row.kind,
        state: row.state,
        attempt: row.attempt,
      },
    });

    return row;
  };
  // FNXC:WorkflowSerialization 2026-07-26-14:15:
  // FN-8592 requires every possible ACTIVE continuation writer to take the
  // shared task lock, including generic upserts that default to `runnable`.
  // The lock wraps the read and write in this transaction so a conditional
  // stranded-card seed cannot observe an idle graph while this upsert lands.
  const serialized = (tx: DbTransaction) => withTaskWorkflowSerialization(
    tx,
    layer.projectId,
    input.taskId,
    () => doWork(tx),
  );
  return existingTx ? serialized(existingTx) : layer.transactionImmediate(serialized);
}

/** Atomically retire the current task continuation and persist its successor. */
export async function replaceActiveTaskWorkflowContinuation(
  layer: AsyncDataLayer,
  input: WorkflowWorkItemUpsertInput & { kind: "task" },
): Promise<WorkflowWorkItem> {
  return layer.transactionImmediate(async (tx) => withTaskWorkflowSerialization(tx, layer.projectId, input.taskId, async () => {
    const activeRows = await tx.select().from(schema.project.workflowWorkItems).where(and(
      eq(schema.project.workflowWorkItems.taskId, input.taskId),
      eq(schema.project.workflowWorkItems.kind, "task"),
      inArray(schema.project.workflowWorkItems.state, ACTIVE_TASK_CONTINUATION_STATES),
    ));
    /*
    FNXC:WorkflowMergeRecovery 2026-09-20-20:12:
    Boundary-evidence repair may seed a continuation only while the graph is idle.
    Unlike an intentional successor handoff, it must refuse a live owner rather
    than retiring it; every task-continuation writer shares this advisory lock.
    */
    if (input.onlyIfNoActiveTaskContinuation && activeRows.length > 0) {
      throw new ActiveTaskContinuationError(input.taskId);
    }
    for (const row of activeRows as WorkflowWorkItemRow[]) {
      if (row.runId === input.runId && row.nodeId === input.nodeId && row.kind === input.kind) continue;
      await transitionWorkflowWorkItem(layer, row.id, "succeeded", { leaseOwner: null, leaseExpiresAt: null, lastError: null }, tx);
    }
    /*
    FNXC:WorkflowAgentRouting 2026-08-08-02:10:
    A NEW ATTEMPT AT THE SAME NODE IS A NEW WORK ITEM.

    The upsert keys on (project_id, run_id, task_id, node_id, kind), and a node's run id is
    DERIVED, not per-attempt (`<taskId>:<workflowId>:<nodeInstanceId>`), so every attempt at a
    given node instance lands on the same row. `upsertWorkflowWorkItem` then refuses, by design,
    to requeue a terminal row — and a fence row is terminalized at the END OF EVERY RUN. So the
    second visit to any node threw `is terminal (succeeded|failed|cancelled) and cannot be
    requeued as running`, which fails the fence closed and parks the card. Retries, rework
    (`maxReworkCycles`), and operator re-dispatch all make a second visit ordinary, so this hit
    every task that did not finish a node on its first pass.

    The guard is right; the identity was wrong. Replace is the sanctioned single writer for a
    task continuation and its whole contract is "retire the predecessor, install the successor",
    so it drops a TERMINAL row occupying the target key and inserts fresh. Bounded and
    non-destructive in practice: at most one row per (task, node instance), the predecessor is
    finished work, and its transitions are already recorded in run-audit. Only the exact target
    key is dropped — terminal rows for other nodes are untouched, and `upsertWorkflowWorkItem`
    keeps refusing to resurrect a terminal row for every other caller.
    */
    const collidingRows = await tx.select().from(schema.project.workflowWorkItems).where(and(
      projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
      eq(schema.project.workflowWorkItems.runId, input.runId),
      eq(schema.project.workflowWorkItems.taskId, input.taskId),
      eq(schema.project.workflowWorkItems.nodeId, input.nodeId),
      eq(schema.project.workflowWorkItems.kind, input.kind),
    )).limit(1);
    const colliding = collidingRows[0] as WorkflowWorkItemRow | undefined;
    const collidingState = colliding ? normalizeWorkflowWorkItemState(colliding.state) : null;
    const targetState = input.state ?? collidingState ?? "runnable";
    if (colliding && collidingState && isTerminalWorkflowWorkItemState(collidingState) && collidingState !== targetState) {
      await tx.delete(schema.project.workflowWorkItems).where(and(
        projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
        eq(schema.project.workflowWorkItems.id, colliding.id),
      ));
    }
    return upsertWorkflowWorkItem(layer, input, tx);
  }));
}

/**
 * FNXC:StrandedHoldContinuation 2026-07-26-12:00:
 * FN-8592 repairs only an idle graph: this operation checks every active
 * work-item kind and passed plan-review result after taking the shared
 * advisory lock. A false result is a race loss for an already-qualified caller
 * and mutates nothing.
 *
 * FNXC:PlanningHandoffAtomicity 2026-08-13-04:20:
 * No longer strictly insert-only: on the SUCCESS path a caller-named
 * `retirePredecessorId` row is transitioned to succeeded in the same
 * transaction as the successor insert (see the block comment below). A bailed
 * seed still mutates nothing — the checks run before the retirement.
 */
/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
The shared idle-check partition used by both conditional seeds. An ACTIVE-state row is one of three things:

  - the caller's own named predecessor, which the handoff retires explicitly (`retirePredecessorId`);
  - a `kind:'task'` claim whose lease provably cannot be defending it (`isWorkItemClaimProvenNonLive`),
    which stops being a reason to refuse the install and is disposed of below, in THIS transaction;
  - anything else, which still blocks the seed exactly as it did before this option existed.

Why retirement is part of the exclusion and not optional: `idx_workflow_work_items_one_active_task_continuation`
permits ONE active `kind:'task'` row per task, so installing a successor beside a still-`running` row would
raise against the index rather than seed. Refusing on that is today's behaviour; excluding the dead row and
leaving it `running` would turn an admission fix into a hard write failure. The retirement therefore reuses
the decision class the file already owns — `transitionWorkflowWorkItem` inside the same task advisory lock,
exactly as the `retirePredecessorId` block does — and goes to `failed`, never deletion: a lane that blocks on
a missing result is satisfied by a delete, and `failed` keeps the merge door shut while leaving the row
re-driveable by the lane that owns a failed claim.

`failed` and not `succeeded`: this read proves the holder stopped defending the claim, nothing more. It is
not a delivery verdict, and the `last_error` token says so (`claim-read-unclaimed:<read>`, distinct from the
reconciler's `claim-reconciled:<proof>`, which names a verdict verified against reality).

`kind` is part of the gate on purpose. A `kind:'merge'` row is not what the unique index partitions and the
merge lane reads merge-row state directly, so a non-task row keeps blocking the seed: an exclusion that
would have to disposition a row this seam has no authority over is a reason to refuse, not to widen.
*/
export const CLAIM_READ_SEED_STRANDED_PLAN_REVIEW = "seed-stranded-plan-review";
export const CLAIM_READ_SEED_WORKSPACE_REVIEW = "seed-workspace-review-continuation";

/** The narrow active-row projection both seeds read; enough to decide liveness and to retire the row. */
interface ActiveClaimRow {
  id: string;
  kind: string;
  state: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  updatedAt: string | null;
  createdAt: string | null;
}

interface UnclaimedClaimRow {
  id: string;
  readId: string;
}

/** Exported for the locally-runnable partition guard (`__tests__/work-item-claim-occupancy-read.test.ts`):
 * the seeds themselves are PostgreSQL-only, but which rows they refuse on must be provable without a DB. */
export function partitionUnclaimedContinuations(
  rows: readonly ActiveClaimRow[],
  windows: WorkItemClaimLapseWindows | undefined,
  readId: string,
  namedPredecessorId?: string,
): { blocking: Array<{ id: string }>; unclaimed: UnclaimedClaimRow[] } {
  const blocking: Array<{ id: string }> = [];
  const unclaimed: UnclaimedClaimRow[] = [];
  for (const row of rows) {
    if (namedPredecessorId && row.id === namedPredecessorId) continue;
    /*
    FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315):
    A foreign row defends this slot only while it asserts a claim (`running`); an unleased `runnable` one
    neither blocks the seed nor becomes eligible for retirement here. Measured on STAS-511: a `kind='merge'`
    row in `runnable` with no lease, no retry_after and an unchanged row clock held this seed ~40 h (7 planning
    runs, 59 stalled release passes) while the index the seed exists to protect is scoped `WHERE kind = 'task'`;
    board-wide the shape is 38 `merge|runnable` rows, all unleased, oldest 143 d. A `running` foreign occupant
    still blocks and, once its lease is proven dead, is retired exactly as RUFU-772 clause 6 delivers it. A
    `runnable` TASK row still blocks as before — the armed front stays counted.
    */
    if (!defendsTaskContinuationSlot(row)) continue;
    if (isWorkItemClaimProvenNonLive(row, windows)) {
      unclaimed.push({ id: row.id, readId });
      continue;
    }
    blocking.push({ id: row.id });
  }
  return { blocking, unclaimed };
}

/**
 * Dispose of the rows the idle check excluded, inside the seed's own transaction and under the task
 * advisory lock the seed already holds. Runs AFTER every bail check — a bailed seed must still mutate
 * nothing, the same ordering `retirePredecessorId` was moved to for exactly that reason.
 */
async function retireUnclaimedContinuations(
  layer: AsyncDataLayer,
  tx: DbTransaction,
  rows: readonly UnclaimedClaimRow[],
): Promise<number> {
  let retired = 0;
  for (const row of rows) {
    await transitionWorkflowWorkItem(layer, row.id, "failed", {
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: workItemClaimReadExclusionError(row.readId),
    }, tx);
    retired += 1;
  }
  return retired;
}

/*
FNXC:WorkspaceReviewReroute 2026-08-21-19:52:
Workspace merge evidence can become stale after a completed review. The recovery owner must claim
an idle graph atomically, rather than replacing a live continuation or relying on a later sweep.
*/
export async function seedWorkspaceCodeReviewContinuationIfIdle(
  layer: AsyncDataLayer,
  input: WorkflowWorkItemUpsertInput & {
    kind: "task";
    expectedWorkflowSelection?: { workflowId: string; stepIds: string[] } | null;
    expectedTaskUpdatedAt?: string;
  },
  options: WorkItemClaimOccupancyReadOptions = {},
): Promise<{ seeded: boolean; reason?: "active-continuation" | "workflow-selection-changed" | "task-state-changed"; workItemId?: string; retiredUnclaimedCount?: number }> {
  return layer.transactionImmediate(async (tx) => withTaskWorkflowSerialization(tx, layer.projectId, input.taskId, async () => {
    /*
    FNXC:PreMergeGateRecovery 2026-09-22-02:03:
    A recovery continuation must be tied to the workflow selection that identified its missing gate.
    Selection writes share this advisory lock, so validate the selected workflow inside the seed
    transaction; a changed selection leaves the failed park intact for reclassification instead of
    seeding an unrelated review node.
    */
    if (input.expectedWorkflowSelection !== undefined) {
      const rows = await tx.select({
        workflowId: schema.project.taskWorkflowSelection.workflowId,
        stepIds: schema.project.taskWorkflowSelection.stepIds,
      }).from(schema.project.taskWorkflowSelection).where(and(
        projectScopeFor(schema.project.taskWorkflowSelection.projectId, layer.projectId),
        eq(schema.project.taskWorkflowSelection.taskId, input.taskId),
      )).limit(1);
      const row = rows[0];
      const current = row
        ? {
          workflowId: row.workflowId,
          stepIds: Array.isArray(row.stepIds) ? row.stepIds.filter((id): id is string => typeof id === "string") : [],
        }
        : null;
      const expected = input.expectedWorkflowSelection;
      if (current?.workflowId !== expected?.workflowId
        || current?.stepIds.length !== expected?.stepIds.length
        || current?.stepIds.some((id, index) => id !== expected?.stepIds[index])) {
        return { seeded: false, reason: "workflow-selection-changed" as const };
      }
    }
    /*
    FNXC:PostMergeRecovery 2026-10-01-04:43:
    Recovery may schedule a missing post-merge gate only against the task snapshot that proved
    eligibility. Fence operator holds, new evidence, and concurrent task changes under the same
    advisory lock as the idle continuation insert; a lost race performs no mutation.
    */
    if (input.expectedTaskUpdatedAt !== undefined) {
      const [task] = await tx.select({ updatedAt: schema.project.tasks.updatedAt }).from(schema.project.tasks).where(and(
        projectScopeFor(schema.project.tasks.projectId, layer.projectId),
        eq(schema.project.tasks.id, input.taskId),
      )).limit(1);
      if (!task || task.updatedAt !== input.expectedTaskUpdatedAt) return { seeded: false, reason: "task-state-changed" as const };
    }
    const active = await tx.select({
      id: schema.project.workflowWorkItems.id,
      kind: schema.project.workflowWorkItems.kind,
      state: schema.project.workflowWorkItems.state,
      leaseOwner: schema.project.workflowWorkItems.leaseOwner,
      leaseExpiresAt: schema.project.workflowWorkItems.leaseExpiresAt,
      updatedAt: schema.project.workflowWorkItems.updatedAt,
      createdAt: schema.project.workflowWorkItems.createdAt,
    }).from(schema.project.workflowWorkItems).where(and(
      projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
      eq(schema.project.workflowWorkItems.taskId, input.taskId),
      inArray(schema.project.workflowWorkItems.state, [...ACTIVE_WORKFLOW_WORK_ITEM_STATES]),
    ));
    const { blocking, unclaimed } = partitionUnclaimedContinuations(active, options.claimLiveness, CLAIM_READ_SEED_WORKSPACE_REVIEW);
    if (blocking.length > 0) return { seeded: false, reason: "active-continuation" as const };
    const retiredUnclaimedCount = await retireUnclaimedContinuations(layer, tx, unclaimed);
    const item = await upsertWorkflowWorkItem(layer, input, tx);
    return { seeded: true, workItemId: item.id, retiredUnclaimedCount };
  }));
}

export async function seedStrandedPlanReviewContinuation(
  layer: AsyncDataLayer,
  input: WorkflowWorkItemUpsertInput & { kind: "task" },
  options: { retirePredecessorId?: string } & WorkItemClaimOccupancyReadOptions = {},
): Promise<{ seeded: boolean; reason?: "active-continuation" | "plan-review-passed"; workItemId?: string; retiredUnclaimedCount?: number }> {
  return layer.transactionImmediate(async (tx) => withTaskWorkflowSerialization(tx, layer.projectId, input.taskId, async () => {
    /*
    FNXC:PlanningHandoffAtomicity 2026-08-13-03:49:
    The normal planning handoff must retire its own predecessor continuation and install the
    successor in ONE transaction under the task lock. Before this, triage announced specification
    completion BEFORE its finally block marked the plan work item terminal, so the seeder's
    all-kinds idle check saw the caller's own still-running plan row, bailed with
    "active-continuation", and the result was silently dropped — the card stranded in the hold
    column until FN-8592 self-healing re-seeded it ~10 minutes later (529 occurrences in 18 days).
    `retirePredecessorId` names the finished planning row: the idle check excludes it, and if the
    seed qualifies the row is transitioned to succeeded in the same transaction as the successor
    insert, so BOTH orderings of "announce completion" vs "finally marks terminal" converge on the
    successor being installed. A terminal or missing predecessor is not an error — it means the
    caller's finally won the race, which is fine.

    FNXC:PlanningHandoffAtomicity 2026-08-13-04:20:
    The retirement runs AFTER the bail checks, immediately before the successor insert (review
    finding: retiring first meant a bailed seed still committed the predecessor's transition,
    contradicting the "a false result mutates nothing" contract). Only the named predecessor is
    ever retired; any OTHER active row still blocks the seed and leaves the predecessor untouched.
    */
    // FNXC:StrandedHoldContinuation 2026-07-27-01:15:
    // FN-8592's all-kinds idle check is project-partitioned as well as task
    // partitioned. Task ids can collide across embedded-PG projects, so a
    // different project's continuation or review result must not block repair.
    const active = await tx.select({
      id: schema.project.workflowWorkItems.id,
      kind: schema.project.workflowWorkItems.kind,
      state: schema.project.workflowWorkItems.state,
      leaseOwner: schema.project.workflowWorkItems.leaseOwner,
      leaseExpiresAt: schema.project.workflowWorkItems.leaseExpiresAt,
      updatedAt: schema.project.workflowWorkItems.updatedAt,
      createdAt: schema.project.workflowWorkItems.createdAt,
    }).from(schema.project.workflowWorkItems).where(and(
      projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
      eq(schema.project.workflowWorkItems.taskId, input.taskId),
      inArray(schema.project.workflowWorkItems.state, [...ACTIVE_WORKFLOW_WORK_ITEM_STATES]),
    ));
    const { blocking, unclaimed } = partitionUnclaimedContinuations(
      active,
      options.claimLiveness,
      CLAIM_READ_SEED_STRANDED_PLAN_REVIEW,
      options.retirePredecessorId,
    );
    if (blocking.length > 0) return { seeded: false, reason: "active-continuation" as const };
    const taskRows = await tx.select({ workflowStepResults: schema.project.tasks.workflowStepResults }).from(schema.project.tasks).where(and(
      projectScopeFor(schema.project.tasks.projectId, layer.projectId),
      eq(schema.project.tasks.id, input.taskId),
    )).limit(1);
    const results = taskRows[0]?.workflowStepResults as WorkflowStepResult[] | null | undefined;
    if (results?.some(isPlanReviewSatisfied)) return { seeded: false, reason: "plan-review-passed" as const };
    if (options.retirePredecessorId) {
      const predRows = await tx.select().from(schema.project.workflowWorkItems).where(and(
        projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
        eq(schema.project.workflowWorkItems.id, options.retirePredecessorId),
        eq(schema.project.workflowWorkItems.taskId, input.taskId),
      )).limit(1);
      const pred = predRows[0] as WorkflowWorkItemRow | undefined;
      if (pred && !isTerminalWorkflowWorkItemState(normalizeWorkflowWorkItemState(pred.state))) {
        await transitionWorkflowWorkItem(layer, pred.id, "succeeded", { leaseOwner: null, leaseExpiresAt: null, lastError: null }, tx);
      }
    }
    const retiredUnclaimedCount = await retireUnclaimedContinuations(layer, tx, unclaimed);
    const item = await upsertWorkflowWorkItem(layer, input, tx);
    return { seeded: true, workItemId: item.id, retiredUnclaimedCount };
  }));
}

/**
 * FNXC:TaskStoreWorkflowWorkItems 2026-06-24-08:45:
 * Transition a workflow work item to a new state INSIDE a transaction, with a
 * run-audit event that commits/rolls back atomically. This is the async
 * equivalent of `transitionWorkflowWorkItem`.
 *
 * The terminal-state guard prevents transitioning a terminal item to a
 * different state.
 *
 * @param layer The async data layer (the transition runs in its own transaction).
 * @param id The work-item id.
 * @param state The target state.
 * @param patch Optional field patches (attempt, retryAfter, lease fields, etc.).
 * @returns The transitioned work item.
 */
export async function transitionWorkflowWorkItem(
  layer: AsyncDataLayer,
  id: string,
  state: WorkflowWorkItemState,
  patch: WorkflowWorkItemTransitionPatch = {},
  existingTx?: DbTransaction,
): Promise<WorkflowWorkItem> {
  // FNXC:PostgresCutover 2026-06-27-10:15:
  // Accept an optional existing transaction for outer-tx threading.
  const doWork = async (tx: DbTransaction): Promise<WorkflowWorkItem> => {
    const now = patch.now ?? new Date().toISOString();
    const existingRows = await tx
      .select()
      .from(schema.project.workflowWorkItems)
      .where(and(
        eq(schema.project.workflowWorkItems.id, id),
        projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
      ))
      .limit(1);
    const existing = existingRows[0] as WorkflowWorkItemRow | undefined;
    if (!existing) throw new Error(`Workflow work item ${id} not found`);

    const fromState = normalizeWorkflowWorkItemState(existing.state);
    /*
    FNXC:WorkflowWorkItemCas 2026-07-27-22:10 (U7, PR #2491 review — greptile P1):
    Compare-and-set no-op. The state is re-read inside this transaction, so an
    `expectedState` mismatch means another writer moved the row after the caller's
    snapshot. Return it untouched rather than overwriting: a blind write here would
    reset a `running` claim to `runnable` and let the item be claimed twice.
    Not an error — losing this race is an ordinary outcome for a snapshot-driven
    caller, and the correct response is to leave the newer state alone.
    */
    if (patch.expectedState !== undefined && fromState !== patch.expectedState) {
      return rowToWorkflowWorkItem(existing);
    }
    /*
    FNXC:WorkflowWorkItemLeaseCas 2026-09-06-01:28:
    Re-reading the owner in this transaction closes the same-state handoff gap: a stale planner may
    observe `running` after another worker has reclaimed the row, but it no longer renews or
    terminalizes that worker's lease. A mismatch is the same ordinary no-op as a state CAS loss.

    FNXC:WorkflowWorkItemLeaseCas 2026-09-06-01:52:
    The preliminary read is diagnostic only: under PostgreSQL READ COMMITTED, another process can
    replace the lease owner after that SELECT and before this UPDATE. Repeat every requested CAS in
    the UPDATE predicate itself (including SQL IS NULL owner semantics), and treat zero returned
    rows as an ordinary lost race. This prevents an old planner renewal from reclaiming a successor's
    same-state lease even when the competing writer does not participate in our advisory lock.
    */
    if (patch.expectedLeaseOwner !== undefined && existing.leaseOwner !== patch.expectedLeaseOwner) {
      return rowToWorkflowWorkItem(existing);
    }
    if (isTerminalWorkflowWorkItemState(fromState) && fromState !== state) {
      throw new Error(
        `Workflow work item ${id} is terminal (${fromState}) and cannot transition to ${state}`,
      );
    }

    const updateConditions = [
      eq(schema.project.workflowWorkItems.id, id),
      projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
    ];
    if (patch.expectedState !== undefined) {
      updateConditions.push(eq(schema.project.workflowWorkItems.state, patch.expectedState));
    }
    if (patch.expectedLeaseOwner !== undefined) {
      updateConditions.push(patch.expectedLeaseOwner === null
        ? isNull(schema.project.workflowWorkItems.leaseOwner)
        : eq(schema.project.workflowWorkItems.leaseOwner, patch.expectedLeaseOwner));
    }

    const updatedRows = await tx
      .update(schema.project.workflowWorkItems)
      .set({
        state,
        attempt: patch.attempt ?? existing.attempt,
        retryAfter: patch.retryAfter === undefined ? existing.retryAfter : patch.retryAfter,
        /*
        FNXC:StrandedContinuationDeferralHorizon 2026-11-02-12:27 (RUFU-299):
        The episode anchor rides the SAME guarded UPDATE as `retryAfter`, so a compare-and-set loss cannot
        leave an anchored episode attached to a deferral this pass failed to stamp.
        */
        deferredSince: patch.deferredSince === undefined ? existing.deferredSince : patch.deferredSince,
        leaseOwner: patch.leaseOwner === undefined ? existing.leaseOwner : patch.leaseOwner,
        leaseExpiresAt:
          patch.leaseExpiresAt === undefined ? existing.leaseExpiresAt : patch.leaseExpiresAt,
        lastError: patch.lastError === undefined ? existing.lastError : patch.lastError,
        blockedReason: patch.blockedReason === undefined ? existing.blockedReason : patch.blockedReason,
        principalAgentId: patch.principalAgentId === undefined ? existing.principalAgentId : patch.principalAgentId,
        workflowRole: patch.workflowRole === undefined ? existing.workflowRole : patch.workflowRole,
        authorityKind: patch.authorityKind === undefined ? existing.authorityKind : patch.authorityKind,
        nodeInstanceId: patch.nodeInstanceId === undefined ? existing.nodeInstanceId : patch.nodeInstanceId,
        updatedAt: now,
      })
      .where(and(...updateConditions))
      .returning();

    let updated = updatedRows[0] as WorkflowWorkItemRow | undefined;
    if (!updated) {
      const currentRows = await tx
        .select()
        .from(schema.project.workflowWorkItems)
        .where(and(
          eq(schema.project.workflowWorkItems.id, id),
          projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
        ))
        .limit(1);
      updated = currentRows[0] as WorkflowWorkItemRow | undefined;
      if (!updated) throw new Error(`Workflow work item ${id} disappeared`);
      return rowToWorkflowWorkItem(updated);
    }

    /*
    FNXC:EventDrivenDispatch 2026-09-18-00:40:
    FN-519 — same commit-correct wake as the upsert above. Reached only past the compare-and-set:
    the lost-CAS path returns from the re-read branch before this point, so a wake can never
    advertise a claim this transition did not actually win.
    */
    if (state === "runnable" || state === "retrying") {
      await notifyDispatchWakeWithinTransaction(tx, {
        projectId: layer.projectId ?? "",
        reason: "continuation",
        taskId: updated.taskId,
      });
    }

    // Run-audit event inside the same transaction.
    await recordRunAuditEventWithinTransaction(tx, {
      taskId: updated.taskId,
      agentId: "system",
      runId: updated.runId,
      domain: "database",
      mutationType: "workflowWorkItem:transition",
      target: updated.id,
      metadata: {
        id: updated.id,
        fromState,
        toState: state,
        attempt: updated.attempt,
      },
    });

    return rowToWorkflowWorkItem(updated);
  };
  // A transition can move an item from a non-active state to an ACTIVE state;
  // resolve its owner before taking the shared lock so it participates in the
  // same FN-8592 serialization protocol as inserts.
  const serialized = async (tx: DbTransaction): Promise<WorkflowWorkItem> => {
    const owner = await tx.select({ taskId: schema.project.workflowWorkItems.taskId })
      .from(schema.project.workflowWorkItems)
      .where(and(
        eq(schema.project.workflowWorkItems.id, id),
        projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
      ))
      .limit(1);
    const taskId = owner[0]?.taskId;
    if (!taskId) return doWork(tx);
    return withTaskWorkflowSerialization(tx, layer.projectId, taskId, () => doWork(tx));
  };
  return existingTx ? serialized(existingTx) : layer.transactionImmediate(serialized);
}

/**
 * FNXC:TaskStoreWorkflowWorkItems 2026-06-24-08:50:
 * List due workflow work items: items whose retryAfter has passed (or is null)
 * and whose lease has expired (or is null), optionally filtered by kinds and
 * states. This is the scheduler's due-poll query.
 *
 * FNXC:TaskQueueOrder 2026-09-17-12:07:
 * FN-509 orders the due set by the owning TASK's queue rank before the LIMIT, so a boosted card's
 * continuation is found even when it starts beyond the bound. Within one task the work items keep
 * their own `created_at` order, because a task's continuations are CAUSAL: reordering them would
 * run a later graph step before the one it depends on. The task rank only decides which task's
 * work is reached first.
 */
export async function listDueWorkflowWorkItems(
  db: AsyncDataLayer["db"] | DbTransaction,
  filter: WorkflowWorkItemDueFilter = {},
): Promise<WorkflowWorkItem[]> {
  const now = filter.now ?? new Date().toISOString();
  const conditions = [
    projectScopeFor(schema.project.workflowWorkItems.projectId, filter.projectId),
    // retryAfter is null OR retryAfter <= now.
    or(
      sql`${schema.project.workflowWorkItems.retryAfter} IS NULL`,
      lte(schema.project.workflowWorkItems.retryAfter, now),
    ),
    // leaseExpiresAt is null OR leaseExpiresAt <= now.
    or(
      sql`${schema.project.workflowWorkItems.leaseExpiresAt} IS NULL`,
      lte(schema.project.workflowWorkItems.leaseExpiresAt, now),
    ),
  ];

  if (filter.kinds && filter.kinds.length > 0) {
    conditions.push(inArray(schema.project.workflowWorkItems.kind, filter.kinds));
  }
  if (filter.states && filter.states.length > 0) {
    conditions.push(inArray(schema.project.workflowWorkItems.state, filter.states));
  }
  /*
  FNXC:SlaveNodeScopeDrain 2026-12-14-08:16:
  Node-scoped due poll. The tasks join above is a LEFT JOIN, so an item whose task is absent (an orphan)
  or routed to ANOTHER node has `tasks.node_id` NULL or different and drops out here — exactly the slave
  contract (`isTaskRoutedToThisNode`): a slave acts only on tasks whose node_id equals its own. Pushed
  into the WHERE before `limit` so the batch window is computed over the scoped set. Orphans are excluded
  by design; the master's unscoped drain still enumerates and cancels them.
  */
  if (filter.nodeId) {
    conditions.push(eq(schema.project.tasks.nodeId, filter.nodeId));
  }

  const query = db
    .select({ item: schema.project.workflowWorkItems })
    .from(schema.project.workflowWorkItems)
    .leftJoin(
      schema.project.tasks,
      and(
        eq(schema.project.tasks.id, schema.project.workflowWorkItems.taskId),
        eq(schema.project.tasks.projectId, schema.project.workflowWorkItems.projectId),
      ),
    )
    .where(and(...conditions))
    .orderBy(...taskQueueOrderBy(), asc(schema.project.workflowWorkItems.createdAt));

  const rows = filter.limit
    ? await query.limit(filter.limit)
    : await query;
  return (rows as Array<{ item: WorkflowWorkItemRow }>).map((row) => rowToWorkflowWorkItem(row.item));
}

/*
FNXC:WorkItemClaimLease 2026-11-26-09:31 (RUFU-1222):
`workflow_work_items` already stored WHO holds a `running` claim and UNTIL WHEN, and nothing read the
second column. Measured 2026-11-25 18:58Z: 119 of 150 `state='running'` rows carried an expiry that was
already past (worst 70 days) while the row still asserted liveness to every recovery lane, and the four
claims held by LIVE executor sessions carried `lease_expires_at = NULL` — the one shape where a dead
claim and a live claim are literally indistinguishable once the in-process `executingTaskLock` dies with
its process.

A lease means something only while a live holder renews it, so renewal is a STORE seam rather than a
caller habit. The holder names itself the way it claimed (`lease_owner`) and extends every `running`
claim it owns on one card. Per-(card, owner) is the right unit and not an simplification: a graph run
replaces its own continuation row through `replaceActiveTaskWorkflowContinuation` (the durable principal
fence retires the row the run resumed), so a timer keyed on an item id would keep renewing a row that no
longer exists while the run's actual claim lapsed.

Two predicates make the write safe against the lane that reads it:
- `lease_owner = ?` — a holder extends only its own claim, never one another process already took over.
- `state = 'running'` — once any lane retires the row (reclaim, the RUFU-1222 reconciliation, a terminal
  graph disposition), a straggling timer writes nothing. Renewal keeps a LIVE claim alive; it can never
  resurrect a retired one. That ordering is what lets a sweep act on an expired lease without racing a
  zombie back into existence.
*/
export async function renewWorkItemClaimLeases(
  layer: AsyncDataLayer,
  input: { taskId: string; leaseOwner: string; leaseDurationMs: number; now?: string },
): Promise<{ renewed: number; leaseExpiresAt: string }> {
  if (!input.leaseOwner) {
    throw new Error(`renewWorkItemClaimLeases requires a leaseOwner (task ${input.taskId})`);
  }
  if (!(input.leaseDurationMs > 0)) {
    throw new Error(`renewWorkItemClaimLeases leaseDurationMs must be > 0 (received ${input.leaseDurationMs})`);
  }
  const now = input.now ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(now))) {
    throw new Error(`renewWorkItemClaimLeases requires a parseable now (received ${now})`);
  }
  const leaseExpiresAt = new Date(Date.parse(now) + input.leaseDurationMs).toISOString();
  return layer.transactionImmediate(async (tx) =>
    withTaskWorkflowSerialization(tx, layer.projectId, input.taskId, async () => {
      const rows = await tx
        .update(schema.project.workflowWorkItems)
        .set({ leaseExpiresAt, updatedAt: now })
        .where(and(
          projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
          eq(schema.project.workflowWorkItems.taskId, input.taskId),
          eq(schema.project.workflowWorkItems.leaseOwner, input.leaseOwner),
          eq(schema.project.workflowWorkItems.state, "running"),
        ))
        .returning({ id: schema.project.workflowWorkItems.id });
      return { renewed: rows.length, leaseExpiresAt };
    }),
  );
}

/*
FNXC:WorkItemClaimLease 2026-11-26-09:31 (RUFU-1222):
The CANDIDATE query for the reconciliation sweep: `running` claims whose lease cannot be defending them.
This is deliberately a candidate scan and not a verdict — it selects WHICH claims get verified against
reality, and never resolves one. Two shapes are lapsed for two different reasons:

1. An expiry in the past, once a grace window on top of it has also passed. The grace is not politeness:
   a renewal that was already in flight when the sweep read the row must not lose to the sweep, and the
   sweep's own write is separately CAS-guarded on the expiry it read, so the grace keeps the two from
   disagreeing about a row neither has decided.
2. NO expiry at all (`lease_expires_at IS NULL`) — the pre-fix executor shape, and the shape the card
   measured as "where the lease is most needed, it is never written". A NULL expiry is not evidence of
   death, so it is only a candidate after the row's OWN clock (`updated_at`, never the shared task clock
   any writer bumps) ages past a floor wide enough to outlast any legitimate claim. Every claim this
   build writes carries an expiry, so this branch retires legacy rows and nothing else.

An unparseable expiry is NOT a candidate. `lease_expires_at <= bound` over text would answer that question
with a collation comparison and call a corrupt timestamp ancient, which is the RUFU-476 direction this
family refuses: absence of evidence is never proof of absence.
*/
export interface WorkItemClaimLapsedFilter {
  /** ISO instant the sweep is running at. Injectable so a test owns the clock. */
  now?: string;
  /** Slack added AFTER `lease_expires_at` before a claim becomes a candidate (default 0). */
  graceMs?: number;
  /** Age of the row's own clock required for a claim that never carried an expiry (default 0). */
  unattributedFloorMs?: number;
  kinds?: readonly string[];
  limit?: number;
}

export async function listLapsedWorkItemClaims(
  layer: AsyncDataLayer,
  filter: WorkItemClaimLapsedFilter = {},
): Promise<WorkflowWorkItem[]> {
  const now = filter.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`listLapsedWorkItemClaims requires a parseable now (received ${now})`);
  }
  const expiredBefore = new Date(nowMs - Math.max(0, filter.graceMs ?? 0)).toISOString();
  const unattributedBefore = new Date(nowMs - Math.max(0, filter.unattributedFloorMs ?? 0)).toISOString();
  const conditions = [
    projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
    eq(schema.project.workflowWorkItems.state, "running"),
    or(
      and(
        sql`${schema.project.workflowWorkItems.leaseExpiresAt} IS NOT NULL`,
        lte(schema.project.workflowWorkItems.leaseExpiresAt, expiredBefore),
      ),
      and(
        isNull(schema.project.workflowWorkItems.leaseExpiresAt),
        lte(schema.project.workflowWorkItems.updatedAt, unattributedBefore),
      ),
    ),
  ];
  if (filter.kinds && filter.kinds.length > 0) {
    conditions.push(inArray(schema.project.workflowWorkItems.kind, filter.kinds as string[]));
  }
  const query = layer.db
    .select()
    .from(schema.project.workflowWorkItems)
    .where(and(...conditions))
    .orderBy(asc(schema.project.workflowWorkItems.createdAt));
  const rows = (filter.limit ? await query.limit(filter.limit) : await query) as WorkflowWorkItemRow[];
  return rows.map(rowToWorkflowWorkItem);
}

/*
FNXC:WorkItemClaimLease 2026-11-26-09:31 (RUFU-1222):
Retire ONE lapsed claim, compare-and-set on exactly what the verifying pass read. The guard is the whole
contract: `state = 'running'` plus both lease columns matching means the row nobody has renewed, claimed,
or retired since the verification ran is still the row that was verified, and the transition is the
sweep's to make. Any drift returns `null` — a renewed lease, a different owner, or a row another lane
already dispositioned — and the caller must NOT retry harder: someone else answered this claim.

The row goes to `failed` with the deciding proof in `last_error`, never to deletion, for the reason
FN-8492 established for the neighbouring table: a lane that blocks on a missing/failed result is satisfied
by a delete, so removing evidence silently opens a door. `failed` keeps the door shut and leaves the card
legitimately re-driveable by the lane that owns a failed row.
*/
export async function retireLapsedWorkItemClaim(
  layer: AsyncDataLayer,
  input: {
    itemId: string;
    expectedLeaseOwner: string | null;
    expectedLeaseExpiresAt: string | null;
    lastError: string;
    at?: string;
  },
): Promise<WorkflowWorkItem | null> {
  const at = input.at ?? new Date().toISOString();
  return layer.transactionImmediate(async (tx) => {
    const ownerRows = await tx
      .select({ taskId: schema.project.workflowWorkItems.taskId })
      .from(schema.project.workflowWorkItems)
      .where(and(
        eq(schema.project.workflowWorkItems.id, input.itemId),
        projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
      ))
      .limit(1);
    const taskId = ownerRows[0]?.taskId;
    if (!taskId) return null;
    return withTaskWorkflowSerialization(tx, layer.projectId, taskId, async () => {
      const updated = await tx
        .update(schema.project.workflowWorkItems)
        .set({
          state: "failed",
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError: input.lastError,
          updatedAt: at,
        })
        .where(and(
          eq(schema.project.workflowWorkItems.id, input.itemId),
          projectScopeFor(schema.project.workflowWorkItems.projectId, layer.projectId),
          eq(schema.project.workflowWorkItems.state, "running"),
          sql`${schema.project.workflowWorkItems.leaseOwner} IS NOT DISTINCT FROM ${input.expectedLeaseOwner}`,
          sql`${schema.project.workflowWorkItems.leaseExpiresAt} IS NOT DISTINCT FROM ${input.expectedLeaseExpiresAt}`,
        ))
        .returning();
      const row = updated[0] as WorkflowWorkItemRow | undefined;
      return row ? rowToWorkflowWorkItem(row) : null;
    });
  });
}

// ── Completion handoff markers ───────────────────────────────────────

/**
 * FNXC:TaskStoreWorkflowWorkItems 2026-06-24-08:55:
 * Record a completion-handoff marker for a task. This is the async equivalent
 * of `recordCompletionHandoff`. The marker indicates that a task's completion
 * was accepted by a downstream consumer (the engine handoff path). The
 * `taskId` is the primary key, so a re-record is an idempotent upsert.
 *
 * @param db The Drizzle instance.
 * @param taskId The task whose completion was handed off.
 * @param source The handoff source (e.g. 'engine', 'manual').
 * @param acceptedAt The acceptance timestamp (defaults to now).
 */
export async function recordCompletionHandoff(
  db: AsyncDataLayer["db"] | DbTransaction,
  taskId: string,
  source: string,
  acceptedAt?: string,
): Promise<void> {
  const now = acceptedAt ?? new Date().toISOString();
  await db
    .insert(schema.project.completionHandoffMarkers)
    .values({
      taskId,
      acceptedAt: now,
      source,
    })
    .onConflictDoUpdate({
      target: [
        schema.project.completionHandoffMarkers.projectId,
        schema.project.completionHandoffMarkers.taskId,
      ],
      set: {
        acceptedAt: now,
        source,
      },
    });
}

/**
 * Read the completion-handoff marker for a task. Returns `null` if none.
 */
export async function getCompletionHandoffMarker(
  db: AsyncDataLayer["db"] | DbTransaction,
  taskId: string,
): Promise<{ taskId: string; acceptedAt: string; source: string } | null> {
  const rows = await db
    .select()
    .from(schema.project.completionHandoffMarkers)
    .where(eq(schema.project.completionHandoffMarkers.taskId, taskId))
    .limit(1);
  const row = rows[0];
  return row
    ? { taskId: row.taskId, acceptedAt: row.acceptedAt, source: row.source }
    : null;
}

/**
 * Delete the completion-handoff marker for a task (used on un-archive / re-open).
 */
export async function clearCompletionHandoffMarker(
  db: AsyncDataLayer["db"] | DbTransaction,
  taskId: string,
): Promise<void> {
  await db
    .delete(schema.project.completionHandoffMarkers)
    .where(eq(schema.project.completionHandoffMarkers.taskId, taskId));
}
