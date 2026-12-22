/**
 * RUFU-496 — `/api/engine/status` may only claim what it can prove.
 *
 * The reported defect: `connected` was one synchronous `getEngine()` lookup, `starting` was derived
 * from a MANAGER-LOOKUP MISS rather than a real startup, and `canStart` was the constant `true`. The
 * three claims were mutually contradictory for a working project, so the reporter read a running
 * project as an outage and filed a false alarm.
 *
 * These cases pin the payload directly (the same computation the GET route answers with) across every
 * state the reason vocabulary can name, and assert the FORBIDDEN triple `{connected:false,
 * starting:true, canStart:true}` never appears for any of them.
 */
// @vitest-environment node

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, TaskStore } from "@fusion/core";
import type { EngineStartFailureRecord } from "@fusion/core";
import type { EngineCapacityProbeRecord, EngineStartAttemptInfo, EngineStartFailureRecord as EngineManagerFailureRecord, EngineStartStage } from "@fusion/engine";
import { buildEngineStatusPayload } from "../server.js";
import type { EngineStatusReason } from "../server.js";

/*
FNXC:EngineStatusTruth 2026-11-07-13:55 (RUFU-496):
The status poll must be answerable from ALREADY-OPEN stores only. Mocking the resolver keeps that
rule provable rather than merely intended: `getOrCreateProjectStore` throws here, so any code path
that reaches for a cold project store to answer a liveness question fails the suite loudly. The
open-store count is a per-double number so each case states its own liveness evidence.
*/
const registry: { entries: Array<{ projectId: string; store: TaskStore }> } = { entries: [] };

vi.mock("../project-store-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../project-store-resolver.js")>();
  return {
    ...actual,
    listRegisteredProjectStores: vi.fn(() => registry.entries),
    countRunningAgentsInStore: vi.fn(async (store: TaskStore) => (store as unknown as { __count: number }).__count),
    countRunningAgentsInRegisteredProjectStores: vi.fn(async () => ({})),
    getOrCreateProjectStore: vi.fn(() => {
      throw new Error("STATUS_MUST_NOT_OPEN_A_PROJECT_STORE");
    }),
  };
});

/** Store double: only the liveness count matters, so the count is the double. */
function storeWithRunningAgents(count: number): TaskStore {
  return { __count: count } as unknown as TaskStore;
}

function attempt(overrides: Partial<EngineStartAttemptInfo> = {}): EngineStartAttemptInfo {
  return {
    startedAt: Date.now() - 7_500,
    stage: "runtime-start",
    promise: Promise.resolve(),
    ...overrides,
  };
}

function failure(overrides: Partial<EngineManagerFailureRecord> = {}): EngineManagerFailureRecord {
  return {
    at: Date.now() - 20_000,
    stage: "singleton-acquire",
    message: "Engine start did not settle within its deadline",
    timedOut: true,
    ...overrides,
  };
}

/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
The durable record shape the CORE carrier returns (ISO instants, failureCount, host/pid), kept
name-distinct from the engine's in-memory record fixture above - the two are different types with
the same meaning.
*/
function durableFailure(overrides: Partial<EngineStartFailureRecord> = {}): EngineStartFailureRecord {
  return {
    projectId: "proj_aaa",
    at: new Date(Date.now() - 20_000).toISOString(),
    firstFailedAt: new Date(Date.now() - 90_000).toISOString(),
    updatedAt: new Date(Date.now() - 20_000).toISOString(),
    stage: "runtime-start",
    message: "Engine start did not settle within its deadline",
    timedOut: true,
    failureCount: 2,
    host: "board-host",
    pid: 4242,
    ...overrides,
  };
}

interface ManagerDouble {
  getEngine: ReturnType<typeof vi.fn>;
  has: ReturnType<typeof vi.fn>;
  getExternalEngineIds: ReturnType<typeof vi.fn>;
  getStartAttempt: ReturnType<typeof vi.fn>;
  getLastStartFailure: ReturnType<typeof vi.fn>;
  getStartBackoff: ReturnType<typeof vi.fn>;
  getCapacityProbeFailure: ReturnType<typeof vi.fn>;
  ensureEngine: ReturnType<typeof vi.fn>;
  resumeProject: ReturnType<typeof vi.fn>;
}

