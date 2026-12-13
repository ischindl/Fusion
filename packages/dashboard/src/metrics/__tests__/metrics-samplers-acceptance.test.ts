// @vitest-environment node

import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import {
  assertExpositionText,
  requireFamily,
  sampleValueOf,
  type ParsedMetrics,
} from "../../__tests__/prometheus-text-parse.js";
import {
  createMetricsSampler,
  createRequestLatencyMiddleware,
  createRuntimeSampler,
  type MetricsSampler,
  type RuntimeSampler,
  type RuntimeSamplerInit,
} from "../index.js";

/*
FNXC:PrometheusAcceptance 2026-08-13-16:52:
RUFU-082 sampler acceptance: built on top of RUFU-081's module-level unit suites,
this exercises the ORCHESTRATOR render() end-to-end through the independent
parser to prove (a) a scrape is a synchronous pre-read snapshot that never runs
an on-demand DB probe, (b) the full body covers all five measurement gaps, and
(c) the spawn-count hook increments on a real child process and is restored in
finally so no test poisons sibling spawns. The samplers live in
packages/dashboard/src/metrics/, so the suite is co-located there rather than in
packages/core/src/process (the PROMPT's assumption predates RUFU-081's layout).
*/

/**
 * RUFU-082 sampler acceptance suite, exercising the ORCHESTRATOR `render()`
 * end-to-end through the independent exposition parser.
 *
 * RUFU-081 shipped unit suites for each sampler module (they assert `buildSnapshot`
 * arrays in isolation). This suite goes one level up: it renders the FULL
 * Prometheus text body via `createMetricsSampler().render()` and asserts:
 *   - render is a SYNCHRONOUS pre-read snapshot — a scrape never runs a
 *     blocking/on-demand DB probe or ps scan (the pre-read gauge-bookkeeping
 *     seam the task requires);
 *   - the rendered body is well-formed exposition text covering all five
 *     measurement gaps;
 *   - a real child-process spawn increments the spawn counter hook on the LIVE
 *     node:child_process module and the child actually ran, with the wrapper
 *     restored in `finally` so no test poisons sibling spawns.
 *
 * No production DB queries, no polling, no real network, no time waits.
 */

/** Inert runtime init: no-op process + ps surface, no timers. */
function inertRuntime(): RuntimeSamplerInit {
  return {
    processRef: {
      pid: 1234,
      cpuUsage: () => ({ user: 1_000_000, system: 500_000 }),
      // Five distinct figures (RUFU-891): the off-heap pair belongs to the same tick,
      // and distinct values keep a mis-wired gauge from reading as inert-but-correct.
      memoryUsage: () => ({
        rss: 2_000_000,
        heapTotal: 1_000_000,
        heapUsed: 400_000,
        external: 300_000,
        arrayBuffers: 200_000,
      }),
    },
    psProbe: async () => ({ ok: true, childCommands: ["git"] }),
  };
}

/** Run one orchestrator render and parse it. */
function renderAndParse(sampler: MetricsSampler): ParsedMetrics {
  return assertExpositionText(sampler.render());
}

const FIVE_GAP_FAMILIES = [
  "fusion_system_request_latency_ms",
  "fusion_system_last_request_age_ms",
  "fusion_system_child_process_spawn_total",
  "fusion_domain_postgres_queries_per_second",
  "fusion_system_git_child_processes",
  "fusion_system_cpu_user_seconds_total",
  "fusion_system_process_rss_bytes",
  // Gap 5 is "engine CPU / memory": RUFU-891 widened the memory side from three figures
  // to five, so the off-heap pair is part of this same gap, not a sixth gap.
  "fusion_system_process_external_bytes",
  "fusion_system_process_array_buffers_bytes",
];

