// @vitest-environment node

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";
import http from "node:http";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { ApiError } from "../api-error.js";
import { createApiRoutes } from "../routes.js";
import {
  getProjectIdFromRequest as getProjectIdFromRouteRequest,
  getProjectContext as resolveRouteProjectContext,
  getScopedStore as resolveRouteScopedStore,
} from "../routes/context.js";
import { GitHubClient } from "../github.js";
import * as resolveDiffBaseModule from "../routes/resolve-diff-base.js";
import { githubRateLimiter } from "../github-poll.js";
import { resetVitestAttributionAuditWindows } from "@fusion/core";
import type { TaskStore, TaskAttachment, Routine, RoutineCreateInput, RoutineUpdateInput, RoutineExecutionResult, ChatSession, ChatMessage } from "@fusion/core";
import type { TaskDetail } from "@fusion/core";
import type { AuthStorageLike, ModelRegistryLike } from "../routes.js";
import { __resetBatchImportRateLimiter, __setCreateFnAgentForRefine } from "../routes.js";
import * as agentGenerationModule from "../agent-generation.js";
import { __resetPlanningState, __setCreateFnAgent, planningStreamManager } from "../planning.js";
import * as planningModule from "../planning.js";
import { SESSION_CLEANUP_DEFAULT_MAX_AGE_MS } from "../ai-session-store.js";
import * as usageModule from "../usage.js";
import * as claudeCliProbeModule from "../claude-cli-probe.js";
import * as droidCliProbeModule from "../droid-cli-probe.js";
import * as projectStoreResolver from "../project-store-resolver.js";
import * as terminalServiceModule from "../terminal-service.js";
import { get as performGet, request as performRequest } from "../test-request.js";
import { resetRuntimeLogSink, setRuntimeLogSink } from "../runtime-logger.js";
import { resetDiagnosticsSink, setDiagnosticsSink, type LogEntry } from "../ai-session-diagnostics.js";
import * as updateCheckModule from "../update-check.js";
import { __setAgentReflectionServiceForTests } from "../routes/register-agent-reflection-rating-routes.js";

// Mock @fusion/core for gh CLI auth checks
const mockCentralListProjects = vi.fn().mockResolvedValue([]);
const mockCentralGetNode = vi.fn();
const mockCentralInit = vi.fn().mockResolvedValue(undefined);
const mockCentralClose = vi.fn().mockResolvedValue(undefined);
const mockCentralReconcileProjectStatuses = vi.fn().mockResolvedValue(undefined);
const {
  mockPerformUpdateCheck,
  mockClearUpdateCheckCache,
  mockExecSync,
  mockExecFile,
  mockReloadExemptTools,
  mockGetExemptToolNames,
  mockFetchFromRemoteNode,
} = vi.hoisted(() => ({
  mockPerformUpdateCheck: vi.fn(),
  mockClearUpdateCheckCache: vi.fn(),
  mockExecSync: vi.fn(),
  mockExecFile: vi.fn(),
  mockReloadExemptTools: vi.fn(),
  mockGetExemptToolNames: vi.fn().mockReturnValue(["read", "find"]),
  mockFetchFromRemoteNode: vi.fn(),
}));

vi.mock("../update-check.js", async () => {
  const actual = await vi.importActual<typeof import("../update-check.js")>("../update-check.js");
  return {
    ...actual,
    performUpdateCheck: mockPerformUpdateCheck,
    clearUpdateCheckCache: mockClearUpdateCheckCache,
  };
});

vi.mock("../routes/register-settings-sync-helpers.js", async () => {
  const actual = await vi.importActual<typeof import("../routes/register-settings-sync-helpers.js")>("../routes/register-settings-sync-helpers.js");
  return {
    ...actual,
    fetchFromRemoteNode: mockFetchFromRemoteNode,
  };
});

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  mockExecSync.mockImplementation(((...args: Parameters<typeof actual.execSync>) => actual.execSync(...args)) as typeof actual.execSync);
  // Default execFile mock blocks host-process pgrep calls used by /kill-vitest
  // but passes through all other commands (including git) to preserve route
  // behavior for integration-style API tests in this file.
  mockExecFile.mockImplementation((...callArgs: unknown[]) => {
    const [file, argsOrCb, maybeOptions, maybeCb] = callArgs as [string, unknown, unknown, unknown];
    const args = Array.isArray(argsOrCb) ? argsOrCb : [];
    const cb =
      typeof maybeCb === "function"
        ? (maybeCb as (err: unknown, stdout?: string, stderr?: string) => void)
        : typeof maybeOptions === "function"
          ? (maybeOptions as (err: unknown, stdout?: string, stderr?: string) => void)
          : typeof argsOrCb === "function"
            ? (argsOrCb as (err: unknown, stdout?: string, stderr?: string) => void)
            : null;

    if (file === "pgrep" && args[0] === "-f" && args[1] === "vitest") {
      if (cb) queueMicrotask(() => cb(null, "", ""));
      return;
    }

    return (actual.execFile as (...innerArgs: unknown[]) => unknown)(...callArgs);
  });
  return {
    ...actual,
    execSync: mockExecSync,
    execFile: mockExecFile,
  };
});

vi.mock("@fusion/core", async (importOriginal) => {
  const { createCoreMock } = await import("../test/mockCoreEngine.js");
  return createCoreMock(() => importOriginal<typeof import("@fusion/core")>(), {
    resolveGlobalDir: vi.fn().mockReturnValue("/tmp/fusion-test"),
    isGhAvailable: vi.fn(),
    isGhAuthenticated: vi.fn(),
    isQmdAvailable: vi.fn().mockResolvedValue(false),
    CentralCore: vi.fn().mockImplementation(function () { return {
      init: mockCentralInit,
      close: mockCentralClose,
      listProjects: mockCentralListProjects,
      getNode: mockCentralGetNode,
      reconcileProjectStatuses: mockCentralReconcileProjectStatuses,
    }; }),
  });
});

vi.mock("@fusion/engine", async () => {
  const { createEngineMock } = await import("../test/mockCoreEngine.js");
  return createEngineMock({
  reloadExemptTools: mockReloadExemptTools,
  getExemptToolNames: mockGetExemptToolNames,
  createFnAgent: vi.fn(async (options?: { onText?: (delta: string) => void }) => ({
    session: {
      state: {
        messages: [] as Array<{ role: string; content: string }>,
      },
      prompt: vi.fn(async function (this: { state?: { messages?: Array<{ role: string; content: string }> } }, message: string) {
        options?.onText?.("mock-ai-output");
        const messages = this.state?.messages ?? [];
        messages.push({ role: "user", content: message });
        messages.push({
          role: "assistant",
          content: JSON.stringify({
            subtasks: [
              {
                id: "subtask-1",
                title: "Mock subtask",
                description: "Generated by the route test engine mock",
                suggestedSize: "S",
                dependsOn: [],
              },
            ],
          }),
        });
      }),
      dispose: vi.fn(),
    },
  })),
  promptWithFallback: vi.fn(async (session: { prompt: (message: string) => Promise<void> }, prompt: string) => {
    await session.prompt(prompt);
  }),
  AgentReflectionService: class MockAgentReflectionService {
    async generateReflection(): Promise<import("@fusion/core").AgentReflection | null> {
      throw new Error("Reflection service unavailable in route tests");
    }

    async buildReflectionContext(): Promise<never> {
      throw new Error("Reflection service unavailable in route tests");
    }
  },
  });
});

import { AgentStore, Database, RoutineStore, isGhAvailable, isGhAuthenticated } from "@fusion/core";
import { createFnAgent } from "@fusion/engine";

const mockIsGhAvailable = vi.mocked(isGhAvailable);
const mockIsGhAuthenticated = vi.mocked(isGhAuthenticated);

