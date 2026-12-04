/*
FNXC:HoldReleasePostLoopFirstSliceBound 2026-12-04-13:05 (RUFU-1311 item 1b):

Measured on RunFusion 2026-12-04 over 37 passes: the post-loop starvation-naming leg cost `p50 17 007 ms /
max 163 705 ms` against `POST_LOOP_ALLOWANCE_MS = 2 000`, with ZERO `naming degraded` rows — so the phase's
own 100-write cap never fired and the allowance never stopped anything either, because `expired()` was only
ever consulted BETWEEN slices of 4. Exactly one slice was therefore always paid in full, and on that board
four awaited `updateTask` writes cost 17 – 163 s while being described as bounded.

The requirement these tests pin is that the bound is applied BEFORE the work: the pass sizes a slice by the
per-write cost it has actually measured, and a pass whose allowance cannot pay for even one write starts
zero writes and reports the whole set as withheld. The first slice of the first pass cannot be predicted
from in-pass evidence, so the estimate is carried across passes and the first pass keeps its blind spot in
the open rather than pretending to a bound it does not have.

The cheap-write case is the no-regression half: an estimate that says writes are fast must not lower the
documented chunk. A bound that silently re-ranks throughput below a phase's own cap is an undeclared
behavior change wearing a bound's clothes.
*/
import { beforeEach, describe, expect, it } from "vitest";

import {
  POST_LOOP_WRITE_CHUNK,
  createPostLoopBudget,
  postLoopObservedWriteCostMs,
  resetHoldReleaseInstrumentation,
  runPostLoopSlices,
} from "../execution/hold-release.js";

/** Items with no meaning beyond being counted; the seam is generic over them. */
function items(count: number): string[] {
  return Array.from({ length: count }, (_unused, i) => `X${i + 1}`);
}

describe("post-loop slices are sized by measured write cost, not by chunk alone", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
  });

  it("pays the unpriceable first slice once, then prices the next pass", async () => {
    const costPerWriteMs = 700;
    let clock = 0;
    const now = () => clock;

    // Pass 1: no evidence exists, so the chunk goes out whole and the cost becomes evidence.
    const first = await runPostLoopSlices(items(12), createPostLoopBudget(now), async (slice) => {
      clock += costPerWriteMs * slice.length;
    });
    expect(first.ran, "a pass with no cost evidence may not refuse writes it cannot yet price").toBe(
      POST_LOOP_WRITE_CHUNK,
    );
    expect(
      postLoopObservedWriteCostMs(),
      "a completed slice must leave a per-write estimate behind for the next pass",
    ).toBeCloseTo(costPerWriteMs, 0);

    // Pass 2: the allowance (2 000 ms) cannot buy the chunk (4 x 700 = 2 800 ms), so the slice shrinks
    // and everything the bound refused is reported, not silently dropped.
    let largestSlice = 0;
    const second = await runPostLoopSlices(items(12), createPostLoopBudget(now), async (slice) => {
      largestSlice = Math.max(largestSlice, slice.length);
      clock += costPerWriteMs * slice.length;
    });
    expect(
      largestSlice,
      `the second pass must size its slice by the measured cost (4 x ${costPerWriteMs}ms exceeds the allowance)`,
    ).toBeLessThan(POST_LOOP_WRITE_CHUNK);
    expect(
      second.ran + second.withheld,
      "the bound may move work out of this pass, never out of existence",
    ).toBe(12);
    expect(second.withheld, "a bound that bites must report what it refused").toBeGreaterThan(0);
    expect(
      clock % costPerWriteMs,
      "the pass may not spend a fraction of a write",
    ).toBe(0);
  });

  it("leaves the documented chunk untouched while writes are cheap", async () => {
    const costPerWriteMs = 10;
    let clock = 0;
    const now = () => clock;
    await runPostLoopSlices(items(12), createPostLoopBudget(now), async (slice) => {
      clock += costPerWriteMs * slice.length;
    });

    let largestSlice = 0;
    const run = await runPostLoopSlices(items(12), createPostLoopBudget(now), async (slice) => {
      largestSlice = Math.max(largestSlice, slice.length);
      clock += costPerWriteMs * slice.length;
    });
    expect(largestSlice, "cheap writes must still go out in the documented chunk").toBe(POST_LOOP_WRITE_CHUNK);
    expect(run.ran, "a healthy store must not have its writes withheld").toBe(12);
    expect(run.withheld).toBe(0);
  });

  it("starts no writes at all when the allowance cannot pay for one", async () => {
    let clock = 0;
    const now = () => clock;
    // Seed evidence: one write costs MORE than the whole allowance.
    await runPostLoopSlices(items(1), createPostLoopBudget(now), async (slice) => {
      clock += 2_500 * slice.length;
    });

    let started = 0;
    const budget = createPostLoopBudget(now);
    expect(
      budget.writesAffordableByAllowance(budget.remainingAllowanceMs()),
      "with a per-write cost at or above the remaining allowance, the affordable count is zero",
    ).toBe(0);
    const run = await runPostLoopSlices(items(6), budget, async (slice) => {
      started += slice.length;
      clock += 2_500 * slice.length;
    });
    expect(started, "a pass that cannot afford one write must not start one").toBe(0);
    expect(run.ran).toBe(0);
    expect(run.withheld).toBe(6);
  });
});
