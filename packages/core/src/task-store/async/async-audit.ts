/**
 * Async Drizzle audit / activity-log / run-audit helpers (U14).
 *
 * FNXC:TaskStoreAudit 2026-06-24-09:00:
 * Async equivalents of the sync SQLite audit, activity-log, and run-audit
 * call sites in store.ts (`insertRunAuditEventRow`, `queryRunAuditEvents`,
 * `recordActivity`, `getActivityLog`, `getTaskMovedCountsByDay`). These
 * helpers target the PostgreSQL `project.run_audit_events` and
 * `project.activity_log` tables via Drizzle.
 *
 * The run-audit-event-within-transaction behavior is provided by the data-layer
 * foundation (`recordRunAuditEventWithinTransaction` in data-layer.ts). This
 * module adds the query-side helpers (filtering, pagination, aggregation) and
 * the activity-log record/query helpers that the migrating store consumes.
 *
 * Audit mutations and run-audit events commit or roll back together because
 * both writes run inside the same `transactionImmediate(async (tx) => ...)`
 * handle. This is the atomicity contract VAL-DATA-002/003 require.
 *
 * Transition context (see library/taskstore-persistence-notes.md):
 *   `getDatabase()` still returns the sync `Database` until U15 flips it. The
 *   TaskStore facade keeps its sync audit path (the gate depends on it).
 *   These helpers are the async target the migrating store and the PostgreSQL
 *   integration tests consume.
 */
import { and, asc, count, desc, eq, gt, gte, isNotNull, lt, lte, or, sql } from "drizzle-orm";
import * as schema from "../../postgres/schema/index.js";
import { projectScopeFor, type AsyncDataLayer, type DbTransaction } from "../../postgres/data-layer.js";
import {
  recordRunAuditEventWithinTransaction,
  recordRunAuditEvent,
  type RunAuditEvent,
} from "../../postgres/data-layer.js";
import type { ActivityLogEntry, ActivityEventType, AuditReadPartialResultListener, RunAuditEventFilter } from "../../types.js";
import type { ActivityLogRow, RunAuditEventRow } from "../row-types.js";
import { RUN_AUDIT_RUN_ID_MAX_CHARS } from "../../run-audit/run-id-cap.js";

// ── Run-audit events ─────────────────────────────────────────────────

/*
FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
The default row-count cap for the three audit readers (queryRunAuditEvents, getActivityLog,
getInReviewDurationEvents). The projection already bounds row WIDTH; this bounds row COUNT, because a
200,000-row getInReviewDurationEvents read materialised every row as a JS object in the dashboard
process - one of the working sets this card exists to bound. 50,000 rows of move/audit records is
multiple years of this board's event rate; a window that crosses it is pathological and the partial-result
marker says so.

The cap is applied IN SQL on the existing projected SELECT (the read-surface ratchet forbids a second
SELECT), and a capped read fetches cap+1 rows in that same SELECT so `truncated` is a proof, not an
inference from rowCount === cap.
*/
export const AUDIT_READER_ROW_CAP = 50_000;

/**
 * FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
 * Pure cap resolution shared by the three readers: an absent/invalid/over-cap request becomes the cap
 * (with a +1 probe row so truncation is provable); a request below the cap is honoured exactly.
 */
export function resolveAuditRowCap(requested: number | undefined): { sqlLimit: number; capped: boolean } {
  const valid =
    typeof requested === "number" && Number.isFinite(requested) && requested > 0
      ? Math.floor(requested)
      : undefined;
  if (valid === undefined || valid > AUDIT_READER_ROW_CAP) {
    return { sqlLimit: AUDIT_READER_ROW_CAP + 1, capped: true };
  }
  return { sqlLimit: valid, capped: false };
}

/**
 * FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
 * Slice a capped read to the cap and report the marker to a listener that asked for more than the cap.
 * Returns the (possibly sliced) rows. Never throws: a listener that throws must not lose the result -
 * the marker is a side channel, not part of the read contract.
 */
function applyAuditRowCap<T>(
  rows: T[],
  resolution: { sqlLimit: number; capped: boolean },
  listener: AuditReadPartialResultListener | undefined,
): T[] {
  if (!resolution.capped) return rows;
  let sliced = rows;
  let truncated = false;
  if (rows.length > AUDIT_READER_ROW_CAP) {
    truncated = true;
    sliced = rows.slice(0, AUDIT_READER_ROW_CAP);
  }
  try {
    listener?.({
      capped: true,
      truncated,
      cap: AUDIT_READER_ROW_CAP,
      rowCount: sliced.length,
    });
  } catch {
    // A listener failure is the caller's own; the read result stands.
  }
  return sliced;
}