/*
FNXC:VitestKillScope 2026-11-21-01:37 (RUFU-760):
Every vitest-kill and system-stats assertion in this file names SYNTHETIC pids (1001, 1002, 3001, …).
Whether such a pid exists on the machine running this file is a host fact, and a pid that exists on
one runner and not another is precisely the flake this repo quarantines on sight. So the file
relocates the proc table into its own temp root for the whole module: every synthetic pid is then
PROVABLY unattributable everywhere, which is why the pre-existing `killed: 2, pids: [1001, 1002]`
and `killed: 0` expectations stay true — they now assert the unattributable-stays-killable contract
instead of accidentally reading the host's process table.

A test that needs an ATTRIBUTED pid creates a proc entry inside this root, so the route runs the real
resolver and the real link read: the substituted input is the proc table's LOCATION, never the
attribution decision.
*/
let probeProcRoot = "";
const probeCleanupDirs: string[] = [];

function makeProbeDir(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  probeCleanupDirs.push(dir);
  return dir;
}

/** Lay down `<procRoot>/<pid>/cwd -> target`, the procfs shape the resolver reads. */
function linkProbeProcessCwd(pid: number, target: string): void {
  const pidDir = join(probeProcRoot, String(pid));
  mkdirSync(pidDir, { recursive: true });
  symlinkSync(target, join(pidDir, "cwd"));
}

beforeAll(() => {
  probeProcRoot = makeProbeDir("fusion-routes-proc-");
  process.env.FUSION_PROC_ROOT = probeProcRoot;
});

