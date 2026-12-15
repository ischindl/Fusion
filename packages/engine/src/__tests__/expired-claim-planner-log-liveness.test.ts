/*
FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
SYMPTOM ACCEPTANCE — the exact RUFU-1154 shape (measured 2026-12-03T14:20:51Z on production main@ac951c97fd).

A live planner session sat on a claim whose lease expired 2h07m before its last write because no renewal
write ever landed after install: agent-log with 890 lines, last work row 14 seconds old, work item state
`running`, `lease_expires_at` 2026-12-03T12:11:29Z, `updated_at` frozen at 2026-12-03T12:01:33Z, owner
`triage:RUFU-1154:triage-RUFU-1154-1796297849235-mwnw`. The expired-claim sweep's verdict for that row
shape (no branch named, no lane leg, no terminal gate verdict) is `retire` via `lane-leg-clean` — a verdict
that cannot distinguish "still working on the spec" from "never started" — and the in-process liveness
triple is provably blind to a worktree-less planner (FN-299/RUFU-470).

This suite reproduces that construction against `reconcileExpiredWorkItemClaims` and asserts both
directions of the fix:
  1. PROTECT: a fresh triage-lane log withholds the claim — outcome `live-planner-log`, zero git probes,
     zero writes of any kind (no retire, no park/fence, no History, no audit row).
  2. RECLAIM: the SAME construction with the log silent past the shared 40-minute floor still flows to the
     existing evidence/verdict path and IS reclaimed (no RUFU-1222 regression). The fix protects liveness;
     it never grants immunity.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, WorkflowWorkItem } from "@fusion/core";
import {
  reconcileExpiredWorkItemClaims,
  type ExpiredClaimStore,
} from "../self-healing/expired-claim-reconciliation.js";
import { PLANNER_LOG_SILENCE_FLOOR_MS } from "../workflows/claim-liveness.js";

// The incident clock: 2026-12-03T14:20:51Z, the moment the measurement was taken.
const NOW = Date.parse("2026-12-03T14:20:51.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** The RUFU-1154 work item, verbatim from the incident row. */
function incidentClaim(): WorkflowWorkItem {
  return {
    id: "wri_rufu_1154",
    kind: "task",
    taskId: "RUFU-1154",
    nodeId: "plan",
    state: "running",
    leaseOwner: "triage:RUFU-1154:triage-RUFU-1154-1796297849235-mwnw",
    // Dead 2h09m before the measurement; the row clock frozen 2h19m before it.
    leaseExpiresAt: "2026-12-03T12:11:29.000Z",
    updatedAt: "2026-12-03T12:01:33.000Z",
  } as WorkflowWorkItem;
}

/** The card: live shape, no pause, no fence. `isTaskExecutionLive` returns false — the FN-299-blind planner. */
function incidentCard(): Task {
  return {
    id: "RUFU-1154",
    column: "todo",
    status: "planning",
    userPaused: false,
    paused: false,
    externalBlock: null,
    branch: null,
    worktree: null,
  } as unknown as Task;
}

interface HarnessOptions {
  /** The planner-log freshness answer the injected reader gives. */
  lastActivityAt: number | undefined;
}

function harness(options: HarnessOptions) {
  const claim = incidentClaim();
  const calls = {
    retired: [] as Array<{ itemId: string; expectedLeaseOwner: string | null; lastError: string }>,
    updated: [] as Array<{ taskId: string }>,
    logged: [] as Array<{ taskId: string }>,
    audit: [] as Array<{ mutationType: string }>,
    probes: [] as string[],
    legs: [] as string[],
  };
  const store: ExpiredClaimStore = {
    getSettings: async () => ({}),
    getTask: async () => incidentCard(),
    getWorkflowWorkItem: async () => claim,
    listLapsedWorkItemClaims: async () => [claim],
    retireLapsedWorkItemClaim: async (input) => {
      calls.retired.push({ itemId: input.itemId, expectedLeaseOwner: input.expectedLeaseOwner, lastError: input.lastError });
      return { ...claim, state: "failed", lastError: input.lastError } as WorkflowWorkItem;
    },
    updateTask: async (taskId) => {
      calls.updated.push({ taskId });
      return incidentCard();
    },
    logEntry: async (taskId) => {
      calls.logged.push({ taskId });
    },
    recordRunAuditEvent: async (input) => {
      calls.audit.push(input as { mutationType: string });
    },
  };
  return {
    store,
    calls,
    deps: {
      store,
      rootDir: "/repo",
      isTaskExecutionLive: () => false,
      now: () => NOW,
      plannerLogFreshness: async () => options.lastActivityAt,
      inspectLeg: async () => {
        calls.legs.push("leg");
        return "missing-directory" as const;
      },
      probeUnmerged: async (branch: string) => {
        calls.probes.push(branch);
        return 0;
      },
    },
  };
}

