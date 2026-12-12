// @vitest-environment node

import { afterEach, describe, it, expect, vi } from "vitest";

import {
  createDomainSampler,
  defaultPgStatsReader,
  defaultPoolStatsReader,
  type PgStats,
  type DomainSamplerInit,
  type SlimTaskLike,
} from "../domain-sampler.js";
import type { MetricFamily } from "../prometheus-text.js";

/**
 * RUFU-081 domain sampler tests.
 *
 * Covers the injectable surface of `createDomainSampler` (mirroring the
 * runtime-sampler suite):
 *   - the PG query-rate delta math: first sample yields 0, a real delta yields
 *     a per-second rate normalized by elapsed ms, and a backward/reset delta or
 *     an unreadable reader keeps the last-known rate (never throws);
 *   - the domain gauges: project total/active/idle split, per-project running
 *     agents, and board task counts per column, all computable from injected
 *     stores without a live database or engine;
 *   - duplicate/undefined project ids are deduped so they never produce
 *     malformed or duplicate metric lines;
 *   - `buildSnapshot` renders synchronously from pre-read state (zero awaited
 *     I/O), and empty/fresh states still produce well-formed 0-valued families.
 */

/** A minimal fake store with a configurable slim task list and count. */
function makeStore(tasks: SlimTaskLike[], running = 1) {
  return {
    listTasks: async () => tasks,
    countRunning: running,
  };
}

function helper<T>(
  overrides: Partial<DomainSamplerInit> = {},
): ReturnType<typeof createDomainSampler> {
  return createDomainSampler(overrides);
}

function sampleByName(families: MetricFamily[], name: string): MetricFamily | undefined {
  return families.find((f) => f.name === name);
}

