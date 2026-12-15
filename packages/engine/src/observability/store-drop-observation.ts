/**
 * The one place an engine lane reports a dropped database connection.
 *
 * FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
 * The incident's shape was one `write CONNECTION_ENDED 127.0.0.1:54321` killing the scheduler pass, a heartbeat
 * tick, a run close, its safety net, a mission-loop read and a wedge live-read — six lanes, six different
 * reactions, and no record that any of it happened. Measured over one 24 h window on the production engine:
 * 943 drop lines, up to 19 inside a single second, arriving in bursts whose period tracked the long scheduler
 * passes. Four of those lanes needed the SAME two answers — is this error a dead transport, and what was the
 * process doing when it died — so they share one classifier call and one emission here. A lane that hand-rolls
 * its own `message.includes("ECONNRESET")` is the drift this module exists to prevent.
 *
 * Contract:
 * - Non-transport errors are returned untouched and emit NOTHING. A lock timeout (`55P03`), a constraint
 *   violation, or a programming fault must keep its loud behavior; silently absorbing one into a "degraded
 *   pass" would hide the very holder the card exists to prove.
 * - Emission goes through the FN-9175 bounded seam, fire-and-forget. An absent, throwing, rejecting, or
 *   never-settling audit sink cannot change the lane's decision, delay it, or fail it.
 * - The row carries ids, counts, durations, and closed enums only. The matched token comes from core's closed
 *   set, never from the error message, so SQL text, a host:port, a connection string, and error prose are
 *   unrepresentable here.
 */
import {
  classifyStoreTransportFailure,
  observeStoreDropGap,
  readEventLoopLagSample,
  startEventLoopLagMonitor,
  DEFAULT_IDLE_TIMEOUT_LABEL_SECONDS,
  type StoreTransportSyscall,
  type StoreTransportToken,
} from "@fusion/core";

import { emitBoundedRunAudit, type RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";

/** The event name, exported so the docs and the test can name the same literal the producer writes. */
export const STORE_DROP_OBSERVED_EVENT = "db:connection-drop-observed";

/** Which lane caught the drop. Closed enum; `other` is the only widening a new caller may use. */
export const STORE_DROP_LANES = [
  "hold-release",
  "heartbeat-tick",
  "heartbeat-close",
  "review-dispatch",
  "plan-poll",
  "mission-loop",
  "notify-wedge",
  "other",
] as const;
export type StoreDropLane = (typeof STORE_DROP_LANES)[number];

export interface StoreDropReport {
  /** Audit sink host (the lane's `TaskStore`). May be absent: telemetry never becomes a lifecycle dependency. */
  store?: RunAuditSinkHost | null;
  lane: StoreDropLane;
  error: unknown;
  /** What the row targets — a card id when the lane can name one, else the lane name. */
  target?: string;
  taskId?: string;
  /** How far into the current pass the drop landed, when the lane measures a pass. */
  elapsedInPassMs?: number;
}

export interface StoreDropVerdict {
  /** True only for a dead transport. `false` means: rethrow exactly as you received it. */
  isTransport: boolean;
  /**
   * A closed enum NAME for a TCP state (`CONNECTION_ENDED`), never a secret. Spelled `dropToken` rather than
   * `token` because `check-bearer-token-sink.mjs` (R1) cannot tell a field named `.token` in a logger call apart
   * from a credential, and the merge gate is right to refuse the ambiguity. The AUDIT metadata key stays `token`
   * as documented in `docs/run-audit.md` — that write is not a log sink.
   */
  dropToken: StoreTransportToken | null;
  syscall: StoreTransportSyscall | null;
  /** Drops counted in this burst (1 when this drop stands alone). */
  dropBurstCount: number;
  /** Milliseconds since the previous drop this process saw, `null` on the first. */
  gapSincePreviousDropMs: number | null;
  /** Loop-delay maximum over the window the witness had measured, `null` when no window existed yet. */
  lagMaxMs: number | null;
  driftMaxMs: number | null;
}

const NO_VERDICT: StoreDropVerdict = {
  isTransport: false,
  dropToken: null,
  syscall: null,
  dropBurstCount: 0,
  gapSincePreviousDropMs: null,
  lagMaxMs: null,
  driftMaxMs: null,
};

/**
 * Classifies a caught error and, when it is a drop, records the witness and emits one bounded row.
 * Returns the verdict the caller branches on — the caller owns the degradation decision, this module owns
 * only the classification and the record.
 */
export function reportStoreDrop(report: StoreDropReport): StoreDropVerdict {
  const match = classifyStoreTransportFailure(report.error);
  if (!match) return NO_VERDICT;

  /*
  FNXC:StoreTransportFailure 2026-12-02-20:55 (RUFU-1196):
  READ first, then arm. Arming before the read would give the first drop a window that began microseconds
  earlier, so it would report `lagMaxMs: 0` — "the loop was responsive" — for a stall this very drop is evidence
  of. The first drop therefore answers nulls and arms the witness; every later drop answers with a real window.
  */
  const lag = readEventLoopLagSample();
  startEventLoopLagMonitor();
  const gap = observeStoreDropGap();
  const target = report.target ?? report.lane;

  void emitBoundedRunAudit(report.store ?? null, {
    ...(report.taskId ? { taskId: report.taskId } : {}),
    agentId: "database",
    runId: generateSyntheticRunId("store-drop", `${report.lane}:${target}`),
    domain: "database",
    mutationType: STORE_DROP_OBSERVED_EVENT,
    target,
    metadata: {
      lane: report.lane,
      /*
      FNXC:StoreTransportFailure 2026-12-02-20:51 (RUFU-1196):
      The AUDIT key stays `token`, exactly as `docs/run-audit.md` documents it and as the stored rows will be
      queried (`metadata->>'token'`). Only the LOG-SINK field was renamed to `dropToken`, because
      `check-bearer-token-sink.mjs` R1 cannot tell a `.token` interpolation in a logger call from a credential —
      an audit metadata object is not a log stream and renaming it there would drift the documented row shape.
      */
      token: match.token,
      syscall: match.syscall,
      lagMaxMs: lag.lagMaxMs,
      driftMaxMs: lag.driftMaxMs,
      dropBurstCount: gap.dropBurstCount,
      gapSincePreviousDropMs: gap.gapSincePreviousDropMs,
      ...(report.elapsedInPassMs !== undefined ? { elapsedInPassMs: report.elapsedInPassMs } : {}),
      idleTimeoutConfiguredSeconds: DEFAULT_IDLE_TIMEOUT_LABEL_SECONDS,
    },
  });

  return {
    isTransport: true,
    dropToken: match.token,
    syscall: match.syscall,
    dropBurstCount: gap.dropBurstCount,
    gapSincePreviousDropMs: gap.gapSincePreviousDropMs,
    lagMaxMs: lag.lagMaxMs,
    driftMaxMs: lag.driftMaxMs,
  };
}