/**
 * Re-export the data-layer run-audit helpers so the migrating store can import
 * them from a single task-store entry point.
 */
export { recordRunAuditEventWithinTransaction, recordRunAuditEvent };

/**
 * Convert a raw `run_audit_events` row into the public `RunAuditEvent` shape.
 * The `metadata` column is jsonb, so Drizzle returns it already-parsed.
 */
/*
FNXC:RunAuditRunIdCap 2026-11-24-20:35 (RUFU-881):
Accepts a projected row as well as a raw one. `runIdTruncated` exists only when the SELECT asked for it
(`projectRunAuditEventColumns` below), so this maps it through when present and leaves it absent otherwise -
never derived from the length of `runId`, which cannot distinguish an id that was cut to the cap from one that
was always that long.
*/
function rowToRunAuditEvent(row: RunAuditEventProjectedRow): RunAuditEvent {
  // The metadata column is jsonb in PostgreSQL (already-parsed). In SQLite it
  // was TEXT (needs JSON.parse). Handle both for transition safety.
  const metadata =
    typeof row.metadata === "string"
      ? safeJsonParse(row.metadata)
      : (row.metadata as Record<string, unknown> | null);
  return {
    id: row.id,
    timestamp: row.timestamp,
    taskId: row.taskId,
    agentId: row.agentId,
    runId: row.runId,
    ...(row.runIdTruncated === undefined ? {} : { runIdTruncated: row.runIdTruncated }),
    domain: row.domain,
    mutationType: row.mutationType,
    target: row.target,
    metadata,
  };
}

