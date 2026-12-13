/**
 * RUFU-081 runtime sampler: request-path latency recorder, process CPU/memory
 * gauges, child-process spawn counter, and a bounded git-subprocess gauge.
 *
 * This module feeds the Prometheus-text `/metrics` endpoint
 * (`prometheus-text.ts`). It owns the in-process measurement state that a
 * `/metrics` scrape must render synchronously from a pre-read snapshot — a
 * scrape or sampler tick must NEVER starve the event loop, so every sampler is
 * cheap and non-blocking:
 *   - request latency is recorded per served request in O(1) and stored in a
 *     bounded ring;
 *   - process CPU/memory come from the synchronous `process.cpuUsage()` /
 *     `process.memoryUsage()` calls; the memory tick retains five figures (rss,
 *     heapTotal, heapUsed, external, arrayBuffers) and renders all five as
 *     gauges, so resident size sits beside the heap and the off-heap figures in
 *     one scrape instead of needing a hand reading of /proc;
 *   - the spawn counter is a monkey-patch that delegates to the bound original
 *     via `.call(this, ...)` so child spawning is never broken and nested usage
 *     through `superviseSpawn` / `runCommandAsync` keeps working;
 *   - the git-subprocess gauge is a single-level `ps --ppid <pid>` (POSIX-only,
 *     best-effort, at most every ~15s, NEVER recursive).
 *
 * The whole module is intentionally framework-light: every dependency is
 * injectable (process, child_process, ps probe, timers) so samplers and the
 * spawn hook are unit-testable without spawning real children or booting
 * Express. The latency recorder exposes an Express-compatible
 * `(req, res, next)` middleware (see {@link createRequestLatencyMiddleware}).
 */

/*
FNXC:MetricsEndpoint 2026-08-13-17:38:
RUFU-081: serve a Prometheus-text `GET /metrics` on the dashboard exposing the
five system/runtime/Fusion-domain measurements a 2026-08-13 CPU/UI-freeze
diagnosis collected by hand (event-loop health latency, native spawn cadence,
PG query rate, git subprocess count, engine CPU/RSS). This is the RUNTIME
sampler half: request-path latency (the ONLY direct freeze indicator), process
CPU/memory gauges, the child_process spawn-count hook, and the bounded
git-subprocess probe.

Non-negotiable constraints honored here:
  - A /metrics scrape or sampler tick must NEVER starve the event loop: the
    handler renders synchronously from pre-read state, and every sampler is
    cheap/best-effort.
  - The event-loop/health-latency metric must reflect the LIVE serving path
    (the actual HTTP handler cost), not a synthetic probe. That is why the
    latency recorder is an Express middleware mounted before route handlers and
    records `finish` (real pipeline cost) on the response.
  - The spawn hook patches the live CommonJS exports object of
    node:child_process (not a statically-destructured function ref) so native
    `spawn@:-1` callers observable via `require`/`import * as cp` are counted;
    it delegates via .apply and NEVER breaks child spawning.
  - The git gauge is a single-level `ps --ppid <pid>` (POSIX-only, best-effort,
    ~15s, never recursive) that degrades to 0 on failure.
  - Metric values are numeric gauges; nothing here writes prose into the
    run-audit (FN-7158/FN-7528). No GitHub push; this lands via local main /
    operator only.

FNXC:MetricsEndpoint 2026-11-18-15:34:
RUFU-891 widened the process-memory surface of this sampler from three gauges to five. Node reported
`external` and `arrayBuffers` on every tick from the first day, and `defaultProcessLike` returned them,
but `ProcessLike` declared three fields, so the values were unreachable rather than unused. The operator
needed "is this RSS growth the heap or something outside it?" and answered it by hand from
/proc/<pid>/status and /proc/<pid>/smaps_rollup, twice a week, once with two numbers not sampled in the
same instant and once wrongly. What this card deliberately is NOT: it is not a leak hunt and it is not
evidence for any particular machine. The operator withdrew the "16 GiB outside the heap" reading (RSS
minus heap_total measured 0.88 GiB, 99.5% of RSS was RssAnon, no mmap, no shmem, no swap), so no gauge
here carries a magnitude claim, no help text or catalogue row asserts an arithmetic identity between rss,
heap and these two figures, the three pre-existing gauges keep their names, values and ~5s tick, and no
second probe or /proc read was added.
*/

import { exec } from "node:child_process";
import { createRequire } from "node:module";
/*
FNXC:LoopDelayMetrics 2026-11-11-02:55: the only loop-health signal this server had was
`fusion_system_last_request_age_ms`, and that gauge is only evidence while a request is actually
waiting. Measured 2026-11-11 on the engine host: the gauge read 305 000 ms with zero pending
requests, because the engine host simply gets no HTTP traffic — while `ps` showed its main thread
at 74.5 % CPU. The histogram below measures the loop itself, so starvation becomes visible with or
without traffic.
*/
import { monitorEventLoopDelay } from "node:perf_hooks";

import type { MetricFamily } from "./prometheus-text.js";
/*
FNXC:HostMemoryGauges 2026-12-08-20:44 (RUFU-460):
The host-pressure readings come from core's ONE bounded probe seam (the same seam the durable
child-exit record uses), so the /metrics gauges and the crash record can never disagree about what
was measured. The sampler imports the reader; it never re-derives a heap figure and never renders an
unmeasured host field as 0.
*/
import { readHostMemoryProbe, listSupervisedProcesses, type HostMemoryProbeReading, type SupervisedProcessKind } from "@fusion/core";

/**
 * The live CommonJS exports object of `node:child_process`. Monkey-patching
 * this OBJECT (instead of a statically-destructured function reference) makes
 * the spawn-count hook visible to `require("node:child_process")` and
 * `import * as cp` callers — the call-time object-access path the 2026-08-13
 * diagnosis saw as native `spawn@:-1` frames with no JS parent. Statically
 * destructured callers (e.g. `import { spawn }`) capture the original at module
 * load and are not re-routed — an accepted, inherent limit. The hook NEVER
 * breaks child spawning: the wrapper delegates to the original via `.apply`.
 */