afterAll(() => {
  delete process.env.FUSION_PROC_ROOT;
  while (probeCleanupDirs.length > 0) {
    const dir = probeCleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createMockGlobalSettingsStore() {
  return {
    getSettings: vi.fn().mockResolvedValue({}),
    updateSettings: vi.fn().mockResolvedValue({}),
    getSettingsPath: vi.fn().mockReturnValue("/fake/home/.fusion/settings.json"),
    init: vi.fn().mockResolvedValue(false),
    invalidateCache: vi.fn(),
  };
}

function createMockStore(overrides: Partial<TaskStore> = {}): TaskStore {
  return {
    // FNXC:PostgresCutover 2026-07-10: system-stats constructs an AgentStore
    // with asyncLayer from store.getAsyncLayer(); null = legacy mode here.
    getAsyncLayer: vi.fn().mockReturnValue(null),
    getTask: vi.fn(),
    listTasks: vi.fn().mockResolvedValue([]),
    searchTasks: vi.fn().mockResolvedValue([]),
    createTask: vi.fn(),
    moveTask: vi.fn(),
    updateTask: vi.fn(),
    deleteTask: vi.fn(),
    mergeTask: vi.fn(),
    getSettings: vi.fn().mockResolvedValue({}),
    getSettingsFast: vi.fn().mockResolvedValue({}),
    updateSettings: vi.fn(),
    updateGlobalSettings: vi.fn(),
    getSettingsByScope: vi.fn().mockResolvedValue({ global: {}, project: {} }),
    getSettingsByScopeFast: vi.fn().mockResolvedValue({ global: {}, project: {} }),
    getGlobalSettingsStore: vi.fn().mockReturnValue(createMockGlobalSettingsStore()),
    logEntry: vi.fn().mockResolvedValue(undefined),
    getAgentLogs: vi.fn().mockResolvedValue([]),
    getAgentLogCount: vi.fn().mockResolvedValue(0),
    getAgentLogsByTimeRange: vi.fn().mockResolvedValue([]),
    addSteeringComment: vi.fn(),
    addTaskComment: vi.fn(),
    updateTaskComment: vi.fn(),
    deleteTaskComment: vi.fn(),
    getTaskDocuments: vi.fn().mockResolvedValue([]),
    getTaskDocument: vi.fn().mockResolvedValue(null),
    getTaskDocumentRevisions: vi.fn().mockResolvedValue([]),
    getAllDocuments: vi.fn().mockResolvedValue([]),
    upsertTaskDocument: vi.fn(),
    deleteTaskDocument: vi.fn().mockResolvedValue(undefined),
    updatePrInfo: vi.fn().mockResolvedValue(undefined),
    updateIssueInfo: vi.fn().mockResolvedValue(undefined),
    getRootDir: vi.fn().mockReturnValue("/fake/root"),
    listWorkflowSteps: vi.fn().mockResolvedValue([]),
    createWorkflowStep: vi.fn(),
    getWorkflowStep: vi.fn(),
    updateWorkflowStep: vi.fn(),
    deleteWorkflowStep: vi.fn(),
    getMissionStore: vi.fn().mockReturnValue({
      listMissions: vi.fn().mockReturnValue([]),
      createMission: vi.fn(),
      getMissionWithHierarchy: vi.fn(),
      updateMission: vi.fn(),
      getMission: vi.fn(),
      deleteMission: vi.fn(),
      listMilestonesByMission: vi.fn().mockReturnValue([]),
      createMilestone: vi.fn(),
      updateMilestone: vi.fn(),
      getMilestone: vi.fn(),
      deleteMilestone: vi.fn(),
      listTasksByMilestone: vi.fn().mockReturnValue([]),
      createMissionTask: vi.fn(),
      updateMissionTask: vi.fn(),
      getMissionTask: vi.fn(),
      deleteMissionTask: vi.fn(),
    }),
    /*
    FNXC:PluginMcpServers 2026-07-24-01:25:
    FN-8491 (3cd023fa4) binds a project-scoped plugin-MCP provider on every getProjectContext.
    Exposing getProjectScopedPluginMcpServers marks this mock as runtime-owned so the binder
    short-circuits instead of calling getPluginStore().
    */
    getProjectScopedPluginMcpServers: vi.fn().mockResolvedValue([]),
    /*
    FNXC:PluginEnablementScope 2026-07-24-01:25:
    getProjectPluginLoader (moved into routes/context.ts 2026-07-22) calls
    scopedStore.getPluginStore() to decide between the host loader and a scoped fallback.
    Returning undefined matches the undefined options.pluginStore, so routes resolve the
    pluginLoader passed to createApiRoutes — the contract these tests assert.
    */
    getPluginStore: vi.fn(),
    ...overrides,
  } as unknown as TaskStore;
}

const TASK_TOKEN_USAGE_FIXTURE = {
  inputTokens: 1200,
  outputTokens: 450,
  cachedTokens: 210,
  totalTokens: 1860,
  firstUsedAt: "2026-04-24T09:00:00.000Z",
  lastUsedAt: "2026-04-24T10:15:00.000Z",
};

const FAKE_TASK_DETAIL: TaskDetail = {
  id: "FN-001",
  description: "Test task",
  column: "in-progress",
  dependencies: [],
  steps: [],
  currentStep: 0,
  log: [],
  tokenUsage: TASK_TOKEN_USAGE_FIXTURE,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  prompt: "# KB-001\n\nTest task",
};

async function GET(app: express.Express, path: string): Promise<{ status: number; body: any }> {
  const res = await performGet(app, path);
  return { status: res.status, body: res.body };
}

async function REQUEST(
  app: express.Express,
  method: string,
  path: string,
  body?: Buffer | string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const res = await performRequest(app, method, path, body, headers);
  return { status: res.status, body: res.body };
}

function collectOrderedRouteKeys(router: express.Router): string[] {
  const stack = (router as unknown as {
    stack?: Array<{ route?: { path?: string; methods?: Record<string, boolean> } }>;
  }).stack ?? [];

  const orderedKeys: string[] = [];
  for (const layer of stack) {
    const route = layer.route;
    if (!route?.path || !route.methods) continue;
    const method = Object.keys(route.methods).find((name) => route.methods?.[name]);
    if (!method) continue;
    orderedKeys.push(`${method.toUpperCase()} ${route.path}`);
  }
  return orderedKeys;
}

describe("route registrar ordering invariants", () => {
  it("keeps project, node settings, and mesh/discovery precedence-sensitive routes ordered", () => {
    const router = createApiRoutes(createMockStore());
    const orderedKeys = collectOrderedRouteKeys(router);

    const indexOf = (routeKey: string): number => orderedKeys.indexOf(routeKey);

    expect(indexOf("GET /projects/across-nodes")).toBeGreaterThan(-1);
    expect(indexOf("POST /projects/detect")).toBeGreaterThan(-1);
    expect(indexOf("GET /projects/:id")).toBeGreaterThan(-1);
    expect(indexOf("GET /projects/across-nodes")).toBeLessThan(indexOf("GET /projects/:id"));
    expect(indexOf("POST /projects/detect")).toBeLessThan(indexOf("GET /projects/:id"));

    expect(indexOf("GET /nodes/:id/settings")).toBeLessThan(indexOf("POST /nodes/:id/settings/push"));
    expect(indexOf("GET /nodes/:id/settings")).toBeLessThan(indexOf("POST /nodes/:id/settings/pull"));
    expect(indexOf("GET /nodes/:id/settings")).toBeLessThan(indexOf("GET /nodes/:id/settings/sync-status"));
    expect(indexOf("GET /nodes/:id/settings")).toBeLessThan(indexOf("POST /nodes/:id/auth/sync"));

    expect(indexOf("GET /mesh/state")).toBeLessThan(indexOf("POST /mesh/sync"));
    expect(indexOf("GET /discovery/status")).toBeGreaterThan(indexOf("POST /mesh/sync"));
  });
});

describe("node settings sync on the PostgreSQL backend", () => {
  /*
  FNXC:PostgresCutover 2026-07-10:
  Node settings sync is removed on the PostgreSQL backend — nodes share the
  same database, so settings replication over HTTP is redundant and can
  clobber the shared source of truth. Every settings-sync surface must answer
  409 with code "settings-sync-disabled-postgres" in backend mode. Provider
  AUTH sync stays available (auth material is per-machine file state).
  */
  function buildBackendApp() {
    const store = createMockStore({ backendMode: true } as unknown as Partial<TaskStore>);
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(store));
    return app;
  }

  it.each([
    ["GET", "/api/nodes/node-1/settings"],
    ["POST", "/api/nodes/node-1/settings/push"],
    ["POST", "/api/nodes/node-1/settings/pull"],
    ["GET", "/api/nodes/node-1/settings/sync-status"],
    ["POST", "/api/settings/sync-receive"],
  ] as const)("%s %s answers 409 settings-sync-disabled-postgres in backend mode", async (method, path) => {
    const res = await REQUEST(buildBackendApp(), method, path, method === "GET" ? undefined : JSON.stringify({}), {
      "content-type": "application/json",
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("settings-sync-disabled-postgres");
  });
});

describe("POST /api/action-gate/reload", () => {
  function buildApp(store: TaskStore, options?: Parameters<typeof createApiRoutes>[1]) {
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(store, options));
    return app;
  }

  beforeEach(() => {
    mockReloadExemptTools.mockReset();
    mockGetExemptToolNames.mockReset();
    mockGetExemptToolNames.mockReturnValue(["read", "find"]);
  });

  it("reloads defaults when no tools body is provided", async () => {
    const store = createMockStore();
    const res = await REQUEST(buildApp(store), "POST", "/api/action-gate/reload", JSON.stringify({}), {
      "content-type": "application/json",
    });

    expect(res.status).toBe(200);
    expect(mockReloadExemptTools).toHaveBeenCalledWith();
    expect(res.body).toEqual({ ok: true, tools: ["read", "find"] });
  });

  it("reloads explicit tool list when tools are provided", async () => {
    const store = createMockStore();
    mockGetExemptToolNames.mockReturnValue(["custom_tool"]);
    const res = await REQUEST(buildApp(store), "POST", "/api/action-gate/reload", JSON.stringify({ tools: ["custom_tool"] }), {
      "content-type": "application/json",
    });

    expect(res.status).toBe(200);
    expect(mockReloadExemptTools).toHaveBeenCalledWith(["custom_tool"]);
    expect(res.body).toEqual({ ok: true, tools: ["custom_tool"] });
  });

  it("returns bad request when tools is not a string array", async () => {
    const store = createMockStore();
    const res = await REQUEST(buildApp(store), "POST", "/api/action-gate/reload", JSON.stringify({ tools: ["ok", 1] }), {
      "content-type": "application/json",
    });

    expect(res.status).toBe(400);
    expect(mockReloadExemptTools).not.toHaveBeenCalled();
  });
});

describe("GET /api/system-stats", () => {
  const projectId = "proj-system-stats";

  function buildApp(store: TaskStore, options?: Parameters<typeof createApiRoutes>[1]) {
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(store, options));
    return app;
  }

  it("returns process/system metrics with task and agent aggregates", async () => {
    const cpuUsageSpy = vi.spyOn(process, "cpuUsage");
    /*
    FNXC:DashboardCpuSampling 2026-07-16-09:00:
    CPU sampling measures the delta between two route-owned Date.now() values. Fake only Date and explicitly advance it between requests so unrelated Express and I/O clock reads cannot inflate the sampling interval under a loaded lane.
    */
    vi.useFakeTimers({ toFake: ["Date"] });
    const sampleStart = new Date("2026-07-16T00:00:00.000Z");
    vi.setSystemTime(sampleStart);
    cpuUsageSpy
      .mockReturnValueOnce({ user: 1_000_000, system: 500_000 })
      .mockImplementation((previousValue?: NodeJS.CpuUsage) => {
        if (previousValue) {
          return { user: 200_000, system: 100_000 };
        }
        return { user: 1_200_000, system: 600_000 };
      });
    const store = createMockStore({
      listTasks: vi.fn().mockResolvedValue([
        { id: "FN-1", column: "triage" },
        { id: "FN-2", column: "in-progress" },
        { id: "FN-3", column: "in-review" },
      ]),
      getFusionDir: vi.fn().mockReturnValue("/fake/default"),
    });

    mockExecFile.mockImplementation((...callArgs: unknown[]) => {
      const [file] = callArgs as [string];
      const cb = callArgs[callArgs.length - 1] as (err: unknown, stdout?: string, stderr?: string) => void;
      if (file === "ps") {
        // comm filter pass: all candidates are real node processes.
        cb(null, `  ${process.pid} node\n  111 /opt/homebrew/bin/node\n  222 node\n`, "");
        return;
      }
      cb(null, `${process.pid}\n111\n222\n`, "");
    });

    vi.spyOn(AgentStore.prototype, "init").mockResolvedValue(undefined);
    vi.spyOn(AgentStore.prototype, "listAgents").mockResolvedValue([
      { id: "agent-1", state: "idle" },
      { id: "agent-2", state: "active" },
      { id: "agent-3", state: "running" },
      { id: "agent-4", state: "error" },
    ] as Array<Awaited<ReturnType<AgentStore["listAgents"]>>[number]>);

    const app = buildApp(store);
    const res = await GET(app, "/api/system-stats");

    expect(res.status).toBe(200);
    expect(res.body.systemStats).toEqual(
      expect.objectContaining({
        rss: expect.any(Number),
        heapUsed: expect.any(Number),
        heapTotal: expect.any(Number),
        heapLimit: expect.any(Number),
        external: expect.any(Number),
        arrayBuffers: expect.any(Number),
        cpuPercent: null,
        loadAvg: expect.arrayContaining([expect.any(Number)]),
        cpuCount: expect.any(Number),
        systemTotalMem: expect.any(Number),
        systemFreeMem: expect.any(Number),
        pid: expect.any(Number),
        nodeVersion: expect.stringMatching(/^v/),
        platform: expect.stringContaining("/"),
      }),
    );

    vi.setSystemTime(new Date(sampleStart.getTime() + 1_000));
    const secondRes = await GET(app, "/api/system-stats");
    expect(secondRes.status).toBe(200);
    expect(secondRes.body.systemStats.cpuPercent).toBe(30);

    expect(res.body.taskStats).toEqual({
      total: 3,
      byColumn: {
        triage: 1,
        todo: 0,
        "in-progress": 1,
        "in-review": 1,
        done: 0,
      },
      active: 2,
      agents: {
        idle: 1,
        active: 1,
        running: 1,
        error: 1,
      },
    });
    // FNXC:VitestKillScope 2026-11-21-02:14 (RUFU-760): these two candidate pids have no entry in
    // this file's relocated proc root, so their ownership is unknown — and unknown is not foreign.
    // The count therefore still covers them, which is the unattributable-stays-counted half of the
    // attribution contract.
    expect(res.body.vitestProcessCount).toBe(2);
    expect(res.body.vitestLastAutoKillAt).toBeNull();

    cpuUsageSpy.mockRestore();
    vi.useRealTimers();
    mockExecFile.mockClear();
  });

  it("reports systemFreeMem from process.availableMemory instead of macOS-shaped freemem", async () => {
    type ProcessWithAvailableMemory = NodeJS.Process & { availableMemory?: () => number };
    const proc = process as ProcessWithAvailableMemory;
    const originalAvailableMemory = proc.availableMemory;
    proc.availableMemory = vi.fn(() => 10_000_000_000);

    try {
      vi.spyOn(AgentStore.prototype, "init").mockResolvedValue(undefined);
      vi.spyOn(AgentStore.prototype, "listAgents").mockResolvedValue([]);
      const store = createMockStore({
        listTasks: vi.fn().mockResolvedValue([]),
        getFusionDir: vi.fn().mockReturnValue("/fake/default"),
      });

      const res = await GET(buildApp(store), "/api/system-stats");

      expect(res.status).toBe(200);
      expect(res.body.systemStats.systemFreeMem).toBe(10_000_000_000);
    } finally {
      if (originalAvailableMemory) {
        proc.availableMemory = originalAvailableMemory;
      } else {
        Reflect.deleteProperty(proc, "availableMemory");
      }
    }
  });

  it("includes last auto-kill timestamp when available in global settings", async () => {
    const store = createMockStore({
      listTasks: vi.fn().mockResolvedValue([]),
      getFusionDir: vi.fn().mockReturnValue("/fake/default"),
      getGlobalSettingsStore: vi.fn().mockReturnValue({
        getSettings: vi.fn().mockResolvedValue({ vitestLastAutoKillAt: "2026-04-27T12:00:00.000Z" }),
      }),
    });

    vi.spyOn(AgentStore.prototype, "init").mockResolvedValue(undefined);
    vi.spyOn(AgentStore.prototype, "listAgents").mockResolvedValue([]);

    const res = await GET(buildApp(store), "/api/system-stats");

    expect(res.status).toBe(200);
    expect(res.body.vitestLastAutoKillAt).toBe("2026-04-27T12:00:00.000Z");
  });

  it("uses project-scoped store when projectId query param is provided", async () => {
    const defaultStore = createMockStore({
      listTasks: vi.fn().mockResolvedValue([{ id: "FN-default", column: "triage" }]),
      getFusionDir: vi.fn().mockReturnValue("/fake/default"),
    });
    const scopedStore = createMockStore({
      listTasks: vi.fn().mockResolvedValue([{ id: "FN-scoped", column: "todo" }]),
      getFusionDir: vi.fn().mockReturnValue("/fake/scoped"),
    });

    vi.spyOn(projectStoreResolver, "getOrCreateProjectStore").mockResolvedValue(scopedStore);
    vi.spyOn(AgentStore.prototype, "init").mockResolvedValue(undefined);
    vi.spyOn(AgentStore.prototype, "listAgents").mockResolvedValue([]);

    const res = await GET(buildApp(defaultStore), `/api/system-stats?projectId=${projectId}`);

    expect(res.status).toBe(200);
    expect(projectStoreResolver.getOrCreateProjectStore).toHaveBeenCalledWith(projectId);
    expect(scopedStore.listTasks).toHaveBeenCalledTimes(1);
    expect(defaultStore.listTasks).not.toHaveBeenCalled();
    expect(res.body.taskStats.byColumn.todo).toBe(1);
  });

  it("returns system stats with zeroed task stats when scoped project resolution fails", async () => {
    const defaultStore = createMockStore({
      listTasks: vi.fn().mockResolvedValue([{ id: "FN-default", column: "triage" }]),
      getFusionDir: vi.fn().mockReturnValue("/fake/default"),
    });

    vi.spyOn(projectStoreResolver, "getOrCreateProjectStore").mockRejectedValue(
      new Error(`Project "${projectId}" not found`),
    );
    const initSpy = vi.spyOn(AgentStore.prototype, "init").mockResolvedValue(undefined);
    const listAgentsSpy = vi.spyOn(AgentStore.prototype, "listAgents").mockResolvedValue([]);
    initSpy.mockClear();
    listAgentsSpy.mockClear();

    const res = await GET(buildApp(defaultStore), `/api/system-stats?projectId=${projectId}`);

    expect(res.status).toBe(200);
    expect(projectStoreResolver.getOrCreateProjectStore).toHaveBeenCalledWith(projectId);
    expect(defaultStore.listTasks).not.toHaveBeenCalled();
    expect(initSpy).not.toHaveBeenCalled();
    expect(listAgentsSpy).not.toHaveBeenCalled();
    expect(res.body.systemStats).toEqual(
      expect.objectContaining({
        rss: expect.any(Number),
        heapUsed: expect.any(Number),
        cpuPercent: expect.toSatisfy((value: unknown) => value === null || typeof value === "number"),
      }),
    );
    expect(res.body.taskStats).toEqual({
      total: 0,
      byColumn: {
        triage: 0,
        todo: 0,
        "in-progress": 0,
        "in-review": 0,
        done: 0,
      },
      active: 0,
      agents: {
        idle: 0,
        active: 0,
        running: 0,
        error: 0,
      },
    });
    expect(res.body.vitestLastAutoKillAt).toBeNull();
  });

  describe("GET /api/nodes/:id/system-stats", () => {
    const remoteStatsPayload = {
      systemStats: {
        rss: 123,
        heapUsed: 45,
        heapTotal: 67,
        heapLimit: 89,
        external: 10,
        arrayBuffers: 11,
        cpuPercent: 12.5,
        loadAvg: [1, 2, 3],
        cpuCount: 8,
        systemTotalMem: 1600,
        systemFreeMem: 400,
        pid: 999,
        nodeVersion: "v26.0.0",
        platform: "darwin/arm64",
      },
      taskStats: {
        total: 2,
        byColumn: { triage: 0, todo: 1, "in-progress": 1, "in-review": 0, done: 0 },
        active: 1,
        agents: { idle: 1, active: 0, running: 1, error: 0 },
      },
      vitestProcessCount: 0,
      /*
      FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
      The remote fixture mirrors what a remote node's OWN `/api/system-stats` now answers, so the
      passthrough assertion below proves the proxy forwards the attribution rather than silently
      dropping an unknown key. A payload omitting it is also legal (an older node) and the route must
      pass that through unchanged too — absence means "cannot prove the guarantee", never "safe".
      */
      vitestAttribution: { state: "attributed", unattributedCount: 0 },
      vitestLastAutoKillAt: null,
    };

    beforeEach(() => {
      mockCentralGetNode.mockReset();
      mockCentralInit.mockClear();
      mockCentralClose.mockClear();
      mockFetchFromRemoteNode.mockReset();
      vi.spyOn(AgentStore.prototype, "init").mockResolvedValue(undefined);
      vi.spyOn(AgentStore.prototype, "listAgents").mockResolvedValue([]);
    });

    it("returns local stats for a local node id through the shared builder", async () => {
      const store = createMockStore({
        listTasks: vi.fn().mockResolvedValue([{ id: "FN-local", column: "in-progress" }]),
        getFusionDir: vi.fn().mockReturnValue("/fake/default"),
      });
      mockCentralGetNode.mockResolvedValue({ id: "node-local", name: "local", type: "local", status: "online" });

      const directRes = await GET(buildApp(store), "/api/system-stats");
      const nodeRes = await GET(buildApp(store), "/api/nodes/node-local/system-stats");

      expect(directRes.status).toBe(200);
      expect(nodeRes.status).toBe(200);
      expect(nodeRes.body).toEqual(
        expect.objectContaining({
          systemStats: expect.objectContaining({
            rss: expect.any(Number),
            heapUsed: expect.any(Number),
            pid: expect.any(Number),
          }),
          taskStats: {
            total: 1,
            byColumn: { triage: 0, todo: 0, "in-progress": 1, "in-review": 0, done: 0 },
            active: 1,
            agents: { idle: 0, active: 0, running: 0, error: 0 },
          },
          vitestProcessCount: expect.any(Number),
          vitestLastAutoKillAt: null,
        }),
      );
      expect(Object.keys(nodeRes.body)).toEqual(Object.keys(directRes.body));
      expect(mockFetchFromRemoteNode).not.toHaveBeenCalled();
      expect(mockCentralClose).toHaveBeenCalled();
    });

    it("proxies remote node stats through the authenticated remote helper", async () => {
      const remoteNode = { id: "node-remote", name: "Remote", type: "remote", url: "http://remote.test", apiKey: "secret", status: "online" };
      mockCentralGetNode.mockResolvedValue(remoteNode);
      mockFetchFromRemoteNode.mockResolvedValue(remoteStatsPayload);

      const res = await GET(buildApp(createMockStore()), "/api/nodes/node-remote/system-stats");

      expect(res.status).toBe(200);
      expect(res.body).toEqual(remoteStatsPayload);
      expect(mockFetchFromRemoteNode).toHaveBeenCalledWith(remoteNode, "/api/system-stats");
      expect(mockCentralClose).toHaveBeenCalled();
    });

    it("returns 404 when the selected node is unknown", async () => {
      mockCentralGetNode.mockResolvedValue(null);

      const res = await GET(buildApp(createMockStore()), "/api/nodes/missing/system-stats");

      expect(res.status).toBe(404);
      expect(res.body.error).toContain("Node not found");
      expect(mockFetchFromRemoteNode).not.toHaveBeenCalled();
      expect(mockCentralClose).toHaveBeenCalled();
    });

    it("surfaces missing remote URL/api-key configuration as a non-500 route error", async () => {
      const remoteNodeWithoutUrl = { id: "node-docker", name: "Managed Docker", type: "docker-managed", status: "offline" };
      mockCentralGetNode.mockResolvedValue(remoteNodeWithoutUrl);
      mockFetchFromRemoteNode.mockRejectedValue(new ApiError(400, "Node has no URL configured"));

      const res = await GET(buildApp(createMockStore()), "/api/nodes/node-docker/system-stats");

      expect(res.status).toBe(400);
      expect(res.body.error).toContain("Node has no URL configured");
      expect(mockFetchFromRemoteNode).toHaveBeenCalledWith(remoteNodeWithoutUrl, "/api/system-stats");
      expect(mockCentralClose).toHaveBeenCalled();
    });
  });
});

describe("POST /api/kill-vitest", () => {
  function buildApp(store: TaskStore) {
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(store));
    return app;
  }

  it("returns killed: 0 when no vitest processes are found", async () => {
    const store = createMockStore();
    mockExecFile.mockImplementationOnce((...callArgs: unknown[]) => {
      const cb = callArgs[callArgs.length - 1] as (err: unknown, stdout?: string, stderr?: string) => void;
      cb(null, "", "");
    });

    const res = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ killed: 0, pids: [] });
    mockExecFile.mockClear();
  });

  it("kills all matched vitest pids except the current dashboard process", async () => {
    const store = createMockStore();
    mockExecFile
      .mockImplementationOnce((...callArgs: unknown[]) => {
        // pgrep -f vitest: matches the dashboard itself, two node processes,
        // a wrapper shell whose command line mentions vitest, and garbage.
        const cb = callArgs[callArgs.length - 1] as (err: unknown, stdout?: string, stderr?: string) => void;
        cb(null, `${process.pid}\n1001\n1002\n1003\nnot-a-pid\n`, "");
      })
      .mockImplementationOnce((...callArgs: unknown[]) => {
        // ps comm filter: 1003 is a zsh wrapper and must be spared.
        const cb = callArgs[callArgs.length - 1] as (err: unknown, stdout?: string, stderr?: string) => void;
        cb(null, `  ${process.pid} node\n  1001 /opt/homebrew/bin/node\n  1002 node\n  1003 zsh\n`, "");
      });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    const res = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

    expect(res.status).toBe(200);
    expect(killSpy).toHaveBeenCalledTimes(2);
    expect(killSpy).toHaveBeenNthCalledWith(1, 1001, "SIGKILL");
    expect(killSpy).toHaveBeenNthCalledWith(2, 1002, "SIGKILL");
    expect(res.body).toEqual({ killed: 2, pids: [1001, 1002] });

    killSpy.mockRestore();
    mockExecFile.mockClear();
  });

  it("returns killed: 0 when pgrep exits with no matches", async () => {
    const store = createMockStore();
    mockExecFile.mockImplementationOnce((...callArgs: unknown[]) => {
      const cb = callArgs[callArgs.length - 1] as (err: unknown, stdout?: string, stderr?: string) => void;
      const err = Object.assign(new Error("pgrep exited 1"), { code: 1 });
      cb(err);
    });

    const res = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ killed: 0, pids: [] });
    mockExecFile.mockClear();
  });

  /*
  FNXC:VitestKillScope 2026-11-21-01:37 (RUFU-760):
  The route-level half of the symptom assertion: `pgrep -f vitest` was machine-wide, so a worker
  standing in ANOTHER checkout was signalled by a kill the operator issued for the project they were
  looking at. These cases drive the real route, the real `readlink`, and a `process.kill` spy — the
  inventory and the attribution resolver are never mocked, only the pgrep/ps output and (file-wide)
  the proc table's location.
  */
  describe("checkout attribution", () => {
    function storeScopedTo(projectRoot: string, worktreesDir?: string): TaskStore {
      return createMockStore({
        getRootDir: vi.fn().mockReturnValue(projectRoot),
        getSettingsFast: vi.fn().mockResolvedValue(worktreesDir ? { worktreesDir } : {}),
      } as unknown as Partial<TaskStore>);
    }

    function stubVitestProbe(pids: number[]): void {
      mockExecFile
        .mockImplementationOnce((...callArgs: unknown[]) => {
          const cb = callArgs[callArgs.length - 1] as (err: unknown, stdout?: string) => void;
          cb(null, `${pids.map((pid) => String(pid)).join("\n")}\n`);
        })
        .mockImplementationOnce((...callArgs: unknown[]) => {
          const cb = callArgs[callArgs.length - 1] as (err: unknown, stdout?: string) => void;
          cb(null, pids.map((pid) => `  ${pid} node`).join("\n"));
        });
    }

    it("spares a worker whose cwd provably belongs to another checkout", async () => {
      const projectA = makeProbeDir("checkout-a-");
      const projectB = makeProbeDir("checkout-b-");
      mkdirSync(join(projectA, "packages", "core"), { recursive: true });
      linkProbeProcessCwd(3101, join(projectA, "packages", "core"));
      linkProbeProcessCwd(3102, projectB);
      stubVitestProbe([3101, 3102]);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

      const res = await REQUEST(buildApp(storeScopedTo(projectA)), "POST", "/api/kill-vitest");

      expect(res.status).toBe(200);
      expect(killSpy).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(3101, "SIGKILL");
      expect(killSpy).not.toHaveBeenCalledWith(3102, "SIGKILL");
      expect(res.body).toEqual({ killed: 1, pids: [3101] });

      killSpy.mockRestore();
      mockExecFile.mockClear();
    });

    it("kills the other project's own worker when the request names that other project", async () => {
      const projectA = makeProbeDir("checkout-a-");
      const projectB = makeProbeDir("checkout-b-");
      linkProbeProcessCwd(3111, projectA);
      linkProbeProcessCwd(3112, join(projectB, "packages"));
      mkdirSync(join(projectB, "packages"), { recursive: true });
      stubVitestProbe([3111, 3112]);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

      const res = await REQUEST(buildApp(storeScopedTo(projectB)), "POST", "/api/kill-vitest");

      expect(killSpy).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(3112, "SIGKILL");
      expect(res.body).toEqual({ killed: 1, pids: [3112] });

      killSpy.mockRestore();
      mockExecFile.mockClear();
    });

    it("counts a managed task worktree's worker as this project's own", async () => {
      const project = makeProbeDir("checkout-a-");
      const worktreeDir = join(project, ".fusion", "worktrees", "rufu-1");
      mkdirSync(worktreeDir, { recursive: true });
      linkProbeProcessCwd(3121, worktreeDir);
      stubVitestProbe([3121]);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

      const res = await REQUEST(buildApp(storeScopedTo(project)), "POST", "/api/kill-vitest");

      expect(res.body).toEqual({ killed: 1, pids: [3121] });

      killSpy.mockRestore();
      mockExecFile.mockClear();
    });

    it("keeps a configured worktreesDir in scope, because a configured root is exclusive", async () => {
      const project = makeProbeDir("checkout-a-");
      const configuredRoot = makeProbeDir("configured-worktrees-");
      const workerDir = join(configuredRoot, "rufu-2");
      mkdirSync(workerDir, { recursive: true });
      linkProbeProcessCwd(3131, workerDir);
      stubVitestProbe([3131]);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

      const res = await REQUEST(buildApp(storeScopedTo(project, configuredRoot)), "POST", "/api/kill-vitest");

      expect(res.body).toEqual({ killed: 1, pids: [3131] });

      killSpy.mockRestore();
      mockExecFile.mockClear();
    });

    it("reports in vitestProcessCount exactly the set the kill button signals", async () => {
      const project = makeProbeDir("checkout-a-");
      const other = makeProbeDir("checkout-b-");
      linkProbeProcessCwd(3141, join(project, ".fusion"));
      linkProbeProcessCwd(3142, other);
      const store = storeScopedTo(project);

      stubVitestProbe([3141, 3142]);
      const stats = await GET(buildApp(store), "/api/system-stats");

      stubVitestProbe([3141, 3142]);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      const kill = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

      expect(stats.status).toBe(200);
      expect(stats.body.vitestProcessCount).toBe(kill.body.pids.length);
      expect(stats.body.vitestProcessCount).toBe(1);
      expect(kill.body).toEqual({ killed: 1, pids: [3141] });

      killSpy.mockRestore();
      mockExecFile.mockClear();
    });

    /*
    FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
    RUFU-760 made the kill checkout-scoped where the process table can be read and deliberately left
    it machine-wide where it cannot — macOS, a restricted container, any host without procfs. Those
    two shipped to the operator identically: the same count beside the same red Kill button, with
    nothing saying "this set is every vitest on the machine, not this project's". These cases pin the
    label that separates them, and — because a label on a destructive control that drifts from the
    set it describes would be worse than no label — that the COUNT AND THE KILL SET are unchanged in
    every degraded case. Nothing here mocks the attribution decision; the only substituted input is
    the proc table's location, inherited from the file-wide relocated root above.
    */
    describe("attribution visibility", () => {
      beforeEach(() => {
        // The audit row is window-bounded per (source, state) in a module-level register. Two
        // degraded-kill cases in one file share a bucket, so a test that inherits an open window
        // would see no row and read that as "the route does not record".
        resetVitestAttributionAuditWindows();
        vi.spyOn(AgentStore.prototype, "init").mockResolvedValue(undefined);
        vi.spyOn(AgentStore.prototype, "listAgents").mockResolvedValue([]);
      });

      /** Run the degraded-host probe with the whole file's relocated proc root moved out of reach. */
      async function withUnreadableProcRoot<T>(run: () => Promise<T>): Promise<T> {
        const previous = process.env.FUSION_PROC_ROOT;
        process.env.FUSION_PROC_ROOT = join(probeProcRoot, "proc-table-does-not-exist");
        try {
          return await run();
        } finally {
          if (previous === undefined) delete process.env.FUSION_PROC_ROOT;
          else process.env.FUSION_PROC_ROOT = previous;
        }
      }

      it("reports `unavailable` where the process table cannot be read, with the count and kill set unchanged", async () => {
        const project = makeProbeDir("checkout-a-");
        linkProbeProcessCwd(3201, project);
        const store = storeScopedTo(project);

        await withUnreadableProcRoot(async () => {
          stubVitestProbe([3201, 3202]);
          const stats = await GET(buildApp(store), "/api/system-stats");

          // The byte-identical-count half of the invariant: the degraded host reports the SAME
          // machine-wide number it reported before attribution existed. Making a host that cannot
          // attribute look safer than it is would be the worse failure.
          expect(stats.body.vitestProcessCount).toBe(2);
          expect(stats.body.vitestAttribution).toEqual({ state: "unavailable", unattributedCount: 2 });

          stubVitestProbe([3201, 3202]);
          const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
          const kill = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

          expect(kill.status).toBe(200);
          expect(kill.body).toEqual({ killed: 2, pids: [3201, 3202] });
          killSpy.mockRestore();
        });

        mockExecFile.mockClear();
      });

      it("reports `unscoped` when the scan ran machine-wide for want of scope roots, and still kills", async () => {
        const project = makeProbeDir("checkout-a-");
        // A store whose settings read fails yields NO scope roots — the caller-side shape, distinct
        // from the host-side `unavailable` above, and it gets its own name. The failure sits on
        // `getSettingsFast` rather than `getRootDir` for two reasons: `createApiRoutes` itself reads
        // `getRootDir` while mounting the integrated-dev-server router, and a blank root still
        // resolves relative worktree candidates against the process cwd, so only a rejected read
        // actually reaches the no-roots arm of the route.
        const store = createMockStore({
          getRootDir: vi.fn().mockReturnValue(makeProbeDir("checkout-a-")),
          getSettingsFast: vi.fn().mockRejectedValue(new Error("settings unavailable")),
          recordRunAuditEvent: vi.fn(),
        } as unknown as Partial<TaskStore>);

        stubVitestProbe([3211, 3212]);
        const stats = await GET(buildApp(store), "/api/system-stats");

        expect(stats.body.vitestProcessCount).toBe(2);
        expect(stats.body.vitestAttribution).toEqual({ state: "unscoped", unattributedCount: 0 });

        stubVitestProbe([3211, 3212]);
        const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
        const kill = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

        expect(kill.body).toEqual({ killed: 2, pids: [3211, 3212] });
        // A fixable misconfiguration is a different fact from a platform limit, and it is recorded
        // as itself so the two are separable in the audit store.
        expect((store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toMatchObject({
          mutationType: "process:vitest-attribution-unavailable",
          metadata: { source: "dashboard-kill", state: "unscoped", killedCount: 2, candidateCount: 2, unattributedCount: 0 },
        });

        killSpy.mockRestore();
        mockExecFile.mockClear();
      });

      /*
      FNXC:VitestKillScopeAttribution 2026-12-05-01:29 (RUFU-1136):
      Code review N1 (blocking), driven through the calling seam rather than the writer. The kill handler
      records on every request, so on a host whose proc table cannot be read a `POST /api/kill-vitest`
      over an empty process table classified `unavailable` and claimed the per-`(source, state)` bucket.
      The next request, the one that actually SIGKILLed every vitest on the machine, then came back
      window-deduplicated and persisted nothing — so the durable count of machine-wide kills was low by
      construction on precisely the hosts at risk. Red against the pre-fix writer: the idle pass below
      spends the window there, and the real kill's row disappears.
      */
      it("spends no audit window on a degraded scan that killed nothing, so the next machine-wide kill keeps its row", async () => {
        const project = makeProbeDir("checkout-a-");
        const record = vi.fn();
        const store = createMockStore({
          getRootDir: vi.fn().mockReturnValue(project),
          getSettingsFast: vi.fn().mockResolvedValue({}),
          recordRunAuditEvent: record,
        } as unknown as Partial<TaskStore>);

        await withUnreadableProcRoot(async () => {
          // The idle shape: pgrep exits 1, nothing is signalled, nothing is recorded.
          mockExecFile.mockImplementationOnce((...callArgs: unknown[]) => {
            const cb = callArgs[callArgs.length - 1] as (err: unknown, stdout?: string) => void;
            cb(Object.assign(new Error("pgrep exited 1"), { code: 1 }));
          });
          const idle = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");
          expect(idle.body).toEqual({ killed: 0, pids: [] });
          expect(record).not.toHaveBeenCalled();

          // Same degraded host, same (source, state), minutes later: the real machine-wide kill.
          stubVitestProbe([3241, 3242]);
          const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
          const kill = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

          expect(kill.body).toEqual({ killed: 2, pids: [3241, 3242] });
          expect(killSpy).toHaveBeenCalledTimes(2);
          killSpy.mockRestore();

          expect(record).toHaveBeenCalledTimes(1);
          expect(record.mock.calls[0]?.[0]).toMatchObject({
            mutationType: "process:vitest-attribution-unavailable",
            metadata: { source: "dashboard-kill", state: "unavailable", killedCount: 2, candidateCount: 2, unattributedCount: 2 },
          });
        });

        mockExecFile.mockClear();
      });

      it("reports `partial` when some candidates carry no readable cwd, and still counts them", async () => {
        const project = makeProbeDir("checkout-a-");
        const other = makeProbeDir("checkout-b-");
        linkProbeProcessCwd(3221, project);
        // 3223 is proved foreign, so it is dropped; 3222 has no proc entry, so its owner is unknown
        // and unknown is not foreign — it stays counted and killable.
        linkProbeProcessCwd(3223, other);

        stubVitestProbe([3221, 3222, 3223]);
        const stats = await GET(buildApp(storeScopedTo(project)), "/api/system-stats");

        expect(stats.body.vitestProcessCount).toBe(2);
        expect(stats.body.vitestAttribution).toEqual({ state: "partial", unattributedCount: 1 });

        stubVitestProbe([3221, 3222, 3223]);
        const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
        const kill = await REQUEST(buildApp(storeScopedTo(project)), "POST", "/api/kill-vitest");

        expect(kill.body).toEqual({ killed: 2, pids: [3221, 3222] });
        expect(killSpy).not.toHaveBeenCalledWith(3223, "SIGKILL");

        killSpy.mockRestore();
        mockExecFile.mockClear();
      });

      it("reports `attributed` only when every candidate carries a readable cwd, and records no audit row", async () => {
        const project = makeProbeDir("checkout-a-");
        const other = makeProbeDir("checkout-b-");
        linkProbeProcessCwd(3231, project);
        linkProbeProcessCwd(3232, other);
        const store = storeScopedTo(project);
        const auditSpy = vi.fn();
        (store as unknown as { recordRunAuditEvent: unknown }).recordRunAuditEvent = auditSpy;

        stubVitestProbe([3231, 3232]);
        const stats = await GET(buildApp(store), "/api/system-stats");

        expect(stats.body.vitestProcessCount).toBe(1);
        expect(stats.body.vitestAttribution).toEqual({ state: "attributed", unattributedCount: 0 });

        stubVitestProbe([3231, 3232]);
        const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
        const kill = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

        expect(kill.body).toEqual({ killed: 1, pids: [3231] });
        // The row marks an ABSENT guarantee, so an attributed kill must write nothing: a row per
        // healthy kill would bury the handful of rows that mean anything.
        expect(auditSpy).not.toHaveBeenCalled();

        killSpy.mockRestore();
        mockExecFile.mockClear();
      });

      it("answers 200 with the identical body when the audit write itself fails", async () => {
        const project = makeProbeDir("checkout-a-");
        const store = storeScopedTo(project);
        store.recordRunAuditEvent = vi.fn(() => {
          throw new Error("audit store down");
        }) as unknown as typeof store.recordRunAuditEvent;

        // No proc entry for 3241 → `partial`, which is the state that earns a row.
        stubVitestProbe([3241]);
        const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
        const kill = await REQUEST(buildApp(store), "POST", "/api/kill-vitest");

        expect(kill.status).toBe(200);
        expect(kill.body).toEqual({ killed: 1, pids: [3241] });
        expect(killSpy).toHaveBeenCalledWith(3241, "SIGKILL");

        killSpy.mockRestore();
        mockExecFile.mockClear();
      });

      it("publishes the attribution for a remote node from the remote payload, untouched", async () => {
        // The field must be the REMOTE host's verdict. Re-deriving it locally would advertise this
        // machine's proc table as the reason a remote node's set is machine-wide.
        const remoteNode = { id: "node-remote", name: "Remote", type: "remote", url: "http://remote.test", apiKey: "secret", status: "online" };
        mockCentralGetNode.mockResolvedValue(remoteNode);
        mockFetchFromRemoteNode.mockResolvedValue({
          systemStats: { rss: 123, heapUsed: 45, heapTotal: 67, heapLimit: 89, external: 10, arrayBuffers: 11, cpuPercent: 12.5, loadAvg: [1, 2, 3], cpuCount: 8, systemTotalMem: 1600, systemFreeMem: 400, pid: 999, nodeVersion: "v26.0.0", platform: "darwin/arm64" },
          taskStats: { total: 2, byColumn: { triage: 0, todo: 1, "in-progress": 1, "in-review": 0, done: 0 }, active: 1, agents: { idle: 1, active: 0, running: 1, error: 0 } },
          vitestProcessCount: 3,
          vitestAttribution: { state: "unavailable", unattributedCount: 3 },
          vitestLastAutoKillAt: null,
        });

        const res = await GET(buildApp(createMockStore()), "/api/nodes/node-remote/system-stats");

        expect(res.status).toBe(200);
        expect(res.body.vitestAttribution).toEqual({ state: "unavailable", unattributedCount: 3 });
        expect(res.body.vitestProcessCount).toBe(3);

        mockCentralGetNode.mockReset();
        mockFetchFromRemoteNode.mockReset();
      });
    });
  });
});