describe("PG query-rate sampler", () => {
  it("first sample yields 0 (no prior delta), a later delta yields the exact per-second rate", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-08-18T00:00:00Z"));
      let stat: PgStats = [{ datname: "fusion", xactCommit: 1000, xactRollback: 10 }];
      const sampler = helper({
        pgStatsReader: async () => stat,
      });
      await sampler.samplePgRate();
      expect(sampler.state.pgQueriesPerSecond).toBe(0); // first sample, no prior

      // Deterministic clock: 500 commits over exactly 5 s -> exactly 100/s. An
      // implementation that always returned 0 would fail the exact assertion
      // (CodeRabbit Major review fix 2026-08-18-11:53: the rate tests must drive
      // the clock and assert the documented invariants, not just non-NaN).
      vi.setSystemTime(Date.parse("2026-08-18T00:00:05Z"));
      stat = [{ datname: "fusion", xactCommit: 1500, xactRollback: 10 }];
      await sampler.samplePgRate();
      expect(sampler.state.pgQueriesPerSecond).toBeCloseTo(100, 10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a backward / stats-reset delta keeps the last-known rate exactly (deterministic clock)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-08-18T00:00:00Z"));
      const stats: PgStats[] = [
        [{ datname: "fusion", xactCommit: 1000, xactRollback: 0 }],
        [{ datname: "fusion", xactCommit: 1500, xactRollback: 0 }],
        [{ datname: "fusion", xactCommit: 1400, xactRollback: 0 }], // reset: counters went backward
      ];
      let idx = 0;
      const sampler = helper({ pgStatsReader: async () => stats[Math.min(idx++, stats.length - 1)] });
      await sampler.samplePgRate(); // baseline @ t0
      vi.setSystemTime(Date.parse("2026-08-18T00:00:05Z"));
      await sampler.samplePgRate(); // (1500-1000)/5s = exactly 100/s
      const priorRate = sampler.state.pgQueriesPerSecond;
      expect(priorRate).toBeCloseTo(100, 10);
      vi.setSystemTime(Date.parse("2026-08-18T00:00:10Z"));
      await sampler.samplePgRate(); // 1400 < 1500: per-DB backward delta = stats reset
      // The reset branch preserves the prior rate EXACTLY (not just >= 0):
      expect(sampler.state.pgQueriesPerSecond).toBeCloseTo(priorRate, 10);
      expect(sampler.state.pgQueriesPerSecond).not.toBeNaN();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unreadable PG reader degrades to last-known / 0 without throwing", async () => {
    let fail = true;
    const sampler = helper({
      pgStatsReader: async () => {
        if (fail) throw new Error("privilege-fenced");
        return [{ datname: "fusion", xactCommit: 100, xactRollback: 0 }];
      },
    });
    await expect(sampler.samplePgRate()).resolves.toBeUndefined();
    expect(sampler.state.pgQueriesPerSecond).toBe(0);

    fail = false;
    await sampler.samplePgRate(); // baseline
    expect(sampler.state.pgQueriesPerSecond).toBe(0);
    fail = true;
    await sampler.samplePgRate(); // now unreadable again -> keep last-known (0)
    expect(sampler.state.pgQueriesPerSecond).toBe(0);
  });

  it("buildSnapshot emits a well-formed PG-rate family from pre-read state", async () => {
    const sampler = helper({
      pgStatsReader: async () => [{ datname: "fusion", xactCommit: 10, xactRollback: 2 }],
    });
    await sampler.samplePgRate();
    const families = sampler.buildSnapshot();
    const family = sampleByName(families, "fusion_domain_postgres_queries_per_second");
    expect(family).toBeDefined();
    expect(family!.type).toBe("gauge");
    expect(family!.samples[0].value).toEqual(expect.any(Number));
    expect(Number.isFinite(family!.samples[0].value)).toBe(true);
  });

  /*
  FNXC:MetricsSampler 2026-08-16-23:35 (RUFU-081 Greptile P1 #1, RUFU-106) + 2026-08-18-04:20 review fix:
  A TRANSIENT PG probe failure must never reset the sampler's baseline, AND the retained baseline
  is STALE across the failed gap: a stats reset can land inside the gap (invisible to the next
  probe, which may see counters already grown past the retained total), so the first success after
  a failed gap RE-BASELINES and keeps the last-known rate; the NEXT success computes from the new
  baseline. This deterministic fake-timer test pins both halves of the contract: an established
  rate (> 0) survives a transient failure, the first post-gap sample re-baselines (no cross-gap
  rate), and the following sample computes a fresh rate from the re-established baseline.
  `Date.now()` is driveable via fake timers, so the expected per-second rates are exact.
  */
  it("keeps the rate across a transient failure; the first post-gap sample re-baselines, the next computes fresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-16T00:00:00.000Z"));

    let stat: PgStats | null = [{ datname: "fusion", xactCommit: 1000, xactRollback: 0 }];
    const sampler = helper({ pgStatsReader: async () => stat });

    // Baseline: first sample establishes the baseline at rate 0.
    await sampler.samplePgRate();
    expect(sampler.state.pgQueriesPerSecond).toBe(0);

    // Advance the clock 5000ms and bump counters by 2000 -> rate 400/s.
    vi.setSystemTime(new Date("2026-08-16T00:00:05.000Z"));
    stat = [{ datname: "fusion", xactCommit: 3000, xactRollback: 0 }];
    await sampler.samplePgRate();
    expect(sampler.state.pgQueriesPerSecond).toBe(400);

    // Transient failure (reader returns null) -> last-known rate MUST HOLD (400) and the
    // retained baseline is marked STALE (a reset could have landed inside the gap).
    vi.setSystemTime(new Date("2026-08-16T00:00:06.000Z"));
    stat = null;
    await sampler.samplePgRate();
    expect(sampler.state.pgQueriesPerSecond).toBe(400);

    // t11: first success after the gap RE-BASELINES and keeps the last-known rate; it must NOT
    // emit a cross-gap rate computed from the pre-gap baseline.
    vi.setSystemTime(new Date("2026-08-16T00:00:11.000Z"));
    stat = [{ datname: "fusion", xactCommit: 5000, xactRollback: 0 }];
    await sampler.samplePgRate();
    expect(sampler.state.pgQueriesPerSecond).toBe(400);

    // t16: the next success computes from the NEW baseline (5000 @ t11): (6000-5000)/5s = 200/s.
    // A sampler that still used the pre-gap baseline (3000 @ t5) would report (6000-3000)/11s
    // = 272.7/s instead — 200 proves the re-baseline.
    vi.setSystemTime(new Date("2026-08-16T00:00:16.000Z"));
    stat = [{ datname: "fusion", xactCommit: 6000, xactRollback: 0 }];
    await sampler.samplePgRate();
    expect(sampler.state.pgQueriesPerSecond).toBe(200);
  });

  /*
  FNXC:MetricsSampler 2026-08-18-04:20 (RUFU-081 Greptile P1, RUFU-106 review fix):
  A pg_stat_reset that lands inside a FAILED probe gap is invisible to the aggregate reset check:
  the counter drops to 0 during the gap and regrows PAST the retained total before the next
  successful probe, so the cross-epoch delta reads positive. The stale-gap guard must re-baseline
  instead of emitting the fabricated rate.
  */
  it("a stats reset inside a failed gap re-baselines instead of emitting a cross-epoch rate", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-16T00:00:00.000Z"));
    let stat: PgStats | null = [{ datname: "fusion", xactCommit: 1000, xactRollback: 0 }];
    const sampler = helper({ pgStatsReader: async () => stat });

    await sampler.samplePgRate(); // baseline @ t0
    vi.setSystemTime(new Date("2026-08-16T00:00:05.000Z"));
    stat = [{ datname: "fusion", xactCommit: 3000, xactRollback: 0 }];
    await sampler.samplePgRate(); // rate 400/s
    expect(sampler.state.pgQueriesPerSecond).toBe(400);

    // Failed probe @ t6 marks the baseline stale.
    vi.setSystemTime(new Date("2026-08-16T00:00:06.000Z"));
    stat = null;
    await sampler.samplePgRate();

    // During the gap a pg_stat_reset drops the counter to 0; it has now regrown PAST the
    // retained total (1200 > 1000) so the cross-epoch delta (1200-1000)/5s = 40/s would read
    // positive and be accepted by an aggregate-only check.
    vi.setSystemTime(new Date("2026-08-16T00:00:11.000Z"));
    stat = [{ datname: "fusion", xactCommit: 1200, xactRollback: 0 }];
    await sampler.samplePgRate();
    // The stale-gap guard re-baselines and keeps the last-known rate — no fabricated 40/s.
    expect(sampler.state.pgQueriesPerSecond).toBe(400);

    // The following clean sample computes from the fresh baseline: (1700-1200)/5s = 100/s.
    vi.setSystemTime(new Date("2026-08-16T00:00:16.000Z"));
    stat = [{ datname: "fusion", xactCommit: 1700, xactRollback: 0 }];
    await sampler.samplePgRate();
    expect(sampler.state.pgQueriesPerSecond).toBe(100);
  });

  /*
  FNXC:MetricsSampler 2026-08-18-04:20 (RUFU-081 Greptile P1, RUFU-106 review fix):
  A per-database stats reset can be HIDDEN by the cross-database sum: database A resets and
  partially recovers while database B grows, so the aggregate delta stays positive. The per-DB
  baseline check (any per-DB backward delta) is the only detector and must trigger the reset
  handling (keep the last-known rate, re-baseline).
  */
  it("detects a per-database stats reset that the cross-database sum would hide", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-16T00:00:00.000Z"));
    let current: PgStats = [
      { datname: "a", xactCommit: 1000, xactRollback: 0 },
      { datname: "b", xactCommit: 0, xactRollback: 0 },
    ];
    const sampler = helper({ pgStatsReader: async () => current });
    await sampler.samplePgRate(); // baseline: a=1000, b=0
    expect(sampler.state.pgQueriesPerSecond).toBe(0);

    // Between samples: database a stats-reset (1000 -> 0) and recovered to 900; database b
    // (no reset) grew by 200. Aggregate sum: 1000 -> 1100 — a POSITIVE delta, so an
    // aggregate-only reset check would emit the fabricated (1100-1000)/5s = 20/s rate.
    vi.setSystemTime(new Date("2026-08-16T00:00:05.000Z"));
    current = [
      { datname: "a", xactCommit: 900, xactRollback: 0 },
      { datname: "b", xactCommit: 200, xactRollback: 0 },
    ];
    await sampler.samplePgRate();
    // Per-DB check sees a's backward delta (-100) -> reset: keep the last-known rate (0).
    expect(sampler.state.pgQueriesPerSecond).toBe(0);

    // And re-baselined: the next clean sample computes a real rate from the new baseline:
    // (1400-900) + (700-200) = 1000 over 5s = 200/s.
    vi.setSystemTime(new Date("2026-08-16T00:00:10.000Z"));
    current = [
      { datname: "a", xactCommit: 1400, xactRollback: 0 },
      { datname: "b", xactCommit: 700, xactRollback: 0 },
    ];
    await sampler.samplePgRate();
    expect(sampler.state.pgQueriesPerSecond).toBe(200);
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});