describe("RUFU-1154 symptom acceptance: the incident shape against reconcileExpiredWorkItemClaims", () => {
  it("PROTECT: a fresh planner log withholds the claim — zero probes, zero writes of any kind", async () => {
    // The incident: last agent-log work row 14 seconds before the sweep ran.
    const h = harness({ lastActivityAt: Date.parse("2026-12-03T14:20:37.193Z") });
    const result = await reconcileExpiredWorkItemClaims(h.deps);

    expect(result.outcomes).toContain("live-planner-log");
    expect(result.resolved).toBe(0);
    expect(result.parked).toBe(0);
    // Zero git probes and zero leg reads: the leg withholds BEFORE evidence gathering.
    expect(h.calls.probes).toEqual([]);
    expect(h.calls.legs).toEqual([]);
    // Zero writes: no retire, no park/fence (updateTask), no History (logEntry), no audit row.
    expect(h.calls.retired).toEqual([]);
    expect(h.calls.updated).toEqual([]);
    expect(h.calls.logged).toEqual([]);
    expect(h.calls.audit).toEqual([]);
  });

  it("RECLAIM: the same claim with a log silent past the shared floor IS reclaimed (no RUFU-1222 regression)", async () => {
    // Silent past the 40-minute floor: the last planner row predates the measurement by more than the floor.
    const silentAt = NOW - PLANNER_LOG_SILENCE_FLOOR_MS - 60_000;
    const h = harness({ lastActivityAt: silentAt });
    const result = await reconcileExpiredWorkItemClaims(h.deps);

    expect(result.outcomes).toContain("retired-clean");
    expect(h.calls.retired).toHaveLength(1);
    expect(h.calls.retired[0]).toMatchObject({
      itemId: "wri_rufu_1154",
      expectedLeaseOwner: "triage:RUFU-1154:triage-RUFU-1154-1796297849235-mwnw",
    });
    // The existing evidence/verdict flow ran for it: the incident row's shape (no branch, no leg, no gate
    // verdict) decides `lane-leg-clean` exactly as it did before the leg existed. The fix protects liveness;
    // it never grants immunity.
    expect(h.calls.retired[0].lastError).toContain("lane-leg-clean");
    expect(h.calls.logged).toHaveLength(1);
    expect(h.calls.audit).toHaveLength(1);
  });

  it("UNPROVABLE: a reader that refuses never closes the claim", async () => {
    const h = harness({ lastActivityAt: undefined });
    const result = await reconcileExpiredWorkItemClaims(h.deps);

    expect(result.outcomes).toEqual(["candidate-gate"]);
    expect(h.calls.retired).toEqual([]);
    expect(h.calls.updated).toEqual([]);
    expect(h.calls.logged).toEqual([]);
    expect(h.calls.audit).toEqual([]);
    expect(h.calls.probes).toEqual([]);
  });

  it("the freshness reader is consulted exactly once per planning-lane candidate", async () => {
    const h = harness({ lastActivityAt: Date.parse("2026-12-03T14:20:37.193Z") });
    const freshness = vi.fn(async () => Date.parse("2026-12-03T14:20:37.193Z"));
    const result = await reconcileExpiredWorkItemClaims({ ...h.deps, plannerLogFreshness: freshness });

    expect(result.outcomes).toContain("live-planner-log");
    expect(freshness).toHaveBeenCalledTimes(1);
    expect(freshness).toHaveBeenCalledWith("RUFU-1154");
  });
});