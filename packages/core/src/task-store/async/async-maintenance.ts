import { createLogger } from "../../process/logger.js";

const severityAuditLog = createLogger("core-async-maintenance");
import { sql } from "drizzle-orm";
import type { AsyncDataLayer } from "../../postgres/data-layer.js";
import { pruneAgentLogFiles as pruneAgentLogFileEntries } from "../../agents/agent-log-file-store.js";
import {
  RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY,
  RUN_AUDIT_RUN_ID_FINGERPRINT_HEX_CHARS,
  RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY,
  RUN_AUDIT_RUN_ID_MAX_CHARS,
  RUN_AUDIT_RUN_ID_NEUTRALIZE_BATCH,
  RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS,
  RUN_AUDIT_RUN_ID_TRIM_PASS_ROW_BUDGET,
} from "../../run-audit/run-id-cap.js";

export interface OperationalLogPruneResult {
  deletedByTable: Record<string, number>;
  deletedTotal: number;
}

/*
FNXC:RunAuditRetention 2026-12-13-00:12 (RUFU-576):
Retention of `project.run_audit_events` is now keyed on the project partition plus the timestamp, and
it is batched. The census that drove this (docs/solutions/reliability/run-audit-sink-timeout-and-bloat.md)
measured 910 137 aged taskless rows - 31% of a 2.9M-row table - that the old task-membership rule could
never collect, because a row with `task_id IS NULL` (chat, agent, memory, mission, comment-delivery,
self-healing sweeps) or a hard-purged task matches `task_id IN (SELECT id FROM project.tasks ...)`
forever. The table grew without bound, and every INSERT paid to maintain four large indexes on the
growing heap - which is what pushed drain batch writes past the 2 000 ms bound.

`project_id` is trustworthy without task membership: the 0006 partition trigger stamps it on every row,
which is exactly what the retired RUFU-344 `store:open` exception already proved for its one mutation
type. The widened rule is that proof generalized; the `storeOpenAuditEvents` branch is retired because
the general rule subsumes it, and keeping two overlapping deletes would leave an interaction nobody can
reason about.

The batch bound exists because the delete runs beside hot-path INSERTs: one sweep must not hold an
unbounded row lock. Each pass deletes at most RUN_AUDIT_RETENTION_BATCH_MAX rows (a `LIMIT` inside the
ctid subquery lets the scan stop early), and at most RUN_AUDIT_RETENTION_MAX_PASSES passes run per
invocation, so a sweep is bounded in both directions. A pass that collects fewer than a full batch means
the backlog is drained and the loop stops. The per-pass count uses the same `WITH deleted AS (...) SELECT
count(*)` shape as every other table here - postgres.js does not expose the command-tag row count - but
the batch bound is what keeps it from materializing EVERY deleted row: each statement materializes at
most one batch, and the reported total is the exact sum across passes.
*/
export const RUN_AUDIT_RETENTION_BATCH_MAX = 5_000;
export const RUN_AUDIT_RETENTION_MAX_PASSES = 20;

/**
 * Prune per-task agent-log JSONL files for tasks that are no longer active,
 * against the PostgreSQL backend.
 *
 * FNXC:PostgresOnlyDataAccess 2026-07-17-14:20:
 * The sync `pruneAgentLogFilesImpl` reads inactive task ids via `store.db`,
 * which throws the removed-SQLite stub in backend mode. The self-healing
 * maintenance sweep (`prune-agent-log-files`) called it unguarded, so every PG
 * sweep with retention enabled threw and agent-log pruning never ran. This
 * async variant is the PostgreSQL equivalent: it reads the inactive task ids
 * (`deleted_at IS NOT NULL OR column = 'archived'`, project-scoped) from
 * `project.tasks` and delegates the file pruning to the shared helper. Query
 * semantics mirror the SQLite path exactly.
 */