const childProcessRequire = createRequire(import.meta.url);

/** Cap on the number of recent request durations retained for histogram math. */
export const REQUEST_LATENCY_RING_CAP = 256;
/** Default histogram bucket edges in milliseconds (Prometheus histogram). */
export const DEFAULT_LATENCY_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
/** Spawn-hook gauge label for the operation kind. */
const SPAWN_KIND_LABEL = "kind";

/** A process surface the sampler reads gauges from (injectable for tests). */
export interface ProcessLike {
  pid: number;
  cpuUsage: (prev?: { user: number; system: number }) => { user: number; system: number };
  /*
  FNXC:MetricsEndpoint 2026-11-18-15:34:
  RUFU-891: `process.memoryUsage()` already reported `external` and `arrayBuffers` on every tick and
  `defaultProcessLike` already returned them, but this three-field declaration gave no path to them, so
  the values were unreachable rather than unused. That made "did RSS grow because the heap grew or
  because of something the V8 heap does not account for?" unanswerable from `/metrics`, and the operator
  answered it by hand from /proc twice a week, once from two readings taken at different instants.
  Both fields are OPTIONAL, not required: an injected surface on a non-Node host and every pre-existing
  test fake must keep compiling, and a figure nobody measured renders `0` rather than a missing line or
  `NaN` (see {@link normalizeMemorySample}).
  */
  memoryUsage: () => {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external?: number;
    arrayBuffers?: number;
  };
}

/**
 * The retained memory reading. All five figures are REQUIRED numbers here (unlike the injected
 * surface above) so a render can never emit `NaN` or lose a value line, whichever surface produced
 * the sample.
 */
type MemorySample = {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
};

/** Fresh zeroed reading; a function so no two owners ever alias one mutable object. */
function zeroMemorySample(): MemorySample {
  return { rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 };
}

/*
FNXC:MetricsEndpoint 2026-11-18-15:34:
RUFU-891: normalization lives at the ONE sample site, not at each render, because the alternative puts
the `?? 0` in front of every gauge and lets a future gauge forget it. A surface that omits a field
stores 0: that is the same "not measured renders as 0" ambiguity `rss` already carries before the first
tick, and the catalogue in docs/diagnostics.md states it for the two new series.
*/
/** Normalize one reading from an injected surface into the all-numbers retained shape. */
function normalizeMemorySample(mem: ReturnType<ProcessLike["memoryUsage"]>): MemorySample {
  return {
    rss: mem.rss,
    heapTotal: mem.heapTotal,
    heapUsed: mem.heapUsed,
    external: mem.external ?? 0,
    arrayBuffers: mem.arrayBuffers ?? 0,
  };
}

/**
 * A hookable process-command surface. `spawn`, `fork`, `execFile`, and `exec`
 * are patched by the spawn counter and restored on stop. The wrapper delegates
 * to the ORIGINAL via `.call(this, ...)` so receiver-bound callers and nested
 * usage through `superviseSpawn` / `runCommandAsync` keep working.
 */
export interface SpawnableChildProcessModule {
  spawn: (...args: unknown[]) => unknown;
  fork: (...args: unknown[]) => unknown;
  execFile: (...args: unknown[]) => unknown;
  exec: (...args: unknown[]) => unknown;
}

/** Numeric shape the spawn counter derives from the hook. */
export interface SpawnCounts {
  /** Total spawn/fork/execFile/exec invocations since the hook was installed. */
  total: number;
  /** Per-kind cumulative counts keyed by `"spawn" | "fork" | "execFile" | "exec"`. */
  byKind: Record<string, number>;
}

/** Mutable state the latency recorder updates per served request. */
export interface LatencyRecorderState {
  /** Ring of the most recent served-request durations (ms). */
  recent: number[];
  /** Max duration (ms) seen since the last reset/start. */
  maxMs: number;
  /** Monotonic cumulative request count. */
  requestCount: number;
  /** Epoch ms of the last served request, or -1 if none served yet. */
  lastServedAtMs: number;
}

/** A stubbed `ps --ppid` result: exit code and parsed child rows. */
export interface PsProbeResult {
  ok: boolean;
  /** Child process command names from a single-level `ps --ppid <pid>`. */
  childCommands: string[];
  /** When `ok` is false, set to a short reason like "ENOENT" | "non-posix". */
  reason?: string;
}

/**
 * A callable `ps` probe. Kept injectable so tests can substitute a fake
 * without spawning a real process. The production default runs a bounded,
 * single-level `ps -o comm= --ppid <pid>` scan.
 */
export type PsProbe = (pid: number) => Promise<PsProbeResult>;

/*
FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
Lane B census types. The census is a per-pid usage probe over the SUPERVISED registry only —
agent-lane children launch on node-pty through CliSessionManager and are deliberately out of
scope. The probe is ONE asynchronous `ps` invocation for the whole capped pid list, never one call
per pid, never a recursive tree walk, and never execSync.
*/

/** One live supervised child as the core registry reader reports it. */
export interface SupervisedProcessRow {
  pid: number;
  pgid: number | null;
  kind: SupervisedProcessKind;
}

/** One parsed `ps -o pid=,time=,rss=` row: CPU seconds and resident bytes for one pid. */
export interface ChildUsageRow {
  pid: number;
  cpuSeconds: number;
  rssBytes: number;
}

/** Stubbed census probe result: exit code, parsed rows, and a short failure reason. */
export interface ChildUsageProbeResult {
  ok: boolean;
  rows: ChildUsageRow[];
  /** When `ok` is false, set to a short reason like "ENOENT" | "non-posix" | "no-pids". */
  reason?: string;
}

/** Injectable per-pid usage probe. Production runs one bounded `ps` for the whole pid set. */
export type ChildUsageProbe = (pids: number[]) => Promise<ChildUsageProbeResult>;

/** Cap on the pid list of ONE census `ps` invocation (mirrors the supervisor's spawn ceiling). */
export const MAX_CHILD_CENSUS_PIDS = 64;

