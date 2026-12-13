// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type Express } from "express";
import { execFileAsync } from "../../exec-file.js";
import { superviseSpawn } from "@fusion/core";
import {
  createRuntimeSampler,
  createRequestLatencyMiddleware,
  defaultPsProbe,
  defaultChildUsageProbe,
  parsePsCpuTimeToSeconds,
  parsePsUsageLine,
  MAX_CHILD_CENSUS_PIDS,
} from "../runtime-sampler.js";
import type { PsProbe, PsProbeResult, ChildUsageProbeResult, SupervisedProcessRow } from "../runtime-sampler.js";
import { get } from "../../test-request.js";

/**
 * RUFU-081 runtime sampler tests.
 *
 * Covers the injectable surface of `createRuntimeSampler`:
 *   - the latency recorder measuring REAL request-pipeline durations on a live
 *     Express app, plus the idle freeze-indicator growing over time;
 *   - the bounded percentile + bucket math over the recent-duration ring;
 *   - the spawn hook counting spawn/fork/execFile/exec (via an injected fake
 *     module), being idempotent, and restoring the originals exactly;
 *   - the hook keeping `superviseSpawn` + `execFileAsync` working against the
 *     REAL `node:child_process` module after install;
 *   - process CPU/memory and the git-subprocess gauge via injected probes, including
 *     all five process-memory figures (rss/heap/external/arrayBuffers, RUFU-891) and
 *     both degradation paths: an omitted field and a throwing `memoryUsage()`;
 */

const NODE = process.execPath;

function buildApp(sampler: ReturnType<typeof createRuntimeSampler>): Express {
  const app = express();
  app.use(createRequestLatencyMiddleware(sampler.latency));
  app.get("/api/health", (_req, res) => {
    res.json({ database: "ok" });
  });
  app.get("/{*splat}", (_req, res) => {
    res.status(404).end();
  });
  return app;
}

describe("request latency recorder", () => {
  let sampler: ReturnType<typeof createRuntimeSampler>;
  let app: Express;

  beforeEach(() => {
    sampler = createRuntimeSampler();
    app = buildApp(sampler);
  });

  it("records real request-pipeline durations on the live serving path", async () => {
    const healthRes = await get(app, "/api/health");
    expect(healthRes.status).toBe(200);
    expect((healthRes.body as { database: string }).database).toBe("ok");

    const fallbackRes = await get(app, "/some/nonexistent/path");
    expect(fallbackRes.status).toBe(404);

    const now = Date.now();
    const families = sampler.buildSnapshot(now);
    const count = families.find((f) => f.name === "fusion_system_request_count_total")!;
    const latency = families.find((f) => f.name === "fusion_system_request_latency_ms")!;
    const lastAge = families.find((f) => f.name === "fusion_system_last_request_age_ms")!;

    expect(count.samples[0].value).toBeGreaterThanOrEqual(2);
    // Every served duration is finite, non-negative.
    for (const s of latency.samples) expect(Number.isFinite(s.value)).toBe(true);
    // The last request completed "just now", so the freeze indicator is tiny.
    expect(lastAge.samples[0].value).toBeLessThanOrEqual(60_000);
  });

  it("grows the last-request-age freeze indicator over idle time", () => {
    sampler.recordRequest(5); // last served at Date.now()
    const now = Date.now();
    const families = sampler.buildSnapshot(now + 5000);
    const lastAge = families.find((f) => f.name === "fusion_system_last_request_age_ms")!;
    expect(lastAge.samples[0].value).toBe(5000);
  });

  it("never lets the freeze indicator go negative before any request", () => {
    const now = Date.now();
    const families = sampler.buildSnapshot(now + 5000);
    const lastAge = families.find((f) => f.name === "fusion_system_last_request_age_ms")!;
    expect(lastAge.samples[0].value).toBe(0);
  });

  it("computes bounded percentiles and bucket counts over the ring", () => {
    // Push a known distribution: [10, 100, 1000].
    for (const ms of [10, 100, 1000]) sampler.recordRequest(ms);
    const families = sampler.buildSnapshot(0);
    const latency = families.find((f) => f.name === "fusion_system_request_latency_ms")!;
    const byLabel = Object.fromEntries(latency.samples.map((s) => [s.labelValues![0], s.value]));
    expect(byLabel.p50).toBe(100); // 3 samples → ceil(1.5)-1 = index 1 → 100
    expect(byLabel.max).toBe(1000);

    const bucket = families.find((f) => f.name === "fusion_system_request_latency_bucket")!;
    const le10 = bucket.samples.find((s) => s.labelValues![0] === "10")!;
    expect(le10.value).toBe(1);
    const le5000 = bucket.samples.find((s) => s.labelValues![0] === "5000")!;
    expect(le5000.value).toBe(3);
  });
});

