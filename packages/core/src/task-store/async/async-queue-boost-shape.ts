import { sql } from "drizzle-orm";
import type { TaskStore } from "../../store.js";
import { projectOwnershipPartition } from "../../postgres/data-layer.js";
import { decodeStoredQueueBoost, resolveTaskColumnEntryAt, type TaskQueueBoost } from "../../tasks/task-queue-order.js";
import { acquireTaskAdvisoryXactLock } from "../task-advisory-lock.js";

/*
FNXC:TaskQueueBoostEncoding 2026-12-21-20:52 (RUFU-1250):
The strict read authority stays unchanged. This module is the narrow write-side recovery for rows whose
queue_boost is one JSON layer too deep; it never unwraps a value for a reader and never invents a rank.
*/

export const QUEUE_BOOST_REPAIR_PAGE_SIZE = 200;
export const QUEUE_BOOST_REPAIR_MAX_ROWS = 1_000;

export interface QueueBoostEncodingRepairOptions {
  /** Test/operator bound; production values are clamped to the two constants above. */
  pageSize?: number;
  maxRows?: number;
}

export interface QueueBoostEncodingRepairResult {
  unavailable: boolean;
  scannedCount: number;
  repaired: string[];
  staleScope: string[];
  unrepairable: string[];
  racedCount: number;
  hasMore: boolean;
}

interface CandidateRow {
  id: string;
  rawBody: string;
  column: string;
  columnMovedAt: string | null;
  createdAt: string;
}

type CandidateDecision =
  | { kind: "repaired"; boost: TaskQueueBoost; rawBody: string; column: string; columnEntryAt: string }
  | { kind: "stale-scope" }
  | { kind: "unrepairable" }
  | { kind: "raced" };

function unavailableResult(): QueueBoostEncodingRepairResult {
  return {
    unavailable: true,
    scannedCount: 0,
    repaired: [],
    staleScope: [],
    unrepairable: [],
    racedCount: 0,
    hasMore: false,
  };
}

function boundedPositiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.floor(value), maximum));
}

function candidateDecision(row: CandidateRow): CandidateDecision {
  const stored = decodeStoredQueueBoost(row.rawBody);
  if (stored.encoding === "malformed" || !stored.boost) return { kind: "unrepairable" };
  if (stored.encoding !== "double-encoded" || !stored.boost) return { kind: "raced" };
  const columnEntryAt = resolveTaskColumnEntryAt({
    columnMovedAt: row.columnMovedAt ?? undefined,
    createdAt: row.createdAt,
  });
  if (stored.boost.column !== row.column || stored.boost.columnEntryAt !== columnEntryAt) {
    return { kind: "stale-scope" };
  }
  return {
    kind: "repaired",
    boost: stored.boost,
    rawBody: row.rawBody,
    column: row.column,
    columnEntryAt,
  };
}

async function readCandidate(
  handle: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  projectId: string,
  id?: string,
  afterId?: string,
  limit?: number,
): Promise<CandidateRow[]> {
  const conditions = [
    sql`project_id = ${projectId}`,
    sql`deleted_at IS NULL`,
    sql`jsonb_typeof(queue_boost) = 'string'`,
  ];
  if (id !== undefined) conditions.push(sql`id = ${id}`);
  if (afterId !== undefined) conditions.push(sql`id > ${afterId}`);
  const rows = await handle.execute(sql`
    SELECT id,
           queue_boost #>> '{}' AS raw_body,
           "column",
           column_moved_at,
           created_at
      FROM project.tasks
     WHERE ${sql.join(conditions, sql` AND `)}
     ORDER BY id ASC
     ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
  `);
  return ((rows ?? []) as unknown as Array<{
    id: string;
    raw_body: string;
    column: string;
    column_moved_at: string | null;
    created_at: string;
  }>).map((row) => ({
    id: row.id,
    rawBody: row.raw_body,
    column: row.column,
    columnMovedAt: row.column_moved_at,
    createdAt: row.created_at,
  }));
}

