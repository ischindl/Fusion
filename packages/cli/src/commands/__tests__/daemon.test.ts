import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { installShippedSkillsIntoProject, SHIPPED_SKILL_NAMES, type ShippedSkillName } from "../claude-skills.js";

const { mockSyncStartupModels, mockShouldUseHybridExecutor, mockHybridExecutorCtor, mockHybridExecutorInitialize, mockHybridExecutorShutdown, mockHybridExecutorWhenReady, mockReportBuildProvenance } = vi.hoisted(() => ({
  mockSyncStartupModels: vi.fn().mockResolvedValue(undefined),
  mockShouldUseHybridExecutor: vi.fn().mockResolvedValue({ enabled: false, reason: "single-project-local-only" }),
  /*
  FNXC:BuildProvenance 2026-11-01-03:23 (RUFU-359):
  This file's `@fusion/core` mock spreads the REAL module (`importOriginal`), so without an explicit
  override every `runDaemon` boot test in this file would spawn a real `git` subprocess from the new
  boot probe. The override keeps the suite hermetic and makes the call site assertable.
  */
  mockReportBuildProvenance: vi.fn().mockResolvedValue({ artifactPath: "/stub", ageMs: 0, verdict: "unknown" }),
  mockHybridExecutorInitialize: vi.fn().mockResolvedValue(undefined),
  mockHybridExecutorShutdown: vi.fn().mockResolvedValue(undefined),
  mockHybridExecutorWhenReady: vi.fn().mockResolvedValue(undefined),
  mockHybridExecutorCtor: vi.fn().mockImplementation(function () {
    return {
      initialize: mockHybridExecutorInitialize,
      shutdown: mockHybridExecutorShutdown,
      // RUFU-322: keep the fixture shaped like the real executor -- the isolation-transition route
      // gates on whenReady(), so a fixture without it would pass while the route broke.
      whenReady: mockHybridExecutorWhenReady,
      isInitialized: () => true,
    };
  }),
}));
vi.mock("../startup-model-sync.js", () => ({
  syncStartupModels: mockSyncStartupModels,
}));

