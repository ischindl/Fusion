import * as fs from "node:fs";
import * as path from "node:path";
import { DASHBOARD_USER_ID, type MessageCreateInput } from "../types/messaging/messages.js";
import { emitBoundedRunAuditWithOutcome, type RunAuditSinkHost } from "../run-audit/emit-bounded-run-audit.js";
import { parseOomKillCount, parseSwapFreeBytes, type HostMemoryProbeReading } from "./host-memory-probe.js";

/*
FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
The durable death record of a supervised dashboard child, and the file handoff that carries it from the
supervising parent (which holds no TaskStore and cannot write an audit row) to the next child boot (which
holds the store and emits the row).

Why a file handoff and not a direct write: the supervisor parent process has no message store and no
audit sink by construction, so a death observed while no dashboard child was alive could otherwise
vanish with the process that saw it. The parent therefore writes ONE pending record file per death into
`<fusionDir>/dashboard-child-exits/pending/`; the next child boot drains the directory, emits exactly one
`dashboard:child-exit` audit row per record through the FN-9177 bounded seam, raises the one-shot mailbox
notice for the FIRST death of each crash episode, and deletes each file only after its row landed (or the
host proved it can never land). At-most-once: a deleted file is never re-emitted; a kept file (host
failed/timed-out) is retried by the next boot.

Provenance rule (the pid-match invariant): `childSample` is populated ONLY from a sample file the child
itself wrote whose `pid` equals the dead child's pid. A stale sample left by a previous generation, a
sample written by any other process, or an unparseable file yields `childSample: null` plus a fixed
`sampleRejection` code — a sample that cannot be attributed to the dying pid is not evidence about it.
Unknown values stay null; 0 and -1 are never produced for an unmeasured quantity.

Nothing in this module throws: a broken record file, an unreadable directory, or a hostile sink degrades
to counted nulls, because the record machinery must never become the reason a boot or a shutdown fails.
*/

/** The run-audit mutation type declared for one drained child-exit record. */
export const DASHBOARD_CHILD_EXIT_MUTATION_TYPE = "dashboard:child-exit";

/** Bumped when the record shape changes; a file with another schema value is malformed, never coerced. */
export const DASHBOARD_CHILD_EXIT_RECORD_SCHEMA = 1;

/** Directory name under `<fusionDir>` that owns the handoff. */
export const DASHBOARD_CHILD_EXITS_DIR_NAME = "dashboard-child-exits";

/** How a child died. Fixed vocabulary; anything else in a record file is malformed. */
export type DashboardChildExitCause = "crash" | "startup-error" | "crash-loop-give-up" | "recycle";

/** Why a child heap sample could NOT be attributed to the dead child. Fixed vocabulary. */
export type DashboardChildSampleRejection = "pid-mismatch" | "no-sample" | "no-pid" | "unreadable" | "malformed";

/** The child's own last-reported memory sample, attributed by pid. */
export interface DashboardChildHeapSample {
  pid: number;
  heapUsedBytes: number | null;
  heapLimitBytes: number | null;
  rssBytes: number | null;
  /** Always the fixed literal: the child measured itself; no other source exists. */
  source: "child-self-report";
  /** Age of the sample when the child died; null when the sample carried no usable timestamp. */
  ageMs: number | null;
}

/** The rolling sample the child writes on observable paths and periodically (otherwise: last write wins). */
export interface DashboardChildSelfSample {
  pid: number;
  heapUsedBytes: number | null;
  heapLimitBytes: number | null;
  rssBytes: number | null;
  source: "child-self-report";
  /** Wall-clock ms of the write; the parent turns this into the sample age at death. */
  atMs: number;
}

/** One durable child-exit record, exactly as it lands in a pending file and as the drain emits it. */
export interface DashboardChildExitRecord {
  schema: typeof DASHBOARD_CHILD_EXIT_RECORD_SCHEMA;
  /** ISO-8601 instant the parent wrote the record (death time + epsilon). */
  recordedAt: string;
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  /** Child lifetime from attach to exit; null only when the parent could not measure it. */
  uptimeMs: number | null;
  /** Crash budget consumed at the moment of this exit. */
  restartCount: number;
  /** True when the operator had already asked the parent to stop when the child died. */
  wasStopping: boolean;
  cause: DashboardChildExitCause;
  /** Crash-episode identity: one mailbox notice per episode, deduped on this id. */
  episodeId: string | null;
  /** Populated ONLY under the pid-match rule; null otherwise, with `sampleRejection` naming why. */
  childSample: DashboardChildHeapSample | null;
  sampleRejection: DashboardChildSampleRejection | null;
  /** Host-pressure readings taken by the parent at record time; each null when unmeasured. */
  host: {
    memAvailableBytes: number | null;
    swapFreeBytes: number | null;
    oomKills: number | null;
  };
}

