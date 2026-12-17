import type { RunAuditEventInput } from "../types.js";
import { createLogger } from "../process/logger.js";
import { RUN_AUDIT_SINK_QUEUE_MAX } from "./audit-sink-writer.js";
import { recordSinkHealthDegradation } from "./sink-health-window.js";

export const CORE_RUN_AUDIT_EMIT_TIMEOUT_MS = 2_000;

/**
 * FNXC:RunAuditSink 2026-09-30 (RUFU-453):
 * What a buffered host reports back for one accepted row. `accepted` is the only question the seam asks:
 * true means the row is owned by the drain writer and will be written or spilled, so the caller may
 * return without having waited for a database round-trip.
 */
export type RunAuditBufferedSubmitResult = {
  accepted: boolean;
  queued: boolean;
  spilled: boolean;
  queueDepth: number;
};

export type RunAuditSinkHost = {
  recordRunAuditEvent?: (input: RunAuditEventInput) => unknown;
  /**
   * The drain writer below the sink boundary (`run-audit/audit-sink-writer.ts`). Present on a store
   * whose durable backend is reachable; absent on test doubles, on a SQLite host, and when
   * `FUSION_RUN_AUDIT_BUFFERED=0`, which restores the plain bounded direct write.
   */
  recordRunAuditEventBuffered?: (input: RunAuditEventInput) => RunAuditBufferedSubmitResult;
  /** Sink accounting, read only to attribute a timeout line to the queue that was standing behind it. */
  getRunAuditSinkStats?: () => { queueDepth?: number; batches?: number } | null;
} | null | undefined;

/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12:
`debug` is OPTIONAL and is the demotion target for the per-event detail RUFU-576 removed from warn. The
aggregate `audit sink degraded` line is the only warn; the per-event sentence (which carries the mutation
type) moves to `debug` so it can never return at warn, and a logger without `debug` simply does not carry
the detail - the event is still counted in the window. Callers that pass `{ warn }` stay valid.
*/
export type RunAuditLogger = { warn: (message: string) => void; debug?: (message: string) => void };

export type BoundedRunAuditResult =
  | { outcome: "recorded" }
  | { outcome: "absent" }
  | { outcome: "failed"; error: unknown }
  | { outcome: "timed-out" };

type RunAuditEvent = RunAuditEventInput | { mutationType: string; [key: string]: unknown };

const defaultLog = createLogger("run-audit");

/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12 (RUFU-576):
The per-mutation-type hand-off throttle that used to live here (`sinkNoticeDue`, keyed
`queued:<mutationType>` / `submit-failed:<mutationType>`) is REMOVED. Per-key throttling was exactly why
the operator's incident spread across seven event types: seven keys meant seven warn allowances per
minute. Both hand-off notices now feed the single windowed `audit sink degraded` aggregator instead, which
emits one line per window for the WHOLE degraded family rather than one per event type. The per-event
sentence is demoted to `debug`.
*/

/**
 * Hands one fire-and-forget row to the drain writer when the host has one.
 *
 * Returns null when there is no writer to hand to, so the caller falls through to the bounded direct
 * write unchanged. A submit that throws synchronously is treated as "no writer" for this row rather
 * than as telemetry that may alter its caller: the direct bounded path still runs afterwards.
 */
export function submitRunAuditToSinkWriter(
  host: RunAuditSinkHost,
  event: RunAuditEvent,
  log: RunAuditLogger,
): "accepted" | "absent" {
  const submit = (host as { recordRunAuditEventBuffered?: (input: RunAuditEventInput) => RunAuditBufferedSubmitResult } | null | undefined)
    ?.recordRunAuditEventBuffered;
  if (typeof submit !== "function") return "absent";
  try {
    const result = submit.call(host, event as RunAuditEventInput);
    if (!result?.accepted) return "absent";
    // Backpressure is the only interesting hand-off: a queue at half its ceiling is a sink falling
    // behind, and that is the one moment the operator wants to have already seen. RUFU-576 counts it in
    // the window instead of emitting a per-mutation-type warn; the detail is demoted to debug.
    if ((result.queueDepth ?? 0) >= RUN_AUDIT_SINK_QUEUE_MAX / 2) {
      recordSinkHealthDegradation("queued", { log });
      log.debug?.(`[run-audit] sink queued ${event.mutationType} behind ${result.queueDepth} row(s)`);
    }
    return "accepted";
  } catch {
    // A refused hand-off falls through to the direct bounded write below, so the row is still attempted;
    // this counts the drain writer's refusal in the window and demotes the per-event detail to debug.
    recordSinkHealthDegradation("failed", { log });
    log.debug?.(`[run-audit] sink refused ${event.mutationType} - wrote it directly instead`);
    return "absent";
  }
}

