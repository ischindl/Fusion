/*
FNXC:BoundedFanout 2026-11-29-19:35 (RUFU-588):
The requirement this helper exists for: a slow database pool must not be able to grow unbounded
in-flight work. RUFU-588's heap snapshots named the PARKED FRAME as the retention unit — a caller
suspended on a store read keeps every closure it captured, which for a multi-card pass is the whole
materialized task list including its comment arrays. Removing the per-card reads (the batch pass) is
the main fix; this is the bound for the item-shaped awaits that genuinely remain, so a pass cannot
re-create thousands of parked frames against a pool sized in the tens (RUFU-577).

Two file-local copies of this loop already existed in `packages/dashboard/src`
(`runWithConcurrencyLimit` in the GitHub-tracking reconciler, `mapWithConcurrency` in the session-diff
routes). They are consolidated HERE; a second copy is a bound that can silently drift from the one the
project intends.
*/
import { describe, expect, it, vi } from "vitest";
import { mapWithConcurrency } from "@fusion/core";

describe("mapWithConcurrency", () => {
  it("never runs more than the limit at once, whatever the input size", async () => {
    let live = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    const items = Array.from({ length: 20 }, (_, index) => index);

    const running = mapWithConcurrency(items, 4, async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise<void>((resolve) => release.push(resolve));
      live -= 1;
      return true;
    });

    // Let the first wave start, then confirm the bound held before anything resolved.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(peak).toBe(4);
    // Drain with a tick between releases: the workers hand back their own completion, so a synchronous
    // drain would empty the queue before the successors could push theirs and the pool would never end.
    let guard = 0;
    while ((release.length > 0 || live > 0) && guard < 500) {
      guard += 1;
      release.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(guard).toBeLessThan(500);
    await expect(running).resolves.toEqual(items.map(() => true));
    expect(peak).toBe(4);
  });

  it("preserves input order regardless of completion order", async () => {
    const items = [50, 10, 30, 40, 20];
    const results = await mapWithConcurrency(items, 3, async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return ms * 2;
    });
    expect(results).toEqual([100, 20, 60, 80, 40]);
  });

  it("answers an empty input without starting a worker", async () => {
    const worker = vi.fn(async () => 1);
    await expect(mapWithConcurrency([], 4, worker)).resolves.toEqual([]);
    expect(worker).not.toHaveBeenCalled();
  });

  it("runs everything when the limit exceeds the item count", async () => {
    const results = await mapWithConcurrency([1, 2, 3], 10, async (n) => n + 1);
    expect(results).toEqual([2, 3, 4]);
  });

  it("honours a limit below 1 as one-at-a-time rather than unbounded", async () => {
    let live = 0;
    let peak = 0;
    await mapWithConcurrency([1, 2, 3], 0, async (n) => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, n));
      live -= 1;
      return n;
    });
    expect(peak).toBe(1);
  });

  it("propagates the first rejection without leaving started workers unawaited", async () => {
    let finished = 0;
    await expect(
      mapWithConcurrency([1, 2, 3, 4], 2, async (n) => {
        await new Promise((resolve) => setTimeout(resolve, n * 2));
        if (n === 2) throw new Error("worker failed");
        finished += 1;
        return n;
      }),
    ).rejects.toThrow("worker failed");
    // Every worker that was started ran to completion: a bound that abandons in-flight work would
    // leave a caller's side effect half-applied while its promise has already settled.
    expect(finished).toBe(3);
  });
});