const mocks = vi.hoisted(() => {
  type ListenCall = {
    port: number;
    host?: string;
    server: {
      close: ReturnType<typeof vi.fn>;
      address: ReturnType<typeof vi.fn>;
      once: (event: string, cb: (...args: unknown[]) => void) => void;
      on: (event: string, cb: (...args: unknown[]) => void) => void;
      emit: (event: string, ...args: unknown[]) => boolean;
    };
  };

  const taskStores: any[] = [];
  const automationStores: any[] = [];
  const agentStores: any[] = [];
  const centralInstances: any[] = [];
  const triageInstances: any[] = [];
  const executorInstances: any[] = [];
  const schedulerInstances: any[] = [];
  const stuckDetectorInstances: any[] = [];
  const selfHealingInstances: any[] = [];
  const cronRunnerInstances: any[] = [];
  const missionAutopilotInstances: any[] = [];
  const missionExecutionLoopInstances: any[] = [];
  const notifierInstances: any[] = [];
  const pluginStoreInstances: any[] = [];
  const pluginLoaderInstances: any[] = [];
  const projectEngineInstances: any[] = [];
  const listenCalls: ListenCall[] = [];

  // GlobalSettingsStore mock
  let globalSettingsData: Record<string, unknown> = {};
  const globalSettingsStoreInstance = {
    /*
    FNXC:CliTests 2026-11-01-03:23 (RUFU-359):
    `getDefaultProject()` in `src/project-context.ts` awaits `globalStore.init()`, and the real
    `GlobalSettingsStore.init` returns a boolean, so a fixture without `init` made EVERY `runDaemon`
    boot in this file reject with `globalStore.init is not a function` — 25 failures, reproduced
    identically at pristine 25be8aabe2 with none of this card's code present (it survives on main
    only because the CLI lane is not in the thin merge gate). Declaring the method here is the
    shared-factory repair; per-test overrides stay where they were.
    */
    init: vi.fn().mockImplementation(() => Promise.resolve(false)),
    getSettings: vi.fn().mockImplementation(() => Promise.resolve({ ...globalSettingsData })),
    updateSettings: vi.fn().mockImplementation((settings: Record<string, unknown>) => {
      globalSettingsData = { ...globalSettingsData, ...settings };
      return Promise.resolve();
    }),
  };

  function createTaskStoreMock() {
    const emitter = new EventEmitter();
    const missionStore = {
      listMissions: vi.fn().mockResolvedValue([]),
    };
    const pluginStore = pluginStoreCtor();

    return {
      init: vi.fn().mockResolvedValue(undefined),
      watch: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
      getFusionDir: vi.fn().mockReturnValue("/repo/.fusion"),
      getRootDir: vi.fn().mockReturnValue("/repo"),
      getMissionStore: vi.fn().mockReturnValue(missionStore),
      getPluginStore: vi.fn().mockReturnValue(pluginStore),
      getGlobalSettingsStore: vi.fn(() => globalSettingsStoreInstance),
      updateGlobalSettings: vi.fn().mockImplementation((settings: Record<string, unknown>) => {
        globalSettingsData = { ...globalSettingsData, ...settings };
        return Promise.resolve(globalSettingsData);
      }),
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        recycleWorktrees: false,
        autoMerge: false,
        pollIntervalMs: 60_000,
        openrouterModelSync: false,
      }),
      updateSettings: vi.fn().mockResolvedValue(undefined),
      listTasks: vi.fn().mockResolvedValue([]),
      getTask: vi.fn(),
      updateTask: vi.fn().mockResolvedValue(undefined),
      moveTask: vi.fn().mockResolvedValue(undefined),
      updatePrInfo: vi.fn().mockResolvedValue(undefined),
      logEntry: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        emitter.on(event, handler);
      }),
      off: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        emitter.off(event, handler);
      }),
      emit: emitter.emit.bind(emitter),
      getActiveMergingTask: vi.fn().mockReturnValue(undefined),
    };
  }

  function createMockServer(port: number) {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      close: vi.fn((cb?: () => void) => cb?.()),
      address: vi.fn(() => ({ port, family: "IPv4", address: "0.0.0.0" })),
      once: emitter.once.bind(emitter),
      on: emitter.on.bind(emitter),
    });
  }

  const taskStoreCtor = vi.fn().mockImplementation(function () {
    const store = createTaskStoreMock();
    taskStores.push(store);
    return store;
  });

  const automationStoreCtor = vi.fn().mockImplementation(function () {
    const automationStore = {
      init: vi.fn().mockResolvedValue(undefined),
    };
    automationStores.push(automationStore);
    return automationStore;
  });

  const agentStoreCtor = vi.fn().mockImplementation(function () {
    const agentStore = {
      init: vi.fn().mockResolvedValue(undefined),
    };
    agentStores.push(agentStore);
    return agentStore;
  });

  const centralCoreCtor = vi.fn().mockImplementation(function () {
    const now = new Date().toISOString();
    const projects = [
      { id: "project-1", name: "Test Project", path: "/repo", status: "active", isolationMode: "in-process", createdAt: now, updatedAt: now },
    ];

    const instance = {
      init: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      getProjectByPath: vi.fn().mockImplementation((path: string) =>
        Promise.resolve(projects.find((project) => project.path === path) ?? null),
      ),
      registerProject: vi.fn().mockImplementation(({ name, path, isolationMode }: { name: string; path: string; isolationMode: "in-process" | "child-process" }) => {
        const project = {
          id: `project-${projects.length + 1}`,
          name,
          path,
          status: "inactive",
          isolationMode,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        projects.push(project);
        return Promise.resolve(project);
      }),
      ensureProjectForPath: vi.fn().mockImplementation(async ({ path, name, isolationMode }: { path: string; name?: string; isolationMode?: "in-process" | "child-process" }) => ({
        outcome: "registered",
        project: await instance.registerProject({
          name: name ?? "unnamed",
          path,
          isolationMode: isolationMode ?? "in-process",
        }),
      })),
      updateProject: vi.fn().mockImplementation((id: string, patch: { status?: string }) => {
        const index = projects.findIndex((project) => project.id === id);
        if (index >= 0) {
          projects[index] = {
            ...projects[index],
            ...patch,
            updatedAt: new Date().toISOString(),
          };
        }
        return Promise.resolve();
      }),
      getProject: vi.fn().mockImplementation((id: string) =>
        Promise.resolve(projects.find((project) => project.id === id) ?? null),
      ),
      listProjects: vi.fn().mockImplementation(() => Promise.resolve([...projects])),
      getDefaultProjectId: vi.fn().mockResolvedValue(undefined),
      listNodes: vi.fn().mockResolvedValue([
        { id: "node-local", name: "local", type: "local", status: "offline" },
      ]),
      updateNode: vi.fn().mockResolvedValue(undefined),
      startDiscovery: vi.fn().mockResolvedValue({}),
      stopDiscovery: vi.fn(),
    };
    centralInstances.push(instance);
    return instance;
  });

  const createServerMock = vi.fn().mockImplementation(() => ({
    listen: vi.fn((port: number, host?: string) => {
      const actualPort = port === 0 ? 5050 : port;
      const server = createMockServer(actualPort);
      listenCalls.push({ port, host, server });
      queueMicrotask(() => {
        server.emit("listening");
      });
      return server;
    }),
  }));

  const triageCtor = vi.fn().mockImplementation(function () {
    const triage = {
      start: vi.fn(),
      stop: vi.fn(),
      markStuckAborted: vi.fn(),
    };
    triageInstances.push(triage);
    return triage;
  });

  const executorCtor = vi.fn().mockImplementation(function () {
    const executor = {
      resumeOrphaned: vi.fn().mockResolvedValue(undefined),
      markStuckAborted: vi.fn(),
      handleLoopDetected: vi.fn().mockResolvedValue(false),
      recoverCompletedTask: vi.fn().mockResolvedValue(false),
      getExecutingTaskIds: vi.fn().mockReturnValue(new Set()),
    };
    executorInstances.push(executor);
    return executor;
  });

  const schedulerCtor = vi.fn().mockImplementation(function () {
    const scheduler = {
      start: vi.fn(),
      stop: vi.fn(),
    };
    schedulerInstances.push(scheduler);
    return scheduler;
  });

  const stuckDetectorCtor = vi.fn().mockImplementation(function () {
    const detector = {
      start: vi.fn(),
      stop: vi.fn(),
      checkNow: vi.fn().mockResolvedValue(undefined),
    };
    stuckDetectorInstances.push(detector);
    return detector;
  });

  const selfHealingCtor = vi.fn().mockImplementation(function () {
    const manager = {
      start: vi.fn(),
      stop: vi.fn(),
      checkStuckBudget: vi.fn().mockResolvedValue(true),
    };
    selfHealingInstances.push(manager);
    return manager;
  });

  const cronRunnerCtor = vi.fn().mockImplementation(function () {
    const cron = {
      start: vi.fn(),
      stop: vi.fn(),
    };
    cronRunnerInstances.push(cron);
    return cron;
  });

  const missionAutopilotCtor = vi.fn().mockImplementation(function () {
    const autopilot = {
      start: vi.fn(),
      stop: vi.fn(),
      setScheduler: vi.fn(),
    };
    missionAutopilotInstances.push(autopilot);
    return autopilot;
  });

  const missionExecutionLoopCtor = vi.fn().mockImplementation(function () {
    const loop = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      processTaskOutcome: vi.fn().mockResolvedValue(undefined),
      recoverActiveMissions: vi.fn().mockResolvedValue(undefined),
    };
    missionExecutionLoopInstances.push(loop);
    return loop;
  });

  const notifierCtor = vi.fn().mockImplementation(function () {
    const notifier = {
      start: vi.fn(),
      stop: vi.fn(),
    };
    notifierInstances.push(notifier);
    return notifier;
  });

  const pluginStoreCtor = vi.fn().mockImplementation(function () {
    const pluginStore = {
      init: vi.fn().mockResolvedValue(undefined),
      listPlugins: vi.fn().mockResolvedValue([]),
      getPlugin: vi.fn(),
      registerPlugin: vi.fn(),
      enablePlugin: vi.fn(),
      disablePlugin: vi.fn(),
      updatePluginSettings: vi.fn(),
      unregisterPlugin: vi.fn(),
      updatePluginState: vi.fn(),
    };
    pluginStoreInstances.push(pluginStore);
    return pluginStore;
  });

  const pluginLoaderCtor = vi.fn().mockImplementation(function () {
    const pluginLoader = {
      loadPlugin: vi.fn().mockResolvedValue(undefined),
      loadAllPlugins: vi.fn().mockResolvedValue({ loaded: 0, errors: 0 }),
      getPluginSkills: vi.fn().mockReturnValue([]),
      stopAllPlugins: vi.fn().mockResolvedValue(undefined),
      stopPlugin: vi.fn().mockResolvedValue(undefined),
      reloadPlugin: vi.fn().mockResolvedValue(undefined),
      getPluginRoutes: vi.fn().mockReturnValue([]),
      getPlugin: vi.fn(),
      getLoadedPlugins: vi.fn().mockReturnValue([]),
    };
    pluginLoaderInstances.push(pluginLoader);
    return pluginLoader;
  });

  const authStorage = {
    getApiKey: vi.fn().mockResolvedValue(undefined),
    reload: vi.fn(),
    getOAuthProviders: vi.fn().mockReturnValue([]),
    hasAuth: vi.fn().mockReturnValue(false),
    login: vi.fn(),
    logout: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
    get: vi.fn(),
    setModelRuntime: vi.fn(),
  };

  const modelRegistry = {
    getAll: vi.fn().mockReturnValue([]),
    registerProvider: vi.fn(),
    unregisterProvider: vi.fn(),
    refresh: vi.fn(),
  };

  /*
  FNXC:CliTests 2026-07-16-10:25:
  pi 0.80.8 made the real registry factory create a ModelRuntime and call authStorage.setModelRuntime. Daemon startup tests must bypass that runtime path and bind provider registration to this shared model registry.
  */
  const createFusionModelRegistryMock = vi.fn(async () => modelRegistry);

  const refreshAllCustomProviderModels = vi.fn().mockResolvedValue({ refreshed: 0, failed: 0, skipped: 0 });
  const createSkillsAdapterMock = vi.fn().mockReturnValue(undefined);

  const agentSemaphoreCtor = vi.fn().mockImplementation(function () {
    return {
      _active: 0,
      run: (fn: () => Promise<unknown>) => fn(),
    };
  });

  const heartbeatMonitorCtor = vi.fn().mockImplementation(function () {
    return {
      start: vi.fn(),
      stop: vi.fn(),
      startRun: vi.fn().mockResolvedValue({ id: "run-1" }),
      executeHeartbeat: vi.fn().mockResolvedValue({ id: "run-1" }),
      stopRun: vi.fn().mockResolvedValue(undefined),
    };
  });

  const heartbeatTriggerSchedulerCtor = vi.fn().mockImplementation(function () {
    return {
      start: vi.fn(),
      stop: vi.fn(),
      registerAgent: vi.fn(),
      getRegisteredAgents: vi.fn().mockReturnValue([]),
    };
  });

  const createAiPromptExecutorMock = vi.fn().mockResolvedValue(vi.fn().mockResolvedValue("ok"));
  const syncInsightExtractionAutomationMock = vi.fn().mockResolvedValue(undefined);
  const processAndAuditInsightExtractionMock = vi.fn().mockResolvedValue({
    generatedAt: new Date().toISOString(),
    health: "healthy",
    checks: [],
    workingMemory: { exists: true, size: 100, sectionCount: 2 },
    insightsMemory: { exists: true, size: 50, insightCount: 3, categories: {}, lastUpdated: "2026-04-09" },
    extraction: { runAt: new Date().toISOString(), success: true, insightCount: 3, duplicateCount: 0, skippedCount: 0, summary: "Test" },
    pruning: { applied: false },
  });

  const projectEngineCtor = vi.fn().mockImplementation(function (runtimeConfig: { workingDirectory: string }, _centralCore: unknown, options: { onInsightRunProcessed?: unknown }) {
    const store = taskStoreCtor(runtimeConfig.workingDirectory);
    const automationStore = automationStoreCtor(runtimeConfig.workingDirectory);
    const agentStore = agentStoreCtor();
    const semaphore = agentSemaphoreCtor();
    const heartbeatMonitor = heartbeatMonitorCtor({});
    const heartbeatTriggerScheduler = heartbeatTriggerSchedulerCtor(agentStore, vi.fn(), store);
    const missionAutopilot = missionAutopilotCtor();
    const missionExecutionLoop = missionExecutionLoopCtor();
    const triage = triageCtor(store, undefined, { semaphore });
    const executor = executorCtor(store, undefined, { semaphore });
    const scheduler = schedulerCtor(store, { semaphore });
    const stuckDetector = stuckDetectorCtor();
    const selfHealing = selfHealingCtor();
    const cronRunner = cronRunnerCtor(store, automationStore, {
      onScheduleRunProcessed: options.onInsightRunProcessed,
    });
    const notifier = notifierCtor();

    const engine = {
      start: vi.fn(async () => {
        await store.init();
        await automationStore.init();
        await agentStore.init();
        const settings = await store.getSettings();
        try {
          await syncInsightExtractionAutomationMock(automationStore, settings);
        } catch (err) {
          console.error(`[memory-audit] Failed to sync insight extraction: ${err instanceof Error ? err.message : String(err)}`);
        }
        triage.start();
        scheduler.start();
        missionAutopilot.start();
        stuckDetector.start();
        selfHealing.start();
        cronRunner.start();
        notifier.start();
        heartbeatMonitor.start();
        heartbeatTriggerScheduler.start();
        await executor.resumeOrphaned();
        await createAiPromptExecutorMock(runtimeConfig.workingDirectory);
      }),
      stop: vi.fn(async () => {
        selfHealing.stop();
        stuckDetector.stop();
        missionAutopilot.stop();
        triage.stop();
        scheduler.stop();
        cronRunner.stop();
        notifier.stop();
        heartbeatMonitor.stop();
        heartbeatTriggerScheduler.stop();
      }),
      getTaskStore: vi.fn(() => store),
      getProjectId: vi.fn(() => runtimeConfig.projectId),
      getWorkingDirectory: vi.fn(() => runtimeConfig.workingDirectory),
      getAutomationStore: vi.fn(() => automationStore),
      getRuntime: vi.fn(() => ({
        getHeartbeatMonitor: () => heartbeatMonitor,
        getMissionAutopilot: () => missionAutopilot,
        getMissionExecutionLoop: () => missionExecutionLoop,
      })),
      onMerge: vi.fn().mockResolvedValue(undefined),
    };
    projectEngineInstances.push(engine);
    return engine;
  });

  return {
    taskStores,
    automationStores,
    agentStores,
    centralInstances,
    triageInstances,
    executorInstances,
    schedulerInstances,
    stuckDetectorInstances,
    selfHealingInstances,
    cronRunnerInstances,
    missionAutopilotInstances,
    missionExecutionLoopInstances,
    notifierInstances,
    pluginLoaderInstances,
    projectEngineInstances,
    listenCalls,
    globalSettingsStoreInstance,
    globalSettingsData,
    taskStoreCtor,
    automationStoreCtor,
    agentStoreCtor,
    centralCoreCtor,
    createServerMock,
    triageCtor,
    executorCtor,
    schedulerCtor,
    stuckDetectorCtor,
    selfHealingCtor,
    cronRunnerCtor,
    missionAutopilotCtor,
    missionExecutionLoopCtor,
    notifierCtor,
    pluginStoreCtor,
    pluginLoaderCtor,
    projectEngineCtor,
    agentSemaphoreCtor,
    heartbeatMonitorCtor,
    heartbeatTriggerSchedulerCtor,
    createAiPromptExecutorMock,
    syncInsightExtractionAutomationMock,
    processAndAuditInsightExtractionMock,
    authStorage,
    modelRegistry,
    createFusionModelRegistryMock,
    refreshAllCustomProviderModels,
    createSkillsAdapterMock,
    reset() {
      taskStores.length = 0;
      automationStores.length = 0;
      agentStores.length = 0;
      centralInstances.length = 0;
      triageInstances.length = 0;
      executorInstances.length = 0;
      schedulerInstances.length = 0;
      stuckDetectorInstances.length = 0;
      selfHealingInstances.length = 0;
      cronRunnerInstances.length = 0;
      missionAutopilotInstances.length = 0;
      missionExecutionLoopInstances.length = 0;
      notifierInstances.length = 0;
      pluginStoreInstances.length = 0;
      pluginLoaderInstances.length = 0;
      projectEngineInstances.length = 0;
      listenCalls.length = 0;
      globalSettingsData = {};
      syncInsightExtractionAutomationMock.mockReset();
      syncInsightExtractionAutomationMock.mockResolvedValue(undefined);
      processAndAuditInsightExtractionMock.mockClear();
      createAiPromptExecutorMock.mockClear();
      refreshAllCustomProviderModels.mockReset();
      refreshAllCustomProviderModels.mockResolvedValue({ refreshed: 0, failed: 0, skipped: 0 });
      globalSettingsStoreInstance.getSettings.mockReset();
      globalSettingsStoreInstance.getSettings.mockImplementation(() => Promise.resolve({ ...globalSettingsData }));
    },
  };
});