/** The parent-side assembly input: what the supervisor loop knows at the exit decision. */
export interface DashboardChildExitRecordAssembly {
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  uptimeMs: number | null;
  restartCount: number;
  wasStopping: boolean;
  cause: DashboardChildExitCause;
  episodeId: string | null;
}

const CAUSES: readonly DashboardChildExitCause[] = ["crash", "startup-error", "crash-loop-give-up", "recycle"];
const REJECTIONS: readonly DashboardChildSampleRejection[] = ["pid-mismatch", "no-sample", "no-pid", "unreadable", "malformed"];

/** `<fusionDir>/dashboard-child-exits` — the handoff root. */
export function dashboardChildExitsDir(fusionDir: string): string {
  return path.join(fusionDir, DASHBOARD_CHILD_EXITS_DIR_NAME);
}

/** `<fusionDir>/dashboard-child-exits/pending` — the death-record queue the parent appends to. */
export function pendingChildExitRecordsDir(fusionDir: string): string {
  return path.join(dashboardChildExitsDir(fusionDir), "pending");
}

/** `<fusionDir>/dashboard-child-exits/child-sample.json` — the child's rolling self-sample. */
export function childSelfSamplePath(fusionDir: string): string {
  return path.join(dashboardChildExitsDir(fusionDir), "child-sample.json");
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveIntOrNull(value: unknown): number | null {
  const n = finiteOrNull(value);
  return n !== null && n >= 0 ? n : null;
}

/**
 * Validates one raw record file payload into the closed record shape. Returns null when the payload is
 * not a record this contract can stand behind (wrong schema, unknown cause, unusable body): a malformed
 * file is never coerced into a plausible record, because a coerced death is a fabricated one.
 */
export function normalizeDashboardChildExitRecord(raw: unknown): DashboardChildExitRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== DASHBOARD_CHILD_EXIT_RECORD_SCHEMA) return null;
  if (typeof obj.recordedAt !== "string" || obj.recordedAt.length === 0) return null;
  const cause = obj.cause;
  if (!CAUSES.includes(cause as DashboardChildExitCause)) return null;

  const sample = normalizeChildHeapSample(obj.childSample);
  const rejectionRaw = obj.sampleRejection;
  const sampleRejection = REJECTIONS.includes(rejectionRaw as DashboardChildSampleRejection)
    ? (rejectionRaw as DashboardChildSampleRejection)
    : null;
  // The provenance invariant, re-checked on read: a sample and a rejection are mutually exclusive.
  const childSample = sample !== null && sampleRejection === null ? sample : null;

  const host = (typeof obj.host === "object" && obj.host !== null ? obj.host : {}) as Record<string, unknown>;
  const restartCount = finiteOrNull(obj.restartCount);

  return {
    schema: DASHBOARD_CHILD_EXIT_RECORD_SCHEMA,
    recordedAt: obj.recordedAt,
    pid: positiveIntOrNull(obj.pid),
    exitCode: finiteOrNull(obj.exitCode),
    signal: typeof obj.signal === "string" && obj.signal.length > 0 ? obj.signal : null,
    uptimeMs: positiveIntOrNull(obj.uptimeMs),
    restartCount: restartCount !== null && restartCount >= 0 ? restartCount : 0,
    wasStopping: obj.wasStopping === true,
    cause: cause as DashboardChildExitCause,
    episodeId: typeof obj.episodeId === "string" && obj.episodeId.length > 0 ? obj.episodeId : null,
    childSample,
    sampleRejection: childSample !== null ? null : sampleRejection,
    host: {
      memAvailableBytes: positiveIntOrNull(host.memAvailableBytes),
      swapFreeBytes: positiveIntOrNull(host.swapFreeBytes),
      oomKills: positiveIntOrNull(host.oomKills),
    },
  };
}

