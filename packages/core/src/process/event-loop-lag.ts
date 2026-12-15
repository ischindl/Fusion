/**
 * Event-loop lag witness — the measurement that decides WHO killed a database connection.
 *
 * FNXC:EventLoopLagWitness 2026-12-02-20:07 (RUFU-1196):
 * The production incident had two candidate closers and the board could not tell them apart: an external
 * idle-socket killer (a userland proxy / network idle timeout) versus this process blocking its own event
 * loop so long that every client-side pool timer fired at once when it unblocked. The difference is not a
 * matter of opinion — `perf_hooks.monitorEventLoopDelay` measures exactly the quantity an external closer
 * cannot influence. A lag sample at or above the order of the pool's `idle_timeout` window (20 s,
 * `packages/core/src/postgres/connection.ts`) names the process; a near-zero lag beside two or more lanes
 * dropping inside one second names an external killer.
 *
 * Bounds, all deliberate:
 * - ONE histogram and ONE 1 s drift timer, started lazily by the first reader, never a polling loop and
 *   never a timer faster than 1 s (AGENTS.md -> Do Not Add Slow Tests applies to product code too).
 * - The timers are `unref()`d so a witness can never keep a one-shot CLI process alive.
 * - The drop-gap slot is a SINGLE stored instant plus a burst counter, not a Map or Set, so it has no
 *   unbounded retention surface by construction and needs no eviction policy.
 * - Nothing here reads or logs SQL, hosts, ports, or connection strings — the sample is durations only.
 */
import { monitorEventLoopDelay } from "node:perf_hooks";

/** Sample period. 1 s is the fastest cadence this witness is allowed to take. */
const SAMPLE_INTERVAL_MS = 1_000;

/** Two drops closer than this are the SAME burst (the incident's bursts landed inside one second). */
const DROP_BURST_WINDOW_MS = 2_000;

/** Values `readEventLoopLagSample()` answers with. Durations only, never content. */
export interface EventLoopLagSample {
  /**
   * FNXC:StoreTransportFailure 2026-12-02-20:55 (RUFU-1196):
   * Max event-loop delay over the current window, milliseconds. `null` means NO witness existed at the instant
   * of the read, which is a different fact from `0` ("the witness was running and saw a responsive loop") —
   * collapsing the two would silence exactly the measurement this card exists to take, because the first drop a
   * process ever sees would report the loop as healthy.
   */
  lagMaxMs: number | null;
  /** Max scheduled-timer drift over the current window, milliseconds; `null` with no witness. */
  driftMaxMs: number | null;
  /** How long the witness has been sampling, milliseconds; `null` with no witness. */
  windowMs: number | null;
  /** When the current window opened (ISO instant), `null` with no witness. */
  startedAt: string | null;
}

/** Minimal surface of `perf_hooks`' `IntervalHistogram` so a test can inject a fixed answer. */
export interface EventLoopLagHistogram {
  readonly max: number;
  enable(): void;
  reset(): void;
  disable(): void;
}

export interface EventLoopLagMonitorOptions {
  /** Test seam for the histogram; production uses `monitorEventLoopDelay`. */
  histogram?: EventLoopLagHistogram;
  /** Test seam for the clock. */
  nowMs?: () => number;
}

interface IntervalHistogramHandle extends EventLoopLagHistogram {
  unref?: () => void;
}

let histogram: EventLoopLagHistogram | null = null;
let driftTimer: ReturnType<typeof setInterval> | null = null;
let windowStartedAtMs: number | null = null;
let driftScheduledAtMs = 0;
let driftMaxMs = 0;
let now: () => number = () => Date.now();

/** Single drop-gap slot: the last drop's instant plus how many drops this burst has counted. */
let lastDropAtMs: number | null = null;
let dropBurstCount = 0;

function defaultHistogram(): EventLoopLagHistogram {
  const created = monitorEventLoopDelay({ resolution: 20 }) as unknown as IntervalHistogramHandle;
  created.enable();
  created.unref?.();
  return created;
}

/**
 * Idempotent: a second `start()` must not stack a second sampler, or every call site would add a timer and
 * the lag number would describe the witness instead of the process.
 */
export function startEventLoopLagMonitor(options: EventLoopLagMonitorOptions = {}): void {
  if (typeof options.nowMs === "function") now = options.nowMs;
  if (!histogram) {
    histogram = options.histogram ?? defaultHistogram();
    histogram.enable();
    windowStartedAtMs = now();
    driftMaxMs = 0;
  }
  if (!driftTimer) {
    driftScheduledAtMs = now() + SAMPLE_INTERVAL_MS;
    driftTimer = setInterval(() => {
      const at = now();
      const drift = at - driftScheduledAtMs;
      if (drift > driftMaxMs) driftMaxMs = drift;
      driftScheduledAtMs = at + SAMPLE_INTERVAL_MS;
    }, SAMPLE_INTERVAL_MS);
    (driftTimer as unknown as { unref?: () => void }).unref?.();
  }
}

/**
 * FNXC:StoreTransportFailure 2026-12-02-20:55 (RUFU-1196):
 * Reads the current window and NEVER arms the witness. A reader that started the monitor to answer its own
 * question would manufacture the zero it then reports, so "no window" would be indistinguishable from "the loop
 * stayed responsive" — the exact false negative this witness was added to catch. Arming is an explicit
 * `startEventLoopLagMonitor()` call, which the store-drop observer makes on the first drop it reports.
 */
export function readEventLoopLagSample(): EventLoopLagSample {
  if (histogram === null || windowStartedAtMs === null) {
    return { lagMaxMs: null, driftMaxMs: null, windowMs: null, startedAt: null };
  }
  return {
    lagMaxMs: Math.max(0, Math.round(histogram.max / 1_000_000)),
    driftMaxMs: Math.round(driftMaxMs),
    windowMs: Math.max(0, now() - windowStartedAtMs),
    startedAt: new Date(windowStartedAtMs).toISOString(),
  };
}

/** Test-only: returns every piece of witness state to "never started". */
export function resetEventLoopLagMonitorForTests(): void {
  if (driftTimer) {
    clearInterval(driftTimer);
    driftTimer = null;
  }
  if (histogram) {
    try {
      histogram.reset();
      histogram.disable();
    } catch {
      /* a fake histogram may not implement every control; the reference drop below is what matters */
    }
    histogram = null;
  }
  windowStartedAtMs = null;
  driftScheduledAtMs = 0;
  driftMaxMs = 0;
  lastDropAtMs = null;
  dropBurstCount = 0;
  now = () => Date.now();
}

/** What a lane may report alongside a drop: burst width and the gap to the previous drop. */
export interface StoreDropGapObservation {
  /** How many drops this burst has counted (1 when the previous drop is outside the burst window). */
  dropBurstCount: number;
  /** Milliseconds since the previous drop, `null` on the first observation this process. */
  gapSincePreviousDropMs: number | null;
}

/**
 * Records one drop into the single gap slot and answers the burst question. Called at emit time, never
 * from a timer, so the burst width the audit row carries is the width the lane actually saw.
 */
export function observeStoreDropGap(nowMs: number = Date.now()): StoreDropGapObservation {
  const gap = lastDropAtMs === null ? null : Math.max(0, nowMs - lastDropAtMs);
  const inSameBurst = gap !== null && gap <= DROP_BURST_WINDOW_MS;
  dropBurstCount = inSameBurst ? dropBurstCount + 1 : 1;
  lastDropAtMs = nowMs;
  return { dropBurstCount, gapSincePreviousDropMs: gap };
}