export async function pruneAgentLogFilesAsync(
  layer: AsyncDataLayer,
  tasksDir: string,
  retentionDays: number,
): Promise<{ prunedFiles: number; prunedEntries: number; freedBytes: number }> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { prunedFiles: 0, prunedEntries: 0, freedBytes: 0 };
  }
  const boundProjectId = layer.projectId?.trim();
  if (!boundProjectId) {
    severityAuditLog.warn("[fusion] PostgreSQL agent-log-file pruning is using the legacy unscoped project sentinel because asyncLayer.projectId is missing");
  }
  const projectId = boundProjectId || "__legacy_unscoped__";
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-22:12 DELIBERATE-LITERAL:
  `'archived'` is the STATE marker here, not a lane. This sweep collects rows Fusion itself archived
  or soft-deleted; a card merely sitting in a workflow's archived-TRAIT lane is live work and must not
  be collected. Widening to the resolved archived set would pull real cards into a cleanup pass.
  See #2839 for why the live-VIEW exclusions that share this literal are a different question.
  */
  const rows = (await layer.db.execute(
    sql`SELECT id FROM project.tasks WHERE project_id = ${projectId} AND (deleted_at IS NOT NULL OR "column" = 'archived')`,
  )) as unknown as Array<{ id: string }>;
  const inactiveTaskIds = new Set(rows.map((row) => row.id));
  return pruneAgentLogFileEntries(tasksDir, retentionDays, inactiveTaskIds);
}

/**
 * One bounded batched pass-set over `project.run_audit_events` retention.
 *
 * FNXC:RunAuditRetention 2026-12-13-00:12 (RUFU-576):
 * Each statement deletes at most `RUN_AUDIT_RETENTION_BATCH_MAX` rows of the bound project partition:
 * the inner `SELECT ctid ... LIMIT` lets the scan stop early once a full batch is found, and the
 * `WITH deleted AS (...) SELECT count(*)` wrapper keeps the per-pass count to one row without ever
 * materializing every deleted row in application memory. At most `RUN_AUDIT_RETENTION_MAX_PASSES`
 * passes run per invocation; a short pass (fewer rows than a full batch) proves the backlog is drained
 * and ends the loop early. Rows are never selected across projects: every statement carries the
 * `project_id` bound, so another project's equally aged rows are untouched.
 */
async function pruneRunAuditEventsBatched(
  layer: AsyncDataLayer,
  projectId: string,
  cutoff: string,
): Promise<number> {
  let total = 0;
  for (let pass = 0; pass < RUN_AUDIT_RETENTION_MAX_PASSES; pass += 1) {
    const rows = await layer.db.execute(sql`
      WITH deleted AS (
        DELETE FROM project.run_audit_events AS events
        WHERE events.ctid IN (
          SELECT ctid FROM project.run_audit_events
          WHERE project_id = ${projectId} AND timestamp < ${cutoff}
          LIMIT ${RUN_AUDIT_RETENTION_BATCH_MAX}
        )
        RETURNING 1
      )
      SELECT count(*)::int AS count FROM deleted
    `) as unknown as Array<{ count: number | string }>;
    const deleted = Number(rows[0]?.count ?? 0);
    total += deleted;
    if (deleted < RUN_AUDIT_RETENTION_BATCH_MAX) break;
  }
  return total;
}

/**
 * Delete project-scoped operational history older than the retention cutoff.
 *
 * FNXC:PostgresRetention 2026-07-14-17:16:
 * PostgreSQL autovacuum reclaims deleted tuples but does not enforce product
 * retention. Apply the same bounded-history policy as the former local store,
 * explicitly partitioned by project, and always retain each agent's newest
 * configuration revision.
 */
