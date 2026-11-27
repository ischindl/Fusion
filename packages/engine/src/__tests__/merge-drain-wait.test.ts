import { describe, expect, it } from "vitest";
import {
  DEFAULT_MERGE_DRAIN_BUDGET_MS,
  MAX_MERGE_DRAIN_BUDGET_MS,
  resolveMergeDrainBudgetMs,
  waitForMergeSettle,
} from "../merge/merge-drain-wait.js";

/*
FNXC:MergeDrainOnStop 2026-11-27-21:05:
These tests carry the stop-time merge drain contract. The behavior they pin is the difference between
a redeploy destroying reviewed merge work and a redeploy letting it settle: measured 58 requested
engine stops in 14 days, each reaching `Stopped` in 1-3 s, against a merge pass at p50 ~39 min whose
first approval has no resume claimant at all. The two failure modes this suite exists to make
unrepresentable are (a) a wait that can overrun the supervisor's `TimeoutStopUSec` and turn a clean
stop into a SIGKILL, and (b) a wait that fires when the lane is empty and slows every stop for nothing.
No real timers are used: the clock and the sleep are injected, so a settle is proven without waiting.
*/

function makeClock(startMs = 1_000) {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("waitForMergeSettle", () => {
  it("does not wait at all when no merge is in flight", async () => {
    const clock = makeClock();
    let sleeps = 0;
    const result = await waitForMergeSettle({
      inFlightTaskIds: () => [],
      budgetMs: 45_000,
      sleep: async () => {
        sleeps += 1;
        clock.advance(500);
      },
      now: clock.now,
    });

    expect(result).toEqual({
      settled: true,
      waitedMs: 0,
      budgetMs: 45_000,
      observedTaskIds: [],
      abandonedTaskIds: [],
    });
    // The stop path runs on every restart, so an empty lane must cost zero sleeps and zero clock.
    expect(sleeps).toBe(0);
  });

  it("gives up immediately when the caller already spent its drain budget", async () => {
    const clock = makeClock();
    let sleeps = 0;
    const result = await waitForMergeSettle({
      inFlightTaskIds: () => ["FN-1"],
      // `RuntimeStopOptions.drainMs: 0` is authoritative, including the zero.
      budgetMs: resolveMergeDrainBudgetMs(0),
      sleep: async () => {
        sleeps += 1;
      },
      now: clock.now,
    });

    expect(sleeps).toBe(0);
    expect(result.settled).toBe(false);
    expect(result.waitedMs).toBe(0);
    expect(result.observedTaskIds).toEqual(["FN-1"]);
    expect(result.abandonedTaskIds).toEqual(["FN-1"]);
  });

  it("reports settled the moment the in-flight set empties", async () => {
    const clock = makeClock(5_000);
    let inFlight = ["FN-2"];
    const sleeps: number[] = [];
    const result = await waitForMergeSettle({
      inFlightTaskIds: () => inFlight,
      budgetMs: 20_000,
      pollMs: 1_000,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.advance(ms);
        if (sleeps.length >= 2) inFlight = [];
      },
      now: clock.now,
    });

    expect(result.settled).toBe(true);
    expect(result.abandonedTaskIds).toEqual([]);
    // The ids the caller paid for stay named even after they settle.
    expect(result.observedTaskIds).toEqual(["FN-2"]);
    expect(result.waitedMs).toBe(2_000);
  });

  it("never sleeps past the budget when the pass never settles", async () => {
    const clock = makeClock();
    const sleeps: number[] = [];
    const result = await waitForMergeSettle({
      inFlightTaskIds: () => ["FN-3", "FN-3", "FN-4"],
      budgetMs: 5_000,
      pollMs: 2_000,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.advance(ms);
      },
      now: clock.now,
    });

    expect(result.settled).toBe(false);
    expect(result.observedTaskIds).toEqual(["FN-3", "FN-4"]);
    expect(result.abandonedTaskIds).toEqual(["FN-3", "FN-4"]);
    // The ratchet: summing the sleeps may never exceed the budget, or a drain becomes a SIGKILL.
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(5_000);
    expect(result.waitedMs).toBeLessThanOrEqual(5_000);
  });

  it("honours the ceiling even when asked for more than the supervisor allows", async () => {
    const result = await waitForMergeSettle({
      inFlightTaskIds: () => [],
      budgetMs: MAX_MERGE_DRAIN_BUDGET_MS * 10,
    });
    expect(result.budgetMs).toBe(MAX_MERGE_DRAIN_BUDGET_MS);
  });
});

describe("resolveMergeDrainBudgetMs", () => {
  it("falls back to the default for anything unparseable, never to no-drain", () => {
    expect(resolveMergeDrainBudgetMs(undefined)).toBe(DEFAULT_MERGE_DRAIN_BUDGET_MS);
    expect(resolveMergeDrainBudgetMs(null)).toBe(DEFAULT_MERGE_DRAIN_BUDGET_MS);
    expect(resolveMergeDrainBudgetMs("")).toBe(DEFAULT_MERGE_DRAIN_BUDGET_MS);
    expect(resolveMergeDrainBudgetMs("not-a-number")).toBe(DEFAULT_MERGE_DRAIN_BUDGET_MS);
    expect(resolveMergeDrainBudgetMs(Number.NaN)).toBe(DEFAULT_MERGE_DRAIN_BUDGET_MS);
  });

  it("accepts an explicit zero and clamps both ends", () => {
    expect(resolveMergeDrainBudgetMs(0)).toBe(0);
    expect(resolveMergeDrainBudgetMs("0")).toBe(0);
    expect(resolveMergeDrainBudgetMs("-5")).toBe(0);
    expect(resolveMergeDrainBudgetMs("15000")).toBe(15_000);
    expect(resolveMergeDrainBudgetMs(600_000)).toBe(MAX_MERGE_DRAIN_BUDGET_MS);
  });

  it("keeps the ceiling below the host unit's stop timeout", () => {
    // `TimeoutStopUSec=2min` on the deployed unit: teardown of sessions, leases and the store still
    // has to fit inside what the drain leaves behind.
    expect(MAX_MERGE_DRAIN_BUDGET_MS).toBeLessThan(120_000);
    expect(DEFAULT_MERGE_DRAIN_BUDGET_MS).toBeLessThan(MAX_MERGE_DRAIN_BUDGET_MS);
  });
});
