/**
 * Lightweight structured logger for the `@fusion/core` package.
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
 * Core subsystems should use this utility rather than calling `console.*`
 * directly so diagnostics stay consistent and easy to suppress/match in tests.
 */

import { shouldEmitLogLevelMarkers } from "./log-severity-markers.js";
import { redactBearerTokenArgs, redactBearerTokenMaterial } from "../secrets/redact-bearer-token.js";

export interface Logger {
  log(message: string, ...args: unknown[]): void;
  /**
   * Steady-state chatter. Suppressed unless the subsystem is opted in via
   * `FUSION_DEBUG` (see `isDebugEnabled`). Aligned with `@fusion/engine` logger.
   */
  debug(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

const LOG_LEVEL_MARKER_PREFIX = "\u0000fnlvl=";
const LOG_LEVEL_MARKER_SUFFIX = "\u0000";

/*
FNXC:LogSeverityMarkers 2026-11-19-02:47 (RUFU-666):
The marker is emitted ONLY while a severity-marker consumer is active (`shouldEmitLogLevelMarkers`:
TUI capture installed, or FUSION_LOG_SEVERITY_MARKERS=1). Unconditional NUL bytes made plain CLI
stderr binary to grep/pipes/JSON consumers — `fn task list 2>&1 | grep -n 'Todo'` reported
"binary file matches" with zero lines, producing false "board is empty" deductions. This is the
write-side gate; the mirror lives in packages/engine/src/logger.ts (same shape by design).
*/
function withSeverityMarker(level: "info" | "warn" | "error", payload: string): string {
  if (!shouldEmitLogLevelMarkers()) return payload;
  return `${LOG_LEVEL_MARKER_PREFIX}${level}${LOG_LEVEL_MARKER_SUFFIX}${payload}`;
}

/*
FNXC:BearerTokenSink 2026-11-23-09:44 (RUFU-687):
The dashboard bearer credential was measured 175 times inside a production log file that a watchdog had
appended stdout to, and the extracted value authenticated `POST /api/tasks/:id/bypass-review` with HTTP
200. Producer-side fixes close the known emitters; this is the runtime last line, so a producer that
slips still cannot write the credential to a stream. BOTH halves of a log call are scrubbed: the
message AND the variadic context, because the credential's real transport is the context object —
`packages/dashboard/src/runtime-logger.ts` calls `log.error(message, context)`, so the whole
`{ method, path, statusCode, stack, cause }` record arrives as `args[0]` and a message-only scrub leaves
the reported leak untouched. Scrubbing is credential-specific (see `secrets/redact-bearer-token.ts`):
scrubbing generic long hex would silently erase git SHAs from every log line. Like every other posture
in this file, the boundary must never throw: on any failure the original text and arguments are emitted.
*/
function scrubForSink(message: string, args: unknown[]): [string, unknown[]] {
  try {
    return [redactBearerTokenMaterial(message), redactBearerTokenArgs(args)];
  } catch {
    return [message, args];
  }
}

/*
FNXC:EngineDiagnostics 2026-07-26-09:45:
Core process-supervisor emits `spawned pid=…` on every supervised child (fn_run_verification, scripts, etc.), which filled the TUI log pane. `debug()` matches the engine logger: off by default, opt-in via FUSION_DEBUG=process-supervisor (or 1/all/*).
*/
/*
FNXC:DashboardBrowserSafeCore 2026-11-25-00:44 (RUFU-943):
This read sits behind a call, which is why `core-types-browser-leaf.test.ts` does not report it — a read
that only runs when something calls `debug()` cannot break module evaluation. It still has to be guarded,
because this module IS browser-reachable (the guard's derived set reaches it as
`types.ts -> types/merge/merge-policy.ts -> process/logger.ts`, and merge-policy constructs a logger in
its own module body), so any browser that reaches a logger method evaluated a bare `process.env` read in a
context with no `process` binding and died with `ReferenceError: process is not defined` — the same class
RUFU-492 hit at page load, one call later instead of at load.

Use the repo's established browser-safe env-read shape (the guard `types/agents/agents.ts` applies to
`FUSION_APPROVAL_GRANT_TTL_MS` and `workflows/workflow-ir-resolver.ts` to its TTL). Node behavior is
byte-identical — `typeof process` is never "undefined" there, and `process.env` always exists — and a
browser now resolves `undefined`, which is exactly what an unset `FUSION_DEBUG` means on Node: debug
logging off. The read stays inside the function: the per-call re-read that lets a long-lived process
toggle `FUSION_DEBUG` without recreating loggers is the documented contract above.
*/
function isDebugEnabled(prefix: string): boolean {
  const raw = typeof process !== "undefined" ? process.env?.FUSION_DEBUG?.trim() : undefined;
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
 * @param prefix - Short subsystem name, e.g. "plugin-loader".
 * @returns A `Logger` whose output is prefixed and sent to stderr for normal
 *          logs and errors. Keeping logs off stdout prevents command/test
 *          output consumers from receiving Fusion execution chatter.
 *
 *          The logger prepends an internal control-character severity marker
 *          ONLY when a severity-marker consumer is active (dashboard TUI
 *          console-capture installed, or `FUSION_LOG_SEVERITY_MARKERS=1`), so
 *          capture can preserve info/warn/error semantics even when `log()`
 *          is transported via `console.error`, while plain CLI stderr stays
 *          NUL-free for pipes, `grep`, and JSON consumers (RUFU-666).
 *
 *          `debug()` is gated on `FUSION_DEBUG` and re-reads the env var per
 *          call so long-lived processes can toggle without recreating loggers.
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