function managerDouble(opts: {
  engine?: unknown;
  externalIds?: string[];
  attempt?: EngineStartAttemptInfo | null;
  failure?: EngineManagerFailureRecord | null;
  backoff?: { failures: number; nextEligibleAt: number } | null;
  capacityProbe?: EngineCapacityProbeRecord | null;
} = {}): ManagerDouble {
  return {
    getEngine: vi.fn(() => opts.engine),
    has: vi.fn(() => Boolean(opts.engine) || Boolean(opts.attempt)),
    getExternalEngineIds: vi.fn(() => new Set(opts.externalIds ?? [])),
    getStartAttempt: vi.fn(() => opts.attempt ?? undefined),
    getLastStartFailure: vi.fn(() => opts.failure ?? undefined),
    getStartBackoff: vi.fn(() => opts.backoff ?? undefined),
    getCapacityProbeFailure: vi.fn(() => opts.capacityProbe ?? undefined),
    ensureEngine: vi.fn(async () => opts.engine ?? {}),
    resumeProject: vi.fn(async () => {}),
  };
}

function coreDouble(
  projectStatus: string | null = "active",
  defaultProjectId?: string,
  durableFailure?: EngineStartFailureRecord | (() => Promise<EngineStartFailureRecord | null>),
) {
  return {
    getProject: vi.fn(async (id: string) =>
      projectStatus === null ? undefined : { id, path: `/tmp/${id}`, status: projectStatus }),
    getDefaultProjectId: vi.fn(async () => defaultProjectId),
    /*
    FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268): the durable per-project record the
    board process reads. Absent by default so every pre-existing case keeps the no-record ladder;
    a rejecting thunk models the central-unreadable case that must NOT produce connected:false.
    */
    ...(durableFailure === undefined
      ? {}
      : {
        getEngineStartFailure: vi.fn(async () =>
          typeof durableFailure === "function" ? durableFailure() : durableFailure),
      }),
  };
}

/** The forbidden triple, spelled out once so every case asserts against the same contract. */
function expectNoContradictoryTriple(payload: Record<string, unknown>) {
  expect(
    payload.connected === false && payload.starting === true && payload.canStart === true,
    `forbidden {{connected:false, starting:true, canStart:true}} for ${JSON.stringify(payload.reason)}`,
  ).toBe(false);
  /*
   * FNXC:EngineStatusTruth 2026-11-07-15:25 (RUFU-496):
   * The full invariant, not just the reported triple. `canStart` is computed as "no handle, no
   * external owner, no running lanes, not paused, no attempt in flight", which means a payload that
   * offers a start can never simultaneously claim the project is live or starting. Asserting only the
   * reported triple would let the mirror-image contradiction ("connected AND free to start again")
   * ship, which is the same false offer wearing a different face.
   */
  expect(
    payload.canStart === true && (payload.connected === true || payload.starting === true),
    `forbidden {{canStart:true while connected/starting}} for ${JSON.stringify(payload.reason)}`,
  ).toBe(false);
}

beforeEach(() => {
  registry.entries = [];
});