export async function pruneOperationalLogsAsync(
  layer: AsyncDataLayer,
  retentionMs: number,
): Promise<OperationalLogPruneResult> {
  const deletedByTable: Record<string, number> = {};
  if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
    return { deletedByTable, deletedTotal: 0 };
  }
  const boundProjectId = layer.projectId?.trim();
  /*
  FNXC:PostgresRetention 2026-07-14-21:55:
  Operational retention should normally be project-bound. Preserve the legacy sentinel fallback for compatibility, but make every unbound maintenance pass visible before it can target legacy-unscoped rows.
  */
  if (!boundProjectId) {
    severityAuditLog.warn("[fusion] PostgreSQL operational maintenance is using the legacy unscoped project sentinel because asyncLayer.projectId is missing");
  }
  const projectId = boundProjectId || "__legacy_unscoped__";
  const cutoff = new Date(Date.now() - retentionMs).toISOString();
  const count = async (name: string, statement: ReturnType<typeof sql>): Promise<void> => {
    const rows = await layer.db.execute(sql`WITH deleted AS (${statement}) SELECT count(*)::int AS count FROM deleted`) as unknown as Array<{ count: number | string }>;
    deletedByTable[name] = Number(rows[0]?.count ?? 0);
  };

  /*
  FNXC:PostgresRetentionPerformance 2026-07-14-17:50:
  Retention reports one aggregate count per table. The database counts deleted tuples inside a CTE so maintenance never transfers or materializes every deleted primary key in application memory.
  */
  await count("activityLog", sql`DELETE FROM project.activity_log WHERE project_id = ${projectId} AND timestamp < ${cutoff} RETURNING 1`);
  /*
  FNXC:RunAuditRetention 2026-12-13-00:12 (RUFU-576):
  The run-audit branch is batched and project-partitioned (see the constants' note above). It replaces
  BOTH the old task-membership delete AND the narrow RUFU-344 `store:open` exception: the widened rule
  subsumes the exception, and the retired branch's counter no longer exists. Every other table keeps the
  single-statement `count()` shape below - the census measured the leak, not them.
  */
  deletedByTable.runAuditEvents = await pruneRunAuditEventsBatched(layer, projectId, cutoff);
  await count("agentHeartbeats", sql`
    DELETE FROM project.agent_heartbeats AS heartbeats
    WHERE heartbeats.timestamp < ${cutoff}
      AND heartbeats.project_id = ${projectId}
      AND heartbeats.agent_id IN (
        SELECT id FROM project.agents WHERE project_id = ${projectId}
      )
    RETURNING 1
  `);
  await count("agentRuns", sql`DELETE FROM project.agent_runs WHERE project_id = ${projectId} AND ended_at IS NOT NULL AND ended_at < ${cutoff} RETURNING 1`);
  await count("agentConfigRevisions", sql`
    DELETE FROM project.agent_config_revisions AS revisions
    WHERE revisions.project_id = ${projectId}
      AND revisions.created_at < ${cutoff}
      AND revisions.id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY created_at DESC, id DESC) AS row_number
          FROM project.agent_config_revisions
          WHERE project_id = ${projectId}
        ) ranked
        WHERE row_number = 1
      )
    RETURNING 1
  `);
  await count("usageEvents", sql`DELETE FROM project.usage_events WHERE project_id = ${projectId} AND ts < ${cutoff} RETURNING 1`);

  return {
    deletedByTable,
    deletedTotal: Object.values(deletedByTable).reduce((total, value) => total + value, 0),
  };
}

/**
 * One neutralisation pass over `project.run_audit_events.run_id`.
 *
 * FNXC:RunAuditRunIdCap 2026-11-24-20:41 (RUFU-881):
 * Everything about this result is a count, because the value this pass rewrites is the one thing the pass must
 * not carry away: the developer database holds 17,833 rows past the cap carrying 675,561,385 characters of
 * run_id text, so a pass that returned or logged the ids it trimmed would perform the exact multi-hundred-MB
 * allocation the card exists to stop. `hitRowBudget` is the only signal that more work remains — the predicate
 * is stable, so repeated bounded passes converge without a completion signal, and a caller that reports
 * "converged" must be able to tell a drained table from a pass that stopped on its budget.
 */
export interface RunAuditRunIdNeutralizeResult {
  /** Rows whose stored `run_id` was shortened to the cap by this pass. */
  neutralizedCount: number;
  /** The timestamp floor this pass honoured, or null for the explicit open-window (backfill) arm. */
  windowMs: number | null;
  /** True when the pass stopped because it reached its row budget AND candidates still remain. */
  hitRowBudget: boolean;
}

/** Options for {@link neutralizeOverlongRunAuditRunIdsAsync}. */
export interface NeutralizeOverlongRunAuditRunIdsOptions {
  /**
   * Timestamp window to confine the scan to. A finite value bounds the scan to the recent window the
   * `idxRunAuditEventsTimestamp` index can serve; `null` is the EXPLICIT opt-out for a historical backfill and
   * accepts a full-table sequential scan. Omitting the key uses the code-owned probe window, so no caller can
   * accidentally become unbounded by forgetting to pass a window.
   */
  windowMs?: number | null;
  /** Rows one call may rewrite. Defaults to the code-owned pass budget; the per-batch limit is separate. */
  maxRows?: number;
}

/** A zero pass, returned by a store with no PostgreSQL layer — distinct from "converged", which it is not. */
export function runAuditRunIdNeutralizeNoOp(windowMs: number | null): RunAuditRunIdNeutralizeResult {
  return { neutralizedCount: 0, windowMs, hitRowBudget: false };
}

