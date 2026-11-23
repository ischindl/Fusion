import { describe, expect, it } from "vitest";
import {
  applyPlanningRecencyPartition,
  DEFAULT_RECENCY_WINDOW_HOURS,
  isWithinRecencyWindow,
  MAX_RECENCY_PARTITION,
  MAX_RECENCY_WINDOW_HOURS,
  resolvePlanningRecencyPolicy,
} from "../concurrency/planning-recency-partition.js";

/*
FNXC:PlanningRecencyAdmission 2026-11-23-00:13 (RUFU-1168):
Every case here is written to be falsifiable by the implementation it guards, and each names the defect it
exists to prevent. The suite is the red-to-green half of AC1/AC2/AC3; the admission-decision half lives in
`planning-recency-admission.test.ts` (asserting the chosen winner, not a sorted array).

The invariant is a PAIR, and the second half is the one a naive implementation loses: a bounded newest-first
partition must (a) let fresh work through ahead of the aged remainder AND (b) return the aged remainder to
exactly its existing order the moment no in-window card remains. Case (b) is what makes this a window rather
than the starvation generator it replaces.
*/

const NOW = Date.parse("2026-11-23T00:00:00.000Z");
const HOURS = (h: number) => h * 60 * 60 * 1000;
const hoursAgo = (h: number) => new Date(NOW - HOURS(h)).toISOString();
const card = (id: string, ageHours: number) => ({ id, createdAt: hoursAgo(ageHours) });
const POLICY = { windowMs: HOURS(24), maxCandidates: MAX_RECENCY_PARTITION };

describe("applyPlanningRecencyPartition - AC1: fresh work is tried before the aged remainder", () => {
  it("moves a card created inside the window ahead of cards created outside it", () => {
    const ordered = [card("OLD-1", 900), card("OLD-2", 500), card("NEW-3", 2)];
    const result = applyPlanningRecencyPartition(ordered, POLICY, NOW);
    expect(result.map((t) => t.id)).toEqual(["NEW-3", "OLD-1", "OLD-2"]);
  });

  it("keeps the aged remainder's relative order untouched, not re-sorted", () => {
    const ordered = [card("A", 900), card("B", 500), card("C", 400), card("FRESH", 1)];
    const result = applyPlanningRecencyPartition(ordered, POLICY, NOW);
    expect(result.map((t) => t.id)).toEqual(["FRESH", "A", "B", "C"]);
  });

  it("keeps the promoted cards in their own existing order, so a younger card cannot overtake a boosted one", () => {
    const ordered = [card("STALE", 800), card("FRESH-A", 20), card("FRESH-B", 5)];
    const result = applyPlanningRecencyPartition(ordered, POLICY, NOW);
    expect(result.map((t) => t.id)).toEqual(["FRESH-A", "FRESH-B", "STALE"]);
  });
});

describe("applyPlanningRecencyPartition - AC2: the bound is real, not a starvation generator", () => {
  it("restores the exact aged order on the next pass once no in-window card remains", () => {
    const ordered = [card("OLD-1", 900), card("OLD-2", 500), card("OLD-3", 400)];
    const result = applyPlanningRecencyPartition(ordered, POLICY, NOW);
    expect(result).toBe(ordered);
    expect(result.map((t) => t.id)).toEqual(["OLD-1", "OLD-2", "OLD-3"]);
  });

  it("promotes at most MAX_RECENCY_PARTITION cards, so one pass cannot spend its whole budget on the newest half", () => {
    const ordered = [card("STALE", 900), ...Array.from({ length: MAX_RECENCY_PARTITION + 5 }, (_, i) => card(`FRESH-${i}`, 1))];
    const result = applyPlanningRecencyPartition(ordered, POLICY, NOW);
    expect(result.slice(0, MAX_RECENCY_PARTITION).every((t) => t.id !== "STALE")).toBe(true);
    expect(result[MAX_RECENCY_PARTITION].id).toBe("STALE");
    // The overflow fresh cards stay in the tail in their existing relative order.
    expect(result.slice(MAX_RECENCY_PARTITION + 1).map((t) => t.id)).toEqual(
      Array.from({ length: 5 }, (_, i) => `FRESH-${MAX_RECENCY_PARTITION + i}`),
    );
  });

  it("treats an unparseable or missing createdAt as NOT fresh rather than as maximally fresh", () => {
    const ordered = [card("OLD", 900), { id: "GARBAGE", createdAt: "not-a-date" }, { id: "BLANK" }];
    expect(applyPlanningRecencyPartition(ordered, POLICY, NOW)).toBe(ordered);
  });

  it("does not let a far-future createdAt hold the partition open forever", () => {
    const future = new Date(NOW + HOURS(6)).toISOString();
    const ordered = [card("OLD", 900), { id: "FUTURE", createdAt: future }];
    expect(applyPlanningRecencyPartition(ordered, POLICY, NOW)).toBe(ordered);
  });

  it("tolerates a small forward clock skew so the newest card is not silently skipped", () => {
    const slightlyFuture = new Date(NOW + 15_000).toISOString();
    const ordered = [card("OLD", 900), { id: "JUST-CREATED", createdAt: slightlyFuture }];
    expect(applyPlanningRecencyPartition(ordered, POLICY, NOW).map((t) => t.id)).toEqual(["JUST-CREATED", "OLD"]);
  });
});