/** A fake-timer-friendly interval surface. */
export interface TimerLike {
  unref?: () => void;
}

/** The runtime sampler handles samplers, hooks, and snapshot rendering. */
export interface RuntimeSampler {
  /** Latency recorder state (bounded ring + last-served timestamp). */
  readonly latency: LatencyRecorderState;
  /** Spawn counter state (cumulative + per-kind). */
  readonly spawnCounts: SpawnCounts;
  /** True while the spawn hook is installed. */
  readonly spawnHookInstalled: boolean;
  /** True while any interval timer is running. */
  readonly started: boolean;

  /** Install the spawn-count hook (idempotent). Returns true if newly installed. */
  installSpawnHook(): boolean;
  /** Remove the spawn-count hook, restoring the original functions exactly. */
  removeSpawnHook(): void;

  /** Record one served request duration (ms) into the bounded ring. */
  recordRequest(ms: number): void;

  /** Sample process CPU/memory + git-subprocess gauges now. */
  sampleProcessAndGit(): Promise<void>;

  /**
   * FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
   * Run one supervised-child census now: read the registry, skip the probe entirely when nothing
   * is supervised, and retain the aggregated result for the next synchronous render.
   */
  sampleChildCensus(): Promise<void>;

  /** Start interval timers (unref'd so they never keep the process alive). */
  start(): void;
  /** Clear interval timers; does NOT remove the spawn hook. */
  stopTimers(): void;

  /** Assemble the runtime metric families for a scrape (synchronous, O(N)). */
  buildSnapshot(nowMs?: number): MetricFamily[];
}

/*
FNXC:LoopDelayMetrics 2026-11-11-02:55: the subset of Node's `Historogram` this sampler reads.
Node reports delay in nanoseconds; the exposed metric is milliseconds.
*/
export interface EventLoopDelayLike {
  percentile(p: number): number;
  /*
  Node exposes `mean`/`max`/`min` as methods on some versions and as plain numeric properties on
  others (numeric on the v26 the board runs on). Accepting both keeps a Node upgrade from turning
  every scrape into a `loopDelay.mean is not a function` throw.
  */
  mean: number | (() => number);
  max: number | (() => number);
  enable(): void;
  disable(): void;
  reset(): void;
}

/** Constructor options (all injectable for tests). */
export interface RuntimeSamplerInit {
  /** Process API surface (defaults to the global `process`). */
  processRef?: ProcessLike;
  /** child_process surface to patch (defaults to the live Node module). */
  spawnModule?: SpawnableChildProcessModule;
  /** Injectable `ps --ppid` probe (defaults to the real single-level scan). */
  psProbe?: PsProbe;
  /** Latency histogram bucket edges in ms (defaults to {@link DEFAULT_LATENCY_BUCKETS_MS}). */
  latencyBucketsMs?: number[];
  /** Ring cap for recent request durations (defaults to {@link REQUEST_LATENCY_RING_CAP}). */
  ringCap?: number;
  /** Tick cadences in ms (defaults: latency 5s / process 5s / git 15s / child census 15s). */
  tick?: { latencyMs?: number; processMs?: number; gitMs?: number; childMs?: number };
  /**
   * FNXC:LoopDelayMetrics 2026-11-11-02:55: event-loop delay histogram (defaults to
   * `monitorEventLoopDelay({ resolution: 10 })`). Pass `null` to opt out. Injectable because the
   * honest way to prove a delay histogram is to stall the loop for a second — and a test that sleeps
   * a second is exactly the slow-test class this repo refuses; a fake histogram asserts the
   * nanosecond→ms conversion and the family shape instead.
   */
  eventLoopDelay?: EventLoopDelayLike | null;
  /** A fake-timer-friendly `setInterval`/`clearInterval` surface. */
  timers?: {
    setInterval: (fn: () => void, ms: number) => TimerLike;
    clearInterval: (t: TimerLike) => void;
  };
  /**
   * FNXC:HostMemoryGauges 2026-12-08-20:44 (RUFU-460):
   * Injectable host-pressure probe (defaults to core's `readHostMemoryProbe()`). Tests drive the
   * honest-absence contract - a null reading must remove the series, never render a 0 - by injecting
   * a fake that answers whatever shape the host would.
   */
  readHostMemoryProbe?: () => HostMemoryProbeReading;
  /**
   * FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
   * Injectable supervised-registry reader (defaults to core's `listSupervisedProcesses()`, imported
   * the way `readHostMemoryProbe` is) and the per-pid usage probe (defaults to the bounded `ps`
   * census). Tests drive every degradation arm — empty registry, probe failure, throwing probe —
   * by injecting fakes; nothing here ever spawns a real child.
   */
  readSupervisedProcesses?: () => SupervisedProcessRow[];
  childUsageProbe?: ChildUsageProbe;
}

/**
 * Build an Express-style `(req, res, next)` request-latency recorder head.
 * Must be mounted on the app BEFORE route handlers so it times the LIVE serving
 * path (including `GET /api/health`), never a synthetic probe. The recorder
 * attaches a `finish` listener on the response (when it has one) so it measures
 * the full request pipeline cost, and always calls `next()`.
 */
export function createRequestLatencyMiddleware(state: LatencyRecorderState) {
  return (
    // req/res are typed loosely: the recorder only needs the response `once`.
    _req: unknown,
    res: unknown,
    next?: () => void,
  ): void => {
    const startedAt = Date.now();
    if (isResponseLike(res)) {
      res.once("finish", () => {
        recordRequest(state, Date.now() - startedAt);
      });
    } else {
      // Non-response contexts (unit tests): record synchronously.
      recordRequest(state, Date.now() - startedAt);
    }
    if (typeof next === "function") {
      next();
    }
  };
}

/** true when the object behaves like an HTTP response (`once` method). */
function isResponseLike(res: unknown): res is { once: (event: string, cb: () => void) => unknown } {
  return (
    typeof res === "object" && res !== null && typeof (res as { once?: unknown }).once === "function"
  );
}

