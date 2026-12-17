import { emitBoundedRunAudit } from "../run-audit/emit-bounded-run-audit.js";
/* FNXC:RunAudit 2026-08-20-05:49: FN-9177 bounds optional audit telemetry so a hostile sink cannot alter this lifecycle path. */
import { createLogger } from "../process/logger.js";
import { resolveLegacyStampReviewColumns } from "./task-store-helpers.js";

const severityAuditLog = createLogger("core-workflow-integrity");
/**
 * workflow-integrity operations.
 *
 * FNXC:StoreModularization 2026-06-25-00:00:
 * Extracted from the monolithic packages/core/src/store.ts as a pure
 * behavior-preserving refactor. Each function receives the TaskStore
 * instance as its first parameter and performs byte-identical work.
 */
import {TaskStore, storeLog, LEGACY_AUTO_MERGE_STAMP_MARKER_KEY, LEGACY_AUTO_MERGE_STAMP_MARKER_VERSION} from "../store.js";
import {readdir, readFile} from "node:fs/promises";
import {join} from "node:path";
import {existsSync} from "node:fs";
import type {AgentLogEntry, CommitAssociationDiffBackfillReport} from "../types.js";
import "../builtin-traits.js";
import {appendAgentLogEntriesSync} from "../agents/agent-log-file-store.js";
import {agentLogTaskProducerDir, spillAgentLogDetail} from "../agents/agent-log-detail-spill.js";
import {__setTaskActivityLogLimitsForTesting} from "../task-store/comments.js";
import type {CommitAssociationDiffBackfillCandidateRow} from "../task-store/row-types.js";
import {and, asc, eq, isNull, sql} from "drizzle-orm";
import * as schema from "../postgres/schema/index.js";