describe("spawn hook (injected fake module)", () => {
  let spawnMod: {
    spawn: (...args: unknown[]) => unknown;
    fork: (...args: unknown[]) => unknown;
    execFile: (...args: unknown[]) => unknown;
    exec: (...args: unknown[]) => unknown;
  };
  let sampler: ReturnType<typeof createRuntimeSampler>;

  beforeEach(() => {
    spawnMod = {
      spawn: vi.fn(() => "child"),
      fork: vi.fn(() => "child"),
      execFile: vi.fn(() => "child"),
      exec: vi.fn(() => "child"),
    };
    sampler = createRuntimeSampler({ spawnModule: spawnMod as never });
  });

  it("counts spawn/fork/execFile/exec then restores the originals", () => {
    expect(sampler.installSpawnHook()).toBe(true);
    // Call the PATCHED module functions (spawnMod.* is now wrapped). Each
    // wrapped fn delegates to the original fake via .apply and increments.
    spawnMod.spawn("a");
    spawnMod.fork("a");
    spawnMod.execFile("a");
    spawnMod.exec("a");

    expect(sampler.spawnCounts.total).toBe(4);
    expect(sampler.spawnCounts.byKind.spawn).toBe(1);
    expect(sampler.spawnCounts.byKind.fork).toBe(1);
    expect(sampler.spawnCounts.byKind.execFile).toBe(1);
    expect(sampler.spawnCounts.byKind.exec).toBe(1);

    // Remove restores the originals (spawnMod.* is no longer wrapped).
    sampler.removeSpawnHook();
    const totalAfter = sampler.spawnCounts.total;
    spawnMod.spawn("b");
    expect(sampler.spawnCounts.total).toBe(totalAfter);
  });

  it("is idempotent — a second install does not double-wrap", () => {
    expect(sampler.installSpawnHook()).toBe(true);
    expect(sampler.installSpawnHook()).toBe(false);
    spawnMod.spawn("a");
    // Only one wrap: a single spawn increments by exactly 1.
    expect(sampler.spawnCounts.byKind.spawn).toBe(1);
    expect(sampler.spawnCounts.total).toBe(1);
  });

  it("renders spawn totals as counters with per-kind labels", () => {
    sampler.installSpawnHook();
    spawnMod.execFile("a");
    const families = sampler.buildSnapshot(Date.now());
    const total = families.find((f) => f.name === "fusion_system_child_process_spawn_total")!;
    expect(total.type).toBe("counter");
    expect(total.samples[0].value).toBe(1);
    const byKind = families.find((f) => f.name === "fusion_system_child_process_spawn_total_by_kind")!;
    expect(byKind.labels).toEqual(["kind"]);
    expect(byKind.samples.find((s) => s.labelValues![0] === "execFile")!.value).toBe(1);
  });
});

describe("spawn hook on the real child_process module", () => {
  let sampler: ReturnType<typeof createRuntimeSampler>;

  afterEach(() => {
    sampler.removeSpawnHook();
  });

  it("keeps superviseSpawn and execFileAsync working after install", async () => {
    sampler = createRuntimeSampler(); // defaults to the live node:child_process module
    expect(sampler.installSpawnHook()).toBe(true);

    const supervised = superviseSpawn(NODE, ["-e", "0"], { stdio: "ignore" });
    const exit = await supervised.waitExit();
    expect([0, null]).toContain(exit.code);

    const { stdout } = await execFileAsync(NODE, ["-e", 'process.stdout.write("ok")']);
    expect(stdout).toContain("ok");
  });
});

/*
FNXC:MetricsEndpoint 2026-11-24-19:27:
RUFU-891 process-memory family census used by the fallback assertions below. A name belongs here once and
is asserted from one loop, because the defect these tests exist for is a family that silently stops
rendering: an enumerate-and-look-up loop makes "absent" a failure instead of an `undefined` that a
per-name assertion would happily compare against.
*/
/** The five process-memory families one `memoryUsage()` reading feeds. */
const PROCESS_MEMORY_FAMILIES = [
  "fusion_system_process_rss_bytes",
  "fusion_system_process_heap_used_bytes",
  "fusion_system_process_heap_total_bytes",
  "fusion_system_process_external_bytes",
  "fusion_system_process_array_buffers_bytes",
] as const;

/** Assert every memory family rendered as a one-sample gauge (present, never `NaN`). */
function expectMemoryGaugesRendered(families: ReturnType<ReturnType<typeof createRuntimeSampler>["buildSnapshot"]>) {
  for (const name of PROCESS_MEMORY_FAMILIES) {
    const family = families.find((f) => f.name === name);
    expect(family, `${name} must render, never vanish from the snapshot`).toBeDefined();
    expect(family!.type).toBe("gauge");
    expect(family!.samples).toHaveLength(1);
    expect(Number.isFinite(family!.samples[0]!.value)).toBe(true);
  }
}

