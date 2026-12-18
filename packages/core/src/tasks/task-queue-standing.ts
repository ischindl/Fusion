/*
FNXC:QueueStanding 2026-12-18-04:46:
RUFU-1089: the readable answer to "is this card boosted, is the boost still effective, and who is
holding my lane's slot" - a question that previously existed only as a SQL query an agent is not
allowed to run. This resolver answers it from the SAME authorities the engine already uses, and
re-derives none of them:

- Rank comes from the DISPATCH order (`listTaskQueuePage` with `order: "queue"`, the order
  `compareTasksByQueueOrder` defines and the scheduler admits work in). The board's display /
  attention order (RUFU-526) is NEVER quoted as a rank here - a rank answer from the display order
  would silently renumber a tool answer whenever the display ladder changes.
- Boost effectiveness comes from `resolveEffectiveQueueBoost`, the single place that decides
  whether a stored rank is still in force.
- Lane capacity comes from `resolveColumnCapacity` + `resolveWipBudgetColumns`, the same pair the
  scheduler's in-txn check and the hold/release sweep sum their live counts across. This module
  adds no new capacity classifier.
- "Why is it not starting" is reported verbatim from `Task.stallReason` (the RUFU-174/RUFU-372
  hydration), never from a second classifier.

Honest absence (the RUFU-372 rule): a fact that could not be measured reports
`measured: false` with a fixed reason. A missing async backend never reads as "rank 1" and an
unreadable lane never reads as zero occupants.
*/
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import {
  normalizeTaskQueueBoost,
  resolveEffectiveQueueBoost,
  resolveTaskColumnEntryAt,
  type TaskQueueBoost,
} from "./task-queue-order.js";
import { resolveWorkflowIrForTask } from "../workflows/workflow-ir-resolver.js";
import { resolveColumnCapacity, resolveWipBudgetColumns } from "../workflows/workflow-capacity.js";

/** Hard cap on the scanned queue window. A target outside it reports `located: false` with the
 *  scanned count; a rank is never guessed from a truncated window. */
const STANDING_SCAN_LIMIT = 200;
/** Hard cap on the reported slot holders. */
const STANDING_HOLDER_LIMIT = 10;

/** Why a stored boost is not in force right now. `none` covers both "effective" and "absent". */
export type QueueStandingInertReason = "column" | "columnEntryAt" | "workflow" | "none";

export interface QueueStandingBoostState {
  /** A rank record exists on the card, effective or not. */
  present: boolean;
  /** The rank is in force for this card's current stay. */
  effective: boolean;
  sequence: string | null;
  inertReason: QueueStandingInertReason;
}

/** The dispatch-order rank half. `orderBasis` is always `"dispatch"`: the display order is not a
 *  ranking authority for this answer. */
export type QueueStandingRankResult =
  | {
      measured: true;
      located: boolean;
      position: number | null;
      aheadCount: number | null;
      behindCount: number | null;
      scannedCount: number;
      total: number;
      orderBasis: "dispatch";
    }
  | { measured: false; reason: "no-async-backend" | "read-failed" };

export interface QueueStandingSlotHolder {
  taskId: string;
  status: string | null;
  /** Age of the holder's current stay in milliseconds; null when unparseable. */
  ageMs: number | null;
  /** The holder's own `stallReason.code` when the read hydrated one; null otherwise. */
  stallCode: string | null;
}

export type QueueStandingLaneResult =
  | {
      measured: true;
      column: string;
      /** Columns sharing this lane's capacity budget (RUFU/KTD-9 budget keying). */
      budgetColumns: string[];
      capacity: {
        /** True when the lane carries a capacity (`wip`/`countsTowardWip`) trait. */
        hasTrait: boolean;
        /** Finite effective limit, or null when the trait is absent or the limit is infinite. */
        limit: number | null;
        /** Live tasks across the budget columns; null when the occupant read failed. */
        occupantCount: number | null;
        /** Remaining slots when both the limit and the count are known; null otherwise. */
        remaining: number | null;
      };
      /** Bounded (<= 10) oldest-first list of the lane's occupants - the slot holders. */
      slotHolders: QueueStandingSlotHolder[];
    }
  | { measured: false; reason: "no-async-backend" | "read-failed" };

export interface QueueStandingStall {
  code: string;
  reason: string;
}

export interface TaskQueueStanding {
  taskId: string;
  /** False when no such card exists; every half then reports what it could measure (nothing). */
  found: boolean;
  column: string | null;
  boost: QueueStandingBoostState | null;
  rank: QueueStandingRankResult | null;
  lane: QueueStandingLaneResult | null;
  /** The card's own `stallReason`, verbatim - the "why is it not starting" field. */
  stall: QueueStandingStall | null;
}

/** The dispatch-order rank read shared by the standing answer and the boost service's post-write
 *  rank facts. Throws nothing: every failure shape is reported, never raised. */
