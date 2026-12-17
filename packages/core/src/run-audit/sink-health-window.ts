/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12:
RUFU-576 step 2. The operator's report was 2677 `[run-audit] timed out recording` lines in one window
spread across seven event types, plus separate `failed to record` lines. The cause was structural: the
awaited lane (`emitBoundedRunAuditWithOutcome`) printed one warn per event with no throttle at all, the
seam's hand-off notices were throttled per MUTATION TYPE (so seven keys meant seven allowances per
minute), and only the drain writer owned a single shared throttle. No signal anywhere answered "how bad
was the last minute?" in one line.

This module is that one line. It is a windowed aggregator: every degradation across the seam, the store
path, and the writer is COUNTED here, and at most one `audit sink degraded` summary is emitted per
window. The per-event detail that used to print a warn is demoted below warn by the callers; this module
never restores it.

Contract (all three are load-bearing):
- LOG-ONLY. This module never emits a `run_audit_events` row. A degraded sink must not write its own
  health event to the sink it is reporting on; that would be a second write path through the very thing
  that is slow, and it would make the aggregate itself a source of the load it reports.
- COUNTS AND LATENCY ONLY. The summary carries counts and a worst-latency figure and nothing else. No
  mutation type, no target, no error text, no payload. The per-event detail (which carries the mutation
  type) lives below this line, at debug, and never re-enters a warn.
- ONE SUMMARY PER WINDOW, REPORTED AT THE WINDOW'S FIRST EVENT. A window opens on its first degradation
  event and emits its single summary IMMEDIATELY: an isolated degradation - the awaited lane's one-shot
  `store:open` stamp in a short-lived `fn` CLI, say - is reported without waiting out the window and
  without depending on a shutdown flush that production never calls. Every later event in the same window
  counts silently; an elapsed window is dropped at the next event's roll-over WITHOUT a second summary,
  because it already reported. A quiet period emits NOTHING: the silence IS the recovery signal. A
  separate "recovery" note was considered and deliberately not shipped - a window only opens on a
  degradation event, so a "clean window" is unrepresentable without plumbing healthy observations through
  every emit site. The observable contract is pinned instead: clean traffic never produces a summary or a
  recovery claim.
*/

/** A logger shape this module needs: exactly the `warn` the seams already pass around. */
export type SinkHealthLogger = { warn: (message: string) => void };

/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12:
The window matches the two intervals it replaces so the cadence does not shift: the seam's former
per-mutation-type hand-off throttle and the writer's shared notice channel were both 60 s. Keeping the
window at 60 s means an operator who was used to "roughly one line per event type per minute" now sees
one line per minute for the WHOLE degraded family instead.
*/
export const SINK_HEALTH_WINDOW_MS = 60_000;

/**
 * The degradation families folded into one summary.
 *
 * `stalled`  - a write gave up before it settled but may still land (the awaited lane's 2 s bound, and
 *              the drain writer's own write bound reporting a batch still in flight).
 * `failed`   - a write was refused or rejected outright (a synchronous throw, an async rejection, a
 *              refused hand-off, a spilled batch).
 * `queued`   - backpressure: a fire-and-forget hand-off found the drain queue at or past half its
 *              ceiling. Not a loss, but the one moment a falling-behind sink is worth seeing.
 */
export type SinkHealthSignal = "stalled" | "failed" | "queued";

type WindowState = {
  startedAtMs: number;
  stalled: number;
  failed: number;
  queued: number;
  worstLatencyMs: number;
  /*
  FNXC:RunAuditSinkHealth 2026-12-17-12:32 (RUFU-576):
  True once this window has emitted its single summary (at its first event). The roll-over path checks it
  so a rolled window is dropped without a second summary - one aggregate per window is the invariant the
  operator's log-volume requirement rests on.
  */
  emitted: boolean;
};

/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12:
A process-wide singleton, not a per-store instance. The question the operator asked is "how bad was the
last minute?" for THIS PROCESS, and the seam is a module-level function with no store handle; threading a
per-store aggregator through every emit site would change the seam's shape for a log-volume signal that is
necessarily process-scoped. The drain writer feeds the same singleton so its degradations land in the same
window as the seam's.
*/
let current: WindowState | null = null;

function freshWindow(startedAtMs: number): WindowState {
  return { startedAtMs, stalled: 0, failed: 0, queued: 0, worstLatencyMs: 0, emitted: false };
}

function hasEvents(state: WindowState): boolean {
  return state.stalled > 0 || state.failed > 0 || state.queued > 0;
}