/** O(1) bound-ring insert for one served-request duration. */
export function recordRequest(
  state: LatencyRecorderState,
  ms: number,
  ringCap = REQUEST_LATENCY_RING_CAP,
): void {
  const capped = Number.isFinite(ms) && ms >= 0 ? ms : 0;
  state.recent.push(capped);
  if (state.recent.length > ringCap) {
    state.recent.shift();
  }
  if (capped > state.maxMs) state.maxMs = capped;
  state.requestCount += 1;
  state.lastServedAtMs = Date.now();
}

/** Compute a percentile over the recent durations ring (0 when empty). */
export function percentile(values: readonly number[], pct: number): number {
  /*
  FNXC:RouteCostAccounting 2026-11-18-07:10 (RUFU-479): ONE nearest-rank percentile for the dashboard's
  server metrics. `reliability-metrics.ts` held a second copy that assumed a sorted input, and the new
  per-route cost map would have needed a third. Three copies of a percentile is how a dashboard ends up
  reporting two different p95s for overlapping windows, so the rule lives here and both other callers
  import it. Sorting internally is the union of the two old contracts: the ring is written in arrival
  order, and a sorted caller is unaffected by a second sort beyond the copy it already made.

  This module, and not `metrics/route-cost.ts`, is its home for a load-order reason: `route-cost.ts`
  imports this module's ring cap and bucket edges, so a percentile living there would make the dependency
  two-directional.
  */
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

/** Build the bounded histogram bucket counts over the recent ring. */
function buildBuckets(recent: number[], edges: number[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const edge of edges) {
    counts[String(edge)] = recent.filter((d) => d <= edge).length;
  }
  return counts;
}

/** The production single-level `ps -o comm= --ppid <pid>` probe (POSIX-only). */
export function defaultPsProbe(pid: number): Promise<PsProbeResult> {
  const platform = typeof process !== "undefined" ? process.platform : "posix";
  if (platform === "win32") {
    return Promise.resolve({ ok: false, childCommands: [], reason: "non-posix" });
  }
  return new Promise((resolve) => {
    exec(`ps -o comm= --ppid ${Number(pid)}`, { timeout: 2000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) {
        resolve({ ok: false, childCommands: [], reason: "probe-error" });
        return;
      }
      const commands = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && line !== "COMMAND");
      resolve({ ok: true, childCommands: commands });
    });
  });
}

/*
FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
The census probe. ONE asynchronous `ps -o pid=,time=,rss= -p <comma list>` per tick for the WHOLE
bounded pid set — never one call per pid, never a recursive process-tree walk, never execSync
(engine-no-blocking-shellout discipline; this module is dashboard-side, but the same rule is
mirrored). `time=` is the `[[DD-]hh:]mm:ss[.ss]` form; `rss=` is KiB. A row that does not parse is
DROPPED, never zeroed — an unmeasured quantity is absent, never 0.
*/

/** Parse a ps `time=` token (`[[DD-]hh:]mm:ss[.ss]`) into seconds. */
export function parsePsCpuTimeToSeconds(value: string): number | undefined {
  const match = value.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!match) return undefined;
  const days = match[1] !== undefined ? Number(match[1]) : 0;
  const hours = match[2] !== undefined ? Number(match[2]) : 0;
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  if (!Number.isFinite(days) || !Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return undefined;
  }
  return days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
}

/** Parse one `ps -o pid=,time=,rss=` line; unparseable lines are dropped, not zeroed. */
export function parsePsUsageLine(line: string): ChildUsageRow | undefined {
  const tokens = line.trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length < 3) return undefined;
  const pid = Number(tokens[0]);
  const cpuSeconds = parsePsCpuTimeToSeconds(tokens[tokens.length - 2]);
  const rssKib = Number(tokens[tokens.length - 1]);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (cpuSeconds === undefined || cpuSeconds < 0) return undefined;
  if (!Number.isFinite(rssKib) || rssKib < 0) return undefined;
  return { pid, cpuSeconds, rssBytes: rssKib * 1024 };
}

/** The production census probe: one bounded async `ps` for the whole capped pid list. */
export function defaultChildUsageProbe(pids: number[]): Promise<ChildUsageProbeResult> {
  const platform = typeof process !== "undefined" ? process.platform : "posix";
  if (platform === "win32") {
    return Promise.resolve({ ok: false, rows: [], reason: "non-posix" });
  }
  const bounded = pids
    .filter((pid) => Number.isInteger(pid) && pid > 0)
    .slice(0, MAX_CHILD_CENSUS_PIDS);
  if (bounded.length === 0) {
    return Promise.resolve({ ok: false, rows: [], reason: "no-pids" });
  }
  return new Promise((resolve) => {
    exec(`ps -o pid=,time=,rss= -p ${bounded.join(",")}`, { timeout: 2000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) {
        resolve({ ok: false, rows: [], reason: "probe-error" });
        return;
      }
      const rows: ChildUsageRow[] = [];
      for (const line of stdout.split("\n")) {
        const parsed = parsePsUsageLine(line);
        if (parsed) rows.push(parsed);
      }
      resolve({ ok: true, rows });
    });
  });
}

/** Default process surface adapter for the production `process`. */
function defaultProcessLike(): ProcessLike {
  return {
    pid: process.pid,
    cpuUsage: () => process.cpuUsage(),
    memoryUsage: () => process.memoryUsage(),
  };
}

/** Default timers from the global scope (fake-timer injectable). */
function defaultTimers(): {
  setInterval: (fn: () => void, ms: number) => TimerLike;
  clearInterval: (t: TimerLike) => void;
} {
  return {
    setInterval: (fn, ms) => setInterval(fn, ms) as unknown as TimerLike,
    clearInterval: (t) => clearInterval(t as unknown as ReturnType<typeof setInterval>),
  };
}

/**
 * Create a runtime sampler.
 *
 * The spawn hook is NOT installed until {@link RuntimeSampler.installSpawnHook}
 * is called; the interval timers are NOT started until
 * {@link RuntimeSampler.start} is called. `start()` uses `unref()`'d timers so
 * a running sampler never keeps the process alive.
 */