describe("GET /api/plugins/dashboard-views", () => {
  it("uses the request project's loaded plugin loader rather than leaking launch-project views", async () => {
    const compoundEngineeringView = {
      pluginId: "fusion-plugin-compound-engineering",
      view: {
        viewId: "compound-engineering",
        label: "Compound Engineering",
        componentPath: "./dashboard-view",
        icon: "Boxes",
        placement: "primary",
        order: 36,
      },
    };
    const projectLoaders = {
      "project-a": { getPluginDashboardViews: vi.fn().mockResolvedValue([compoundEngineeringView]) },
      "project-b": { getPluginDashboardViews: vi.fn().mockResolvedValue([]) },
    };
    const engines = Object.fromEntries(
      Object.entries(projectLoaders).map(([projectId, loader]) => [projectId, {
        getTaskStore: () => createMockStore(),
        getPluginRunner: () => ({ getLoader: () => loader }),
      }]),
    );
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(createMockStore(), {
      // The launch loader intentionally has CE to reproduce the prior project-A leak.
      pluginLoader: projectLoaders["project-a"],
      engineManager: {
        getEngine: (projectId: string) => engines[projectId as keyof typeof engines],
        onProjectAccessed: vi.fn(),
      } as any,
    }));

    const [projectA, projectB] = await Promise.all([
      GET(app, "/api/plugins/dashboard-views?projectId=project-a"),
      GET(app, "/api/plugins/dashboard-views?projectId=project-b"),
    ]);

    expect(projectA.body).toEqual([compoundEngineeringView]);
    expect(projectB.body).toEqual([]);
  });
});

