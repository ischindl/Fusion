/*
FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
RUFU-616: planning claims held the running-agent cap while no planner was running. The capacity read and
the reclaim classifier asked the same question of two different answers, and a claim could be live simply
because a `Set` still named the card. These tests pin the SINGLE reading and its two dispositions, and
the exported bound that expires a claim carrying no proof of life.

Symptom under test (original report): `task:plan-admission-throttled` with `claimed == maxConcurrent` and
`processingCount: 0` — the cap full of planning claims, no planner in the process. The same board measured
9 in-process planning claims surviving the death of the work they were taken for.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";

import {
  PLANNING_CLAIM_LIVENESS_BOUND_MS,
  isPlanningClaimLive,
  isPlanningClaimLiveRefusingUnreadable,
  planningClaimIsLive,
  planningLivenessRegistry,
  readPlanningClaimLiveness,
  registerPlanningLivenessProbe,
} from "../agents/planning-liveness.js";
import { getTaskPlanningOrExecutionLivenessSignal } from "../agents/planning-execution-liveness.js";
import { evaluateStrandedContinuationReclaim } from "../workflows/stranded-continuation-reclaim.js";
import { persistedTopLevelAgentSlotsFromStore } from "../concurrency/concurrency.js";
import { TriageProcessor } from "../triage.js";

const TASK_ID = "RUFU-616";
const HOUR_MS = 60 * 60 * 1000;

describe("planningClaimIsLive — the bounded proof every consumer shares", () => {
  it("keeps a claim a live session handle backs, however old the claim is", () => {
    // The FN-1312 / FN-299 contract: a planner streaming past the wall clock stays protected.
    expect(planningClaimIsLive({
      hasLiveHandle: true,
      claimedSinceMs: Date.now() - 6 * HOUR_MS,
    })).toBe(true);
  });

  it("keeps a handoff claim inside the bound and releases it past the bound", () => {
    const now = Date.now();
    expect(planningClaimIsLive({ finalizeInFlight: true, claimedSinceMs: now - 60_000 }, now)).toBe(true);
    expect(planningClaimIsLive({
      finalizeInFlight: true,
      claimedSinceMs: now - PLANNING_CLAIM_LIVENESS_BOUND_MS - 1,
    }, now)).toBe(false);
  });

  it("keeps a handoff that a stuck kill raced, however old its stamp is", () => {
    // FN-1312: the kill disposes the handle finalize was streaming on, so the clock must not decide.
    expect(planningClaimIsLive({
      finalizeInFlight: true,
      killRacedHandoff: true,
      claimedSinceMs: Date.now() - 6 * HOUR_MS,
    })).toBe(true);
  });

  it("refuses a claim that carries no acquisition stamp at all", () => {
    // Set membership is not a proof of life; this is the branch RUFU-616 died in.
    expect(planningClaimIsLive({ finalizeInFlight: true })).toBe(false);
    expect(planningClaimIsLive({})).toBe(false);
  });

  it("never promotes a missing or unreadable stamp into liveness", () => {
    const now = Date.now();
    expect(planningClaimIsLive({ finalizeInFlight: true, claimedSinceMs: undefined }, now)).toBe(false);
    expect(planningClaimIsLive({ finalizeInFlight: true, claimedSinceMs: Number.NaN }, now)).toBe(false);
  });
});

describe("readPlanningClaimLiveness — one reading, two dispositions", () => {
  it("reports `not-live` when no probe names the card", () => {
    const id = `RUFU-616-nobody-${Math.random()}`;
    expect(readPlanningClaimLiveness(id)).toBe("not-live");
    expect(isPlanningClaimLive(id, "not-live")).toBe(false);
    expect(isPlanningClaimLiveRefusingUnreadable(id, "not-live")).toBe(false);
  });

  it("treats an unreadable probe as no capacity slot but as a reclaim refusal", () => {
    const unregister = registerPlanningLivenessProbe(() => {
      throw new Error("liveness read exploded");
    });
    try {
      const read = readPlanningClaimLiveness(TASK_ID);
      expect(read).toBe("unreadable");
      // Capacity: a slot is charged only on positive proof.
      expect(isPlanningClaimLive(TASK_ID, read)).toBe(false);
      // Reclaim: an unprovable read refuses the destructive action (the FN-299 contract).
      expect(isPlanningClaimLiveRefusingUnreadable(TASK_ID, read)).toBe(true);
    } finally {
      unregister();
    }
  });

  it("keeps a proven-live card live even when another probe throws", () => {
    const unregisters = [
      registerPlanningLivenessProbe(() => { throw new Error("unreadable"); }),
      registerPlanningLivenessProbe((taskId) => taskId === TASK_ID),
    ];
    try {
      expect(readPlanningClaimLiveness(TASK_ID)).toBe("live");
      expect(isPlanningClaimLive(TASK_ID, readPlanningClaimLiveness(TASK_ID))).toBe(true);
    } finally {
      for (const unregister of unregisters) unregister();
    }
  });
});

/* ---------------- capacity lane: the unreadable read must not fill the cap ---------------- */