/**
 * Shorten every already-stored over-cap `run_id` in this project to its cap-length head prefix.
 *
 * FNXC:RunAuditRunIdCap 2026-11-24-20:41 (RUFU-881):
 * RUFU-881's producer fix stops NEW over-long ids at minting, and the write cap stops new inserts; neither
 * touches rows already stored — the developer database holds 17,833 of them, all dated 2026-08-08, and the
 * longest one measures 82,889 characters, so a single un-bounded read of that one row was enough to exceed the
 * default V8 heap ceiling and kill a board. This pass is what converges that stored population, and it is
 * deliberately the only place the historical text is touched at all.
 *
 * Design contract, each half measured rather than assumed:
 * - **Set-based, never a per-row application loop.** The rewrite is one `UPDATE … FROM (SELECT … LIMIT n)`
 *   statement per batch and the count comes back from a counting CTE, so neither the long `run_id` values nor
 *   their primary keys ever reach JavaScript. A row-by-row read-then-write would stream the pathological
 *   strings into the very process this card protects.
 * - **The stored text is only ever read under the predicate.** Both the candidate select and the update carry
 *   `char_length(run_id) > cap`, so legitimate rows are never touched and an already-neutralised row is
 *   permanently outside the candidate set: the operation is idempotent by construction, not by a bookkeeping
 *   flag, and a second pass reports `neutralizedCount: 0`.
 * - **Project-scoped.** `project_id` is the partition key and is assigned by the 0006 trigger, so the filter
 *   prunes partitions and makes cross-project writes impossible in the same clause.
 * - **The timestamp window separates the two arms.** The scheduled probe passes the window, which keeps its
 *   scan inside what `idxRunAuditEventsTimestamp` can serve; the backfill passes `windowMs: null` and takes the
 *   full sequential scan knowingly, which is precisely why it stays behind an explicit call and never a timer.
 *   `timestamp >= <ISO floor>` bound the scheduled arm carries is what keeps the scan off the whole table.
 *   Measured on the real developer database (2,946,607 rows, PostgreSQL 18.6): with the window the plan is an
 *   `Index Scan using "idxRunAuditEventsTimestamp"` whose Index Cond is the timestamp floor and whose Filter
 *   holds `project_id` and `char_length(run_id)` — total cost 16,810. Without the window the same statement
 *   keeps the node name but loses the Index Cond, so every index row is filter-checked: cost 607,010, 36x the
 *   windowed pass. The node name is not the evidence; the missing Index Cond is.
 * - **Evidence is recorded at neutralisation time and never overwrites an existing key.** A row shortened here
 *   keeps `metadata.runIdChars` (the original length) and `metadata.runIdFingerprint` (the first 16 hex of its
 *   SHA-256), so the question the shortening would otherwise destroy — "which run was this row?" — stays
 *   answerable. Both expressions read the PRE-update value inside the same statement.
 *
 * FNXC:RunAuditRunIdCap 2026-11-26-19:52 (RUFU-881):
 * `jsonb_strip_nulls` must wrap the NEW object alone, never the concatenation. jsonb `||` lets the right operand
 * win, so a guarded `jsonb_build_object(key, NULL)` overwrites an existing key with jsonb null, and stripping the
 * merged document then deletes that key outright — measured on the developer server (PostgreSQL 18.6) before
 * this fix, merging `{"runIdFingerprint":null}` into `{"runIdFingerprint":"keep"}` returned `{"runIdChars":5}`
 * with the preserved key gone. Stripping before the merge returns
 * `{"runIdChars":5,"runIdFingerprint":"keep"}`: an absent key contributes nothing at all, so a row that already
 * carries the evidence keeps its original measurement, which is the same rule `applyRunAuditRunIdCap` enforces
 * on the TypeScript side.
 * - **One shape with the write-side normaliser.** The cap, the two key names, and the digest width are imported
 *   from `run-audit/run-id-cap.ts` rather than restated, so the insert-time helper and this SQL arm cannot
 *   drift; the PostgreSQL-side digest is the core `sha256(bytea)` function (no `pgcrypto` is installed
 *   anywhere in this schema and adding an extension is a schema migration), and `encode(…,'hex')` of
 *   `run_id::bytea` reproduces Node's `createHash("sha256").update(value,"utf8")` byte for byte, which the pg
 *   suite asserts on the same row through both arms.
 *
 * Deliberately NOT done here, each refused for a reason: no CHECK constraint and no length index (adding either
 * rewrites a 664 MB table); no row deletion (an event row is evidence, and retention already owns deletion); no
 * `VACUUM FULL` or CLUSTER (that rewrites the heap, and the shrink this produces is a side effect, never a
 * goal); no rejection path (a run id is telemetry metadata, never security-relevant input).
 */