describe("GET /api/plugins/runtimes", () => {
  function buildApp(pluginLoader?: { getPluginRuntimes?: () => Array<{ pluginId: string; runtime: { metadata: { runtimeId: string; name: string; description?: string; version?: string }; factory: () => unknown } }> }) {
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(createMockStore(), { pluginLoader }));
    return app;
  }

  it("returns plugin runtime metadata with 200 status, with installed entries overriding bundled fallbacks by runtimeId", async () => {
    const pluginLoader = {
      getPluginRuntimes: () => [
        {
          pluginId: "plugin-openclaw",
          runtime: {
            metadata: {
              runtimeId: "openclaw",
              name: "OpenClaw Runtime",
              description: "Executes OpenClaw prompts",
              version: "1.2.3",
            },
            factory: () => ({ run: async () => undefined }),
          },
        },
      ],
    };

    const res = await GET(buildApp(pluginLoader), "/api/plugins/runtimes");

    expect(res.status).toBe(200);
    const body = res.body as Array<{ pluginId: string; runtimeId: string }>;
    // Installed runtime appears first and shadows the bundled openclaw entry.
    expect(body[0]).toEqual({
      pluginId: "plugin-openclaw",
      runtimeId: "openclaw",
      name: "OpenClaw Runtime",
      description: "Executes OpenClaw prompts",
      version: "1.2.3",
    });
    const ids = body.map((r) => r.runtimeId);
    expect(ids).toContain("hermes");
    expect(ids).toContain("paperclip");
    // Only one openclaw entry (installed wins over bundled).
    expect(ids.filter((id) => id === "openclaw")).toHaveLength(1);
  });

  it("returns the bundled plugin runtime fallbacks when no plugins are installed", async () => {
    const res = await GET(buildApp(), "/api/plugins/runtimes");

    expect(res.status).toBe(200);
    const body = res.body as Array<{ pluginId: string; runtimeId: string }>;
    const ids = body.map((r) => r.runtimeId).sort();
    expect(ids).toEqual(["hermes", "openclaw", "paperclip"]);
  });
});

