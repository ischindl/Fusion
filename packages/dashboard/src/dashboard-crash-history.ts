import {
  writeChildSelfSample,
  type DashboardChildExitRecord,
  type DashboardChildSelfSample,
} from "@fusion/core";
import { getBootHeapCeiling } from "./lib/heap-ceiling.js";

/*
FNXC:DashboardCrashHistory 2026-12-08-18:13 (RUFU-460):
The bounded in-process crash history the /api/health `crashes` field reads, plus the child's rolling
self-sample writer.

Why a bounded ring and not the store: /api/health answers from process memory without a store read, and
the run-audit store is the durable tier — this ring is only the "last N deaths this process knows about"
projection, seeded once at boot from the drained pending records. The bound is the point: a crash loop
must not grow an unbounded array inside the very process that is crash-looping.

Why the self-sample writer exists: the parent reads the child's memory state AT death, but a SIGKILL
(OOM) leaves no shutdown path to write it on, so the child writes a rolling sample on an unref'd interval
AND on observable shutdown paths. A sample the parent cannot pid-match is discarded (the provenance rule
lives in core), so a stale sample from a previous generation can never be read as the dying child's.
*/

/** How many deaths the health crash history keeps. Bounded by construction. */
export const DASHBOARD_CRASH_HISTORY_LIMIT = 20;

/** One bounded crash-history entry: the fields an operator reads off /api/health, nothing else. */
export interface DashboardCrashHistoryEntry {
  recordedAt: string;
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  uptimeMs: number | null;
  cause: string;
  /** "child-self-report" when a pid-matched sample was measured; null when it was not. */
  childSampleSource: string | null;
}

/** The additive /api/health `crashes` payload. Key set is stable; unmeasured values are null. */
export interface DashboardCrashHistorySnapshot {
  count: number;
  lastExitCode: number | null;
  recent: DashboardCrashHistoryEntry[];
}

function toEntry(record: DashboardChildExitRecord): DashboardCrashHistoryEntry {
  return {
    recordedAt: record.recordedAt,
    pid: record.pid,
    exitCode: record.exitCode,
    signal: record.signal,
    uptimeMs: record.uptimeMs,
    cause: record.cause,
    childSampleSource: record.childSample !== null ? record.childSample.source : null,
  };
}

/** The bounded ring. `seed` appends drained records (chronological); `snapshot` is the health projection. */
export function createDashboardCrashHistory(limit: number = DASHBOARD_CRASH_HISTORY_LIMIT): {
  seed: (records: DashboardChildExitRecord[]) => void;
  snapshot: () => DashboardCrashHistorySnapshot;
} {
  const entries: DashboardCrashHistoryEntry[] = [];
  const bound = Math.max(1, Math.floor(limit));
  return {
    seed(records: DashboardChildExitRecord[]): void {
      for (const record of records) {
        entries.push(toEntry(record));
      }
      // Keep the newest `bound` entries: a crash loop must not grow this array without limit.
      if (entries.length > bound) {
        entries.splice(0, entries.length - bound);
      }
    },
    snapshot(): DashboardCrashHistorySnapshot {
      return {
        count: entries.length,
        lastExitCode: entries.length > 0 ? entries[entries.length - 1].exitCode : null,
        recent: entries.slice(),
      };
    },
  };
}

/** The child's own memory reading, measured at write time through the single ceiling resolver. */
export function measureDashboardChildSelfSample(): DashboardChildSelfSample {
  const mem = process.memoryUsage();
  const ceiling = getBootHeapCeiling();
  return {
    pid: process.pid,
    heapUsedBytes: Number.isFinite(mem.heapUsed) && mem.heapUsed >= 0 ? mem.heapUsed : null,
    // Read through the ONE resolver (heap-ceiling.ts); never re-derived, never compared against a policy.
    heapLimitBytes: Number.isFinite(ceiling.heapLimitBytes) && ceiling.heapLimitBytes > 0
      ? ceiling.heapLimitBytes
      : null,
    rssBytes: Number.isFinite(mem.rss) && mem.rss >= 0 ? mem.rss : null,
    source: "child-self-report",
    atMs: Date.now(),
  };
}

export interface DashboardChildSelfSampleWriterDeps {
  fusionDir: string;
  /** Injectable reading seam; defaults to `measureDashboardChildSelfSample`. */
  measure?: () => DashboardChildSelfSample;
  /** Rolling cadence; defaults to 60 s. An unref'd timer must never hold the process open. */
  intervalMs?: number;
  registerInterval?: (fn: () => void, ms: number) => { unref?: () => void };
  registerSignal?: (signal: NodeJS.Signals, handler: () => void) => void;
}

/*
FNXC:DashboardCrashHistory 2026-12-08-18:13 (RUFU-460):
Process-level writer lifecycle. `createServer()` can legitimately run twice in one process (tests, the
embedded desktop host), so a second writer REPLACES the first (the stopAutoUpdateWatcher pattern) instead
of stacking intervals, and the signal handlers are installed exactly ONCE per process: registering one
per createServer call would leak a listener per boot until Node's MaxListeners warning fired.
*/
let activeSelfSampleWrite: (() => void) | undefined;
let activeSelfSampleWriterStop: (() => void) | undefined;
let selfSampleSignalHandlersInstalled = false;

/**
 * Starts the child's rolling self-sample writer. The interval is unref'd (a sample timer must never keep
 * a shutdown waiting), and the observable shutdown paths (SIGTERM/SIGINT) write one final sample. A
 * SIGKILL — the OOM shape — writes nothing by construction, which is exactly why the interval exists:
 * "otherwise the last write wins" is the honest fallback the parent's pid-match rule then polices.
 */
export function startDashboardChildSelfSampleWriter(
  deps: DashboardChildSelfSampleWriterDeps,
): { stop: () => void } {
  // Replace any previous writer: one process, one rolling sample source.
  activeSelfSampleWriterStop?.();

  const measure = deps.measure ?? measureDashboardChildSelfSample;
  const intervalMs = deps.intervalMs ?? 60_000;
  const registerInterval =
    deps.registerInterval ??
    ((fn: () => void, ms: number) => setInterval(fn, ms));
  const registerSignal = deps.registerSignal ?? ((signal, handler) => { process.on(signal, handler); });

  const write = (): void => {
    try {
      writeChildSelfSample(deps.fusionDir, measure());
    } catch {
      // A sample write failure is silent by contract: the parent's pid-match rule treats the missing
      // sample as "not measured", never as an error to escalate.
    }
  };
  activeSelfSampleWrite = write;

  const timer = registerInterval(write, intervalMs);
  // The sample timer must never be the reason the process outlives its shutdown, whatever seam
  // created it: unref is applied to the RETURNED timer, not to a default implementation's private one.
  if (timer && typeof timer.unref === "function") timer.unref();
  // First sample immediately: a child that dies minutes into a short life still carries a recent sample.
  write();
  if (!selfSampleSignalHandlersInstalled) {
    selfSampleSignalHandlersInstalled = true;
    // The handler always writes through the LATEST writer, so a replaced boot keeps its own fusionDir.
    registerSignal("SIGTERM", () => { activeSelfSampleWrite?.(); });
    registerSignal("SIGINT", () => { activeSelfSampleWrite?.(); });
  }

  const stop = (): void => {
    try {
      clearInterval(timer as unknown as NodeJS.Timeout);
    } catch {
      // Stop must never throw.
    }
    if (activeSelfSampleWriterStop === stop) {
      activeSelfSampleWrite = undefined;
      activeSelfSampleWriterStop = undefined;
    }
  };
  activeSelfSampleWriterStop = stop;

  return { stop };
}