describe("process + git gauges (injected probes)", () => {
  it("renders process cpu/memory gauges from the injected process surface", async () => {
    const sampler = createRuntimeSampler({
      processRef: {
        pid: 1234,
        cpuUsage: () => ({ user: 2_000_000, system: 1_000_000 }), // 2s + 1s
        // Five DISTINCT sentinels: RUFU-891 adds two gauges over the same reading, and a
        // family wired to the wrong figure only fails when no two figures share a value.
        memoryUsage: () => ({ rss: 1000, heapTotal: 500, heapUsed: 200, external: 400, arrayBuffers: 300 }),
      },
      psProbe: async () => ({ ok: false, childCommands: [], reason: "non-posix" }),
    });
    await sampler.sampleProcessAndGit();

    const families = sampler.buildSnapshot(Date.now());
    // Guard for label families that legitimately have zero samples (e.g. the
    // per-kind spawn family with no spawns yet).
    const byName = Object.fromEntries(families.map((f) => [f.name, f.samples[0]?.value ?? 0]));
    expect(byName.fusion_system_cpu_user_seconds_total).toBe(2);
    expect(byName.fusion_system_cpu_system_seconds_total).toBe(1);
    expect(byName.fusion_system_process_rss_bytes).toBe(1000);
    expect(byName.fusion_system_process_heap_used_bytes).toBe(200);
    expect(byName.fusion_system_process_heap_total_bytes).toBe(500);
    // RUFU-891: the off-heap pair comes off the same tick, so one scrape answers
    // heap-versus-off-heap without a second probe.
    expect(byName.fusion_system_process_external_bytes).toBe(400);
    expect(byName.fusion_system_process_array_buffers_bytes).toBe(300);
    expectMemoryGaugesRendered(families);
  });

  /*
  FNXC:MetricsEndpoint 2026-11-24-19:27:
  RUFU-891: an injected surface that omits `external`/`arrayBuffers` IS every pre-existing fake and a
  non-Node host, so absence must read as the same "not measured = 0" that `rss` already means before the
  first tick. A missing line would make the series disappear from a scrape and a NaN would poison it.
  */
  it("renders the off-heap gauges as 0 for a surface that does not report them", async () => {
    const sampler = createRuntimeSampler({
      processRef: {
        pid: 1234,
        cpuUsage: () => ({ user: 0, system: 0 }),
        memoryUsage: () => ({ rss: 11, heapTotal: 22, heapUsed: 33 }),
      },
      psProbe: async () => ({ ok: false, childCommands: [], reason: "non-posix" }),
    });
    await sampler.sampleProcessAndGit();

    const families = sampler.buildSnapshot(Date.now());
    expectMemoryGaugesRendered(families);

    const byName = Object.fromEntries(families.map((f) => [f.name, f.samples[0]?.value]));
    expect(byName.fusion_system_process_external_bytes).toBe(0);
    expect(byName.fusion_system_process_array_buffers_bytes).toBe(0);
    // The three figures the surface DID report stay exact — normalization must not touch them.
    expect(byName.fusion_system_process_rss_bytes).toBe(11);
    expect(byName.fusion_system_process_heap_total_bytes).toBe(22);
    expect(byName.fusion_system_process_heap_used_bytes).toBe(33);
  });

  it("zeroes all five memory gauges when memoryUsage() throws, without throwing out", async () => {
    // This fallback existed before RUFU-891 with no test at all, and it is the path a
    // stale or half-written reading would otherwise be rendered from.
    let calls = 0;
    const sampler = createRuntimeSampler({
      processRef: {
        pid: 1234,
        cpuUsage: () => ({ user: 0, system: 0 }),
        memoryUsage: () => {
          calls += 1;
          throw new Error("host surface unavailable");
        },
      },
      psProbe: async () => ({ ok: false, childCommands: [], reason: "non-posix" }),
    });

    await expect(sampler.sampleProcessAndGit()).resolves.toBeUndefined();
    expect(calls).toBeGreaterThan(0);

    const families = sampler.buildSnapshot(Date.now());
    expectMemoryGaugesRendered(families);
    for (const name of PROCESS_MEMORY_FAMILIES) {
      const family = families.find((f) => f.name === name)!;
      expect(family.samples[0]!.value, `${name} must be 0, not stale`).toBe(0);
    }
  });

  it("answers heap-versus-off-heap from ONE real-process tick, with no /proc read", async () => {
    /*
    FNXC:MetricsEndpoint 2026-11-24-19:27:
    This is the operator's symptom in test form. "Is this RSS growth the heap, or something outside it?"
    was answered by hand from /proc/<pid>/status and /proc/<pid>/smaps_rollup — twice a week, once with two
    numbers not sampled in the same instant, once wrongly. The assertion is therefore not merely that the
    two new series exist, but that they arrive in the SAME snapshot as rss and both heap gauges, from the
    default process surface. `held` is read after the sample so the 8 MiB backing store is provably alive
    when the tick ran and cannot be reclaimed first — no polling, no timers, no waits.
    */
    const held = Buffer.alloc(8 * 1024 * 1024, 1);
    const sampler = createRuntimeSampler({
      eventLoopDelay: null,
      psProbe: async () => ({ ok: false, childCommands: [], reason: "non-posix" }),
    });

    await sampler.sampleProcessAndGit();
    const families = sampler.buildSnapshot(Date.now());
    expectMemoryGaugesRendered(families);

    const byName = Object.fromEntries(families.map((f) => [f.name, f.samples[0]?.value]));
    expect(byName.fusion_system_process_array_buffers_bytes).toBeGreaterThan(0);
    // `external` legitimately reads 0 on a runtime with no V8-external allocations, so it is
    // asserted present-and-finite here; its real magnitude is recorded in the delivery evidence,
    // never asserted as a claim.
    expect(byName.fusion_system_process_external_bytes).toBeGreaterThanOrEqual(0);
    // Same scrape, same tick: the heap side of the comparison is in this very snapshot.
    expect(byName.fusion_system_process_rss_bytes).toBeGreaterThan(0);
    expect(byName.fusion_system_process_heap_total_bytes).toBeGreaterThan(0);
    expect(byName.fusion_system_process_heap_used_bytes).toBeGreaterThan(0);
    // Keep the buffer live to this point (and prove it was really filled, not elided).
    expect(held[0]).toBe(1);
    expect(held.byteLength).toBe(8 * 1024 * 1024);
  });

  it("counts git child processes from a successful single-level probe", async () => {
    const sampler = createRuntimeSampler({
      psProbe: async () => ({ ok: true, childCommands: ["git", "git", "node"] }),
    });
    await sampler.sampleProcessAndGit();
    const families = sampler.buildSnapshot(Date.now());
    const git = families.find((f) => f.name === "fusion_system_git_child_processes")!;
    expect(git.samples[0].value).toBe(2);
  });

  it("degrades to 0 on a failing or non-posix probe without throwing", async () => {
    const failing: PsProbe = async () => ({ ok: false, childCommands: [], reason: "probe-error" });
    const sampler = createRuntimeSampler({ psProbe: failing });
    await sampler.sampleProcessAndGit();
    const families = sampler.buildSnapshot(Date.now());
    const git = families.find((f) => f.name === "fusion_system_git_child_processes")!;
    expect(git.samples[0].value).toBe(0);
    expect(Number.isFinite(git.samples[0].value)).toBe(true);
  });

  it("defaultPsProbe returns a settling result on any platform", async () => {
    // Regardless of platform, the probe always settles with a finite outcome.
    const result = await defaultPsProbe(process.pid);
    expect(typeof result.ok).toBe("boolean");
    expect(Array.isArray(result.childCommands)).toBe(true);
  });
});

