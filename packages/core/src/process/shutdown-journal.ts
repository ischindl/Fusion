/**
 * The shutdown journal — the file that answers "why did it hang" after the process is gone.
 *
 * FNXC:BoundedShutdown 2026-11-23-05:48 (RUFU-928):
 * The 3 s hard-exit watchdog this replaces wrote its stall line only to stderr and only under
 * `FUSION_DEBUG_SHUTDOWN`, so on the measured production hangs (22 min, >150 s, >90 s on 2026-11-10) the
 * evidence did not exist: nobody had set a debug flag in advance, stderr had been restored to the user's
 * shell by `tui.stop()`, and an in-process timer cannot fire on a starved event loop at all. A pending
 * list that needs a flag nobody set in advance is the same defect renamed. This file is therefore the
 * DURABLE record of the shutdown: it is written with no debug flag set, it is written synchronously so a
 * force-exit cannot lose it, and it survives the process it describes.
 *
 * Why not the run-audit row alone: RUFU-453 buffers an accepted audit emit one level BELOW the seam
 * (`run-audit/audit-sink-writer.ts`, a 25 ms coalescing window into a batched insert), so a row accepted
 * at force-exit time can be legitimately lost and a process that is dying is exactly the process whose
 * database write may never land. The row is best-effort telemetry; this file is the record. Any test or
 * operator that needs the pending list reads here.
 *
 * Append-only JSONL under `<rootDir>/.fusion/logs/`, mirroring `run-audit/run-audit-dead-letter.ts`: one
 * `O_APPEND` write per line keeps lines whole across the multi-process host (`fn` desktop + `fn serve` +
 * a supervised child), the pid lives inside each row rather than in the filename because the file is
 * shared deliberately, and both a byte cap and a line cap bound a wedged process that keeps shutting
 * down. Every failure mode — read-only filesystem, unwritable directory, cap reached — is suppressed
 * rather than thrown, because the caller is a shutdown path whose only remaining job is to exit.
 *
 * No field carries error message text, payload content, a connection string, or a path beyond the
 * journal's own. Fixed enums, counts, step labels, and `errorName` only.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export const SHUTDOWN_JOURNAL_FILENAME = "shutdown-journal.jsonl";
/** Byte cap, so a process that restarts in a loop cannot grow the file without bound. */
export const SHUTDOWN_JOURNAL_MAX_BYTES = 256 * 1024;
/** Line cap, the count-side bound: the newest N shutdowns stay readable with no external tooling. */
export const SHUTDOWN_JOURNAL_MAX_LINES = 200;
/** Read bound for the supervisor's "what was it doing" line, so diagnosis never reads an unbounded file. */
export const SHUTDOWN_JOURNAL_TAIL_MAX_BYTES = 64 * 1024;

/** The four things a shutdown journal row can ever describe. Closed set, never a free-form string. */
export type ShutdownJournalPhase = "requested" | "step" | "ceiling" | "escalated";

/** The four launch shapes that own a teardown. Closed set. */
export type ShutdownLaunchShape = "dashboard" | "dashboard-ui-only" | "serve" | "daemon";

/**
 * Why the ceiling was reached. Closed set, matching the audit event's `reason`.
 *
 * FNXC:BoundedShutdown 2026-11-23-11:35 (RUFU-928):
 * `programmatic` was added with the `serve` and `daemon` wirings, because both shapes also shut down when a
 * caller asks them to (no signal at all) and recording that as `sigterm` would attribute a hang to a signal
 * that was never sent. A ceiling reason is the first thing an operator reads about a kill they did not
 * issue, so it names the requester class or says nothing.
 */
export type ShutdownCeilingReason =
  | "sigterm"
  | "sigint"
  | "restart"
  | "second-signal"
  | "supervisor-escalation"
  | "programmatic";

/** What one teardown step can do, and the only three verdicts ever recorded for it. */
export type ShutdownStepOutcome = "settled" | "timed-out" | "threw";

/**
 * One journal row. Every field is optional except `phase`, `pid`, and `at` because a row describes one
 * phase and carries only the fields that phase knows: a `step` row names its label, a `ceiling` row
 * carries the census, and an `escalated` row is written by the SURVIVING supervisor about its child.
 */
export type ShutdownJournalRow = {
  phase: ShutdownJournalPhase;
  pid: number;
  /** ISO-8601 instant, assigned by the writer so sibling rows share one clock convention. */
  at: string;
  launchShape?: ShutdownLaunchShape;
  /** The supervisor's pid, on the `escalated` row the supervisor writes about a killed child. */
  supervisorPid?: number;
  budgetMs?: number;
  stepBudgetMs?: number;
  /** Step label, present on `step` and (as the in-flight one) on `ceiling`. */
  step?: string;
  stepOutcome?: ShutdownStepOutcome;
  elapsedMs?: number;
  /** Error CLASS only. The message is the thing that can carry a query string, so it is never written. */
  errorName?: string;
  reason?: ShutdownCeilingReason;
  inFlightStep?: string | null;
  pendingSteps?: string[];
  abandonedSteps?: string[];
  completedSteps?: string[];
  handleCount?: number | null;
  sessions?: number | null;
  auditSinkQueueDepth?: number | null;
  heapUsedBytes?: number | null;
  heapLimitBytes?: number | null;
};

