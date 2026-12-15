/**
 * FNXC:EventLoopLagWitness 2026-12-02-20:07 (RUFU-1196):
 * The witness is the evidence half of the causal adjudication, so its own contract is pinned here: it must
 * report a lag it did not invent, must not stack a sampler per call site, and must answer the burst question
 * from ONE slot without unbounded retention.
 *
 * No real waits: the histogram is injected and the clock is injected, so the numbers asserted below are the
 * numbers the witness was handed — which is exactly the property that makes it safe to call from a lane that
 * is already fighting a dead connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  observeStoreDropGap,
  readEventLoopLagSample,
  resetEventLoopLagMonitorForTests,
  startEventLoopLagMonitor,
  type EventLoopLagHistogram,
} from "@fusion/core";

class FakeHistogram implements EventLoopLagHistogram {
  max = 0;
  enableCount = 0;
  resetCount = 0;
  disableCount = 0;
  enable(): void { this.enableCount += 1; }
  reset(): void { this.resetCount += 1; }
  disable(): void { this.disableCount += 1; }
}

describe("event-loop lag witness", () => {
  let clock = 1_000;
  let histogram: FakeHistogram;
  let setIntervalCount = 0;

  beforeEach(() => {
    resetEventLoopLagMonitorForTests();
    vi.useFakeTimers();
    // Capture the FAKE scheduler's setInterval first, then wrap it: delegating to the host's real timer would
    // make `advanceTimersByTime` below a no-op and the drift assertion would measure nothing.
    const fakeSetInterval = globalThis.setInterval;
    clock = 1_000;
    histogram = new FakeHistogram();
    setIntervalCount = 0;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
      setIntervalCount += 1;
      return fakeSetInterval(fn, ms);
    }) as unknown as typeof setInterval);
  });

  afterEach(() => {
    resetEventLoopLagMonitorForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function start(): void {
    startEventLoopLagMonitor({ histogram, nowMs: () => clock });
  }

  it("reports the injected lag window in milliseconds", () => {
    start();
    histogram.max = 12_500_000; // 12.5 ms in the histogram's nanoseconds
    clock = 4_000;
    const sample = readEventLoopLagSample();
    expect(sample.lagMaxMs).toBe(13);
    expect(sample.windowMs).toBe(3_000);
    expect(sample.driftMaxMs).toBe(0);
  });

  it("a second start() neither stacks a sampler nor restarts the window", () => {
    start();
    start();
    start();
    expect(setIntervalCount).toBe(1);
    expect(histogram.enableCount).toBe(1);
    clock = 9_000;
    expect(readEventLoopLagSample().windowMs).toBe(8_000);
  });

  it("the drift sample records scheduled-timer lateness", () => {
    start();
    // Let the scheduled callback run while the injected clock stands still, then reveal the stall.
    clock = 3_500;
    vi.advanceTimersByTime(1_000);
    expect(readEventLoopLagSample().driftMaxMs).toBeGreaterThanOrEqual(1_500);
  });

  it("reset returns the witness to never-started", () => {
    start();
    histogram.max = 5_000_000;
    const previousDisable = histogram.disableCount;
    resetEventLoopLagMonitorForTests();
    expect(histogram.disableCount).toBe(previousDisable + 1);
    histogram = new FakeHistogram();
    expect(readEventLoopLagSample()).toEqual({ lagMaxMs: null, driftMaxMs: null, windowMs: null, startedAt: null });
    start();
    expect(histogram.enableCount).toBe(1);
    expect(readEventLoopLagSample().lagMaxMs).toBe(0);
  });

  it("the drop-gap slot reports null first, then a real gap, and counts one burst", () => {
    expect(observeStoreDropGap(10_000)).toEqual({ dropBurstCount: 1, gapSincePreviousDropMs: null });
    expect(observeStoreDropGap(10_400)).toEqual({ dropBurstCount: 2, gapSincePreviousDropMs: 400 });
    // Outside the burst window the counter restarts, but the gap is still reported.
    const after = observeStoreDropGap(90_000);
    expect(after.dropBurstCount).toBe(1);
    expect(after.gapSincePreviousDropMs).toBe(79_600);
  });
});