export async function markLegacyAutoMergeStampsOnceImpl(store: TaskStore): Promise<void> {
    const markerRow = store.db.prepare("SELECT value FROM __meta WHERE key = ?").get(LEGACY_AUTO_MERGE_STAMP_MARKER_KEY) as
      | { value: string }
      | undefined;
    if (markerRow?.value === LEGACY_AUTO_MERGE_STAMP_MARKER_VERSION) {
      return;
    }

    const candidates = await store.listLegacyAutoMergeStampCandidates();
    const stampReviewColumns = await resolveLegacyStampReviewColumns(store);
    const markedTaskIds: string[] = [];
    for (const candidate of candidates) {
      const current = await store.getTask(candidate.id);
      /*
      FNXC:WorkflowLifecycleColumns 2026-07-31-13:00:
      Re-check the freshly read row against the SAME resolved review vocabulary the candidate list
      used. Left on the literal, this second check discarded every candidate the widened query had
      just found on a renamed board — a half-converted pair where the read is resolved and the
      re-check is not, which is the shape that makes a fix look applied and behave as before.
      */
      if (!current || !store.isLegacyAutoMergeStampCandidate(current, stampReviewColumns)) {
        continue;
      }
      current.autoMergeProvenance = "legacy-stamp";
      current.updatedAt = new Date().toISOString();
      await store.atomicWriteTaskJson(store.taskDir(current.id), current);
      if (store.isWatching) store.taskCache.set(current.id, { ...current });
      store.emitTaskLifecycleEventSafely("task:updated", [current]);
      markedTaskIds.push(current.id);

      void emitBoundedRunAudit(store, {
        taskId: current.id,
        agentId: "system",
        runId: `legacy-auto-merge-stamp-mark-${current.id}-${Date.now()}`,
        domain: "database",
        mutationType: "task:auto-merge-legacy-stamp-marked",
        target: current.id,
        metadata: {
          taskId: current.id,
          autoMerge: true,
          autoMergeProvenance: "legacy-stamp",
          action: "marked-only-no-behavior-change",
        },
      });
    }

    store.db.prepare(`
      INSERT INTO __meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(LEGACY_AUTO_MERGE_STAMP_MARKER_KEY, LEGACY_AUTO_MERGE_STAMP_MARKER_VERSION);
    store.db.bumpLastModified();

    storeLog.log("legacy auto-merge stamp marker completed", {
      phase: "legacy-auto-merge-stamp-marker",
      markedCount: markedTaskIds.length,
      markedTaskIds: markedTaskIds.slice(0, 50),
      truncated: markedTaskIds.length > 50,
    });
  }

/*
FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
`lane` arrives as its OWN trailing parameter rather than inside `timing`: the two answer different questions
(which session produced this row vs how long it took), and widening `timing`'s Pick would let a caller that
only means to report a duration silently relabel the row's lane. Additive position, so every existing
call site keeps working byte-identically.
*/
export async function appendAgentLogImpl(store: TaskStore, taskId: string, text: string, type: AgentLogEntry["type"], detail?: string, agent?: AgentLogEntry["agent"], timing?: Pick<AgentLogEntry, "durationMs" | "timeToFirstTokenMs">, lane?: AgentLogEntry["lane"]): Promise<void> {
    const timestamp = new Date().toISOString();
    /*
    FNXC:AgentLogDetailSpill 2026-11-06-00:46 (RUFU-340):
    Resolution happens HERE, synchronously, before the row is buffered AND before it is emitted, because the
    `store.emit("agent:log", …)` below fires long before any flush. An async spill would mean a frame and a
    buffered row that both already reference a body which does not exist yet, so a subscriber could not read
    what it was told about. The buffer element and the emitted frame therefore carry the same prefix and the
    same pointer the row on disk will hold.
    */
    const { detail: normalizedDetail, spill } = spillAgentLogDetail(
      { detail, type },
      agentLogTaskProducerDir(store.taskDir(taskId), taskId),
    );
    const entry: AgentLogEntry = {
      timestamp,
      taskId,
      text,
      type,
      ...(normalizedDetail !== undefined && { detail: normalizedDetail }),
      ...(spill !== undefined && { detailSpill: spill }),
      ...(agent !== undefined && { agent }),
      ...(lane !== undefined && { lane }),
      ...(timing?.durationMs !== undefined && { durationMs: timing.durationMs }),
      ...(timing?.timeToFirstTokenMs !== undefined && { timeToFirstTokenMs: timing.timeToFirstTokenMs }),
    };

    // Buffer the entry for batched insertion to reduce WAL pressure.
    // Drop oldest entries if backlog exceeds hard cap (prolonged outage).
    if (store.agentLogBuffer.length >= TaskStore.MAX_AGENT_LOG_BACKLOG) {
      const dropCount = store.agentLogBuffer.length - TaskStore.MAX_AGENT_LOG_BACKLOG + 1;
      store.agentLogBuffer.splice(0, dropCount);
      // FNXC:PostgresBackend 2026-06-27-00:40:
      // Use the mode-safe `store.fusionDir`, not `store.db.path`: the SQLite
      // getter throws in PG backend mode, and this warning (plus the two
      // flush-failure catch handlers below) runs on the agent-log timer path
      // where an uncaught throw exits the process. The catch blocks exist
      // precisely to keep a failed flush from crashing the caller/process, so
      // they must not themselves dereference `store.db`.
      severityAuditLog.warn(
        `[fusion] Dropped ${dropCount} buffered agent log entries — backlog cap reached (${store.fusionDir})`,
      );
    }
    store.agentLogBuffer.push({
      taskId,
      timestamp,
      text,
      type,
      detail: normalizedDetail ?? null,
      ...(spill !== undefined && { detailSpill: spill }),
      agent: agent ?? null,
      // Buffered row must carry the lane the emitted frame and the disk row carry, or the flush writes
      // an unattributed line for a row every live subscriber saw attributed (RUFU-215).
      ...(lane !== undefined && { lane }),
      /*
      FNXC:AgentLogTiming 2026-11-06-00:46 (RUFU-340, observed not fixed):
      The push literal hardcodes `null` for both timing fields while the entry emitted one line below carries
      them, so a single-entry write loses duration/time-to-first-token to disk while still reporting them live.
      Deliberately unchanged here: this card's diff is the spill, and the defect is filed as follow-up work.
      */
      durationMs: null,
      timeToFirstTokenMs: null,
    });
    store.emit("agent:log", entry);

    if (store.agentLogBuffer.length >= TaskStore.AGENT_LOG_BUFFER_SIZE) {
      try {
        store.flushAgentLogBuffer();
      } catch (err) {
        // Size-triggered flush failed — log but don't crash the caller.
        severityAuditLog.error(`[fusion] Size-triggered agent log flush failed (${store.fusionDir}):`, err);
      }
    } else if (!store.agentLogFlushTimer) {
      store.agentLogFlushTimer = setTimeout(
        () => {
          try {
            store.flushAgentLogBuffer();
          } catch (err) {
            // Timer-triggered flush failed — log but don't crash the process.
            severityAuditLog.error(`[fusion] Timer-triggered agent log flush failed (${store.fusionDir}):`, err);
          }
        },
        TaskStore.AGENT_LOG_FLUSH_MS,
      );
      store.agentLogFlushTimer.unref();
    }
  }

export async function importLegacyAgentLogsImpl(store: TaskStore): Promise<number> {
    if (!existsSync(store.tasksDir)) return 0;

    const entries = await readdir(store.tasksDir, { withFileTypes: true });
    let imported = 0;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const taskDir = join(store.tasksDir, entry.name);
      const logPath = join(taskDir, "agent.log");
      if (!existsSync(logPath)) continue;

      try {
        const content = await readFile(logPath, "utf-8");
        const parsedEntries: Array<{
          timestamp: string;
          taskId: string;
          text: string;
          type: AgentLogEntry["type"];
          detail?: string | null;
          agent?: AgentLogEntry["agent"] | null;
        }> = [];
        for (const line of content.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            const timestamp = typeof parsed.timestamp === "string" ? parsed.timestamp : null;
            const parsedTaskId = typeof parsed.taskId === "string" ? parsed.taskId : null;
            const type = typeof parsed.type === "string" ? parsed.type : null;
            if (!timestamp || !parsedTaskId || !type) continue;

            parsedEntries.push({
              timestamp,
              taskId: parsedTaskId,
              text: typeof parsed.text === "string" ? parsed.text : "",
              type: type as AgentLogEntry["type"],
              detail: typeof parsed.detail === "string" ? parsed.detail : null,
              agent: typeof parsed.agent === "string" ? (parsed.agent as AgentLogEntry["agent"]) : null,
            });
          } catch {
            // Skip malformed JSONL lines.
          }
        }

        appendAgentLogEntriesSync(taskDir, parsedEntries);
        imported += parsedEntries.length;
      } catch (err) {
        storeLog.warn("Skipping unreadable legacy agent.log file during import", {
          phase: "importLegacyAgentLogs:read-file",
          taskId: entry.name,
          logPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (imported > 0) {
      store.db.bumpLastModified();
    }

    return imported;
  }

export async function cleanupNoOpTaskMovedActivityRowsOnceImpl(store: TaskStore): Promise<void> {
    const migrationKey = "noOpTaskMovedActivityCleanupVersion";
    const migrationVersion = "1";
    const row = store.db.prepare("SELECT value FROM __meta WHERE key = ?").get(migrationKey) as
      | { value: string }
      | undefined;

    if (row?.value === migrationVersion) {
      return;
    }

    const hasTable =
      store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'activityLog' LIMIT 1").get() !==
      undefined;
    const markDone = () => {
      store.db.prepare(`
        INSERT INTO __meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(migrationKey, migrationVersion);
    };

    if (!hasTable) {
      markDone();
      store.db.bumpLastModified();
      return;
    }

    store.db.transactionImmediate(() => {
      store.db.prepare(`
        DELETE FROM activityLog
        WHERE type = 'task:moved'
          AND json_extract(metadata, '$.from') = json_extract(metadata, '$.to')
      `).run();
      markDone();
      store.db.bumpLastModified();
    });
  }