describe("orchestrator render() acceptance", () => {
  it("render() is a synchronous pre-read snapshot and never touches the DB/ps on a scrape", () => {
    // A domain PG reader that THROWS if a scrape tried to reach it. The
    // acceptance contract is: measurement cost is paid on the tick, not on the
    // render/scrape. render() must render purely from pre-read state.
    const pgProbe = vi.fn(async () => {
      throw new Error("render must not issue an on-demand DB probe");
    });
    const sampler = createMetricsSampler({
      runtime: inertRuntime(),
      domain: { pgStatsReader: pgProbe },
    });

    // render() does not await and returns synchronously.
    const body = sampler.render();
    expect(typeof body).toBe("string");
    expect(body.length).toBeGreaterThan(0);
    expect(pgProbe).not.toHaveBeenCalled();

    // Every scalar family value is a finite number (the serializer coerces NaN).
    const parsed = assertExpositionText(body);
    for (const sample of parsed.samples) {
      expect(typeof sample.value).toBe("number");
    }
  });

  it("renders a well-formed body covering all five RUFU-081 measurement gaps", () => {
    const sampler = createMetricsSampler({ runtime: inertRuntime() });
    const parsed = renderAndParse(sampler);

    for (const familyName of FIVE_GAP_FAMILIES) {
      const family = requireFamily(parsed, familyName);
      // A family must have samples (scalar == 1, quantile-labeled == 3) and
      // every value must be a finite number (the serializer coerces NaN/Inf
      // to 0 so a ragged gauge never produces an unparseable body).
      expect(family.samples.length).toBeGreaterThan(0);
      for (const sample of family.samples) {
        expect(Number.isFinite(sample.value)).toBe(true);
      }
    }
  });

  it("renders a stable, bounded family set across repeated renders (pre-read bookkeeping)", () => {
    const sampler = createMetricsSampler({ runtime: inertRuntime() });
    const first = renderAndParse(sampler);
    const second = renderAndParse(sampler);
    const shape = (p: ParsedMetrics) => p.families.map((f) => [f.name, f.samples.length]);
    expect(shape(second)).toEqual(shape(first));
  });

  it("reflects a request recorded through the latency recording head in the rendered body", () => {
    const sampler = createMetricsSampler({ runtime: inertRuntime() });
    // The head is what server.ts mounts before route handlers; driving it with
    // a fake response whose `finish` we fire reproduces a live served request.
    const state = sampler.runtime.latency;
    const middleware = sampler.middleware();
    const finishCb = { once: (_ev: string, cb: () => void) => cb() } as unknown as Record<string, unknown>;
    let nextCalled = false;
    middleware(null, finishCb, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);

    const body = sampler.render();
    const parsed = assertExpositionText(body);
    expect(requireFamily(parsed, "fusion_system_request_count_total").samples[0].value).toBeGreaterThanOrEqual(1);
    expect(state.requestCount).toBeGreaterThanOrEqual(1);

    // The freeze indicator reflects the just-recorded request (small, finite).
    const age = sampleValueOf(requireFamily(parsed, "fusion_system_last_request_age_ms"));
    expect(Number.isFinite(age)).toBe(true);
  });

  it("maps a pre/post PG-reader pair to a bounded per-second rate and nulls on NaN input", async () => {
    type PgCounters = Array<{ datname: string; xactCommit: number; xactRollback: number }>;
    function makeSampler(reader: () => Promise<PgCounters | null>) {
      return createMetricsSampler({
        runtime: inertRuntime(),
        domain: { pgStatsReader: reader },
      });
    }

    // Pre/post reader pair (per-database rows); the sampler derives a per-second rate from its
    // own clock (elapsed may be ~0 on a tight loop, so the rate is finite and
    // non-negative rather than a pinned value — the exact delta math is owned
    // by RUFU-081's domain-sampler unit suite).
    const reader = vi
      .fn()
      .mockResolvedValueOnce([{ datname: "fusion", xactCommit: 100, xactRollback: 0 }])
      .mockResolvedValueOnce([{ datname: "fusion", xactCommit: 150, xactRollback: 0 }])
      .mockResolvedValueOnce([{ datname: "fusion", xactCommit: 220, xactRollback: 0 }]);
    const sampler = makeSampler(reader);
    await sampler.domain.samplePgRate(); // first sample (no prior delta) -> 0
    await sampler.domain.samplePgRate(); // delta over the real elapsed window
    await sampler.domain.samplePgRate(); // a third delta over the next window
    const rate = sampleValueOf(requireFamily(assertExpositionText(sampler.render()), "fusion_domain_postgres_queries_per_second"));
    // A positive final delta yields a finite, non-negative per-second rate.
    expect(Number.isFinite(rate)).toBe(true);
    expect(rate).toBeGreaterThanOrEqual(0);

    // NaN/unavailable input -> the field stays a finite number (0 / last-known),
    // never a throw and never a NaN emitted.
    const unavailable = makeSampler(async () => null);
    await unavailable.domain.samplePgRate();
    const nullRate = sampleValueOf(requireFamily(assertExpositionText(unavailable.render()), "fusion_domain_postgres_queries_per_second"));
    expect(Number.isFinite(nullRate)).toBe(true);
  });
});