function safeJsonParse(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/*
FNXC:RunAuditRunIdCap 2026-11-24-20:35 (RUFU-881):
The run-audit read surface projects `run_id` through SQL `left()` instead of `select()`-ing the column.

Why the projection is a read-side guarantee and not just a presentation detail: the developer database holds
17,833 rows whose stored run_id is 1,025-82,889 characters (18,229 rows carry the episode, 17,833 of them are
over the cap, and those hold 675,561,385 of the column's 808,462,553 characters), and the only fix that helps
a reader BEFORE the neutraliser reaches those rows is one that bounds what the database will put on the wire.
A JSON body can be sliced in the route and an ORM row can be mapped in JS, but both of those happen after the
bytes have crossed the socket and after V8 has allocated a string per row: the heap snapshot this card cites
held 0.92 GiB of retained run-id strings after a single audit read (7,557 nodes at 0.462 GiB plus 7,556 at
0.462 GiB).
`left(run_id, N)` runs inside the backend's scan, so at most N characters of each value are ever serialised
towards Node. The saving is the socket and the V8 heap, not the disk read - an over-threshold value lives in
its TOAST relation and `left()` still has to detoast it to compute the prefix - and that is still the whole
win, because the allocation that killed the board happened in the reader's process. `db.select()` cannot
express it - it emits a bare `select "run_id"`, which has no length function anywhere in it - so every
run-audit read names its columns.

`char_length`, not `octet_length` or `length(text)`-on-code-units: PostgreSQL counts characters, the same unit
`RUN_AUDIT_RUN_ID_MAX_CHARS` is stated in, so the SQL predicate and the TypeScript normaliser agree.

The projection carries no in-band marker (no ellipsis appended): the returned string is exactly the stored
head prefix, so a caller can compare it against a known id's prefix. The fact that it IS a truncation travels
out-of-band in the separate `runIdTruncated` boolean, which keeps `left(run_id, N)` the only expression of the
bound and makes it impossible for the projected value to exceed the cap by any suffix's width.

Because the column list is explicit, the raw `run_id` cannot appear in the SELECT list at all - which is the
property the ratchet test asserts on the generated SQL.
*/
function projectRunAuditEventColumns() {
  return {
    id: schema.project.runAuditEvents.id,
    timestamp: schema.project.runAuditEvents.timestamp,
    taskId: schema.project.runAuditEvents.taskId,
    agentId: schema.project.runAuditEvents.agentId,
    domain: schema.project.runAuditEvents.domain,
    mutationType: schema.project.runAuditEvents.mutationType,
    target: schema.project.runAuditEvents.target,
    metadata: schema.project.runAuditEvents.metadata,
    // The object key is both the JS property and the emitted SQL alias, so the projected value lands
    // as `runId` and the raw column never appears in the SELECT list at all.
    runId: sql<string>/* sql */`left(${schema.project.runAuditEvents.runId}, ${RUN_AUDIT_RUN_ID_MAX_CHARS})`,
    runIdTruncated: sql<boolean>/* sql */`(char_length(${schema.project.runAuditEvents.runId}) > ${RUN_AUDIT_RUN_ID_MAX_CHARS})`,
  };
}

/** A run-audit row as returned by {@link projectRunAuditEventColumns} - the raw row plus the projection's two extras. */
type RunAuditEventProjectedRow = RunAuditEventRow & {
  runIdTruncated?: boolean;
};

/**
 * FNXC:TaskStoreAudit 2026-06-24-09:05:
 * Query run-audit events with optional filtering by runId, taskId, agentId,
 * domain, mutationType, and timestamp range. This is the async equivalent of
 * `queryRunAuditEvents`. Ordered by timestamp DESC (newest first), with an
 * optional limit.
 *
 * @param db The Drizzle instance.
 * @param filter Optional filter (runId, taskId, agentId, domain, mutationType, startTime, endTime, limit).
 * @returns The matching run-audit events.
 */
export async function queryRunAuditEvents(
  db: AsyncDataLayer["db"] | DbTransaction,
  filter: RunAuditEventFilter = {},
  projectId?: string,
): Promise<RunAuditEvent[]> {
  /*
  FNXC:ProjectSchemaOwnership 2026-08-12-14:14:
  Run-audit events share the flat project schema, so bound runtime readers must
  classify rows by their owning project before applying audit filters. An absent
  binding deliberately remains an analytics-wide read for compatibility layers.
  */
  const conditions = [projectScopeFor(schema.project.runAuditEvents.projectId, projectId)].filter(
    (condition): condition is NonNullable<typeof condition> => condition !== undefined,
  );
  if (filter.runId) {
    conditions.push(eq(schema.project.runAuditEvents.runId, filter.runId));
  }
  if (filter.taskId) {
    conditions.push(eq(schema.project.runAuditEvents.taskId, filter.taskId));
  }
  if (filter.agentId) {
    conditions.push(eq(schema.project.runAuditEvents.agentId, filter.agentId));
  }
  if (filter.domain) {
    conditions.push(eq(schema.project.runAuditEvents.domain, filter.domain));
  }
  if (filter.mutationType) {
    conditions.push(eq(schema.project.runAuditEvents.mutationType, filter.mutationType));
  }
  if (filter.startTime) {
    conditions.push(gte(schema.project.runAuditEvents.timestamp, filter.startTime));
  }
  if (filter.endTime) {
    conditions.push(lte(schema.project.runAuditEvents.timestamp, filter.endTime));
  }

  // FNXC:TaskStoreAudit 2026-06-26-10:15:
  // Apply LIMIT in SQL, not JS. Previously the whole matching set was fetched
  // then `.slice()`d in memory; with no rotation on `run_audit_events` this
  // pulled unbounded rows over the wire. Build the WHERE/LIMIT into the SELECT
  // chain so only the requested page is transferred.
  /*
  FNXC:RunAuditRunIdCap 2026-11-24-20:35 (RUFU-881):
  Every run-audit read reaches the table through this one SELECT, so the projection is what makes the read
  guarantee hold for surfaces this card never names - `GET /api/run-audit`, the dashboard's per-task run-audit
  panel, and the run-audit CLI view all call `store.queryRunAuditEvents` and inherit the bound. Adding a
  second, unprojected SELECT is the regression; `run-audit-read-surface-ratchet.test.ts` refuses it.
  */
  const baseQuery = db
    .select(projectRunAuditEventColumns())
    .from(schema.project.runAuditEvents)
    .orderBy(desc(schema.project.runAuditEvents.timestamp));
  const filtered =
    conditions.length > 0 ? baseQuery.where(and(...conditions)) : baseQuery;
  /*
  FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
  The limit is no longer optional: an absent or over-cap request becomes the cap (+1 probe row), so an
  unbounded caller can never materialise the whole match. A caller whose own limit is below the cap is
  honoured exactly, as shipped.
  */
  const capResolution = resolveAuditRowCap(filter.limit);
  const limited = filtered.limit(capResolution.sqlLimit);
  const rows = (await limited) as RunAuditEventProjectedRow[];
  return applyAuditRowCap(rows, capResolution, filter.partialResultListener)
    .map((row) => rowToRunAuditEvent(row));
}

/**
 * Count run-audit events matching a filter. Useful for dashboards/metrics.
 *
 * FNXC:RunAuditRunIdCap 2026-11-24-19:26 (RUFU-881): exempt from the read projection by construction - this
 * selects `count()` and never projects `run_id`, so there is no string here for a long id to inflate. It still
 * FILTERS on the stored column, which is why `RunAuditEventFilter.runId`'s exact-match note applies here too.
 */
export async function countRunAuditEvents(
  db: AsyncDataLayer["db"] | DbTransaction,
  filter: RunAuditEventFilter = {},
  projectId?: string,
): Promise<number> {
  const conditions = [projectScopeFor(schema.project.runAuditEvents.projectId, projectId)].filter(
    (condition): condition is NonNullable<typeof condition> => condition !== undefined,
  );
  if (filter.runId) {
    conditions.push(eq(schema.project.runAuditEvents.runId, filter.runId));
  }
  if (filter.taskId) {
    conditions.push(eq(schema.project.runAuditEvents.taskId, filter.taskId));
  }
  if (filter.agentId) {
    conditions.push(eq(schema.project.runAuditEvents.agentId, filter.agentId));
  }
  if (filter.domain) {
    conditions.push(eq(schema.project.runAuditEvents.domain, filter.domain));
  }
  if (filter.mutationType) {
    conditions.push(eq(schema.project.runAuditEvents.mutationType, filter.mutationType));
  }
  if (filter.startTime) {
    conditions.push(gte(schema.project.runAuditEvents.timestamp, filter.startTime));
  }
  if (filter.endTime) {
    conditions.push(lte(schema.project.runAuditEvents.timestamp, filter.endTime));
  }

  const query = db
    .select({ value: count() })
    .from(schema.project.runAuditEvents);
  const rows = conditions.length > 0 ? await query.where(and(...conditions)) : await query;
  return rows[0]?.value ?? 0;
}

/**
 * Per-task count of DISTINCT merge-attempt phases, folded inside PostgreSQL.
 *
 * FNXC:ReliabilityAggregate 2026-11-06-15:18 (RUFU-871):
 * The Reliability headline needs, per task, how many distinct `metadata->>'phase'` values matching
 * `/^merge-attempt-/` appear in a time window. It used to get that by hydrating up to 50,000 complete
 * run-audit rows — each with its `metadata` jsonb — into JavaScript and folding them there. On a table
 * with 2.4 M rows that put hundreds of megabytes of fresh strings into the dashboard heap once per poll,
 * which is the retained mass the heap census named. Grouping in PostgreSQL makes the transfer one row per
 * task that attempted a merge in the window and hydrates no `metadata` at all.
 * Window bounds stay inclusive on both ends so this matches `inWindow` in the dashboard's JS fold.
 *
 * FNXC:RunAuditRunIdCap 2026-11-24-19:26 (RUFU-881): a second exempt read surface, for the same reason and
 * stated here because this is the query the intake's heap snapshot pointed at. Its projection is `task_id`
 * plus `count(distinct metadata->>'phase')` - no `run_id` crosses the wire, so this card bounds nothing here
 * and must not "help" by adding a projection this aggregate does not need.
 */
export interface MergeAttemptPhaseCount {
  taskId: string;
  phaseCount: number;
}

export async function getMergeAttemptPhaseCounts(
  db: AsyncDataLayer["db"] | DbTransaction,
  window: { since: string; until: string },
  projectId?: string,
): Promise<MergeAttemptPhaseCount[]> {
  const phaseColumn = sql`${schema.project.runAuditEvents.metadata}->>'phase'`;
  const conditions = [
    projectScopeFor(schema.project.runAuditEvents.projectId, projectId),
    eq(schema.project.runAuditEvents.domain, "git"),
    isNotNull(schema.project.runAuditEvents.taskId),
    gte(schema.project.runAuditEvents.timestamp, window.since),
    lte(schema.project.runAuditEvents.timestamp, window.until),
    sql`${phaseColumn} ~ '^merge-attempt-'`,
  ].filter((condition): condition is NonNullable<typeof condition> => condition !== undefined);

  const rows = (await db
    .select({
      taskId: schema.project.runAuditEvents.taskId,
      phaseCount: sql<number>`count(distinct ${phaseColumn})::int`,
    })
    .from(schema.project.runAuditEvents)
    .where(and(...conditions))
    .groupBy(schema.project.runAuditEvents.taskId)) as Array<{ taskId: string | null; phaseCount: number | string }>;

  return rows
    .filter((row): row is { taskId: string; phaseCount: number | string } => typeof row.taskId === "string" && row.taskId.length > 0)
    .map((row) => ({ taskId: row.taskId, phaseCount: Number(row.phaseCount) }));
}

// ── Activity log ─────────────────────────────────────────────────────

/**
 * FNXC:ReliabilityHealth 2026-07-14-16:29:
 * PostgreSQL rewrites an empty activity project id to the explicit legacy quarantine. Normalize both writes and reads identically so unbound compatibility stores can still observe their own telemetry; bound runtime stores continue using their central project id.
 */
export function activityProjectPartition(projectId: string): string {
  return projectId.trim() || "__legacy_unscoped__";
}

/**
 * Convert a raw `activity_log` row into the public `ActivityLogEntry` shape.
 * The `metadata` column is jsonb in PostgreSQL (already-parsed).
 */
function rowToActivityLogEntry(row: ActivityLogRow): ActivityLogEntry {
  // The metadata column is jsonb in PostgreSQL (already-parsed). In SQLite it
  // was TEXT (needs JSON.parse). Handle both for transition safety.
  const metadata =
    typeof row.metadata === "string"
      ? safeJsonParse(row.metadata)
      : (row.metadata as Record<string, unknown> | null);
  return {
    id: row.id,
    timestamp: row.timestamp,
    type: row.type as ActivityEventType,
    taskId: row.taskId || undefined,
    taskTitle: row.taskTitle || undefined,
    details: row.details,
    metadata: metadata ?? undefined,
  };
}

/**
 * FNXC:TaskStoreAudit 2026-06-24-09:10:
 * Record an activity-log entry. This is the async equivalent of
 * `recordActivity`. The entry is written best-effort (errors are swallowed,
 * matching the sync behavior — the activity log is non-critical and must not
 * break operations).
 *
 * @param db The Drizzle instance.
 * @param entry The activity entry (without id/timestamp, which are generated).
 * @returns The full entry with id and timestamp.
 */
export async function recordActivityLogEntry(
  db: AsyncDataLayer["db"] | DbTransaction,
  projectId: string,
  entry: Omit<ActivityLogEntry, "id" | "timestamp">,
): Promise<ActivityLogEntry> {
  const fullEntry: ActivityLogEntry = {
    ...entry,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
  };

  try {
    await db.insert(schema.project.activityLog).values({
      projectId: activityProjectPartition(projectId),
      id: fullEntry.id,
      timestamp: fullEntry.timestamp,
      type: fullEntry.type,
      taskId: fullEntry.taskId ?? null,
      taskTitle: fullEntry.taskTitle ?? null,
      details: fullEntry.details,
      // jsonb column: Drizzle serializes the JS value.
      metadata: fullEntry.metadata ?? null,
    });
  } catch {
    // Best-effort: swallow errors so the activity log never breaks operations
    // (matches the sync behavior).
  }

  return fullEntry;
}

/**
 * FNXC:TaskStoreAudit 2026-06-24-09:15:
 * Query the activity log with optional filtering by an older-than cursor and type.
 * This is the async equivalent of `getActivityLog`. Ordered by timestamp DESC
 * (newest first), with an optional limit.
 *
 * @param db The Drizzle instance.
 * @param options Optional filter (since older-than cursor, type, limit).
 * @returns The matching activity entries.
 */
export async function getActivityLog(
  db: AsyncDataLayer["db"] | DbTransaction,
  projectId: string,
  options?: { limit?: number; since?: string; type?: ActivityEventType; taskId?: string; partialResultListener?: AuditReadPartialResultListener },
): Promise<ActivityLogEntry[]> {
  /*
  FNXC:ActivityLogTaskSearch 2026-08-20-04:38:
  Task investigation must query durable history rather than filter a newest-page client cache.
  Keep the project partition predicate alongside the exact task ID so a matching ID cannot cross project isolation.
  The pagination cursor is strictly older-than because descending pages must advance toward older task events instead of repeating newer rows.
  */
  const conditions = [eq(schema.project.activityLog.projectId, activityProjectPartition(projectId))];
  if (options?.since) {
    conditions.push(lt(schema.project.activityLog.timestamp, options.since));
  }
  if (options?.type) {
    conditions.push(eq(schema.project.activityLog.type, options.type));
  }
  if (options?.taskId) {
    conditions.push(eq(schema.project.activityLog.taskId, options.taskId));
  }

  // FNXC:TaskStoreAudit 2026-06-26-10:15:
  // Apply LIMIT in SQL, not JS (same fix as getRunAuditEvents). `activity_log`
  // has no rotation, so the previous in-memory `.slice()` pulled the entire
  // matching set over the wire on every call.
  /*
  FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
  Same bounding as queryRunAuditEvents: an absent or over-cap request becomes the cap (+1 probe row).
  */
  const baseQuery = db
    .select()
    .from(schema.project.activityLog)
    .orderBy(desc(schema.project.activityLog.timestamp));
  const filtered =
    conditions.length > 0 ? baseQuery.where(and(...conditions)) : baseQuery;
  const capResolution = resolveAuditRowCap(options?.limit);
  const limited = filtered.limit(capResolution.sqlLimit);
  const rows = (await limited) as ActivityLogRow[];
  return applyAuditRowCap(rows, capResolution, options?.partialResultListener)
    .map((row) => rowToActivityLogEntry(row));
}

/**
 * FNXC:TaskStoreAudit 2026-06-24-09:20:
 * Aggregate task:moved events by day, optionally filtered by from/to column.
 * This is the async equivalent of `getTaskMovedCountsByDay`. The day is
 * extracted from the ISO timestamp via `substr(timestamp, 1, 10)` (the date
 * portion). The from/to columns are extracted from the jsonb `metadata` via
 * the `->>` operator.
 *
 * @param db The Drizzle instance.
 * @param options The time window (since, until) and optional column filters.
 * @returns A map of day (YYYY-MM-DD) → count.
 */
export async function getTaskMovedCountsByDay(
  db: AsyncDataLayer["db"] | DbTransaction,
  projectId: string,
  options: { since: string; until: string; fromColumn?: string; toColumn?: string },
): Promise<Record<string, number>> {
  const conditions = [
    eq(schema.project.activityLog.projectId, activityProjectPartition(projectId)),
    eq(schema.project.activityLog.type, "task:moved"),
    gte(schema.project.activityLog.timestamp, options.since),
    lte(schema.project.activityLog.timestamp, options.until),
  ];
  if (options.fromColumn) {
    conditions.push(
      sql`${schema.project.activityLog.metadata}->>'from' = ${options.fromColumn}`,
    );
  }
  if (options.toColumn) {
    conditions.push(
      sql`${schema.project.activityLog.metadata}->>'to' = ${options.toColumn}`,
    );
  }

  const rows = await db
    .select({
      day: sql<string>`substr(${schema.project.activityLog.timestamp}, 1, 10)`,
      value: count(),
    })
    .from(schema.project.activityLog)
    .where(and(...conditions))
    .groupBy(sql`substr(${schema.project.activityLog.timestamp}, 1, 10)`);

  const countsByDay: Record<string, number> = {};
  for (const row of rows) {
    countsByDay[row.day] = Number(row.value);
  }
  return countsByDay;
}

/*
FNXC:ReliabilityHealth 2026-07-14-16:13:
Reliability metrics must query PostgreSQL activity rows through the async data layer. Keep the bounded duration-event shape and project scope used by the dashboard without falling through to the unavailable SQLite TaskStore database.
*/
/*
FNXC:WorkflowLifecycleColumns 2026-07-30-22:15:
The lane ids were baked into the SQL, which is the one place nothing could see them.

This is the Reliability panel's third input. #2861 converted the other two — they were call arguments
— and this one stayed blind, so the panel went from uniformly wrong to partially wrong: the entry and
bounce counts started working while `inReviewDurationMetrics` kept reporting `no-in-review-entries`.
Partial blindness is harder to notice than total, which is why it is worth finishing rather than
leaving as a known gap.

INVISIBLE TO EVERY CHECK WE HAVE, and that is the general lesson: the lifecycle census scans
`===`/`!==` comparisons and the unwired-lane-parameter guard scans declarations, so a lane id inside a
`sql` template is in neither total. The backlog number is a floor for this reason as well as the
usual one. (`scripts/check-sql-column-literals.mjs`, in flight, is the detector for this class; it
freezes the surface rather than converting it.)

The predicate is built from the caller's resolved lanes as parameterised equality fragments rather
than an interpolated list — same shape, one branch per id, no string building. Lanes default to the
legacy pair so a caller that cannot resolve keeps exactly today's query.

WHY A UNION IS CORRECT HERE, not a widening hack: these are MOVE RECORDS, and a past move recorded the
column name as it was at the time. A board renamed last month has old rows under the old id and new
rows under the new one, so the honest query covers both — which is precisely what
`resolveProjectColumnsForRoles` returns, legacy id always unioned in.
*/
const LEGACY_REVIEW_LANES = ["in-review"] as const;
const LEGACY_COMPLETE_LANES = ["done"] as const;

/** Lane ids for the two roles this query reads; omit to keep the built-in board's ids. */
export interface InReviewDurationLanes {
  reviewColumns?: ReadonlyArray<string>;
  completeColumns?: ReadonlyArray<string>;
}

/** `expr = ANY(values)` as an OR of parameterised equalities — never string-built. */
function metadataColumnIn(field: "from" | "to", values: ReadonlyArray<string>) {
  const key = field === "to" ? sql`'to'` : sql`'from'`;
  const parts = values.map((value) => sql`${schema.project.activityLog.metadata}->>${key} = ${value}`);
  return parts.length === 1 ? parts[0] : or(...parts);
}

export async function getInReviewDurationEvents(
  db: AsyncDataLayer["db"] | DbTransaction,
  projectId: string,
  options: { since: string; until: string; partialResultListener?: AuditReadPartialResultListener },
  lanes?: InReviewDurationLanes,
): Promise<ActivityLogEntry[]> {
  const reviewColumns = lanes?.reviewColumns?.length ? lanes.reviewColumns : LEGACY_REVIEW_LANES;
  const completeColumns = lanes?.completeColumns?.length ? lanes.completeColumns : LEGACY_COMPLETE_LANES;
  /*
  FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
  The hard-coded 200,000-row fetch is replaced by the shared cap: this read materialised every matching
  move record as a JS object in the dashboard process, which is the working-set shape this card bounds.
  Rows are ordered ASC, so a truncated window keeps its OLDEST cap rows and the marker says so.
  */
  const capResolution = resolveAuditRowCap(undefined);
  const rows = await db
    .select()
    .from(schema.project.activityLog)
    .where(and(
      eq(schema.project.activityLog.projectId, activityProjectPartition(projectId)),
      eq(schema.project.activityLog.type, "task:moved"),
      gt(schema.project.activityLog.timestamp, options.since),
      lte(schema.project.activityLog.timestamp, options.until),
      or(
        metadataColumnIn("to", reviewColumns),
        and(
          metadataColumnIn("from", reviewColumns),
          metadataColumnIn("to", completeColumns),
        ),
      ),
    ))
    .orderBy(asc(schema.project.activityLog.timestamp))
    .limit(capResolution.sqlLimit);
  return applyAuditRowCap((rows as ActivityLogRow[]), capResolution, options.partialResultListener)
    .map((row) => rowToActivityLogEntry(row));
}

export async function getTaskMergedTaskIds(
  db: AsyncDataLayer["db"] | DbTransaction,
  projectId: string,
  options: { since: string; until: string },
): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ taskId: schema.project.activityLog.taskId })
    .from(schema.project.activityLog)
    .where(and(
      eq(schema.project.activityLog.projectId, activityProjectPartition(projectId)),
      eq(schema.project.activityLog.type, "task:merged"),
      gt(schema.project.activityLog.timestamp, options.since),
      lte(schema.project.activityLog.timestamp, options.until),
      isNotNull(schema.project.activityLog.taskId),
    ));
  return new Set(rows.flatMap((row) => row.taskId ? [row.taskId] : []));
}
