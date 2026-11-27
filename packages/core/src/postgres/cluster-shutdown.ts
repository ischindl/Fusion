/**
 * Cluster shutdown delivery: one named mode, delivered once, waited on with a
 * bound, and recorded.
 *
 * FNXC:ClusterShutdown 2026-11-23-07:55 (RUFU-929):
 * Before this module the shutdown mode was DELEGATED and never chosen.
 * `embedded-postgres@15.18.0-beta.17`'s `stop()` issues `process.kill(pid,
 * "SIGINT")` on non-Windows, and SIGINT is PostgreSQL's SMART shutdown class:
 * it waits for every client backend to leave on its own. The module header of
 * `embedded-lifecycle.ts` described `stop()` as "SIGINT (pg_ctl semantics)" as
 * though that were a fact of nature rather than a library default nobody
 * selected. It is the exact wait that never finished in the outage: the
 * remaining backends belonged to a healthy surviving process and never left, so
 * the postmaster sat in smart shutdown refusing connections for 4 h 28 m.
 *
 * PostgreSQL's three modes are a real decision with three different costs:
 *  - smart (SIGINT) — waits for clients. Unbounded by design, so it is not
 *    offered here at all: an unbounded wait on the exit path is how a board
 *    becomes unreachable.
 *  - fast (SIGTERM) — terminates client connections rather than awaiting their
 *    exit, disallows new connections, and finishes cleanly. THE DEFAULT.
 *  - immediate (SIGQUIT) — exits without cleaning up and leaves the cluster to
 *    crash-recover its WAL on the next start. Reachable only by explicit
 *    operator selection (`FUSION_EMBEDDED_PG_STOP_MODE=immediate`), never
 *    automatically, and specifically NOT as an escalation after a fast stop
 *    that is taking too long: a fast stop that is slow is evidence something
 *    is still using the cluster, which is the reason NOT to signal it.
 *
 * This module therefore refuses rather than escalates. A stop that leaves the
 * postmaster alive reports `postmaster-alive` and delivers no second signal.
 *
 * Windows cannot receive these signals, so it reports `platform-unsupported`
 * and the caller keeps its existing `pg_ctl -m fast` path
 * (`embedded-windows-elevated.ts`), which already names the mode explicitly.
 */

import { writeFileSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { probeProcessLiveness, type ProcessLiveness } from "./cluster-ownership.js";

/** The two modes this module is able to deliver. Smart is deliberately absent. */
export type DeliveredShutdownMode = "fast" | "immediate";

/**
 * The signal each named mode corresponds to, stated rather than implied.
 *
 * FNXC:ClusterShutdown 2026-11-23-07:55 (RUFU-929): SIGTERM is fast and SIGQUIT
 * is immediate in PostgreSQL's own signal table. Naming them here is the point
 * of the module: the call site can no longer inherit a mode from a dependency.
 */
export const SHUTDOWN_SIGNAL_BY_MODE: Record<DeliveredShutdownMode, NodeJS.Signals> = {
  fast: "SIGTERM",
  immediate: "SIGQUIT",
};

export type ClusterShutdownOutcome =
  /** The signal was delivered and the postmaster exited within the bound. */
  | "postmaster-exited"
  /** The postmaster was already gone before any signal was needed. */
  | "postmaster-already-gone"
  /** The signal was delivered and the postmaster is STILL alive at the bound. */
  | "postmaster-alive"
  /** The pid was not deliverable (dead, or a signal the platform cannot send). */
  | "signal-failed"
  /** This module does not signal on this platform; the caller's path applies. */
  | "platform-unsupported";

export interface ClusterShutdownEvidence {
  readonly dataDir: string;
  readonly postmasterPid: number | null;
  readonly mode: DeliveredShutdownMode;
  readonly signal: NodeJS.Signals | null;
  readonly outcome: ClusterShutdownOutcome;
  /** True only when a signal was actually delivered to a postmaster. */
  readonly signalDelivered: boolean;
  readonly waitedMs: number;
  /** ISO instant, for the record file. */
  readonly at: string;
  readonly reason?: string;
}

/**
 * Where the last delivered mode per data directory is written.
 *
 * FNXC:ClusterShutdown 2026-11-23-07:55 (RUFU-929):
 * "Which mode did the process that killed my database use?" is a question asked
 * after that process is gone, so the answer has to outlive it. Kept outside
 * PGDATA for the same reason as the ownership claim, and it stays one file per
 * data directory holding only the LAST stop — this is a forensic breadcrumb, not
 * a history log.
 */
export function clusterShutdownRecordPath(dataDir: string): string {
  return join(dirname(dataDir), `.${basename(dataDir)}.fusion-cluster-last-stop.json`);
}

function writeShutdownRecord(evidence: ClusterShutdownEvidence): void {
  // Deliberately reads the directory off the evidence rather than any
  // module-scope name: `dataDir` is a real global in TypeScript's DOM lib
  // (`declare var dataDir: string`), so a bare reference typechecks cleanly and
  // silently reads the wrong directory at runtime.
  const target = evidence.dataDir;
  try {
    writeFileSync(
      clusterShutdownRecordPath(target),
      JSON.stringify({
        mode: evidence.mode,
        signal: evidence.signal,
        outcome: evidence.outcome,
        postmasterPid: evidence.postmasterPid,
        waitedMs: evidence.waitedMs,
        at: evidence.at,
      }),
    );
  } catch {
    // The record is diagnostic; a filesystem that refuses it must not turn a
    // completed shutdown into a failed one.
  }
}

/** Read the last shutdown record for a data directory, or null. */
export function readClusterShutdownRecord(
  dataDir: string,
): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(clusterShutdownRecordPath(dataDir), "utf-8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Remove the shutdown record alongside a released claim. */
export function clearClusterShutdownRecord(dataDir: string): void {
  try {
    unlinkSync(clusterShutdownRecordPath(dataDir));
  } catch {
    // Already gone.
  }
}

export interface ClusterShutdownInput {
  readonly dataDir: string;
  readonly postmasterPid: number | null;
  readonly mode: DeliveredShutdownMode;
  /** How long to wait for the postmaster to exit after signalling. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly platform?: NodeJS.Platform;
  /** Injectable seams for tests; production uses the real process table. */
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly probeLiveness?: (pid: number) => ProcessLiveness;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const DEFAULT_WAIT_MS = 15_000;
const DEFAULT_POLL_MS = 50;

/**
 * Deliver one named shutdown mode and wait for it to take effect.
 *
 * FNXC:ClusterShutdown 2026-11-23-07:55 (RUFU-929):
 * Exactly one signal per call, and no retry with a harsher mode. Three details
 * carry the card's guarantees:
 *  - It resolves the target from the postmaster PID it is handed, and refuses
 *    (`postmaster-already-gone`) rather than signalling a pid it cannot prove
 *    is a postmaster — a recycled pid must never receive SIGQUIT.
 *  - A postmaster still alive at the bound returns `postmaster-alive`. The
 *    caller must report that as a failure. It is not an invitation to escalate:
 *    an unresponsive cluster under fast shutdown is a cluster with live
 *    clients, and the outage was precisely one more signal to that cluster.
 *  - Every outcome, including the refusals, writes the per-directory record, so
 *    the mode that was asked for is recoverable after the process exits.
 */
export async function deliverClusterShutdown(
  input: ClusterShutdownInput,
): Promise<ClusterShutdownEvidence> {
  const mode = input.mode;
  const signal = SHUTDOWN_SIGNAL_BY_MODE[mode];
  const waitMs = input.waitMs ?? DEFAULT_WAIT_MS;
  const pollMs = input.pollMs ?? DEFAULT_POLL_MS;
  const platform = input.platform ?? process.platform;
  const probe = input.probeLiveness ?? probeProcessLiveness;
  const now = input.now ?? (() => Date.now());
  const start = now();

  const finish = (
    outcome: ClusterShutdownOutcome,
    signalDelivered: boolean,
    reason?: string,
  ): ClusterShutdownEvidence => {
    const evidence: ClusterShutdownEvidence = {
      dataDir: input.dataDir,
      postmasterPid: input.postmasterPid,
      mode,
      signal: signalDelivered ? signal : null,
      outcome,
      signalDelivered,
      waitedMs: Math.max(0, now() - start),
      at: new Date().toISOString(),
      ...(reason ? { reason } : {}),
    };
    writeShutdownRecord(evidence);
    return evidence;
  };

  if (platform === "win32") {
    // Windows cannot take these signals. The caller's `pg_ctl -m fast` path is
    // the mode-named mechanism there and already exists.
    return finish("platform-unsupported", false, "win32 uses pg_ctl -m fast");
  }

  if (input.postmasterPid === null || !Number.isInteger(input.postmasterPid) || input.postmasterPid <= 0) {
    return finish("postmaster-already-gone", false, "no postmaster pid resolved");
  }
  const pid = input.postmasterPid;

  const alive = probe(pid);
  if (alive === "dead") {
    return finish("postmaster-already-gone", false, "postmaster pid not in the process table");
  }
  if (alive === "unknown") {
    // Unknown is not dead. Delivering a dirty signal to a process we cannot
    // identify is the class of mistake this card exists to stop.
    return finish("postmaster-alive", false, "postmaster liveness unprovable");
  }

  const kill = input.kill ?? ((p: number, s: NodeJS.Signals) => process.kill(p, s));
  try {
    kill(pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") {
      return finish("postmaster-already-gone", false, "postmaster exited before the signal");
    }
    return finish("signal-failed", false, code ?? "signal delivery failed");
  }

  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  while (now() - start < waitMs) {
    await sleep(pollMs);
    if (probe(pid) === "dead") {
      return finish("postmaster-exited", true);
    }
  }

  // Deliberately no second signal. See the module header.
  return finish("postmaster-alive", true, `postmaster still alive after ${waitMs}ms`);
}