describe("buildEngineStatusPayload — ownership and liveness", () => {
  it("reports the ordinary no-engine, no-attempt, no-lanes state as genuinely startable", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: coreDouble() as never },
    );

    expect(payload.connected).toBe(false);
    expect(payload.starting).toBe(false);
    expect(payload.canStart).toBe(true);
    expect(payload.reason).toBe("not-started");
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("reports a project with a live handle as connected and never startable", async () => {
    const engine = { getTaskStore: () => storeWithRunningAgents(0) };
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble({ engine }) as never, centralCore: coreDouble() as never },
    );

    expect(payload.connected).toBe(true);
    expect(payload.engineHandle).toBe(true);
    expect(payload.starting).toBe(false);
    expect(payload.canStart).toBe(false);
    // The healthy state carries no alarm reason at all.
    expect(payload.reason).toBeUndefined();
    // An idle-but-live project answers 0 rather than nothing: the store IS open.
    expect(payload.runningAgentCount).toBe(0);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("reports a project owned by another process as connected and never startable", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ externalIds: ["proj_aaa"] }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.connected).toBe(true);
    expect(payload.externallyOwned).toBe(true);
    expect(payload.engineHandle).toBe(false);
    expect(payload.canStart).toBe(false);
    expect(payload.reason).toBe("externally-owned");
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("reports an externally owned project as the reason even when a stale failure exists", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ externalIds: ["proj_aaa"], failure: failure() }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.reason).toBe("externally-owned");
    expect(payload.connected).toBe(true);
  });

  it("reports a project whose lanes are proven running as connected, never startable, and why", async () => {
    // No engine handle in THIS process: the proof of life is the already-open store's agent rows.
    registry.entries = [{ projectId: "proj_aaa", store: storeWithRunningAgents(2) }];
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: coreDouble() as never },
    );

    expect(payload.connected).toBe(true);
    expect(payload.runningAgentCount).toBe(2);
    expect(payload.engineHandle).toBe(false);
    expect(payload.canStart).toBe(false);
    // This is the exact state the old payload rendered as a false outage.
    expect(payload.reason).toBe("live-without-handle");
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  /*
   * FNXC:EngineStatusTruth 2026-11-07-13:55 (RUFU-496) - SYMPTOM VERIFICATION:
   * The reported reproduction, as an assertion. `getEngine()` returns falsy for a project whose
   * durable work is demonstrably in flight, and the old payload answered
   * `{connected:false, starting:true, canStart:true}` - "not running, currently starting, free to
   * start again" - which is what made a running project look like an outage. The contract that kills
   * it: liveness proven from the store makes `connected` true, `starting` false, `canStart` false, and
   * names the state as `live-without-handle` rather than presenting it as not running.
   */
  it("does not present a handle-miss on a live project as not running (reported symptom)", async () => {
    registry.entries = [{ projectId: "proj_e70af3a5554a4f03", store: storeWithRunningAgents(1) }];
    const payload = await buildEngineStatusPayload(
      "proj_e70af3a5554a4f03",
      { engineManager: managerDouble() as never, centralCore: coreDouble() as never },
    );

    expect(payload.connected, "a live project must never read as disconnected").toBe(true);
    expect(payload.starting).toBe(false);
    expect(payload.canStart, "a live project must never be offered for another start").toBe(false);
    expect(payload.reason).not.toBe("not-started");
    expect(payload.reason).toBe("live-without-handle");
    // The old derivation produced `starting:true` from exactly this lookup miss. Prove the miss happened.
    expect(payload.engineHandle).toBe(false);
  });

  /*
   * FNXC:EngineStatusTruth 2026-11-07-13:55 (RUFU-496) - SURFACE ENUMERATION (mesh / multi-node):
   * A project whose work runs on another NODE is indistinguishable from a genuinely idle one: the
   * singleton lock is per-host and no store is open here. The honest answer is to claim nothing -
   * `runningAgentCount` stays absent - rather than fabricate a cross-node liveness verdict.
   */
  it("claims nothing about a project it can neither see nor own, and says the count is unknown", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_remote_node",
      { engineManager: managerDouble() as never, centralCore: coreDouble("active") as never },
    );

    expect(payload.engineHandle).toBe(false);
    expect(payload.externallyOwned).toBe(false);
    expect("runningAgentCount" in payload).toBe(false);
    expect(payload.connected).toBe(false);
    expect(payload.reason).toBe("not-started");
  });
});

describe("buildEngineStatusPayload — unknown is not zero", () => {
  it("leaves runningAgentCount absent rather than 0 when no store is open for the project", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: coreDouble("active") as never },
    );

    expect("runningAgentCount" in payload).toBe(false);
    expect(payload.runningAgentCount).toBeUndefined();
    // An unknown count contributes no liveness claim, so the project stays startable.
    expect(payload.connected).toBe(false);
    expect(payload.canStart).toBe(true);
  });

  it("never opens a project store to answer a status request", async () => {
    const resolver = await import("../project-store-resolver.js");

    await buildEngineStatusPayload(
      "proj_unopened",
      { engineManager: managerDouble() as never, centralCore: coreDouble("active") as never },
    );

    expect(resolver.getOrCreateProjectStore).not.toHaveBeenCalled();
  });

  it("counts from the launch default store only when the central id matches the request", async () => {
    const defaultStore = storeWithRunningAgents(1);
    const payload = await buildEngineStatusPayload(
      "proj_default",
      { engineManager: managerDouble() as never, centralCore: coreDouble("active", "proj_default") as never },
      defaultStore,
    );

    expect(payload.runningAgentCount).toBe(1);
    expect(payload.reason).toBe("live-without-handle");

    const other = await buildEngineStatusPayload(
      "proj_other",
      { engineManager: managerDouble() as never, centralCore: coreDouble("active", "proj_default") as never },
      defaultStore,
    );
    expect("runningAgentCount" in other).toBe(false);
  });
});