/**
 * FNXC:RunAudit 2026-08-20-05:49:
 * FN-9177 keeps this bounded optional-audit seam in core deliberately: core cannot import engine
 * without creating its documented dependency cycle. Best-effort telemetry must not block, reject,
 * or otherwise alter the lifecycle operation which emitted it; no retry, queue, or backoff belongs here.
 *
 * FNXC:RunAuditSink 2026-09-30 (RUFU-453):
 * The deferral this seam always forbade to itself now lives BELOW the sink boundary, so handing the row
 * to that writer is what keeps the promise true under load instead of only under an idle pool. The
 * queue, the batching, and the spill are the writer's; this function still never blocks past its own
 * bound, still never throws, and still adds no retry of its own.
 */
export function emitBoundedRunAudit(
  host: RunAuditSinkHost,
  event: RunAuditEvent,
  options: { timeoutMs?: number; log?: RunAuditLogger } = {},
): Promise<void> {
  if (submitRunAuditToSinkWriter(host, event, options.log ?? defaultLog) === "accepted") {
    return Promise.resolve();
  }
  return emitBoundedRunAuditWithOutcome(host, event, options).then(() => undefined);
}

/**
 * FNXC:RunAudit 2026-08-20-07:14:
 * FN-9182 supplies an explicit result for callers whose forensic throw ordering or caller-visible
 * skipped payload derives from whether audit recording landed. This remains best-effort telemetry,
 * not a durability guarantee: it bounds hostile sinks while preserving their original failure value.
 */
export async function emitBoundedRunAuditWithOutcome(
  host: RunAuditSinkHost,
  event: RunAuditEvent,
  options: { timeoutMs?: number; log?: RunAuditLogger } = {},
): Promise<BoundedRunAuditResult> {
  const log = options.log ?? defaultLog;
  const sink = host?.recordRunAuditEvent;
  if (typeof sink !== "function") return { outcome: "absent" };

  let sinkPromise: Promise<unknown>;
  try {
    // Invoke before the first await: synchronous timeline consumers observe every audit attempt.
    sinkPromise = Promise.resolve(sink.call(host, event as RunAuditEventInput));
  } catch (error) {
    // RUFU-576: counted in the window; the per-event sentence is demoted to debug so it cannot return at warn.
    recordSinkHealthDegradation("failed", { log });
    log.debug?.(`[run-audit] failed to record ${event.mutationType}`);
    return { outcome: "failed", error };
  }

  void sinkPromise.catch(() => undefined);
  return new Promise<BoundedRunAuditResult>((resolve) => {
    const timer = setTimeout(() => {
      /*
      FNXC:RunAuditSink 2026-09-30 (RUFU-453):
      This is now the AWAITED lane's own bound — `emitBoundedRunAudit` hands its row to the drain writer
      and never reaches here under load — so the line names the queue it stood beside instead of being
      the only trace of a whole class of loss. The row may still land; that is what `lateRecorded` counts,
      and saying so here is what stops the next reader from concluding the emitter never ran.
      */
      const depth = (() => {
        try {
          return host?.getRunAuditSinkStats?.()?.queueDepth;
        } catch {
          return undefined;
        }
      })();
      /*
      FNXC:RunAuditSinkHealth 2026-12-12-23:12 (RUFU-576):
      The awaited lane's timeout is the operator's 2677-line flood. It is now counted as a `stalled`
      degradation in the window and the per-event sentence is demoted to debug. The outcome is unchanged:
      `timed-out` is still returned, and the row may still land (that is what the window's `lateRecorded`
      and the drain account for). No latency is passed here because the awaited lane does not measure the
      abandoned write's real duration; the drain writer's measured latencies populate worstLatencyMs.
      */
      recordSinkHealthDegradation("stalled", { log });
      log.debug?.(
        `[run-audit] timed out recording ${event.mutationType}`
        + (typeof depth === "number" ? ` (sink queued=${depth}; the write itself may still land)` : ""),
      );
      resolve({ outcome: "timed-out" });
    }, options.timeoutMs ?? CORE_RUN_AUDIT_EMIT_TIMEOUT_MS);
    timer.unref?.();
    void sinkPromise.then(
      () => { clearTimeout(timer); resolve({ outcome: "recorded" }); },
      (error) => {
        clearTimeout(timer);
        // RUFU-576: counted in the window; the per-event sentence is demoted to debug.
        recordSinkHealthDegradation("failed", { log });
        log.debug?.(`[run-audit] failed to record ${event.mutationType}`);
        resolve({ outcome: "failed", error });
      },
    );
  });
}