async function repairCandidate(
  store: TaskStore,
  projectId: string,
  candidate: CandidateRow,
): Promise<CandidateDecision> {
  return store.withTaskLock(candidate.id, async () => {
    const layer = store.getAsyncLayer();
    if (!layer) return { kind: "raced" as const };
    return layer.transactionImmediate(async (tx) => {
      await acquireTaskAdvisoryXactLock(tx, projectId, candidate.id);
      const currentRows = await readCandidate(tx, projectId, candidate.id);
      const current = currentRows[0];
      if (!current) return { kind: "raced" as const };
      const decision = candidateDecision(current);
      if (decision.kind !== "repaired") return decision;
      const updated = await tx.execute(sql`
        UPDATE project.tasks
           SET queue_boost = ${JSON.stringify(decision.boost)}::jsonb
         WHERE project_id = ${projectId}
           AND id = ${candidate.id}
           AND deleted_at IS NULL
           AND jsonb_typeof(queue_boost) = 'string'
           AND queue_boost #>> '{}' = ${decision.rawBody}
           AND "column" = ${decision.column}
           AND COALESCE(column_moved_at, created_at) = ${decision.columnEntryAt}
         RETURNING id
      `);
      return (updated?.length ?? 0) === 1 ? decision : { kind: "raced" as const };
    });
  });
}

/*
FNXC:TaskQueueBoostEncoding 2026-12-21-20:52 (RUFU-1250):
One invocation scans at most 1000 candidate rows in 200-row keyset pages. The scan and every UPDATE are
project-fenced. The per-row transaction re-reads under the same task/advisory lock order as boostTaskImpl;
the raw-body, string-shape and current-stay predicates make a zero-row UPDATE a race, never a repair.
*/
export async function reconcileQueueBoostEncodingAsync(
  store: TaskStore,
  options: QueueBoostEncodingRepairOptions = {},
): Promise<QueueBoostEncodingRepairResult> {
  const layer = store.getAsyncLayer();
  if (!layer || !layer.projectId?.trim()) return unavailableResult();
  const projectId = projectOwnershipPartition(layer.projectId);
  const pageSize = boundedPositiveInteger(options.pageSize, QUEUE_BOOST_REPAIR_PAGE_SIZE, QUEUE_BOOST_REPAIR_PAGE_SIZE);
  const maxRows = boundedPositiveInteger(options.maxRows, QUEUE_BOOST_REPAIR_MAX_ROWS, QUEUE_BOOST_REPAIR_MAX_ROWS);
  const result: QueueBoostEncodingRepairResult = {
    unavailable: false,
    scannedCount: 0,
    repaired: [],
    staleScope: [],
    unrepairable: [],
    racedCount: 0,
    hasMore: false,
  };

  let afterId: string | undefined;
  let lastPageFull = false;
  while (result.scannedCount < maxRows) {
    const limit = Math.min(pageSize, maxRows - result.scannedCount);
    const rows = await readCandidate(layer.db, projectId, undefined, afterId, limit);
    lastPageFull = rows.length === limit;
    if (rows.length === 0) break;
    afterId = rows[rows.length - 1]!.id;
    for (const candidate of rows) {
      result.scannedCount += 1;
      const decision = await repairCandidate(store, projectId, candidate);
      if (decision.kind === "repaired") result.repaired.push(candidate.id);
      else if (decision.kind === "stale-scope") result.staleScope.push(candidate.id);
      else if (decision.kind === "unrepairable") result.unrepairable.push(candidate.id);
      else result.racedCount += 1;
    }
    if (!lastPageFull) break;
  }

  // A full final page (or the per-pass cap) can hide the tail. Probe once after the cursor so
  // hasMore is a continuation signal, not a guess based on page size.
  if (lastPageFull || result.scannedCount >= maxRows) {
    const tail = await readCandidate(layer.db, projectId, undefined, afterId, 1);
    result.hasMore = tail.length === 1;
  }
  return result;
}

/** Shared closed metadata projection for store-open and engine audit callers. */
export function queueBoostEncodingRepairAuditMetadata(result: QueueBoostEncodingRepairResult): Record<string, unknown> {
  const residualCount = result.staleScope.length + result.unrepairable.length + result.racedCount;
  const outcome = result.repaired.length > 0
    ? residualCount > 0 ? "mixed" : "repaired"
    : result.unrepairable.length > 0
      ? "unrepairable"
      : result.staleScope.length > 0
        ? "stale-scope"
        : "mixed";
  return {
    scannedCount: result.scannedCount,
    repairedCount: result.repaired.length,
    staleScopeCount: result.staleScope.length,
    unrepairableCount: result.unrepairable.length,
    racedCount: result.racedCount,
    truncated: result.hasMore,
    outcome,
    ...(result.repaired.length > 0 ? { repairedIds: result.repaired.slice(0, 20) } : {}),
    ...(result.staleScope.length > 0 ? { staleScopeIds: result.staleScope.slice(0, 20) } : {}),
    ...(result.unrepairable.length > 0 ? { unrepairableIds: result.unrepairable.slice(0, 20) } : {}),
  };
}