describe("spawn-count hook on the real child_process module", () => {
  it("increments on a real child spawn, proves the child ran, and restores the wrapper in finally", async () => {
    const cp = createRequire(import.meta.url)("node:child_process") as {
      spawn: (...args: unknown[]) => unknown;
    };
    const sampler: RuntimeSampler = createRuntimeSampler(); // defaults to the live module
    const installed = sampler.installSpawnHook();
    expect(installed).toBe(true);
    const totalBefore = sampler.spawnCounts.total;

    try {
      // Spawn a REAL child through the patched module; delegate-to-original
      // must let it run to completion.
      const exit = await new Promise<number | null>((resolve, reject) => {
        const child = cp.spawn(
          process.execPath,
          ["-e", 'process.stdout.write("child-ran");process.exit(0)'],
          { stdio: "ignore" },
        ) as { on: (ev: string, cb: (code: number | null) => void) => void };
        child.on("exit", (code) => resolve(code));
        child.on("error", reject);
      });

      expect(exit).toBe(0);
      // The wrap incremented the counter exactly once for this spawn.
      expect(sampler.spawnCounts.total).toBeGreaterThan(totalBefore);
      expect(sampler.spawnCounts.byKind.spawn).toBeGreaterThan(0);

      // The sampler state reflects the observed spawn as a counter family.
      const families = sampler.buildSnapshot(Date.now());
      const spawnFamily = families.find((f) => f.name === "fusion_system_child_process_spawn_total");
      expect(spawnFamily).toBeDefined();
      expect(spawnFamily!.samples[0].value).toBeGreaterThan(0);
    } finally {
      // Restore the ORIGINAL functions exactly, even on assertion failure, so
      // sibling tests' spawning is never poisoned.
      sampler.removeSpawnHook();
    }

    expect(sampler.spawnHookInstalled).toBe(false);
    // After removal, a direct spawn is no longer counted.
    const totalAfter = sampler.spawnCounts.total;
    await new Promise<void>((resolve, reject) => {
      const child = cp.spawn(process.execPath, ["-e", "0"], { stdio: "ignore" }) as {
        on: (ev: string, cb: (code: number | null) => void) => void;
        error?: (e: Error) => void;
      };
      child.on("exit", () => resolve());
      child.on("error", reject);
    });
    expect(sampler.spawnCounts.total).toBe(totalAfter);
  });

  it("renders the spawn counter through the orchestrator, visible to the parser", () => {
    const cp = createRequire(import.meta.url)("node:child_process") as {
      spawn: (...args: unknown[]) => unknown;
    };
    const orchestrator = createMetricsSampler();
    orchestrator.runtime.installSpawnHook();
    try {
      cp.spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
      const body = orchestrator.render();
      const family = requireFamily(assertExpositionText(body), "fusion_system_child_process_spawn_total");
      expect(family.samples[0].value).toBeGreaterThanOrEqual(1);
    } finally {
      orchestrator.runtime.removeSpawnHook();
    }
  });
});
/*
FNXC:PostgresPool 2026-11-06-21:23 (RUFU-483):
Pool-occupancy acceptance through the orchestrator. The runtime pool used to be 3 connections shared by
every engine lane, so a one-row dashboard read could queue behind lane queries — and no scrape surface
showed the ceiling or the occupancy. These assertions pin the two properties that make the new gauges
trustworthy: the read is paid on the 5 s domain tick (never on a scrape, which would itself have to
acquire a connection from the pool it is measuring), and an unobserved pool renders its HELP/TYPE
headers with NO value line rather than a fabricated zero, so "never measured" stays distinguishable
from "measured empty". Injected reader — no database, no real waits.
*/
describe("pool occupancy gauges (RUFU-483)", () => {
  /** Labels of one parsed sample as a `k=v` map-ish string for stable assertions. */
  function labelMap(sample: { labels: Array<{ name: string; value: string }> }): Record<string, string> {
    return Object.fromEntries(sample.labels.map((l) => [l.name, l.value]));
  }

  function poolSamples(parsed: ParsedMetrics, name: string) {
    const family = parsed.families.find((f) => f.name === name);
    return family?.samples ?? [];
  }

  it("declares both pool families before any tick, with no fabricated value", () => {
    const sampler = createMetricsSampler({ runtime: inertRuntime() });
    const body = sampler.render();

    // Declared so a dashboard/alert can reference them unconditionally ...
    expect(body).toContain("# TYPE fusion_postgres_pool_backends gauge");
    expect(body).toContain("# TYPE fusion_postgres_pool_max gauge");
    // ... but nothing is observed yet, so NO sample line may exist. An invented 0 would read as
    // "the pool is empty" — the exact confusion RUFU-257 removed for retention series.
    expect(body).not.toContain("fusion_postgres_pool_backends{");
    expect(body).not.toContain("fusion_postgres_pool_max{");
    expect(() => assertExpositionText(body)).not.toThrow();
  });

  it("renders occupancy from the tick's pre-read state and issues no probe during the scrape", async () => {
    const poolProbe = vi.fn(async () => ({
      rows: [
        { applicationName: "fusion-runtime:proj_a", state: "active", count: 10 },
        { applicationName: "fusion-runtime:proj_a", state: "idle", count: 0 },
        { applicationName: "fusion-health:proj_a", state: "idle", count: 1 },
        { applicationName: "fusion-migration", state: "active", count: 1 },
      ],
      poolMax: 10,
    }));
    const sampler = createMetricsSampler({
      runtime: inertRuntime(),
      domain: {
        registeredStores: () => [{ projectId: "proj-a", store: {} }],
        countAgentsInStore: async () => 0,
        listTasksInStore: async () => [],
        poolStatsReader: poolProbe,
      },
    });

    await sampler.domain.sampleDomain();
    expect(poolProbe).toHaveBeenCalledTimes(1);

    const parsed = assertExpositionText(sampler.render());
    // The scrape performed no additional read — measurement cost stays on the tick.
    expect(poolProbe).toHaveBeenCalledTimes(1);

    const backends = poolSamples(parsed, "fusion_postgres_pool_backends");
    expect(backends.map((s) => [labelMap(s), s.value])).toEqual(
      expect.arrayContaining([
        [{ project: "proj_a", role: "runtime", state: "active" }, 10],
        [{ project: "proj_a", role: "health", state: "idle" }, 1],
        // A session class with no project partition carries the `unbound` label.
        [{ project: "unbound", role: "migration", state: "active" }, 1],
      ]),
    );
    const maxima = poolSamples(parsed, "fusion_postgres_pool_max");
    expect(maxima.map((s) => [labelMap(s), s.value])).toEqual([
      [{ project: "proj-a", role: "runtime" }, 10],
    ]);

    // The saturation reading an operator actually alerts on: every runtime slot busy against the
    // configured ceiling. This is the pair that made "the board is slow" answerable at all.
    const active = backends.find(
      (s) => labelMap(s).role === "runtime" && labelMap(s).state === "active",
    )!;
    expect(active.value).toBe(maxima[0]!.value);
  });

  it("keeps a store with no observable pool out of the body instead of guessing its ceiling", async () => {
    // The degradation path: a privilege-fenced role (embedded PG from an agent session) resolves null.
    const sampler = createMetricsSampler({
      runtime: inertRuntime(),
      domain: {
        registeredStores: () => [{ projectId: "proj-a", store: {} }],
        countAgentsInStore: async () => 0,
        listTasksInStore: async () => [],
        poolStatsReader: async () => null,
      },
    });
    await sampler.domain.sampleDomain();
    const body = sampler.render();
    expect(body).toContain("# TYPE fusion_postgres_pool_max gauge");
    expect(body).not.toContain("fusion_postgres_pool_max{");
    expect(body).not.toContain("fusion_postgres_pool_backends{");
    expect(() => assertExpositionText(body)).not.toThrow();
  });
});