export type ShutdownJournalStats = {
  path: string;
  appended: number;
  suppressedByCap: number;
  writeFailures: number;
  bytesWritten: number;
};

/** The writer the orchestrator and the supervisors share. `append` cannot throw; that is its contract. */
export type ShutdownJournal = {
  append(row: Omit<ShutdownJournalRow, "pid" | "at"> & Partial<Pick<ShutdownJournalRow, "pid" | "at">>): void;
  stats(): ShutdownJournalStats;
  path: string;
};

export function shutdownJournalPath(rootDir: string): string {
  return join(rootDir, ".fusion", "logs", SHUTDOWN_JOURNAL_FILENAME);
}

/**
 * The one shared journal for a root directory.
 *
 * The cap is MEASURED from disk before the first append, not assumed from zero, because sibling `fn`
 * processes share this file and may already have filled part of it. Once either cap is reached, further
 * rows are suppressed and counted rather than evicting older rows: the oldest row of a shutdown episode
 * is the `requested` line that establishes which process is being talked about, and losing a new row is
 * honest while rewriting history is not.
 */
export function createShutdownJournal(deps: {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  maxBytes?: number;
  maxLines?: number;
  now?: () => number;
}): ShutdownJournal {

  const env = deps.env ?? process.env;
  const path = shutdownJournalPath(deps.rootDir);
  const maxBytes = deps.maxBytes ?? envNumber(env.FUSION_SHUTDOWN_JOURNAL_MAX_BYTES, SHUTDOWN_JOURNAL_MAX_BYTES);
  const maxLines = deps.maxLines ?? SHUTDOWN_JOURNAL_MAX_LINES;
  const now = deps.now ?? (() => Date.now());

  let bytes = 0;
  let lines = 0;
  let measured = false;
  let appended = 0;
  let suppressedByCap = 0;
  let writeFailures = 0;
  let bytesWritten = 0;

  function measureOnce(): void {
    if (measured) return;
    measured = true;
    try {
      const stat = statSync(path);
      bytes = stat.size;
      // Counting lines costs one read of a file already capped in the hundreds of KB, once per process.
      const text = readFileSync(path, "utf8");
      lines = text.split("\n").filter((line) => line.trim().length > 0).length;
    } catch {
      bytes = 0;
      lines = 0;
    }
  }

  return {
    path,
    append(row) {
      measureOnce();
      if (bytes >= maxBytes || lines >= maxLines) {
        suppressedByCap += 1;
        return;
      }
      const entry: ShutdownJournalRow = {
        ...(row as ShutdownJournalRow),
        pid: row.pid ?? process.pid,
        at: row.at ?? new Date(now()).toISOString(),
      };
      // One line, newline-terminated, one write per row: the whole multi-process interleaving contract.
      const line = `${JSON.stringify(entry)}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");
      try {
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, line, "utf8");
        bytes += lineBytes;
        bytesWritten += lineBytes;
        lines += 1;
        appended += 1;
      } catch {
        // An unwritable journal must never fail the shutdown it is describing. Counted, not thrown.
        writeFailures += 1;
      }
    },
    stats() {
      return { path, appended, suppressedByCap, writeFailures, bytesWritten };
    },
  };
}

/** One read of the newest rows, for the supervisor's post-kill operator line and for diagnostics. */
export function readShutdownJournalTail(deps: {
  rootDir: string;
  maxBytes?: number;
}): { path: string; rows: ShutdownJournalRow[]; malformed: number; truncated: boolean } {
  const path = shutdownJournalPath(deps.rootDir);
  const cap = deps.maxBytes ?? SHUTDOWN_JOURNAL_TAIL_MAX_BYTES;
  const out = { path, rows: [] as ShutdownJournalRow[], malformed: 0, truncated: false };
  let text: string;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - cap);
    const handle = readFileSync(path);
    text = handle.subarray(start).toString("utf8");
    out.truncated = start > 0;
    if (start > 0) {
      // The first partial line belongs to a row whose head was outside the read window: drop it whole.
      const firstBreak = text.indexOf("\n");
      text = firstBreak === -1 ? "" : text.slice(firstBreak + 1);
    }
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as ShutdownJournalRow;
      if (parsed && typeof parsed.phase === "string") out.rows.push(parsed);
      else out.malformed += 1;
    } catch {
      out.malformed += 1;
    }
  }
  return out;
}

/** Byte cap from the environment, falling back to the default for anything non-numeric or non-positive. */
function envNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(String(raw).trim());
  return Number.isFinite(parsed) && Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