function normalizeChildHeapSample(raw: unknown): DashboardChildHeapSample | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.source !== "child-self-report") return null;
  const pid = positiveIntOrNull(obj.pid);
  if (pid === null) return null;
  return {
    pid,
    heapUsedBytes: positiveIntOrNull(obj.heapUsedBytes),
    heapLimitBytes: positiveIntOrNull(obj.heapLimitBytes),
    rssBytes: positiveIntOrNull(obj.rssBytes),
    source: "child-self-report",
    ageMs: positiveIntOrNull(obj.ageMs),
  };
}

/**
 * The pid-match provenance rule, as one pure decision. The sample counts ONLY when the dead child's pid
 * is known and equals the sample file's pid; every other outcome is a null sample plus the fixed
 * rejection code. Never throws.
 */
export function resolveChildHeapSample(
  deadPid: number | null,
  rawSample: unknown,
  hasSampleFile: boolean,
  readFailure: "unreadable" | null,
  nowMs: number,
): { sample: DashboardChildHeapSample | null; rejection: DashboardChildSampleRejection | null } {
  if (deadPid === null) return { sample: null, rejection: "no-pid" };
  if (readFailure === "unreadable") return { sample: null, rejection: "unreadable" };
  if (!hasSampleFile) return { sample: null, rejection: "no-sample" };
  const normalized = normalizeChildHeapSample(rawSample);
  if (normalized === null) return { sample: null, rejection: "malformed" };
  if (normalized.pid !== deadPid) return { sample: null, rejection: "pid-mismatch" };
  const ageMs = typeof (rawSample as { atMs?: unknown }).atMs === "number" && Number.isFinite((rawSample as { atMs: number }).atMs)
    ? Math.max(0, Math.round(nowMs - (rawSample as { atMs: number }).atMs))
    : null;
  return {
    sample: {
      pid: normalized.pid,
      heapUsedBytes: normalized.heapUsedBytes,
      heapLimitBytes: normalized.heapLimitBytes,
      rssBytes: normalized.rssBytes,
      source: "child-self-report",
      ageMs,
    },
    rejection: null,
  };
}

/** Builds the durable record from the parent's exit facts, host probe, and resolved sample. */
export function buildDashboardChildExitRecord(
  assembly: DashboardChildExitRecordAssembly,
  host: HostMemoryProbeReading,
  sample: { sample: DashboardChildHeapSample | null; rejection: DashboardChildSampleRejection | null },
  nowMs: number,
): DashboardChildExitRecord {
  return {
    schema: DASHBOARD_CHILD_EXIT_RECORD_SCHEMA,
    recordedAt: new Date(nowMs).toISOString(),
    pid: assembly.pid,
    exitCode: assembly.exitCode,
    signal: assembly.signal,
    uptimeMs: assembly.uptimeMs,
    restartCount: assembly.restartCount,
    wasStopping: assembly.wasStopping,
    cause: assembly.cause,
    episodeId: assembly.episodeId,
    childSample: sample.sample,
    sampleRejection: sample.sample !== null ? null : sample.rejection,
    host: {
      memAvailableBytes: host.memAvailableBytes,
      swapFreeBytes: host.swapFreeBytes,
      oomKills: host.oomKills,
    },
  };
}

/**
 * Reads the child's rolling self-sample file. Returns the raw payload plus a read-state code; the
 * pid-match decision itself lives in `resolveChildHeapSample` so the rule stays one pure function.
 */
export function readChildSelfSampleFile(
  fusionDir: string,
  deps: { readFile?: (filePath: string) => string } = {},
): { raw: unknown; hasFile: boolean; readFailure: "unreadable" | null } {
  const readFile = deps.readFile ?? ((filePath: string) => fs.readFileSync(filePath, "utf8"));
  const samplePath = childSelfSamplePath(fusionDir);
  let contents: string;
  try {
    contents = readFile(samplePath);
  } catch {
    // ENOENT (never written) and EACCES/EIO both land here; the caller's rejection code distinguishes
    // "no file" from "unreadable" by stat, below.
    let exists = false;
    try {
      fs.statSync(samplePath);
      exists = true;
    } catch {
      exists = false;
    }
    return { raw: null, hasFile: exists, readFailure: exists ? "unreadable" : null };
  }
  try {
    return { raw: JSON.parse(contents) as unknown, hasFile: true, readFailure: null };
  } catch {
    return { raw: null, hasFile: true, readFailure: "unreadable" };
  }
}