export async function readQueueRank(store: TaskStore, task: Task): Promise<QueueStandingRankResult> {
  if (!store.asyncLayer) return { measured: false, reason: "no-async-backend" };
  try {
    const page = await store.listTaskQueuePage({
      columns: [task.column],
      order: "queue",
      limit: STANDING_SCAN_LIMIT,
    });
    const index = page.tasks.findIndex((candidate) => candidate.id === task.id);
    if (index < 0) {
      return {
        measured: true,
        located: false,
        position: null,
        aheadCount: null,
        behindCount: null,
        scannedCount: page.tasks.length,
        total: page.total,
        orderBasis: "dispatch",
      };
    }
    return {
      measured: true,
      located: true,
      position: index + 1,
      aheadCount: index,
      behindCount: Math.max(0, page.total - (index + 1)),
      scannedCount: page.tasks.length,
      total: page.total,
      orderBasis: "dispatch",
    };
  } catch {
    return { measured: false, reason: "read-failed" };
  }
}

function resolveInertReason(
  task: Task,
  boost: TaskQueueBoost | null,
  workflowId: string,
): QueueStandingInertReason {
  if (!boost) return "none";
  if (boost.column !== task.column) return "column";
  if (boost.columnEntryAt !== resolveTaskColumnEntryAt(task)) return "columnEntryAt";
  if (boost.workflowId !== workflowId) return "workflow";
  return "none";
}

function holderAgeMs(task: Task, now: number): number | null {
  const stamp = Date.parse(task.columnMovedAt ?? task.createdAt ?? "");
  return Number.isFinite(stamp) ? Math.max(0, now - stamp) : null;
}

/**
 * The full standing answer for one card: boost state, dispatch rank, lane capacity with slot
 * holders, and the card's stall reason. Every half degrades to an explicit `measured: false`
 * rather than guessing.
 */
export async function resolveTaskQueueStanding(store: TaskStore, taskId: string): Promise<TaskQueueStanding> {
  const task = await store.getTask(taskId);
  if (!task) {
    // A card that does not exist measures nothing: every half is null, never a guessed shape.
    return { taskId, found: false, column: null, boost: null, rank: null, lane: null, stall: null };
  }

  const selection = await store.getTaskWorkflowSelectionAsync?.(task.id);
  const workflowId = selection?.workflowId ?? (await store.getDefaultWorkflowId?.()) ?? "builtin:coding";

  /*
  Boost state: `present` is the stored record, `effective` is the single effectiveness authority.
  A present-but-inert record reports WHY (column moved, stay marker moved, workflow changed).
  */
  const stored = normalizeTaskQueueBoost(task.queueBoost);
  const effective = resolveEffectiveQueueBoost(task, { workflowId });
  const boost: QueueStandingBoostState = {
    present: Boolean(stored),
    effective: Boolean(effective),
    sequence: stored?.sequence ?? null,
    inertReason: stored && !effective ? resolveInertReason(task, stored, workflowId) : "none",
  };

  const rank = await readQueueRank(store, task);

  /*
  Lane facts: capacity from the shared resolver pair, occupants from a bounded live-task read of
  the budget columns. A workflow-IR failure degrades the whole lane half to `measured: false`
  rather than answering with a guessed capacity.
  */
  let lane: QueueStandingLaneResult;
  try {
    const ir = await resolveWorkflowIrForTask(store, task.id);
    const settings = await store.getSettings?.();
    const capacity = resolveColumnCapacity(ir, task.column, settings);
    const budgetColumns = capacity.hasCapacity ? resolveWipBudgetColumns(ir, task.column) : [task.column];

    let occupants: Task[] | null = null;
    try {
      occupants = await store.listTasks({
        columns: budgetColumns,
        includeArchived: false,
        slim: true,
        limit: STANDING_SCAN_LIMIT,
      });
    } catch {
      occupants = null;
    }

    const now = Date.now();
    const sorted = occupants
      ? [...occupants].sort((a, b) => {
          const aTime = Date.parse(a.columnMovedAt ?? a.createdAt ?? "") || 0;
          const bTime = Date.parse(b.columnMovedAt ?? b.createdAt ?? "") || 0;
          return aTime - bTime;
        })
      : [];
    const slotHolders: QueueStandingSlotHolder[] = sorted.slice(0, STANDING_HOLDER_LIMIT).map((occupant) => ({
      taskId: occupant.id,
      status: occupant.status ?? null,
      ageMs: holderAgeMs(occupant, now),
      stallCode: occupant.stallReason?.code ?? null,
    }));

    const limit = capacity.hasCapacity && Number.isFinite(capacity.limit) ? capacity.limit : null;
    lane = {
      measured: true,
      column: task.column,
      budgetColumns,
      capacity: {
        hasTrait: capacity.hasCapacity,
        limit,
        occupantCount: occupants ? occupants.length : null,
        remaining: limit !== null && occupants ? Math.max(0, limit - occupants.length) : null,
      },
      slotHolders,
    };
  } catch {
    lane = { measured: false, reason: "read-failed" };
  }

  const stall = task.stallReason
    ? { code: task.stallReason.code, reason: task.stallReason.reason }
    : null;

  return { taskId, found: true, column: task.column, boost, rank, lane, stall };
}