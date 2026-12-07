/*
FNXC:MergePhasePoints 2026-12-07-01:26 (RUFU-1341, found on RUFU-1380):
Which cards the merge-progress read is allowed to fetch for, and on whose clock.

The rule used to be yes/no, and the no arm was "this row does not currently claim merging". RUFU-1380 is
the counterexample measured in production: `in-review`, `status: NULL`, `merge_retries: 0`, no stall code,
and an OPEN `merge:ai-clean-room` audit row carrying a real `tipSha`. No fetch, so no payload, so the
card rendered no merge progress while its merge sat unfinished — the stuck case and the never-merged case
looked identical, which is the exact failure the phase points exist to remove.

These tests pin the replacement: a review-lane card is always fetchable, but the two classes dispatch on
different clocks, and the slow one is bounded so the lane sweep cannot become a pool hammer
(`DEFAULT_POOL_MAX` is 3 and every read is three queries).
*/
import { beforeEach, describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import {
  mergeProgressFetchPriority,
  selectMergeProgressFetchIds,
  type MergeProgressColumnFlags,
} from "../useMergeProgressFanout";
import {
  MERGE_PROGRESS_LANE_SWEEP_MIN_INTERVAL_MS,
  MERGE_PROGRESS_MAX_IDS_PER_REFRESH,
  __resetMergeProgressStoreForTests,
  isMergeProgressLaneSweepDue,
  markMergeProgressLaneSweep,
} from "../mergeProgressStore";

const REVIEW_FLAGS: MergeProgressColumnFlags = { humanReview: true, mergeBlocker: true };
/** A resolved lane that plays no merge role — the role test reads the card's OWN column traits. */
const PLAIN_LANE_FLAGS: MergeProgressColumnFlags = {};
const NOW = Date.parse("2026-12-06T23:00:00.000Z");

function task(id: string, column: string, status: string | null, extra: Record<string, unknown> = {}): Task {
  return { id, column, status, ...extra } as unknown as Task;
}

beforeEach(() => {
  __resetMergeProgressStoreForTests();
});

describe("mergeProgressFetchPriority", () => {
  it("puts a card the merge lane owns in the immediate class", () => {
    expect(mergeProgressFetchPriority(task("RUFU-A", "in-review", "merging"), REVIEW_FLAGS)).toBe(0);
  });

  it("puts a card named by a merge-family stall in the immediate class", () => {
    const stalled = task("RUFU-B", "in-review", null, { stallReason: { code: "merge-blocker" } });
    expect(mergeProgressFetchPriority(stalled, REVIEW_FLAGS)).toBe(0);
  });

  it("keeps RUFU-1380 fetchable at all: a review-lane card with nothing live on its row is class 1", () => {
    expect(mergeProgressFetchPriority(task("RUFU-1380", "in-review", null), REVIEW_FLAGS)).toBe(1);
  });

  it("still refuses a lane the merge read has no business in", () => {
    expect(mergeProgressFetchPriority(task("RUFU-C", "todo", null), PLAIN_LANE_FLAGS)).toBeNull();
    expect(mergeProgressFetchPriority(task("RUFU-D", "done", "merging"), PLAIN_LANE_FLAGS)).toBeNull();
  });

  it("accepts an unresolved column's own review id rather than needing traits to load first", () => {
    // Pre-load window: `columnFlagsByTaskId` is empty, so the fallback is the only answer available.
    expect(mergeProgressFetchPriority(task("RUFU-E", "in-review", null), undefined)).toBe(1);
    expect(mergeProgressFetchPriority(task("RUFU-F", "todo", null), undefined)).toBeNull();
  });
});

describe("selectMergeProgressFetchIds", () => {
  const laneCards = [
    task("RUFU-NEW", "in-review", null, { updatedAt: "2026-12-06T22:59:00.000Z" }),
    task("RUFU-OLDEST", "in-review", null, { updatedAt: "2026-12-04T09:00:00.000Z" }),
    task("RUFU-UNTOUCHED", "in-review", null),
    task("RUFU-MERGING", "in-review", "merging"),
  ];
  const flags = new Map(laneCards.map((t) => [t.id, REVIEW_FLAGS]));

  it("reads only lane-owned cards while the lane sweep is still waiting its interval", () => {
    markMergeProgressLaneSweep(NOW);
    const selection = selectMergeProgressFetchIds(laneCards, { columnFlagsByTaskId: flags, nowMs: NOW + 1_000 });
    expect(selection.ids).toEqual(["RUFU-MERGING"]);
    expect(selection.laneSweepDispatched).toBe(false);
  });

  it("sweeps the rest of the lane oldest-touched first once the interval has passed", () => {
    markMergeProgressLaneSweep(NOW - MERGE_PROGRESS_LANE_SWEEP_MIN_INTERVAL_MS);
    const selection = selectMergeProgressFetchIds(laneCards, {
      columnFlagsByTaskId: flags,
      nowMs: NOW + MERGE_PROGRESS_LANE_SWEEP_MIN_INTERVAL_MS,
    });
    expect(selection.laneSweepDispatched).toBe(true);
    // Lane-owned first, then the stuck ones by age; a card with no recorded touch sorts last.
    expect(selection.ids).toEqual(["RUFU-MERGING", "RUFU-OLDEST", "RUFU-NEW", "RUFU-UNTOUCHED"]);
  });

  it("spends the shared cap on lane-owned cards before the sweep, never after", () => {
    const many = Array.from({ length: MERGE_PROGRESS_MAX_IDS_PER_REFRESH + 4 }, (_unused, index) =>
      task(`RUFU-MERGE-${index}`, "in-review", "merging"),
    ).concat([task("RUFU-STUCK", "in-review", null, { updatedAt: "2026-12-01T00:00:00.000Z" })]);
    const flagMap = new Map(many.map((t) => [t.id, REVIEW_FLAGS]));
    const selection = selectMergeProgressFetchIds(many, { columnFlagsByTaskId: flagMap, nowMs: NOW });
    expect(selection.ids).toHaveLength(MERGE_PROGRESS_MAX_IDS_PER_REFRESH);
    expect(selection.ids).not.toContain("RUFU-STUCK");
  });

  it("dispatches nothing when no card is in a lane this read serves", () => {
    const selection = selectMergeProgressFetchIds([task("RUFU-G", "todo", null)], {
      columnFlagsByTaskId: new Map(),
      nowMs: NOW,
    });
    expect(selection.ids).toEqual([]);
    expect(selection.laneSweepDispatched).toBe(false);
  });
});

describe("the lane sweep clock", () => {
  it("is open at rest, closed by a dispatch, and open again only past the interval", () => {
    expect(isMergeProgressLaneSweepDue(NOW)).toBe(true);
    markMergeProgressLaneSweep(NOW);
    expect(isMergeProgressLaneSweepDue(NOW + MERGE_PROGRESS_LANE_SWEEP_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(isMergeProgressLaneSweepDue(NOW + MERGE_PROGRESS_LANE_SWEEP_MIN_INTERVAL_MS)).toBe(true);
  });

  it("is reset by the store's test reset, so one case cannot leak its clock into the next", () => {
    markMergeProgressLaneSweep(NOW);
    __resetMergeProgressStoreForTests();
    expect(isMergeProgressLaneSweepDue(NOW)).toBe(true);
  });
});