describe("applyPlanningRecencyPartition - operator Boost is never dethroned", () => {
  /*
  FNXC:PlanningRecencyAdmission 2026-11-23-00:13 (RUFU-1168):
  Same invariant asserted at BOTH seams, because the pure function is where it is implementable and the
  coordinator is where it is observable: `planning-recency-admission.test.ts` asserts the admitted id, this
  case asserts the ordering rule that makes it true. A boosted candidate anywhere in the list anchors the
  partition, so a promoted card cannot cross one even when the boosted card sits mid-list.
  */
  const boosted = { id: "OLD-BOOSTED", createdAt: hoursAgo(900), queueBoost: { sequence: "12" } };

  it("does not promote a fresh card across a boosted candidate", () => {
    const ordered = [boosted, card("OLD-500", 500), card("NEW-2", 2)];
    const result = applyPlanningRecencyPartition(ordered, POLICY, NOW);
    expect(result.map((t) => t.id)).toEqual(["OLD-BOOSTED", "NEW-2", "OLD-500"]);
    expect(result[0]).toBe(boosted);
  });

  it("leaves a list whose only fresh card sits behind a boost exactly as it was ordered", () => {
    const ordered = [boosted, card("NEW-2", 2)];
    expect(applyPlanningRecencyPartition(ordered, POLICY, NOW)).toBe(ordered);
  });
});

describe("applyPlanningRecencyPartition - AC3: the default is today's behaviour, byte-identical", () => {
  it("returns the SAME array reference when the policy is null (setting off)", () => {
    const ordered = [card("OLD", 900), card("NEW", 1)];
    expect(applyPlanningRecencyPartition(ordered, null, NOW)).toBe(ordered);
    expect(applyPlanningRecencyPartition(ordered, undefined, NOW)).toBe(ordered);
  });

  it("returns the SAME array reference when the promoted cards are already at the front", () => {
    const ordered = [card("NEW", 1), card("OLD", 900)];
    expect(applyPlanningRecencyPartition(ordered, POLICY, NOW)).toBe(ordered);
  });

  it("is a no-op on a single candidate, so a one-card queue is never touched", () => {
    const ordered = [card("ONLY", 1)];
    expect(applyPlanningRecencyPartition(ordered, POLICY, NOW)).toBe(ordered);
  });
});

describe("resolvePlanningRecencyPolicy - the two settings, both default-off", () => {
  it("is inert when the key is absent, false, or anything but exactly true", () => {
    expect(resolvePlanningRecencyPolicy(undefined)).toBeNull();
    expect(resolvePlanningRecencyPolicy({} as never)).toBeNull();
    expect(resolvePlanningRecencyPolicy({ planningRecencyAdmissionEnabled: false } as never)).toBeNull();
    // A truthy-but-not-true value must not switch a project on by accident.
    expect(resolvePlanningRecencyPolicy({ planningRecencyAdmissionEnabled: "yes" } as never)).toBeNull();
  });

  it("resolves the declared window in hours", () => {
    expect(resolvePlanningRecencyPolicy({ planningRecencyAdmissionEnabled: true, planningRecencyWindowHours: 6 } as never))
      .toEqual({ windowMs: HOURS(6), maxCandidates: MAX_RECENCY_PARTITION });
  });

  it("clamps an oversized window to the ceiling instead of becoming unbounded", () => {
    const policy = resolvePlanningRecencyPolicy({ planningRecencyAdmissionEnabled: true, planningRecencyWindowHours: 100_000 } as never);
    expect(policy?.windowMs).toBe(HOURS(MAX_RECENCY_WINDOW_HOURS));
  });

  it("falls back to the code default for a missing or unusable window rather than to the widest window", () => {
    for (const unusable of [undefined, 0, -5, Number.NaN, "8"] as unknown[]) {
      expect(resolvePlanningRecencyPolicy({ planningRecencyAdmissionEnabled: true, planningRecencyWindowHours: unusable } as never))
        .toEqual({ windowMs: HOURS(DEFAULT_RECENCY_WINDOW_HOURS), maxCandidates: MAX_RECENCY_PARTITION });
    }
  });
});

describe("isWithinRecencyWindow", () => {
  it("is true below the window and false at or above it", () => {
    expect(isWithinRecencyWindow(hoursAgo(23), NOW, HOURS(24))).toBe(true);
    expect(isWithinRecencyWindow(hoursAgo(25), NOW, HOURS(24))).toBe(false);
  });
});
