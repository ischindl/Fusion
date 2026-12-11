/*
FNXC:ChatStaleSweepPause 2026-12-10-22:16 (RUFU-510):
Pause-time engine-free sweep of stale in-flight chat generations. A paused project has no
SelfHealingManager pass, so the RUFU-144 30-minute-floor sweep only reached it via store open.
`ProjectEngineManager.pauseProject` now runs the SAME shared core sweep over the engine's
project-scoped ChatStore before `engine.stop()`: provably-stale flags are cleared and counted,
young rows survive, a throwing chat store never fails the pause, and NO auto-continue is wired
(the engine lane stays the only continuation authority). These tests drive the real manager with
a fake engine seam and a mocked `ChatStore` from `@fusion/core` (the real one needs a live PG
layer), mirroring the mocking posture of `project-engine-manager.test.ts`.
*/
import { describe, it, expect, vi, beforeEach } from "vitest";

// Stub out the per-machine singleton lock so tests do not bind real sockets.
vi.mock("../project/engine-singleton-lock.js", () => ({
  acquireEngineSingleton: vi.fn().mockResolvedValue({
    release: vi.fn().mockResolvedValue(undefined),
    socketPath: "/tmp/test.sock",
    lockFilePath: "/tmp/test.lock",
  }),
  EngineAlreadyRunningError: class EngineAlreadyRunningError extends Error {},
}));

/*
FNXC:ChatStaleSweepPause 2026-12-10-22:16 (RUFU-510):
The fake engine's TaskStore carries a truthy `asyncLayer` stand-in (chat persistence is
PostgreSQL-only) plus a `recordRunAuditEvent` sink so the pause-time audit row is countable.
`getTaskStoreImpl` lets each case shape the store: with a layer, without a layer, or throwing.
*/
const { engineState } = vi.hoisted(() => ({
  engineState: {
    getTaskStoreImpl: null as null | (() => unknown),
    stopCalls: 0,
  },
}));

vi.mock("../project-engine.js", () => {
  return {
    ProjectEngine: vi.fn().mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockResolvedValue(undefined),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockImplementation(() => {
          if (engineState.getTaskStoreImpl) return engineState.getTaskStoreImpl();
          return {
            projectId: config.projectId,
            asyncLayer: { projectId: config.projectId },
            recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
          };
        }),
        getHeartbeatMonitor: vi.fn().mockReturnValue(undefined),
        getHeartbeatTriggerScheduler: vi.fn().mockReturnValue(undefined),
        getAutomationStore: vi.fn().mockReturnValue(undefined),
        getRuntime: vi.fn().mockReturnValue({
          getMissionAutopilot: vi.fn().mockReturnValue(undefined),
          getMissionExecutionLoop: vi.fn().mockReturnValue(undefined),
        }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        onMerge: vi.fn().mockResolvedValue(undefined),
        _config: config,
      };
    }),
  };
});

/*
FNXC:ChatStaleSweepPause 2026-12-10-22:16 (RUFU-510):
`ChatStore` is replaced by a stateful fake so the pause sweep reads seeded sessions without a
PG layer. The fake records every `setInFlightGeneration` call: the convergence assertion below
needs proof that no sweep path ever re-raises a `generating` snapshot (only `null` clears).
Everything else from `@fusion/core` stays the real implementation, including the shared sweep
module under test.
*/
const { chatStoreState } = vi.hoisted(() => ({
  chatStoreState: {
    sessions: [] as Array<{
      id: string;
      updatedAt: string;
      inFlightGeneration: Record<string, unknown> | null;
    }>,
    setCalls: [] as Array<{ id: string; value: unknown }>,
    addedMessages: [] as Array<{ sessionId: string; input: Record<string, unknown> }>,
    listSessionsImpl: null as null | (() => Promise<unknown>),
  },
}));

vi.mock("@fusion/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fusion/core")>();
  return {
    ...actual,
    ChatStore: class FakeChatStore {
      constructor(private readonly asyncLayer: unknown) {
        void this.asyncLayer;
      }
      async listSessions() {
        if (chatStoreState.listSessionsImpl) return chatStoreState.listSessionsImpl();
        return chatStoreState.sessions.map((s) => ({ ...s }));
      }
      async setInFlightGeneration(id: string, value: unknown) {
        chatStoreState.setCalls.push({ id, value });
        const session = chatStoreState.sessions.find((s) => s.id === id);
        if (session) (session as { inFlightGeneration: unknown }).inFlightGeneration = value;
        return session;
      }
      async addMessage(sessionId: string, input: Record<string, unknown>) {
        chatStoreState.addedMessages.push({ sessionId, input });
        return { id: "msg-1", sessionId };
      }
    },
  };
});

