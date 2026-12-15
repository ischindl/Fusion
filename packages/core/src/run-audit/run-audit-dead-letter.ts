/**
 * Run-audit dead letter — the file that exists so a lost audit row is a `cat` away.
 *
 * FNXC:RunAudit 2026-09-30 (RUFU-453):
 * When the run-audit sink loses a row today it leaves only a warn line naming the mutation type. The
 * row's payload — the ids and counts that make an incident readable — is gone, which is why
 * RUFU-451's proof row could never be recovered after the engine said it emitted one. The spill target
 * therefore lives OUTSIDE the PostgreSQL failure domain entirely: appending to a file is the one write
 * that stays available when the database that lost the row is the thing that is sick.
 *
 * Append-only JSONL, one line per row, one line per row ALWAYS — a multi-process host (`fn` desktop +
 * `fn serve` + engine workers) shares this file, so `O_APPEND` plus a single write per line is what
 * keeps lines whole. The pid is recorded INSIDE each row, not in the filename, because the file is
 * shared deliberately.
 *
 * The file is capped so a wedged database cannot grow it without bound, and the cap counts bytes
 * rather than rows because the rows that spill are exactly the ones carrying the largest metadata.
 * `deadLetterSuppressed` then names what the cap refused, so loss stays accounted for even here.
 */