vi.mock("@fusion/core", async (importOriginal) => {
  const { createCliCoreMock } = await import("../../test/mockCoreEngine");
  return createCliCoreMock(() => importOriginal<typeof import("@fusion/core")>(), {
  TaskStore: mocks.taskStoreCtor,
  AutomationStore: mocks.automationStoreCtor,
  AgentStore: mocks.agentStoreCtor,
  CentralCore: mocks.centralCoreCtor,
  PluginStore: mocks.pluginStoreCtor,
  PluginLoader: mocks.pluginLoaderCtor,
  GlobalSettingsStore: vi.fn().mockImplementation(function () {
    return mocks.globalSettingsStoreInstance;
  }),
  resolveGlobalDir: vi.fn().mockReturnValue("/home/user/.fusion"),
  getEnabledPiExtensionPaths: vi.fn(() => []),
  DaemonTokenManager: vi.fn().mockImplementation(function () {
    return {
      getToken: vi.fn().mockImplementation(() => Promise.resolve(mocks.globalSettingsData.daemonToken as string | undefined)),
      generateToken: vi.fn().mockImplementation(function () {
        const token = "fn_a1b2c3d4e5f6789012345678901234ab";
        mocks.globalSettingsData.daemonToken = token;
        return Promise.resolve(token);
      }),
      /*
      FNXC:BearerTokenRotation 2026-11-23-09:05 (RUFU-687):
      The fixture now carries `rotateToken()` because `fn daemon --rotate-token` is its first production
      caller. It mints a fresh value (the real `DaemonTokenManager.rotateToken` is idempotent and always
      writes a new one) rather than returning a constant, so a test can prove the rotated value differs
      from the value that was leaked.
      */
      rotateToken: vi.fn().mockImplementation(function () {
        const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
        const token = `fn_${hex}`;
        mocks.globalSettingsData.daemonToken = token;
        return Promise.resolve(token);
      }),
    };
  }),
  getTaskMergeBlocker: vi.fn().mockReturnValue(null),
  reportBuildProvenance: mockReportBuildProvenance,
  syncInsightExtractionAutomation: mocks.syncInsightExtractionAutomationMock,
  INSIGHT_EXTRACTION_SCHEDULE_NAME: "Memory Insight Extraction",
  processAndAuditInsightExtraction: mocks.processAndAuditInsightExtractionMock,
  });
});