import { ProjectEngineManager } from "../project-engine-manager.js";
import { CHAT_IN_FLIGHT_GENERATION_STALE_MS } from "@fusion/core";
import type { CentralCore, RegisteredProject } from "@fusion/core";

const STALE_MS = CHAT_IN_FLIGHT_GENERATION_STALE_MS;

function makeStaleClaim(startedAtMs: number): Record<string, unknown> {
  return { status: "generating", startedAt: new Date(startedAtMs).toISOString(), streamingText: "partial answer" };
}

function makeProject(id: string, name: string, path: string): RegisteredProject {
  return {
    id,
    name,
    path,
    status: "active",
    isolationMode: "in-process",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as RegisteredProject;
}

function createMockCentralCore(projects: RegisteredProject[]): CentralCore {
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  return {
    init: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    listProjects: vi.fn().mockResolvedValue(projects),
    getProject: vi.fn().mockImplementation((id: string) =>
      Promise.resolve(projectMap.get(id) ?? null),
    ),
    getProjectByPath: vi.fn().mockImplementation((path: string) =>
      Promise.resolve(projects.find((p) => p.path === path) ?? null),
    ),
    updateProject: vi.fn().mockResolvedValue(undefined),
    updateProjectHealth: vi.fn().mockResolvedValue(undefined),
    stopDiscovery: vi.fn(),
    markLocalNodeOffline: vi.fn().mockResolvedValue(undefined),
    listNodes: vi.fn().mockResolvedValue([]),
    resolveLocalProjectWorkingDirectory: vi
      .fn()
      .mockImplementation((projectId: string) => Promise.resolve(`/mapped/${projectId}`)),
  } as unknown as CentralCore;
}

describe("ProjectEngineManager.pauseProject - stale in-flight chat generation sweep (RUFU-510)", () => {
  let centralCore: CentralCore;
  const projectA = makeProject("proj_aaa", "Project A", "/tmp/a");
  const auditRows: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    centralCore = createMockCentralCore([projectA]);
    chatStoreState.sessions = [];
    chatStoreState.setCalls = [];
    chatStoreState.addedMessages = [];
    chatStoreState.listSessionsImpl = null;
    auditRows.length = 0;
    engineState.getTaskStoreImpl = null;
    engineState.stopCalls = 0;
  });

  it("pausing a project with an over-floor flagged row clears it and records the count", async () => {
    const now = Date.now();
    chatStoreState.sessions = [
      {
        id: "chat-stale-1",
        updatedAt: new Date(now - STALE_MS - 60_000).toISOString(),
        inFlightGeneration: makeStaleClaim(now - STALE_MS - 60_000),
      },
    ];
    engineState.getTaskStoreImpl = () => ({
      projectId: "proj_aaa",
      asyncLayer: { projectId: "proj_aaa" },
      recordRunAuditEvent: vi.fn().mockImplementation((input: Record<string, unknown>) => {
        auditRows.push(input);
        return Promise.resolve(undefined);
      }),
    });

    const manager = new ProjectEngineManager(centralCore);
    const engine = await manager.ensureEngine("proj_aaa");
    await manager.pauseProject("proj_aaa");

    // The over-floor flag was cleared through the project-scoped store, and the evidence
    // payload materialized the interrupted assistant row (clear-first ordering).
    expect(chatStoreState.setCalls).toEqual([{ id: "chat-stale-1", value: null }]);
    expect(chatStoreState.sessions[0].inFlightGeneration).toBeNull();
    expect(chatStoreState.addedMessages).toHaveLength(1);
    expect(chatStoreState.addedMessages[0].input.metadata).toMatchObject({
      interrupted: true,
      recoveredFromStaleGeneration: true,
    });

    // The engine still stopped and the pause bookkeeping ran.
    expect(engine.stop).toHaveBeenCalledOnce();
    expect(manager.getEngine("proj_aaa")).toBeUndefined();
    expect(centralCore.updateProject).toHaveBeenCalledWith("proj_aaa", { status: "paused" });

    const cleared = auditRows.filter((r) => r.mutationType === "chat:stale-in-flight-generation-cleared");
    expect(cleared).toHaveLength(1);
    expect(cleared[0].agentId).toBe("project-engine-manager");
    expect(cleared[0].runId).toBe("chat-in-flight-generation-reconcile");
    expect(cleared[0].metadata).toMatchObject({
      count: 1,
      sessionIds: ["chat-stale-1"],
      outcome: "cleared",
      materializedCount: 1,
    });
  });

  it("keeps a flagged row younger than the 30-minute floor (the live generation contract)", async () => {
    const now = Date.now();
    chatStoreState.sessions = [
      {
        id: "chat-live-1",
        updatedAt: new Date(now).toISOString(),
        inFlightGeneration: makeStaleClaim(now),
      },
    ];

    const manager = new ProjectEngineManager(centralCore);
    await manager.ensureEngine("proj_aaa");
    await manager.pauseProject("proj_aaa");

    // The floor is age-based: a fresh generation is never touched, and no cleared row is emitted.
    expect(chatStoreState.setCalls).toHaveLength(0);
    expect(chatStoreState.sessions[0].inFlightGeneration).not.toBeNull();
    expect(auditRows.filter((r) => r.mutationType === "chat:stale-in-flight-generation-cleared")).toHaveLength(0);
    expect(manager.getEngine("proj_aaa")).toBeUndefined();
  });

  it("never clears a row whose age cannot be proven (unparseable timestamps)", async () => {
    chatStoreState.sessions = [
      {
        id: "chat-unknown-age",
        updatedAt: "not-a-timestamp",
        inFlightGeneration: { status: "generating", streamingText: "x" },
      },
    ];

    const manager = new ProjectEngineManager(centralCore);
    await manager.ensureEngine("proj_aaa");
    await manager.pauseProject("proj_aaa");

    expect(chatStoreState.setCalls).toHaveLength(0);
    expect(chatStoreState.sessions[0].inFlightGeneration).not.toBeNull();
  });

  it("a throwing chat store does not fail the pause; CentralCore status still lands", async () => {
    chatStoreState.listSessionsImpl = () => Promise.reject(new Error("chat table unavailable"));

    const manager = new ProjectEngineManager(centralCore);
    const engine = await manager.ensureEngine("proj_aaa");
    await manager.pauseProject("proj_aaa");

    // Pause semantics win: the engine stopped and the project was marked paused regardless.
    expect(engine.stop).toHaveBeenCalledOnce();
    expect(centralCore.updateProject).toHaveBeenCalledWith("proj_aaa", { status: "paused" });
    expect(centralCore.updateProjectHealth).toHaveBeenCalledWith("proj_aaa", { status: "paused" });
    expect(manager.getEngine("proj_aaa")).toBeUndefined();
  });

  it("a store without a PG layer performs no chat read at all", async () => {
    const listSessions = vi.fn();
    chatStoreState.listSessionsImpl = () => {
      listSessions();
      return Promise.resolve([]);
    };
    engineState.getTaskStoreImpl = () => ({
      projectId: "proj_aaa",
      asyncLayer: null,
      recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
    });

    const manager = new ProjectEngineManager(centralCore);
    await manager.ensureEngine("proj_aaa");
    await manager.pauseProject("proj_aaa");

    // Chat persistence is PostgreSQL-only: a null layer means no sweep, and the pause proceeds.
    expect(listSessions).not.toHaveBeenCalled();
    expect(chatStoreState.setCalls).toHaveLength(0);
    expect(manager.getEngine("proj_aaa")).toBeUndefined();
  });

  it("converges: after a clear, a re-run sees zero candidates and no sweep path re-raises a generating flag", async () => {
    const now = Date.now();
    chatStoreState.sessions = [
      {
        id: "chat-stale-conv",
        updatedAt: new Date(now - STALE_MS - 120_000).toISOString(),
        inFlightGeneration: makeStaleClaim(now - STALE_MS - 120_000),
      },
    ];
    engineState.getTaskStoreImpl = () => ({
      projectId: "proj_aaa",
      asyncLayer: { projectId: "proj_aaa" },
      recordRunAuditEvent: vi.fn().mockImplementation((input: Record<string, unknown>) => {
        auditRows.push(input);
        return Promise.resolve(undefined);
      }),
    });

    const manager = new ProjectEngineManager(centralCore);
    await manager.ensureEngine("proj_aaa");
    await manager.pauseProject("proj_aaa");
    // Pause removed the engine, so the sweep cannot run again from the same manager - the
    // convergence proof is the state itself plus the setter call log.
    expect(chatStoreState.sessions[0].inFlightGeneration).toBeNull();

    // The only writes any sweep path made are null clears: a sweep never re-raises a
    // `generating` snapshot (no resurrection on resume).
    for (const call of chatStoreState.setCalls) {
      expect(call.value).toBeNull();
    }

    // Re-running the same shared body over the converged store reports zero candidates.
    const before = chatStoreState.setCalls.length;
    const manager2 = new ProjectEngineManager(centralCore);
    await manager2.ensureEngine("proj_aaa");
    await manager2.pauseProject("proj_aaa");
    expect(chatStoreState.setCalls.length).toBe(before);
    expect(auditRows.filter((r) => r.mutationType === "chat:stale-in-flight-generation-cleared")).toHaveLength(1);
    expect(auditRows.filter((r) => r.mutationType === "chat:stale-in-flight-generation-no-action")).toHaveLength(0);
  });
});