let pendingFileCounter = 0;

/**
 * Writes one pending record file for the drain. Filename sorts chronologically (zero-padded epoch ms +
 * a process-local counter, so two deaths in the same millisecond never collide). Best-effort: returns
 * null when the write failed, because a record that cannot be written must never break the loop that
 * observed the death. Atomic via temp-file + rename so the drain never reads a torn file.
 */
export function writePendingChildExitRecord(
  fusionDir: string,
  record: DashboardChildExitRecord,
  deps: { mkdir?: (dir: string) => void; writeFile?: (filePath: string, data: string) => void; rename?: (from: string, to: string) => void; nowMs?: number } = {},
): string | null {
  const mkdir = deps.mkdir ?? ((dir: string) => { fs.mkdirSync(dir, { recursive: true }); });
  const writeFile = deps.writeFile ?? ((filePath: string, data: string) => { fs.writeFileSync(filePath, data, "utf8"); });
  const rename = deps.rename ?? ((from: string, to: string) => { fs.renameSync(from, to); });
  try {
    const dir = pendingChildExitRecordsDir(fusionDir);
    mkdir(dir);
    const seq = String(pendingFileCounter++).padStart(4, "0");
    const stamp = String(deps.nowMs ?? Date.now()).padStart(13, "0");
    const pidPart = record.pid !== null ? String(record.pid) : "nopid";
    const finalPath = path.join(dir, `${stamp}-${seq}-${pidPart}.json`);
    const tempPath = `${finalPath}.${process.pid}.tmp`;
    writeFile(tempPath, JSON.stringify(record, null, 2));
    rename(tempPath, finalPath);
    return finalPath;
  } catch {
    return null;
  }
}

