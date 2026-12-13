import { describe, expect, it } from "vitest";
import type { TaskQueueBoost } from "@fusion/core";
import {
  MAX_RECENCY_PARTITION,
  resolvePlanningRecencyPolicy,
} from "../concurrency/planning-recency-partition.js";
import { ProjectAdmissionCoordinator, type AdmissionCandidate } from "../concurrency/concurrency.js";

/*
FNXC:PlanningRecencyAdmission 2026-11-23-00:13 (RUFU-1168):
AC1 asserted on the ADMISSION DECISION, not on a sorted array, because the two are not the same claim here.
`discoverReadyPlanningTasks` sorts candidates in the shared queue order (RUFU-1042: `sortTasksByQueueOrder`,
effective Boost first then arrival) and `ProjectAdmissionCoordinator.admitNext` then
re-sorts them with `compareAdmissionCandidates`; a partition applied to the discovery list would therefore be
inert while every sorted-array assertion still passed. This suite drives the seam that actually picks the
winner, so it goes red against an implementation that partitions the wrong list.

The control case is the one that makes this a policy rather than a regression: the same coordinator, the same
candidates, and no policy must admit the OLDEST card, byte-for-byte the behaviour every existing admission
fixture already asserts.
*/

const NOW = Date.parse("2026-11-23T00:00:00.000Z");
const HOURS = (h: number) => h * 60 * 60 * 1000;
const hoursAgo = (h: number) => new Date(NOW - HOURS(h)).toISOString();

const POLICY = { windowMs: HOURS(24), maxCandidates: MAX_RECENCY_PARTITION };

function candidate(id: string, ageHours: number, started: string[], boost?: TaskQueueBoost): AdmissionCandidate {
  return {
    taskId: id,
    projectId: "proj-recency",
    lane: "planning",
    consumesWorktree: false,
    createdAt: hoursAgo(ageHours),
    column: "todo",
    ...(boost ? { queueBoost: boost } : {}),
    start: async () => {
      started.push(id);
      return true;
    },
  };
}

const boost = (sequence: string): TaskQueueBoost => ({
  sequence,
  workflowId: "builtin:coding",
  column: "todo",
  columnEntryAt: hoursAgo(1000),
  requestId: `req-${sequence}`,
});

describe("planning admission - AC1: the newest card is the admitted one when the project opts in", () => {
  it("admits the in-window card while the aged remainder keeps its place behind it", async () => {
    const started: string[] = [];
    const coordinator = new ProjectAdmissionCoordinator();
    const admitted = await coordinator.admitNext({
      projectId: "proj-recency",
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [
        candidate("OLD-900", 900, started),
        candidate("OLD-500", 500, started),
        candidate("NEW-2", 2, started),
      ],
      recencyPartition: POLICY,
      recencyNowMs: NOW,
    });
    expect(admitted).toBe("NEW-2");
    expect(started).toEqual(["NEW-2"]);
  });

  it("still admits at most ONE card per pass, so the partition cannot widen capacity", async () => {
    const started: string[] = [];
    const coordinator = new ProjectAdmissionCoordinator();
    const admitted = await coordinator.admitNext({
      projectId: "proj-recency",
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [candidate("OLD-900", 900, started), candidate("NEW-A", 3, started), candidate("NEW-B", 1, started)],
      recencyPartition: POLICY,
      recencyNowMs: NOW,
    });
    expect(admitted).toBe("NEW-A");
    expect(started).toHaveLength(1);
  });

  it("walks past a declining fresh candidate to the next one instead of ending the pass", async () => {
    const started: string[] = [];
    const coordinator = new ProjectAdmissionCoordinator();
    const admitted = await coordinator.admitNext({
      projectId: "proj-recency",
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [
        candidate("OLD-900", 900, started),
        { ...candidate("NEW-DECLINES", 1, started), start: async () => false },
        candidate("NEW-SECOND", 2, started),
      ],
      recencyPartition: POLICY,
      recencyNowMs: NOW,
    });
    expect(admitted).toBe("NEW-SECOND");
  });
});

describe("planning admission - AC3/AC4: default off is byte-identical, and Boost is never dethroned", () => {
  it("admits the OLDEST card when no policy is passed (the untouched default)", async () => {
    const started: string[] = [];
    const coordinator = new ProjectAdmissionCoordinator();
    const admitted = await coordinator.admitNext({
      projectId: "proj-recency",
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [candidate("OLD-900", 900, started), candidate("OLD-500", 500, started), candidate("NEW-2", 2, started)],
      recencyNowMs: NOW,
    });
    expect(admitted).toBe("OLD-900");
    expect(started).toEqual(["OLD-900"]);
  });

  it("admits the OLDEST card when the policy is on but nothing is in the window (AC2 at the decision seam)", async () => {
    const started: string[] = [];
    const coordinator = new ProjectAdmissionCoordinator();
    const admitted = await coordinator.admitNext({
      projectId: "proj-recency",
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [candidate("OLD-900", 900, started), candidate("OLD-500", 500, started)],
      recencyPartition: POLICY,
      recencyNowMs: NOW,
    });
    expect(admitted).toBe("OLD-900");
  });

  it("keeps an operator Boost ahead of a fresh card, so the policy is not a hidden priority level", async () => {
    const started: string[] = [];
    const coordinator = new ProjectAdmissionCoordinator();
    const admitted = await coordinator.admitNext({
      projectId: "proj-recency",
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [
        candidate("OLD-BOOSTED", 900, started, boost("12")),
        candidate("NEW-2", 2, started),
      ],
      recencyPartition: POLICY,
      recencyNowMs: NOW,
    });
    expect(admitted).toBe("OLD-BOOSTED");
  });
});

describe("resolvePlanningRecencyPolicy at the real settings shape", () => {
  it("off-by-default resolves to null, which is the identity path through the coordinator", () => {
    expect(resolvePlanningRecencyPolicy({ planningRecencyAdmissionEnabled: false, planningRecencyWindowHours: 24 })).toBeNull();
  });

  it("on resolves a bounded policy the coordinator can consume", () => {
    expect(resolvePlanningRecencyPolicy({ planningRecencyAdmissionEnabled: true, planningRecencyWindowHours: 48 })).toEqual({
      windowMs: HOURS(48),
      maxCandidates: MAX_RECENCY_PARTITION,
    });
  });
});