describe("domain gauges", () => {
  it("computes project total/active/idle split and per-project running agents", async () => {
    const s1 = makeStore([{ column: "todo" }], 2); // active
    const s2 = makeStore([{ column: "done" }], 0); // idle
    const sampler = helper({
      registeredStores: () => [
        { projectId: "proj-a", store: s1 },
        { projectId: "proj-b", store: s2 },
      ],
      countAgentsInStore: async (store: unknown) =>
        (store as { countRunning: number }).countRunning,
      listTasksInStore: async (store: unknown) => (store as { listTasks: () => Promise<SlimTaskLike[]> }).listTasks(),
    });
    await sampler.sampleDomain();

    expect(sampler.state.projectCounts).toEqual({ total: 2, active: 1, idle: 1 });
    expect(sampler.state.runningAgentsByProject).toEqual({ "proj-a": 2, "proj-b": 0 });
    expect(sampler.state.columnCounts).toEqual({ todo: 1, done: 1 });

    const families = sampler.buildSnapshot();
    expect(sampleByName(families, "fusion_domain_projects_total")!.samples[0].value).toBe(2);
    expect(sampleByName(families, "fusion_domain_projects_active")!.samples[0].value).toBe(1);
    expect(sampleByName(families, "fusion_domain_projects_idle")!.samples[0].value).toBe(1);
    expect(sampleByName(families, "fusion_domain_board_tasks")!.samples).toHaveLength(2);
  });

  it("dedupes duplicate / undefined project ids so metric lines are never malformed", async () => {
    const store = makeStore([{ column: "todo" }], 1);
    const sampler = helper({
      registeredStores: () => [
        { projectId: "proj-a", store },
        { projectId: "proj-a", store }, // duplicate
        { projectId: undefined as unknown as string, store }, // malformed
      ],
      countAgentsInStore: async () => 1,
      listTasksInStore: async () => [{ column: "todo" }],
    });
    await sampler.sampleDomain();
    expect(sampler.state.projectCounts.total).toBe(1); // only the valid, deduped id
    expect(sampler.state.runningAgentsByProject).toEqual({ "proj-a": 1 });
  });

  it("best-effort: a throwing agent/store probe degrades to 0 without throwing and keeps a well-formed snapshot", async () => {
    const sampler = helper({
      registeredStores: () => [{ projectId: "proj-a", store: {} as never }],
      countAgentsInStore: async () => {
        throw new Error("store error");
      },
      listTasksInStore: async () => {
        throw new Error("read error");
      },
    });
    await expect(sampler.sampleDomain()).resolves.toBeUndefined();
    expect(sampler.state.projectCounts.active).toBe(0);
    const families = sampler.buildSnapshot();
    // families render 0-valued (not malformed) even with an empty board
    expect(sampleByName(families, "fusion_domain_board_tasks")!.samples.every((s) => s.value >= 0)).toBe(true);
  });
});

describe("defaultPgStatsReader", () => {
  it("returns a reader that resolves null when no registered store exposes an async layer", async () => {
    const reader = defaultPgStatsReader();
    // No stores registered in this test process -> resolves null (absent gauge).
    await expect(reader()).resolves.toBeNull();
  });
});