export async function neutralizeOverlongRunAuditRunIdsAsync(
  layer: AsyncDataLayer,
  options: NeutralizeOverlongRunAuditRunIdsOptions = {},
): Promise<RunAuditRunIdNeutralizeResult> {
  const windowMs = options.windowMs === undefined ? RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS : options.windowMs;
  const maxRows =
    Number.isFinite(options.maxRows) && (options.maxRows as number) > 0
      ? Math.floor(options.maxRows as number)
      : RUN_AUDIT_RUN_ID_TRIM_PASS_ROW_BUDGET;

  const boundProjectId = layer.projectId?.trim();
  /*
  FNXC:RunAuditRunIdCap 2026-11-24-20:41 (RUFU-881):
  Same discipline as `pruneOperationalLogsAsync` beside this function: an unbound maintenance pass must be
  visible before it can touch legacy-unscoped rows. A rewrite is worse than a delete here — it destroys the
  original value — so the warning is not decoration.
  */
  if (!boundProjectId) {
    severityAuditLog.warn("[fusion] run-audit run-id neutralisation is using the legacy unscoped project sentinel because asyncLayer.projectId is missing");
  }
  const projectId = boundProjectId || "__legacy_unscoped__";
  const windowFloorIso = windowMs === null ? null : new Date(Date.now() - windowMs).toISOString();

  /** One bounded batch. Returns the rows this statement rewrote. */
  const trimBatch = async (batchRows: number): Promise<number> => {
    const rows = (await layer.db.execute(sql`
      WITH candidates AS (
        SELECT id, run_id
          FROM project.run_audit_events
         WHERE project_id = ${projectId}
           AND char_length(run_id) > ${RUN_AUDIT_RUN_ID_MAX_CHARS}
           ${windowFloorIso === null ? sql`` : sql`AND timestamp >= ${windowFloorIso}`}
         ORDER BY timestamp, id
         LIMIT ${batchRows}
      ), trimmed AS (
        UPDATE project.run_audit_events AS stored
           SET run_id = left(candidates.run_id, ${RUN_AUDIT_RUN_ID_MAX_CHARS}),
               metadata = coalesce(stored.metadata, '{}'::jsonb)
                 || jsonb_strip_nulls(jsonb_build_object(
                      ${RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY}::text,
                      CASE WHEN coalesce(stored.metadata, '{}'::jsonb)
                                ? ${RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY}::text
                           THEN NULL
                           ELSE char_length(candidates.run_id)::numeric END,
                      ${RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY}::text,
                      CASE WHEN coalesce(stored.metadata, '{}'::jsonb)
                                ? ${RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY}::text
                           THEN NULL
                           ELSE left(encode(sha256(candidates.run_id::bytea), 'hex'), ${RUN_AUDIT_RUN_ID_FINGERPRINT_HEX_CHARS}::int) END
                    ))
          FROM candidates
         WHERE stored.id = candidates.id
           AND stored.project_id = ${projectId}
        RETURNING 1
      )
      SELECT count(*)::int AS count FROM trimmed
    `)) as unknown as Array<{ count: number | string }>;
    return Number(rows[0]?.count ?? 0);
  };

  /** Cheap existence probe, run only when a pass filled its budget, so `hitRowBudget` never guesses. */
  const moreCandidatesRemain = async (): Promise<boolean> => {
    const rows = (await layer.db.execute(sql`
      SELECT 1
        FROM project.run_audit_events
       WHERE project_id = ${projectId}
         AND char_length(run_id) > ${RUN_AUDIT_RUN_ID_MAX_CHARS}
         ${windowFloorIso === null ? sql`` : sql`AND timestamp >= ${windowFloorIso}`}
       LIMIT 1
    `)) as unknown as unknown[];
    return rows.length > 0;
  };

  let neutralizedCount = 0;
  while (neutralizedCount < maxRows) {
    const batchRows = Math.min(RUN_AUDIT_RUN_ID_NEUTRALIZE_BATCH, maxRows - neutralizedCount);
    const rewritten = await trimBatch(batchRows);
    neutralizedCount += rewritten;
    // A short batch means the candidate set is drained; the next batch would return zero and buy nothing.
    if (rewritten < batchRows) {
      break;
    }
  }

  const hitRowBudget = neutralizedCount >= maxRows && (await moreCandidatesRemain());
  return { neutralizedCount, windowMs, hitRowBudget };
}