vi.mock("@fusion/dashboard", () => ({
  /*
  FNXC:TestInfrastructure 2026-07-13-10:25: Source files named-import these from @fusion/dashboard barrel; mock must surface them.
  FNXC:CliTests 2026-07-13-09:40: Missing dashboard barrel exports added for mock completeness (scripts/check-mock-completeness.mjs gate).
  FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932): this key was declared twice in this literal with
  byte-identical values, so the second copy was dead code. The duplicate is removed and the two
  barrel-completeness notes above now describe this single declaration; `check-no-duplicate-test-object-keys.mjs`
  keeps the class red because ESLint global-ignores these test files.
  */
  registerGithubTrackingHook: vi.fn(),
  // FNXC:CliTests 2026-07-13-08:10: @fusion/dashboard barrel re-exports cli-package-version helpers; mock must surface them for startup model sync.
isUnresolvedCliPackageVersion: vi.fn(() => false),
resolveCliPackageVersionInfo: vi.fn(() => ({ version: "0.0.0-test", isUnresolved: false })),
  getCliPackageVersion: vi.fn(() => "0.0.0"),
  // FNXC:CliTests 2026-07-13-08:00: getCliPackageVersion added to @fusion/dashboard barrel export; mock must surface it for daemon/serve startup model sync.
  createServer: mocks.createServerMock,
  GitHubClient: vi.fn().mockImplementation(function () {
    return {};
  }),
  createSkillsAdapter: mocks.createSkillsAdapterMock,
  createDashboardMissionForgeReader: vi.fn((options: { getGitLabClient?: () => Promise<{ listNotes: (resource: string, project: string, iid: number) => Promise<string[]> } | undefined> }) => ({
    read: async (task: { gitlabTracking?: { item?: { kind: string; projectPath?: string; iid?: number } } }) => {
      const item = task.gitlabTracking?.item;
      const client = await options.getGitLabClient?.();
      if (item?.projectPath && item.iid && client) await client.listNotes(item.kind === "merge_request" ? "merge_requests" : "issues", item.projectPath, item.iid);
      return { records: [] };
    },
  })),
  resolveGitLabClient: vi.fn(),
  /*
  FNXC:BoundedShutdown 2026-12-13-02:40 (RUFU-928): src/lib/shutdown-ceiling.ts named-imports the boot heap
  ceiling descriptor from this barrel, so the mock must surface it or every shutdown-wiring test dies on a
  missing export before it reaches any assertion. The ceiling record falls back to v8.getHeapStatistics()
  when the injected descriptor is absent, so a fixed default shape is faithful enough for these harnesses.
  */
  getBootHeapCeiling: vi.fn(() => ({ heapLimitBytes: 0, source: "v8-default", isV8Default: true })),
  getProjectSettingsPath: vi.fn().mockReturnValue("/tmp/project/.fusion/settings.json"),
  loadTlsCredentialsFromEnv: vi.fn().mockReturnValue(undefined),
  refreshAllCustomProviderModels: mocks.refreshAllCustomProviderModels,
}));

/*
FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P0):
The daemon answers the database engine claim at boot, so the harness answers it too and records what
happens to the lease handle. The shared `teardownSequence` is the point: the P0 defect was not that the
release was missing but that it sat behind the teardown that closes the store holding the lease, so a
graceful restart was refused for up to the lease TTL. Ordering is the assertion, not the call.
*/
const { claimEngineExecutionMock, engineClaimReleaseMock, teardownSequence } = vi.hoisted(() => {
  const sequence: string[] = [];
  const release = vi.fn(async () => { sequence.push("claim-release"); });
  return {
    teardownSequence: sequence,
    engineClaimReleaseMock: release,
    claimEngineExecutionMock: vi.fn(async () => ({
      disposition: "claimed",
      symbol: "fusion:database-engine:test",
      release,
    })),
  };
});

vi.mock("@fusion/engine", async (importOriginal) => {
  const { createCliEngineMock } = await import("../../test/mockCoreEngine");
  return createCliEngineMock(() => importOriginal<typeof import("@fusion/engine")>(), {
    createFusionAuthStorage: vi.fn(() => mocks.authStorage),
    createFusionModelRegistry: mocks.createFusionModelRegistryMock,
    claimDatabaseEngineExecution: claimEngineExecutionMock,
    ProjectEngine: mocks.projectEngineCtor,
    ProjectEngineManager: vi.fn().mockImplementation(function (centralCore: any, options: any) {
    const engines = new Map<string, any>();
    return {
      startAll: vi.fn(async () => {
        const projects = await centralCore.listProjects();
        for (const project of projects) {
          const engine = mocks.projectEngineCtor(
            { projectId: project.id, workingDirectory: project.path, isolationMode: "in-process", maxConcurrent: 4, maxWorktrees: 10 },
            centralCore,
            { ...options, projectId: project.id },
          );
          await engine.start();
          engines.set(project.id, engine);
        }
      }),
      getEngine: vi.fn((id: string) => engines.get(id)),
      getAllEngines: vi.fn(() => engines),
      getStore: vi.fn((id: string) => engines.get(id)?.getTaskStore()),
      has: vi.fn((id: string) => engines.has(id)),
      ensureEngine: vi.fn(async (id: string) => engines.get(id)),
      stopAll: vi.fn(async () => {
        teardownSequence.push("engine-stop");
        for (const engine of engines.values()) await engine.stop();
        engines.clear();
      }),
      onProjectAccessed: vi.fn(),
      startReconciliation: vi.fn(),
    };
  }),
  PeerExchangeService: vi.fn().mockImplementation(function () {
    return {
      start: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      updateGlobalSettings: vi.fn(),
    };
  }),
  TriageProcessor: mocks.triageCtor,
  TaskExecutor: mocks.executorCtor,
  Scheduler: mocks.schedulerCtor,
  AgentSemaphore: mocks.agentSemaphoreCtor,
  aiMergeTask: vi.fn().mockResolvedValue({ merged: true }),
  UsageLimitPauser: vi.fn().mockImplementation(function () {
    return {};
  }),
  PRIORITY_MERGE: 100,
  scanIdleWorktrees: vi.fn().mockResolvedValue([]),
  cleanupOrphanedWorktrees: vi.fn().mockResolvedValue(0),
  NtfyNotifier: mocks.notifierCtor,
  PrMonitor: vi.fn().mockImplementation(function () {
    return {
      onNewComments: vi.fn(),
    };
  }),
  PrCommentHandler: vi.fn().mockImplementation(() => ({
    handleNewComments: vi.fn(),
    createFollowUpTask: vi.fn().mockResolvedValue(undefined),
  })),
  CronRunner: mocks.cronRunnerCtor,
  StuckTaskDetector: mocks.stuckDetectorCtor,
  SelfHealingManager: mocks.selfHealingCtor,
  MissionAutopilot: mocks.missionAutopilotCtor,
  MissionExecutionLoop: mocks.missionExecutionLoopCtor,
  createAiPromptExecutor: mocks.createAiPromptExecutorMock,
  HeartbeatMonitor: mocks.heartbeatMonitorCtor,
  HeartbeatTriggerScheduler: mocks.heartbeatTriggerSchedulerCtor,
  shouldUseHybridExecutor: mockShouldUseHybridExecutor,
  HybridExecutor: mockHybridExecutorCtor,
  });
});
vi.mock("@earendil-works/pi-coding-agent", () => ({
  LegacyCredentialStorage: {
    create: vi.fn(() => mocks.authStorage),
  },
  DefaultPackageManager: vi.fn().mockImplementation(function () {
    return {
      resolve: vi.fn().mockResolvedValue({ extensions: [] }),
    };
  }),
  ModelRegistry: {
    create: vi.fn(() => mocks.modelRegistry),
    inMemory: vi.fn(() => mocks.modelRegistry),
  },
  SettingsManager: {
    create: vi.fn(() => ({})),
  },
  discoverAndLoadExtensions: vi.fn().mockResolvedValue({
    runtime: { pendingProviderRegistrations: [] },
    errors: [],
  }),
  getAgentDir: vi.fn(() => "/mock-agent-dir"),
  createExtensionRuntime: vi.fn(),
}));

