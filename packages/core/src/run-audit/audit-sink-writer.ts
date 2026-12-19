/**
 * Bounded run-audit sink writer — the queue that lives BELOW the best-effort seam.
 *
 * FNXC:RunAudit 2026-09-30 (RUFU-453):
 * Measured 2026-09-30 21:35Z: 1332 `[run-audit] timed out recording` lines in the last 20 MB of the
 * production redeploy log. Every one of those was a fire-and-forget emit that gave up after the 2000 ms
 * seam bound while the database was merely busy. The audit insert travels the runtime pool, whose
 * default ceiling was `DEFAULT_POOL_MAX = 3` when this was measured (RUFU-483 later raised the default to 10;
 * read the live value from `resolvePoolMax()`, never from this comment), so any three concurrent
 * lifecycle writes put an audit INSERT in a queue it cannot predict — and a best-effort row that
 * loses a race against live task traffic is a row nobody can find afterwards.
 *
 * The seam's contract is unchanged and stays exactly what FN-9172/FN-9175/FN-9177 wrote: never block,
 * never fail, never delay the caller, no retry, no queue, no backoff INSIDE the seam. This module is
 * where that deferral was always meant to land: an accept-and-return queue with one bounded drain in
 * flight, batched writes, a bounded coalescing window, and every row accounted for as accepted,
 * coalesced, written, timed out, late-recorded, or spilled to the dead letter. Nothing is silently
 * dropped, because an unmeasurable loss is what made the incident unreadable.
 *
 * The queue is deliberately NOT a retry mechanism for a saturated database. A failed batch is retried
 * ONCE immediately and then spilled to disk; retrying the same insert into a struggling server is the
 * exact doubling-of-pool-pressure that produced the original loss.
 */
import { randomUUID } from "node:crypto";

import type { RunAuditEventInput } from "../types.js";
import { applyRunAuditRunIdCap } from "./run-id-cap.js";
import { recordSinkHealthDegradation } from "./sink-health-window.js";

/** Rows buffered before the newest one is spilled to the dead letter. Bounded memory, never unbounded. */
export const RUN_AUDIT_SINK_QUEUE_MAX = 1000;
/** Rows per INSERT round-trip: ~25x fewer pool checkouts than one transaction per row. */
export const RUN_AUDIT_SINK_BATCH_MAX = 50;
/** Coalescing window — how long the drain waits to gather a batch before writing. */
export const RUN_AUDIT_SINK_FLUSH_WINDOW_MS = 25;
/** Per-attempt write bound, the same floor the seam itself uses (`CORE_RUN_AUDIT_EMIT_TIMEOUT_MS`). */
export const RUN_AUDIT_SINK_WRITE_BOUND_MS = 2_000;
/** A successful write slower than this is worth a line of log; the loss starts as a slow write. */
export const RUN_AUDIT_SINK_SLOW_WRITE_MS = 1_000;
/** Rate limit for the slow-write warn and the periodic counter summary. */
export const RUN_AUDIT_SINK_LOG_INTERVAL_MS = 60_000;
/** Hard ceiling on the final drain so `close()` can never be held open by a dead database. */
export const RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS = 2_000;

/**
 * The slice of a shutdown budget reserved for the spill append that follows the write attempt, so a
 * bounded write that runs to its own limit cannot starve the dead-letter write that names its rows.
 *
 * RUFU-1093: shutdown WRITES the still-queued rows before it spills any, so the drain budget is split
 * into a write slice and this spill reserve. RUFU-1188 makes the write slice one deadline for the whole
 * cycle — the in-flight wait plus every batch — rather than a fresh allowance per batch, and enforces
 * this reserve as a ceiling on the appends inside it. That pair keeps `stop()` inside `sink-host.ts`'s
 * `RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS + 500` race for any queue size; rows the ceiling cannot name remain
 * countable for the terminal line instead of disappearing.
 *
 * FNXC:RunAuditSink 2026-12-19-19:06 (RUFU-1188):
 * The shutdown cycle has one hard deadline and one write deadline. A batch that never gets a write turn
 * goes to the spill phase, and a row whose dead-letter append was handed but outran the ceiling is
 * credited once as suppressed; rows never handed are returned so they stay visible as `queued`.
 */
export const RUN_AUDIT_SINK_SHUTDOWN_SPILL_RESERVE_MS = 500;

/** One buffered audit row, already shaped for the `project.run_audit_events` insert. */
export type RunAuditSinkRow = {
  /** Assigned at submit time so a spill and a replay land as the SAME row (`(project_id, id)` is the PK). */
  id: string;
  timestamp: string;
  taskId: string | null;
  agentId: string;
  runId: string;
  domain: string;
  mutationType: string;
  target: string;
  metadata: Record<string, unknown> | null;
};

