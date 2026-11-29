/**
 * Lightweight structured logger for the `@fusion/engine` package.
 *
 * Usage:
 * ```ts
 * import { createLogger } from "./logger.js";
 * const log = createLogger("my-module");
 * log.log("hello");   // → console.error("[my-module] hello")
 * log.warn("oops");   // → console.warn("[my-module] oops")
 * log.error("fail");  // → console.error("[my-module] fail")
 * ```
 *
 * All engine subsystems should use the pre-built instances exported below
 * rather than calling `console.*` directly. This gives us a single point
 * of control for filtering, suppressing (e.g. in tests), or redirecting
 * engine log output in the future.
 */

import { redactBearerTokenArgs, redactBearerTokenMaterial } from "@fusion/core";
import { shouldEmitLogLevelMarkers } from "@fusion/core/log-severity-markers";

export interface Logger {
  log(message: string, ...args: unknown[]): void;
  /**
   * Steady-state per-poll chatter. Suppressed unless the subsystem is opted in
   * via `FUSION_DEBUG` (see `isDebugEnabled`).
   */
  debug(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

const LOG_LEVEL_MARKER_PREFIX = "\u0000fnlvl=";
const LOG_LEVEL_MARKER_SUFFIX = "\u0000";

/*
FNXC:LogSeverityMarkers 2026-11-19-02:47 (RUFU-666):
Mirror of the core logger's write-side gate — both producers share the ONE predicate in
@fusion/core/log-severity-markers and must keep the same shape. The marker is emitted ONLY
while a severity-marker consumer is active (TUI capture installed via captureConsole(), or
FUSION_LOG_SEVERITY_MARKERS=1); unconditionally it made plain engine/CLI stderr binary to
grep/pipes/JSON consumers (false "board is empty" deductions, RUFU-666).
*/
function withSeverityMarker(level: "info" | "warn" | "error", payload: string): string {
  if (!shouldEmitLogLevelMarkers()) return payload;
  return `${LOG_LEVEL_MARKER_PREFIX}${level}${LOG_LEVEL_MARKER_SUFFIX}${payload}`;
}

/*
FNXC:BearerTokenSink 2026-11-23-09:44 (RUFU-687):
Mirror of the core logger's last line — both producers keep the same shape. The dashboard bearer
credential was measured 175 times in a production log a watchdog had appended to, and one extracted
value authenticated `POST /api/tasks/:id/bypass-review` with HTTP 200. Message AND variadic context are
scrubbed: engine lanes log structured context (`log.error(sentence, { path, stack, cause })`), and the
query token parameter is an official authentication channel, so a credential reaches a stream through the
context object even when the message is clean. The scrub is credential-specific on purpose
(`redactBearerTokenMaterial` in @fusion/core) — scrubbing generic long hex/base64 would erase git SHAs
from every line. It must never throw: a scrub failure emits the original line, matching this file's
existing posture that diagnostics cannot fail the lane they describe.
*/
function scrubForSink(message: string, args: unknown[]): [string, unknown[]] {
  try {
    return [redactBearerTokenMaterial(message), redactBearerTokenArgs(args)];
  } catch {
    return [message, args];
  }
}

/*
FNXC:EngineDiagnostics 2026-07-15-12:55:
Operators read the TUI log pane to see what the engine is *doing*; per-poll steady-state chatter (routine node routing, capacity-deferred hold releases) drowned real events out — a 1000-line buffer held only a few seconds of scheduler polls.
Such lines move to `debug()`, off by default and opted in per subsystem via `FUSION_DEBUG` (`FUSION_DEBUG=1`/`all` for everything, or a comma-separated prefix list like `FUSION_DEBUG=scheduler,merger`).
Anything that reports a state *change* or needs operator action stays on `log()`/`warn()`/`error()`.
*/
function isDebugEnabled(prefix: string): boolean {
  const raw = process.env.FUSION_DEBUG?.trim();
  if (!raw) return false;
  if (raw === "1" || raw === "true" || raw === "all" || raw === "*") return true;
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .includes(prefix);
}

/**
 * Create a structured logger that prefixes every message with `[prefix]`.
 *
 * @param prefix - Short subsystem name, e.g. `"scheduler"` or `"executor"`.
 * @returns A `Logger` whose output is prefixed and sent to stderr. Keeping
 *          engine logs off stdout prevents command/test output consumers from
 *          receiving Fusion execution chatter.
 *
 *          The logger prepends an internal control-character severity marker
 *          ONLY when a severity-marker consumer is active (dashboard TUI
 *          console-capture installed, or `FUSION_LOG_SEVERITY_MARKERS=1`), so
 *          capture can preserve info/warn/error semantics even when `log()`
 *          is transported via `console.error`, while plain stderr stays
 *          NUL-free for pipes, `grep`, and JSON consumers (RUFU-666).
 *
 *          `debug()` is gated on `FUSION_DEBUG` and re-reads the env var per
 *          call so tests and long-lived processes can toggle it without
 *          re-creating loggers. When enabled it emits under the `info` marker
 *          only while the marker gate is on, so TUI console-capture needs no
 *          new severity to render it.
 */
export function createLogger(prefix: string): Logger {
  const tag = `[${prefix}]`;
  return {
    log(message: string, ...args: unknown[]) {
      const [safe, safeArgs] = scrubForSink(message, args);
      console.error(withSeverityMarker("info", `${tag} ${safe}`), ...safeArgs);
    },
    debug(message: string, ...args: unknown[]) {
      if (!isDebugEnabled(prefix)) return;
      const [safe, safeArgs] = scrubForSink(message, args);
      console.error(withSeverityMarker("info", `${tag} ${safe}`), ...safeArgs);
    },
    warn(message: string, ...args: unknown[]) {
      const [safe, safeArgs] = scrubForSink(message, args);
      console.warn(withSeverityMarker("warn", `${tag} ${safe}`), ...safeArgs);
    },
    error(message: string, ...args: unknown[]) {
      const [safe, safeArgs] = scrubForSink(message, args);
      console.error(withSeverityMarker("error", `${tag} ${safe}`), ...safeArgs);
    },
  };
}

/** Logger for the scheduler subsystem. */
export const schedulerLog = createLogger("scheduler");

/** Logger for the task executor subsystem. */
export const executorLog = createLogger("executor");

/** Logger for best-effort run-audit emission failures. */
export const runAuditLog = createLogger("run-audit");

/** Logger for the plan processor subsystem. */
export const planLog = createLogger("plan");

/** Logger for the pi agent session subsystem. */
export const piLog = createLogger("pi");

/** Logger for extension discovery/provider registration. */
export const extensionsLog = createLogger("extensions");

/** Logger for the merge/auto-merge subsystem. */
export const mergerLog = createLogger("merger");

/** Logger for the worktree pool subsystem. */
export const worktreePoolLog = createLogger("worktree-pool");

/** Logger for the review subsystem. */
export const reviewerLog = createLogger("reviewer");

/** Logger for the PR monitor subsystem. */
export const prMonitorLog = createLogger("pr-monitor");
export const prReconcileLog = createLogger("pr-reconcile");

/** Logger for the project runtime subsystem. */
export const runtimeLog = createLogger("runtime");

/** Logger for the IPC subsystem. */
export const ipcLog = createLogger("ipc");

/** Logger for the project manager subsystem. */
export const projectManagerLog = createLogger("project-manager");

/** Logger for the hybrid executor subsystem. */
export const hybridExecutorLog = createLogger("hybrid-executor");

/** Logger for the mission autopilot subsystem. */
export const autopilotLog = createLogger("autopilot");

/** Logger for the heartbeat execution subsystem. */
export const heartbeatLog = createLogger("heartbeat");

/** Logger for the interactive AI session seam (planning / CE stage sessions). */
export const interactiveSessionLog = createLogger("interactive-session");

/** Logger for remote node runtime/client subsystems. */
export const remoteNodeLog = createLogger("remote-node");

/** Logger for remote tunnel process orchestration subsystem. */
export const remoteTunnelLog = createLogger("remote-tunnel");

/** Logger for periodic node health monitor subsystem. */
export const nodeHealthMonitorLog = createLogger("node-health-monitor");

/** Logger for the peer exchange (gossip) subsystem. */
export const peerExchangeLog = createLogger("peer-exchange");

/**
 * Extract both a short message and a full stack trace from an unknown caught
 * value. Use this at catch sites instead of the
 * `err instanceof Error ? err.message : String(err)` idiom so that the stack
 * is preserved for logs, task `activityLog` entries, and surfaced diagnostics.
 *
 * `detail` is `message` when no stack is available and `message + "\n" + stack`
 * otherwise — suitable for `store.logEntry(taskId, action, detail)`.
 */
export function formatError(err: unknown): { message: string; stack?: string; detail: string } {
  if (err instanceof Error) {
    const message = err.message || err.name || "Error";
    const stack = err.stack;
    const detail = stack && stack.includes(message) ? stack : stack ? `${message}\n${stack}` : message;
    return { message, stack, detail };
  }
  let message: string;
  if (typeof err === "string") {
    message = err;
  } else {
    try {
      message = JSON.stringify(err);
    } catch {
      message = String(err);
    }
  }
  return { message, detail: message };
}