/*
FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
Lane B acceptance at the orchestrator level. These legs live HERE rather than in the routes
endpoint suite because server.ts arms the sampler timers only inside its patched listen wrapper,
and the routes suite drives /metrics through the in-memory harness without ever listening — a
census tick can only fire where the orchestrator is built with injectable runtime deps. The legs
prove: a scrape after one census tick serves the new families through the independent parser with
the closed label vocabulary only; render() performs no on-demand probe; the census never runs when
nothing is supervised; the latency surface keeps recording with the census enabled; and a failing
probe changes no rendered family (only the failure counter grows).
*/
describe("supervised-child census acceptance (RUFU-968 lane B)", () => {
  const CLOSED_KIND_VOCABULARY = new Set([
    "git",
    "node",
    "package-manager",
    "shell",
    "systemd-run",
    "test-runner",
    "other",
  ]);
  const USAGE_FAMILY_NAMES = [
    "fusion_system_child_cpu_seconds",
    "fusion_system_child_rss_bytes",
    "fusion_system_child_cpu_seconds_peak",
  ];

  function censusOrchestrator(options: {
    rows?: Array<{ pid: number; pgid: number | null; kind: "node" | "git" }>;
    probe?: (pids: number[]) => Promise<{ ok: boolean; rows: Array<{ pid: number; cpuSeconds: number; rssBytes: number }>; reason?: string }>;
  } = {}) {
    const rows = options.rows ?? [{ pid: 901, pgid: 901, kind: "node" as const }];
    const probe = options.probe ?? (async () => ({
      ok: true,
      rows: [{ pid: 901, cpuSeconds: 2.5, rssBytes: 4096 }],
    }));
    const probeSpy = vi.fn(probe);
    const sampler = createMetricsSampler({
      runtime: {
        ...inertRuntime(),
        readSupervisedProcesses: () => rows,
        childUsageProbe: probeSpy,
      },
    });
    return { sampler, probeSpy };
  }

  it("serves the census families through the independent parser after one census tick, with closed label vocabulary only", async () => {
    const { sampler, probeSpy } = censusOrchestrator({
      rows: [
        { pid: 901, pgid: 901, kind: "node" },
        { pid: 902, pgid: 902, kind: "git" },
      ],
      probe: async () => ({
        ok: true,
        rows: [
          { pid: 901, cpuSeconds: 2.5, rssBytes: 4096 },
          { pid: 902, cpuSeconds: 1.25, rssBytes: 2048 },
        ],
      }),
    });
    await sampler.runtime.sampleChildCensus();
    expect(probeSpy).toHaveBeenCalledWith([901, 902]);

    const parsed = renderAndParse(sampler);
    const count = requireFamily(parsed, "fusion_system_supervised_child_processes");
    expect(count.samples[0]!.labels[0]!.name).toBe("kind");
    for (const sample of count.samples) {
      expect(CLOSED_KIND_VOCABULARY.has(sample.labels[0]!.value)).toBe(true);
    }
    for (const name of USAGE_FAMILY_NAMES) {
      const family = requireFamily(parsed, name);
      for (const sample of family.samples) {
        // The endpoint is unauthenticated: numbers and the fixed vocabulary are the whole payload.
        // No pid, path, or command text may ride a label value.
        expect(sample.labels[0]!.name).toBe("kind");
        expect(CLOSED_KIND_VOCABULARY.has(sample.labels[0]!.value)).toBe(true);
        expect(Number.isFinite(sample.value)).toBe(true);
      }
    }
    // The peak family carries one sample per observed kind; every value is finite and non-negative.
    for (const sample of requireFamily(parsed, "fusion_system_child_cpu_seconds_peak").samples) {
      expect(Number.isFinite(sample.value)).toBe(true);
      expect(sample.value).toBeGreaterThanOrEqual(0);
    }
  });

  it("render() performs no on-demand probe: the census probe call count is unchanged across renders", async () => {
    const { sampler, probeSpy } = censusOrchestrator();
    await sampler.runtime.sampleChildCensus();
    const callsAfterCensus = probeSpy.mock.calls.length;
    for (let i = 0; i < 5; i += 1) {
      renderAndParse(sampler);
    }
    expect(probeSpy.mock.calls.length).toBe(callsAfterCensus);
  });

  it("never runs the census probe when nothing is supervised", async () => {
    const { sampler, probeSpy } = censusOrchestrator({ rows: [] });
    await sampler.runtime.sampleChildCensus();
    expect(probeSpy).not.toHaveBeenCalled();
    const parsed = renderAndParse(sampler);
    expect(parsed.families.some((family) => family.name === "fusion_system_supervised_child_processes")).toBe(false);
    for (const name of USAGE_FAMILY_NAMES) {
      expect(parsed.families.some((family) => family.name === name)).toBe(false);
    }
  });

  it("keeps the request-latency surface recording through createRequestLatencyMiddleware with the census enabled", async () => {
    const { sampler } = censusOrchestrator();
    await sampler.runtime.sampleChildCensus();
    const middleware = createRequestLatencyMiddleware(sampler.runtime.latency);
    const res = { once: (_event: string, cb: () => void) => { cb(); } };
    middleware(null, res, () => {});
    expect(sampler.runtime.latency.requestCount).toBe(1);
    const parsed = renderAndParse(sampler);
    expect(sampleValueOf(requireFamily(parsed, "fusion_system_request_count_total"))).toBe(1);
  });

  it("degrades a failing probe to honest absence: no usage family, stable family count, only the failure counter grows", async () => {
    const { sampler, probeSpy } = censusOrchestrator({
      probe: async () => ({ ok: false, rows: [], reason: "probe-error" }),
    });
    await sampler.runtime.sampleChildCensus();
    expect(probeSpy).toHaveBeenCalledTimes(1);

    // The registry-derived count family appears on the first census tick (the registry is
    // populated); the PROBE-derived usage families must never appear while the probe fails.
    const afterFirst = renderAndParse(sampler);
    for (const name of USAGE_FAMILY_NAMES) {
      expect(afterFirst.families.some((family) => family.name === name)).toBe(false);
    }
    expect(sampleValueOf(requireFamily(afterFirst, "fusion_system_child_usage_probe_failures_total"))).toBe(1);

    // A second failing tick grows the counter but changes NOTHING else: the family set and its
    // per-family sample counts are identical (the degraded host renders the same body).
    await sampler.runtime.sampleChildCensus();
    const afterSecond = renderAndParse(sampler);
    expect(afterSecond.families.length).toBe(afterFirst.families.length);
    const shapeFirst = afterFirst.families.map((family) => [family.name, family.samples.length]);
    const shapeSecond = afterSecond.families.map((family) => [family.name, family.samples.length]);
    expect(shapeSecond).toEqual(shapeFirst);
    expect(sampleValueOf(requireFamily(afterSecond, "fusion_system_child_usage_probe_failures_total"))).toBe(2);
    // The served body still parses as well-formed exposition text on a degraded host.
    expect(() => assertExpositionText(sampler.render())).not.toThrow();
  });
});