export async function backfillCommitAssociationDiffStatsImpl(store: TaskStore, options: { dryRun?: boolean } = {},): Promise<CommitAssociationDiffBackfillReport> {
    const dryRun = options.dryRun === true;

    /*
    FNXC:PostgresCutover 2026-07-04:
    Backend-mode candidate query + row update via async Drizzle; the SQLite
    path uses prepared statements. Only the candidate fetch and the per-commit
    update differ between backends — the report construction and the git
    shortstat-parsing loop below are shared. The Drizzle update uses RETURNING
    to count affected rows accurately regardless of driver rowCount exposure
    (the async-lifecycle.ts precedent).
    */
    const layer = store.asyncLayer!;
    const grouped = await layer.db
      .select({
        commitSha: schema.project.taskCommitAssociations.commitSha,
        rowCount: sql<number>`count(*)`,
      })
      .from(schema.project.taskCommitAssociations)
      .where(
        and(
          isNull(schema.project.taskCommitAssociations.additions),
          isNull(schema.project.taskCommitAssociations.deletions),
        ),
      )
      .groupBy(schema.project.taskCommitAssociations.commitSha)
      .orderBy(asc(schema.project.taskCommitAssociations.commitSha));
    const candidates = grouped as unknown as CommitAssociationDiffBackfillCandidateRow[];
    const applyUpdate = async (commitSha: string, additions: number, deletions: number) => {
      const updated = await layer.db
        .update(schema.project.taskCommitAssociations)
        .set({ additions, deletions, updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(schema.project.taskCommitAssociations.commitSha, commitSha),
            isNull(schema.project.taskCommitAssociations.additions),
            isNull(schema.project.taskCommitAssociations.deletions),
          ),
        )
        .returning({ id: schema.project.taskCommitAssociations.id });
      return updated.length;
    };

    const report: CommitAssociationDiffBackfillReport = {
      scannedRows: candidates.reduce((sum, row) => sum + row.rowCount, 0),
      distinctCommits: candidates.length,
      updatedRows: 0,
      skippedUnavailableCommits: 0,
      skippedInvalidShas: 0,
      dryRun,
    };

    const validShaPattern = /^[0-9a-fA-F]{7,64}$/;

    for (const candidate of candidates) {
      const commitSha = candidate.commitSha;
      if (!validShaPattern.test(commitSha)) {
        report.skippedInvalidShas += 1;
        continue;
      }

      // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): commitSha is stored data; the
      // `^{commit}` suffix stays INSIDE the single argv element, exactly as the shell form passed it.
      const verify = await store.runGitArgvCommand(["cat-file", "-e", `${commitSha}^{commit}`]);
      if (verify.exitCode !== 0) {
        report.skippedUnavailableCommits += 1;
        continue;
      }

      const statsResult = await store.runGitArgvCommand(["show", "--shortstat", "--format=", commitSha]);
      if (statsResult.exitCode !== 0) {
        report.skippedUnavailableCommits += 1;
        continue;
      }

      const normalized = statsResult.stdout.trim().replace(/\n/g, " ");
      const insertionsMatch = normalized.match(/(\d+) insertions?\(\+\)/);
      const deletionsMatch = normalized.match(/(\d+) deletions?\(-\)/);
      const additions = insertionsMatch ? Number.parseInt(insertionsMatch[1], 10) : 0;
      const deletions = deletionsMatch ? Number.parseInt(deletionsMatch[1], 10) : 0;

      if (dryRun) {
        report.updatedRows += candidate.rowCount;
        continue;
      }

      report.updatedRows += await applyUpdate(commitSha, additions, deletions);
    }

    return report;
  }