describe("buildEngineStatusPayload — a real start attempt", () => {
  it("reports starting with age and stage, and withholds the offer to start", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ attempt: attempt({ stage: "singleton-acquire" }) }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.starting).toBe(true);
    expect(payload.reason).toBe("starting");
    expect(payload.canStart).toBe(false);
    expect(payload.connected).toBe(false);
    expect(payload.startingStage).toBe("singleton-acquire");
    expect(typeof payload.startingAgeMs).toBe("number");
    expect(payload.startingAgeMs).toBeGreaterThanOrEqual(7_500);
    expect(payload.startingSince).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("never reports canStart while starting, for every stage the attempt can be blocked on", async () => {
    const stages: EngineStartStage[] = [
      "registry-read",
      "working-directory",
      "startup-concurrency",
      "singleton-acquire",
      "runtime-start",
      "started-hook",
      "complete",
    ];

    for (const stage of stages) {
      const payload = await buildEngineStatusPayload(
        "proj_aaa",
        {
          engineManager: managerDouble({ attempt: attempt({ stage }) }) as never,
          centralCore: coreDouble() as never,
        },
      );
      expect(payload.starting).toBe(true);
      expect(payload.canStart).toBe(false);
      expect(payload.startingStage).toBe(stage);
      expectNoContradictoryTriple(payload as Record<string, unknown>);
    }
  });

  it("reports a recorded start failure with its reason instead of a bare not-started", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ failure: failure({ stage: "runtime-start" }) }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.reason).toBe("start-failed");
    expect(payload.connected).toBe(false);
    expect(payload.starting).toBe(false);
    // Backoff has released the project, so a manual start is genuinely offered again.
    expect(payload.canStart).toBe(true);
    expect(payload.lastStartFailure?.stage).toBe("runtime-start");
    expect(payload.lastStartFailure?.timedOut).toBe(true);
    expect(payload.lastStartFailure?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  /*
  FNXC:EngineStartDiagnostics 2026-12-18-18:05 (RUFU-1309):
  The classification rides the wire ONLY where the engine observed it: the in-memory record carries
  the closed cause plus its own evidence, the durable row never claims a cause, and an in-flight
  attempt names its last observed phase. Absence stays absence - no field is ever fabricated.
  */
  it("carries the in-memory failure classification onto the wire", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({
          attempt: attempt({ phase: "applySchema", phaseAgeMs: 4_321 }),
          failure: failure({
            stage: "startup-concurrency",
            cause: "advisory-lock-wait",
            lockKey: "fusion:sqlite-migration-state",
          }),
        }) as never,
        centralCore: coreDouble() as never,
      },
    );

    /*
    FNXC:EngineStartDiagnostics 2026-12-18-18:40 (RUFU-1309):
    The full spec shape: the in-flight attempt carries its observed phase and age, and the failure
    carries the closed cause with its own evidence (the lock key for a lock wait).
    */
    expect(payload.startingPhase).toBe("applySchema");
    expect(payload.startingPhaseAgeMs).toBe(4_321);
    expect(payload.lastStartFailure?.cause).toBe("advisory-lock-wait");
    expect(payload.lastStartFailure?.lockKey).toBe("fusion:sqlite-migration-state");
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("names the refused phase of a store-open refusal on the wire", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({
          failure: failure({
            stage: "startup-concurrency",
            cause: "store-open-refused",
            phase: "connect",
          }),
        }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.reason).toBe("start-failed");
    expect(payload.lastStartFailure?.cause).toBe("store-open-refused");
    expect(payload.lastStartFailure?.phase).toBe("connect");
    expect(payload.lastStartFailure?.lockKey).toBeUndefined();
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("never claims a cause from the durable record", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({}) as never,
        centralCore: coreDouble("active", undefined, durableFailure()) as never,
      },
    );

    expect(payload.reason).toBe("start-failed");
    expect(payload.lastStartFailure?.cause).toBeUndefined();
    expect(payload.lastStartFailure?.phase).toBeUndefined();
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("names the last observed phase of an in-flight attempt", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({
          attempt: attempt({ phase: "applySchema", phaseAgeMs: 12_345 }),
        }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.starting).toBe(true);
    expect(payload.startingPhase).toBe("applySchema");
    expect(payload.startingPhaseAgeMs).toBe(12_345);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("leaves the in-flight phase fields absent while no phase was observed", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ attempt: attempt() }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.starting).toBe(true);
    expect(payload.startingPhase).toBeUndefined();
    expect(payload.startingPhaseAgeMs).toBeUndefined();
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  /*
  FNXC:EngineStartAttemptTruth 2026-11-28-07:01 (RUFU-1235):
  `lastStartFailure` alone answers "what happened last". The manager had always also computed how
  many attempts had failed in a row and when the next one may run, and no surface could read either,
  so "is it coming back or is it dead until the next restart?" needed the journal. These cases pin
  the two fields and the two ways they must NOT appear.
  */
  it("names the retry count and the next attempt alongside the failure", async () => {
    const nextAt = Date.now() + 60_000;
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({
          failure: failure({ stage: "startup-concurrency" }),
          backoff: { failures: 3, nextEligibleAt: nextAt },
        }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.reason).toBe("start-failed");
    expect(payload.failureCount).toBe(3);
    expect(payload.nextAttemptAt).toBe(new Date(nextAt).toISOString());
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("withholds the retry count and next attempt from a project this process runs", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({
          engine: {},
          backoff: { failures: 2, nextEligibleAt: Date.now() + 60_000 },
        }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.connected).toBe(true);
    expect(payload.reason).toBeUndefined();
    expect(payload.failureCount).toBeUndefined();
    expect(payload.nextAttemptAt).toBeUndefined();
  });

  it("says when a project's capacity numbers came from the fallback read", async () => {
    const at = Date.now() - 90_000;
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({
          capacityProbe: {
            at,
            failures: 2,
            message: "Timed out waiting for the fusion:sqlite-migration-state advisory lock",
            fellBackTo: "registry-snapshot",
          },
        }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.capacityProbe).toBeDefined();
    expect(payload.capacityProbe?.fellBackTo).toBe("registry-snapshot");
    expect(payload.capacityProbe?.failures).toBe(2);
    expect(payload.capacityProbe?.at).toBe(new Date(at).toISOString());
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("publishes the failed boundary and hung state without masking live lanes", async () => {
    const at = Date.now() - 90_000;
    registry.entries = [{ projectId: "proj_aaa", store: storeWithRunningAgents(2) }];
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({
          capacityProbe: {
            at,
            failures: 1,
            message: "Startup capacity probe exceeded 25ms at store-boot",
            fellBackTo: "registry-snapshot",
            boundary: "store-boot",
            timedOut: true,
          },
        }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.connected).toBe(true);
    expect(payload.reason).toBe("live-without-handle");
    expect(payload.capacityProbe).toMatchObject({
      boundary: "store-boot",
      timedOut: true,
      failures: 1,
      fellBackTo: "registry-snapshot",
    });
  });

  it("adds no probe fields for a healthy read or the manager-free arm", async () => {
    const healthy = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble({ engine: { getTaskStore: () => storeWithRunningAgents(0) } }) as never, centralCore: coreDouble() as never },
    );
    const managerFree = await buildEngineStatusPayload("proj_aaa", undefined);

    expect(healthy.capacityProbe).toBeUndefined();
    expect(managerFree).not.toHaveProperty("capacityProbe");
  });

  it("reports no capacity degradation while the live read is healthy", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble({ engine: {} }) as never, centralCore: coreDouble() as never },
    );

    expect(payload.capacityProbe).toBeUndefined();
  });

  it("prefers a live attempt over a stale failure record", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ attempt: attempt(), failure: failure() }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.reason).toBe("starting");
    expect(payload.starting).toBe(true);
    expect(payload.canStart).toBe(false);
  });
});