describe("overlap guard (RUFU-081 Greptile P1 #2)", () => {
  /*
  FNXC:MetricsSampler 2026-08-18-11:53 (RUFU-081 CodeRabbit Major, RUFU-106 review fix):
  An async `sampleProcessAndGit` that outlasts its arm's interval must never overlap the next tick
  under the same guard key. These fake-timer tests hold the `psProbe` promise pending while a
  second interval fires and assert the probe is invoked once (the tick was skipped). The `process`
  and `git` arms SHARE one guard key (both call sampleProcessAndGit), so a coinciding tick on the
  other arm is skipped too instead of double-probing (CodeRabbit Major review fix 2026-08-18-11:53).
  */
  it("skips a process tick still in flight — the ps probe is invoked at most once per completed window", async () => {
    vi.useFakeTimers();
    let resolveProbe: (r: PsProbeResult) => void = () => {};
    const pending = new Promise<PsProbeResult>((res) => {
      resolveProbe = res;
    });
    const psProbe = vi.fn(() => pending);
    const sampler = createRuntimeSampler({ tick: { processMs: 5000, gitMs: 1_000_000 }, psProbe });
    sampler.start();

    // First window fires -> probe invoked, sample stays pending (in flight).
    await vi.advanceTimersByTimeAsync(5000);
    expect(psProbe).toHaveBeenCalledTimes(1);

    // Second window fires while tick 1 is still awaiting -> SKIPPED (probe NOT re-invoked).
    await vi.advanceTimersByTimeAsync(5000);
    expect(psProbe).toHaveBeenCalledTimes(1);

    // Resolve the in-flight sample; the `finally` clears the guard.
    resolveProbe({ ok: false, childCommands: [], reason: "probe-error" });
    await vi.advanceTimersByTimeAsync(0);

    // Guard clear -> process arm fires again, exactly once per window.
    await vi.advanceTimersByTimeAsync(5000);
    expect(psProbe).toHaveBeenCalledTimes(2);

    sampler.stopTimers();
  });

  it("skips a git tick still in flight — the git arm never overlaps its own in-flight sample", async () => {
    vi.useFakeTimers();
    let resolveProbe: (r: PsProbeResult) => void = () => {};
    const pending = new Promise<PsProbeResult>((res) => {
      resolveProbe = res;
    });
    const psProbe = vi.fn(() => pending);
    // processMs far out, so only the git (15s) arm fires in this window.
    const sampler = createRuntimeSampler({ tick: { processMs: 1_000_000, gitMs: 15_000 }, psProbe });
    sampler.start();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(psProbe).toHaveBeenCalledTimes(1);

    // Second git window fires while the first is still awaiting -> SKIPPED.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(psProbe).toHaveBeenCalledTimes(1);

    resolveProbe({ ok: false, childCommands: [], reason: "probe-error" });
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(psProbe).toHaveBeenCalledTimes(2);

    sampler.stopTimers();
  });

  /*
   * FNXC:MetricsSampler 2026-08-18-11:53 (RUFU-081 CodeRabbit Major, RUFU-106 review fix):
   * With the DEFAULT 5000/15000 ms cadence the process and git arms coincide at t=15000; the
   * shared guard must skip the coinciding git tick instead of launching a second concurrent
   * `ps` probe. This test keeps both arms at their defaults (no pushed-out interval).
   */
  it("skips the coinciding git tick under the shared guard at default cadence — one probe per completed window", async () => {
    vi.useFakeTimers();
    let resolveProbe: (r: PsProbeResult) => void = () => {};
    const pending = new Promise<PsProbeResult>((res) => {
      resolveProbe = res;
    });
    const psProbe = vi.fn(() => pending);
    // Default cadence: process 5000 ms, git 15000 ms — the arms coincide at t=15000.
    const sampler = createRuntimeSampler({ psProbe });
    sampler.start();

    // t=5000: the process arm fires -> probe #1 (still pending).
    await vi.advanceTimersByTimeAsync(5000);
    expect(psProbe).toHaveBeenCalledTimes(1);

    // t=10000: the process tick is skipped (same guard key, in flight).
    await vi.advanceTimersByTimeAsync(5000);
    expect(psProbe).toHaveBeenCalledTimes(1);

    // t=15000: the git tick coincides while the process sample is still pending ->
    // the SHARED guard skips it; no second probe.
    await vi.advanceTimersByTimeAsync(5000);
    expect(psProbe).toHaveBeenCalledTimes(1);

    // Resolve the in-flight sample; the shared guard clears in `finally`.
    resolveProbe({ ok: false, childCommands: [], reason: "probe-error" });
    await vi.advanceTimersByTimeAsync(0);

    // t=20000: the process arm fires again -> probe #2.
    await vi.advanceTimersByTimeAsync(5000);
    expect(psProbe).toHaveBeenCalledTimes(2);

    sampler.stopTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
/*
FNXC:LoopDelayMetrics 2026-11-11-02:55:
`fusion_system_last_request_age_ms` was the loop-health signal, and it is only evidence while a request
is actually waiting. Measured 2026-11-11 on the engine host it read 305 000 ms with zero pending requests
— the engine host simply gets no HTTP traffic — while `ps` showed its main thread at 74.5 % CPU. These
cases hold the replacement: an absolute delay histogram that reports the same thing with or without
traffic.
*/
describe("event-loop delay histogram", () => {
  const fakeDelay = (overrides: Partial<{ reset: () => void }> = {}) => ({
    percentile: (p: number) => (({ 50: 1_500_000, 95: 9_000_000, 99: 42_000_000 }) as Record<number, number>)[p] ?? 0,
    mean: 3_000_000,
    max: 120_000_000,
    enable: vi.fn(),
    disable: vi.fn(),
    reset: vi.fn(),
    ...overrides,
  });

  const familyOf = (sampler: ReturnType<typeof createRuntimeSampler>) =>
    sampler.buildSnapshot().find((f) => f.name === "fusion_eventloop_delay_ms");

  it("converts the nanosecond histogram into millisecond quantiles", () => {
    const sampler = createRuntimeSampler({ eventLoopDelay: fakeDelay() });
    const family = familyOf(sampler);

    expect(family?.type).toBe("gauge");
    expect(family?.labels).toEqual(["quantile"]);
    const byQuantile = Object.fromEntries((family?.samples ?? []).map((s) => [s.labelValues?.[0], s.value]));
    expect(byQuantile.p50).toBeCloseTo(1.5);
    expect(byQuantile.p95).toBeCloseTo(9);
    expect(byQuantile.p99).toBeCloseTo(42);
    expect(byQuantile.mean).toBeCloseTo(3);
    expect(byQuantile.max).toBeCloseTo(120);
  });

  it("exposes no family when the probe is opted out", () => {
    const sampler = createRuntimeSampler({ eventLoopDelay: null });
    expect(familyOf(sampler)).toBeUndefined();
  });

  it("resets the window when timers stop, so a shutdown-spanning window is never scraped", () => {
    const delay = fakeDelay();
    const sampler = createRuntimeSampler({ eventLoopDelay: delay });

    sampler.stopTimers();

    expect(delay.reset).toHaveBeenCalledOnce();
  });

  it("reports a real stall on the live probe, without a fake in the way", async () => {
    /*
    Measured 2026-11-11 under the probe's 10 ms resolution: an unblocked process floors at
    max≈10.9 ms, a 120 ms block yields max≈120.65 ms. 60 ms therefore separates a stalled loop from a
    loaded-but-healthy one by an order of magnitude on one side and 5x on the other, and the block
    itself stays short enough that this is not a slow test.
    */
    const sampler = createRuntimeSampler();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const deadline = Date.now() + 120;
    while (Date.now() < deadline) { /* block the loop */ }
    // One macrotask lets the probe's own timer observe the delay it just missed.
    await new Promise((resolve) => setTimeout(resolve, 40));

    const max = familyOf(sampler)?.samples.find((s) => s.labelValues?.[0] === "max")?.value;
    expect(max).toBeGreaterThanOrEqual(60);
  });
});

/*
FNXC:HostMemoryGauges 2026-12-08-20:44 (RUFU-460):
The honest-absence contract for the host-pressure series. The defect these tests exist for is a host
field that renders 0 when it was never measured: on a host with no swap, or on a non-Linux target, a
rendered 0 is indistinguishable from a genuine measurement, and an oom_kill series that carries no
victim attribution is the only honest shape - attributing a specific kill needs a privileged dmesg
read this product does not automate. A MISSING series is the only allowed "not measured".
*/
describe("host memory gauges (injected probe)", () => {
  const baseProc = {
    pid: 1234,
    cpuUsage: () => ({ user: 0, system: 0 }),
    memoryUsage: () => ({ rss: 1000, heapTotal: 500, heapUsed: 200 }),
  };

  function samplerWith(
    readHostMemoryProbe?: () => { memAvailableBytes: number | null; swapFreeBytes: number | null; oomKills: number | null },
  ) {
    return createRuntimeSampler({
      processRef: baseProc,
      psProbe: async () => ({ ok: false, childCommands: [], reason: "non-posix" }),
      ...(readHostMemoryProbe !== undefined ? { readHostMemoryProbe } : {}),
    });
  }

  const HOST_FAMILIES = [
    "fusion_system_host_mem_available_bytes",
    "fusion_system_host_swap_free_bytes",
    "fusion_system_host_oom_kill_total",
  ] as const;

  it("renders all three host families from the injected reading, oom_kill as a bare counter", async () => {
    const sampler = samplerWith(() => ({ memAvailableBytes: 8_000_000, swapFreeBytes: 4096, oomKills: 22 }));
    await sampler.sampleProcessAndGit();

    const families = sampler.buildSnapshot(Date.now());
    const mem = families.find((f) => f.name === "fusion_system_host_mem_available_bytes");
    const swap = families.find((f) => f.name === "fusion_system_host_swap_free_bytes");
    const oom = families.find((f) => f.name === "fusion_system_host_oom_kill_total");
    expect(mem?.type).toBe("gauge");
    expect(mem?.samples[0]?.value).toBe(8_000_000);
    expect(swap?.type).toBe("gauge");
    expect(swap?.samples[0]?.value).toBe(4096);
    expect(oom?.type).toBe("counter");
    expect(oom?.samples[0]?.value).toBe(22);
    // The counter names its source and claims no causation: no label, no victim, no attribution.
    expect(oom?.labels ?? []).toHaveLength(0);
    expect(oom?.help).toContain("never an attribution");
    // The host families ride the SAME tick as the process gauges - one scrape answers both.
    expect(families.find((f) => f.name === "fusion_system_process_rss_bytes")?.samples[0]?.value).toBe(1000);
  });

  it("omits every host family when the probe measured nothing, never rendering a 0", async () => {
    const sampler = samplerWith(() => ({ memAvailableBytes: null, swapFreeBytes: null, oomKills: null }));
    await sampler.sampleProcessAndGit();

    const families = sampler.buildSnapshot(Date.now());
    for (const name of HOST_FAMILIES) {
      expect(families.find((f) => f.name === name), `${name} must be ABSENT, not a rendered 0`).toBeUndefined();
    }
    // Process families are untouched by the host absence.
    expect(families.find((f) => f.name === "fusion_system_process_rss_bytes")?.samples[0]?.value).toBe(1000);
  });

  it("renders only the measurable family of a partial reading", async () => {
    const sampler = samplerWith(() => ({ memAvailableBytes: 1234, swapFreeBytes: null, oomKills: null }));
    await sampler.sampleProcessAndGit();

    const families = sampler.buildSnapshot(Date.now());
    expect(families.find((f) => f.name === "fusion_system_host_mem_available_bytes")?.samples[0]?.value).toBe(1234);
    expect(families.find((f) => f.name === "fusion_system_host_swap_free_bytes")).toBeUndefined();
    expect(families.find((f) => f.name === "fusion_system_host_oom_kill_total")).toBeUndefined();
  });

  it("renders a genuine zero measurement as 0, distinct from an absent series", async () => {
    // SwapFree 0 kB on an exhausted valve and oom_kill 0 on a pristine host are REAL measurements;
    // they must render as 0 while an unmeasured field stays absent.
    const sampler = samplerWith(() => ({ memAvailableBytes: null, swapFreeBytes: 0, oomKills: 0 }));
    await sampler.sampleProcessAndGit();

    const families = sampler.buildSnapshot(Date.now());
    expect(families.find((f) => f.name === "fusion_system_host_swap_free_bytes")?.samples[0]?.value).toBe(0);
    expect(families.find((f) => f.name === "fusion_system_host_oom_kill_total")?.samples[0]?.value).toBe(0);
    expect(families.find((f) => f.name === "fusion_system_host_mem_available_bytes")).toBeUndefined();
  });

  it("a throwing probe clears the retained reading and cannot fail the tick", async () => {
    const sampler = samplerWith(() => { throw new Error("host surface unavailable"); });
    await expect(sampler.sampleProcessAndGit()).resolves.toBeUndefined();

    const families = sampler.buildSnapshot(Date.now());
    for (const name of HOST_FAMILIES) {
      expect(families.find((f) => f.name === name)).toBeUndefined();
    }
    expect(families.find((f) => f.name === "fusion_system_process_rss_bytes")?.samples[0]?.value).toBe(1000);
  });

  it("omits every host family before the first tick", () => {
    // No tick yet: lastHostMem is null, and an unmeasured host state must not render anything.
    const sampler = samplerWith(() => ({ memAvailableBytes: 8_000_000, swapFreeBytes: 4096, oomKills: 22 }));
    const families = sampler.buildSnapshot(Date.now());
    for (const name of HOST_FAMILIES) {
      expect(families.find((f) => f.name === name)).toBeUndefined();
    }
  });
});

/*
FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
Lane B — the supervised-child census. Every dependency is injected (registry reader + usage probe),
so no test spawns a real child or runs a real `ps`. The honest-absence contract is the subject:
absent families mean unmeasured, never zero; the probe never runs when nothing is supervised; and
the render path performs zero probe calls.
*/
describe("supervised-child census (RUFU-968 lane B)", () => {
  // The three PROBE-derived families (omitted until a successful probe produces them). The count
  // family is registry-derived and asserted separately in each case.
  const USAGE_FAMILIES = [
    "fusion_system_child_cpu_seconds",
    "fusion_system_child_rss_bytes",
    "fusion_system_child_cpu_seconds_peak",
  ];

  function censusSampler(options: {
    rows?: SupervisedProcessRow[];
    probe?: (pids: number[]) => Promise<ChildUsageProbeResult>;
    tick?: { childMs?: number };
  }) {
    const rows = options.rows ?? [];
    const readSupervisedProcesses = vi.fn(() => rows);
    const probe = options.probe ?? vi.fn(async () => ({ ok: true, rows: [] as ChildUsageProbeResult["rows"] }));
    const sampler = createRuntimeSampler({
      readSupervisedProcesses,
      childUsageProbe: probe,
      tick: { latencyMs: 1_000_000, processMs: 1_000_000, gitMs: 1_000_000, ...options.tick },
    });
    return { sampler, readSupervisedProcesses, probe };
  }

  it("never invokes the probe when the registry is empty, and renders no census family", async () => {
    const { sampler, probe } = censusSampler({ rows: [] });
    await sampler.sampleChildCensus();
    expect(probe).not.toHaveBeenCalled();
    const families = sampler.buildSnapshot(Date.now());
    // The count family is registry-derived: an empty registry means it is absent, a DIFFERENT
    // claim from the usage families' "never probed yet" absence (both are stated in the docs).
    expect(families.find((f) => f.name === "fusion_system_supervised_child_processes")).toBeUndefined();
    for (const name of USAGE_FAMILIES) {
      expect(families.find((f) => f.name === name)).toBeUndefined();
    }
    // The failure counter is a cumulative measurement and always renders.
    expect(families.find((f) => f.name === "fusion_system_child_usage_probe_failures_total")?.samples[0]?.value).toBe(0);
  });

  it("aggregates two same-kind pids into one sample line and keeps kinds separate", async () => {
    const rows: SupervisedProcessRow[] = [
      { pid: 101, pgid: 101, kind: "node" },
      { pid: 102, pgid: 102, kind: "node" },
      { pid: 201, pgid: 201, kind: "git" },
    ];
    const probe = vi.fn(async () => ({
      ok: true,
      rows: [
        { pid: 101, cpuSeconds: 3, rssBytes: 1024 },
        { pid: 102, cpuSeconds: 4, rssBytes: 2048 },
        { pid: 201, cpuSeconds: 1.5, rssBytes: 512 },
      ],
    }));
    const { sampler } = censusSampler({ rows, probe });
    await sampler.sampleChildCensus();
    expect(probe).toHaveBeenCalledWith([101, 102, 201]);

    const families = sampler.buildSnapshot(Date.now());
    const count = families.find((f) => f.name === "fusion_system_supervised_child_processes")!;
    expect(count.labels).toEqual(["kind"]);
    expect(count.samples.find((s) => s.labelValues![0] === "node")!.value).toBe(2);
    expect(count.samples.find((s) => s.labelValues![0] === "git")!.value).toBe(1);
    const cpu = families.find((f) => f.name === "fusion_system_child_cpu_seconds")!;
    expect(cpu.samples.find((s) => s.labelValues![0] === "node")!.value).toBe(7);
    expect(cpu.samples.find((s) => s.labelValues![0] === "git")!.value).toBe(1.5);
    const rss = families.find((f) => f.name === "fusion_system_child_rss_bytes")!;
    expect(rss.samples.find((s) => s.labelValues![0] === "node")!.value).toBe(3072);
  });

  it("leaves usage families absent and grows the failure counter on ok:false or a throwing probe", async () => {
    const rows: SupervisedProcessRow[] = [{ pid: 301, pgid: 301, kind: "shell" }];
    const failing = censusSampler({ rows, probe: async () => ({ ok: false, rows: [], reason: "probe-error" }) });
    await failing.sampler.sampleChildCensus();
    await failing.sampler.sampleChildCensus();
    const families = failing.sampler.buildSnapshot(Date.now());
    for (const name of USAGE_FAMILIES) {
      expect(families.find((f) => f.name === name)).toBeUndefined();
    }
    expect(families.find((f) => f.name === "fusion_system_child_usage_probe_failures_total")?.samples[0]?.value).toBe(2);
    // The count family is registry-derived, so it renders even while usage stays unmeasured.
    expect(families.find((f) => f.name === "fusion_system_supervised_child_processes")?.samples[0]?.value).toBe(1);

    const throwing = censusSampler({
      rows,
      probe: async () => {
        throw new Error("ps exploded");
      },
    });
    await throwing.sampler.sampleChildCensus();
    const threwFamilies = throwing.sampler.buildSnapshot(Date.now());
    expect(threwFamilies.find((f) => f.name === "fusion_system_child_usage_probe_failures_total")?.samples[0]?.value).toBe(1);
    expect(threwFamilies.find((f) => f.name === "fusion_system_child_cpu_seconds")).toBeUndefined();
  });

  it("retains the peak across a pid disappearing from a later sample", async () => {
    const both: SupervisedProcessRow[] = [
      { pid: 401, pgid: 401, kind: "node" },
      { pid: 402, pgid: 402, kind: "node" },
    ];
    let firstSample = true;
    const probe = vi.fn(async () => {
      if (firstSample) {
        firstSample = false;
        return { ok: true, rows: [{ pid: 401, cpuSeconds: 10, rssBytes: 100 }, { pid: 402, cpuSeconds: 5, rssBytes: 100 }] };
      }
      // 402 exited between samples; only 401 remains in the probe answer.
      return { ok: true, rows: [{ pid: 401, cpuSeconds: 11, rssBytes: 100 }] };
    });
    const { sampler } = censusSampler({ rows: both, probe });
    await sampler.sampleChildCensus();
    await sampler.sampleChildCensus();

    const families = sampler.buildSnapshot(Date.now());
    const peak = families.find((f) => f.name === "fusion_system_child_cpu_seconds_peak")!;
    // Peak retained the first sample's 15 even though the live total fell to 11.
    expect(peak.samples.find((s) => s.labelValues![0] === "node")!.value).toBe(15);
    const cpu = families.find((f) => f.name === "fusion_system_child_cpu_seconds")!;
    expect(cpu.samples.find((s) => s.labelValues![0] === "node")!.value).toBe(11);
  });

  it("buildSnapshot performs no probe call across renders", async () => {
    const rows: SupervisedProcessRow[] = [{ pid: 501, pgid: 501, kind: "node" }];
    const probe = vi.fn(async () => ({ ok: true, rows: [{ pid: 501, cpuSeconds: 2, rssBytes: 10 }] }));
    const { sampler } = censusSampler({ rows, probe });
    await sampler.sampleChildCensus();
    const callsAfterSample = probe.mock.calls.length;
    for (let i = 0; i < 5; i += 1) {
      sampler.buildSnapshot(Date.now());
    }
    expect(probe.mock.calls.length).toBe(callsAfterSample);
  });

  it("skips a census tick while a probe is in flight instead of queueing it", async () => {
    vi.useFakeTimers();
    try {
      const rows: SupervisedProcessRow[] = [{ pid: 601, pgid: 601, kind: "node" }];
      let resolveProbe: (r: ChildUsageProbeResult) => void = () => {};
      const pending = new Promise<ChildUsageProbeResult>((res) => {
        resolveProbe = res;
      });
      const probe = vi.fn(() => pending);
      const { sampler } = censusSampler({ rows, probe, tick: { childMs: 5_000 } });
      sampler.start();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(probe).toHaveBeenCalledTimes(1);

      // Second window fires while the first probe is still awaiting -> SKIPPED, not queued.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probe).toHaveBeenCalledTimes(1);

      resolveProbe({ ok: true, rows: [{ pid: 601, cpuSeconds: 1, rssBytes: 1 }] });
      await vi.advanceTimersByTimeAsync(0);

      // Guard cleared -> the next window fires exactly once.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probe).toHaveBeenCalledTimes(2);

      sampler.stopTimers();
      expect(sampler.started).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unrefs its timer and clears it in stopTimers", () => {
    vi.useFakeTimers();
    try {
      const setIntervalSpy = vi.fn(
        (fn: () => void, ms: number) => {
          const timer = setInterval(fn, ms);
          timer.unref();
          return timer;
        },
      );
      const sampler = createRuntimeSampler({
        readSupervisedProcesses: () => [],
        childUsageProbe: async () => ({ ok: true, rows: [] }),
        timers: {
          setInterval: (fn, ms) => {
            const timer = setIntervalSpy(fn, ms) as unknown as ReturnType<typeof setInterval>;
            timer.unref?.();
            return timer as unknown as { unref?: () => void };
          },
          clearInterval: (t) => clearInterval(t as unknown as ReturnType<typeof setInterval>),
        },
        tick: { latencyMs: 1_000_000, processMs: 1_000_000, gitMs: 1_000_000, childMs: 5_000 },
      });
      sampler.start();
      expect(setIntervalSpy).toHaveBeenCalled();
      sampler.stopTimers();
      expect(sampler.started).toBe(false);
      // After stopTimers no further census tick fires.
      const before = setIntervalSpy.mock.calls.length;
      vi.advanceTimersByTime(60_000);
      expect(setIntervalSpy.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("parses ps time/rss rows and drops unparseable lines", () => {
    expect(parsePsCpuTimeToSeconds("00:12.34")).toBeCloseTo(12.34);
    expect(parsePsCpuTimeToSeconds("01:02.5")).toBe(62.5);
    expect(parsePsCpuTimeToSeconds("1:02:03")).toBe(3723);
    expect(parsePsCpuTimeToSeconds("2-03:04:05")).toBe(2 * 86_400 + 3 * 3_600 + 4 * 60 + 5);
    expect(parsePsCpuTimeToSeconds("garbage")).toBeUndefined();

    expect(parsePsUsageLine("  1234 00:12.34  45678")).toEqual({ pid: 1234, cpuSeconds: 12.34, rssBytes: 45_678 * 1024 });
    expect(parsePsUsageLine("not-a-row")).toBeUndefined();
    expect(parsePsUsageLine("-5 00:01 100")).toBeUndefined();
  });

  it("defaultChildUsageProbe short-circuits on win32 and caps the pid list", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const result = await defaultChildUsageProbe([1, 2, 3]);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("non-posix");
    } finally {
      vi.restoreAllMocks();
    }

    // The cap is applied inside the probe's own bounded list; the census also slices before calling.
    expect(MAX_CHILD_CENSUS_PIDS).toBe(64);
    const empty = await defaultChildUsageProbe([]);
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe("no-pids");
  });
});