/** Every row that passed through the writer, in one of its exactly-three terminal states. */
export type RunAuditSinkStats = {
  /** Submitted and held in the queue or in flight. */
  accepted: number;
  /** Submitted into a window that was already open (no extra queue check-out). */
  coalesced: number;
  /** Landed in `run_audit_events`. */
  written: number;
  batches: number;
  batchFailures: number;
  queueDepth: number;
  queuePeak: number;
  /** Batches whose write passed the write bound while still in flight. Never a claim of loss. */
  timedOut: number;
  /** Batches that passed the write bound and then actually landed — the row the old log line lied about. */
  lateRecorded: number;
  slowWrites: number;
  maxLatencyMs: number;
  spilledToDeadLetter: number;
  deadLetterSuppressed: number;
  /*
  FNXC:RunAuditRowShaping 2026-12-07-03:40 (RUFU-969):
  Two new dispositions, both per-process. `identityRepaired` counts rows whose blank identity column the
  sink replaced with the exported unattributed sentinel — the count that names which emitters still owe an
  identity. `rowRejected` counts rows the sink refused to batch at all. Neither is ever folded into
  `written` or `spilledToDeadLetter`: a repaired row may still fail to land, and an isolated row is spilled
  under its own reason, so collapsing them would hide exactly the two facts the counters exist to give.
  */
  /** Rows whose blank `agentId` / `runId` / `domain` the sink repaired with a code-owned sentinel. */
  identityRepaired: number;
  /** Rows the sink isolated instead of batching, because the durable insert could never accept them. */
  rowRejected: number;
  pid: number;
};

/** The spill target. Implemented by `run-audit-dead-letter.ts`, faked in tests. */
export type RunAuditSinkDeadLetter = {
  append(row: RunAuditSinkRow, reason: string): Promise<{ written: boolean; suppressed: boolean }>;
  stats(): { path: string; bytes: number; rows: number; suppressed?: number; writeFailures?: number };
  close?(): Promise<void>;
  /*
  FNXC:RunAuditQuarantine 2026-12-07-03:56 (RUFU-969):
  OPTIONAL on purpose, and never called by the writer: only a replay pass can prove a row is uninsertable
  from its own columns, so the drain path stays byte-identical and every existing fake plus the
  `FUSION_RUN_AUDIT_BUFFERED=0` path keep compiling unchanged. A host that does provide it lets one sink
  own both files.
  */
  quarantine?(row: RunAuditSinkRow, code: string): Promise<{ written: boolean; suppressed: boolean }>;
};

export type RunAuditSinkWriter = {
  submit(event: RunAuditSinkEvent): { accepted: boolean; queued: boolean; spilled: boolean; queueDepth: number };
  flush(options?: { timeoutMs?: number }): Promise<void>;
  stats(): RunAuditSinkStats;
  /*
  FNXC:RunAuditSink 2026-09-30 (RUFU-453):
  Kept OUT of `stats()` so a caller that only wants the counters never pays for the spill file's first
  `stat`, and so the diagnostics surface can answer "how full is the backup?" from in-memory numbers
  instead of re-reading up to the byte cap on every dashboard poll. Reading the rows themselves is a
  separate, deliberate act (`readRunAuditSinkDeadLetter`).
  */
  deadLetterStats(): { path: string; bytes: number; rows: number; suppressed: number; writeFailures: number } | null;
  stop(options?: { timeoutMs?: number }): Promise<void>;
  /*
  FNXC:RunAuditSink 2026-11-23-14:20 (RUFU-1093):
  The terminal accounting line. RUFU-513's operator read `spilled=0` at exit and concluded nothing was
  lost, because that number came from `maybeSummarize()` — a mid-flight snapshot printed from inside
  `submit()` the moment a row was accepted, before shutdown had decided its fate. There was no line that
  named the disposition the process actually ended with. This is that line: it prints the counters AFTER
  shutdown decided them, and it bypasses `maybeSummarize`'s throttle (that throttle is exactly why a
  one-shot process could exit without ever naming a loss). Idempotent — at most once per writer lifetime —
  so `stop()` on the normal close and `sink-host.ts` on an abandoned stop can both call it and only the
  first prints. `status=clean` versus `status=LOSSY` is what makes a lossy exit distinguishable from a
  healthy one at a glance.
  */
  reportExit(reason: "close" | "shutdown-deadline"): void;
};

/**
 * An emit as the seam hands it down. `id` is optional and normally absent: every emitter in the fleet
 * calls with the ordinary `RunAuditEventInput`, and the writer assigns the primary key itself.
 */
export type RunAuditSinkEvent = RunAuditEventInput & { id?: string };

/**
 * The fixed identity a row carries when its emitter supplied none.
 *
 * FNXC:RunAuditRowShaping 2026-12-07-03:40 (RUFU-969):
 * `agent_id` and `run_id` are NOT NULL with no writer-side default, and the sink writes a COALESCED BATCH
 * in one transaction — so one row that omits either column does not merely lose itself, it loses every
 * healthy row sharing its batch (measured: 1 046 rows lacking `runId` alone and 62 lacking both, and the
 * same rows make every 50-row replay batch throw). The seam cannot catch it at compile time because its
 * loose arm accepts any object naming a mutation type, and 26 inline emit sites measured as omitting one
 * of the two columns. So the row is repaired HERE, at the one choke point every emit passes through, with
 * a value that is honest about being unattributed rather than a fabricated run id: a query can find these
 * rows, name them, and never mistake them for a real run. Every repair is counted (`identityRepaired`);
 * a silent repair would be the same lie that hid the defect for eight days.
 */