describe("buildEngineStatusPayload — ownership boundaries and unchanged states", () => {
  it("reports a deliberately paused project as paused: not startable, but resumable", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: coreDouble("paused") as never },
    );

    expect(payload.reason).toBe("paused");
    // Starting is the wrong verb for a paused project; the resume path owns it.
    expect(payload.canStart).toBe(false);
    expect(payload.canResume).toBe(true);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("withholds the offer to start when the registry row cannot be read", async () => {
    const unreadableCore = {
      getProject: vi.fn(async () => {
        throw new Error("registry unreachable");
      }),
      getDefaultProjectId: vi.fn(async () => undefined),
    };
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: unreadableCore as never },
    );

    // An unreadable registry is not a claim that the engine is down.
    expect(payload.connected).toBe(false);
    expect(payload.canStart).toBe(false);
  });

  it("keeps the dashboard-only and no-project states unchanged", async () => {
    const dashboardOnly = await buildEngineStatusPayload("proj_aaa", undefined);
    expect(dashboardOnly.reason).toBe("dashboard-only");
    expect(dashboardOnly.connected).toBe(false);
    expect(dashboardOnly.starting).toBe(false);
    expect(dashboardOnly.canStart).toBe(false);
    /*
    FNXC:EngineStartDiagnostics 2026-12-18-18:40 (RUFU-1309):
    A process with no engine manager cannot know the new facts, so they are ABSENT from the
    manager-free payload - never null, never a zero-filled 0. An invented 0 would be the same lie
    RUFU-938 removed ("unknown" reported as a measurement).
    */
    expect("startingPhase" in dashboardOnly).toBe(false);
    expect("startingPhaseAgeMs" in dashboardOnly).toBe(false);
    expect(dashboardOnly.lastStartFailure).toBeUndefined();

    const noProject = await buildEngineStatusPayload(undefined, { engineManager: managerDouble() as never });
    expect(noProject.reason).toBe("no-project");
    expect(noProject.connected).toBe(false);
    expect(noProject.starting).toBe(false);
    expect(noProject.canStart).toBe(false);
    expect("projectId" in noProject).toBe(false);
  });

  it("degrades to today's payload when the attempt carries no observed phase", async () => {
    /*
    FNXC:EngineStartDiagnostics 2026-12-18-18:40 (RUFU-1309):
    A manager double that reports an attempt WITHOUT the new phase fields (the pre-RUFU-1309 shape,
    or a boot that has not completed a phase yet) must produce today's payload unchanged: the new
    keys are absent, not null and not 0. The additions degrade rather than crash.
    */
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ attempt: attempt() }) as never,
        centralCore: coreDouble() as never,
      },
    );

    expect(payload.starting).toBe(true);
    expect("startingPhase" in payload).toBe(false);
    expect("startingPhaseAgeMs" in payload).toBe(false);
    expect(payload.startingStage).toBe("runtime-start");
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });
});

