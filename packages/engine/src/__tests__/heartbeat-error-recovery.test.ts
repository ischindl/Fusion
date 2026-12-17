import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Agent, AgentHeartbeatRun, AgentStore, TaskStore } from "@fusion/core";
import { readHeartbeatRecoveryState, throttleBackoffMs, THROTTLE_BACKOFF_CAP_MS, THROTTLE_BACKOFF_FLOOR_MS } from "@fusion/core";
import { createBudgetStatus } from "./heartbeat-test-helpers.js";

vi.mock("../logger.js", async () => {
  const { createMockLogger, formatMockError } = await import("./heartbeat-test-helpers.js");
  return {
    createLogger: vi.fn(() => createMockLogger()),
    heartbeatLog: createMockLogger(),
    formatError: formatMockError,
  };
});

vi.mock("../pi.js", () => ({
  createFnAgent: vi.fn(),
  describeModel: vi.fn().mockReturnValue("mock-provider/mock-model"),
  promptWithFallback: vi.fn(async (session: { prompt: (prompt: string) => Promise<void> }, prompt: string) => {
    await session.prompt(prompt);
  }),
}));

vi.mock("../agents/agent-session-helpers.js", async () => {
  const actual = await vi.importActual<typeof import("../agents/agent-session-helpers.js")>("../agents/agent-session-helpers.js");
  const pi = await import("../pi.js");
  return {
    ...actual,
    createResolvedAgentSession: vi.fn(async () => ({
      session: await pi.createFnAgent(),
      sessionFile: undefined,
      runtimeId: "mock",
      wasConfigured: true,
    })),
  };
});

import { createFnAgent } from "../pi.js";
import {
  buildHeartbeatErrorRecoveryMetadata,
  HEARTBEAT_ERROR_RECOVERY_METADATA_KEY,
  HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON,
  HEARTBEAT_ERROR_UNRECOVERABLE_PAUSE_REASON,
  HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
  HeartbeatMonitor,
  HeartbeatTriggerScheduler,
  incrementHeartbeatErrorRecoveryMetadata,
  armHeartbeatThrottleCooldown,
  buildHeartbeatErrorRecoveryMetadataPreservingThrottle,
  isErrorRecoveryEligible,
  isHeartbeatErrorRecoverable,
  isHeartbeatThrottleCooldownActive,
  isModelUnavailableParkRecoveryEligible,
  readHeartbeatErrorRetryCount,
  resetHeartbeatErrorRecoveryMetadata,
  resolveErrorRecoveryLimit,
} from "../agent-heartbeat.js";
import { isOperatorActionableAgentError } from "../errors/transient-error-detector.js";

const mockedCreateFnAgent = vi.mocked(createFnAgent);

const baseAgent = (patch: Partial<Agent> = {}): Agent => ({
  id: "agent-recovery",
  name: "Recovery Agent",
  role: "executor",
  state: "error",
  soul: "Keeps durable heartbeat agents healthy",
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-11T00:00:00.000Z",
  metadata: {},
  runtimeConfig: { enabled: true },
  ...patch,
}) as Agent;

function createNoTaskStore(settings: Record<string, unknown> = {}): TaskStore {
  return {
    getSettings: vi.fn().mockResolvedValue(settings),
    selectNextTaskForAgent: vi.fn().mockResolvedValue(null),
    listTasks: vi.fn().mockResolvedValue([]),
    getTaskDocuments: vi.fn().mockResolvedValue([]),
    recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
  } as unknown as TaskStore;
}