vi.mock("../task-lifecycle.js", () => ({
  getMergeStrategy: vi.fn((settings: { mergeStrategy?: "direct" | "pull-request" }) => settings.mergeStrategy ?? "direct"),
  processPullRequestMergeTask: vi.fn().mockResolvedValue("waiting"),
  createGroupPrCallback: vi.fn(() => vi.fn()),
  syncGroupPrCallback: vi.fn(() => vi.fn()),
  createPrNodeGithubOps: vi.fn(() => ({})),
  createPrReconcileGithubOps: vi.fn(() => ({})),
}));

const { mockInstallSkillsForProject, mockEnsureSkillsOnStartup } = vi.hoisted(() => ({
  mockInstallSkillsForProject: vi.fn(() => []),
  mockEnsureSkillsOnStartup: vi.fn(() => []),
}));

vi.mock("../claude-skills-runner.js", () => ({
  maybeInstallClaudeSkillForNewProject: mockInstallSkillsForProject,
  ensureClaudeSkillsForAllProjectsOnStartup: mockEnsureSkillsOnStartup,
}));

vi.mock("../../project-context.js", () => ({
  resolveProject: vi.fn().mockRejectedValue(new Error("project not initialized")),
  /*
  FNXC:DatabaseEngineClaim 2026-12-19-09:03 (RUFU-1200):
  The daemon boots through the host-only default-project helper. Keep that boot resolution hermetic
  instead of letting the real helper open a global store before the claim ordering runs. The mock path
  is repo-root-relative from this test file; the old ../ path mocked a different module and left all
  daemon boot tests running the real project resolver.
  */
  resolveHostRuntimeProjectPath: vi.fn().mockImplementation((_globalDir?: string, cwd = process.cwd()) => Promise.resolve(cwd)),
}));

const { runDaemon } = await import("../daemon.js");