describe("buildEngineStatusPayload — the forbidden triple is unrepresentable", () => {
  /**
   * Rather than trust the ladder's wording, enumerate every state the vocabulary can name and check
   * the triple against each one. A future state added to the ladder has to be added here too.
   */
  const states: Array<{ name: string; manager: () => ManagerDouble; core: () => unknown }> = [
    { name: "not-started", manager: () => managerDouble(), core: () => coreDouble("active") },
    { name: "starting", manager: () => managerDouble({ attempt: attempt() }), core: () => coreDouble("active") },
    { name: "start-failed", manager: () => managerDouble({ failure: failure() }), core: () => coreDouble("active") },
    {
      name: "externally-owned",
      manager: () => managerDouble({ externalIds: ["proj_aaa"] }),
      core: () => coreDouble("active"),
    },
    { name: "live-without-handle", manager: () => managerDouble(), core: () => coreDouble("active") },
    { name: "paused", manager: () => managerDouble(), core: () => coreDouble("paused") },
    { name: "handle", manager: () => managerDouble({ engine: { getTaskStore: () => storeWithRunningAgents(0) } }), core: () => coreDouble("active") },
    { name: "dashboard-only", manager: () => undefined as never, core: () => coreDouble("active") },
  ];

  for (const state of states) {
    it(`never offers a start while claiming the project is live or starting - state: ${state.name}`, async () => {
      if (state.name === "live-without-handle") registry.entries = [{ projectId: "proj_aaa", store: storeWithRunningAgents(3) }];
      const manager = state.manager();
      const payload = state.name === "dashboard-only"
        ? await buildEngineStatusPayload("proj_aaa", undefined)
        : await buildEngineStatusPayload("proj_aaa", { engineManager: manager as never, centralCore: state.core() as never });

      expectNoContradictoryTriple(payload as Record<string, unknown>);
      registry.entries = [];
    });
  }

  it("never offers a start for a global read that names no project", async () => {
    // The no-project branch is reached by a dashboard opened without a project selection.
    expectNoContradictoryTriple(
      (await buildEngineStatusPayload(undefined, { engineManager: managerDouble() as never })) as Record<string, unknown>,
    );
  });

  it("names every reason the payload can carry from the declared vocabulary", async () => {
    const declared: EngineStatusReason[] = [
      "dashboard-only",
      "no-project",
      "not-started",
      "starting",
      "start-failed",
      "externally-owned",
      "live-without-handle",
      "paused",
    ];
    expect(declared).toContain("dashboard-only");
    expect(declared).toContain("no-project");

    const payloads = await Promise.all([
      buildEngineStatusPayload("proj_aaa", { engineManager: managerDouble({ attempt: attempt() }) as never, centralCore: coreDouble() as never }),
      buildEngineStatusPayload("proj_aaa", { engineManager: managerDouble({ failure: failure() }) as never, centralCore: coreDouble() as never }),
      buildEngineStatusPayload("proj_aaa", { engineManager: managerDouble({ externalIds: ["proj_aaa"] }) as never, centralCore: coreDouble() as never }),
      buildEngineStatusPayload("proj_aaa", { engineManager: managerDouble() as never, centralCore: coreDouble("paused") as never }),
    ]);

    for (const payload of payloads) {
      expect(declared).toContain(payload.reason as EngineStatusReason);
    }
  });
});

/**
 * RUFU-938 — a `--no-engine` process answering for a project it does not own.
 *
 * Measured 2026-11-12 in the split deployment (UI-only host on one port, real engine host on another,
 * one shared database): this builder returned its whole answer from the structural fact "I have no
 * engine manager", before computing any liveness signal. The same process was simultaneously able to
 * report `inFlightAgentCount: 1` for the project, so the UI drew "AI engine is not running" and
 * "Run `fn serve`" over a board whose agents were running — remediation that would take down the
 * engine it describes.
 *
 * Every case below passes NO `engineManager`, which is the mode under test: there is no collaborator
 * here that could start an engine, and the resolver mock above throws from `getOrCreateProjectStore`,
 * so an answer that tried to open a project (or reach a manager) to prove liveness fails loudly
 * instead of quietly succeeding.
 */