describe("overlap guard (RUFU-081 Greptile P1 #2)", () => {
  /*
  FNXC:MetricsSampler 2026-08-17-01:01 (RUFU-081 Greptile P1 #2, RUFU-106):
  An async sample that outlasts its interval must never overlap the next tick of the same arm. These
  fake-timer tests hold a reader's promise pending while a SECOND interval fires and assert the reader
  is invoked once (the tick was skipped). Samplers therefore never run concurrently and a slow sample
  never queues.
  */
  it("skips a PG tick still in flight — the pg reader is invoked at most once per completed window", async () => {
    vi.useFakeTimers();
    let resolveReader: (s: PgStats) => void = () => {};
    const pending = new Promise<PgStats>((res) => {
      resolveReader = res;
    });
    const reader = vi.fn(() => pending);
    const sampler = helper({ tick: { pgMs: 5000 }, pgStatsReader: reader });
    sampler.start();

    // First window fires -> reader invoked, sample stays pending (in flight).
    await vi.advanceTimersByTimeAsync(5000);
    expect(reader).toHaveBeenCalledTimes(1);

    // Second window fires while tick 1 is still awaiting -> SKIPPED (reader NOT re-invoked).
    await vi.advanceTimersByTimeAsync(5000);
    expect(reader).toHaveBeenCalledTimes(1);

    // Resolve the in-flight sample; the `finally` clears the guard.
    resolveReader([{ datname: "fusion", xactCommit: 1000, xactRollback: 0 }]);
    await vi.advanceTimersByTimeAsync(0);

    // Third window: guard clear -> reader fires again, exactly once per window.
    await vi.advanceTimersByTimeAsync(5000);
    expect(reader).toHaveBeenCalledTimes(2);

    sampler.stopTimers();
  });

  it("skips a domain tick still in flight — the agent/store probe is invoked at most once per completed window", async () => {
    vi.useFakeTimers();
    let resolveCount: (n: number) => void = () => {};
    const pendingCount = new Promise<number>((res) => {
      resolveCount = res;
    });
    const countAgents = vi.fn(() => pendingCount);
    const store = makeStore([{ column: "todo" }], 1);
    const sampler = helper({
      tick: { domainMs: 5000 },
      registeredStores: () => [{ projectId: "proj-a", store }],
      countAgentsInStore: countAgents,
      listTasksInStore: async () => [{ column: "todo" }],
    });
    sampler.start();

    await vi.advanceTimersByTimeAsync(5000);
    expect(countAgents).toHaveBeenCalledTimes(1);

    // Second window fires while tick 1 still awaits countAgents -> SKIPPED.
    await vi.advanceTimersByTimeAsync(5000);
    expect(countAgents).toHaveBeenCalledTimes(1);

    resolveCount(1);
    await vi.advanceTimersByTimeAsync(0);

    // Guard clear -> runs again.
    await vi.advanceTimersByTimeAsync(5000);
    expect(countAgents).toHaveBeenCalledTimes(2);

    sampler.stopTimers();
  });

  it("still emits well-formed metric lines after the guard over an empty / non-existent store set", async () => {
    vi.useFakeTimers();
    // Empty registry (no registered stores) and a pg reader that resolves normally.
    const sampler = helper({
      tick: { pgMs: 5000, domainMs: 5000 },
      registeredStores: () => [],
      pgStatsReader: async () => [{ datname: "fusion", xactCommit: 10, xactRollback: 0 }],
      countAgentsInStore: async () => 0,
      listTasksInStore: async () => [],
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(5000);

    const families = sampler.buildSnapshot();
    const pgFamily = sampleByName(families, "fusion_domain_postgres_queries_per_second");
    expect(Number.isFinite(pgFamily!.samples[0].value)).toBe(true);
    const projects = sampleByName(families, "fusion_domain_projects_total");
    expect(projects!.samples[0].value).toBe(0);

    sampler.stopTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});

describe("restart fence (RUFU-081 Greptile P1 review fix)", () => {
  /*
  FNXC:MetricsSampler 2026-08-18-04:20 (RUFU-081 Greptile P1, RUFU-106 review fix):
  A dashboard close+re-listen calls stopTimers() then start() while a pre-close sample may still
  be awaiting. The fix: (a) the in-flight guard is factory-scoped so it survives the restart — a
  pre-close sample still running keeps blocking ticks of the same arm until it resolves; (b) the
  generation fence discards the pre-close sample's write so it can never overwrite post-restart
  state. This test pins both: the pre-restart read resolves with stale data (a small counter,
  which would make a leaked write baseline 100 and the next tick emit a fabricated ~225/s);
  with the fence the next tick is a clean first sample (rate 0) and the following tick computes
  the real (1500-1000)/5s = 100/s.
  */
  it("a sample in flight at restart is fenced out and the shared in-flight guard survives the restart", async () => {
    vi.useFakeTimers();
    let resolveStale: (s: PgStats) => void = () => {};
    const stale = new Promise<PgStats>((res) => {
      resolveStale = res;
    });
    let calls = 0;
    const reader = vi.fn(async (): Promise<PgStats | null> => {
      calls += 1;
      if (calls === 1) return stale; // the pre-restart tick holds this pending read
      if (calls === 2) return [{ datname: "fusion", xactCommit: 1000, xactRollback: 0 }];
      return [{ datname: "fusion", xactCommit: 1500, xactRollback: 0 }];
    });
    const sampler = helper({ tick: { pgMs: 5000, domainMs: 60_000 }, pgStatsReader: reader });
    sampler.start();

    // Tick 1 fires at t5000; its read is still pending when we restart.
    await vi.advanceTimersByTimeAsync(5000);
    expect(reader).toHaveBeenCalledTimes(1);

    // Restart while tick 1 is in flight: stopTimers bumps the generation, start re-arms.
    sampler.stopTimers();
    sampler.start();

    // The pre-restart read resolves with stale data — the fence must discard its write.
    resolveStale([{ datname: "fusion", xactCommit: 100, xactRollback: 0 }]);
    await vi.advanceTimersByTimeAsync(0);

    // The restarted interval's first tick (t10000): without the fence the stale write would
    // have baselined 100@t6000 and this tick would emit (1000-100)/4s ≈ 225/s; with the fence
    // this is a clean FIRST sample -> rate 0, baseline 1000@t10000.
    await vi.advanceTimersByTimeAsync(5000);
    expect(reader).toHaveBeenCalledTimes(2);
    expect(sampler.state.pgQueriesPerSecond).toBe(0);

    // The following tick computes from the fresh post-restart baseline: (1500-1000)/5s = 100/s.
    await vi.advanceTimersByTimeAsync(5000);
    expect(reader).toHaveBeenCalledTimes(3);
    expect(sampler.state.pgQueriesPerSecond).toBe(100);

    sampler.stopTimers();
  });

  /*
   * FNXC:MetricsSampler 2026-08-18-11:53 (RUFU-081 Greptile P1 "Restart retains stale PG
   * baseline", RUFU-106 review fix): stopTimers() marks the retained PG baseline STALE, so the
   * first post-restart success re-baselines and keeps the last-known rate instead of diffing
   * against a pre-stop counter — otherwise a stats reset landing inside the stop gap regrows
   * the counters past the retained total and the first post-restart sample emits a positive
   * cross-epoch delta as a fabricated rate.
   */
  it("re-baselines after a restart even when counters regrew past the stale pre-stop baseline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-08-18T00:00:00Z"));
    const values: PgStats[] = [
      [{ datname: "fusion", xactCommit: 1000, xactRollback: 0 }],
      [{ datname: "fusion", xactCommit: 1200, xactRollback: 0 }],
      [{ datname: "fusion", xactCommit: 2500, xactRollback: 0 }], // regrown past the retained 1200 during the stop gap
    ];
    let idx = 0;
    const reader = vi.fn(async (): Promise<PgStats | null> => values[Math.min(idx++, values.length - 1)]);
    const sampler = helper({ tick: { pgMs: 5000, domainMs: 60_000 }, pgStatsReader: reader });
    sampler.start();

    await vi.advanceTimersByTimeAsync(5000); // t5s: first sample, baseline 1000
    await vi.advanceTimersByTimeAsync(5000); // t10s: (1200-1000)/5s = 40/s
    expect(sampler.state.pgQueriesPerSecond).toBeCloseTo(40, 10);

    // Restart; statistics reset during the stop gap and counters regrow to 2500 (> 1200).
    sampler.stopTimers();
    vi.setSystemTime(Date.parse("2026-08-18T00:01:00Z"));
    sampler.start();

    // First post-restart tick: the stale flag forces a re-baseline that KEEPS 40/s; without
    // it the sample would emit the cross-epoch (2500-1200)/55s ≈ 23.6/s.
    await vi.advanceTimersByTimeAsync(5000);
    expect(reader).toHaveBeenCalledTimes(3);
    expect(sampler.state.pgQueriesPerSecond).toBeCloseTo(40, 10);

    sampler.stopTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
/*
FNXC:MetricsBoardReadPayload 2026-11-04-19:43 (RUFU-883):
The sampler runs every 5 s for every registered project, and its declared need is one field
(`SlimTaskLike { column: string }`). It used to travel in a read that still carried every card's
`comments` and `steeringComments`, which a production heap snapshot showed as 18 801 hydrated rows
alive against 2 766 live cards. Every other test in this file injects `listTasksInStore`, so none of
them can see what the DEFAULT read asks the store for — and the option bag is exactly the thing that
decides whether comment text crosses the database boundary. This is the guard for that bag.
*/
describe("default task read shape", () => {
  it("asks the store for the narrow read: slim plus an empty declared field set", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const store = {
      listTasks: async (opts: Record<string, unknown>) => {
        seen.push(opts);
        return [{ column: "todo" }, { column: "in-progress" }];
      },
    };
    const sampler = createDomainSampler({
      registeredStores: () => [{ projectId: "proj-a", store }],
      countAgentsInStore: async () => 0,
    });

    await sampler.sampleDomain();

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ slim: true, fields: [] });
  });

  it("still counts every card per column on that narrow read", async () => {
    const store = {
      listTasks: async () => [{ column: "todo" }, { column: "todo" }, { column: "done" }],
    };
    const sampler = createDomainSampler({
      registeredStores: () => [{ projectId: "proj-a", store }],
      countAgentsInStore: async () => 0,
    });

    await sampler.sampleDomain();

    const board = sampleByName(sampler.buildSnapshot(), "fusion_domain_board_tasks")!;
    expect(board.samples.reduce((sum, s) => sum + s.value, 0)).toBe(3);
  });
});

/*
FNXC:PostgresPool 2026-11-06-21:23 (RUFU-483):
Pool-occupancy gauges. The shipped runtime pool used to be 3 connections shared by every engine lane,
so a one-row dashboard read could queue behind lane queries and paint slower than a 100-row read — a
constraint no surface showed. These tests pin the observability contract: the buckets are rendered from
pre-read state, degradation never fabricates a value, and shared-database sibling stores are counted
once. No real database and no real waits — the reader is injected and fake timers drive the ticks.
*/
describe("pool occupancy gauges (RUFU-483)", () => {
  function labelsOf(family: MetricFamily) {
    return family.samples.map((s) => ({ key: (s.labelValues ?? []).join("|"), value: s.value }));
  }

  it("renders per-project / per-role / per-state backend buckets beside the configured ceiling", async () => {
    const sampler = helper({
      registeredStores: () => [{ projectId: "proj-a", store: {} }],
      countAgentsInStore: async () => 0,
      listTasksInStore: async () => [],
      poolStatsReader: async () => ({
        rows: [
          { applicationName: "fusion-runtime:proj_a", state: "active", count: 2 },
          { applicationName: "fusion-runtime:proj_a", state: "idle", count: 5 },
          // `idle in transaction` is neither active nor idle -> the `other` bucket.
          { applicationName: "fusion-health:proj_a", state: "idle in transaction", count: 1 },
        ],
        poolMax: 10,
      }),
    });
    await sampler.sampleDomain();
    const families = sampler.buildSnapshot();

    const backends = sampleByName(families, "fusion_postgres_pool_backends")!;
    expect(backends.type).toBe("gauge");
    expect(backends.labels).toEqual(["project", "role", "state"]);
    expect(labelsOf(backends)).toEqual(
      expect.arrayContaining([
        { key: "proj_a|runtime|active", value: 2 },
        { key: "proj_a|runtime|idle", value: 5 },
        { key: "proj_a|health|other", value: 1 },
      ]),
    );
    expect(backends.samples).toHaveLength(3);

    const maxima = sampleByName(families, "fusion_postgres_pool_max")!;
    expect(maxima.type).toBe("gauge");
    expect(labelsOf(maxima)).toEqual([{ key: "proj-a|runtime", value: 10 }]);
  });

  it("renders well-formed empty families for an empty registry (no malformed lines)", async () => {
    const sampler = helper({ registeredStores: () => [] });
    await sampler.sampleDomain();
    const families = sampler.buildSnapshot();
    expect(sampleByName(families, "fusion_postgres_pool_backends")!.samples).toEqual([]);
    expect(sampleByName(families, "fusion_postgres_pool_max")!.samples).toEqual([]);
  });

  it("keeps last-known occupancy when a later read returns null or throws", async () => {
    let mode: "ok" | "null" | "throw" = "ok";
    const sampler = helper({
      registeredStores: () => [{ projectId: "proj-a", store: {} }],
      countAgentsInStore: async () => 0,
      listTasksInStore: async () => [],
      poolStatsReader: async () => {
        if (mode === "throw") throw new Error("privilege-fenced");
        if (mode === "null") return null;
        return {
          rows: [{ applicationName: "fusion-runtime:proj_a", state: "active", count: 7 }],
          poolMax: 10,
        };
      },
    });

    await sampler.sampleDomain();
    const first = labelsOf(sampleByName(sampler.buildSnapshot(), "fusion_postgres_pool_backends")!);
    expect(first).toEqual([{ key: "proj_a|runtime|active", value: 7 }]);

    // A failed read must not zero the gauge: a transient fence is not evidence that the pool emptied.
    mode = "null";
    await sampler.sampleDomain();
    expect(labelsOf(sampleByName(sampler.buildSnapshot(), "fusion_postgres_pool_backends")!)).toEqual(first);
    expect(labelsOf(sampleByName(sampler.buildSnapshot(), "fusion_postgres_pool_max")!)).toEqual([
      { key: "proj-a|runtime", value: 10 },
    ]);

    mode = "throw";
    await sampler.sampleDomain();
    expect(labelsOf(sampleByName(sampler.buildSnapshot(), "fusion_postgres_pool_backends")!)).toEqual(first);
  });

  it("counts a shared database once across sibling stores instead of doubling every backend", async () => {
    // Two project runtimes on ONE PostgreSQL database: each store's health session reads the SAME
    // cluster-wide pg_stat_activity rows, so the second copy must contribute nothing.
    const shared = [
      { applicationName: "fusion-runtime:proj_a", state: "active", count: 3 },
      { applicationName: "fusion-runtime:proj_b", state: "idle", count: 1 },
    ];
    const sampler = helper({
      registeredStores: () => [
        { projectId: "proj-a", store: {} },
        { projectId: "proj-b", store: {} },
      ],
      countAgentsInStore: async () => 0,
      listTasksInStore: async () => [],
      poolStatsReader: async () => ({ rows: shared, poolMax: 10 }),
    });
    await sampler.sampleDomain();
    const backends = sampleByName(sampler.buildSnapshot(), "fusion_postgres_pool_backends")!;
    expect(backends.samples.reduce((sum, s) => sum + s.value, 0)).toBe(4);
    expect(backends.samples).toHaveLength(2);
  });

  it("labels a pool with no project partition `unbound` and ignores names Fusion does not own", async () => {
    const sampler = helper({
      registeredStores: () => [{ projectId: "proj-a", store: {} }],
      countAgentsInStore: async () => 0,
      listTasksInStore: async () => [],
      poolStatsReader: async () => ({
        rows: [
          { applicationName: "fusion-runtime", state: "idle", count: 1 },
          { applicationName: "fusion-runtime:", state: "idle", count: 1 },
          // Unknown Fusion-shaped names and foreign clients are a closed-set miss -> no line.
          { applicationName: "fusion-mystery:proj_a", state: "idle", count: 9 },
          {
            // RUFU-929: the embedded-cluster census session names itself `fusion-cluster-census`
            // (`CLUSTER_CENSUS_APPLICATION_NAME` in packages/core/src/postgres/cluster-client-census.ts).
            // It is a lifecycle probe, not a workload pool, so it must never appear as a `/metrics`
            // label: an operator watching pool occupancy would read a shutdown probe as sustained
            // demand, and every cluster-stop census would add a label to the unauthenticated surface.
            applicationName: "fusion-cluster-census",
            state: "active",
            count: 3,
          },
          { applicationName: "psql", state: "active", count: 4 },
          { applicationName: "", state: null, count: 1 },
        ],
      }),
    });
    await sampler.sampleDomain();
    const backends = sampleByName(sampler.buildSnapshot(), "fusion_postgres_pool_backends")!;
    expect(labelsOf(backends)).toEqual([{ key: "unbound|runtime|idle", value: 2 }]);
    // No ceiling observed -> the max family renders its TYPE header with no value line, never a guess.
    expect(sampleByName(sampler.buildSnapshot(), "fusion_postgres_pool_max")!.samples).toEqual([]);
  });

  it("reads occupancy once per sample and performs zero awaited I/O during the scrape", async () => {
    const reader = vi.fn(async () => ({
      rows: [{ applicationName: "fusion-runtime:proj_a", state: "idle", count: 1 }],
      poolMax: 10,
    }));
    const sampler = helper({
      registeredStores: () => [{ projectId: "proj-a", store: {} }],
      countAgentsInStore: async () => 0,
      listTasksInStore: async () => [],
      poolStatsReader: reader,
    });

    await sampler.sampleDomain();
    expect(reader).toHaveBeenCalledTimes(1);
    // The scrape is a synchronous render of pre-read state: repeated renders must not re-probe.
    sampler.buildSnapshot();
    sampler.buildSnapshot();
    expect(reader).toHaveBeenCalledTimes(1);
  });

  describe("defaultPoolStatsReader", () => {
    it("resolves null for a store with no live async layer", async () => {
      await expect(defaultPoolStatsReader()({})).resolves.toBeNull();
    });

    it("queries pg_stat_activity on the health session and carries the store's poolMax", async () => {
      const executed: string[] = [];
      const store = {
        getAsyncLayer: () => ({
          healthDb: {
            execute: async (q: unknown) => {
              executed.push(String((q as { sql?: string })?.sql ?? JSON.stringify(q)));
              return [{ application_name: "fusion-runtime:proj_a", state: "active", backend_count: "2" }];
            },
          },
          poolMax: 10,
        }),
      };
      const sample = await defaultPoolStatsReader()(store);
      expect(sample?.poolMax).toBe(10);
      expect(executed).toHaveLength(1);
      expect(executed[0]).toContain("pg_stat_activity");
      expect(executed[0]).toContain("fusion-%");
      // The runtime pool must never be the transport of this read.
      expect(sample?.rows).toEqual([{ applicationName: "fusion-runtime:proj_a", state: "active", count: 2 }]);
    });

    it("degrades to null instead of throwing when the role cannot read pg_stat_activity", async () => {
      const store = {
        getAsyncLayer: () => ({
          healthDb: {
            execute: async () => {
              throw new Error("permission denied for view pg_stat_activity");
            },
          },
          poolMax: 10,
        }),
      };
      await expect(defaultPoolStatsReader()(store)).resolves.toBeNull();
    });

    it("sends the pg_stat_activity probe to the health session, never the runtime pool", async () => {
      const seen: string[] = [];
      const store = {
        getAsyncLayer: () => ({
          healthDb: {
            execute: async () => {
              seen.push("health");
              return [];
            },
          },
          db: {
            execute: async () => {
              seen.push("runtime");
              return [];
            },
          },
          poolMax: 10,
        }),
      };
      await defaultPoolStatsReader()(store);
      expect(seen).toEqual(["health"]);
    });
  });
});

/*
FNXC:DomainSamplerCadence 2026-11-10-05:15 (RUFU-1046):
The domain arm's interval is now a launch flag, and a flag nobody asserts is a flag that rots. The
cost that motivated it (measured on a live dashboard with a raw CDP profile): `listTasksImpl` is
39,2 % of process CPU inclusive, and the sampler's own chain (`(anon) -> defaultListTasks` 27,4 %,
`(anon) -> sampleDomain` 11,6 %) is most of that — it hydrates cards only to tally `task.column`,
on the same single thread that answers `/api/health`.
*/
describe("domain arm cadence — FUSION_METRICS_DOMAIN_INTERVAL_MS", () => {
  const FLAG = "FUSION_METRICS_DOMAIN_INTERVAL_MS";
  const saved = process.env[FLAG];

  afterEach(() => {
    if (saved === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved;
  });

  /** The intervals both arms actually armed, captured through the injectable timer surface. */
  function armedIntervals(overrides: Partial<DomainSamplerInit> = {}): number[] {
    const intervals: number[] = [];
    const sampler = createDomainSampler({
      tick: { pgMs: 1111 }, // a distinctive pg interval, so the domain arm's number cannot be confused with it
      timers: {
        setInterval: (_fn, ms) => {
          intervals.push(ms);
          return {};
        },
        clearInterval: () => {},
      },
      ...overrides,
    });
    sampler.start();
    sampler.stopTimers();
    return intervals.sort((a, b) => a - b);
  }

  it("arms the domain arm at the flagged interval instead of the 5 s default", () => {
    process.env[FLAG] = "15000";
    expect(armedIntervals()).toEqual([1111, 15000]);
  });

  it("keeps the shipped 5 s default when the flag is unset, and when it is not a usable interval", () => {
    // A typo must not install a 0 ms or NaN walk: the floor and the fallback exist for that.
    delete process.env[FLAG];
    expect(armedIntervals()).toEqual([1111, 5000]);
    for (const unusable of ["", "abc", "0", "-4000", "500"]) {
      process.env[FLAG] = unusable;
      expect({ unusable, intervals: armedIntervals() }).toEqual({ unusable, intervals: [1111, 5000] });
    }
  });

  it("lets an injected tick win over the flag, because tests and embedding hosts inject it", () => {
    process.env[FLAG] = "15000";
    expect(armedIntervals({ tick: { pgMs: 1111, domainMs: 7000 } })).toEqual([1111, 7000]);
  });
});

/*
FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
The stranded-reviewer-run gauge contract, asserted across the states the spec enumerates: a seeded
per-project value with its label, a failed read that zeroes ONE project without dropping it or its
siblings, the absent-series shape for an unmeasured project (never a fake zero), the unanswerable-store
degrade through the DEFAULT reader (this is the degrade assertion the spec names - `domain-projects-total-
registry.test.ts` is deliberately left untouched because its doubles exercise this path), and the
concentration series proven with a seeded shape the per-project gauge CANNOT distinguish: two projects
both totalling 12 stranded rows, one from a single looping card and one from twelve idle cards, must show
different bucket and max-per-card values.
*/
describe("stranded reviewer-run gauges (RUFU-559)", () => {
  function strandedInit(options: {
    strandedByProject: Record<string, number>;
    cardsByTask?: Record<string, Record<string, number>>;
    failTotals?: Set<string>;
    failGrouped?: Set<string>;
  }): DomainSamplerInit {
    return {
      countAgentsInStore: async () => 0,
      listTasksInStore: async () => [],
      countStrandedReviewerRunsInStore: async (store: unknown) => {
        const projectId = (store as { __projectId: string }).__projectId;
        if (options.failTotals?.has(projectId)) throw new Error("store cannot answer");
        return options.strandedByProject[projectId] ?? 0;
      },
      strandedReviewerRunsByTaskInStore: async (store: unknown) => {
        const projectId = (store as { __projectId: string }).__projectId;
        if (options.failGrouped?.has(projectId)) throw new Error("store cannot answer");
        return options.cardsByTask?.[projectId] ?? {};
      },
    };
  }

  function strandedStore(projectId: string) {
    return { __projectId: projectId };
  }

  it("renders one labeled series per measured project at the seeded value", async () => {
    const sampler = helper({
      registeredStores: () => [
        { projectId: "proj-a", store: strandedStore("proj-a") },
        { projectId: "proj-b", store: strandedStore("proj-b") },
      ],
      ...strandedInit({ strandedByProject: { "proj-a": 3, "proj-b": 0 } }),
    });
    await sampler.sampleDomain();

    expect(sampler.state.strandedReviewerRunsByProject).toEqual({ "proj-a": 3, "proj-b": 0 });
    const family = sampleByName(sampler.buildSnapshot(), "fusion_domain_project_zombie_reviewer_runs")!;
    expect(family.labels).toEqual(["project"]);
    expect(family.samples).toEqual([
      { labelValues: ["proj-a"], value: 3 },
      { labelValues: ["proj-b"], value: 0 },
    ]);
  });

  it("zeroes a failing project without dropping it or its siblings, and never throws", async () => {
    const sampler = helper({
      registeredStores: () => [
        { projectId: "proj-a", store: strandedStore("proj-a") },
        { projectId: "proj-b", store: strandedStore("proj-b") },
      ],
      ...strandedInit({
        strandedByProject: { "proj-a": 5, "proj-b": 7 },
        failTotals: new Set(["proj-a"]),
      }),
    });
    await expect(sampler.sampleDomain()).resolves.toBeUndefined();

    expect(sampler.state.strandedReviewerRunsByProject).toEqual({ "proj-a": 0, "proj-b": 7 });
    const family = sampleByName(sampler.buildSnapshot(), "fusion_domain_project_zombie_reviewer_runs")!;
    expect(family.samples).toHaveLength(2);
    expect(family.samples.find((s) => s.labelValues?.[0] === "proj-a")!.value).toBe(0);
  });

  it("renders zero series for an empty registry, never a fake zero", async () => {
    const sampler = helper({
      registeredStores: () => [],
      ...strandedInit({ strandedByProject: {} }),
    });
    await sampler.sampleDomain();

    const family = sampleByName(sampler.buildSnapshot(), "fusion_domain_project_zombie_reviewer_runs")!;
    expect(family.samples).toHaveLength(0);
    expect(sampleByName(sampler.buildSnapshot(), "fusion_domain_project_zombie_reviewer_run_card_buckets")!.samples)
      .toHaveLength(0);
  });

  it("degrades the DEFAULT reader for a store that cannot answer, without a bucket record", async () => {
    // No stranded seams injected: the defaults hit the real resolver, which refuses a store double with no
    // project-bound layer. The fan-out must turn that into a zeroed total and an ABSENT grouped record.
    const sampler = helper({
      registeredStores: () => [{ projectId: "proj-a", store: makeStore([], 0) }],
      countAgentsInStore: async () => 0,
      listTasksInStore: async () => [],
    });
    await expect(sampler.sampleDomain()).resolves.toBeUndefined();

    expect(sampler.state.strandedReviewerRunsByProject).toEqual({ "proj-a": 0 });
    expect(sampler.state.strandedReviewerRunCardsByTask).toEqual({});
    expect(sampleByName(sampler.buildSnapshot(), "fusion_domain_project_zombie_reviewer_run_card_buckets")!.samples)
      .toHaveLength(0);
  });

  it("separates one looping card from twelve idle cards at the same project total", async () => {
    const twelveCards: Record<string, number> = {};
    for (let i = 0; i < 12; i += 1) twelveCards[`card-${i}`] = 1;
    const sampler = helper({
      registeredStores: () => [
        { projectId: "proj-loop", store: strandedStore("proj-loop") },
        { projectId: "proj-spread", store: strandedStore("proj-spread") },
      ],
      ...strandedInit({
        strandedByProject: { "proj-loop": 12, "proj-spread": 12 },
        cardsByTask: { "proj-loop": { "card-loop": 12 }, "proj-spread": twelveCards },
      }),
    });
    await sampler.sampleDomain();

    // The per-project gauge CANNOT tell these apart - both read 12.
    const totals = sampleByName(sampler.buildSnapshot(), "fusion_domain_project_zombie_reviewer_runs")!;
    expect(totals.samples.find((s) => s.labelValues?.[0] === "proj-loop")!.value).toBe(12);
    expect(totals.samples.find((s) => s.labelValues?.[0] === "proj-spread")!.value).toBe(12);

    // The concentration family can: one card in the 10-19 bucket vs twelve in 1-2, and max 12 vs 1.
    const buckets = sampleByName(sampler.buildSnapshot(), "fusion_domain_project_zombie_reviewer_run_card_buckets")!;
    expect(buckets.labels).toEqual(["project", "bucket"]);
    expect(buckets.samples).toContainEqual({ labelValues: ["proj-loop", "10-19"], value: 1 });
    expect(buckets.samples).toContainEqual({ labelValues: ["proj-loop", "max-per-card"], value: 12 });
    expect(buckets.samples).toContainEqual({ labelValues: ["proj-spread", "1-2"], value: 12 });
    expect(buckets.samples).toContainEqual({ labelValues: ["proj-spread", "max-per-card"], value: 1 });
    // No bucket sample may carry a task id: the label set is closed on both axes.
    for (const sample of buckets.samples) {
      expect(sample.labelValues).toHaveLength(2);
      expect(["1-2", "3-4", "5-9", "10-19", "20+", "max-per-card"]).toContain(sample.labelValues![1]);
    }
  });

  it("omits bucket samples for a project whose grouped read failed, but keeps its total series", async () => {
    const sampler = helper({
      registeredStores: () => [{ projectId: "proj-a", store: strandedStore("proj-a") }],
      ...strandedInit({
        strandedByProject: { "proj-a": 4 },
        cardsByTask: { "proj-a": { "card-1": 4 } },
        failGrouped: new Set(["proj-a"]),
      }),
    });
    await sampler.sampleDomain();

    expect(sampler.state.strandedReviewerRunsByProject).toEqual({ "proj-a": 4 });
    expect(sampler.state.strandedReviewerRunCardsByTask).toEqual({});
    const buckets = sampleByName(sampler.buildSnapshot(), "fusion_domain_project_zombie_reviewer_run_card_buckets")!;
    expect(buckets.samples).toHaveLength(0);
  });

  it("buckets a card's stranded count into the closed set (pure boundary check)", async () => {
    const { strandedReviewerRunBucketOf } = await import("../domain-sampler.js");
    expect(strandedReviewerRunBucketOf(0)).toBeNull();
    expect(strandedReviewerRunBucketOf(-1)).toBeNull();
    expect(strandedReviewerRunBucketOf(1)).toBe("1-2");
    expect(strandedReviewerRunBucketOf(2)).toBe("1-2");
    expect(strandedReviewerRunBucketOf(3)).toBe("3-4");
    expect(strandedReviewerRunBucketOf(4)).toBe("3-4");
    expect(strandedReviewerRunBucketOf(5)).toBe("5-9");
    expect(strandedReviewerRunBucketOf(9)).toBe("5-9");
    expect(strandedReviewerRunBucketOf(10)).toBe("10-19");
    expect(strandedReviewerRunBucketOf(19)).toBe("10-19");
    expect(strandedReviewerRunBucketOf(20)).toBe("20+");
    expect(strandedReviewerRunBucketOf(387)).toBe("20+");
  });
});