/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12:
The summary is counts and latency ONLY. It deliberately carries no mutation type, no target, and no error
text, because the per-event detail that knows those is demoted to debug and must not return at warn. This
is the one line an operator reads to answer "how bad was the last minute?".
*/
function formatSummary(state: WindowState): string {
  return "[run-audit] audit sink degraded"
    + ` stalled=${state.stalled}`
    + ` failed=${state.failed}`
    + ` queued=${state.queued}`
    + ` worstLatencyMs=${state.worstLatencyMs}`;
}

export type RecordSinkHealthOptions = {
  /** The logger the SUMMARY is emitted through. Each emit site supplies its own, as the seam already does. */
  log: SinkHealthLogger;
  /** Observed write latency in ms, when the site measured one (the writer's slow/bound writes do). */
  latencyMs?: number;
  /** Injectable clock; defaults to `Date.now()`. Tests advance it with fake timers. */
  nowMs?: number;
};

/*
FNXC:RunAuditSinkHealth 2026-12-12-23:44 (RUFU-576):
No recovery note exists on purpose. Every window opens on a degradation event, so a rolled window always
carries at least one event and a "clean window close" is unrepresentable here; inventing a recovery line
would either be dead code or a health claim from healthy traffic this module never observes. The silence
after a degraded summary is the recovery signal, and the test suite pins that clean traffic emits nothing.
*/

/*
FNXC:RunAuditSinkHealth 2026-12-17-12:32 (RUFU-576):
The summary is emitted at the window's FIRST event, not deferred to a roll-over. The first shipped shape
trailled the window by one event and relied on {@link flushSinkHealthWindow} at shutdown - but flush has
NO production caller, so a lone awaited-lane degradation (the exact surfaces of this card's Surface
Enumeration, e.g. the one-shot `fn` CLI `store:open` stamp) counted silently and the process exited
without a single warn line: a visibility regression against the original one-warn-per-event behaviour.
Reporting at onset keeps the one-aggregate-per-window invariant AND makes an isolated degradation
impossible to lose. The roll-over emits nothing: the rolled window already reported.
*/
/**
 * Count one degradation and report it. The FIRST event of a window emits that window's single summary
 * immediately, so an isolated degradation is reported without waiting out the window or for a flush.
 * Every later event in the same window counts silently. When a window elapses, the next event rolls it:
 * the rolled window already reported and is dropped without a second summary, and the triggering event
 * opens - and reports - the new window.
 */
export function recordSinkHealthDegradation(
  signal: SinkHealthSignal,
  options: RecordSinkHealthOptions,
): void {
  const nowMs = options.nowMs ?? Date.now();
  if (current === null) {
    current = freshWindow(nowMs);
  } else if (nowMs - current.startedAtMs >= SINK_HEALTH_WINDOW_MS) {
    // The rolled window emitted its single summary at its first event; drop it without re-emitting.
    current = freshWindow(nowMs);
  }
  current[signal] += 1;
  if (typeof options.latencyMs === "number" && options.latencyMs > current.worstLatencyMs) {
    current.worstLatencyMs = options.latencyMs;
  }
  if (!current.emitted) {
    current.emitted = true;
    options.log.warn(formatSummary(current));
  }
}

/*
FNXC:RunAuditSinkHealth 2026-12-17-12:32 (RUFU-576):
The old docstring claimed shutdown/close paths call this; verified false - no production caller exists.
The onset report in {@link recordSinkHealthDegradation} is what keeps an isolated degradation from going
unreported, so flush is now honestly an EXPLICIT force-report boundary: a host that closes a sink early
can call it to get the open window's full tally (including events counted after the onset line). It is
never an automatic channel, so it cannot add a second line to a degraded minute on its own.
*/
/**
 * Emit the open window's current full tally now and close it. Explicit force-report boundary; no
 * production path calls it today (see the FNXC note above).
 */
export function flushSinkHealthWindow(options: { log: SinkHealthLogger; nowMs?: number }): void {
  if (current !== null && hasEvents(current)) options.log.warn(formatSummary(current));
  current = null;
}

/**
 * Drop all window state without emitting. For tests, and for a host tearing a sink down that is known to
 * be idle; nothing in production calls it either.
 */
export function resetSinkHealthWindow(): void {
  current = null;
}

/** Read-only view of the open window, for tests and for the writer's stats surface. */
export function peekSinkHealthWindow(): { stalled: number; failed: number; queued: number; worstLatencyMs: number } | null {
  if (current === null) return null;
  return { stalled: current.stalled, failed: current.failed, queued: current.queued, worstLatencyMs: current.worstLatencyMs };
}