describe("buildEngineStatusPayload — a UI-only (--no-engine) process", () => {
  /** Presence double: records the ids it was asked about so "we never asked" stays provable. */
  function presenceDouble(live: boolean | ((projectId: string) => boolean)) {
    const probe = vi.fn(async (projectId: string) =>
      typeof live === "function" ? live(projectId) : live);
    return { probe, seen: (): string[] => probe.mock.calls.map(([id]) => id) };
  }

  it("reports the project live when an already-open store proves its lanes are up", async () => {
    registry.entries = [{ projectId: "proj_aaa", store: storeWithRunningAgents(1) }];
    const presence = presenceDouble(false);

    const payload = await buildEngineStatusPayload("proj_aaa", {
      enginePresenceProbe: presence.probe,
    } as never);

    expect(payload.connected).toBe(true);
    expect(payload.reason).toBe("live-without-handle");
    expect(payload.engineHandle).toBe(false);
    expect(payload.externallyOwned).toBe(false);
    expect(payload.runningAgentCount).toBe(1);
    // The false offer is the whole defect: a live project must never look startable.
    expect(payload.canStart).toBe(false);
    expect(payload.canResume).toBe(false);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("reports the project live when another process holds its engine singleton, with no lanes busy", async () => {
    // The idle split deployment: nothing happens to be running, yet the engine is provably alive on
    // this machine. An agent count alone would report this as down until work arrived.
    registry.entries = [{ projectId: "proj_aaa", store: storeWithRunningAgents(0) }];
    const presence = presenceDouble(true);

    const payload = await buildEngineStatusPayload("proj_aaa", {
      enginePresenceProbe: presence.probe,
    } as never);

    expect(presence.seen()).toEqual(["proj_aaa"]);
    expect(payload.connected).toBe(true);
    expect(payload.reason).toBe("externally-owned");
    expect(payload.externallyOwned).toBe(true);
    expect(payload.engineHandle).toBe(false);
    // A foreign-owned engine is not this process's to start, and not its to resume either.
    expect(payload.canStart).toBe(false);
    expect(payload.canResume).toBe(false);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("stays not-live when neither manager-free signal proves anything", async () => {
    // The opposite error the spec forbids: claiming a live engine without evidence. With no open
    // store and no live singleton, the payload must remain the honest "cannot see an engine".
    registry.entries = [];
    const presence = presenceDouble(false);

    const payload = await buildEngineStatusPayload("proj_aaa", {
      enginePresenceProbe: presence.probe,
      centralCore: coreDouble("active") as never,
    } as never);

    expect(payload.connected).toBe(false);
    expect(payload.reason).toBe("dashboard-only");
    expect(payload.starting).toBe(false);
    expect(payload.canStart).toBe(false);
    expect(payload.canResume).toBe(false);
    // Unknown stays unknown: an unopened store contributes no count, never a fabricated zero.
    expect("runningAgentCount" in payload).toBe(false);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("treats a presence probe that throws as no evidence, not as a live engine", async () => {
    registry.entries = [];
    const hostileProbe = vi.fn(async () => {
      throw new Error("PROBE_MUST_NOT_FAIL_THE_REQUEST");
    });

    const payload = await buildEngineStatusPayload("proj_aaa", {
      enginePresenceProbe: hostileProbe,
    } as never);

    expect(payload.connected).toBe(false);
    expect(payload.reason).toBe("dashboard-only");
    expect(payload.canStart).toBe(false);
  });

  it("withholds resume from a paused project in a process that has nothing to resume it with", async () => {
    // The manager branch offers `canResume` for a paused project because it can call `resumeProject`.
    // A UI-only process must not grow that affordance just because it now reads liveness.
    registry.entries = [];
    const payload = await buildEngineStatusPayload("proj_aaa", {
      enginePresenceProbe: vi.fn(async () => false),
      centralCore: coreDouble("paused") as never,
    } as never);

    expect(payload.canResume).toBe(false);
    expect(payload.connected).toBe(false);
  });

  it("keeps a manager-free request that names no project on the unchanged dashboard-only answer", async () => {
    const payload = await buildEngineStatusPayload(undefined, {
      enginePresenceProbe: vi.fn(async () => true),
    } as never);

    // No project named means nothing to probe; this arm is byte-identical to the pre-fix answer.
    expect(payload.reason).toBe("dashboard-only");
    expect(payload.connected).toBe(false);
    expect("projectId" in payload).toBe(false);
  });
});

/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268) - SYMPTOM VERIFICATION:
The RUFU-1004 forensics reproduction, at the payload seam. A project with a durable engine-start
failure record AND a leftover review-lane task row (so `lanesRunning` is true) AND no engine handle
must stop answering `connected:true` from the leftover row: the record wins, `runningAgentCount`
stays reported honestly, and the retry affordance exists (`canStart:true`) so the operator has a
control instead of a shrug. Every honest state enumerated in Surface Enumeration stays here too.
*/
describe("buildEngineStatusPayload — durable start failure (RUFU-1268)", () => {
  it("a recorded failure outranks leftover lane rows: not connected, named reason, start offered", async () => {
    registry.entries = [{ projectId: "proj_aaa", store: storeWithRunningAgents(2) }];
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: coreDouble("active", undefined, durableFailure()) as never },
    );

    expect(payload.connected).toBe(false);
    expect(payload.reason).toBe("start-failed");
    expect(payload.lastStartFailure).toMatchObject({ stage: "runtime-start", timedOut: true });
    expect(payload.lastStartFailure!.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The count is still the honest one; only the liveness CLAIM derived from the leftover rows is removed.
    expect(payload.runningAgentCount).toBe(2);
    // The retry affordance falls out of the demoted lane term, not a second opinion.
    expect(payload.canStart).toBe(true);
    expectNoContradictoryTriple(payload as Record<string, unknown>);
  });

  it("a held engine handle wins over the record: the record is not shown", async () => {
    const engine = { getTaskStore: () => storeWithRunningAgents(0) };
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble({ engine }) as never, centralCore: coreDouble("active", undefined, durableFailure()) as never },
    );

    expect(payload.connected).toBe(true);
    expect(payload.engineHandle).toBe(true);
    expect(payload.reason).toBeUndefined();
    expect(payload.lastStartFailure).toBeUndefined();
  });

  it("a live external singleton wins over the record: the record is not shown", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ externalIds: ["proj_aaa"] }) as never,
        centralCore: coreDouble("active", undefined, durableFailure()) as never,
      },
    );

    expect(payload.connected).toBe(true);
    expect(payload.reason).toBe("externally-owned");
    expect(payload.lastStartFailure).toBeUndefined();
  });

  it("an in-flight attempt keeps its reason and the record rides as context", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ attempt: attempt() }) as never,
        centralCore: coreDouble("active", undefined, durableFailure()) as never,
      },
    );

    expect(payload.starting).toBe(true);
    expect(payload.reason).toBe("starting");
    expect(payload.lastStartFailure).toBeDefined();
    expect(payload.canStart).toBe(false);
  });

  it("a paused project keeps paused: pause clears the record, and the race-safe mirror agrees", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: coreDouble("paused", undefined, durableFailure()) as never },
    );

    expect(payload.reason).toBe("paused");
    expect(payload.connected).toBe(false);
  });

  it("an unreadable central store falls back to today's ladder, never to connected:false", async () => {
    registry.entries = [{ projectId: "proj_aaa", store: storeWithRunningAgents(2) }];
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble() as never,
        centralCore: coreDouble("active", undefined, () => Promise.reject(new Error("central down"))) as never,
      },
    );

    // The lane evidence stands on its own: absence of the record is never an outage claim.
    expect(payload.connected).toBe(true);
    expect(payload.reason).toBe("live-without-handle");
    expect(payload.lastStartFailure).toBeUndefined();
  });

  it("an in-memory failure still wins and the durable read adds nothing on top", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      {
        engineManager: managerDouble({ failure: failure(), backoff: { failures: 1, nextEligibleAt: Date.now() + 30_000 } }) as never,
        centralCore: coreDouble("active", undefined, durableFailure({ message: "different writer", failureCount: 9 })) as never,
      },
    );

    expect(payload.reason).toBe("start-failed");
    expect(payload.connected).toBe(false);
    expect(payload.lastStartFailure!.message).toBe("Engine start did not settle within its deadline");
    expect(payload.failureCount).toBe(1);
  });

  it("a durable-only failure carries the writer's failure count when no in-memory backoff exists", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: coreDouble("active", undefined, durableFailure({ failureCount: 4 })) as never },
    );

    expect(payload.reason).toBe("start-failed");
    expect(payload.connected).toBe(false);
    expect(payload.failureCount).toBe(4);
    // nextAttemptAt stays absent: only the writing process knows its reconciliation schedule.
    expect(payload.nextAttemptAt).toBeUndefined();
  });

  it("no record leaves the manager arm byte-identical to today", async () => {
    const payload = await buildEngineStatusPayload(
      "proj_aaa",
      { engineManager: managerDouble() as never, centralCore: coreDouble() as never },
    );

    expect(payload.connected).toBe(false);
    expect(payload.reason).toBe("not-started");
    expect(payload.canStart).toBe(true);
    expect(payload.lastStartFailure).toBeUndefined();
    expect(payload.failureCount).toBeUndefined();
  });
});