function createAgentStore(agent: Agent): AgentStore & { agent: Agent; runs: Map<string, AgentHeartbeatRun> } {
  let runSeq = 0;
  const runs = new Map<string, AgentHeartbeatRun>();
  const store = {
    agent,
    runs,
    recordHeartbeat: vi.fn().mockResolvedValue(undefined),
    getAgent: vi.fn(async () => store.agent),
    getCachedAgent: vi.fn(() => store.agent),
    listAgents: vi.fn(async () => [store.agent]),
    on: vi.fn(),
    off: vi.fn(),
    updateAgentState: vi.fn(async (_agentId: string, state: Agent["state"]) => {
      store.agent = { ...store.agent, state };
      return store.agent;
    }),
    updateAgent: vi.fn(async (_agentId: string, updates: Partial<Agent>) => {
      store.agent = { ...store.agent, ...updates };
      return store.agent;
    }),
    getBudgetStatus: vi.fn().mockResolvedValue(createBudgetStatus()),
    startHeartbeatRun: vi.fn(async () => {
      runSeq += 1;
      const run = {
        id: `run-${runSeq}`,
        agentId: store.agent.id,
        source: "timer",
        startedAt: new Date().toISOString(),
        endedAt: null,
        status: "active",
      } as AgentHeartbeatRun;
      runs.set(run.id, run);
      return run;
    }),
    saveRun: vi.fn(async (run: AgentHeartbeatRun) => {
      runs.set(run.id, run);
    }),
    getRunDetail: vi.fn(async (_agentId: string, runId: string) => runs.get(runId) ?? null),
    endHeartbeatRun: vi.fn(async (_runId: string) => undefined),
    appendRunLog: vi.fn().mockResolvedValue(undefined),
    getActiveHeartbeatRun: vi.fn().mockResolvedValue(null),
    getRecentRuns: vi.fn().mockResolvedValue([]),
    getRatingSummary: vi.fn().mockResolvedValue(undefined),
    claimTaskForAgent: vi.fn().mockResolvedValue({ ok: false, reason: "task_not_found" }),
    assignTask: vi.fn().mockResolvedValue(agent),
    syncExecutionTaskLink: vi.fn().mockResolvedValue(undefined),
    getAgentsByReportsTo: vi.fn().mockResolvedValue([]),
    getLastBlockedState: vi.fn().mockResolvedValue(null),
    setLastBlockedState: vi.fn().mockResolvedValue(undefined),
    clearLastBlockedState: vi.fn().mockResolvedValue(undefined),
  } as unknown as AgentStore & { agent: Agent; runs: Map<string, AgentHeartbeatRun> };
  return store;
}

function createSession(promptImpl: () => Promise<void>) {
  return {
    prompt: vi.fn(promptImpl),
    dispose: vi.fn(),
    subscribe: vi.fn(),
    model: { provider: "mock", id: "mock-model" },
  };
}