export const RUN_AUDIT_UNATTRIBUTED_AGENT_ID = "unattributed";
/** @see RUN_AUDIT_UNATTRIBUTED_AGENT_ID — the `run_id` counterpart, fixed and queryable. */
export const RUN_AUDIT_UNATTRIBUTED_RUN_ID = "unattributed";
/** The `domain` a row carries when the emitter omitted it. Never the literal string `"undefined"`. */
export const RUN_AUDIT_UNSPECIFIED_DOMAIN = "domain-unspecified";

/** Why a row never entered a batch. Closed: an isolated row names its own missing field. */
export type RunAuditSinkRejectionCode = "row-rejected:missing-mutation-type" | "row-rejected:missing-target";

/**
 * The outcome of shaping one event into a durable row. `rejected` carries a best-effort row whose missing
 * field is the EMPTY string — never an invented value — so the isolation spill preserves what the emitter
 * actually sent and the replay pass quarantines it as the uninsertable row it is.
 */
export type RunAuditSinkShaping =
  | { outcome: "row"; row: RunAuditSinkRow; repaired: boolean }
  | { outcome: "rejected"; code: RunAuditSinkRejectionCode; row: RunAuditSinkRow };

function textOrBlank(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Shapes one emitted event into the `project.run_audit_events` row, at the moment the sink accepts it.
 *
 * Two dispositions and no third: a row missing a column the insert can NEVER accept (a blank
 * `mutationType` or `target`) is isolated with its own code and never occupies a batch slot; a row missing
 * only an identity column is repaired to the exported unattributed sentinel and counted. Exported and pure
 * so the batch path, the spill path, and a test can all ask the same question of the same event.
 */
export function shapeRunAuditSinkRow(event: RunAuditSinkEvent, now: () => number): RunAuditSinkShaping {
  const mutationType = textOrBlank(event.mutationType);
  const target = textOrBlank(event.target);
  let repaired = false;
  const rawAgentId = textOrBlank(event.agentId);
  const rawRunId = textOrBlank(event.runId);
  const rawDomain = textOrBlank(event.domain);
  const agentId = rawAgentId || RUN_AUDIT_UNATTRIBUTED_AGENT_ID;
  const runId = rawRunId || RUN_AUDIT_UNATTRIBUTED_RUN_ID;
  const domain = rawDomain || RUN_AUDIT_UNSPECIFIED_DOMAIN;
  repaired = rawAgentId === "" || rawRunId === "" || rawDomain === "";

  const shaped: RunAuditSinkRow = {
    id: typeof event.id === "string" && event.id.length > 0 ? event.id : randomUUID(),
    timestamp: event.timestamp ?? new Date(now()).toISOString(),
    taskId: event.taskId ?? null,
    agentId,
    runId,
    domain,
    mutationType,
    target,
    metadata: event.metadata ?? null,
  };
  const row = applyRunAuditRunIdCap(shaped);
  if (mutationType === "") return { outcome: "rejected", code: "row-rejected:missing-mutation-type", row };
  if (target === "") return { outcome: "rejected", code: "row-rejected:missing-target", row };
  return { outcome: "row", row, repaired };
}

function boundFrom(value: string | undefined, fallback: number, minimum: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

function emptyStats(pid: number): RunAuditSinkStats {
  return {
    accepted: 0,
    coalesced: 0,
    written: 0,
    batches: 0,
    batchFailures: 0,
    queueDepth: 0,
    queuePeak: 0,
    timedOut: 0,
    lateRecorded: 0,
    slowWrites: 0,
    maxLatencyMs: 0,
    spilledToDeadLetter: 0,
    deadLetterSuppressed: 0,
    identityRepaired: 0,
    rowRejected: 0,
    pid,
  };
}

/** Resolves `false` once `ms` elapses; resolves `true` early when `cancelSignal` settles. */
function withinWindow(ms: number, work: Promise<unknown>): Promise<{ settled: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) resolve({ settled: false });
    }, ms);
    timer.unref?.();
    void work.then(
      () => {
        settled = true;
        clearTimeout(timer);
        resolve({ settled: true });
      },
      () => {
        settled = true;
        clearTimeout(timer);
        resolve({ settled: true });
      },
    );
  });
}

/**
 * Builds the process-wide run-audit sink. The caller supplies the real write (a batched insert against
 * the durable backend) and optionally the spill file; the writer itself holds no database knowledge,
 * which is what lets it be tested with a fake write and no server at all.
 */