function planningStore(): TaskStore {
  const ir = {
    version: "v2",
    id: "builtin:coding",
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "WIP", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown;
  const selection = { workflowId: "builtin:coding", stepIds: [] };
  return {
    on: vi.fn(),
    off: vi.fn(),
    getTask: vi.fn(async () => undefined),
    listTasks: vi.fn(async () => []),
    getSettings: vi.fn().mockResolvedValue({}),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
    logEntry: vi.fn(async () => undefined),
  } as unknown as TaskStore;
}

function planningCard(): Task {
  return {
    id: TASK_ID,
    title: "phantom planner",
    description: "d",
    column: "todo",
    status: "planning",
    paused: false,
    userPaused: false,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  } as unknown as Task;
}

describe("capacity read — an unproven planning claim holds no slot", () => {
  it("charges no slot when the liveness probe throws, and charges one when it proves liveness", async () => {
    const throwing = registerPlanningLivenessProbe(() => {
      throw new Error("unreadable liveness read");
    });
    try {
      expect(await persistedTopLevelAgentSlotsFromStore(planningStore(), [planningCard()])).toBe(0);
    } finally {
      throwing();
    }

    const proving = registerPlanningLivenessProbe((taskId) => taskId === TASK_ID);
    try {
      expect(await persistedTopLevelAgentSlotsFromStore(planningStore(), [planningCard()])).toBe(1);
    } finally {
      proving();
    }

    // No probe at all: no planner in this process, so the durable status alone holds nothing.
    expect(await persistedTopLevelAgentSlotsFromStore(planningStore(), [planningCard()])).toBe(0);
  });
});

/* -------- owner lane: triage's own claim list is the reclaim path's planning signal -------- */

interface TriageInternals {
  finalizing: Set<string>;
  finalizingSince: Map<string, number>;
  processing: Set<string>;
  processingSince: Map<string, number>;
  markFinalizing: (taskId: string) => void;
  clearFinalizing: (taskId: string) => void;
}

function triage(): TriageProcessor {
  return new TriageProcessor(planningStore(), "/test/rufu-616", {});
}

describe("triage's claim list — one reading for the capacity lane and the reclaim lane", () => {
  it("names a card only while its handoff claim is inside the bound", () => {
    const processor = triage();
    const internals = processor as unknown as TriageInternals;
    try {
      internals.markFinalizing(TASK_ID);
      expect(processor.getPlanningTaskIds().has(TASK_ID)).toBe(true);
      expect(processor.getProcessingTaskIds().has(TASK_ID)).toBe(true);

      // Age the claim past the bound the same way the clock would, without waiting for it.
      internals.finalizingSince.set(TASK_ID, Date.now() - PLANNING_CLAIM_LIVENESS_BOUND_MS - 1_000);
      expect(processor.getPlanningTaskIds().has(TASK_ID)).toBe(false);
      expect(processor.getProcessingTaskIds().has(TASK_ID)).toBe(false);

      // The reclaim path reads exactly this list, so a dead handoff stops shielding the row here.
      expect(getTaskPlanningOrExecutionLivenessSignal(TASK_ID, {
        getPlanningTaskIds: () => processor.getPlanningTaskIds(),
      })).toBeUndefined();

      internals.clearFinalizing(TASK_ID);
      expect(internals.finalizing.size).toBe(0);
      expect(internals.finalizingSince.size).toBe(0);
    } finally {
      (processor as unknown as { dispose?: () => void }).dispose?.();
    }
  });

  it("keeps a card claimed while a real session handle backs it, past the bound", () => {
    const processor = triage();
    const internals = processor as unknown as TriageInternals & {
      activeSessions: Map<string, { dispose: () => void }>;
    };
    try {
      internals.markFinalizing(TASK_ID);
      internals.activeSessions.set(TASK_ID, { dispose: vi.fn() });
      internals.finalizingSince.set(TASK_ID, Date.now() - PLANNING_CLAIM_LIVENESS_BOUND_MS - 1_000);
      internals.processingSince.set(TASK_ID, Date.now() - PLANNING_CLAIM_LIVENESS_BOUND_MS - 1_000);

      expect(processor.getPlanningTaskIds().has(TASK_ID)).toBe(true);
      expect(getTaskPlanningOrExecutionLivenessSignal(TASK_ID, {
        getPlanningTaskIds: () => processor.getPlanningTaskIds(),
      })).toBe("planning-processor");
    } finally {
      (processor as unknown as { dispose?: () => void }).dispose?.();
    }
  });
});

/* -------- the two consumers must not disagree about the same card -------- */

describe("reclaim classifier — the shape the capacity read released is reachable there", () => {
  it("re-queues a dead planning-dispatch row once planning liveness is unproven", () => {
    const verdict = evaluateStrandedContinuationReclaim({
      item: {
        id: "wi-1",
        taskId: TASK_ID,
        kind: "task",
        state: "running",
        nodeId: "plan",
        attempt: 0,
        leaseOwner: `planning-continuation-dispatch:wi-1:0`,
        leaseExpiresAt: new Date(Date.now() - HOUR_MS).toISOString(),
        updatedAt: new Date(Date.now() - 4 * HOUR_MS).toISOString(),
      },
      taskMissing: false,
      taskTerminal: false,
      taskPaused: false,
      live: false,
      planningLive: false,
      enginePaused: false,
      stalenessMs: 4 * HOUR_MS,
      graceMs: 10 * 60 * 1000,
      now: Date.now(),
    } as never);
    expect(verdict).toMatchObject({ action: "requeue", reason: "dead-lease" });
  });

  it("refuses the same row while planning liveness is proven", () => {
    const verdict = evaluateStrandedContinuationReclaim({
      item: {
        id: "wi-1",
        taskId: TASK_ID,
        kind: "task",
        state: "running",
        nodeId: "plan",
        attempt: 0,
        leaseOwner: `planning-continuation-dispatch:wi-1:0`,
        leaseExpiresAt: new Date(Date.now() - HOUR_MS).toISOString(),
        updatedAt: new Date(Date.now() - 4 * HOUR_MS).toISOString(),
      },
      taskMissing: false,
      taskTerminal: false,
      taskPaused: false,
      live: false,
      planningLive: true,
      enginePaused: false,
      stalenessMs: 4 * HOUR_MS,
      graceMs: 10 * 60 * 1000,
      now: Date.now(),
    } as never);
    expect(verdict).toMatchObject({ action: "none", reason: "live-planning" });
  });
});