describe("heartbeat error-recovery primitives", () => {
  /*
  FNXC:ReviewLaneDispatch 2026-12-17-14:15 (RUFU-916):
  This cause is NOT operator-actionable today: a durable agent dying on "Model is unavailable" falls to
  the generic RECOVERABLE branch (bare `error` + bounded auto-retry, then
  `agent:error-retry-exhausted`), and never to an `error-unrecoverable` park. Do NOT change this
  classification to a durable park without RUFU-286's cooldown shape (throttleStreak + cooldownUntilAt):
  the cause self-clears without operator action (measured on RUFU-540 — the models answered normally at
  the next dispatch 5 h 18 min later), so an unrecoverable park would strand a card on infrastructure
  nobody can repair from the card. The recorded sentence shape is the reviewer lane's; the bare
  provider sentence is what a heartbeat session would throw.
  */
  it("does not classify the no-usable-model cause as operator-actionable", () => {
    expect(isOperatorActionableAgentError("Code Review failed before producing a verdict: [400]: Upstream request failed: Model is unavailable. [oc/mimo-v2.5-free (400)]")).toBe(false);
    expect(isOperatorActionableAgentError("[400]: Upstream request failed: Model is unavailable.")).toBe(false);
    // The adjacent operator-actionable classes keep their own shapes (control).
    expect(isOperatorActionableAgentError("invalid api key")).toBe(true);
    expect(isOperatorActionableAgentError("403 unauthorized")).toBe(true);
  });

  it("resolves a minimum bounded retry limit from optional settings", () => {
    expect(resolveErrorRecoveryLimit(undefined)).toBe(5);
    expect(resolveErrorRecoveryLimit({ heartbeatErrorRecoveryAttempts: 3 } as never)).toBe(3);
    expect(resolveErrorRecoveryLimit({ heartbeatErrorRecoveryAttempts: 0 } as never)).toBe(1);
    expect(resolveErrorRecoveryLimit({ heartbeatErrorRecoveryAttempts: Number.NaN } as never)).toBe(5);
  });

  it("reads, increments, and resets the shared counter without clobbering unrelated metadata", () => {
    const agent = baseAgent({ metadata: { heartbeatTimerRepair: { repairedAt: "now" } } });
    expect(readHeartbeatErrorRetryCount(agent)).toBe(0);

    const incremented = incrementHeartbeatErrorRecoveryMetadata(agent);
    expect(incremented.heartbeatTimerRepair).toEqual({ repairedAt: "now" });
    expect(readHeartbeatErrorRetryCount({ metadata: incremented })).toBe(1);

    const forced = buildHeartbeatErrorRecoveryMetadata({ metadata: incremented }, 4);
    expect(readHeartbeatErrorRetryCount({ metadata: forced })).toBe(4);

    const legacySweepMetadata = {
      ...forced,
      durableErrorRecovery: { attempts: 5, exhausted: true },
    };
    expect(readHeartbeatErrorRetryCount({ metadata: legacySweepMetadata })).toBe(5);

    const reset = resetHeartbeatErrorRecoveryMetadata({ metadata: legacySweepMetadata });
    expect(reset.heartbeatTimerRepair).toEqual({ repairedAt: "now" });
    expect(reset.durableErrorRecovery).toBeUndefined();
    expect(readHeartbeatErrorRetryCount({ metadata: reset })).toBe(0);
    expect(reset[HEARTBEAT_ERROR_RECOVERY_METADATA_KEY]).toMatchObject({ consecutiveAttempts: 0 });
  });

  /*
  FNXC:ProviderThrottleIsTransient 2026-09-30-13:30 (RUFU-286):
  The throttle-cooldown state contract, pinned where both the writer (engine helpers) and
  the reader (shared core leaf) meet: exponential wait bounded by the shared constants, a
  pending re-probe that survives unrelated budget writes, and a reset that only a success does.
  */
  it("doubles the throttle backoff from the shared floor to the shared cap", () => {
    expect(THROTTLE_BACKOFF_FLOOR_MS).toBe(60_000);
    expect(THROTTLE_BACKOFF_CAP_MS).toBe(900_000);
    expect([1, 2, 3, 4, 5, 6].map((streak) => throttleBackoffMs(streak))).toEqual([
      60_000, 120_000, 240_000, 480_000, 900_000, 900_000,
    ]);
    // A missing/legacy streak must never produce a zero-length (hot-loop) cooldown.
    expect(throttleBackoffMs(0)).toBe(THROTTLE_BACKOFF_FLOOR_MS);
    expect(throttleBackoffMs(-3)).toBe(THROTTLE_BACKOFF_FLOOR_MS);
  });

  it("arms a throttle cooldown that raises the streak, waits the backoff, and keeps the burned budget", () => {
    const now = Date.parse("2026-09-30T12:00:00.000Z");
    const agent = baseAgent({
      metadata: {
        heartbeatTimerRepair: { repairedAt: "now" },
        [HEARTBEAT_ERROR_RECOVERY_METADATA_KEY]: { consecutiveAttempts: 2, updatedAt: "2026-09-30T11:00:00.000Z" },
      },
    });

    const first = armHeartbeatThrottleCooldown(agent, now);
    expect(first.throttleStreak).toBe(1);
    expect(first.backoffMs).toBe(THROTTLE_BACKOFF_FLOOR_MS);
    expect(first.cooldownUntilAt).toBe(new Date(now + 60_000).toISOString());
    // A cooldown deferral burns no budget unit: the burned attempts survive untouched.
    expect(readHeartbeatErrorRetryCount({ metadata: first.metadata })).toBe(2);
    expect(first.metadata.heartbeatTimerRepair).toEqual({ repairedAt: "now" });

    const second = armHeartbeatThrottleCooldown({ metadata: first.metadata }, now + 60_000);
    expect(second.throttleStreak).toBe(2);
    expect(second.cooldownUntilAt).toBe(new Date(now + 60_000 + 120_000).toISOString());
    expect(readHeartbeatErrorRetryCount({ metadata: second.metadata })).toBe(2);

    // A legacy `durableErrorRecovery` pool burned by the self-healing sweep is not shrunk.
    const legacyArmed = armHeartbeatThrottleCooldown(
      { metadata: { durableErrorRecovery: { attempts: 4, exhausted: false } } },
      now,
    );
    expect(readHeartbeatErrorRetryCount({ metadata: legacyArmed.metadata })).toBe(4);
  });

  it("treats a malformed or absent recovery row as no active cooldown instead of throwing", () => {
    // Each row is a different malformation; `throttleStreak` says what the reader may trust.
    const malformed: Array<{ case: string; agent: Parameters<typeof readHeartbeatRecoveryState>[0]; throttleStreak: number }> = [
      { case: "absent row", agent: {}, throttleStreak: 0 },
      { case: "null metadata", agent: { metadata: null }, throttleStreak: 0 },
      { case: "row is a string", agent: { metadata: { heartbeatErrorRecovery: "garbage" } }, throttleStreak: 0 },
      { case: "string-typed counts", agent: { metadata: { heartbeatErrorRecovery: { consecutiveAttempts: "3", throttleStreak: null } } }, throttleStreak: 0 },
      { case: "unparseable horizon", agent: { metadata: { heartbeatErrorRecovery: { throttleStreak: 2, cooldownUntilAt: "not-a-date" } } }, throttleStreak: 2 },
      { case: "non-string horizon", agent: { metadata: { heartbeatErrorRecovery: { throttleStreak: 2, cooldownUntilAt: 123 } } }, throttleStreak: 2 },
    ];
    for (const { case: label, agent, throttleStreak } of malformed) {
      expect(() => readHeartbeatRecoveryState(agent)).not.toThrow();
      const state = readHeartbeatRecoveryState(agent);
      // An unreadable horizon is never an active cooldown, and never an invented count.
      expect(state, label).toMatchObject({ consecutiveAttempts: 0, throttleStreak, cooldownUntilAt: null });
      expect(state.updatedAt, label).toBeNull();
      expect(isHeartbeatThrottleCooldownActive(agent), label).toBe(false);
    }
    // A well-formed but already-elapsed horizon is inactive too, without discarding the streak.
    const elapsed = { metadata: { heartbeatErrorRecovery: { throttleStreak: 3, cooldownUntilAt: "2020-01-01T00:00:00.000Z" } } };
    expect(isHeartbeatThrottleCooldownActive(elapsed)).toBe(false);
    expect(readHeartbeatRecoveryState(elapsed).throttleStreak).toBe(3);
  });

  it("keeps a pending cooldown through a budget increment and drops it only on a success reset", () => {
    const now = Date.parse("2026-09-30T12:00:00.000Z");
    const armed = armHeartbeatThrottleCooldown(baseAgent(), now);

    // The rebuild trap: a budget write from another lane mid-cooldown must not cancel the
    // scheduled re-probe, or the cooldown silently becomes an immediate retry storm.
    const incremented = incrementHeartbeatErrorRecoveryMetadata({ metadata: armed.metadata }, now + 30_000);
    expect(readHeartbeatErrorRetryCount({ metadata: incremented })).toBe(1);
    expect(readHeartbeatRecoveryState({ metadata: incremented }).throttleStreak).toBe(1);
    expect(isHeartbeatThrottleCooldownActive({ metadata: incremented }, now + 30_000)).toBe(true);

    // A restart-preserving budget write keeps the episode; an elapsed horizon drops it.
    const preserved = buildHeartbeatErrorRecoveryMetadataPreservingThrottle({ metadata: armed.metadata }, 3, now + 30_000);
    expect(readHeartbeatRecoveryState({ metadata: preserved })).toMatchObject({
      consecutiveAttempts: 3,
      throttleStreak: 1,
      cooldownUntilAt: armed.cooldownUntilAt,
    });
    const afterHorizon = buildHeartbeatErrorRecoveryMetadataPreservingThrottle({ metadata: armed.metadata }, 3, now + 61_000);
    expect(readHeartbeatRecoveryState({ metadata: afterHorizon }).cooldownUntilAt).toBeNull();

    // Only a genuine success clears the episode.
    const reset = resetHeartbeatErrorRecoveryMetadata({ metadata: armed.metadata });
    expect(readHeartbeatRecoveryState({ metadata: reset })).toMatchObject({
      consecutiveAttempts: 0,
      throttleStreak: 0,
      cooldownUntilAt: null,
    });
  });

  it("only marks durable runtime-enabled under-budget transient error agents eligible", () => {
    expect(isErrorRecoveryEligible(baseAgent({ lastError: "socket hang up" }), 5)).toBe(true);
    expect(isErrorRecoveryEligible(baseAgent({ state: "active", lastError: "socket hang up" }), 5)).toBe(false);
    expect(isErrorRecoveryEligible(baseAgent({ runtimeConfig: { enabled: false }, lastError: "socket hang up" }), 5)).toBe(false);
    expect(isErrorRecoveryEligible(baseAgent({ metadata: { agentKind: "task-worker" }, lastError: "socket hang up" }), 5)).toBe(false);
    expect(isErrorRecoveryEligible(baseAgent({ metadata: buildHeartbeatErrorRecoveryMetadata(baseAgent(), 5), lastError: "socket hang up" }), 5)).toBe(false);
    expect(isErrorRecoveryEligible(baseAgent({ lastError: "invalid api key" }), 5)).toBe(false);
    expect(isErrorRecoveryEligible(baseAgent({ lastError: "model gpt-x not found" }), 5)).toBe(false);
    expect(isErrorRecoveryEligible(baseAgent({ lastError: "quota exceeded" }), 5)).toBe(false);
    expect(isErrorRecoveryEligible(baseAgent({ lastError: "billing issue: payment required" }), 5)).toBe(false);
    expect(isErrorRecoveryEligible(baseAgent({ lastError: "SyntaxError: Unexpected token" }), 5)).toBe(true);
    expect(isErrorRecoveryEligible(baseAgent({ lastError: "" }), 5)).toBe(true);
    // OAuth token-rotation 401s are transient credential rotations, not operator problems.
    expect(isErrorRecoveryEligible(baseAgent({ lastError: 'Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"},"request_id":"req_011CcxRi9mwx1NrZmX9qN7p2"}' }), 5)).toBe(true);
    expect(isErrorRecoveryEligible(baseAgent({ lastError: '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token does not meet scope requirements"}}' }), 5)).toBe(false);
    expect(isHeartbeatErrorRecoverable({ lastError: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/deleted/node_modules/@runfusion/fusion/dist/bin.js' imported from /tmp/deleted/packages/engine/src/pi.ts" })).toBe(false);
  });

  it("admits under-budget heartbeat-model-unavailable parks for auto-recovery even when lastError is operator-actionable", () => {
    const parked = baseAgent({
      state: "paused",
      pauseReason: HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
      lastError: 'No API key for provider: anthropic. Configure credentials for provider "anthropic" in settings, then resume the agent.',
    });
    expect(isModelUnavailableParkRecoveryEligible(parked, 5)).toBe(true);
    expect(isErrorRecoveryEligible(parked, 5)).toBe(true);
    expect(isHeartbeatErrorRecoverable(parked)).toBe(false);
    expect(isErrorRecoveryEligible({
      ...parked,
      metadata: buildHeartbeatErrorRecoveryMetadata(parked, 5),
    }, 5)).toBe(false);
    expect(isErrorRecoveryEligible({
      ...parked,
      pauseReason: "manual",
    }, 5)).toBe(false);
  });
});

describe("HeartbeatMonitor error-state recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedCreateFnAgent.mockReset();
  });

  it("reproduces a failed run, then clears error state and retries on the next heartbeat", async () => {
    const firstSession = createSession(async () => { throw new Error("socket hang up"); });
    const secondSession = createSession(async () => undefined);
    mockedCreateFnAgent.mockResolvedValueOnce(firstSession as never).mockResolvedValueOnce(secondSession as never);
    const store = createAgentStore(baseAgent({ state: "active", lastError: undefined }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });
    expect(store.agent.state).toBe("error");
    expect(store.agent.lastError).toContain("socket hang up");

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(secondSession.prompt).toHaveBeenCalledTimes(1);
    expect(store.agent.state).toBe("active");
    expect(store.agent.lastError).toBeUndefined();
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
    expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:auto-recover-error-state",
      target: store.agent.id,
      metadata: expect.objectContaining({ attempt: 1, limit: 5 }),
    }));
  });

  it("keeps an agent active when a heartbeat move races a soft-delete", async () => {
    const deletedAt = "2026-07-13T10:18:51.000Z";
    const raceMessage = `Task FN-8004 is soft-deleted (deletedAt=${deletedAt}) and cannot be read or mutated`;
    const store = createAgentStore(baseAgent({
      state: "active",
      lastError: "previous failure",
      metadata: buildHeartbeatErrorRecoveryMetadata(baseAgent(), 3),
    }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });
    const run = await monitor.startRun(store.agent.id, { source: "timer" });

    await monitor.completeRun(store.agent.id, run.id, { status: "failed", errorMessage: raceMessage });

    expect(store.agent.state).toBe("active");
    expect(store.agent.lastError).toBeUndefined();
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
    expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:heartbeat-move-skipped-soft-delete",
      target: store.agent.id,
      metadata: expect.objectContaining({
        agentId: store.agent.id,
        taskId: "FN-8004",
        deletedAt,
        moveAttemptedAt: expect.any(String),
        source: "timer",
      }),
    }));
    expect(store.updateAgentState).not.toHaveBeenCalledWith(store.agent.id, "error");
    expect(store.updateAgentState).not.toHaveBeenCalledWith(store.agent.id, "paused");
  });

  it("recognizes a soft-delete race from stderrExcerpt without making empty failures benign", async () => {
    const raceMessage = "Task FN-8004 is soft-deleted (deletedAt=2026-07-13T10:18:51.000Z) and cannot be read or mutated";
    const raceStore = createAgentStore(baseAgent({ state: "active" }));
    const raceMonitor = new HeartbeatMonitor({ store: raceStore, taskStore: createNoTaskStore(), rootDir: process.cwd() });
    const raceRun = await raceMonitor.startRun(raceStore.agent.id, { source: "timer" });

    await raceMonitor.completeRun(raceStore.agent.id, raceRun.id, { status: "failed", stderrExcerpt: raceMessage });

    expect(raceStore.agent.state).toBe("active");
    expect(raceStore.agent.lastError).toBeUndefined();

    const emptyStore = createAgentStore(baseAgent({ state: "active" }));
    const emptyMonitor = new HeartbeatMonitor({ store: emptyStore, taskStore: createNoTaskStore(), rootDir: process.cwd() });
    const emptyRun = await emptyMonitor.startRun(emptyStore.agent.id, { source: "timer" });
    await emptyMonitor.completeRun(emptyStore.agent.id, emptyRun.id, { status: "failed" });

    expect(emptyStore.agent.state).toBe("error");
    expect(emptyStore.agent.lastError).toBe("Run failed");
  });

  it("keeps genuine failed heartbeat runs on the existing error path", async () => {
    const store = createAgentStore(baseAgent({ state: "active" }));
    const monitor = new HeartbeatMonitor({ store, taskStore: createNoTaskStore(), rootDir: process.cwd() });
    const run = await monitor.startRun(store.agent.id, { source: "timer" });

    await monitor.completeRun(store.agent.id, run.id, { status: "failed", errorMessage: "socket hang up" });

    expect(store.agent.state).toBe("error");
    expect(store.agent.lastError).toBe("socket hang up");
  });

  it("auto-retries a false heartbeat-model-unavailable park on the next heartbeat without operator Retry", async () => {
    const session = createSession(async () => undefined);
    mockedCreateFnAgent.mockResolvedValueOnce(session as never);
    const store = createAgentStore(baseAgent({
      state: "paused",
      pauseReason: HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
      lastError: 'No API key for provider: anthropic. Configure credentials for provider "anthropic" in settings, then resume the agent.',
    }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(store.agent.state).toBe("active");
    expect(store.agent.lastError).toBeUndefined();
    expect(store.agent.pauseReason).toBeUndefined();
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
    expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:auto-recover-error-state",
      target: store.agent.id,
      metadata: expect.objectContaining({ attempt: 1, limit: 5, source: "timer" }),
    }));
  });

  it("keeps an exhausted heartbeat-model-unavailable park parked with the same pause reason", async () => {
    const store = createAgentStore(baseAgent({
      state: "paused",
      pauseReason: HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
      lastError: 'No API key for provider: anthropic. Configure credentials for provider "anthropic" in settings, then resume the agent.',
      metadata: buildHeartbeatErrorRecoveryMetadata(baseAgent(), 5),
    }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    const result = await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(result.status).toBe("completed");
    expect(result.resultJson).toMatchObject({
      reason: HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
      attempts: 5,
      limit: 5,
    });
    expect(store.agent.state).toBe("paused");
    expect(store.agent.pauseReason).toBe(HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON);
    expect(mockedCreateFnAgent).not.toHaveBeenCalled();
    expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:error-retry-exhausted",
      target: store.agent.id,
    }));
  });

  it("treats a generic first-run heartbeat failure as recoverable and auto-recovers on the next heartbeat", async () => {
    const genericError = "Failed to start agent session: spawn ENOENT";
    const firstSession = createSession(async () => { throw new Error(genericError); });
    const secondSession = createSession(async () => undefined);
    mockedCreateFnAgent.mockResolvedValueOnce(firstSession as never).mockResolvedValueOnce(secondSession as never);
    const store = createAgentStore(baseAgent({ state: "active", lastError: undefined }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(store.agent.state).toBe("error");
    expect(store.agent.lastError).toContain(genericError);
    expect(store.agent.pauseReason).toBeUndefined();
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
    expect(taskStore.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:error-parked-unrecoverable",
    }));

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(secondSession.prompt).toHaveBeenCalledTimes(1);
    expect(store.agent.state).toBe("active");
    expect(store.agent.lastError).toBeUndefined();
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
    expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:auto-recover-error-state",
      target: store.agent.id,
      metadata: expect.objectContaining({ attempt: 1, limit: 5, source: "timer" }),
    }));
  });

  it.each([
    "invalid api key",
    '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token does not meet scope requirements"}}',
    "model gpt-x not found",
    "quota exceeded",
    "billing issue: payment method required",
  ])("parks an operator-actionable error state instead of auto-recovering or stranding it: %s", async (lastError) => {
    const session = createSession(async () => undefined);
    mockedCreateFnAgent.mockResolvedValueOnce(session as never);
    const store = createAgentStore(baseAgent({ lastError }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(session.prompt).not.toHaveBeenCalled();
    expect(store.agent.state).toBe("paused");
    expect(store.agent.lastError).toBe(lastError);
    expect(store.agent.pauseReason).toBe(HEARTBEAT_ERROR_UNRECOVERABLE_PAUSE_REASON);
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
    expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:error-parked-unrecoverable",
      target: store.agent.id,
      metadata: expect.objectContaining({ agentId: store.agent.id, source: "timer" }),
    }));
    expect(taskStore.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:auto-recover-error-state",
    }));
  });

  it.each([
    ["invalid api key", "invalid api key"],
    ["OAuth scope", '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token does not meet scope requirements"}}'],
    ["model not found", "model gpt-x not found"],
  ])("parks a first-run operator-actionable failure immediately with an explicit reason: %s", async (_name, errorMessage) => {
    mockedCreateFnAgent.mockResolvedValueOnce(createSession(async () => {
      throw new Error(errorMessage);
    }) as never);
    const store = createAgentStore(baseAgent({ state: "active", lastError: undefined }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(store.agent.state).toBe("paused");
    expect(store.agent.lastError).toContain(errorMessage);
    expect(store.agent.pauseReason).toBe(HEARTBEAT_ERROR_UNRECOVERABLE_PAUSE_REASON);
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
    expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:error-parked-unrecoverable",
      target: store.agent.id,
      metadata: expect.objectContaining({ agentId: store.agent.id, source: "timer" }),
    }));
  });

  /*
  FNXC:AgentHeartbeat 2026-07-12-20:10:
  Regression for the OAuth token-rotation incident: a mid-run 401
  "authentication_error: Invalid authentication credentials" must be retried
  IN-RUN (withRateLimitRetry transient-auth budget) so a routine ~8h Claude Max
  token rotation never fails the heartbeat run, and — if it still escapes —
  must classify as a recoverable error (bare `error` + bounded auto-retry),
  never an operator-actionable "error-unrecoverable" park.
  */
  it("retries a transient OAuth token-rotation 401 in-run and completes without entering error state", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let resolveFirstPrompt!: () => void;
      const firstPromptStarted = new Promise<void>((resolve) => { resolveFirstPrompt = resolve; });
      const session = createSession(async () => {
        calls += 1;
        if (calls === 1) {
          resolveFirstPrompt();
          throw new Error('Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"},"request_id":"req_011CcxRi9mwx1NrZmX9qN7p2"}');
        }
      });
      mockedCreateFnAgent.mockResolvedValueOnce(session as never);
      const store = createAgentStore(baseAgent({ state: "active", lastError: undefined }));
      const taskStore = createNoTaskStore();
      const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

      const heartbeat = monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });
      await firstPromptStarted;
      /*
      FNXC:EngineTests 2026-07-18-07:25:
      FN-8271 replaces thirty one-second fake-timer polls with an explicit first-prompt synchronization followed by one deterministic timer drain. Waiting for the initial mocked prompt guarantees the transient-auth retry timer exists before `runAllTimersAsync`, avoiding thirty real async yields under shard load.
      */
      await vi.runAllTimersAsync();
      await heartbeat;

      expect(session.prompt).toHaveBeenCalledTimes(2);
      expect(store.agent.state).toBe("active");
      expect(store.agent.lastError).toBeUndefined();
      expect(taskStore.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "agent:error-parked-unrecoverable",
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a persistent rotation-shaped 401 recoverable (bare error, no unrecoverable park)", async () => {
    vi.useFakeTimers();
    try {
      const rotation401 = 'Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"},"request_id":"req_011CcxRi9mwx1NrZmX9qN7p2"}';
      let resolveFirstPrompt!: () => void;
      const firstPromptStarted = new Promise<void>((resolve) => { resolveFirstPrompt = resolve; });
      mockedCreateFnAgent.mockResolvedValueOnce(createSession(async () => {
        resolveFirstPrompt();
        throw new Error(rotation401);
      }) as never);
      const store = createAgentStore(baseAgent({ state: "active", lastError: undefined }));
      const taskStore = createNoTaskStore();
      const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

      const heartbeat = monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });
      await firstPromptStarted;
      // Exhaust the known two-retry transient-auth budget in one deterministic fake-time drain.
      await vi.runAllTimersAsync();
      await heartbeat;

      expect(store.agent.state).toBe("error");
      expect(store.agent.pauseReason).toBeUndefined();
      expect(isErrorRecoveryEligible(store.agent, 5)).toBe(true);
      expect(taskStore.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "agent:error-parked-unrecoverable",
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves runtime-disabled operator-actionable error agents excluded from timer recovery", async () => {
    const session = createSession(async () => undefined);
    mockedCreateFnAgent.mockResolvedValueOnce(session as never);
    const store = createAgentStore(baseAgent({ runtimeConfig: { enabled: false }, lastError: "invalid api key" }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(session.prompt).not.toHaveBeenCalled();
    expect(store.agent.state).toBe("error");
    expect(store.agent.pauseReason).toBeUndefined();
    expect(taskStore.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:error-parked-unrecoverable",
    }));
  });

  it("parks the agent paused as retry-exhausted after a persistent generic error consumes the bounded recovery budget", async () => {
    mockedCreateFnAgent
      .mockResolvedValueOnce(createSession(async () => { throw new Error("Unexpected end of JSON input 1"); }) as never)
      .mockResolvedValueOnce(createSession(async () => { throw new Error("Unexpected end of JSON input 2"); }) as never);
    const store = createAgentStore(baseAgent({ metadata: {}, lastError: "Unexpected end of JSON input" }));
    const taskStore = createNoTaskStore({ heartbeatErrorRecoveryAttempts: 2 });
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });
    expect(store.agent.state).toBe("error");
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(1);

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(store.agent.state).toBe("paused");
    expect(store.agent.pauseReason).toBe(HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON);
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(2);
    expect(mockedCreateFnAgent).toHaveBeenCalledTimes(2);
    expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:error-retry-exhausted",
      target: store.agent.id,
      metadata: expect.objectContaining({ attempts: 2, limit: 2 }),
    }));
  });

  it("parks an exhausted agent through the real timer scheduler path", async () => {
    vi.useFakeTimers();
    let scheduler: HeartbeatTriggerScheduler | undefined;
    try {
      mockedCreateFnAgent
        .mockResolvedValueOnce(createSession(async () => { throw new Error("socket hang up 1"); }) as never)
        .mockResolvedValueOnce(createSession(async () => { throw new Error("socket hang up 2"); }) as never);
      const store = createAgentStore(baseAgent({
        runtimeConfig: { enabled: true, heartbeatIntervalMs: 1_000 },
        lastError: "socket hang up",
      }));
      const taskStore = createNoTaskStore({ heartbeatErrorRecoveryAttempts: 2 });
      const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });
      const triggerPromises: Array<Promise<unknown>> = [];
      scheduler = new HeartbeatTriggerScheduler(
        store,
        (agentId, source) => {
          const run = monitor.executeHeartbeat({ agentId, source });
          triggerPromises.push(run);
          return run;
        },
        taskStore,
      );

      scheduler.start();
      scheduler.registerAgent(store.agent.id, store.agent.runtimeConfig!);
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.allSettled(triggerPromises.splice(0));
      expect(store.agent.state).toBe("error");
      expect(readHeartbeatErrorRetryCount(store.agent)).toBe(1);
      expect(scheduler.getRegisteredAgents()).toContain(store.agent.id);

      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.allSettled(triggerPromises.splice(0));
      expect(store.agent.state).toBe("paused");
      expect(store.agent.pauseReason).toBe(HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON);
      expect(readHeartbeatErrorRetryCount(store.agent)).toBe(2);
      expect(mockedCreateFnAgent).toHaveBeenCalledTimes(2);
      expect(taskStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "agent:error-retry-exhausted",
        target: store.agent.id,
        metadata: expect.objectContaining({ attempts: 2, limit: 2 }),
      }));

      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.allSettled(triggerPromises.splice(0));
      expect(mockedCreateFnAgent).toHaveBeenCalledTimes(2);
      expect(scheduler.getRegisteredAgents()).not.toContain(store.agent.id);
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.allSettled(triggerPromises.splice(0));
      expect(mockedCreateFnAgent).toHaveBeenCalledTimes(2);
      scheduler.stop();
    } finally {
      scheduler?.stop();
      vi.useRealTimers();
    }
  });

  it("suppresses stale worktree module-resolution errors instead of naively retrying or parking unrecoverable", async () => {
    const staleError = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/deleted/node_modules/@runfusion/fusion/dist/bin.js' imported from /tmp/deleted/packages/engine/src/pi.ts";
    const session = createSession(async () => undefined);
    mockedCreateFnAgent.mockResolvedValueOnce(session as never);
    const store = createAgentStore(baseAgent({ lastError: staleError }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(session.prompt).not.toHaveBeenCalled();
    expect(store.agent.state).toBe("error");
    expect(store.agent.pauseReason).toBeUndefined();
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
    expect(taskStore.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:auto-recover-error-state",
    }));
    expect(taskStore.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "agent:error-parked-unrecoverable",
    }));
  });

  it("resets the recovery budget after a successful run", async () => {
    const session = createSession(async () => undefined);
    mockedCreateFnAgent.mockResolvedValueOnce(session as never);
    const store = createAgentStore(baseAgent({
      lastError: "socket hang up",
      metadata: buildHeartbeatErrorRecoveryMetadata(baseAgent(), 3),
    }));
    const taskStore = createNoTaskStore();
    const monitor = new HeartbeatMonitor({ store, taskStore, rootDir: process.cwd() });

    await monitor.executeHeartbeat({ agentId: store.agent.id, source: "timer" });

    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(store.agent.state).toBe("active");
    expect(store.agent.lastError).toBeUndefined();
    expect(readHeartbeatErrorRetryCount(store.agent)).toBe(0);
  });
});