describe("routes/context project scoping helpers", () => {
  it("prefers query.projectId over body.projectId", () => {
    const req = {
      query: { projectId: "query-project" },
      body: { projectId: "body-project" },
    } as unknown as express.Request;

    expect(getProjectIdFromRouteRequest(req)).toBe("query-project");
  });

  it("falls back to body.projectId when query.projectId is absent", () => {
    const req = {
      query: {},
      body: { projectId: "body-project" },
    } as unknown as express.Request;

    expect(getProjectIdFromRouteRequest(req)).toBe("body-project");
  });

  it("getScopedStore returns root store when projectId is missing", async () => {
    const store = createMockStore();
    const req = { query: {}, body: {} } as unknown as express.Request;
    const getOrCreateSpy = vi.spyOn(projectStoreResolver, "getOrCreateProjectStore");
    getOrCreateSpy.mockClear();

    const scopedStore = await resolveRouteScopedStore(req, store);

    expect(scopedStore).toBe(store);
    expect(getOrCreateSpy).not.toHaveBeenCalled();
  });

  it("getProjectContext triggers background engine start and falls back to scoped store for first request", async () => {
    const store = createMockStore();
    const fallbackStore = createMockStore();
    const getOrCreateSpy = vi.spyOn(projectStoreResolver, "getOrCreateProjectStore").mockResolvedValueOnce(fallbackStore);

    const req = { query: { projectId: "proj-123" }, body: {} } as unknown as express.Request;
    const onProjectAccessedMock = vi.fn();
    const options = {
      engineManager: {
        getEngine: vi.fn().mockReturnValue(undefined),
        onProjectAccessed: onProjectAccessedMock,
      },
    } as any;

    const context = await resolveRouteProjectContext(req, store, options);

    expect(context.projectId).toBe("proj-123");
    expect(context.engine).toBeUndefined();
    expect(context.store).toBe(fallbackStore);
    // Engine start is triggered as fire-and-forget — not blocking the request
    expect(onProjectAccessedMock).toHaveBeenCalledWith("proj-123");
    expect(getOrCreateSpy).toHaveBeenCalledWith("proj-123");
  });
});