function defaultEventLoopDelay(): EventLoopDelayLike | null {
  try {
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    // Node unrefs this timer internally; the guard keeps a future runtime change from turning a
    // metrics probe into something that holds the process open.
    (histogram as { unref?: () => void }).unref?.();
    return histogram as unknown as EventLoopDelayLike;
  } catch {
    // No delay probe is better than no server: the samplers must degrade to the previous surface.
    return null;
  }
}

export function createRuntimeSampler(init: RuntimeSamplerInit = {}): RuntimeSampler {
  const proc = init.processRef ?? defaultProcessLike();
  const spawnMod = init.spawnModule ??
    (childProcessRequire("node:child_process") as SpawnableChildProcessModule);
  const psProbe = init.psProbe ?? defaultPsProbe;
  const buckets = init.latencyBucketsMs ?? DEFAULT_LATENCY_BUCKETS_MS;
  const ringCap = init.ringCap ?? REQUEST_LATENCY_RING_CAP;
  const tick = {
    latencyMs: init.tick?.latencyMs ?? 5000,
    processMs: init.tick?.processMs ?? 5000,
    gitMs: init.tick?.gitMs ?? 15_000,
    childMs: init.tick?.childMs ?? 15_000,
  };
  const timers = init.timers ?? defaultTimers();

  /*
  FNXC:LoopDelayMetrics 2026-11-11-02:55: `resolution: 10` ms keeps the sampler's own wakeups well
  below a turn worth noticing, and the probe is enabled for the sampler's whole lifetime because a
  histogram that is disabled between scrapes reports a window of nothing.
  */
  const loopDelay = init.eventLoopDelay === undefined
    ? defaultEventLoopDelay()
    : init.eventLoopDelay;

  const latencyState: LatencyRecorderState = {
    recent: [],
    maxMs: 0,
    requestCount: 0,
    lastServedAtMs: -1,
  };

  const spawnCounts: SpawnCounts = { total: 0, byKind: {} };
  // Hold the ORIGINAL functions so stop() can restore them exactly.
  const originalSpawnFns: Partial<SpawnableChildProcessModule> = {};
  let spawnHookInstalled = false;
  let started = false;

  // Last sampled process gauges + git subprocess count.
  let lastCpu: { user: number; system: number } = { user: 0, system: 0 };
  let lastMem: MemorySample = zeroMemorySample();
  let lastGitCount = 0;
  /*
  FNXC:HostMemoryGauges 2026-12-08-20:44 (RUFU-460):
  The last host-pressure reading, or null when none was ever taken. Null is the honest state before
  the first tick AND after a throwing probe; the render below pushes a family ONLY for a finite
  member, so an absent series is the only way "not measured" can appear.
  */
  const hostMemProbe = init.readHostMemoryProbe ?? readHostMemoryProbe;
  let lastHostMem: HostMemoryProbeReading | null = null;

  /*
  FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
  The child-census pre-read aggregates. The /metrics handler renders SYNCHRONOUSLY from these and
  performs zero awaited I/O (the RUFU-081 contract); the census itself runs only on its own tick.
  Aggregation semantics:
  - live counts are re-read from the registry EVERY census tick (the registry is the authoritative
    live set: deregister deletes on close, so a listed pid is alive-and-supervised);
  - live cpu/rss are retained from the last SUCCESSFUL probe sample; a failed probe leaves them
    untouched and only grows the failure counter;
  - the peak cpu seconds per kind is a retained high-water mark across successful samples and
    survives a child exiting;
  - an empty registry skips the probe ENTIRELY and clears the live usage aggregates (the peak
    survives); the usage families are omitted until a successful probe has produced them — absent
    means unmeasured, never zero.
  */
  const readSupervisedProcesses = init.readSupervisedProcesses ?? listSupervisedProcesses;
  const childUsageProbe = init.childUsageProbe ?? defaultChildUsageProbe;
  const childCensus = {
    liveCountByKind: {} as Record<string, number>,
    liveCpuSecondsByKind: {} as Record<string, number>,
    liveRssBytesByKind: {} as Record<string, number>,
    peakCpuSecondsByKind: {} as Record<string, number>,
    probeFailureCount: 0,
    hasSuccessfulSample: false,
  };

  // ── Interval timer slots ────────────────────────────────────────────────
  const timersMap = new Map<string, TimerLike>();

  // ── Spawn counter hook ──────────────────────────────────────────────────
  const SPAWN_KINDS: Array<keyof SpawnableChildProcessModule> = ["spawn", "fork", "execFile", "exec"];

  function installSpawnHook(): boolean {
    if (spawnHookInstalled) return false;
    for (const kind of SPAWN_KINDS) {
      const original = spawnMod[kind];
      if (typeof original !== "function") continue;
      originalSpawnFns[kind] = original;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        spawnCounts.total += 1;
        spawnCounts.byKind[kind] = (spawnCounts.byKind[kind] ?? 0) + 1;
        // Delegate to the ORIGINAL via .apply(this, ...) so receiver-bound
        // callers and nested usage through superviseSpawn/runCommandAsync keep
        // working.
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } as typeof original;
      (spawnMod as unknown as Record<string, unknown>)[kind] = wrapped;
    }
    spawnHookInstalled = true;
    return true;
  }

  function removeSpawnHook(): void {
    if (!spawnHookInstalled) return;
    for (const kind of SPAWN_KINDS) {
      const original = originalSpawnFns[kind];
      if (original !== undefined) {
        (spawnMod as unknown as Record<string, unknown>)[kind] = original;
      }
      delete originalSpawnFns[kind];
    }
    spawnHookInstalled = false;
  }

  // ── Process + git sample ────────────────────────────────────────────────
  async function sampleProcessAndGit(): Promise<void> {
    try {
      lastCpu = proc.cpuUsage();
    } catch {
      lastCpu = { user: 0, system: 0 };
    }
    try {
      // One call per tick supplies all five figures; normalizing here is what keeps an
      // injected surface that reports only three fields from leaking undefined into a gauge.
      lastMem = normalizeMemorySample(proc.memoryUsage());
    } catch {
      // A throwing surface must not leave a stale or partial reading behind.
      lastMem = zeroMemorySample();
    }
    try {
      /*
      FNXC:HostMemoryGauges 2026-12-08-20:44 (RUFU-460):
      The host probe is a bounded two-file /proc read (meminfo SwapFree + vmstat oom_kill) plus the
      available-memory reading; it runs on the same 5 s process tick as memoryUsage() and a throwing
      probe clears the retained reading instead of leaving a stale one behind.
      */
      lastHostMem = hostMemProbe();
    } catch {
      lastHostMem = null;
    }
    try {
      const result = await psProbe(proc.pid);
      if (result.ok && result.childCommands.some((c) => c.toLowerCase().startsWith("git"))) {
        lastGitCount = result.childCommands.filter((c) => c.toLowerCase().startsWith("git")).length;
      } else {
        // Degrade to 0 rather than throwing; a ps failure is not a scrape error.
        lastGitCount = 0;
      }
    } catch {
      lastGitCount = 0;
    }
  }

  // ── Supervised-child census ─────────────────────────────────────────────
  async function sampleChildCensus(): Promise<void> {
    let rows: SupervisedProcessRow[] = [];
    try {
      rows = readSupervisedProcesses();
    } catch {
      rows = [];
    }
    // The count aggregate is the LIVE registry truth, re-read every tick.
    const counts: Record<string, number> = {};
    for (const row of rows) {
      counts[row.kind] = (counts[row.kind] ?? 0) + 1;
    }
    childCensus.liveCountByKind = counts;
    if (rows.length === 0) {
      // Nothing supervised: the probe is never invoked, and the live usage aggregates clear so a
      // stale reading can never outlive its processes. The peak survives by design.
      childCensus.liveCpuSecondsByKind = {};
      childCensus.liveRssBytesByKind = {};
      return;
    }
    const pids = rows
      .map((row) => row.pid)
      .filter((pid) => Number.isInteger(pid) && pid > 0)
      .slice(0, MAX_CHILD_CENSUS_PIDS);
    let result: ChildUsageProbeResult;
    try {
      result = await childUsageProbe(pids);
    } catch {
      result = { ok: false, rows: [], reason: "probe-error" };
    }
    if (!result.ok) {
      // Honest degradation: the last good aggregates stay, and only the failure counter grows.
      childCensus.probeFailureCount += 1;
      return;
    }
    const kindByPid = new Map<number, SupervisedProcessKind>();
    for (const row of rows) {
      kindByPid.set(row.pid, row.kind);
    }
    const cpu: Record<string, number> = {};
    const rss: Record<string, number> = {};
    for (const row of result.rows) {
      const kind = kindByPid.get(row.pid);
      // A pid that exited between the registry read and the probe answer is dropped, never zeroed.
      if (kind === undefined) continue;
      cpu[kind] = (cpu[kind] ?? 0) + row.cpuSeconds;
      rss[kind] = (rss[kind] ?? 0) + row.rssBytes;
    }
    childCensus.liveCpuSecondsByKind = cpu;
    childCensus.liveRssBytesByKind = rss;
    for (const [kind, seconds] of Object.entries(cpu)) {
      const retained = childCensus.peakCpuSecondsByKind[kind] ?? 0;
      childCensus.peakCpuSecondsByKind[kind] = Math.max(retained, seconds);
    }
    childCensus.hasSuccessfulSample = true;
  }

  // ── Interval timers ─────────────────────────────────────────────────────
  function start(): void {
    if (started) return;
    started = true;
    // Per-sampler in-flight flags so a tick that fires while the previous sample is still
    // awaiting is SKIPPED: samplers never run concurrently and a slow sample never queues
    // (RUFU-081 Greptile P1 #2, RUFU-106). The `process` and `git` arms both invoke
    // sampleProcessAndGit, so they SHARE one guard key ("process-git"): with the default
    // 5000/15000 ms cadence the arms coincide every 15 seconds and independent keys would
    // launch two concurrent `ps` probes on the coinciding tick (CodeRabbit Major review fix
    // 2026-08-18-11:53).
    const inFlight = new Set<string>();
    const arm = (key: string, guardKey: string, intervalMs: number, run: () => Promise<void>): void => {
      const timer = timers.setInterval(() => {
        /*
         * FNXC:MetricsSampler 2026-08-17-01:01 (RUFU-081 Greptile P1 #2, RUFU-106):
         * An async sample that outlasts its interval must never overlap the next tick under the
         * same guard key. If a run is still awaiting, skip the tick; otherwise set the flag,
         * run the sample, and clear it in `finally` so the next interval fires again.
         */
        if (inFlight.has(guardKey)) return;
        inFlight.add(guardKey);
        void run()
          .catch(() => {
            /* best-effort */
          })
          .finally(() => inFlight.delete(guardKey));
      }, intervalMs);
      // Best-effort unref; fake timers may not expose it, but default timers
      // are unref'd so a running sampler never keeps the process alive.
      timer.unref?.();
      timersMap.set(key, timer);
    };
    arm("latency", "latency", tick.latencyMs, () => {
      // The latency "sampler" tick is a no-op marker: the useful measurements
      // already live in the ring from actual served requests.
      return Promise.resolve();
    });
    arm("process", "process-git", tick.processMs, sampleProcessAndGit);
    arm("git", "process-git", tick.gitMs, sampleProcessAndGit);
    /*
    FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
    The census owns its OWN guard key so it can never overlap itself or a `ps --ppid` scan, and it
    never runs at all when nothing is supervised (the empty-registry early return above).
    */
    arm("child-census", "child-census", tick.childMs, sampleChildCensus);
  }

  function stopTimers(): void {
    started = false;
    /*
    FNXC:LoopDelayMetrics 2026-11-11-02:55: reset, not disable. Disabling leaves a probe that a later
    `start()` must remember to re-enable, and the underlying timer is already unref'd, so it cannot
    keep a process alive. Reset drops a window that spans the shutdown.
    */
    try {
      loopDelay?.reset();
    } catch {
      /* a failed reset must not break shutdown */
    }
    for (const key of [...timersMap.keys()]) {
      const timer = timersMap.get(key);
      if (timer) {
        try {
          timers.clearInterval(timer);
        } catch {
          /* ignore */
        }
        timersMap.delete(key);
      }
    }
  }

  // ── Snapshot ────────────────────────────────────────────────────────────
  function buildSnapshot(nowMs?: number): MetricFamily[] {
    const now = nowMs ?? Date.now();
    const families: MetricFamily[] = [];

    // ── Request latency / event-loop health ────────────────────────────────
    const lastAgeMs = latencyState.lastServedAtMs >= 0 ? Math.max(0, now - latencyState.lastServedAtMs) : 0;
    families.push({
      name: "fusion_system_request_count_total",
      help: "Total HTTP requests served through the latency recorder",
      type: "counter",
      samples: [{ value: latencyState.requestCount }],
    });
    families.push({
      name: "fusion_system_request_latency_ms",
      help: "Served request latency in milliseconds over the recent ring",
      type: "gauge",
      labels: ["quantile"],
      samples: [
        { labelValues: ["p50"], value: percentile(latencyState.recent, 50) },
        { labelValues: ["p95"], value: percentile(latencyState.recent, 95) },
        { labelValues: ["max"], value: latencyState.maxMs },
      ],
    });
    const bucketCounts = buildBuckets(latencyState.recent, buckets);
    families.push({
      name: "fusion_system_request_latency_bucket",
      help: "Cumulative count of served requests at or below the bucket edge (ms)",
      type: "gauge",
      labels: ["le"],
      samples: Object.entries(bucketCounts).map(([edge, count]) => ({
        labelValues: [edge],
        value: count,
      })),
    });
    families.push({
      name: "fusion_system_last_request_age_ms",
      help: "Milliseconds since the last served request; grows during event-loop starvation (freeze indicator)",
      type: "gauge",
      samples: [{ value: lastAgeMs }],
    });

    /*
    FNXC:LoopDelayMetrics 2026-11-11-02:55: this is the starvation signal the request-age gauge only
    imitated. A p99 in the hundreds of ms while `live_exec` is small is the shape we are hunting:
    synchronous work on the main thread that delays both engine dispatch and board reads.
    */
    if (loopDelay) {
      const toMs = (ns: number | (() => number)) => {
        const value = typeof ns === "function" ? ns() : ns;
        return Number.isFinite(value) ? Math.max(0, value / 1e6) : 0;
      };
      families.push({
        name: "fusion_eventloop_delay_ms",
        help: "Event-loop delay in ms over the current measurement window (Node monitorEventLoopDelay)",
        type: "gauge",
        labels: ["quantile"],
        samples: [
          { labelValues: ["p50"], value: toMs(loopDelay.percentile(50)) },
          { labelValues: ["p95"], value: toMs(loopDelay.percentile(95)) },
          { labelValues: ["p99"], value: toMs(loopDelay.percentile(99)) },
          { labelValues: ["mean"], value: toMs(loopDelay.mean) },
          { labelValues: ["max"], value: toMs(loopDelay.max) },
        ],
      });
    }

    // ── Process CPU / memory ───────────────────────────────────────────────
    // cpuUsage() returns microseconds; expose seconds for a human-friendly gauge.
    families.push({
      name: "fusion_system_cpu_user_seconds_total",
      help: "User CPU time consumed by the server process (cumulative seconds)",
      type: "counter",
      samples: [{ value: lastCpu.user / 1_000_000 }],
    });
    families.push({
      name: "fusion_system_cpu_system_seconds_total",
      help: "System CPU time consumed by the server process (cumulative seconds)",
      type: "counter",
      samples: [{ value: lastCpu.system / 1_000_000 }],
    });
    families.push({
      name: "fusion_system_process_rss_bytes",
      help: "Resident set size of the server process",
      type: "gauge",
      samples: [{ value: lastMem.rss }],
    });
    families.push({
      name: "fusion_system_process_heap_used_bytes",
      help: "Heap used by the server process",
      type: "gauge",
      samples: [{ value: lastMem.heapUsed }],
    });
    families.push({
      name: "fusion_system_process_heap_total_bytes",
      help: "Total heap allocated to the server process",
      type: "gauge",
      samples: [{ value: lastMem.heapTotal }],
    });
    /*
    FNXC:MetricsEndpoint 2026-11-18-15:34:
    RUFU-891: these two families are pushed AFTER heap_total, not appended elsewhere, because the
    serializer emits families in push order — inserting here keeps the process block contiguous and moves
    no existing line in the body. Both values come from the SAME `memoryUsage()` reading Step 1 retained,
    so the pair costs no extra probe and answers heap-versus-off-heap from one tick. The help text names
    the source of each number and interprets nothing: no arithmetic identity between rss, heap and these
    two figures is asserted anywhere, because none was measured.
    */
    families.push({
      name: "fusion_system_process_external_bytes",
      help: "Memory allocated outside the V8 heap by the server process, as reported by process.memoryUsage()",
      type: "gauge",
      samples: [{ value: lastMem.external }],
    });
    families.push({
      name: "fusion_system_process_array_buffers_bytes",
      help: "Buffer backing memory held by the server process, as reported by process.memoryUsage()",
      type: "gauge",
      samples: [{ value: lastMem.arrayBuffers }],
    });

    /*
    FNXC:HostMemoryGauges 2026-12-08-20:44 (RUFU-460):
    Host-pressure families, pushed ONLY when their reading is measurable. Honest absence is the whole
    contract: off Linux the two /proc-derived readings answer null and their series simply do not
    exist - a missing series is "not measured", while a rendered 0 would be indistinguishable from a
    host that genuinely has 0 bytes available or has never been OOM-killed. oom_kill is a CUMULATIVE
    kernel counter (type "counter"): it is never an attribution of any specific kill - attributing one
    needs a privileged dmesg read this product does not automate - and no label, field, or help text
    claims causation. The help text names the source and interprets nothing.
    */
    if (lastHostMem !== null && lastHostMem.memAvailableBytes !== null && Number.isFinite(lastHostMem.memAvailableBytes)) {
      families.push({
        name: "fusion_system_host_mem_available_bytes",
        help: "OS-available memory in bytes at the last sampler tick (process.availableMemory with os.freemem fallback)",
        type: "gauge",
        samples: [{ value: lastHostMem.memAvailableBytes }],
      });
    }
    if (lastHostMem !== null && lastHostMem.swapFreeBytes !== null && Number.isFinite(lastHostMem.swapFreeBytes)) {
      families.push({
        name: "fusion_system_host_swap_free_bytes",
        help: "SwapFree in bytes at the last sampler tick, from /proc/meminfo; Linux-only, absent when not measured",
        type: "gauge",
        samples: [{ value: lastHostMem.swapFreeBytes }],
      });
    }
    if (lastHostMem !== null && lastHostMem.oomKills !== null && Number.isFinite(lastHostMem.oomKills)) {
      families.push({
        name: "fusion_system_host_oom_kill_total",
        help: "Cumulative kernel oom_kill counter from /proc/vmstat at the last sampler tick; a counter, never an attribution of a specific kill",
        type: "counter",
        samples: [{ value: lastHostMem.oomKills }],
      });
    }

    // ── Child-process spawn counters ───────────────────────────────────────
    families.push({
      name: "fusion_system_child_process_spawn_total",
      help: "Cumulative child_process spawn/fork/execFile/exec invocations since hook install",
      type: "counter",
      samples: [{ value: spawnCounts.total }],
    });
    const kindSamples = Object.entries(spawnCounts.byKind).map(([kind, count]) => ({
      labelValues: [kind],
      value: count,
    }));
    // Emit the per-kind family only when at least one kind has been observed, so
    // an empty spawn hook never produces an empty-samples family (malformed
    // output). The scalar total above is always present (0 before any spawn).
    if (kindSamples.length > 0) {
      families.push({
        name: "fusion_system_child_process_spawn_total_by_kind",
        help: "Cumulative child_process spawn/fork/execFile/exec invocations by kind",
        type: "counter",
        labels: [SPAWN_KIND_LABEL],
        samples: kindSamples,
      });
    }

    // ── Git subprocess gauge ───────────────────────────────────────────────
    families.push({
      name: "fusion_system_git_child_processes",
      help: "Live git child processes of the server process (single-level ps --ppid, best-effort)",
      type: "gauge",
      samples: [{ value: lastGitCount }],
    });

    /*
    FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
    RUFU-968 lane B: the supervised-child census families. Two DIFFERENT absences, documented as
    such in docs/diagnostics.md: the count family is registry-derived and its absence means the
    registry is momentarily empty, while the usage families are probe-derived and are OMITTED until
    a successful probe has produced them — absent means unmeasured, never zero. The label set is
    the CLOSED core kind vocabulary only: no pid, path, or command text ever reaches this body.
    The failure counter is a cumulative measurement (0 = no probe failure observed) and always
    renders, mirroring the spawn-total scalar precedent above.
    */
    const censusCountSamples = Object.entries(childCensus.liveCountByKind).map(([kind, count]) => ({
      labelValues: [kind],
      value: count,
    }));
    if (censusCountSamples.length > 0) {
      families.push({
        name: "fusion_system_supervised_child_processes",
        help: "Live supervised child processes by kind (superviseSpawn registry; absent when nothing is supervised)",
        type: "gauge",
        labels: [SPAWN_KIND_LABEL],
        samples: censusCountSamples,
      });
    }
    if (childCensus.hasSuccessfulSample) {
      const cpuSamples = Object.entries(childCensus.liveCpuSecondsByKind).map(([kind, seconds]) => ({
        labelValues: [kind],
        value: seconds,
      }));
      if (cpuSamples.length > 0) {
        families.push({
          name: "fusion_system_child_cpu_seconds",
          help: "CPU seconds consumed by live supervised children, aggregated by kind (last successful census probe)",
          type: "gauge",
          labels: [SPAWN_KIND_LABEL],
          samples: cpuSamples,
        });
      }
      const rssSamples = Object.entries(childCensus.liveRssBytesByKind).map(([kind, bytes]) => ({
        labelValues: [kind],
        value: bytes,
      }));
      if (rssSamples.length > 0) {
        families.push({
          name: "fusion_system_child_rss_bytes",
          help: "Resident memory bytes held by live supervised children, aggregated by kind (last successful census probe)",
          type: "gauge",
          labels: [SPAWN_KIND_LABEL],
          samples: rssSamples,
        });
      }
      const peakSamples = Object.entries(childCensus.peakCpuSecondsByKind).map(([kind, seconds]) => ({
        labelValues: [kind],
        value: seconds,
      }));
      if (peakSamples.length > 0) {
        families.push({
          name: "fusion_system_child_cpu_seconds_peak",
          help: "Retained high-water mark of per-kind live CPU seconds across successful census probes; survives a child exiting",
          type: "gauge",
          labels: [SPAWN_KIND_LABEL],
          samples: peakSamples,
        });
      }
    }
    families.push({
      name: "fusion_system_child_usage_probe_failures_total",
      help: "Cumulative supervised-child census probe failures (a failed probe changes no usage reading)",
      type: "counter",
      samples: [{ value: childCensus.probeFailureCount }],
    });

    return families;
  }

  return {
    latency: latencyState,
    spawnCounts,
    get spawnHookInstalled() {
      return spawnHookInstalled;
    },
    get started() {
      return started;
    },
    installSpawnHook,
    removeSpawnHook,
    recordRequest: (ms: number) => recordRequest(latencyState, ms, ringCap),
    sampleProcessAndGit,
    sampleChildCensus,
    start,
    stopTimers,
    buildSnapshot,
  };
}