import { appendFile, mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { RunAuditSinkRow } from "./audit-sink-writer.js";
import { applyRunAuditRunIdCap } from "./run-id-cap.js";
import { createLogger } from "../process/logger.js";

export const RUN_AUDIT_DEAD_LETTER_FILENAME = "run-audit-dead-letter.jsonl";
export const RUN_AUDIT_DEAD_LETTER_MAX_BYTES = 8 * 1024 * 1024;
/** Rows per replay INSERT round-trip. Matches the sink's own batch so replay is no heavier than a drain. */
export const RUN_AUDIT_DEAD_LETTER_REPLAY_BATCH_MAX = 50;
/** Archives kept after successful replays, newest first, so recovery is auditable but bounded. */
export const RUN_AUDIT_DEAD_LETTER_ARCHIVE_KEEP = 3;

/*
FNXC:RunAuditQuarantine 2026-12-07-04:00 (RUFU-969):
A row the durable schema can NEVER accept is not a queue item. Measured on the live spill file: 1 046 rows
missing only `runId` and 62 missing `agentId` as well, against a `project.run_audit_events` that declares
both NOT NULL (`postgres/schema/project.ts`). `replayRunAuditDeadLetter` inserts in batches of 50 and
counted a batch retained only in its `catch`, so with 56 % of the file poisoned every batch threw,
`retained === considered` held forever, and the documented promise that a spilled row is "replayable by the
submit-time id against the `(project_id, id)` conflict target" was unreachable — the NOT NULL violation
fires long before any conflict arbitration. Those rows now go to their own readable file, so the rest of the
spill drains and nothing is deleted.
*/
export const RUN_AUDIT_DEAD_LETTER_QUARANTINE_FILENAME = "run-audit-dead-letter.jsonl.quarantine.jsonl";
export const RUN_AUDIT_DEAD_LETTER_QUARANTINE_MAX_BYTES = 2 * 1024 * 1024;
/** Rows one pass may re-offer individually after a refused batch. Bounds a degrade to one pass of work. */
export const RUN_AUDIT_DEAD_LETTER_DEGRADE_MAX = 200;
/**
 * Rows one pass may consider at all.
 *
 * FNXC:RunAuditQuarantine 2026-12-07-04:24 (RUFU-969):
 * A file of the operator's measured size (1 936 rows) must cost a bounded number of transactions per boot,
 * not an unbounded sweep of a pool whose ceiling is single digits. The tail is not lost: it is unread by
 * this pass, so it stays in the canonical file for the next one.
 */
export const RUN_AUDIT_DEAD_LETTER_REPLAY_ROW_MAX = 500;

const defaultLog = createLogger("run-audit");

/** A spilled row plus why it spilled. The whole point is that this stays readable without a database. */
export type RunAuditDeadLetterRow = RunAuditSinkRow & {
  spilledAt: string;
  reason: string;
  pid: number;
};

export type RunAuditDeadLetterReadResult = {
  path: string;
  bytes: number;
  rows: RunAuditDeadLetterRow[];
  /** Lines that parsed as nothing — counted, never thrown away silently. */
  malformed: number;
  /** True when the read stopped at the byte cap and later lines were not examined. */
  truncated: boolean;
};

/**
 * One line of the spill file with its classification, in file order.
 *
 * FNXC:RunAuditQuarantine 2026-12-07-04:02 (RUFU-969):
 * The replay pass needs the ORIGINAL line beside the parsed row, because draining the file means writing
 * back the bytes of every row that is not proven durable — re-serialising a retained row would rewrite the
 * very evidence the file exists to preserve (and a row the cap truncated cannot be re-written at all).
 */
export type RunAuditDeadLetterEntry = {
  line: string;
  /** The parsed row, or null when the line did not parse (`malformed`). */
  row: RunAuditDeadLetterRow | null;
  /** Set when the row cannot satisfy the durable not-null column set; it is quarantined, never offered. */
  uninsertableCode?: RunAuditUninsertableCode;
};

/**
 * The closed set of reasons a parsed row can never satisfy `project.run_audit_events`.
 *
 * Derived from the schema's NOT NULL column set, not from a hand-maintained list: `agent_id` and `run_id`
 * are the only two a healthy spill can plausibly lack (the emitters that omitted them are the defect this
 * card closes), while `id` / `mutationType` / `target` are already the reader's validity gate.
 */
export type RunAuditUninsertableCode =
  | "missing-agent-id"
  | "missing-run-id"
  /** Another not-null column (`timestamp` / `domain` / `mutation_type` / `target`) is blank. */
  | "missing-column"
  /** The row passed the read-side gate and the DATABASE still refused it on a constraint. */
  | "constraint-violation";

/**
 * Classifies one spilled row against the durable not-null column set, BEFORE any INSERT is offered.
 *
 * The whole point is to identify the poison without paying for a refused transaction: an offered batch that
 * dies on a NOT NULL violation takes up to 49 healthy siblings with it, which is the defect, not the probe.
 */
export function classifyRunAuditDeadLetterRow(
  row: Partial<RunAuditDeadLetterRow> | null | undefined,
): RunAuditUninsertableCode | null {
  if (!row) return "missing-column";
  const agentId = typeof row.agentId === "string" ? row.agentId.trim() : "";
  const runId = typeof row.runId === "string" ? row.runId.trim() : "";
  if (agentId === "" && runId === "") return "missing-agent-id";
  if (agentId === "") return "missing-agent-id";
  if (runId === "") return "missing-run-id";
  for (const key of ["timestamp", "domain", "mutationType", "target"] as const) {
    const value = row[key];
    if (typeof value !== "string" || value.trim() === "") return "missing-column";
  }
  return null;
}

export type RunAuditDeadLetterReplayResult = {
  path: string;
  considered: number;
  /** Rows the insert reported as newly landed. An already-present row replays as 0, not as an error. */
  replayed: number;
  malformed: number;
  /** Rows left un-recovered by a refused insert; they stay in the file for the next pass. */
  retained: number;
  /** Present when a pass archived the file, so the operator can see where the evidence went. */
  archivedTo?: string;
  /*
  FNXC:RunAuditQuarantine 2026-12-07-04:05 (RUFU-969):
  Additive by design — every pre-existing field keeps its exact meaning so the saturation fixture and the
  refused-pass test keep asserting what they assert today.
  */
  /** Rows this pass moved to the quarantine file because the durable schema can never accept them. */
  quarantined: number;
  /** The quarantine file's path, present whenever a pass had anything to set aside. */
  quarantinePath?: string;
  /** True when the remainder could not be written back, so the caller must not read a drain into it. */
  rewriteRefused: boolean;
  /** Counts per quarantine code, so "why is this row set aside" is answerable without reading prose. */
  quarantineCodes: Partial<Record<RunAuditUninsertableCode, number>>;
};

/** The spill handle the sink writer uses. Mirrors `RunAuditSinkDeadLetter` plus failure accounting. */
export type RunAuditDeadLetterSink = {
  append(row: RunAuditSinkRow, reason: string): Promise<{ written: boolean; suppressed: boolean }>;
  stats(): { path: string; bytes: number; rows: number; suppressed: number; writeFailures: number };
  close(): Promise<void>;
};

export function runAuditDeadLetterPath(rootDir: string): string {
  return join(rootDir, ".fusion", "logs", RUN_AUDIT_DEAD_LETTER_FILENAME);
}

/** The sibling file holding rows the durable schema can never accept. Readable, capped, never a delete. */
export function runAuditDeadLetterQuarantinePath(rootDir: string): string {
  return join(rootDir, ".fusion", "logs", RUN_AUDIT_DEAD_LETTER_QUARANTINE_FILENAME);
}

function bytesFrom(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * One shared, capped, append-only spill file under `<rootDir>/.fusion/logs/`.
 *
 * Every failure mode here — a read-only filesystem, a full disk, a cap already reached — returns
 * "suppressed" instead of throwing, because the caller is a telemetry writer whose own contract is
 * that it cannot alter the lifecycle that emitted the row.
 */
export function createRunAuditDeadLetterSink(deps: {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  maxBytes?: number;
  log?: { warn: (message: string) => void };
}): RunAuditDeadLetterSink {
  const env = deps.env ?? process.env;
  const log = deps.log ?? defaultLog;
  const path = runAuditDeadLetterPath(deps.rootDir);
  const maxBytes = deps.maxBytes ?? bytesFrom(env.FUSION_RUN_AUDIT_DEAD_LETTER_MAX_BYTES, RUN_AUDIT_DEAD_LETTER_MAX_BYTES);

  let bytes = 0;
  let bytesMeasured = false;
  let rows = 0;
  let suppressed = 0;
  let writeFailures = 0;
  let warnedCap = false;
  let warnedIo = false;
  let closing: Promise<void> | null = null;

  async function measureOnce(): Promise<void> {
    if (bytesMeasured) return;
    bytesMeasured = true;
    try {
      // Measured, not assumed: sibling `fn` processes may already have filled part of the cap.
      bytes = (await stat(path)).size;
    } catch {
      bytes = 0;
    }
  }

  return {
    async append(row, reason) {
      await measureOnce();
      const entry: RunAuditDeadLetterRow = {
        ...row,
        spilledAt: new Date().toISOString(),
        reason,
        pid: process.pid,
      };
      // One line, terminated, never two writes: an interleave can split a line but never merge one.
      const line = `${JSON.stringify(entry)}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");

      if (bytes + lineBytes > maxBytes) {
        suppressed += 1;
        if (!warnedCap) {
          warnedCap = true;
          log.warn(`[run-audit] dead letter at its ${maxBytes} byte cap — further rows suppressed: ${path}`);
        }
        return { written: false, suppressed: true };
      }

      try {
        await mkdir(dirname(path), { recursive: true });
        // O_APPEND semantics with a single write per line is the whole multi-process contract.
        await appendFile(path, line, "utf8");
        bytes += lineBytes;
        rows += 1;
        return { written: true, suppressed: false };
      } catch (error) {
        writeFailures += 1;
        if (!warnedIo) {
          warnedIo = true;
          log.warn(`[run-audit] dead letter unwritable (${error instanceof Error ? error.name : "error"}) — rows lost here are counted only: ${path}`);
        }
        return { written: false, suppressed: true };
      }
    },

    stats() {
      return { path, bytes, rows, suppressed, writeFailures };
    },

    async close() {
      // Nothing is buffered — every append is its own O_APPEND write — so close only has to be safe
      // to call twice from a shutdown path that may already be draining.
      closing ??= Promise.resolve();
      await closing;
    },
  };
}

/** Reads the spill file for the diagnostics surface and for replay. Malformed lines count, never throw. */
export async function readRunAuditDeadLetter(deps: {
  rootDir: string;
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<RunAuditDeadLetterReadResult> {
  const entries = await readRunAuditDeadLetterEntries(deps);
  return {
    path: entries.path,
    bytes: entries.bytes,
    rows: entries.entries.flatMap((entry) => (entry.row ? [entry.row] : [])),
    malformed: entries.malformed,
    truncated: entries.truncated,
  };
}

/**
 * Reads the spill file keeping each line's ORIGINAL bytes beside its parsed row.
 *
 * FNXC:RunAuditQuarantine 2026-12-07-04:06 (RUFU-969):
 * `readRunAuditDeadLetter` above stays the diagnostics-facing projection; this is the form the replay pass
 * needs, because draining the file has to write back the untouched bytes of every row that is not proven
 * durable. A re-serialised row is a rewritten row, and this file is the only copy of what the database
 * refused.
 */
export async function readRunAuditDeadLetterEntries(deps: {
  rootDir: string;
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{ path: string; bytes: number; entries: RunAuditDeadLetterEntry[]; malformed: number; truncated: boolean }> {
  const env = deps.env ?? process.env;
  const path = runAuditDeadLetterPath(deps.rootDir);
  const cap = deps.maxBytes ?? bytesFrom(env.FUSION_RUN_AUDIT_DEAD_LETTER_MAX_BYTES, RUN_AUDIT_DEAD_LETTER_MAX_BYTES);
  const empty = { path, bytes: 0, entries: [] as RunAuditDeadLetterEntry[], malformed: 0, truncated: false };

  let handle = null;
  try {
    handle = await open(path, "r");
  } catch {
    return empty;
  }
  try {
    const size = (await handle.stat()).size;
    const readBytes = Math.min(size, cap);
    const buffer = Buffer.alloc(readBytes);
    await handle.read(buffer, 0, readBytes, 0);
    const lines = buffer.toString("utf8").split("\n");
    if (readBytes < size) lines.pop(); // a truncated tail is an unread line, not a malformed one
    const entries: RunAuditDeadLetterEntry[] = [];
    let malformed = 0;
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      try {
        const parsed = JSON.parse(line) as RunAuditDeadLetterRow;
        if (typeof parsed?.id === "string" && typeof parsed?.mutationType === "string") {
          /*
          FNXC:RunAuditRunIdCap 2026-11-24-19:26 (RUFU-881):
          The run id is capped on READ, not only on the replay write, because this file outlives builds: a
          spill written by a build without the cap holds whatever that build accepted, and the bytes on disk
          are the only copy of a row the database refused. Reading it back uncapped would make a replay - or
          the `GET /api/diagnostics/run-audit-sink?rows=N` echo of these same rows - the one path that handles
          a historical over-long value, i.e. the channel that could grow the same 675 MB again. `insertRunAuditEventsBatched` caps again on the way in; this line is what keeps an over-long id from ever becoming a
          value a caller can hold, inspect, or route somewhere else. The evidence keys ride along, so an
          operator reading the spill can still match a row to the run it came from.
          */
          const capped = applyRunAuditRunIdCap(parsed);
          parsed.runId = capped.runId;
          parsed.metadata = capped.metadata ?? parsed.metadata ?? null;
          /*
          FNXC:RunAuditQuarantine 2026-12-07-04:08 (RUFU-969):
          The uninsertable class is identified HERE, at the read, rather than by offering the row to a
          transaction and reading the failure back. `malformed` keeps its meaning of "did not parse": a row
          that parsed fine but cannot satisfy a NOT NULL column is a different fact and gets its own code.
          */
          const uninsertableCode = classifyRunAuditDeadLetterRow(parsed);
          entries.push(uninsertableCode ? { line, row: parsed, uninsertableCode } : { line, row: parsed });
        } else {
          malformed += 1;
          entries.push({ line, row: null });
        }
      } catch {
        malformed += 1;
        entries.push({ line, row: null });
      }
    }
    return { path, bytes: size, entries, malformed, truncated: readBytes < size };
  } catch {
    return empty;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** One quarantine append's outcome, index-aligned with the queue entry it was attempted for. */
type RunAuditDeadLetterQuarantineOutcome =
  | { written: true }
  | { written: false; reason: "quarantine-cap" | "quarantine-write-failure" };

/** Per-line quarantine append seam. The production default is this module's own O_APPEND write. */
type RunAuditDeadLetterLineAppender = (path: string, line: string) => Promise<void>;

/*
FNXC:RunAuditQuarantine 2026-12-15-13:31 (RUFU-1400):
The return is a PER-ENTRY, index-aligned outcome array, not `{ written, suppressed }` counts. Counts cannot
answer WHICH entries were refused: the caller needs each suppressed entry's identity to un-add it from the
settled set before the spill rewrite, and a mid-list failure with later successes misattributes per-code
counts under a queue-order counting assumption. The optional `appendLine` seam exists so a test can fail one
mid-list append while later entries succeed; the production path is byte-identical (the default IS the
appendFile write this function always made).
*/
/**
 * Appends rows to the quarantine file, one write per line under its own byte cap.
 *
 * FNXC:RunAuditQuarantine 2026-12-07-04:12 (RUFU-969):
 * Same append-only contract as the spill file — a sibling `fn` process may be appending while a pass runs.
 * The row is written VERBATIM with its spill envelope intact plus `quarantinedAt` and `quarantineCode`, so
 * an operator can still read what the database refused and why. Nothing here invents a column, loosens one,
 * or drops a byte to shorten a queue.
 */
async function appendRunAuditDeadLetterQuarantine(deps: {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  entries: Array<{ row: RunAuditDeadLetterRow; code: RunAuditUninsertableCode }>;
  appendLine?: RunAuditDeadLetterLineAppender;
}): Promise<RunAuditDeadLetterQuarantineOutcome[]> {
  const env = deps.env ?? process.env;
  const path = runAuditDeadLetterQuarantinePath(deps.rootDir);
  const maxBytes = bytesFrom(env.FUSION_RUN_AUDIT_DEAD_LETTER_QUARANTINE_MAX_BYTES, RUN_AUDIT_DEAD_LETTER_QUARANTINE_MAX_BYTES);
  const append = deps.appendLine ?? ((linePath, line) => appendFile(linePath, line, "utf8"));
  let bytes = 0;
  try {
    bytes = (await stat(path)).size;
  } catch {
    bytes = 0;
  }
  const outcomes: RunAuditDeadLetterQuarantineOutcome[] = [];
  for (const { row, code } of deps.entries) {
    const line = `${JSON.stringify({
      ...row,
      quarantineCode: code,
      quarantinedAt: new Date().toISOString(),
      quarantinedByPid: process.pid,
    })}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (bytes + lineBytes > maxBytes) {
      outcomes.push({ written: false, reason: "quarantine-cap" });
      continue;
    }
    try {
      await mkdir(dirname(path), { recursive: true });
      await append(path, line);
      bytes += lineBytes;
      outcomes.push({ written: true });
    } catch {
      // A quarantine file that cannot be written leaves the row in the spill file; see the caller.
      outcomes.push({ written: false, reason: "quarantine-write-failure" });
    }
  }
  return outcomes;
}

/**
 * Classifies a replay refusal from the Postgres error code, never from error prose.
 *
 * `23502` (not-null), `23503` (fk), `23505` (unique), and `22P02` (invalid text representation) are facts
 * about THE ROW; `42P01` is a missing relation and every other value means the database could not be asked
 * usefully. Only the first group can justify setting a row aside — treating a transport failure as a row
 * defect would quarantine healthy evidence because a server was restarting.
 */
function classifyReplayRefusal(error: unknown): "constraint" | "relation-missing" | "transport-or-unknown" {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return "transport-or-unknown";
  if (code === "23502" || code === "23503" || code === "23505" || code === "22P02") return "constraint";
  if (code === "42P01") return "relation-missing";
  return "transport-or-unknown";
}

/** Newest-first archive names, so a bounded prune keeps the most recent recoveries. */async function listArchives(path: string): Promise<string[]> {
  const dir = dirname(path);
  const base = path.slice(path.lastIndexOf("/") + 1);
  try {
    const entries = await readdir(dir);
    return entries
      .filter((name) => name.startsWith(`${base}.replayed-`))
      .sort()
      .reverse()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Replays the spill through the caller's real durable insert, at most one bounded pass.
 *
 * Idempotency is structural, not hoped for: the row id was assigned when the row was FIRST accepted,
 * so a row that actually landed and only appeared lost replays onto the `(project_id, id)` primary key
 * and the insert's `ON CONFLICT DO NOTHING` turns it into a no-op. A pass that recovers anything then
 * moves the file aside rather than rewriting it — an appending sibling holds an O_APPEND handle, and
 * renaming is the one operation that cannot lose a line that another process wrote mid-pass.
 */
export async function replayRunAuditDeadLetter(deps: {
  rootDir: string;
  insert: (rows: RunAuditSinkRow[]) => Promise<number>;
  maxRows?: number;
  env?: NodeJS.ProcessEnv;
  log?: { warn: (message: string) => void };
  /** Per-line quarantine append seam for behavioral tests; the production path uses the default O_APPEND write. */
  appendLine?: RunAuditDeadLetterLineAppender;
}): Promise<RunAuditDeadLetterReplayResult> {
  const log = deps.log ?? defaultLog;
  const read = await readRunAuditDeadLetterEntries(deps);
  const parsed = read.entries.filter((entry): entry is RunAuditDeadLetterEntry & { row: RunAuditDeadLetterRow } => entry.row !== null);
  const considered = parsed.slice(0, deps.maxRows ?? RUN_AUDIT_DEAD_LETTER_REPLAY_ROW_MAX);
  const result: RunAuditDeadLetterReplayResult = {
    path: read.path,
    considered: considered.length,
    replayed: 0,
    malformed: read.malformed,
    retained: 0,
    quarantined: 0,
    rewriteRefused: false,
    quarantineCodes: {},
  };
  if (considered.length === 0) return result;

  const stripEnvelope = ({ spilledAt: _s, reason: _r, pid: _p, ...row }: RunAuditDeadLetterRow) => row;
  /** Entries whose rows are proven durable, or set aside; the file rewrite removes exactly these lines. */
  const settled = new Set<RunAuditDeadLetterEntry>();
  /*
  FNXC:RunAuditQuarantine 2026-12-15-13:31 (RUFU-1400):
  The queue carries each entry's ORIGINATING reference beside row and code, because a suppressed append must
  be removable from `settled` by identity before the rewrite runs. A count-only queue cannot un-add what it
  cannot name.
  */
  const quarantine: Array<{ entry: RunAuditDeadLetterEntry; row: RunAuditDeadLetterRow; code: RunAuditUninsertableCode }> = [];

  // (1) The uninsertable class is identified from the row's own columns, before any transaction is spent.
  const offerable: Array<RunAuditDeadLetterEntry & { row: RunAuditDeadLetterRow }> = [];
  for (const entry of considered) {
    if (!entry.uninsertableCode) { offerable.push(entry); continue; }
    quarantine.push({ entry, row: entry.row, code: entry.uninsertableCode });
    settled.add(entry);
  }

  // (2) Batch fast path, then a per-row degrade behind it. A row's own insert decides its fate.
  let degradeBudget = RUN_AUDIT_DEAD_LETTER_DEGRADE_MAX;
  for (let offset = 0; offset < offerable.length; offset += RUN_AUDIT_DEAD_LETTER_REPLAY_BATCH_MAX) {
    const batch = offerable.slice(offset, offset + RUN_AUDIT_DEAD_LETTER_REPLAY_BATCH_MAX);
    try {
      const landed = await deps.insert(batch.map((entry) => stripEnvelope(entry.row)));
      /*
      `replayed` keeps its exact historical meaning: rows the INSERT reported as newly landed. A resolved
      batch settles every row it offered, because ON CONFLICT DO NOTHING means each one is now in the table
      — newly landed or already durable — but only the returned count may be called `replayed`.
      */
      result.replayed += landed;
      for (const entry of batch) settled.add(entry);
      continue;
    } catch {
      result.retained += batch.length;
      // The batch refused: re-offer ITS rows individually so one bad neighbour stops costing forty-nine.
      for (const entry of batch) {
        if (degradeBudget <= 0) break;
        degradeBudget -= 1;
        try {
          await deps.insert([stripEnvelope(entry.row)]);
          result.replayed += 1;
          result.retained -= 1;
          settled.add(entry);
        } catch (rowError) {
          if (classifyReplayRefusal(rowError) !== "constraint") {
            /*
            Pool-honesty: a refusal that is not about the row (a down server, a missing relation, an
            unreadable pool) is the same refusal the batch already got, so it will be every remaining row's
            refusal too. Stopping here costs ONE extra check-out per refused batch instead of fifty.
            */
            break;
          }
          quarantine.push({ entry, row: entry.row, code: "constraint-violation" });
          settled.add(entry);
          result.retained -= 1;
        }
      }
    }
  }

  // (3) Quarantine what the schema can never accept, and only count what actually left the spill file.
  if (quarantine.length > 0) {
    const outcomes = await appendRunAuditDeadLetterQuarantine({
      rootDir: deps.rootDir,
      env: deps.env,
      entries: quarantine,
      appendLine: deps.appendLine,
    });
    result.quarantinePath = runAuditDeadLetterQuarantinePath(deps.rootDir);
    /*
    FNXC:RunAuditQuarantine 2026-12-15-13:31 (RUFU-1400):
    Per-entry outcomes, not a queue-order count. A row the quarantine file REFUSED is NOT settled: it is
    un-added from `settled` here, so its line is not in `settledLines` when the rewrite runs, stays
    byte-identical in the canonical spill file, and is owed a later pass — exactly what this loop always
    claimed. Pre-fix the suppressed entries stayed settled and the rename-aside + rebuild DELETED them from
    the canonical file while they were never written to quarantine; their only other copy is the `.replayed-*`
    archive, which `RUN_AUDIT_DEAD_LETTER_ARCHIVE_KEEP` prunes and `rm`s — delayed destruction of durable
    audit evidence. Each suppressed row is counted `retained` (per-entry, so a mid-list failure with later
    successes attributes per-code counts to the RIGHT entries); no `dropped` counter is added — the RUFU-453
    accounting contract keeps its shape: every considered row is settled (durable or actually quarantined)
    or un-settled (retained, physically on disk).
    */
    for (let index = 0; index < quarantine.length; index += 1) {
      const item = quarantine[index]!;
      const outcome = outcomes[index]!;
      if (outcome.written) {
        result.quarantined += 1;
        result.quarantineCodes[item.code] = (result.quarantineCodes[item.code] ?? 0) + 1;
      } else {
        settled.delete(item.entry);
        result.retained += 1;
      }
    }
  }

  if (result.retained === result.considered) {
    log.warn(`[run-audit] dead-letter replay recovered nothing — leaving ${result.considered} row(s) in place: ${read.path}`);
    return result;
  }

  /*
  FNXC:RunAuditQuarantine 2026-12-07-04:20 (RUFU-969):
  Draining the file. Removal is a rename aside plus a fresh create, never an in-place truncate, because an
  appending sibling holds an O_APPEND handle and a rename is the one operation that cannot lose a line it
  wrote mid-pass.
  */
  const archive = `${read.path}.replayed-${new Date().toISOString().replace(/[:.]/g, "")}`;
  try {
    await rename(read.path, archive);
    result.archivedTo = archive;
  } catch {
    // Failing to archive only means the next pass re-reads rows that are already durable.
    return result;
  }
  for (const stale of (await listArchives(read.path)).slice(RUN_AUDIT_DEAD_LETTER_ARCHIVE_KEEP)) {
    await rm(stale, { force: true }).catch(() => undefined);
  }

  /*
  The remainder is recomputed from the ARCHIVE's bytes rather than from the pre-pass read, because a sibling
  may have appended between the two — and that line is in the file that was just renamed. Anything this pass
  did not account for goes back verbatim; anything it did account for is exactly the line text it settled.
  */
  const rewrite = await rewriteRunAuditDeadLetterFile({
    rootDir: deps.rootDir,
    env: deps.env,
    archivePath: archive,
    settledLines: new Set([...settled].map((entry) => entry.line)),
  });
  result.rewriteRefused = rewrite.refused;
  return result;
}

/**
 * Rebuilds the canonical spill file from an archive, minus the lines a pass accounted for.
 *
 * FNXC:RunAuditQuarantine 2026-12-07-05:10 (RUFU-963):
 * Exported because the refusal to truncate is the part an operator must be able to reason about, and a
 * caller that renames the file aside needs the same create-not-overwrite rule. O_EXCL (`wx`) rather than
 * `w`: if a sibling already created the canonical path, truncating it would delete rows this pass never
 * read, so the remainder stays in the archive (readable) and the pass says so instead of overwriting.
 */
export async function rewriteRunAuditDeadLetterFile(deps: {
  rootDir: string;
  env?: NodeJS.ProcessEnv;
  archivePath: string;
  settledLines: Set<string>;
}): Promise<{ refused: boolean; remaining: number }> {
  const env = deps.env ?? process.env;
  const path = runAuditDeadLetterPath(deps.rootDir);
  const cap = bytesFrom(env.FUSION_RUN_AUDIT_DEAD_LETTER_MAX_BYTES, RUN_AUDIT_DEAD_LETTER_MAX_BYTES);
  let text = "";
  try {
    const handle = await open(deps.archivePath, "r");
    try {
      const size = Math.min((await handle.stat()).size, cap);
      const buffer = Buffer.alloc(size);
      await handle.read(buffer, 0, size, 0);
      text = buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return { refused: true, remaining: 0 };
  }

  const remaining = text.split("\n").filter((line) => line.trim().length > 0 && !deps.settledLines.has(line));
  if (remaining.length === 0) return { refused: false, remaining: 0 };

  try {
    const handle = await open(path, "wx");
    try {
      await handle.writeFile(`${remaining.join("\n")}\n`, "utf8");
    } finally {
      await handle.close();
    }
    return { refused: false, remaining: remaining.length };
  } catch {
    return { refused: true, remaining: remaining.length };
  }
}

/** Writes a replayed file back out — used by the archive prune test and by nothing in the hot path. */
export async function writeRunAuditDeadLetterLines(rootDir: string, lines: string[]): Promise<string> {
  const path = runAuditDeadLetterPath(rootDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.join("\n"), "utf8");
  return path;
}