/** Build a minimal multipart/form-data body */
function buildMultipart(fieldName: string, filename: string, contentType: string, content: Buffer): { body: Buffer; boundary: string } {
  const boundary = "----TestBoundary" + Date.now();
  const header = `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`;
  const footer = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([Buffer.from(header), content, Buffer.from(footer)]);
  return { body, boundary };
}

type GitTestRepo = {
  root: string;
  repoDir: string;
  headSha: string;
};

let sharedGitTestRepo: GitTestRepo | null = null;

function getSharedGitTestRepo(): GitTestRepo {
  if (sharedGitTestRepo) {
    return sharedGitTestRepo;
  }

  const root = mkdtempSync(join(tmpdir(), "kb-dashboard-git-"));
  const remoteDir = join(root, "remote.git");
  const repoDir = join(root, "repo");

  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "--initial-branch=main", remoteDir], { stdio: "pipe" });
  execFileSync("git", ["init", "--initial-branch=main", repoDir], { stdio: "pipe" });
  execFileSync("git", ["-C", repoDir, "config", "user.email", "kb-tests@example.com"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoDir, "config", "user.name", "KB Tests"], { stdio: "pipe" });
  writeFileSync(join(repoDir, "README.md"), "# Test Repo\n");
  execFileSync("git", ["-C", repoDir, "add", "README.md"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", "Initial commit"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoDir, "branch", "-M", "main"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", remoteDir], { stdio: "pipe" });
  execFileSync("git", ["-C", repoDir, "push", "-u", "origin", "HEAD"], { stdio: "pipe" });

  const headSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf-8", stdio: "pipe" }).trim();
  sharedGitTestRepo = { root, repoDir, headSha };
  return sharedGitTestRepo;
}

afterAll(() => {
  if (sharedGitTestRepo) {
    rmSync(sharedGitTestRepo.root, { recursive: true, force: true });
    sharedGitTestRepo = null;
  }
});

afterEach(() => {
  resetDiagnosticsSink();
});