describe("runDaemon", () => {
  it("C6/C7c: fn daemon drives project registration and startup multi-skill paths", async () => {
    /* FNXC:ComputerUseSkill 2026-08-11-07:43: This executes daemon's server options and startup
     * path; its reload startup site is separately pinned by C7d's seven-site inventory. */
    mockInstallSkillsForProject.mockClear();
    mockEnsureSkillsOnStartup.mockClear();
    const projectPath = mkdtempSync(join(tmpdir(), "fusion-daemon-skills-"));
    const sources = Object.fromEntries(SHIPPED_SKILL_NAMES.map((skillName) => {
      const source = join(projectPath, "sources", skillName);
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "SKILL.md"), `name: ${skillName}`);
      return [skillName, source];
    })) as Record<ShippedSkillName, string>;
    mockInstallSkillsForProject.mockImplementationOnce((path: string) => installShippedSkillsIntoProject(path, { enabled: true, sources }));
    mockEnsureSkillsOnStartup.mockImplementationOnce(() => SHIPPED_SKILL_NAMES.map((skillName) => ({ outcome: "already-installed", target: skillName })));
    await runDaemon({});
    const options = mocks.createServerMock.mock.calls.at(-1)?.[1] as { onProjectRegistered?: (project: { path: string }) => void };
    options.onProjectRegistered?.({ path: projectPath });
    expect(mockInstallSkillsForProject).toHaveBeenCalledWith(projectPath);
    expect(mockInstallSkillsForProject.mock.results[0]?.value.map((result: { outcome: string }) => result.outcome)).toEqual(["installed", "installed"]);
    expect(mockEnsureSkillsOnStartup.mock.results[0]?.value.map((result: { outcome: string }) => result.outcome)).toEqual(["already-installed", "already-installed"]);
    await triggerSignal("SIGINT");
  });

  it("invokes shared startup model sync", async () => {
    const { runDaemon } = await import("../daemon.js");
    await runDaemon({});
    expect(mockSyncStartupModels).toHaveBeenCalledTimes(1);
  });

  /*
  FNXC:BuildProvenance 2026-11-01-03:23 (RUFU-359):
  The automated proof that `fusion daemon` is one of the wired boot surfaces. Before this call site,
  a long-lived deployment that printed nothing about its own build age was indistinguishable from a
  current one, so "the landed fix seems not to work" cost a whole investigation to rule out.
  Asserted loosely on the artifact path (`dist` in a built run, `src` under a source run) because the
  contract is "the loaded module file, never a cwd" — pinning an absolute path would make the test
  false on every other checkout.
  */
  it("reports build provenance at boot against the loaded module file", async () => {
    mockReportBuildProvenance.mockClear();
    const { runDaemon } = await import("../daemon.js");
    await runDaemon({});
    expect(mockReportBuildProvenance).toHaveBeenCalledTimes(1);
    const args = mockReportBuildProvenance.mock.calls[0]?.[0] as { artifactPath: string };
    expect(typeof args.artifactPath).toBe("string");
    expect(args.artifactPath).toMatch(/(dist|src)/);
  });

  it("binds GitLab mission evidence to the executing engine's project store", async () => {
    const dashboard = await import("@fusion/dashboard");
    const { ProjectEngineManager } = await import("@fusion/engine");
    const listNotes = vi.fn().mockResolvedValue(["merged review receipt"]);
    vi.mocked(dashboard.resolveGitLabClient).mockResolvedValue({ ok: true, client: { listNotes } } as any);
    await runDaemon({});

    const factory = vi.mocked(ProjectEngineManager).mock.calls.at(-1)?.[1]?.createMissionValidationEvidenceProvider;
    const projectStore = {};
    const reader = (factory?.(projectStore as never) as any).forgeReader;
    await reader.read({ gitlabTracking: { item: { kind: "merge_request", projectPath: "group/project", iid: 3 } } });

    expect(dashboard.resolveGitLabClient).toHaveBeenCalledWith(projectStore);
    expect(listNotes).toHaveBeenCalledWith("merge_requests", "group/project", 3);
    await triggerSignal("SIGINT");
  });

  it("binds native auto-merge to the executing engine's store", async () => {
    const lifecycle = await import("../task-lifecycle.js");
    const { ProjectEngineManager } = await import("@fusion/engine");
    await runDaemon({});

    const factory = vi.mocked(ProjectEngineManager).mock.calls.at(-1)?.[1]?.createPrNodeGithubOps;
    const otherProjectStore = { getSettings: vi.fn().mockResolvedValue({ githubNativeAutoMerge: true }) };
    factory?.(otherProjectStore as never);
    const resolver = vi.mocked(lifecycle.createPrNodeGithubOps).mock.calls.at(-1)?.[1]?.isNativeAutoMergeEnabled;

    await expect(resolver?.({ id: "FN-shared" } as never)).resolves.toBe(true);
    expect(otherProjectStore.getSettings).toHaveBeenCalledOnce();

    await triggerSignal("SIGINT");
  });

  it("projects refreshed Pi xAI rows under grok-cli", async () => {
    mocks.modelRegistry.getAll.mockReturnValue([{
      provider: "xai",
      id: "grok-dynamic",
      name: "Pi Grok",
      reasoning: true,
    }]);

    await runDaemon({});

    expect(mocks.modelRegistry.refresh).toHaveBeenCalled();
    expect(mocks.modelRegistry.registerProvider).toHaveBeenCalledWith("grok-cli", expect.objectContaining({
      models: [expect.objectContaining({ id: "grok-dynamic", name: "Pi Grok", reasoning: true })],
    }));

    await triggerSignal("SIGINT");
  });

  it("starts daemon before background custom provider refresh settles", async () => {
    mocks.refreshAllCustomProviderModels.mockImplementationOnce(() => new Promise(() => undefined));
    mocks.globalSettingsStoreInstance.getSettings.mockResolvedValue({
      customProviders: [{
        id: "cp-1",
        name: "Custom Proxy",
        apiType: "openai-compatible",
        baseUrl: "https://proxy.example.com/v1",
        models: [{ id: "configured-model", name: "Configured model" }],
      }],
    });

    await runDaemon({});

    expect(mocks.refreshAllCustomProviderModels).toHaveBeenCalledTimes(1);
    expect(mocks.modelRegistry.registerProvider).toHaveBeenCalledWith(
      expect.stringContaining("custom-proxy"),
      expect.objectContaining({ models: [expect.objectContaining({ id: "configured-model" })] }),
    );

    await triggerSignal("SIGINT");
  });

  it("continues startup provider registration when custom provider refresh fails", async () => {
    mocks.refreshAllCustomProviderModels.mockRejectedValueOnce(new Error("provider offline"));
    mocks.globalSettingsStoreInstance.getSettings.mockResolvedValue({
      customProviders: [{
        id: "cp-1",
        name: "Custom Proxy",
        apiType: "openai-compatible",
        baseUrl: "https://proxy.example.com/v1",
        models: [{ id: "configured-model", name: "Configured model" }],
      }],
    });

    await runDaemon({});

    expect(mocks.refreshAllCustomProviderModels).toHaveBeenCalledTimes(1);
    expect(mocks.modelRegistry.registerProvider).toHaveBeenCalledWith(
      expect.stringContaining("custom-proxy"),
      expect.objectContaining({ models: [expect.objectContaining({ id: "configured-model" })] }),
    );

    await triggerSignal("SIGINT");
  });
  const originalCwd = process.cwd;
  const originalExit = process.exit;

  let signalHandlers: Record<"SIGINT" | "SIGTERM", Array<() => void>>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  let processOnSpy: ReturnType<typeof vi.spyOn>;

  /*
  FNXC:BoundedShutdown 2026-12-13-02:45 (RUFU-928):
  The bounded-shutdown wiring ends the clean teardown with `finish()`, whose single event-loop turn is a
  `setTimeout(0)` macrotask. One tick here returned BEFORE the shutdown reached that turn, so the exit
  landed during the NEXT test: a SIGTERM test observed the previous SIGINT shutdown's code, and a
  "process.exit is NOT called" test observed a stale call. Drain the macrotask queue instead of guessing
  a tick count - the shutdown is bounded, so this cannot loop long.
  */
  async function triggerSignal(signal: "SIGINT" | "SIGTERM") {
    const handlers = signalHandlers[signal];
    expect(handlers.length).toBeGreaterThan(0);
    handlers[handlers.length - 1]();
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reset();

    signalHandlers = { SIGINT: [], SIGTERM: [] };

    logSpy = vi.spyOn(console, "log").mockImplementation(function () {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(function () {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(function () {});

    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue("/repo");
    processOnSpy = vi.spyOn(process, "on").mockImplementation(((event: string, listener: () => void) => {
      if (event === "SIGINT" || event === "SIGTERM") {
        signalHandlers[event].push(listener);
      }
      return process;
    }) as typeof process.on);
    process.exit = vi.fn() as never;
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    cwdSpy.mockRestore();
    processOnSpy.mockRestore();
    process.cwd = originalCwd;
    process.exit = originalExit;
  });

  it("initializes stores, starts engine services, and creates a headless server with daemon auth", async () => {
    await runDaemon({});

    expect(mocks.taskStoreCtor).toHaveBeenCalledWith("/repo");
    expect(mocks.taskStores[0].init).toHaveBeenCalledTimes(1);
    expect(mocks.taskStores[0].watch).toHaveBeenCalledTimes(1);

    expect(mocks.createServerMock).toHaveBeenCalledTimes(1);
    const serverOptions = mocks.createServerMock.mock.calls[0][1];
    expect(serverOptions).toMatchObject({
      headless: true,
    });
    // Verify daemon token was passed
    expect(serverOptions.daemon).toBeDefined();
    expect(typeof serverOptions.daemon.token).toBe("string");
    expect(serverOptions.daemon.token.startsWith("fn_")).toBe(true);

    expect(mocks.triageInstances[0].start).toHaveBeenCalledTimes(1);
    expect(mocks.schedulerInstances[0].start).toHaveBeenCalledTimes(1);

    await triggerSignal("SIGINT");
  });

  /*
   * FNXC:PluginSkillsPostgres 2026-07-14-17:47:
   * `fn daemon` skill discovery is metadata-only. Its request-scoped loader must not persist synthetic plugin starts, stops, or errors.
   */
  it("keeps request-scoped plugin skill discovery read-only", async () => {
    await runDaemon({});
    const adapterOptions = mocks.createSkillsAdapterMock.mock.calls.at(-1)?.[0] as {
      getPluginSkills?: (rootDir: string, resolvedProjectStore: (typeof mocks.taskStores)[number]) => Promise<unknown[]>;
    };
    const resolvedProjectStore = mocks.taskStores[0];
    resolvedProjectStore.getPluginStore().listPlugins.mockResolvedValue([
      { id: "enabled-plugin", updatedAt: "2026-07-14T00:00:00.000Z" },
    ]);
    mocks.pluginLoaderCtor.mockClear();

    await expect(adapterOptions.getPluginSkills?.("/repo-secondary", resolvedProjectStore)).resolves.toEqual([]);
    expect(mocks.pluginLoaderCtor).toHaveBeenCalledWith({
      pluginStore: resolvedProjectStore.getPluginStore(),
      taskStore: resolvedProjectStore,
      persistRuntimeState: false,
    });
    expect(mocks.pluginLoaderInstances.at(-1)?.stopAllPlugins).toHaveBeenCalledOnce();

    await triggerSignal("SIGINT");
  });

  // FNXC:DaemonSignalExit 2026-07-10-14:00: a memory-pressure SIGTERM must exit
  // non-zero (128+signal) so a `Restart=on-failure` supervisor restarts the
  // daemon instead of treating the kill as a clean stop. Regression for the
  // "daemon exits clean under memory pressure and isn't restarted" report.
  it("exits 143 on SIGTERM-initiated shutdown", async () => {
    await runDaemon({});
    await triggerSignal("SIGTERM");
    expect(process.exit).toHaveBeenCalledWith(143);
  });

  it("exits 130 on SIGINT-initiated shutdown", async () => {
    await runDaemon({});
    await triggerSignal("SIGINT");
    expect(process.exit).toHaveBeenCalledWith(130);
  });

  /*
  FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P0):
  The graceful-restart half of the one-engine-per-database promise. The claim is a 90-second lease and the
  only thing that shortens it is the handle the guard returns, so a `systemctl restart` following a clean
  `systemctl stop` used to be refused with exit 87 for up to a minute and a half - the daemon refusing to
  start because its own predecessor still held the database. Release must therefore run BEFORE the
  engine-manager teardown that closes the store the lease lives in, which is what the sequence asserts.
  */
  it("hands the database engine claim back before tearing the engine lanes down", async () => {
    teardownSequence.length = 0;
    await runDaemon({});
    expect(claimEngineExecutionMock).toHaveBeenCalledTimes(1);
    expect(engineClaimReleaseMock).not.toHaveBeenCalled();

    await triggerSignal("SIGINT");

    expect(engineClaimReleaseMock).toHaveBeenCalledTimes(1);
    expect(teardownSequence).toEqual(["claim-release", "engine-stop"]);
  });

  it("auto-loads installed plugins during startup", async () => {
    const { PluginLoader } = await import("@fusion/core");

    await runDaemon({});

    const loaderInstance = (PluginLoader as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value as
      | { loadAllPlugins: ReturnType<typeof vi.fn> }
      | undefined;
    expect(loaderInstance?.loadAllPlugins).toHaveBeenCalledTimes(1);

    await triggerSignal("SIGINT");
  });

  it("continues startup when plugin auto-load fails", async () => {
    const { PluginLoader } = await import("@fusion/core");
    (PluginLoader as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(function () {
      return {
        loadPlugin: vi.fn().mockResolvedValue(undefined),
        loadAllPlugins: vi.fn().mockRejectedValue(new Error("plugin load failed")),
        stopPlugin: vi.fn().mockResolvedValue(undefined),
        reloadPlugin: vi.fn().mockResolvedValue(undefined),
        getPluginRoutes: vi.fn().mockReturnValue([]),
        getPlugin: vi.fn(),
        getLoadedPlugins: vi.fn().mockReturnValue([]),
      };
    });

    await expect(runDaemon({})).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[plugins] Failed to load plugins: plugin load failed")
    );

    await triggerSignal("SIGINT");
  });

  it("passes provided token to createServer daemon option", async () => {
    const providedToken = "fn_custom_token_1234567890123456";

    await runDaemon({ token: providedToken });

    expect(mocks.createServerMock).toHaveBeenCalledTimes(1);
    const serverOptions = mocks.createServerMock.mock.calls[0][1];
    expect(serverOptions.daemon).toBeDefined();
    expect(serverOptions.daemon.token).toBe(providedToken);

    await triggerSignal("SIGINT");
  });

  it("generates a token when none exists", async () => {
    // No existing token in mock data - clear it first
    mocks.globalSettingsData = {};

    await runDaemon({});

    expect(mocks.createServerMock).toHaveBeenCalledTimes(1);
    const serverOptions = mocks.createServerMock.mock.calls[0][1];
    expect(serverOptions.daemon).toBeDefined();
    expect(serverOptions.daemon.token).toMatch(/^fn_[a-f0-9]{32}$/);

    await triggerSignal("SIGINT");
  });

  it("prints banner with masked token at startup (full token never hits stdout)", async () => {
    const providedToken = "fn_fulltoken12345678901234567890";

    await runDaemon({ token: providedToken });

    // Banner should contain a MASKED form, not the raw token. The full token
    // is persisted to ~/.fusion/settings.json (chmod 0600) and retrievable via
    // `fn daemon --token-only` — printing it here would leak it to terminal
    // scrollback and CI logs.
    const allBannerArgs = logSpy.mock.calls.map((args) => String(args[0] ?? ""));
    const banner = allBannerArgs.join("\n");
    expect(banner).not.toContain(providedToken);
    expect(banner).toContain("fn_ful");
    expect(banner).toContain("7890");
    expect(banner).toContain("fn daemon --token-only");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Fusion Daemon"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("bearer token required"));

    await triggerSignal("SIGINT");
  });

  it("passes daemon token option with enginePaused when paused=true", async () => {
    await runDaemon({ paused: true });

    expect(mocks.taskStores[0].updateSettings).toHaveBeenCalledWith({ enginePaused: true });

    expect(mocks.createServerMock).toHaveBeenCalledTimes(1);
    const serverOptions = mocks.createServerMock.mock.calls[0][1];
    expect(serverOptions.daemon).toBeDefined();
    expect(serverOptions.daemon.token).toBeDefined();

    await triggerSignal("SIGINT");
  });

  it("listens on port 0 for random assignment by default", async () => {
    await runDaemon({});

    expect(mocks.listenCalls[0]).toMatchObject({
      port: 0,
      host: "127.0.0.1",
    });

    await triggerSignal("SIGINT");
  });

  it("respects custom port and host options", async () => {
    await runDaemon({ port: 8080, host: "127.0.0.1" });

    expect(mocks.listenCalls[0]).toMatchObject({
      port: 8080,
      host: "127.0.0.1",
    });

    await triggerSignal("SIGINT");
  });

  it("auto-registers cwd project when not previously registered", async () => {
    const freshCwd = mkdtempSync(join(tmpdir(), "daemon-auto-register-"));
    cwdSpy.mockReturnValue(freshCwd);

    try {
      await runDaemon({});

      const registrationCalls = mocks.centralInstances.flatMap((instance) =>
        instance.registerProject.mock.calls,
      );
      expect(registrationCalls).toContainEqual([
        expect.objectContaining({ path: freshCwd, isolationMode: "in-process" }),
      ]);

      const updateCalls = mocks.centralInstances.flatMap((instance) =>
        instance.updateProject.mock.calls,
      );
      expect(updateCalls).toContainEqual([expect.any(String), { status: "active" }]);
      expect(process.exit).not.toHaveBeenCalledWith(1);

      await triggerSignal("SIGINT");
    } finally {
      rmSync(freshCwd, { recursive: true, force: true });
    }
  });

  it("--no-auto-register falls back to existing started engines", async () => {
    const freshCwd = mkdtempSync(join(tmpdir(), "daemon-no-auto-register-"));
    cwdSpy.mockReturnValue(freshCwd);

    try {
      await runDaemon({ noAutoRegister: true });

      const registrationCalls = mocks.centralInstances.flatMap((instance) =>
        instance.registerProject.mock.calls,
      );
      expect(registrationCalls).toHaveLength(0);
      expect(process.exit).not.toHaveBeenCalledWith(1);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining("[daemon] HTTP layer bound to project")
      );

      await triggerSignal("SIGINT");
    } finally {
      rmSync(freshCwd, { recursive: true, force: true });
    }
  });

  it("stops engine services during shutdown", async () => {
    await runDaemon({});
    expect(mockHybridExecutorCtor).not.toHaveBeenCalled();

    const listenCall = mocks.listenCalls[0];
    expect(listenCall).toBeDefined();

    await triggerSignal("SIGTERM");

    expect(mocks.selfHealingInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(mocks.stuckDetectorInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(mocks.missionAutopilotInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(mocks.triageInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(mocks.schedulerInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(mocks.cronRunnerInstances[0].stop).toHaveBeenCalledTimes(1);
    expect(listenCall.server.close).toHaveBeenCalledTimes(1);
    expect(mocks.taskStores[0].close).toHaveBeenCalledTimes(1);
  });

  it("enables HybridExecutor with env override and shuts down before engine stop", async () => {
    process.env.FUSION_HYBRID_EXECUTOR = "1";
    mockShouldUseHybridExecutor.mockResolvedValue({ enabled: true, reason: "env-override" });

    await runDaemon({});
    expect(mockHybridExecutorCtor).toHaveBeenCalledTimes(1);
    expect(mockHybridExecutorInitialize).toHaveBeenCalledTimes(1);

    await triggerSignal("SIGTERM");

    expect(mockHybridExecutorShutdown).toHaveBeenCalledTimes(1);
    expect(mockHybridExecutorShutdown.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.projectEngineInstances[0].stop.mock.invocationCallOrder[0],
    );
    delete process.env.FUSION_HYBRID_EXECUTOR;
  });

  /*
  FNXC:HybridExecutorBoot 2026-09-26-02:49:
  RUFU-322 symptom invariant for the `fn daemon` surface. `await hybridExecutor.initialize()` sat
  above `releaseHoldingServer()`, so an FUSION_HYBRID_EXECUTOR=1 boot answered every `/api/` call with
  503 "Fusion is starting (database migration may be in progress)" until the last project runtime
  loaded -- and `fn daemon` boots a scoped TaskStore per project, so that window is unbounded.
  The invariant: a pending `initialize()` must never delay the real listener. `listen()` firing is the
  proof the holding server released the port, because boot closes the holder immediately before
  binding the real server.
  */
  it("binds the real server while HybridExecutor.initialize is still pending", async () => {
    process.env.FUSION_HYBRID_EXECUTOR = "1";
    mockShouldUseHybridExecutor.mockResolvedValue({ enabled: true, reason: "env-override" });
    let releaseInitialize: () => void = () => {};
    mockHybridExecutorInitialize.mockImplementation(
      () => new Promise<void>((resolve) => { releaseInitialize = resolve; }),
    );

    const boot = runDaemon({});
    try {
      await vi.waitFor(() => expect(mockHybridExecutorInitialize).toHaveBeenCalledTimes(1));
      // Give every other boot phase a chance to run: only an awaited initialize() can stop listen.
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(mocks.listenCalls.length).toBeGreaterThan(0);

      await boot;
      await triggerSignal("SIGTERM");
    } finally {
      /*
      Drain the boot this test started even when its assertion failed, so a late `listen()` cannot
      land in a sibling test's freshly reset `listenCalls` fixture. Bounded: the drain is
      evidence-gathering, never a wait that can hang the file.
      */
      releaseInitialize();
      await Promise.race([boot.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 250))]);
      mockHybridExecutorInitialize.mockResolvedValue(undefined);
      delete process.env.FUSION_HYBRID_EXECUTOR;
    }
  });
});

describe("runDaemon --token-only mode", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let processExitSpy: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reset();

    logSpy = vi.spyOn(console, "log").mockImplementation(function () {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(function () {});
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue("/repo");
    processExitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as typeof process.exit);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    processExitSpy.mockRestore();
    cwdSpy.mockRestore();
  });

  it("generates and prints token, then exits", async () => {
    // Clear any existing token
    mocks.globalSettingsData = {};

    // Expect process.exit(0) to be called
    await expect(runDaemon({ tokenOnly: true })).rejects.toThrow("process.exit:0");

    // Should print the generated token
    expect(logSpy).toHaveBeenCalled();
    const tokenCall = logSpy.mock.calls.find((call) =>
      typeof call[0] === "string" && call[0].startsWith("fn_")
    );
    expect(tokenCall).toBeDefined();
    expect((tokenCall as string[])[0]).toMatch(/^fn_[a-f0-9]{32}$/);

    // Should exit with code 0
    expect(processExitSpy).toHaveBeenCalledWith(0);
  });

  it("prints existing token without generating new one", async () => {
    const existingToken = "fn_existingtoken1234567890123456";
    mocks.globalSettingsData.daemonToken = existingToken;

    // Expect process.exit(0) to be called
    await expect(runDaemon({ tokenOnly: true })).rejects.toThrow("process.exit:0");

    // Should print the existing token
    expect(logSpy).toHaveBeenCalledWith(existingToken);

    // Should exit with code 0
    expect(processExitSpy).toHaveBeenCalledWith(0);
  });
});

/*
FNXC:BearerTokenRotation 2026-11-23-09:05 (RUFU-687):
`fn daemon --rotate-token` is the executable half of the decision recorded in docs/secrets.md: the
leaked global bearer credential sat in a `/tmp` watchdog log since 2026-10-06 and a live replay
succeeded, so masking the banner is not enough — the value has to be replaceable. These cases pin the
four properties that make the flag safe to publish: it persists through the settings store, it mints
rather than throwing when nothing is stored, it never prints raw on a non-terminal stream, and it
exits without starting a server (a server that boots after rotation would advertise the old token).
*/
describe("runDaemon --rotate-token mode", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let processExitSpy: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  let isTTYDescriptor: PropertyDescriptor | undefined;

  const captureIsTTY = () => {
    isTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  };
  const forceIsTTY = (value: boolean | undefined) => {
    Object.defineProperty(process.stdout, "isTTY", { value, configurable: true, writable: true });
  };
  const restoreIsTTY = () => {
    if (isTTYDescriptor) Object.defineProperty(process.stdout, "isTTY", isTTYDescriptor);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  };

  const printedLines = () => logSpy.mock.calls.map((call) => String(call[0] ?? ""));

  /*
  The rotation banner prints the value inside a labelled line (`  New token: <value>`), so the raw
  branch is proven by the value appearing whole in a line that names it, not by a bare-value line —
  which is what `--token-only` prints and what a masked banner must never print.
  */
  const extractPrintedToken = (lines: string[]): string | undefined => {
    for (const line of lines) {
      const match = line.match(/(fn_[a-f0-9]{32})/);
      if (match) return match[1];
    }
    return undefined;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reset();
    captureIsTTY();

    logSpy = vi.spyOn(console, "log").mockImplementation(function () {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(function () {});
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue("/repo");
    processExitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as typeof process.exit);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    processExitSpy.mockRestore();
    cwdSpy.mockRestore();
    restoreIsTTY();
  });

  it("persists a new token through the settings store, prints it raw only at a TTY, and exits", async () => {
    const leaked = "fn_aaaabbbbccccddddeeeeffff00001111";
    mocks.globalSettingsData.daemonToken = leaked;
    forceIsTTY(true);

    await expect(runDaemon({ rotateToken: true })).rejects.toThrow("process.exit:0");

    const lines = printedLines();
    const newToken = extractPrintedToken(lines);
    // The new value is a fresh token, not the leaked one, and it is what the store now holds.
    expect(newToken).toBeDefined();
    expect(newToken).not.toBe(leaked);
    expect(mocks.globalSettingsData.daemonToken).toBe(newToken);
    expect(processExitSpy).toHaveBeenCalledWith(0);
  });

  it("masks the new token and points at retrieval when stdout is not a terminal", async () => {
    const leaked = "fn_aaaabbbbccccddddeeeeffff00001111";
    mocks.globalSettingsData.daemonToken = leaked;
    forceIsTTY(false);

    await expect(runDaemon({ rotateToken: true })).rejects.toThrow("process.exit:0");

    const output = printedLines().join("\n");
    const persisted = mocks.globalSettingsData.daemonToken as string;
    expect(persisted).toMatch(/^fn_[a-f0-9]{32}$/);
    expect(persisted).not.toBe(leaked);
    // The whole point of the flag: the replacement value must not reach a redirected stream.
    expect(output).not.toContain(persisted);
    expect(output).not.toContain(leaked);
    expect(output).toContain(persisted.slice(-4));
    expect(output).toContain("fn daemon --token-only");
    // And it still names the restart requirement, since rotation alone does not revoke a live token.
    expect(output).toContain("OLD token");
  });

  it("mints a token when none is stored instead of throwing", async () => {
    mocks.globalSettingsData = {};
    forceIsTTY(false);

    await expect(runDaemon({ rotateToken: true })).rejects.toThrow("process.exit:0");

    const persisted = mocks.globalSettingsData.daemonToken as string;
    expect(persisted).toMatch(/^fn_[a-f0-9]{32}$/);
    expect(printedLines().join("\n")).not.toContain(persisted);
  });

  it("returns the new value from --token-only afterwards and never starts a server", async () => {
    forceIsTTY(false);

    await expect(runDaemon({ rotateToken: true })).rejects.toThrow("process.exit:0");
    const persisted = mocks.globalSettingsData.daemonToken as string;
    expect(persisted).toMatch(/^fn_[a-f0-9]{32}$/);

    // No server, no listen: the rotation branch exits before any startup work.
    expect(mocks.createServerMock).not.toHaveBeenCalled();
    expect(mocks.listenCalls.length).toBe(0);

    // Retrieval reads back exactly what rotation persisted.
    logSpy.mockClear();
    await expect(runDaemon({ tokenOnly: true })).rejects.toThrow("process.exit:0");
    expect(logSpy).toHaveBeenCalledWith(persisted);
  });
});