export function createRunAuditSinkWriter(deps: {
  write: (rows: RunAuditSinkRow[]) => Promise<unknown>;
  deadLetter?: RunAuditSinkDeadLetter;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /*
  FNXC:RunAuditSinkHealth 2026-12-12-23:48 (RUFU-576):
  `debug` is OPTIONAL and is the demotion target for the writer's per-event degradation notices (write
  bound exceeded, slow write, spill without a dead-letter target). Those notices now COUNT in the shared
  windowed `audit sink degraded` aggregator instead of printing their own warn; the periodic
  `[run-audit] sink accepted=` accounting summary and the terminal exit line are NOT degradations and
  stay on `warn` exactly as before. A logger without `debug` simply does not carry the per-event detail.
  */
  log?: { warn: (message: string) => void; debug?: (message: string) => void };
}): RunAuditSinkWriter {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const queueMax = boundFrom(env.FUSION_RUN_AUDIT_SINK_QUEUE_MAX, RUN_AUDIT_SINK_QUEUE_MAX, 1);
  const batchMax = boundFrom(env.FUSION_RUN_AUDIT_SINK_BATCH_MAX, RUN_AUDIT_SINK_BATCH_MAX, 1);
  const flushWindowMs = boundFrom(env.FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS, RUN_AUDIT_SINK_FLUSH_WINDOW_MS, 0);
  const writeBoundMs = boundFrom(env.FUSION_RUN_AUDIT_SINK_WRITE_BOUND_MS, RUN_AUDIT_SINK_WRITE_BOUND_MS, 1);

  const stats = emptyStats(process.pid);
  const queue: RunAuditSinkRow[] = [];
  let draining: Promise<void> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  /**
   * RUFU-1093: the batch a drain has already spliced out of the queue and is mid-write on. `stop()` needs
   * this handle because a write it abandons at the shutdown bound is neither written nor yet named —
   * without it the batch would leave `stop()` unaccounted, the same hole that lost the one-shot rows. A
   * WeakSet (not a flag on the row, which is shared data) marks a batch claimed by the shutdown so
   * `writeBatch` never issues a second insert for it or double-counts it.
   */
  let inFlightBatch: RunAuditSinkRow[] | null = null;
  const shutdownClaimed = new WeakSet<RunAuditSinkRow[]>();
  // A batch can pass its periodic write bound and then be claimed by stop(); count that batch once.
  const timedOutBatches = new WeakSet<RunAuditSinkRow[]>();
  // Rows removed from queue by stop() but not yet terminally accounted. The exit line includes them
  // even when sink-host abandons stop() in the middle of a write or spill.
  const shutdownPending = new Set<RunAuditSinkRow>();
  let shutdownSpillExhausted = false;
  // RUFU-1093: the exit line fires at most once per writer lifetime, whichever path reaches it first.
  let exitReported = false;
  /*
  Seeded below any reachable clock rather than at 0: a throttle that begins "just after the last
  emit" would swallow the FIRST summary of every process whose clock starts near zero, which is what
  an injected test clock does.
  */
  let lastLogAtMs = Number.NEGATIVE_INFINITY;
  let countersAtLastLog = snapshotCounters();

  function snapshotCounters() {
    return { accepted: stats.accepted, written: stats.written, spilled: stats.spilledToDeadLetter };
  }

  function markBatchTimedOut(batch: RunAuditSinkRow[]): void {
    if (timedOutBatches.has(batch)) return;
    timedOutBatches.add(batch);
    stats.timedOut += 1;
  }

  function trackShutdownRows(rows: RunAuditSinkRow[]): void {
    for (const row of rows) shutdownPending.add(row);
  }

  function settleShutdownRows(rows: RunAuditSinkRow[], leftover: RunAuditSinkRow[]): void {
    const remaining = new Set(leftover);
    for (const row of rows) {
      if (!remaining.has(row)) shutdownPending.delete(row);
    }
  }

  function outstandingQueueLength(): number {
    const outstanding = new Set(queue);
    for (const row of shutdownPending) outstanding.add(row);
    if (inFlightBatch) {
      for (const row of inFlightBatch) outstanding.add(row);
    }
    return outstanding.size;
  }

  /** One rate-limited channel: a sustained bad minute produces a handful of lines, not one per row. */
  function logThrottled(message: string): void {
    const at = now();
    if (at - lastLogAtMs < RUN_AUDIT_SINK_LOG_INTERVAL_MS) return;
    lastLogAtMs = at;
    deps.log?.warn(message);
  }

  /*
  FNXC:RunAuditSinkHealth 2026-12-12-23:48 (RUFU-576):
  The writer's per-event degradation notices feed the SAME windowed aggregator the seams feed, instead of
  running a parallel warn channel of their own. The per-event sentence (which carries batch size and
  queue depth) is demoted to debug; the aggregate `audit sink degraded` summary is the only warn, and it
  is emitted by the window module, never here - so a degraded minute produces one line family-wide.
  `stalled` also carries the writer's slow-but-landed writes: the window's job is latency aggregation
  (worstLatencyMs), and the writer's own slowWrites counter stays the exact per-bucket accounting.
  */
  function noteDegradation(signal: "stalled" | "failed", message: string, latencyMs?: number): void {
    if (!deps.log) return;
    recordSinkHealthDegradation(signal, { log: deps.log, nowMs: now(), ...(latencyMs === undefined ? {} : { latencyMs }) });
    deps.log.debug?.(message);
  }

  /** Periodic accounting, but only when counters actually moved — an idle process stays silent. */
  function maybeSummarize(): void {
    const current = snapshotCounters();
    const moved =
      current.accepted !== countersAtLastLog.accepted
      || current.written !== countersAtLastLog.written
      || current.spilled !== countersAtLastLog.spilled;
    if (!moved) return;
    countersAtLastLog = current;
    logThrottled(
      `[run-audit] sink accepted=${stats.accepted} written=${stats.written}`
        + ` queued=${queue.length} timedOut=${stats.timedOut} late=${stats.lateRecorded}`
        + ` spilled=${stats.spilledToDeadLetter}`,
    );
  }

  /**
   * The terminal accounting line, printed once at process exit. RUFU-1093.
   *
   * Distinct from `maybeSummarize` on purpose: that one is a throttled mid-flight snapshot a healthy
   * long-lived host sees periodically, and it can be the LAST line a short-lived CLI process ever emits —
   * taken the instant its one row was accepted, before shutdown wrote or spilled it. This line is printed
   * AFTER the shutdown decided each row's fate, and bypasses the throttle so a one-shot process cannot
   * exit silent. At exit `written + spilledToDeadLetter + deadLetterSuppressed <= accepted`; the deficit
   * is the `queued` number printed here, and a non-zero deficit is a loss signal. `lateRecorded` overlaps
   * `spilledToDeadLetter` (a shutdown-claimed batch) or `written` (a slow write that landed); it is not a
   * fourth terminal bucket and is never added to the identity as though it were disjoint.
   */
  function reportExitLine(reason: "close" | "shutdown-deadline"): void {
    if (exitReported) return;
    exitReported = true;
    const queued = outstandingQueueLength();
    const lossy = queued > 0 || stats.spilledToDeadLetter > 0 || stats.deadLetterSuppressed > 0 || stats.rowRejected > 0;
    deps.log?.warn(
      `[run-audit] sink exit accepted=${stats.accepted} written=${stats.written}`
        + ` batches=${stats.batches} queued=${queued} timedOut=${stats.timedOut}`
        + ` late=${stats.lateRecorded} spilled=${stats.spilledToDeadLetter}`
        + ` suppressed=${stats.deadLetterSuppressed}`
        // RUFU-969: a repaired or isolated row is a fact about an emitter, so the exit line names it too.
        + ` identityRepaired=${stats.identityRepaired} rowRejected=${stats.rowRejected}`
        + ` status=${lossy ? "LOSSY" : "clean"} reason=${reason}`,
    );
  }

  async function spill(
    rows: RunAuditSinkRow[],
    reason: string,
    ceilingAt?: number,
  ): Promise<RunAuditSinkRow[]> {
    const deadLetter = deps.deadLetter;
    if (!deadLetter) {
      // No spill target means the only honest accounting left is the counter plus the windowed signal.
      // RUFU-576: the per-event sentence is demoted to debug; rows lost without a dead-letter target are
      // counted as `failed` in the shared window and remain fully accounted by deadLetterSuppressed and
      // the terminal exit line.
      stats.deadLetterSuppressed += rows.length;
      noteDegradation("failed", `[run-audit] sink ${reason}: ${rows.length} row(s) had no dead-letter target`);
      return [];
    }
    const unhanded: RunAuditSinkRow[] = [];
    let ceilingExhausted = false;
    for (let index = 0; index < rows.length; index += 1) {
      if (ceilingAt !== undefined && ceilingExhausted) {
        unhanded.push(...rows.slice(index));
        break;
      }
      const row = rows[index]!;
      try {
        const attempt = (async () => deadLetter.append(row, reason))();
        let result: { written: boolean; suppressed: boolean };
        if (ceilingAt === undefined) {
          result = await attempt;
        } else {
          const remainingMs = Math.max(0, ceilingAt - now());
          const window = await withinWindow(remainingMs, attempt);
          if (!window.settled) {
            ceilingExhausted = true;
            shutdownSpillExhausted = true;
            // The row was handed and is credited once. If the append lands later, naming is chosen
            // over duplication: replay's (project_id, id) conflict makes a duplicate backup line a
            // no-op, while a lost row is unrecoverable. Never credit the late result twice.
            stats.deadLetterSuppressed += 1;
            void attempt.then(() => undefined, () => undefined);
            continue;
          }
          result = await attempt;
        }
        if (result.written) stats.spilledToDeadLetter += 1;
        if (result.suppressed) stats.deadLetterSuppressed += 1;
      } catch {
        // A spill that cannot be written is itself accounted; it must never surface to the caller.
        stats.deadLetterSuppressed += 1;
      }
    }
    return unhanded;
  }

  async function writeBatch(batch: RunAuditSinkRow[]): Promise<void> {
    inFlightBatch = batch;
    const startedAt = now();
    // Invoke before awaiting: a sink that throws synchronously is a rejection, not an escaped error.
    const attempt = (async () => deps.write(batch))();
    const settled = (await withinWindow(writeBoundMs, attempt)).settled;

    if (!settled) {
      // RUFU-1093: `stop()` may have claimed this batch while it was bounded-waiting — the shutdown
      // already spilled these rows to name them and counted the abandoned write as timedOut. Issuing the
      // retry insert below, or a duplicate timedOut, is exactly what this module exists to prevent, so
      // credit a late landing only and return WITHOUT holding the drain open on the unbounded await (that
      // hold is what would hang close() at shutdown).
      if (shutdownClaimed.has(batch)) {
        void attempt.then(
          () => { stats.lateRecorded += batch.length; },
          () => undefined,
        );
        if (inFlightBatch === batch) inFlightBatch = null;
        return;
      }
      // The write is still in flight. Do NOT abandon the rows and do NOT issue a second insert — a
      // duplicate write into the server that is already slow is what made the original loss. Keep
      // awaiting the SAME promise; if it lands, the row was recorded after all.
      // RUFU-576: counted as `stalled` in the shared window (the write outlived its bound but may still
      // land); the per-event sentence is demoted to debug.
      markBatchTimedOut(batch);
      noteDegradation(
        "stalled",
        `[run-audit] sink write exceeded ${writeBoundMs}ms (batch=${batch.length}`
          + ` queued=${queue.length}) - still in flight, not counted as lost`,
      );
      await attempt.then(
        () => undefined,
        () => undefined,
      );
    }

    const latencyMs = Math.max(0, now() - startedAt);
    stats.maxLatencyMs = Math.max(stats.maxLatencyMs, latencyMs);
    if (latencyMs >= RUN_AUDIT_SINK_SLOW_WRITE_MS) {
      stats.slowWrites += 1;
      // RUFU-576: a settled-but-slow write is the latency evidence the window's worstLatencyMs exists
      // to aggregate; counted as `stalled` and demoted to debug, per noteDegradation's contract.
      noteDegradation(
        "stalled",
        `[run-audit] sink slow write ${latencyMs}ms batch=${batch.length} queued=${queue.length}`,
        latencyMs,
      );
    }

    let landed = false;
    let failure: unknown = null;
    try {
      await attempt;
      landed = true;
    } catch (error) {
      landed = false;
      failure = error;
    }

    if (landed) {
      if (shutdownClaimed.has(batch)) {
        // RUFU-1093: the shutdown already spilled this batch to name it; the insert that just landed is
        // the same (project_id, id) ON CONFLICT DO NOTHING no-op, so credit it lateRecorded, never a
        // second written. A row legitimately appears in both spilledToDeadLetter and lateRecorded.
        stats.lateRecorded += batch.length;
      } else {
        stats.batches += 1;
        stats.written += batch.length;
        if (latencyMs > writeBoundMs) stats.lateRecorded += batch.length;
      }
      if (inFlightBatch === batch) inFlightBatch = null;
      return;
    }

    if (shutdownClaimed.has(batch)) {
      // RUFU-1093: stop() already named these rows at the shutdown bound; never issue the retry insert.
      if (inFlightBatch === batch) inFlightBatch = null;
      return;
    }

    stats.batchFailures += 1;
    // One immediate retry, no backoff queue: a second identical insert is cheap, an unbounded retry
    // loop against a struggling server is the harm this module exists to remove.
    let recovered = false;
    try {
      await deps.write(batch);
      recovered = true;
    } catch {
      recovered = false;
    }
    if (recovered) {
      stats.batches += 1;
      stats.written += batch.length;
      return;
    }

    stats.batches += 1;
    const reason = failure instanceof Error ? failure.name : "batch-rejected";
    await spill(batch, `batch-refused:${reason}`);
    if (inFlightBatch === batch) inFlightBatch = null;
  }

  /**
   * The shutdown write for rows still sitting in the queue when `stop()` runs. RUFU-1093.
   *
   * This is the one ordinary bounded write the process gets before it exits, so it deliberately does NOT
   * reuse the periodic drain's unbounded post-timeout hold — `writeBatch` awaits its abandoned attempt
   * forever so a long-lived host never loses a row, and that exact hold is what would hang `close()` here.
   * One attempt, bounded by the shutdown's write slice: if it lands the rows are written; if it is refused
   * or outruns the slice the rows go to the dead letter under `shutdown-drain`, and the abandoned attempt
   * is still watched so a late landing is credited `lateRecorded` — ON CONFLICT DO NOTHING makes that
   * landing a no-op, so a row may appear in both spilled and lateRecorded but never as written twice.
   */
  async function shutdownWrite(
    batch: RunAuditSinkRow[],
    sliceMs: number,
    ceilingAt: number,
  ): Promise<RunAuditSinkRow[]> {
    if (sliceMs <= 0) return spill(batch, "shutdown-drain", ceilingAt);
    const attempt = (async () => deps.write(batch))();
    const settled = (await withinWindow(sliceMs, attempt)).settled;
    if (!settled) {
      markBatchTimedOut(batch);
      const leftover = await spill(batch, "shutdown-drain", ceilingAt);
      void attempt.then(
        () => { stats.lateRecorded += batch.length; },
        () => undefined,
      );
      return leftover;
    }
    let landed = false;
    try {
      await attempt;
      landed = true;
    } catch {
      landed = false;
    }
    if (landed) {
      stats.batches += 1;
      stats.written += batch.length;
      return [];
    }
    // Refused inside the bound: name it now. No retry insert at shutdown — the dead letter is the
    // fallback and the reserve must not be spent re-inserting against a database that just said no.
    return spill(batch, "shutdown-drain", ceilingAt);
  }

  async function drain(): Promise<void> {
    if (draining) return draining;
    draining = (async () => {
      // RUFU-1093: a shutdown sets `stopped` first; the loop must then stop pulling batches so the rows
      // still in the queue are left for stop()'s own bounded write instead of racing its splice.
      while (!stopped && queue.length > 0) {
        const batch = queue.splice(0, batchMax);
        await writeBatch(batch);
      }
    })().finally(() => {
      draining = null;
    });
    return draining;
  }

  function armFlush(): void {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void drain().catch(() => undefined);
    }, flushWindowMs);
    flushTimer.unref?.();
  }

  function clearFlush(): void {
    if (!flushTimer) return;
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  return {
    submit(event: RunAuditSinkEvent) {
      /*
      FNXC:RunAuditRunIdCap 2026-11-24-19:26 (RUFU-881):
      The run id is shaped at the moment the sink ACCEPTS the row, not only when the batch reaches
      `insertRunAuditEventsBatched`, because two of this writer's three exits never reach that insert: a
      queue-overflow row spills straight to the dead-letter JSONL, and a row still buffered when the process
      dies is lost with the queue. The spill file is the durable copy of the same text, so an uncapped id here
      would be a copy that outlives the cap - and the diagnostics surface reads that file back to an operator.
      Shaping at accept also means the buffer's own memory footprint is bounded, which is the half of this
      incident that was a heap spike rather than a disk one.
      */
      if (stopped) return { accepted: false, queued: false, spilled: false, queueDepth: 0 };

      const shapedRow = shapeRunAuditSinkRow(event, now);

      /*
      FNXC:RunAuditRowShaping 2026-12-07-03:40 (RUFU-969):
      A row the durable insert could never accept is isolated BEFORE the queue, not discovered inside a
      batch of fifty. This is the invariant the whole card exists for: a coalesced audit write is never
      all-or-nothing over rows whose acceptability differs. Isolation names its own spill reason
      (`row-rejected:<field>`) and its own counter, and the result says NOT queued because no batch slot
      was taken — reporting `queued: true` here would claim a durable path for a row that never had one.
      */
      if (shapedRow.outcome === "rejected") {
        stats.rowRejected += 1;
        void spill([shapedRow.row], shapedRow.code);
        return { accepted: true, queued: false, spilled: true, queueDepth: queue.length };
      }
      if (shapedRow.repaired) stats.identityRepaired += 1;
      const row = shapedRow.row;

      if (queue.length >= queueMax) {
        /*
        Overflow policy: the NEWEST row spills and the already-buffered rows keep their place. Reversed
        it looks tidier but loses the rows the drain was closest to writing, and a burst would then
        evict exactly the rows most likely to have landed on the next pass.
        */
        stats.accepted += 1;
        void spill([row], "queue-overflow");
        return { accepted: true, queued: false, spilled: true, queueDepth: queue.length };
      }

      const coalescing = queue.length > 0;
      queue.push(row);
      stats.accepted += 1;
      if (coalescing) stats.coalesced += 1;
      stats.queueDepth = queue.length;
      stats.queuePeak = Math.max(stats.queuePeak, queue.length);

      // A full batch writes now rather than waiting out the coalescing window for nothing.
      if (queue.length >= batchMax) {
        clearFlush();
        void drain().catch(() => undefined);
      } else {
        armFlush();
      }
      maybeSummarize();
      return { accepted: true, queued: true, spilled: false, queueDepth: queue.length };
    },

    async flush(options = {}) {
      if (stopped) return;
      clearFlush();
      const deadline = now() + (options.timeoutMs ?? writeBoundMs);
      while (true) {
        const remainingMs = deadline - now();
        if (remainingMs <= 0) return;
        /*
        A batch leaves the queue the moment it is spliced, so an empty queue is NOT evidence that every
        accepted row has landed — one may be mid-INSERT. Waiting on the queue alone returned a flush that
        had written nothing yet, which is why both must be settled before flush resolves.
        */
        const inFlight = draining;
        if (queue.length === 0 && !inFlight) return;
        const work = queue.length > 0 ? drain() : inFlight!.catch(() => undefined);
        const { settled } = await withinWindow(remainingMs, work);
        if (!settled) return;
      }
    },

    stats() {
      return { ...stats, queueDepth: queue.length, pid: process.pid };
    },

    deadLetterStats() {
      const spill = deps.deadLetter;
      if (!spill) return null;
      const sink = spill.stats();
      return {
        path: sink.path,
        bytes: sink.bytes,
        rows: sink.rows,
        suppressed: sink.suppressed ?? 0,
        writeFailures: sink.writeFailures ?? 0,
      };
    },

    /**
     * Drain-before-exit. RUFU-1093.
     *
     * The old shutdown cleared the flush timer, waited only on an already-started drain, then handed
     * whatever was still queued straight to the spill path with reason `shutdown-drain` — never asking the
     * healthy database for a row that a one-shot `fn task comment`/`fn task steer` process had just
     * accepted inside the coalescing window. That spilled 501 unread rows in a measured sample and lost
     * RUFU-513's comment-delivery evidence entirely.
     *
     * The budget splits two ways: one write deadline for the in-flight wait and every queued batch, plus
     * a spill reserve enforced as a ceiling on the appends inside it. A tiny budget still gets a non-zero
     * write slice and still enters the spill phase. Rows the ceiling cannot name stay in `queue` (or in the
     * shutdown pending set while stop() is abandoned), so the exit line reports a non-zero `queued` and
     * `status=LOSSY` instead of claiming a clean exit over a hidden remainder. `sink-host.ts` still races
     * stop() at `RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS + 500`, so close() can never be held open by a dead database.
     */
    async stop(options = {}) {
      stopped = true;
      clearFlush();
      const budgetMs = Math.max(0, options.timeoutMs ?? RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS);
      const writeSliceMs = budgetMs > RUN_AUDIT_SINK_SHUTDOWN_SPILL_RESERVE_MS
        ? budgetMs - RUN_AUDIT_SINK_SHUTDOWN_SPILL_RESERVE_MS
        : Math.max(1, Math.ceil(budgetMs / 2));
      shutdownSpillExhausted = false;
      const at = now();
      const hardDeadlineAt = at + budgetMs;
      const writeDeadlineAt = at + writeSliceMs;

      // (1) A drain already in flight draws from the same cycle deadline. If it overran, its current
      // batch is mid-write — claim it (no second insert) and spill it so a row cannot leave unaccounted.
      const initialInFlight = inFlightBatch;
      if (initialInFlight) trackShutdownRows(initialInFlight);
      if (draining) {
        const remainingWriteMs = Math.max(0, writeDeadlineAt - now());
        await withinWindow(remainingWriteMs, draining.catch(() => undefined));
      }
      if (inFlightBatch) {
        const abandoned = inFlightBatch;
        inFlightBatch = null;
        shutdownClaimed.add(abandoned);
        markBatchTimedOut(abandoned);
        trackShutdownRows(abandoned);
        const leftover = await spill(abandoned, "shutdown-drain", hardDeadlineAt);
        settleShutdownRows(abandoned, leftover);
      } else if (initialInFlight) {
        // The drain settled without a shutdown claim; writeBatch already accounted for its batch.
        settleShutdownRows(initialInFlight, []);
      }

      // (2) Take one batch at a time. Rows that never had a turn remain in queue (or in
      // shutdownPending while their spill is in flight), so the exit line can name them honestly.
      while (queue.length > 0 && !shutdownSpillExhausted) {
        const batch = queue.splice(0, batchMax);
        trackShutdownRows(batch);
        const remainingWriteMs = writeDeadlineAt - now();
        if (remainingWriteMs <= 0) {
          const leftover = await spill(batch, "shutdown-drain", hardDeadlineAt);
          settleShutdownRows(batch, leftover);
          if (leftover.length > 0) break;
          continue;
        }
        const leftover = await shutdownWrite(
          batch,
          Math.min(writeSliceMs, remainingWriteMs),
          hardDeadlineAt,
        );
        settleShutdownRows(batch, leftover);
        if (leftover.length > 0) break;
      }

      // A ceiling can leave rows that no append was handed for. Put them back where the terminal
      // line and stats can see them instead of letting a local remainder disappear.
      const leftover = [...shutdownPending];
      if (leftover.length > 0) queue.unshift(...leftover);
      shutdownPending.clear();
      stats.queueDepth = queue.length;
      // Name the disposition now that every queued row has been written or spilled, before the spill file
      // closes. This is the line RUFU-513's operator needed and never got.
      reportExitLine("close");
      try {
        await deps.deadLetter?.close?.();
      } catch {
        // Closing the spill file is best-effort; shutdown never waits on it.
      }
    },

    reportExit(reason) {
      // Reached from `sink-host.ts` when it abandons a stop() that never printed its own line, and a
      // no-op when stop() already reported. Idempotence lives in reportExitLine.
      reportExitLine(reason);
    },
  };
}