/** Lists pending record paths in chronological (name) order. An absent directory lists as empty. */
export function listPendingChildExitRecordPaths(
  fusionDir: string,
  deps: { readdir?: (dir: string) => string[]; exists?: (dir: string) => boolean } = {},
): string[] {
  const dir = pendingChildExitRecordsDir(fusionDir);
  const exists = deps.exists ?? ((target: string) => fs.existsSync(target));
  const readdir = deps.readdir ?? ((target: string) => fs.readdirSync(target));
  try {
    if (!exists(dir)) return [];
    return readdir(dir)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** Reads + normalizes one pending record file. null means malformed: the caller deletes and counts it. */
export function readPendingChildExitRecordFile(
  filePath: string,
  deps: { readFile?: (path: string) => string } = {},
): { record: DashboardChildExitRecord | null } {
  const readFile = deps.readFile ?? ((target: string) => fs.readFileSync(target, "utf8"));
  try {
    const raw = JSON.parse(readFile(filePath)) as unknown;
    return { record: normalizeDashboardChildExitRecord(raw) };
  } catch {
    return { record: null };
  }
}

/** Deletes one pending record file. Returns whether the delete happened; never throws. */
export function removePendingChildExitRecordFile(filePath: string): boolean {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Writes the child's rolling self-sample atomically (temp + rename). Best-effort; never throws. */
export function writeChildSelfSample(fusionDir: string, sample: DashboardChildSelfSample): boolean {
  try {
    const dir = dashboardChildExitsDir(fusionDir);
    fs.mkdirSync(dir, { recursive: true });
    const finalPath = childSelfSamplePath(fusionDir);
    const tempPath = `${finalPath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(sample), "utf8");
    fs.renameSync(tempPath, finalPath);
    return true;
  } catch {
    return false;
  }
}

/** The one mailbox method the episode notice needs; `MessageStore` structurally satisfies it. */
export interface DashboardChildExitMailbox {
  sendMessageOnce(input: MessageCreateInput, idempotencyKey: string): Promise<unknown>;
}

export interface DashboardChildExitDrainDeps {
  fusionDir: string;
  /** The store-backed audit host. An absent host emits nothing and keeps no file (absent = can never land). */
  auditHost: RunAuditSinkHost;
  /**
   * Lazy mailbox resolver, mirroring heap-ceiling-notice's own pattern: `options.engine` may attach its
   * message store after `createServer()` returns, so the resolver is consulted at notice time, not at
   * drain start. An absent mailbox skips the notice (the audit row remains the durable record).
   */
  resolveMailbox?: () => DashboardChildExitMailbox | null | undefined;
  logger?: { warn: (message: string) => void };
  nowMs?: number;
  /** Injectable file seams so tests drive the drain without a real directory. */
  listPaths?: (fusionDir: string) => string[];
  readFile?: (filePath: string) => string;
  removeFile?: (filePath: string) => boolean;
}

export interface DashboardChildExitDrainResult {
  /** Valid records processed (emitted, or counted as malformed-skipped never happens: malformed are counted separately). */
  drained: number;
  /** Malformed/unparseable files deleted and counted; their deaths are unrecoverable by construction. */
  malformed: number;
  /** Records whose audit row the host accepted (`recorded`). */
  emitted: number;
  /** Records whose host write failed or timed out; their files are KEPT for the next boot's retry. */
  emitFailed: number;
  /** Mailbox notices written (one per episode; duplicates dedupe on the idempotency key). */
  notices: number;
  /** The drained valid records, in chronological order, for the health crash-history seeding. */
  records: DashboardChildExitRecord[];
}

function buildNoticeContent(record: DashboardChildExitRecord): string {
  const measured: string[] = [];
  measured.push(`pid ${record.pid ?? "unknown"}`);
  measured.push(`cause ${record.cause}`);
  measured.push(`exit code ${record.exitCode ?? "unknown"}, signal ${record.signal ?? "none"}`);
  measured.push(`uptime ${record.uptimeMs === null ? "not measured" : `${record.uptimeMs} ms`}`);
  measured.push(`crash budget consumed ${record.restartCount}`);
  measured.push(`wasStopping ${record.wasStopping ? "yes" : "no"}`);
  if (record.childSample !== null) {
    const s = record.childSample;
    measured.push(
      `child heap sample measured: heapUsed ${s.heapUsedBytes ?? "unknown"} bytes of limit ${s.heapLimitBytes ?? "unknown"} bytes, `
      + `rss ${s.rssBytes ?? "unknown"} bytes, age ${s.ageMs ?? "unknown"} ms`,
    );
  } else {
    measured.push(`child heap sample NOT measured (${record.sampleRejection ?? "unknown"})`);
  }
  measured.push(
    `host at record time: memAvailable ${record.host.memAvailableBytes ?? "not measured"} bytes, `
    + `swapFree ${record.host.swapFreeBytes ?? "not measured"} bytes, oomKills ${record.host.oomKills ?? "not measured"}`,
  );
  const episode = record.episodeId ?? "unknown episode";
  return (
    `Fusion dashboard child process exited under supervision. ${measured.join("; ")}. `
    + `Episode ${episode}. This notice is raised once per crash episode; the full record is the `
    + `dashboard:child-exit run-audit row.`
  );
}

function noticeKeyFor(record: DashboardChildExitRecord): string {
  // One notice per episode: the episode id is the dedupe identity, so the first death of an episode
  // writes and every later death of the SAME episode is a no-op inside the one-shot seam. A record
  // without an episode id (hand-edited file) falls back to its own identity, still at-most-once.
  if (record.episodeId !== null) return `${DASHBOARD_CHILD_EXIT_MUTATION_TYPE}:episode:${record.episodeId}`;
  return `${DASHBOARD_CHILD_EXIT_MUTATION_TYPE}:record:${record.recordedAt}:${record.pid ?? "nopid"}`;
}

/**
 * Drains the pending directory: one `dashboard:child-exit` audit row per valid record through the
 * FN-9177 bounded seam, one mailbox notice per episode, file deleted only after the row landed (or the
 * host proved it can never land — `absent`). A failed/timed-out host keeps the file for the next boot.
 * Never throws: every per-record failure is counted, and the drain result is the observable.
 */
export async function drainPendingDashboardChildExits(
  deps: DashboardChildExitDrainDeps,
): Promise<DashboardChildExitDrainResult> {
  const result: DashboardChildExitDrainResult = {
    drained: 0,
    malformed: 0,
    emitted: 0,
    emitFailed: 0,
    notices: 0,
    records: [],
  };
  const listPaths = deps.listPaths ?? listPendingChildExitRecordPaths;
  const readFile = deps.readFile ?? ((filePath: string) => fs.readFileSync(filePath, "utf8"));
  const removeFile = deps.removeFile ?? removePendingChildExitRecordFile;

  let paths: string[];
  try {
    paths = listPaths(deps.fusionDir);
  } catch {
    return result;
  }

  for (const filePath of paths) {
    let record: DashboardChildExitRecord | null;
    try {
      const raw = JSON.parse(readFile(filePath)) as unknown;
      record = normalizeDashboardChildExitRecord(raw);
    } catch {
      record = null;
    }
    if (record === null) {
      // A malformed file is unreplayable evidence: delete it (it can never become a row) and count it.
      result.malformed += 1;
      try {
        removeFile(filePath);
      } catch {
        // Counted either way; a file we cannot delete is litter the next boot will count again.
      }
      continue;
    }

    result.drained += 1;
    result.records.push(record);

    // Audit row first: the bounded seam absorbs absent/throwing/rejecting/hanging/late sinks, and its
    // outcome decides whether the file may be deleted.
    const outcome = await emitBoundedRunAuditWithOutcome(
      deps.auditHost,
      {
        agentId: "dashboard-supervisor",
        runId: `${DASHBOARD_CHILD_EXIT_MUTATION_TYPE}:${record.pid ?? "nopid"}:${record.recordedAt}`,
        domain: "database",
        mutationType: DASHBOARD_CHILD_EXIT_MUTATION_TYPE,
        target: `dashboard-child:${record.pid ?? "nopid"}`,
        // Numbers, fixed enums, and ids only. Prose (the notice content) lives on the mailbox row.
        metadata: {
          pid: record.pid,
          exitCode: record.exitCode,
          signal: record.signal,
          uptimeMs: record.uptimeMs,
          restartCount: record.restartCount,
          wasStopping: record.wasStopping,
          cause: record.cause,
          episodeId: record.episodeId,
          childSample: record.childSample,
          sampleRejection: record.sampleRejection,
          hostMemAvailableBytes: record.host.memAvailableBytes,
          hostSwapFreeBytes: record.host.swapFreeBytes,
          hostOomKills: record.host.oomKills,
        },
      },
      { log: { warn: (message: string) => deps.logger?.warn(message) } },
    );

    if (outcome.outcome === "recorded" || outcome.outcome === "absent") {
      // Landed, or this host can never land it: either way the file has served its replay purpose.
      try {
        removeFile(filePath);
      } catch {
        // The row is the record; a file we cannot delete is retried harmlessly next boot (idempotent
        // against the episode key for the notice; the audit row may duplicate on a kept file, which is
        // the honest cost of a delete failure).
      }
      result.emitted += outcome.outcome === "recorded" ? 1 : 0;
    } else {
      // failed / timed-out: keep the file so the next boot retries the row.
      result.emitFailed += 1;
    }

    /*
    FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
    A planned recycle is not a crash: the audit row above still records it (attribution stays exact —
    a deliberate swap must never be filed as a death), but no mailbox notice is sent, because the
    notice is the "your dashboard crashed" alert and a recycle the operator opted into needs no alarm.
    */
    // Mailbox: one notice per episode, deduped inside the one-shot seam by the episode key. Resolved
    // lazily at notice time: the engine's message store may attach after createServer() returned.
    const mailbox = record.cause === "recycle" ? null : (deps.resolveMailbox?.() ?? null);
    if (mailbox) {
      try {
        await mailbox.sendMessageOnce(
          {
            fromId: "system",
            fromType: "system",
            toId: DASHBOARD_USER_ID,
            toType: "user",
            type: "system",
            content: buildNoticeContent(record),
            // Numbers + fixed enums only; the prose is the `content` field, never the metadata.
            metadata: {
              kind: "dashboard-child-exit-notice",
              cause: record.cause,
              pid: record.pid,
              exitCode: record.exitCode,
              signal: record.signal,
              episodeId: record.episodeId,
              childSampleMeasured: record.childSample !== null,
            },
          },
          noticeKeyFor(record),
        );
        result.notices += 1;
      } catch {
        // Swallowed: a notice failure must not alter the drain or the row.
      }
    }
  }

  return result;
}

/*
FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
Re-exported parsers so the drain-side tests can assert the /proc parsing contract through this module's
public surface instead of reaching into the probe's internals.
*/
export { parseOomKillCount, parseSwapFreeBytes };