import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";

// Stub out the per-machine singleton lock so tests with fake working dirs
// (e.g. /mapped/...) don't try to mkdir or bind real sockets.
vi.mock("../project/engine-singleton-lock.js", () => ({
  acquireEngineSingleton: vi.fn().mockResolvedValue({
    release: vi.fn().mockResolvedValue(undefined),
    socketPath: "/tmp/test.sock",
    lockFilePath: "/tmp/test.lock",
  }),
  EngineAlreadyRunningError: class EngineAlreadyRunningError extends Error {},
}));

// Mock ProjectEngine before importing the manager
vi.mock("../project-engine.js", () => {
  return {
     
    ProjectEngine: vi.fn().mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockResolvedValue(undefined),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({
          projectId: config.projectId,
          /*
          FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
          The boot advisory writes a run-audit row against the engine's own store, so the shared double has
          to be a sink a test can count. It deliberately omits recordRunAuditEventBuffered, which is what
          routes emitBoundedRunAudit down the direct-write lane instead of the drain writer.
          */
          recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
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
FNXC:CapacityProbeAttribution 2026-11-28-07:01 (RUFU-1235):
`resolveStartupConcurrency` reads live capacity settings by opening the project's own TaskStore
through `createTaskStoreForBackend`. To exercise what happens when that boot is refused - which is
what a lost cluster-wide advisory-lock wait does to every project but one - the boot seam has to be
nameable. Everything else @fusion/core exports stays the real implementation, so no other case in
this file sees a different module.
*/
const { createTaskStoreForBackendMock } = vi.hoisted(() => ({
  createTaskStoreForBackendMock: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fusion/core")>();
  return { ...actual, createTaskStoreForBackend: createTaskStoreForBackendMock };
});

import {
  ProjectEngineManager,
  EngineStartTimeoutError,
  DEFAULT_ENGINE_START_TIMEOUT_MS,
  MIN_ENGINE_START_TIMEOUT_MS,
  resolveEngineStartTimeoutMs,
  resolveIsolationHostCapability,
  warmUpProjectEngine,
} from "../project-engine-manager.js";
import { ProjectEngine } from "../project-engine.js";
import {
  acquireEngineSingleton,
  EngineAlreadyRunningError,
} from "../project/engine-singleton-lock.js";
import { runtimeLog } from "../logger.js";
import { SchemaMutationLockTimeoutError, type RegisteredProject, type CentralCore, type RegistryNodeIdentity } from "@fusion/core";
import { ScopedAgentSemaphore } from "../concurrency/concurrency.js";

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
    /*
    FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0:
    The isolation refusal now asks the real `shouldUseHybridExecutor` gate whether this process could run a
    child-process runtime, and that gate reads the node registry. A local-only registry is the honest default
    here (no remote node), which is what makes the refusal cases refuse for the reason a local install actually
    has — `single-node-local-only` — rather than for a missing method. A test that means "a capable host"
    overrides this with a remote node.
    */
    listNodes: vi.fn().mockResolvedValue([]),
    resolveLocalProjectWorkingDirectory: vi
      .fn()
      .mockImplementation((projectId: string) => Promise.resolve(`/mapped/${projectId}`)),
    /*
    FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
    The durable carrier the manager mirrors its in-memory failure record into. Positive-resolution
    defaults keep every pre-existing case green; the RUFU-1268 block below overrides them to count
    calls and to prove hostile seams never alter the manager's behavior.
    */
    recordEngineStartFailure: vi.fn().mockResolvedValue(true),
    clearEngineStartFailure: vi.fn().mockResolvedValue(true),
  } as unknown as CentralCore;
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

describe("ProjectEngineManager", () => {
  let centralCore: CentralCore;
  const projectA = makeProject("proj_aaa", "Project A", "/tmp/a");
  const projectB = makeProject("proj_bbb", "Project B", "/tmp/b");
  const projectC = makeProject("proj_ccc", "Project C", "/tmp/c");

  beforeEach(() => {
    vi.clearAllMocks();
    centralCore = createMockCentralCore([projectA, projectB, projectC]);
  });

  describe("ensureEngine", () => {
    it("creates and starts an engine for a registered project", async () => {
      const manager = new ProjectEngineManager(centralCore);
      const engine = await manager.ensureEngine("proj_aaa");

      expect(engine).toBeDefined();
      expect(engine.start).toHaveBeenCalledOnce();
      expect(
        (centralCore.resolveLocalProjectWorkingDirectory as unknown as ReturnType<typeof vi.fn>),
      ).toHaveBeenCalledWith("proj_aaa");
      expect(ProjectEngine).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj_aaa",
          workingDirectory: "/mapped/proj_aaa",
          isolationMode: "in-process",
        }),
        centralCore,
        expect.any(Object),
      );
    });

    it("injects externalTaskStore only when project working directory matches store root", async () => {
      const sharedStore = {
        getRootDir: () => "/mapped/proj_aaa",
      } as any;
      const manager = new ProjectEngineManager(centralCore, {
        externalTaskStore: sharedStore,
      });

      await manager.ensureEngine("proj_aaa");
      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ workingDirectory: "/mapped/proj_aaa" }),
        centralCore,
        expect.objectContaining({ externalTaskStore: sharedStore }),
      );

      await manager.ensureEngine("proj_bbb");
      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ workingDirectory: "/mapped/proj_bbb" }),
        centralCore,
        expect.not.objectContaining({ externalTaskStore: sharedStore }),
      );
    });

    it("shares externalTaskStore when roots differ only by trailing slash", async () => {
      const sharedStore = {
        getRootDir: () => "/mapped/proj_aaa/",
      } as any;
      const manager = new ProjectEngineManager(centralCore, {
        externalTaskStore: sharedStore,
      });

      await manager.ensureEngine("proj_aaa");
      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ workingDirectory: "/mapped/proj_aaa" }),
        centralCore,
        expect.objectContaining({ externalTaskStore: sharedStore }),
      );
    });

    it("uses the live scoped settings blob over a stale registry snapshot at runtime startup", async () => {
      const liveStore = {
        getRootDir: () => "/mapped/proj_aaa",
        getSettingsFast: vi.fn().mockResolvedValue({ maxConcurrent: 6 }),
      } as any;
      const staleProject = { ...projectA, settings: {} } as RegisteredProject;
      (centralCore.getProject as ReturnType<typeof vi.fn>).mockResolvedValue(staleProject);
      const manager = new ProjectEngineManager(centralCore, { externalTaskStore: liveStore });

      await manager.ensureEngine("proj_aaa");

      expect(liveStore.getSettingsFast).toHaveBeenCalledOnce();
      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxConcurrent: 6 }),
        centralCore,
        expect.any(Object),
      );
    });

    it("returns existing engine on repeated calls", async () => {
      const manager = new ProjectEngineManager(centralCore);
      const engine1 = await manager.ensureEngine("proj_aaa");
      const engine2 = await manager.ensureEngine("proj_aaa");

      expect(engine1).toBe(engine2);
      expect(engine1.start).toHaveBeenCalledOnce();
    });

    it("deduplicates concurrent start requests", async () => {
      const manager = new ProjectEngineManager(centralCore);

      const [e1, e2, e3] = await Promise.all([
        manager.ensureEngine("proj_aaa"),
        manager.ensureEngine("proj_aaa"),
        manager.ensureEngine("proj_aaa"),
      ]);

      expect(e1).toBe(e2);
      expect(e2).toBe(e3);
      expect(ProjectEngine).toHaveBeenCalledTimes(1);
    });

    it("throws for unknown project", async () => {
      const manager = new ProjectEngineManager(centralCore);

      await expect(manager.ensureEngine("proj_unknown")).rejects.toThrow(
        "Project proj_unknown not found",
      );
    });

    it("throws if manager is stopped", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.stopAll();

      await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow(
        "ProjectEngineManager is stopped",
      );
    });

    it("allows retry after a failed start", async () => {
      const manager = new ProjectEngineManager(centralCore);

      // Make the first start fail
      let callCount = 0;
      (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(
         
        function (config: any) {
          return {
            start: vi.fn().mockImplementation(async () => {
            callCount++;
            if (callCount === 1) throw new Error("transient failure");
            }),
            stop: vi.fn().mockResolvedValue(undefined),
            getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
            _config: config,
          };
        },
      );

      await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow("transient failure");
      expect(manager.getEngine("proj_aaa")).toBeUndefined();

      // Retry should work
      const engine = await manager.ensureEngine("proj_aaa");
      expect(engine).toBeDefined();
    });

    it("passes engine options from manager config", async () => {
      const getMergeStrategy = vi.fn();
      const processPullRequestMerge = vi.fn();
      const getTaskMergeBlocker = vi.fn();

      const manager = new ProjectEngineManager(centralCore, {
        getMergeStrategy,
        processPullRequestMerge,
        getTaskMergeBlocker,
      });

      await manager.ensureEngine("proj_aaa");

      expect(ProjectEngine).toHaveBeenCalledWith(
        expect.any(Object),
        centralCore,
        expect.objectContaining({
          projectId: "proj_aaa",
          getMergeStrategy,
          processPullRequestMerge,
          getTaskMergeBlocker,
        }),
      );
    });

    it("merges per-engine overrides", async () => {
      const manager = new ProjectEngineManager(centralCore);

      await manager.ensureEngine("proj_aaa", { skipNotifier: true });

      expect(ProjectEngine).toHaveBeenCalledWith(
        expect.any(Object),
        centralCore,
        expect.objectContaining({
          skipNotifier: true,
        }),
      );
    });

    /*
    FNXC:FullEngineOwnership 2026-12-10-22:18 (RUFU-1412):
    Measured live 2026-12-10T22:14Z: the list-level filter logged its skip line for
    proj_9326d74a133b421a and the runtime for that project started in the same second, because
    serve's primary-engine resolution, resumeProject, and the lazy onProjectAccessed path all
    call ensureEngine directly. These cases pin the chokepoint gate itself - the one door every
    boot path converges on - and its three fail-safe edges.
    */
    describe("ownership gate (chokepoint)", () => {
      const LOCAL_ROW: RegistryNodeIdentity = { id: "node_local", name: "central", type: "local" };
      const REMOTE_ROW: RegistryNodeIdentity = { id: "node_remote_1", name: "local-2", type: "remote" };

      function withNodeEnv(fn: () => Promise<void>): Promise<void> {
        const prevName = process.env.FUSION_NODE_NAME;
        const prevId = process.env.FUSION_NODE_ID;
        delete process.env.FUSION_NODE_NAME;
        delete process.env.FUSION_NODE_ID;
        return fn().finally(() => {
          if (prevName === undefined) delete process.env.FUSION_NODE_NAME;
          else process.env.FUSION_NODE_NAME = prevName;
          if (prevId === undefined) delete process.env.FUSION_NODE_ID;
          else process.env.FUSION_NODE_ID = prevId;
        });
      }

      it("refuses to boot a project assigned to another registered node", async () => {
        await withNodeEnv(async () => {
          const assigned = { ...makeProject("proj_aaa", "Project A", "/tmp/a"), nodeId: "node_remote_1" };
          centralCore = createMockCentralCore([assigned]);
          (centralCore.listNodes as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([LOCAL_ROW, REMOTE_ROW]);
          const manager = new ProjectEngineManager(centralCore);

          await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow(
            /assigned to another registered node/,
          );
          expect(ProjectEngine).not.toHaveBeenCalled();
        });
      });

      it("boots when the assignment points at an UNREGISTERED node id (orphan fails safe)", async () => {
        await withNodeEnv(async () => {
          const orphan = { ...makeProject("proj_aaa", "Project A", "/tmp/a"), nodeId: "node_ghost" };
          centralCore = createMockCentralCore([orphan]);
          (centralCore.listNodes as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([LOCAL_ROW]);
          const manager = new ProjectEngineManager(centralCore);

          const engine = await manager.ensureEngine("proj_aaa");
          expect(engine).toBeDefined();
        });
      });

      it("fails safe to booting when the registry read breaks", async () => {
        await withNodeEnv(async () => {
          const assigned = { ...makeProject("proj_aaa", "Project A", "/tmp/a"), nodeId: "node_remote_1" };
          centralCore = createMockCentralCore([assigned]);
          (centralCore.listNodes as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("registry down"));
          const manager = new ProjectEngineManager(centralCore);

          const engine = await manager.ensureEngine("proj_aaa");
          expect(engine).toBeDefined();
        });
      });

      it("never refuses on a remote node - the run-mode filter owns that decision", async () => {
        const prevName = process.env.FUSION_NODE_NAME;
        process.env.FUSION_NODE_NAME = "local-2";
        try {
          const assigned = { ...makeProject("proj_aaa", "Project A", "/tmp/a"), nodeId: "node_local" };
          centralCore = createMockCentralCore([assigned]);
          (centralCore.listNodes as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([LOCAL_ROW, REMOTE_ROW]);
          const manager = new ProjectEngineManager(centralCore);

          const engine = await manager.ensureEngine("proj_aaa");
          expect(engine).toBeDefined();
        } finally {
          if (prevName === undefined) delete process.env.FUSION_NODE_NAME;
          else process.env.FUSION_NODE_NAME = prevName;
        }
      });
    });
  });

  describe("startAll", () => {
    it("starts engines for all registered projects", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();

      expect(manager.getEngine("proj_aaa")).toBeDefined();
      expect(manager.getEngine("proj_bbb")).toBeDefined();
      expect(manager.getEngine("proj_ccc")).toBeDefined();
      expect(ProjectEngine).toHaveBeenCalledTimes(3);
    });

    it("continues starting other projects when one fails", async () => {
      // Make proj_bbb fail
      (centralCore.getProject as ReturnType<typeof vi.fn>).mockImplementation(
        async (id: string) => {
          if (id === "proj_bbb") throw new Error("DB corruption");
          return [projectA, projectC].find((p) => p.id === id) ?? null;
        },
      );

      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();

      expect(manager.getEngine("proj_aaa")).toBeDefined();
      expect(manager.getEngine("proj_bbb")).toBeUndefined();
      expect(manager.getEngine("proj_ccc")).toBeDefined();
    });

    it("is a no-op when no projects are registered", async () => {
      centralCore = createMockCentralCore([]);
      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();

      expect(manager.getAllEngines().size).toBe(0);
    });
  });

  describe("stopAll", () => {
    it("closes admission on every engine before asynchronous shutdown work", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();
      const engineA = manager.getEngine("proj_aaa")!;
      engineA.beginDrain = vi.fn();

      manager.beginDrain();

      expect(engineA.beginDrain).toHaveBeenCalledOnce();
      await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow(
        "ProjectEngineManager is stopped",
      );
      expect(centralCore.markLocalNodeOffline).not.toHaveBeenCalled();
    });

    it("continues draining other engines when one engine throws", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();
      const engineA = manager.getEngine("proj_aaa")!;
      const engineB = manager.getEngine("proj_bbb")!;
      engineA.beginDrain = vi.fn(() => {
        throw new Error("drain failed");
      });
      engineB.beginDrain = vi.fn();

      expect(() => manager.beginDrain()).not.toThrow();

      expect(engineA.beginDrain).toHaveBeenCalledOnce();
      expect(engineB.beginDrain).toHaveBeenCalledOnce();
    });

    it("stops all engines and clears state", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();

      const engineA = manager.getEngine("proj_aaa")!;
      const engineB = manager.getEngine("proj_bbb")!;

      await manager.stopAll();

      expect(engineA.stop).toHaveBeenCalledOnce();
      expect(engineB.stop).toHaveBeenCalledOnce();
      expect(manager.getAllEngines().size).toBe(0);
    });

    it("persists the local node offline before engine backends stop", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();
      const engineA = manager.getEngine("proj_aaa")!;

      await manager.stopAll();

      expect(centralCore.markLocalNodeOffline).toHaveBeenCalledTimes(1);
      const offlineOrder = (centralCore.markLocalNodeOffline as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
      const engineStopOrder = (engineA.stop as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
      expect(offlineOrder).toBeLessThan(engineStopOrder);
    });


    it("handles stop errors gracefully", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();

      const engineA = manager.getEngine("proj_aaa")!;
      (engineA.stop as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("stop failed"),
      );

      // Should not throw
      await manager.stopAll();
      expect(manager.getAllEngines().size).toBe(0);
    });
  });

  describe("accessors", () => {
    it("getStore returns the engine's TaskStore", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.ensureEngine("proj_aaa");

      const store = manager.getStore("proj_aaa");
      expect(store).toBeDefined();
       
      expect((store as any).projectId).toBe("proj_aaa");
    });

    it("getStore returns undefined for unstarted project", () => {
      const manager = new ProjectEngineManager(centralCore);
      expect(manager.getStore("proj_aaa")).toBeUndefined();
    });

    it("has returns true for started and starting engines", async () => {
      const manager = new ProjectEngineManager(centralCore);
      expect(manager.has("proj_aaa")).toBe(false);

      await manager.ensureEngine("proj_aaa");
      expect(manager.has("proj_aaa")).toBe(true);
    });

    it("getAllEngines returns a snapshot", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.startAll();

      const engines = manager.getAllEngines();
      expect(engines.size).toBe(3);
      expect(engines.get("proj_aaa")).toBeDefined();
      expect(engines.get("proj_bbb")).toBeDefined();
      expect(engines.get("proj_ccc")).toBeDefined();
    });
  });

  describe("pauseProject", () => {
    it("calls updateProject and updateProjectHealth with 'paused'", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.pauseProject("proj_aaa");

      expect(centralCore.updateProject).toHaveBeenCalledWith("proj_aaa", { status: "paused" });
      expect(centralCore.updateProjectHealth).toHaveBeenCalledWith("proj_aaa", { status: "paused" });
    });

    it("stops engine if running and removes it from getEngine", async () => {
      const manager = new ProjectEngineManager(centralCore);
      const engine = await manager.ensureEngine("proj_aaa");

      await manager.pauseProject("proj_aaa");

      expect(engine.stop).toHaveBeenCalledOnce();
      expect(manager.getEngine("proj_aaa")).toBeUndefined();
    });


    it("removes from starting set to prevent stalled starts from completing", async () => {
      const manager = new ProjectEngineManager(centralCore);

      // Start an engine (await it to ensure it's in the starting map)
      const enginePromise = manager.ensureEngine("proj_aaa");
      
      // Wait for the engine to be added to starting set
      await vi.waitFor(() => {
        expect(manager.has("proj_aaa")).toBe(true);
      });
      
      // Now pause - this should remove from starting set
      await manager.pauseProject("proj_aaa");

      // The engine should not be running
      expect(manager.getEngine("proj_aaa")).toBeUndefined();
      expect(manager.has("proj_aaa")).toBe(false);

      // The pending promise should resolve but engine should not exist
      await enginePromise.catch(() => {});
    });

    it("throws if manager is stopped", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.stopAll();

      await expect(manager.pauseProject("proj_aaa")).rejects.toThrow(
        "ProjectEngineManager is stopped",
      );
    });
  });

  describe("resumeProject", () => {
    it("calls updateProject and updateProjectHealth with 'active'", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.resumeProject("proj_aaa");

      expect(centralCore.updateProject).toHaveBeenCalledWith("proj_aaa", { status: "active" });
      expect(centralCore.updateProjectHealth).toHaveBeenCalledWith("proj_aaa", { status: "active" });
    });

    it("starts engine via ensureEngine", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.resumeProject("proj_aaa");

      expect(manager.getEngine("proj_aaa")).toBeDefined();
      expect(ProjectEngine).toHaveBeenCalledTimes(1);
    });

    it("throws if manager is stopped", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.stopAll();

      await expect(manager.resumeProject("proj_aaa")).rejects.toThrow(
        "ProjectEngineManager is stopped",
      );
    });
  });

  describe("ensureEngine with paused projects", () => {
    it("rejects when project status is 'paused'", async () => {
      const manager = new ProjectEngineManager(centralCore);

      // Mock getProject to return a paused project
      (centralCore.getProject as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ...projectA,
        status: "paused",
      });

      await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow(
        "Project proj_aaa is paused",
      );
    });
  });

  describe("onProjectAccessed", () => {
    it("starts engine in background for unknown project", async () => {
      const manager = new ProjectEngineManager(centralCore);
      manager.onProjectAccessed("proj_aaa");

      // Wait for background start
      await vi.waitFor(() => {
        expect(manager.getEngine("proj_aaa")).toBeDefined();
      });
    });

    it("is a no-op for already-running engines", async () => {
      const manager = new ProjectEngineManager(centralCore);
      await manager.ensureEngine("proj_aaa");

      vi.clearAllMocks();
      manager.onProjectAccessed("proj_aaa");

      // No new engine created
      expect(ProjectEngine).not.toHaveBeenCalled();
    });
  });

  describe("startReconciliation / stopReconciliation", () => {
    async function flushReconciliationWork(): Promise<void> {
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("starts reconciliation and detects new projects on interval", async () => {
      const manager = new ProjectEngineManager(centralCore);

      // Start reconciliation with a short interval
      manager.startReconciliation(1000);

      // Advance time to trigger the first reconciliation tick
      await vi.advanceTimersByTimeAsync(1000);

      // Should have started engines for all registered projects
      expect(manager.getEngine("proj_aaa")).toBeDefined();
      expect(manager.getEngine("proj_bbb")).toBeDefined();
      expect(manager.getEngine("proj_ccc")).toBeDefined();

      manager.stopReconciliation();
    });

    it("runs an immediate reconciliation tick on startReconciliation", async () => {
      const manager = new ProjectEngineManager(centralCore);

      // Clear any previous calls
      vi.clearAllMocks();

      // Start reconciliation - should run immediately
      manager.startReconciliation(60000);

      // Don't advance time - the immediate tick should have run
      await vi.waitFor(() => {
        expect(manager.getEngine("proj_aaa")).toBeDefined();
      });

      manager.stopReconciliation();
    });

    it("starts engines for newly registered projects on reconciliation tick", async () => {
      // Create a manager with no initial projects
      const projectMap = new Map<string, RegisteredProject>();
      const emptyCentralCore = {
        init: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        listProjects: vi.fn().mockResolvedValue([]),
        getProject: vi.fn().mockImplementation((id: string) =>
          Promise.resolve(projectMap.get(id) ?? null),
        ),
        getProjectByPath: vi.fn().mockResolvedValue(null),
        resolveLocalProjectWorkingDirectory: vi
          .fn()
          .mockImplementation((projectId: string) => Promise.resolve(`/mapped/${projectId}`)),
      } as unknown as CentralCore;
      const manager = new ProjectEngineManager(emptyCentralCore);

      manager.startReconciliation(1000);

      // Advance time to trigger the immediate tick (no projects yet)
      await vi.advanceTimersByTimeAsync(1000);
      expect(manager.getEngine("proj_aaa")).toBeUndefined();

      // Simulate a new project being registered
      projectMap.set("proj_aaa", projectA);
      (emptyCentralCore.listProjects as ReturnType<typeof vi.fn>).mockResolvedValue([projectA]);

      // Advance time to trigger reconciliation - should find the new project
      await vi.advanceTimersByTimeAsync(1000);

      // Should have started engine for the new project
      await vi.waitFor(() => {
        expect(manager.getEngine("proj_aaa")).toBeDefined();
      });

      manager.stopReconciliation();
    });

    it("skips paused projects during reconciliation", async () => {
      const manager = new ProjectEngineManager(centralCore);

      // Make projectA paused
      const pausedProjectA = { ...projectA, status: "paused" as const };
      
      // Mock getProject to return paused status for projectA
      (centralCore.getProject as ReturnType<typeof vi.fn>).mockImplementation((id: string) => {
        if (id === "proj_aaa") {
          return Promise.resolve(pausedProjectA);
        }
        return Promise.resolve([projectA, projectB, projectC].find((p) => p.id === id) ?? null);
      });
      
      // Mock listProjects to return all projects including the paused one
      (centralCore.listProjects as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        pausedProjectA,
        projectB,
        projectC,
      ]);

      manager.startReconciliation(1000);

      // Advance time to trigger reconciliation
      await vi.advanceTimersByTimeAsync(1000);

      // projectA should NOT have an engine (it's paused)
      expect(manager.getEngine("proj_aaa")).toBeUndefined();
      // projectB and projectC should have engines (they're active)
      expect(manager.getEngine("proj_bbb")).toBeDefined();
      expect(manager.getEngine("proj_ccc")).toBeDefined();

      manager.stopReconciliation();
    });

    // Flake under full reliability-suite load: 30s timeout, but passes in ~46ms
    // standalone. Setinterval-driven reconciliation appears to race with vitest
    // fake-timer contention when other reliability-pool files are co-resident.
    it("retries failed project starts on subsequent reconciliation ticks", async () => {
      // Track how many times start() is called to fail only the FIRST set
      let startCallCount = 0;
      const manager = new ProjectEngineManager(centralCore);

      // Make starts fail on the first 3 calls (one per project in the first tick)
      (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        function (config: any) {
          return {
            start: vi.fn().mockImplementation(async () => {
            startCallCount++;
            // Fail only the first 3 calls (one per project in first reconciliation tick)
            if (startCallCount <= 3) {
              throw new Error("transient failure");
            }
            }),
            stop: vi.fn().mockResolvedValue(undefined),
            getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
            _config: config,
          };
        },
      );

      // Start reconciliation (runs immediate tick which fails all 3)
      manager.startReconciliation(1000);

      // Wait for the immediate tick to complete without mixing real timers into
      // this fake-timer block.
      await flushReconciliationWork();

      // After immediate tick: all should have failed
      expect(manager.getEngine("proj_aaa")).toBeUndefined();
      expect(manager.getEngine("proj_bbb")).toBeUndefined();
      expect(manager.getEngine("proj_ccc")).toBeUndefined();

      // First scheduled tick (after 1000ms): does NOT retry - RUFU-496 armed a backoff.
      /*
      FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
      This case asserted that a failed start is retried on the very next reconciliation tick. RUFU-496
      deliberately changed that: a recorded start failure now arms a capped exponential backoff so a
      permanently blocked project cannot hot-loop the tick. The subject of the test is unchanged - a
      failed project DOES re-enter the retry set - so the fix is to cross the backoff boundary rather
      than to relax the assertion. The first failure backs off one reconciliation interval (30 s).
      */
      await vi.advanceTimersByTimeAsync(1000);
      await flushReconciliationWork();

      expect(manager.getEngine("proj_aaa")).toBeUndefined();
      expect(manager.getEngine("proj_bbb")).toBeUndefined();
      expect(manager.getEngine("proj_ccc")).toBeUndefined();

      // Once the backoff expires, the same tick retries and the engines come up.
      await vi.advanceTimersByTimeAsync(31_000);
      await flushReconciliationWork();

      expect(manager.getEngine("proj_aaa")).toBeDefined();
      expect(manager.getEngine("proj_bbb")).toBeDefined();
      expect(manager.getEngine("proj_ccc")).toBeDefined();

      manager.stopReconciliation();

      // Reset mock for other tests
      (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        function (config: any) {
          return {
            start: vi.fn().mockResolvedValue(undefined),
            stop: vi.fn().mockResolvedValue(undefined),
            getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
            _config: config,
          };
        },
      );
    });

    it("is idempotent - multiple calls to startReconciliation don't create multiple intervals", async () => {
      const manager = new ProjectEngineManager(centralCore);

      // Call multiple times
      manager.startReconciliation();
      manager.startReconciliation();
      manager.startReconciliation();

      // Advance time
      await vi.advanceTimersByTimeAsync(35000);

      // Should only have started engines once (not 3 times each)
      expect(manager.getEngine("proj_aaa")).toBeDefined();
      expect(manager.getEngine("proj_bbb")).toBeDefined();
      expect(manager.getEngine("proj_ccc")).toBeDefined();

      // stopReconciliation should clean up without errors
      manager.stopReconciliation();
      manager.stopReconciliation(); // idempotent
    });

    it("stopReconciliation stops the interval and prevents future ticks", async () => {
      const manager = new ProjectEngineManager(centralCore);

      manager.startReconciliation(1000);

      // Let the first tick run
      await vi.advanceTimersByTimeAsync(1000);
      expect(manager.getEngine("proj_aaa")).toBeDefined();

      // Stop reconciliation
      manager.stopReconciliation();

      // Clear mocks to track new calls
      vi.clearAllMocks();
      (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        function (config: any) {
          return {
            start: vi.fn().mockResolvedValue(undefined),
            stop: vi.fn().mockResolvedValue(undefined),
            getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
            _config: config,
          };
        },
      );

      // Advance more time - no new engines should be started
      await vi.advanceTimersByTimeAsync(1000);
      expect(ProjectEngine).not.toHaveBeenCalled();
    });

    it("stopAll stops reconciliation as part of shutdown", async () => {
      const manager = new ProjectEngineManager(centralCore);

      manager.startReconciliation(1000);
      await manager.startAll();

      // Verify engines started
      expect(manager.getEngine("proj_aaa")).toBeDefined();

      // stopAll should stop reconciliation
      await manager.stopAll();

      // Calling startReconciliation after stopAll should be no-op
      vi.clearAllMocks();
      manager.startReconciliation();
      await vi.advanceTimersByTimeAsync(35000);

      // No new engines because manager is stopped
      expect(ProjectEngine).not.toHaveBeenCalled();
    });

    it("interval is unref'd so it doesn't prevent process exit", async () => {
      vi.clearAllTimers();
      vi.useRealTimers();

      const manager = new ProjectEngineManager(centralCore);
      manager.startReconciliation(60000);

      // The interval should be unref'd - we can't easily test this directly,
      // but we verify startReconciliation doesn't throw
      expect(() => manager.stopReconciliation()).not.toThrow();

      await manager.stopAll();
    });
  });

  describe("engine owned by another fusion process", () => {
    // These tests override the singleton-lock mock with persistent rejections.
    // Restore the default "acquire succeeds" behaviour after each so later
    // tests/describes are unaffected even if an assertion throws mid-test.
    afterEach(() => {
      const acquire = acquireEngineSingleton as ReturnType<typeof vi.fn>;
      acquire.mockReset();
      acquire.mockResolvedValue({
        release: vi.fn().mockResolvedValue(undefined),
        socketPath: "/tmp/test.sock",
        lockFilePath: "/tmp/test.lock",
      });
    });

    it("reports a running engine when the singleton lock is held elsewhere", async () => {
      const manager = new ProjectEngineManager(centralCore);

      // Another fusion process on this machine already owns the engine: the
      // singleton lock cannot be acquired.
      (acquireEngineSingleton as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new EngineAlreadyRunningError("proj_aaa", "socket"),
      );

      await expect(manager.ensureEngine("proj_aaa")).rejects.toBeInstanceOf(
        EngineAlreadyRunningError,
      );

      // We do not own an engine instance...
      expect(manager.getEngine("proj_aaa")).toBeUndefined();
      expect(manager.getAllEngines().size).toBe(0);

      // ...but an engine IS running on the machine, so the dashboard must not
      // show an "engine not running" banner.
      expect(manager.hasRunningEngine()).toBe(true);
      expect(manager.getExternalEngineIds().has("proj_aaa")).toBe(true);
    });

    it("logs the refusal only once across repeated reconciliation attempts", async () => {
      const manager = new ProjectEngineManager(centralCore);
      const acquire = acquireEngineSingleton as ReturnType<typeof vi.fn>;

      acquire.mockRejectedValue(
        new EngineAlreadyRunningError("proj_aaa", "socket"),
      );

      const warnSpy = vi.spyOn(
        (await import("../logger.js")).runtimeLog,
        "warn",
      );

      await expect(manager.ensureEngine("proj_aaa")).rejects.toBeInstanceOf(
        EngineAlreadyRunningError,
      );
      await expect(manager.ensureEngine("proj_aaa")).rejects.toBeInstanceOf(
        EngineAlreadyRunningError,
      );

      const refusals = warnSpy.mock.calls.filter(([msg]) =>
        String(msg).includes("Refusing to start engine for proj_aaa"),
      );
      expect(refusals).toHaveLength(1);

      warnSpy.mockRestore();
    });

    it("takes over and clears the external marker once the lock is free", async () => {
      const manager = new ProjectEngineManager(centralCore);
      const acquire = acquireEngineSingleton as ReturnType<typeof vi.fn>;

      acquire.mockRejectedValueOnce(
        new EngineAlreadyRunningError("proj_aaa", "socket"),
      );

      await expect(manager.ensureEngine("proj_aaa")).rejects.toBeInstanceOf(
        EngineAlreadyRunningError,
      );
      expect(manager.getExternalEngineIds().has("proj_aaa")).toBe(true);

      // The other process exits; the next attempt acquires the lock (the
      // default mock resolves) and we take ownership.
      const engine = await manager.ensureEngine("proj_aaa");
      expect(engine).toBeDefined();
      expect(manager.getEngine("proj_aaa")).toBeDefined();
      expect(manager.getExternalEngineIds().has("proj_aaa")).toBe(false);
      expect(manager.hasRunningEngine()).toBe(true);
    });

    it("stays quiet across reconciliation ticks for an externally-owned engine", async () => {
      // Drives the reconciliation wrapper (not just a direct ensureEngine call):
      // across many intervals neither the inner "Refusing to start" warning nor
      // the outer "Failed to start engine..." reconciliation warning should
      // repeat for the same externally-owned engine.
      vi.useFakeTimers();
      const manager = new ProjectEngineManager(centralCore);
      const acquire = acquireEngineSingleton as ReturnType<typeof vi.fn>;
      acquire.mockRejectedValue(
        new EngineAlreadyRunningError("proj_aaa", "socket"),
      );
      const warnSpy = vi.spyOn(
        (await import("../logger.js")).runtimeLog,
        "warn",
      );

      manager.startReconciliation(1000);
      // Immediate tick + several scheduled ticks.
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(1000);
      }
      manager.stopReconciliation();

      const refusals = warnSpy.mock.calls.filter(([msg]) =>
        String(msg).includes("Refusing to start engine for proj_aaa"),
      );
      const failures = warnSpy.mock.calls.filter(([msg]) =>
        String(msg).includes("Failed to start engine for project proj_aaa"),
      );
      expect(refusals).toHaveLength(1); // deduped to first detection
      expect(failures).toHaveLength(0); // reconciliation swallows expected error
      expect(manager.getExternalEngineIds().has("proj_aaa")).toBe(true);

      warnSpy.mockRestore();
      vi.useRealTimers();
    });

    it("clears the external marker even if the takeover start fails", async () => {
      // External owner first, then it exits so acquire succeeds — but
      // engine.start() throws. The marker must be cleared (at acquire time) so
      // hasRunningEngine() does not report a phantom engine that never started.
      const manager = new ProjectEngineManager(centralCore);
      const acquire = acquireEngineSingleton as ReturnType<typeof vi.fn>;

      acquire.mockRejectedValueOnce(
        new EngineAlreadyRunningError("proj_aaa", "socket"),
      );
      await expect(manager.ensureEngine("proj_aaa")).rejects.toBeInstanceOf(
        EngineAlreadyRunningError,
      );
      expect(manager.getExternalEngineIds().has("proj_aaa")).toBe(true);

      // Owner exits: acquire succeeds (default mock), but the engine fails to start.
      (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        function (config: any) {
          return {
            start: vi.fn().mockRejectedValue(new Error("boom")),
            stop: vi.fn().mockResolvedValue(undefined),
            getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
            _config: config,
          };
        },
      );
      await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow("boom");

      expect(manager.getExternalEngineIds().has("proj_aaa")).toBe(false);
      expect(manager.getEngine("proj_aaa")).toBeUndefined();
      expect(manager.hasRunningEngine()).toBe(false);
    });
  });
});

/*
FNXC:RemoteAccess 2026-08-31-07:08:
Original symptom (reproduced twice in production): "Stop engine" — which is
ProjectEngineManager.pauseProject — took the operator's Tailscale tunnel down with the engine, so the
public URL they use to reach the box went dark and they could not restart anything.

The invariant: engine-lifecycle transitions (pause, and the pause+resume behind "Restart engine") must
never stop a tunnel; only real process shutdown (stopAll) may, and it must do so BEFORE engine.stop()
while the TaskStore is still open so the restore marker persists.
*/
describe("ProjectEngineManager remote tunnel ownership", () => {
  let centralCore: CentralCore;
  const projectA = makeProject("proj_aaa", "Project A", "/tmp/a");

  beforeEach(() => {
    vi.clearAllMocks();
    centralCore = createMockCentralCore([projectA]);
    // An earlier suite replaces the shared ProjectEngine mock implementation and never restores it;
    // reinstall the shape these tests need.
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockResolvedValue(undefined),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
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
    });
  });

  function makeManager(): ProjectEngineManager {
    return new ProjectEngineManager(centralCore);
  }

  it("does not touch the tunnel when pausing a project", async () => {
    const manager = makeManager();
    await manager.ensureEngine("proj_aaa");
    const engine = manager.getEngine("proj_aaa") as unknown as {
      shutdownRemoteTunnelForProcessExit: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    };

    await manager.pauseProject("proj_aaa");

    expect(engine.stop).toHaveBeenCalledTimes(1);
    // The defect: this used to happen implicitly inside engine.stop().
    expect(engine.shutdownRemoteTunnelForProcessExit).not.toHaveBeenCalled();
  });

  it("does not touch the tunnel across a pause+resume restart cycle", async () => {
    const manager = makeManager();
    await manager.ensureEngine("proj_aaa");
    const first = manager.getEngine("proj_aaa") as unknown as {
      shutdownRemoteTunnelForProcessExit: ReturnType<typeof vi.fn>;
    };

    await manager.pauseProject("proj_aaa");
    await manager.resumeProject("proj_aaa");

    const second = manager.getEngine("proj_aaa") as unknown as {
      shutdownRemoteTunnelForProcessExit: ReturnType<typeof vi.fn>;
    };
    expect(second).toBeDefined();
    expect(first.shutdownRemoteTunnelForProcessExit).not.toHaveBeenCalled();
    expect(second.shutdownRemoteTunnelForProcessExit).not.toHaveBeenCalled();
  });

  it("stops the tunnel on process shutdown, before the engine's own stop", async () => {
    const manager = makeManager();
    await manager.ensureEngine("proj_aaa");
    const engine = manager.getEngine("proj_aaa") as unknown as {
      shutdownRemoteTunnelForProcessExit: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    };

    const order: string[] = [];
    engine.shutdownRemoteTunnelForProcessExit.mockImplementation(async () => {
      order.push("tunnel");
    });
    engine.stop.mockImplementation(async () => {
      order.push("engine");
    });

    await manager.stopAll();

    // Tunnel first: persisting the "was running" marker needs the store still open.
    expect(order).toEqual(["tunnel", "engine"]);
  });

  /*
  FNXC:RemoteAccess 2026-09-01-02:54:
  A SUPERVISED RESTART IS NOT A SHUTDOWN. Command Center "Restart" — and "Update from source", which
  ends in the same restart — exits with FUSION_RESTART_EXIT_CODE for a supervisor that relaunches
  seconds later. Stopping the tunnel there killed the operator's public URL on every routine restart
  (observed twice: container healthy, tailnet URL dead). Only a genuine process/container exit stops it.
  */
  it("hands the tunnel over on a supervised restart instead of stopping it", async () => {
    const manager = makeManager();
    await manager.ensureEngine("proj_aaa");
    const engine = manager.getEngine("proj_aaa") as unknown as {
      shutdownRemoteTunnelForProcessExit: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    };

    await manager.stopAll({ supervisedRestart: true });

    expect(engine.shutdownRemoteTunnelForProcessExit).toHaveBeenCalledWith({ supervisedRestart: true });
    // The engine itself still stops — only remote access is exempt from the restart.
    expect(engine.stop).toHaveBeenCalledTimes(1);
  });

  it("passes the genuine-shutdown disposition when no restart is in flight", async () => {
    const manager = makeManager();
    await manager.ensureEngine("proj_aaa");
    const engine = manager.getEngine("proj_aaa") as unknown as {
      shutdownRemoteTunnelForProcessExit: ReturnType<typeof vi.fn>;
    };

    await manager.stopAll();

    expect(engine.shutdownRemoteTunnelForProcessExit).toHaveBeenCalledWith({ supervisedRestart: false });
  });

  it("survives a throwing tunnel shutdown and still stops the engine", async () => {
    const manager = makeManager();
    await manager.ensureEngine("proj_aaa");
    const engine = manager.getEngine("proj_aaa") as unknown as {
      shutdownRemoteTunnelForProcessExit: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    };
    engine.shutdownRemoteTunnelForProcessExit.mockRejectedValue(new Error("tunnel boom"));

    await expect(manager.stopAll()).resolves.toBeUndefined();
    expect(engine.stop).toHaveBeenCalledTimes(1);
  });
});

/*
FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
The card's second symptom-assertion half. A start that never settled used to keep `starting` true
forever AND keep the project out of reconciliation forever, because `has()` is true for a pending
entry and reconcile() filtered on `!this.has(p.id)`. These cases pin the bounded replacement: the
attempt ends in a named failure, the pending entry is gone, a late settle cannot republish, and the
project is re-admitted to the retry set once the capped backoff expires.
*/
describe("ProjectEngineManager startup attempt tracking", () => {
  let previousTimeoutEnv: string | undefined;
  let core: CentralCore;

  /** Let every pending microtask chain (each `await` in the start path) settle. */
  async function flushAsync(rounds = 8): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
  }

  /** Deferred so a test controls exactly when the underlying startup settles. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  }

  /** Engine double whose start settles only when the test says so. */
  function mockEngineWithControlledStart(control: { promise: Promise<void> }) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockImplementation(() => control.promise),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
  }

  function resetEngineMock() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockResolvedValue(undefined),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
  }

  beforeEach(() => {
    previousTimeoutEnv = process.env.FUSION_ENGINE_START_TIMEOUT_MS;
    // The floor is 10s, which is the ceiling these fake-timer cases bound an attempt with.
    process.env.FUSION_ENGINE_START_TIMEOUT_MS = "10000";
    // Own fixtures so this block cannot inherit another case's mock overrides by ordering.
    core = createMockCentralCore([
      makeProject("proj_aaa", "Project A", "/tmp/a"),
      makeProject("proj_bbb", "Project B", "/tmp/b"),
    ]);
    resetEngineMock();
    (acquireEngineSingleton as ReturnType<typeof vi.fn>).mockReset().mockResolvedValue({
      release: vi.fn().mockResolvedValue(undefined),
      socketPath: "/tmp/test.sock",
      lockFilePath: "/tmp/test.lock",
    });
  });

  afterEach(() => {
    if (previousTimeoutEnv === undefined) delete process.env.FUSION_ENGINE_START_TIMEOUT_MS;
    else process.env.FUSION_ENGINE_START_TIMEOUT_MS = previousTimeoutEnv;
    resetEngineMock();
    vi.useRealTimers();
  });

  it("exposes the in-flight attempt with its age and the stage it is blocked on", async () => {
    vi.useFakeTimers();
    const control = deferred<void>();
    mockEngineWithControlledStart(control);
    const manager = new ProjectEngineManager(core);

    const attempt = manager.ensureEngine("proj_aaa");
    void attempt.catch(() => undefined);
    await flushAsync();

    expect(manager.getEngine("proj_aaa")).toBeUndefined();
    const inFlight = manager.getStartAttempt("proj_aaa");
    expect(inFlight).toBeDefined();
    expect(inFlight!.stage).toBe("runtime-start");
    expect(inFlight!.startedAt).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(4_000);
    const later = manager.getStartAttempt("proj_aaa");
    expect(Date.now() - later!.startedAt).toBeGreaterThanOrEqual(4_000);

    control.resolve();
    await vi.advanceTimersByTimeAsync(6_500);
    expect(manager.getEngine("proj_aaa")).toBeDefined();
    expect(manager.getStartAttempt("proj_aaa")).toBeUndefined();
  });

  it("ends a never-settling start as a terminal named failure with the pending entry cleared", async () => {
    vi.useFakeTimers();
    const control = deferred<void>();
    mockEngineWithControlledStart(control);
    const manager = new ProjectEngineManager(core);

    const attempt = manager.ensureEngine("proj_aaa");
    const rejection = expect(attempt).rejects.toBeInstanceOf(EngineStartTimeoutError);

    await vi.advanceTimersByTimeAsync(10_001);
    await rejection;

    // `starting:false` for the payload: no attempt is tracked, and has() stops claiming it.
    expect(manager.getStartAttempt("proj_aaa")).toBeUndefined();
    expect(manager.has("proj_aaa")).toBe(false);

    const failure = manager.getLastStartFailure("proj_aaa");
    expect(failure).toBeDefined();
    expect(failure!.timedOut).toBe(true);
    expect(failure!.stage).toBe("runtime-start");
    expect(failure!.message).toContain("stuck at stage: runtime-start");
  });

  /*
  FNXC:EngineStartDiagnostics 2026-12-18-18:20 (RUFU-1309):
  The three refusal states must be distinguishable on the record and in the message: a deadline
  with phase evidence names the last observed phase, a deadline without evidence says so in words,
  and a REJECTION carrying refused-phase evidence is classified as a store refusal. The timeout
  message keeps its `(stuck at stage: X)` prefix and appends the evidence clause; the failure
  record carries the closed cause plus only its own evidence.
  */
  it("names the last observed phase on a deadline WITH trail evidence", async () => {
    vi.useFakeTimers();
    /*
    The capacity probe only runs when the project's working directory exists on disk, so this case
    owns a real temp dir and points the registry resolution at it (the same override the capacity
    probe suite uses).
    */
    const dir = await mkdtemp(join(tmpdir(), "rufu-1309-trace-"));
    (core.resolveLocalProjectWorkingDirectory as ReturnType<typeof vi.fn>).mockResolvedValue(dir);
    const control = deferred<void>();
    mockEngineWithControlledStart(control);
    /*
    The capacity-probe boot emits one terminal phase before the engine start hangs, so the trail
    carries evidence when the deadline fires. The probe store stays readable so no degradation
    record interferes.
    */
    createTaskStoreForBackendMock.mockImplementation(async (options: { onBootStage?: (stage: { phase: string; durationMs: number; ok: boolean }) => void }) => {
      options.onBootStage?.({ phase: "connect", durationMs: 12, ok: true });
      return {
        taskStore: { getSettingsFast: async () => ({}) },
        shutdown: async () => undefined,
      };
    });
    try {
      const manager = new ProjectEngineManager(core);

      const attempt = manager.ensureEngine("proj_aaa");
      const rejection = expect(attempt).rejects.toBeInstanceOf(EngineStartTimeoutError);

      // While in flight, the attempt view names the last observed phase. The probe records the
      // boot phase AND its own settings-read phase, so the last observed row is settings-read.
      await flushAsync();
      const inFlight = manager.getStartAttempt("proj_aaa");
      expect(inFlight).toBeDefined();
      expect(inFlight!.phase).toBe("settings-read");
      expect(inFlight!.phaseAgeMs).toBeGreaterThanOrEqual(0);

      await vi.advanceTimersByTimeAsync(10_001);
      await rejection;

      const failure = manager.getLastStartFailure("proj_aaa");
      expect(failure).toBeDefined();
      expect(failure!.timedOut).toBe(true);
      expect(failure!.cause).toBe("unproven-deadline");
      expect(failure!.phase).toBe("settings-read");
      expect(failure!.phaseAgeMs).toBeGreaterThanOrEqual(0);
      // The message keeps the positional prefix AND appends the evidence clause.
      expect(failure!.message).toContain("stuck at stage: runtime-start");
      expect(failure!.message).toContain("last observed phase \"settings-read\"");
    } finally {
      createTaskStoreForBackendMock.mockReset();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("states the missing evidence in words on a deadline WITHOUT trail evidence", async () => {
    vi.useFakeTimers();
    const control = deferred<void>();
    mockEngineWithControlledStart(control);
    // The default mock (undefined) makes the capacity probe fail WITHOUT emitting any phase,
    // so the trail stays empty and the deadline must say so instead of naming a phase.
    try {
      const manager = new ProjectEngineManager(core);

      const attempt = manager.ensureEngine("proj_aaa");
      const rejection = expect(attempt).rejects.toBeInstanceOf(EngineStartTimeoutError);

      await flushAsync();
      const inFlight = manager.getStartAttempt("proj_aaa");
      expect(inFlight!.phase).toBeUndefined();

      await vi.advanceTimersByTimeAsync(10_001);
      await rejection;

      const failure = manager.getLastStartFailure("proj_aaa");
      expect(failure!.timedOut).toBe(true);
      expect(failure!.cause).toBe("unproven-deadline");
      expect(failure!.phase).toBeUndefined();
      expect(failure!.message).toContain("stuck at stage: runtime-start");
      expect(failure!.message).toContain("no phase evidence was produced before the deadline");
    } finally {
      createTaskStoreForBackendMock.mockReset();
    }
  });

  it("classifies a rejection with refused-phase evidence as a store-open refusal", async () => {
    vi.useFakeTimers();
    /*
    The engine start itself rejects, while the trail carries a refused phase from the probe boot
    (the shape a lost advisory-lock wait produces when the typed error is re-wrapped without its
    class). The failure record must classify the rejection as store-open-refused naming that
    phase - never as a deadline, and never by echoing raw refusal text into the evidence fields.
    */
    /*
    A controllable rejection instead of an already-rejected promise: the engine start binds the
    promise before the test rejects it, so no unhandled rejection exists at creation time.
    */
    let rejectControl!: (err: Error) => void;
    const control = {
      promise: new Promise<void>((_resolve, reject) => {
        rejectControl = reject;
      }),
    };
    /* The probe only runs for an existing working directory; own one so the refused phase lands. */
    const dir = await mkdtemp(join(tmpdir(), "rufu-1309-refused-"));
    (core.resolveLocalProjectWorkingDirectory as ReturnType<typeof vi.fn>).mockResolvedValue(dir);
    mockEngineWithControlledStart(control);
    createTaskStoreForBackendMock.mockImplementation(async (options: { onBootStage?: (stage: { phase: string; durationMs: number; ok: boolean }) => void }) => {
      options.onBootStage?.({ phase: "connect", durationMs: 72_000, ok: false });
      throw new Error("connection refused");
    });
    try {
      const manager = new ProjectEngineManager(core);

      const attempt = manager.ensureEngine("proj_aaa");
      await flushAsync();
      rejectControl(new Error("runtime start refused"));
      await expect(attempt).rejects.toThrow("runtime start refused");

      const failure = manager.getLastStartFailure("proj_aaa");
      expect(failure).toBeDefined();
      expect(failure!.timedOut).toBe(false);
      expect(failure!.cause).toBe("store-open-refused");
      expect(failure!.phase).toBe("connect");
      expect(failure!.message).toContain("runtime start refused");
    } finally {
      createTaskStoreForBackendMock.mockReset();
      await rm(dir, { recursive: true, force: true });
    }
  });

  /*
  FNXC:EngineStartDiagnostics 2026-12-18-18:50 (RUFU-1309):
  Symptom Verification, emit-site half. The measured defect was two different conditions ending
  in one sentence; these cases pin the replacement at the surfaces the operator actually reads -
  the recorded failure and the logged sentence - for each condition in the closed set, plus the
  pairwise-distinctness invariant and credential redaction.
  */
  it("classifies a lock-wait rejection as advisory-lock-wait naming the lock key", async () => {
    vi.useFakeTimers();
    let rejectControl!: (err: Error) => void;
    const control = {
      promise: new Promise<void>((_resolve, reject) => { rejectControl = reject; }),
    };
    mockEngineWithControlledStart(control);
    try {
      const manager = new ProjectEngineManager(core);
      const attempt = manager.ensureEngine("proj_aaa");
      await flushAsync();
      const warnSpy = vi.spyOn(runtimeLog, "warn").mockImplementation(() => {});

      rejectControl(new SchemaMutationLockTimeoutError("fusion:sqlite-migration-state", 20_000, new Error("lock wait")));
      await expect(attempt).rejects.toBeInstanceOf(SchemaMutationLockTimeoutError);

      const failure = manager.getLastStartFailure("proj_aaa");
      expect(failure!.cause).toBe("advisory-lock-wait");
      expect(failure!.lockKey).toBe("fusion:sqlite-migration-state");
      const sentence = warnSpy.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("Engine start for project"));
      expect(sentence).toContain("advisory-lock-wait");
      expect(sentence).toContain("fusion:sqlite-migration-state");
      // A lock timeout proves the transport was alive: never an outage, never a store refusal.
      expect(sentence).not.toContain("unproven-deadline");
      expect(sentence).not.toContain("store-open-refused");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("classifies a partition-refusal rejection as store-open-refused naming the partition phase", async () => {
    vi.useFakeTimers();
    let rejectControl!: (err: Error) => void;
    const control = {
      promise: new Promise<void>((_resolve, reject) => { rejectControl = reject; }),
    };
    mockEngineWithControlledStart(control);
    try {
      const manager = new ProjectEngineManager(core);
      const attempt = manager.ensureEngine("proj_aaa");
      await flushAsync();
      const warnSpy = vi.spyOn(runtimeLog, "warn").mockImplementation(() => {});

      rejectControl(new Error(
        "refusing project /srv/x; project partition reconciliation failed for local-a -> proj_b",
      ));
      await expect(attempt).rejects.toThrow("refusing project");

      const failure = manager.getLastStartFailure("proj_aaa");
      expect(failure!.cause).toBe("store-open-refused");
      expect(failure!.phase).toBe("partitionReconciliation");
      // The real reason survives (RUFU-604 / RUFU-938 discipline): never a generic "not found".
      expect(failure!.message).toContain("refusing project");
      const sentence = warnSpy.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("Engine start for project"));
      expect(sentence).toContain("store-open-refused");
      expect(sentence).toContain("refusing project");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("classifies a non-store failure as runtime-refused and names no store phase", async () => {
    vi.useFakeTimers();
    let rejectControl!: (err: Error) => void;
    const control = {
      promise: new Promise<void>((_resolve, reject) => { rejectControl = reject; }),
    };
    mockEngineWithControlledStart(control);
    try {
      const manager = new ProjectEngineManager(core);
      const attempt = manager.ensureEngine("proj_aaa");
      await flushAsync();
      const warnSpy = vi.spyOn(runtimeLog, "warn").mockImplementation(() => {});

      rejectControl(new Error("singleton handshake boom"));
      await expect(attempt).rejects.toThrow("singleton handshake boom");

      const failure = manager.getLastStartFailure("proj_aaa");
      expect(failure!.cause).toBe("runtime-refused");
      // The store sentence cannot be borrowed for a non-store failure.
      expect(failure!.phase).toBeUndefined();
      const sentence = warnSpy.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("Engine start for project"));
      expect(sentence).toContain("runtime-refused");
      expect(sentence).not.toContain("settings-read");
      expect(sentence).not.toContain("partitionReconciliation");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("produces pairwise-distinct sentences at the emit site for every refusal condition", async () => {
    vi.useFakeTimers();
    const sentences: string[] = [];

    async function captureSentence(settle: (
      rejectControl: (err: Error) => void,
      manager: ProjectEngineManager,
    ) => Promise<void>): Promise<string> {
      let rejectControl!: (err: Error) => void;
      const control = {
        promise: new Promise<void>((_resolve, reject) => { rejectControl = reject; }),
      };
      mockEngineWithControlledStart(control);
      const manager = new ProjectEngineManager(core);
      const attempt = manager.ensureEngine("proj_aaa");
      // Register the handler BEFORE the scenario settles: a rejection that fires inside the
      // settle step would otherwise surface as an unhandled rejection in the window before
      // the post-settle await runs.
      const settled = attempt.catch(() => undefined);
      await flushAsync();
      const warnSpy = vi.spyOn(runtimeLog, "warn").mockImplementation(() => {});
      await settle(rejectControl, manager);
      await settled;
      const sentence = warnSpy.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("Engine start for project"));
      vi.restoreAllMocks();
      expect(sentence, "the emit site logged a classified sentence").toBeDefined();
      return sentence!;
    }

    // Condition 1: a hang that reaches the deadline (no phase evidence -> honest "no evidence").
    sentences.push(await captureSentence(async (_reject, manager) => {
      await vi.advanceTimersByTimeAsync(10_001);
      await expect(manager.getLastStartFailure("proj_aaa")!.cause).toBe("unproven-deadline");
    }));
    // Condition 2: a foreign advisory-lock holder.
    sentences.push(await captureSentence(async (reject) => {
      reject(new SchemaMutationLockTimeoutError("fusion:sqlite-migration-state", 20_000, new Error("lock wait")));
    }));
    // Condition 3: a store boot refused at partition reconciliation.
    sentences.push(await captureSentence(async (reject) => {
      reject(new Error(
        "refusing project /srv/x; project partition reconciliation failed for local-a -> proj_b",
      ));
    }));

    // The measured defect: two different conditions, one sentence. Asserted over the whole set.
    expect(new Set(sentences).size).toBe(sentences.length);
  });

  it("redacts credential material from the recorded message and the logged sentence", async () => {
    vi.useFakeTimers();
    let rejectControl!: (err: Error) => void;
    const control = {
      promise: new Promise<void>((_resolve, reject) => { rejectControl = reject; }),
    };
    mockEngineWithControlledStart(control);
    try {
      const manager = new ProjectEngineManager(core);
      const attempt = manager.ensureEngine("proj_aaa");
      await flushAsync();
      const warnSpy = vi.spyOn(runtimeLog, "warn").mockImplementation(() => {});

      rejectControl(new Error(
        "connect failed for postgres://user:s3cret@db.internal:5432/fusion (connection refused)",
      ));
      await expect(attempt).rejects.toThrow();

      const failure = manager.getLastStartFailure("proj_aaa");
      expect(failure!.message).not.toContain("s3cret");
      const sentence = warnSpy.mock.calls
        .map(([message]) => String(message))
        .find((message) => message.includes("Engine start for project"));
      expect(sentence).not.toContain("s3cret");
      expect(sentence).not.toContain("db.internal");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("re-admits a project whose attempt timed out back into the reconciliation retry set", async () => {
    vi.useFakeTimers();
    const project = makeProject("proj_solo", "Solo", "/tmp/solo");
    const soloCore = createMockCentralCore([project]);
    const control = deferred<void>();
    mockEngineWithControlledStart(control);

    const manager = new ProjectEngineManager(soloCore);
    manager.startReconciliation(1_000);
    await flushAsync();

    // One attempt is in flight; reconciliation must not stack a second one behind it.
    expect(manager.getStartAttempt("proj_solo")).toBeDefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(manager.getStartAttempt("proj_solo")).toBeDefined();

    // The deadline fires: the attempt ends and the capped backoff is armed.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(manager.getStartAttempt("proj_solo")).toBeUndefined();
    expect(manager.getLastStartFailure("proj_solo")).toBeDefined();
    expect(manager.isStartEligibleAfterBackoff("proj_solo")).toBe(false);
    /*
    RUFU-1235: the backoff this armed was always computed and readable on no surface. The payload
    question "retried how many times, next when" is answered by these two numbers.
    */
    const armedBackoff = manager.getStartBackoff("proj_solo");
    expect(armedBackoff).toBeDefined();
    expect(armedBackoff!.failures).toBe(1);
    expect(armedBackoff!.nextEligibleAt).toBeGreaterThan(Date.now());

    // Past the capped backoff the project is eligible again, which is the half that
    // `!this.has(p.id)` used to deny forever.
    expect(manager.isStartEligibleAfterBackoff("proj_solo", Date.now() + 31_000)).toBe(true);
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushAsync();

    expect(manager.getStartAttempt("proj_solo")).toBeDefined();
    manager.stopReconciliation();
    control.resolve();
  });

  it("warns once about a long in-flight start before the ceiling fires", async () => {
    vi.useFakeTimers();
    process.env.FUSION_ENGINE_START_TIMEOUT_MS = "100000";
    const control = deferred<void>();
    mockEngineWithControlledStart(control);
    const warnSpy = vi.spyOn((await import("../logger.js")).runtimeLog, "warn");
    const manager = new ProjectEngineManager(core);

    const attempt = manager.ensureEngine("proj_aaa");
    void attempt.catch(() => undefined);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(90_000);

    const stalls = warnSpy.mock.calls.filter(([msg]) => String(msg).includes("still in flight after"));
    expect(stalls).toHaveLength(1);
    expect(String(stalls[0][0])).toContain("proj_aaa");
    expect(String(stalls[0][0])).toContain("stage: runtime-start");

    await vi.advanceTimersByTimeAsync(110_000);
    control.resolve();
    warnSpy.mockRestore();
  });

  it("keeps an engine owned by another process out of the failure record and the backoff", async () => {
    const manager = new ProjectEngineManager(core);
    (acquireEngineSingleton as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new EngineAlreadyRunningError("proj_aaa", "socket"),
    );

    await expect(manager.ensureEngine("proj_aaa")).rejects.toBeInstanceOf(EngineAlreadyRunningError);

    expect(manager.getExternalEngineIds().has("proj_aaa")).toBe(true);
    expect(manager.getLastStartFailure("proj_aaa")).toBeUndefined();
    // No pending next attempt may be advertised for a project another process is demonstrably running.
    expect(manager.getStartBackoff("proj_aaa")).toBeUndefined();
    expect(manager.isStartEligibleAfterBackoff("proj_aaa")).toBe(true);
  });

  it("refuses to publish an engine whose start finished after its own deadline", async () => {
    vi.useFakeTimers();
    const control = deferred<void>();
    mockEngineWithControlledStart(control);
    const manager = new ProjectEngineManager(core);

    const attempt = manager.ensureEngine("proj_aaa");
    const rejection = expect(attempt).rejects.toThrow(/did not settle/);
    await vi.advanceTimersByTimeAsync(10_001);
    await rejection;

    // The wedged startup now finishes. It must tear itself down rather than republish.
    control.resolve();
    await flushAsync();

    expect(manager.getEngine("proj_aaa")).toBeUndefined();
    expect(manager.has("proj_aaa")).toBe(false);
    expect(manager.getAllEngines().size).toBe(0);
  });

  it("resets the failure backoff once a later start succeeds", async () => {
    let calls = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      calls += 1;
      const fails = calls === 1;
      return {
        start: vi.fn().mockImplementation(async () => { if (fails) throw new Error("transient"); }),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
    const manager = new ProjectEngineManager(core);

    await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow("transient");
    expect(manager.getLastStartFailure("proj_aaa")).toBeDefined();
    expect(manager.isStartEligibleAfterBackoff("proj_aaa")).toBe(false);
    expect(manager.getStartBackoff("proj_aaa")).toMatchObject({ failures: 1 });

    await manager.ensureEngine("proj_aaa");
    expect(manager.getLastStartFailure("proj_aaa")).toBeUndefined();
    // A start that got there clears the count too: a surface must not keep advertising retries.
    expect(manager.getStartBackoff("proj_aaa")).toBeUndefined();
    expect(manager.isStartEligibleAfterBackoff("proj_aaa")).toBe(true);
  });

  it("abandons a pending attempt on pause so a late success cannot publish an engine", async () => {
    vi.useFakeTimers();
    const control = deferred<void>();
    mockEngineWithControlledStart(control);
    const manager = new ProjectEngineManager(core);

    const attempt = manager.ensureEngine("proj_aaa");
    void attempt.catch(() => undefined);
    await flushAsync();
    expect(manager.getStartAttempt("proj_aaa")).toBeDefined();

    await manager.pauseProject("proj_aaa");
    expect(manager.getStartAttempt("proj_aaa")).toBeUndefined();

    control.resolve();
    await flushAsync();
    expect(manager.getEngine("proj_aaa")).toBeUndefined();
  });

  /*
  FNXC:EngineStartAttemptTruth 2026-11-28-07:20 (RUFU-1235):
  The measured incident's own rejection class: `startup-factory: failed to initialize PostgreSQL
  schema backend`, which is what a project's boot throws when it loses the cluster-wide
  `fusion:sqlite-migration-state` wait. Four facts say that rejection is no longer the end of the
  project's life in this process, all through the machinery RUFU-496 already built (no new retry loop):
  the refusal is recorded and scheduled, a reconciliation tick BEFORE the armed boundary does not
  re-attempt, the first tick PAST it does, and once a live handle exists the project leaves the retry
  set for good.
  */
  it("records, schedules and re-attempts a start the schema backend refused, then leaves the live handle alone", async () => {
    vi.useFakeTimers();
    const SCHEMA_BACKEND_REFUSAL =
      "startup-factory: failed to initialize PostgreSQL schema backend: Timed out after 20000ms waiting for the fusion:sqlite-migration-state advisory lock";
    const project = makeProject("proj_solo", "Solo", "/tmp/solo");
    const soloCore = createMockCentralCore([project]);
    let starts = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      const attempt = (starts += 1);
      return {
        start: vi.fn().mockImplementation(async () => {
          if (attempt === 1) throw new Error(SCHEMA_BACKEND_REFUSAL);
        }),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });

    const manager = new ProjectEngineManager(soloCore);
    await expect(manager.ensureEngine("proj_solo")).rejects.toThrow(
      /failed to initialize PostgreSQL schema backend/,
    );

    // 1 + 2: the refusal is recorded and a real next-attempt time is armed.
    const armed = manager.getStartBackoff("proj_solo");
    expect(armed).toBeDefined();
    expect(armed!.failures).toBe(1);
    expect(armed!.nextEligibleAt).toBeGreaterThan(Date.now());

    manager.startReconciliation(1_000);
    // 3: ticks before the boundary must not re-attempt, or the backoff is decorative.
    await vi.advanceTimersByTimeAsync(3_000);
    await flushAsync();
    expect(starts).toBe(1);
    expect(manager.getEngine("proj_solo")).toBeUndefined();

    // 4: the first tick past the armed boundary re-attempts, and this time the engine lands.
    await vi.advanceTimersByTimeAsync(armed!.nextEligibleAt - Date.now() + 1_000);
    await flushAsync();
    expect(starts).toBe(2);
    expect(manager.getEngine("proj_solo")).toBeDefined();
    expect(manager.getLastStartFailure("proj_solo")).toBeUndefined();

    // 5: a live handle outranks the retry set — many ticks later, no third start.
    await vi.advanceTimersByTimeAsync(600_000);
    await flushAsync();
    expect(starts).toBe(2);

    manager.stopReconciliation();
  });

  it("resolves the startup ceiling from the environment with a floor", () => {
    expect(resolveEngineStartTimeoutMs({})).toBe(DEFAULT_ENGINE_START_TIMEOUT_MS);
    expect(resolveEngineStartTimeoutMs({ FUSION_ENGINE_START_TIMEOUT_MS: "999" })).toBe(MIN_ENGINE_START_TIMEOUT_MS);
    expect(resolveEngineStartTimeoutMs({ FUSION_ENGINE_START_TIMEOUT_MS: "123456" })).toBe(123456);
    expect(resolveEngineStartTimeoutMs({ FUSION_ENGINE_START_TIMEOUT_MS: "not-a-number" })).toBe(DEFAULT_ENGINE_START_TIMEOUT_MS);
  });
});

/*
FNXC:EngineStatusTruth 2026-11-07-14:20 (RUFU-496):
The hosting processes (desktop embedded runtime, `fn dashboard`) must reach `listen()` even when an
engine cold start throws. This helper is the single place that decision lives, so its two observable
promises are pinned directly: the call shape stays single-argument, and a rejection becomes a named
warning plus an absent engine rather than an exception that escapes into server construction.
*/
describe("warmUpProjectEngine", () => {
  it("calls ensureEngine with exactly one argument and returns the engine", async () => {
    const engine = { getProjectId: () => "proj_aaa" };
    const manager = { ensureEngine: vi.fn(async () => engine) };
    const onWarning = vi.fn();

    const result = await warmUpProjectEngine(manager, "proj_aaa", { host: "desktop", onWarning });

    expect(manager.ensureEngine).toHaveBeenCalledTimes(1);
    expect(manager.ensureEngine).toHaveBeenCalledWith("proj_aaa");
    expect(result).toBe(engine);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it("turns a rejecting start into a named warning and no engine, without throwing", async () => {
    const manager = { ensureEngine: vi.fn(async () => { throw new Error("cold start exploded"); }) };
    const warnings: string[] = [];

    const result = await warmUpProjectEngine(manager, "proj_aaa", {
      host: "desktop-runtime",
      onWarning: (message) => warnings.push(message),
    });

    expect(result).toBeUndefined();
    expect(warnings).toHaveLength(1);
    // The host's own channel names both the host and the underlying reason.
    expect(warnings[0]).toContain("desktop-runtime");
    expect(warnings[0]).toContain("cold start exploded");
  });

  it("surfaces a non-Error rejection as its string form", async () => {
    const manager = { ensureEngine: vi.fn(async () => { throw "plain string failure"; }) };
    const onWarning = vi.fn();

    await expect(
      warmUpProjectEngine(manager, "proj_aaa", { host: "dashboard", onWarning }),
    ).resolves.toBeUndefined();

    expect(onWarning).toHaveBeenCalledWith(expect.stringContaining("plain string failure"));
  });
});

/*
FNXC:CapacityProbeAttribution 2026-11-28-07:01 (RUFU-1235):
The capacity probe used to read live settings, swallow any throw with an empty catch, and answer with
the registry snapshot - so on a boot where the cluster-wide migration-state lock was contended, every
project but one silently ran on a possibly-stale capacity number and nothing anywhere said so. These
cases hold the two halves of the fix: the degradation is recorded per project and countable, and it
is NOT a start failure, because the engine still starts, and arming a start backoff over a read that
merely fell back would punish a project that is working.
*/
describe("ProjectEngineManager capacity probe attribution", () => {
  const LOCK_REFUSAL = "Timed out after 20000ms waiting for the fusion:sqlite-migration-state advisory lock";
  /**
   * The two capacity numbers are deliberately different so an assertion can tell WHICH one the
   * engine was started with: the registry record (the fallback) versus the live project store.
   */
  const REGISTRY_SETTINGS = { maxConcurrent: 4 };
  const LIVE_SETTINGS = { maxConcurrent: 7 };
  let dir: string;
  let core: CentralCore;

  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await mkdtemp(join(tmpdir(), "fusion-capacity-probe-"));
    core = createMockCentralCore([
      { ...makeProject("proj_cap", "Capacity Probe", dir), settings: REGISTRY_SETTINGS } as RegisteredProject,
    ]);
    (core.resolveLocalProjectWorkingDirectory as ReturnType<typeof vi.fn>).mockResolvedValue(dir);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A refused boot: the same rejection a lost advisory-lock race produces. */
  function refuseTheBoot() {
    createTaskStoreForBackendMock.mockRejectedValue(new Error(LOCK_REFUSAL));
  }

  /** A readable probe: the project's live settings came back. */
  function letTheBootThrough() {
    createTaskStoreForBackendMock.mockResolvedValue({
      taskStore: { getSettingsFast: async () => LIVE_SETTINGS },
      shutdown: async () => undefined,
    });
  }

  it("records the degradation instead of swallowing it, and still starts the engine", async () => {
    refuseTheBoot();
    const manager = new ProjectEngineManager(core);
    expect(manager.getCapacityProbeFailure("proj_cap")).toBeUndefined();

    await expect(manager.ensureEngine("proj_cap")).resolves.toBeDefined();

    const recorded = manager.getCapacityProbeFailure("proj_cap");
    expect(recorded).toBeDefined();
    expect(recorded!.message).toContain("fusion:sqlite-migration-state");
    expect(recorded!.fellBackTo).toBe("registry-snapshot");
    expect(recorded!.failures).toBe(1);
    expect(recorded!.at).toBeGreaterThan(0);

    // The halves that must stay separate: a degraded read is not a dead engine and not a backoff.
    expect(manager.getEngine("proj_cap")).toBeDefined();
    expect(manager.getLastStartFailure("proj_cap")).toBeUndefined();
    expect(manager.getStartBackoff("proj_cap")).toBeUndefined();
    expect(manager.isStartEligibleAfterBackoff("proj_cap")).toBe(true);
  });

  it("still answers with the registry snapshot concurrency, and warns naming the project and the refusal", async () => {
    refuseTheBoot();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(core);
      await manager.ensureEngine("proj_cap");

      // No behaviour change: a refused probe still starts the engine on the registry record.
      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxConcurrent: REGISTRY_SETTINGS.maxConcurrent }),
        expect.anything(),
        expect.anything(),
      );
      // The blind spot this closes: the journal now names WHICH project took the stale number and why.
      expect(warn).toHaveBeenCalledTimes(1);
      const line = warn.mock.calls[0]![0] as string;
      expect(line).toContain("proj_cap");
      expect(line).toContain(LOCK_REFUSAL);
    } finally {
      warn.mockRestore();
    }
  });

  it("counts consecutive degraded reads and clears the episode when settings become readable", async () => {
    refuseTheBoot();
    const manager = new ProjectEngineManager(core);

    await manager.ensureEngine("proj_cap");
    // Pause/resume is the restart that re-runs the probe: a plain ensureEngine is a cache hit.
    await manager.pauseProject("proj_cap");
    await manager.resumeProject("proj_cap");

    expect(manager.getCapacityProbeFailure("proj_cap")!.failures).toBe(2);

    letTheBootThrough();
    await manager.pauseProject("proj_cap");
    await manager.resumeProject("proj_cap");

    // A recovered probe ends the episode; leaving the old record would report a stale degradation.
    expect(manager.getCapacityProbeFailure("proj_cap")).toBeUndefined();
  });

  it("reports no degradation when the live read succeeds on the first attempt", async () => {
    letTheBootThrough();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(core);
      await expect(manager.ensureEngine("proj_cap")).resolves.toBeDefined();

      expect(manager.getCapacityProbeFailure("proj_cap")).toBeUndefined();
      // The live read wins over the registry record, exactly as before this change, and stays quiet.
      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxConcurrent: LIVE_SETTINGS.maxConcurrent }),
        expect.anything(),
        expect.anything(),
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  describe("bounded startup capacity boundaries", () => {
    let previousTimeoutEnv: string | undefined;

    beforeEach(() => {
      previousTimeoutEnv = process.env.FUSION_ENGINE_START_TIMEOUT_MS;
      delete process.env.FUSION_ENGINE_START_TIMEOUT_MS;
    });

    afterEach(() => {
      if (previousTimeoutEnv === undefined) delete process.env.FUSION_ENGINE_START_TIMEOUT_MS;
      else process.env.FUSION_ENGINE_START_TIMEOUT_MS = previousTimeoutEnv;
      vi.useRealTimers();
    });

    async function flushAsync(rounds = 8): Promise<void> {
      for (let index = 0; index < rounds; index += 1) {
        await vi.advanceTimersByTimeAsync(0);
      }
    }

    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => { resolve = res; });
      return { promise, resolve };
    }

    it("settles a never-settling store boot inside the probe bound without an outer start failure", async () => {
      vi.useFakeTimers();
      createTaskStoreForBackendMock.mockReturnValue(new Promise(() => {}));
      const manager = new ProjectEngineManager(core, { startupCapacityProbeTimeoutMs: 25 });

      const attempt = manager.ensureEngine("proj_cap");
      void attempt.catch(() => undefined);
      await flushAsync();
      expect(createTaskStoreForBackendMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(25);

      await expect(attempt).resolves.toBeDefined();
      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxConcurrent: REGISTRY_SETTINGS.maxConcurrent }),
        expect.anything(),
        expect.anything(),
      );
      expect(manager.getLastStartFailure("proj_cap")).toBeUndefined();
      expect(manager.getStartBackoff("proj_cap")).toBeUndefined();
      expect(manager.getStartAttempt("proj_cap")).toBeUndefined();
      expect(manager.getCapacityProbeFailure("proj_cap")).toMatchObject({
        boundary: "store-boot",
        timedOut: true,
        fellBackTo: "registry-snapshot",
      });
      expect(manager.getCapacityProbeFailure("proj_cap")!.message).toContain("25ms");
    });

    it("does not let a late successful probe clear the fallback episode or supply capacity", async () => {
      vi.useFakeTimers();
      const pendingBoot = deferred<{
        taskStore: { getSettingsFast: () => Promise<Record<string, unknown>> };
        shutdown: ReturnType<typeof vi.fn>;
      }>();
      const shutdown = vi.fn().mockResolvedValue(undefined);
      createTaskStoreForBackendMock.mockReturnValue(pendingBoot.promise);
      const manager = new ProjectEngineManager(core, { startupCapacityProbeTimeoutMs: 10 });

      const attempt = manager.ensureEngine("proj_cap");
      void attempt.catch(() => undefined);
      await flushAsync();
      await vi.advanceTimersByTimeAsync(10);
      await expect(attempt).resolves.toBeDefined();
      expect(manager.getCapacityProbeFailure("proj_cap")!.timedOut).toBe(true);

      pendingBoot.resolve({
        taskStore: { getSettingsFast: async () => ({ maxConcurrent: 9 }) },
        shutdown,
      });
      await flushAsync();

      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(manager.getCapacityProbeFailure("proj_cap")!.failures).toBe(1);
      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxConcurrent: REGISTRY_SETTINGS.maxConcurrent }),
        expect.anything(),
        expect.anything(),
      );
    });

    it("clamps the probe bound to a smaller engine-start attempt deadline", async () => {
      vi.useFakeTimers();
      process.env.FUSION_ENGINE_START_TIMEOUT_MS = "10000";
      createTaskStoreForBackendMock.mockReturnValue(new Promise(() => {}));
      const manager = new ProjectEngineManager(core, { startupCapacityProbeTimeoutMs: 20_000 });

      const attempt = manager.ensureEngine("proj_cap");
      void attempt.catch(() => undefined);
      await flushAsync();
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(attempt).rejects.toBeInstanceOf(EngineStartTimeoutError);
      expect(manager.getCapacityProbeFailure("proj_cap")).toMatchObject({
        boundary: "store-boot",
        timedOut: true,
      });
      expect(manager.getCapacityProbeFailure("proj_cap")!.message).toContain("10000ms");
    });

    it("bounds a shared external-store settings leg and names its boundary", async () => {
      vi.useFakeTimers();
      const externalStore = {
        getRootDir: () => dir,
        getSettingsFast: vi.fn().mockReturnValue(new Promise(() => {})),
      };
      const manager = new ProjectEngineManager(core, {
        externalTaskStore: externalStore as never,
        startupCapacityProbeTimeoutMs: 15,
      });

      const attempt = manager.ensureEngine("proj_cap");
      void attempt.catch(() => undefined);
      await flushAsync();
      await vi.advanceTimersByTimeAsync(15);

      await expect(attempt).resolves.toBeDefined();
      expect(createTaskStoreForBackendMock).not.toHaveBeenCalled();
      expect(manager.getCapacityProbeFailure("proj_cap")).toMatchObject({
        boundary: "shared-store-settings",
        timedOut: true,
      });
    });
  });

});

/*
FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
The reported symptom: `UPDATE central.projects.isolation_mode = 'child-process'` plus a restart produced no
worker process, no log line, and no error, because only `ProjectEngineManager`'s sibling `ProjectManager.addRuntime()`
builds a `ChildProcessRuntime`, and that path is refused on a local-only single-node install
(`hybrid-executor-gate.ts`: `single-node-local-only`). These cases are the automated equivalent of that field
test: mocked `ProjectEngine`, no real spawn, no real Postgres.

Self-contained on purpose. It installs its own `ProjectEngine` double and its own `CentralCore` double rather
than inheriting a sibling suite's fixture, and it is deliberately the LAST describe in this file because
`useEngineDouble` replaces the module-level implementation for everything that follows it.

FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0:
Every case here is a claim about a HOST, and the host's one ambient input is `FUSION_HYBRID_EXECUTOR`, which the
gate reads from `process.env`. The suite pins it to unset so a developer shell or a CI unit file that sets it
cannot flip these verdicts — a test that passes only on machines whose environment happens to be plain is the
same species of false green this card is about.
*/
describe("ProjectEngineManager child-process isolation refusal", () => {
  const priorHybridExecutorEnv = process.env.FUSION_HYBRID_EXECUTOR;

  beforeEach(() => {
    delete process.env.FUSION_HYBRID_EXECUTOR;
  });

  afterAll(() => {
    if (priorHybridExecutorEnv === undefined) delete process.env.FUSION_HYBRID_EXECUTOR;
    else process.env.FUSION_HYBRID_EXECUTOR = priorHybridExecutorEnv;
  });

  /** A project row stored as `child-process`, the mode this host cannot honor. */
  function childProcessProject(id = "proj_child", name = "Child Project"): RegisteredProject {
    return {
      ...makeProject(id, name, "/tmp/child"),
      isolationMode: "child-process",
    } as RegisteredProject;
  }

  /**
   * Replace the engine double so its store exposes a countable audit sink. A `function`, not an arrow:
   * `createAndStart` constructs the engine with `new`, and an arrow has no `[[Construct]]`.
   */
  function useEngineDouble(auditSink?: (input: unknown) => unknown): ReturnType<typeof vi.fn> {
    const sink = vi.fn((input: unknown) => (auditSink ? auditSink(input) : Promise.resolve()));
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockResolvedValue(undefined),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId, recordRunAuditEvent: sink }),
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
    });
    return sink;
  }

  /** The refusal rows the start wrote, read back from the sink the double handed the manager. */
  function refusalRows(sink: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
    return sink.mock.calls
      .map((call: unknown[]) => call[0] as Record<string, unknown>)
      .filter((event) => event?.mutationType === "project:isolation-mode-refused");
  }

/** The refusal sentence among the captured warnings; the audit seam logs its own failures too. */
  function refusalWarnings(warn: { mock: { calls: unknown[][] } }): string[] {
    return warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("was not applied"));
  }

  /** A CentralCore double whose only project is the one under test. */
  function coreHolding(project: RegisteredProject): CentralCore {
    const core = createMockCentralCore([project]);
    (core.getProject as ReturnType<typeof vi.fn>).mockImplementation(async () => project);
    return core;
  }

  it("warns once and records exactly one refusal row per start", async () => {
    const sink = useEngineDouble();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(coreHolding(childProcessProject()));
      await manager.ensureEngine("proj_child");

      // The log line names the project, both modes, and the one remedy the gate's own comment states.
      expect(warn).toHaveBeenCalledTimes(1);
      const sentence = warn.mock.calls[0]![0] as string;
      expect(sentence).toContain("Child Project");
      expect(sentence).toContain("child-process");
      expect(sentence).toContain('runs "in-process" instead');
      expect(sentence).toContain("FUSION_HYBRID_EXECUTOR=1");

      const rows = refusalRows(sink);
      expect(rows).toHaveLength(1);
      // `target` is a NOT NULL column: an omitted one is a failed insert, not a silent no-op.
      expect(rows[0]!.target).toBe("proj_child");
      expect(rows[0]!.domain).toBe("database");
      expect(rows[0]!.metadata).toEqual({
        projectId: "proj_child",
        projectName: "Child Project",
        requestedIsolationMode: "child-process",
        effectiveIsolationMode: "in-process",
        reason: "host-cannot-honor-child-process",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("emits no log line and no row for an in-process project", async () => {
    /*
    The zero-noise control, and the reason this cannot become a new boot-time noise source: production
    carries 24 in-process projects, and each start would otherwise print a warning and write a row about a
    mode nobody asked for.
    */
    const sink = useEngineDouble();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(coreHolding(makeProject("proj_plain", "Plain", "/tmp/plain")));
      await manager.ensureEngine("proj_plain");

      expect(warn).not.toHaveBeenCalled();
      expect(refusalRows(sink)).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
  ])("emits nothing when the stored mode is %s", async (_label, stored) => {
    /*
    A missing mode is coerced to in-process by `buildRuntimeConfig`'s nullish fallback, so refusing it would
    report a mode no operator ever stored. The coercion is asserted too, which keeps this silence provably
    about a normalized value rather than about a refusal that failed to fire.
    */
    const coerced = {
      ...makeProject("proj_coerced", "Coerced", "/tmp/coerced"),
      isolationMode: stored as RegisteredProject["isolationMode"],
    } as RegisteredProject;
    const sink = useEngineDouble();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(coreHolding(coerced));
      await manager.ensureEngine("proj_coerced");

      expect(ProjectEngine).toHaveBeenLastCalledWith(
        expect.objectContaining({ isolationMode: "in-process" }),
        expect.anything(),
        expect.anything(),
      );
      expect(warn).not.toHaveBeenCalled();
      expect(refusalRows(sink)).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("emits no refusal noise for a stored string outside the mode vocabulary", async () => {
    /*
      Measured against the tree, which narrowed the plan's premise: the fallback in `buildRuntimeConfig` is
      `?? "in-process"`, so it covers NULL and undefined only. A stored value the column should not hold (the
      column has no CHECK constraint) therefore passes through to `runtimeConfig` unchanged — pre-existing
      behavior this card deliberately does not change. What is in scope is that it must not be refused: only
      the mode that genuinely needs an unbuiltable runtime earns a line and a row.
    */
    const unrecognised = {
      ...makeProject("proj_weird", "Weird", "/tmp/weird"),
      isolationMode: "weird-mode" as RegisteredProject["isolationMode"],
    } as RegisteredProject;
    const sink = useEngineDouble();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(coreHolding(unrecognised));
      await manager.ensureEngine("proj_weird");

      expect(warn).not.toHaveBeenCalled();
      expect(refusalRows(sink)).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("starts the engine even when the audit sink throws", async () => {
    /*
    Telemetry must never gate a boot: the row is FIRED with `void` and never awaited before the start, and the
    bounded seam absorbs a throwing sink. The engine still publishes, and the refusal still reaches the
    operator through the surface that cannot fail: the log. The seam adds its own `[run-audit] failed to
    record` line beside it, so the refusal is counted by its sentence rather than by the warn call total.
    */
    const sink = useEngineDouble(() => {
      throw new Error("audit store unreachable");
    });
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(coreHolding(childProcessProject()));
      await expect(manager.ensureEngine("proj_child")).resolves.toBeDefined();
      expect(manager.getEngine("proj_child")).toBeDefined();
      expect(sink).toHaveBeenCalledTimes(1);
      expect(refusalWarnings(warn)).toHaveLength(1);
      // The sink failure is reported too — silence here would hide a broken audit store behind a healthy boot.
      expect(warn.mock.calls.map((call) => String(call[0])).some((line) => line.includes("[run-audit]"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses once per start and never per lazy re-access", async () => {
    /*
    The anti-spam bound the manager already applies to its first-detection warning. The refusal sits in
    `createAndStart`, which a repeat `ensureEngine` (a cache hit) and `onProjectAccessed` on a live engine both
    bypass, so a 30 s reconciliation pass can never turn one truth into one line per tick.
    */
    const child = childProcessProject();
    const core = coreHolding(child);
    (core.listProjects as ReturnType<typeof vi.fn>).mockResolvedValue([child]);
    const sink = useEngineDouble();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(core);
      await manager.ensureEngine("proj_child");
      manager.onProjectAccessed("proj_child");
      await manager.ensureEngine("proj_child");

      expect(warn).toHaveBeenCalledTimes(1);
      expect(refusalRows(sink)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  /*
  FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0:
  The control the first cut was missing, and the reason it was missing was that the report keyed on the STORED
  mode alone. A project stored as `child-process` on a host whose gate reports the executor enabled gets a real
  `ChildProcessRuntime` from `ProjectManager.addRuntime()` for that same project, so the warn and the row would
  both be false there — and the row is the one queryable evidence this card introduces, which a false write
  renders unable to distinguish "not applied" from "applied". Silence behind a capable gate is therefore not an
  optimization, it is the difference between a diagnostic and a fabrication.
  */
  it("says nothing on a host whose gate reports the executor enabled by a remote node", async () => {
    const child = childProcessProject();
    const core = coreHolding(child);
    (core.listNodes as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "node_local", type: "local" },
      { id: "node_remote", type: "remote" },
    ]);
    const sink = useEngineDouble();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(core);
      await expect(manager.ensureEngine("proj_child")).resolves.toBeDefined();

      // The refusal sentence never appears, and neither does its audit row.
      expect(refusalWarnings(warn)).toHaveLength(0);
      expect(refusalRows(sink)).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("says nothing when the operator force-enables the executor with FUSION_HYBRID_EXECUTOR=1", async () => {
    /*
    The other arm of the SAME predicate, asserted separately on purpose: the gate reaches its `enabled` verdict
    through the env override without ever consulting the registry, so a remote-node test alone would still pass
    against a report that hardcoded "registry has rows". Pinning the verdict here keeps the manager honest about
    the force-enable path the gate's own comment names as the operator's remedy.
    */
    process.env.FUSION_HYBRID_EXECUTOR = "1";
    const sink = useEngineDouble();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(coreHolding(childProcessProject()));
      await expect(manager.ensureEngine("proj_child")).resolves.toBeDefined();

      expect(refusalWarnings(warn)).toHaveLength(0);
      expect(refusalRows(sink)).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("still refuses when the node registry cannot be read, and the engine survives it", async () => {
    /*
    The direction a failed question resolves in. `shouldUseHybridExecutor` maps an unreadable registry to
    `{ enabled: false, reason: "central-unavailable" }`, so the refusal stands — the honest worst case is a
    conservative sentence about a host that may have been capable, never a return to the no-evidence-at-all
    silence this card exists to remove. The engine still publishes: a capability probe is allowed to cost a
    line, not a boot.
    */
    const child = childProcessProject();
    const core = coreHolding(child);
    (core.listNodes as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("central unreachable"));
    const sink = useEngineDouble();
    const warn = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
    try {
      const manager = new ProjectEngineManager(core);
      await expect(manager.ensureEngine("proj_child")).resolves.toBeDefined();
      expect(manager.getEngine("proj_child")).toBeDefined();

      expect(refusalWarnings(warn)).toHaveLength(1);
      expect(refusalRows(sink)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  /*
  FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0:
  The probe itself, asserted at its own seam. A reviewer asked that a thrown capability question be treated as
  `false`; that claim is about this function, and driving it directly is what lets it be proven in milliseconds
  with no timer games and no dependence on a whole engine start. The bound is passed in as an argument for
  exactly this reason — the production default stays a constant the suite never has to wait out.
  */
  describe("resolveIsolationHostCapability", () => {
    it("reports the gate's positive verdict, so a capable host is never refused", async () => {
      const core = { listNodes: vi.fn().mockResolvedValue([{ id: "n1", type: "remote" }]) };
      await expect(resolveIsolationHostCapability(core as never)).resolves.toEqual({
        enabled: true,
        reason: "multi-node",
      });
    });

    it("treats a probe that throws as false", async () => {
      const core = { listNodes: vi.fn().mockRejectedValue(new Error("pool down")) };
      await expect(resolveIsolationHostCapability(core as never)).resolves.toEqual({
        enabled: false,
        reason: "central-unavailable",
      });
    });

    it("treats a probe that never answers as false", async () => {
      const core = { listNodes: vi.fn().mockReturnValue(new Promise<never>(() => {})) };
      await expect(resolveIsolationHostCapability(core as never, 10)).resolves.toEqual({
        enabled: false,
        reason: "capability-probe-timeout",
      });
    });

    it("treats a capability object it cannot even read as false", async () => {
      // Not even `isInitialized` is callable: the probe must not let its own question crash a project start.
      const core = { isInitialized: () => { throw new Error("detached handle"); } };
      const decision = await resolveIsolationHostCapability(core as never, 10);
      expect(decision.enabled).toBe(false);
    });
  });
});

/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
The durable carrier cases. The board process reads `central.project_engine_start_failure` and this
process's memory is unreadable to it, so the manager must mirror every recorded failure into the
row, clear it on the first successful start AND on pause, never record `EngineAlreadyRunningError`
(positive proof another process owns this project's engine), and treat the carrier as hostile:
writing to it may never alter, delay, or reject the start path it reports.
*/
describe("ProjectEngineManager durable start-failure carrier (RUFU-1268)", () => {
  let core: CentralCore;
  let previousTimeoutEnv: string | undefined;

  const project = makeProject("proj_aaa", "Project A", "/tmp/a");

  /** Settle the fire-and-forget persist/clear microtask chains. */
  async function flushAsync(rounds = 16): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    core = createMockCentralCore([project]);
    (acquireEngineSingleton as ReturnType<typeof vi.fn>).mockReset().mockResolvedValue({
      release: vi.fn().mockResolvedValue(undefined),
      socketPath: "/tmp/test.sock",
      lockFilePath: "/tmp/test.lock",
    });
    previousTimeoutEnv = process.env.FUSION_ENGINE_START_TIMEOUT_MS;
    process.env.FUSION_ENGINE_START_TIMEOUT_MS = "10000";
    // Reset the engine double to its always-succeeds shape so ordering cannot leak a fixture.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockResolvedValue(undefined),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
  });

  afterEach(() => {
    if (previousTimeoutEnv === undefined) delete process.env.FUSION_ENGINE_START_TIMEOUT_MS;
    else process.env.FUSION_ENGINE_START_TIMEOUT_MS = previousTimeoutEnv;
    vi.useRealTimers();
  });

  it("persists a timed-out start with stage, timedOut flag, and failure count 1", async () => {
    vi.useFakeTimers();
    // Engine double whose start never settles: the deadline is the only way out.
    let resolveStart!: () => void;
    const startGate = new Promise<void>((res) => { resolveStart = res; });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockImplementation(() => startGate),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
    const manager = new ProjectEngineManager(core);

    const attempt = manager.ensureEngine("proj_aaa");
    const rejection = expect(attempt).rejects.toBeInstanceOf(EngineStartTimeoutError);
    await vi.advanceTimersByTimeAsync(10_001);
    await rejection;
    await flushAsync();

    const record = (core.recordEngineStartFailure as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(record?.[0]).toBe("proj_aaa");
    expect(record?.[1]).toMatchObject({
      stage: "runtime-start",
      timedOut: true,
      failureCount: 1,
      host: expect.any(String),
      pid: process.pid,
    });
    expect(String(record?.[1]?.message)).toContain("did not settle");
    resolveStart();
  });

  it("grows the durable failure count on each consecutive failed attempt", async () => {
    let calls = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      calls += 1;
      return {
        start: vi.fn().mockImplementation(async () => { throw new Error("transient"); }),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
    const manager = new ProjectEngineManager(core);

    await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow("transient");
    await flushAsync();
    expect((core.recordEngineStartFailure as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toMatchObject({ failureCount: 1, timedOut: false });

    await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow("transient");
    await flushAsync();
    const attempts = (core.recordEngineStartFailure as ReturnType<typeof vi.fn>).mock.calls;
    expect(attempts[1]?.[1]).toMatchObject({ failureCount: 2, timedOut: false });
  });

  it("clears the durable record when a later start succeeds", async () => {
    let calls = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      calls += 1;
      const fails = calls === 1;
      return {
        start: vi.fn().mockImplementation(async () => { if (fails) throw new Error("transient"); }),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
    const manager = new ProjectEngineManager(core);

    await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow("transient");
    await flushAsync();
    expect(core.recordEngineStartFailure).toHaveBeenCalledTimes(1);

    await manager.ensureEngine("proj_aaa");
    await flushAsync();
    expect(core.clearEngineStartFailure).toHaveBeenCalledWith("proj_aaa");
    expect(manager.getLastStartFailure("proj_aaa")).toBeUndefined();
  });

  it("clears the durable record on pause so an intentional stop never reads as an outage", async () => {
    let calls = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      calls += 1;
      const fails = calls === 1;
      return {
        start: vi.fn().mockImplementation(async () => { if (fails) throw new Error("transient"); }),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
    const manager = new ProjectEngineManager(core);

    await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow("transient");
    await flushAsync();

    await manager.pauseProject("proj_aaa");
    await flushAsync();
    expect(core.clearEngineStartFailure).toHaveBeenCalledWith("proj_aaa");
  });

  it("writes nothing for an engine already owned by another process", async () => {
    const manager = new ProjectEngineManager(core);
    (acquireEngineSingleton as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new EngineAlreadyRunningError("proj_aaa", "socket"),
    );

    await expect(manager.ensureEngine("proj_aaa")).rejects.toBeInstanceOf(EngineAlreadyRunningError);
    await flushAsync();

    expect(core.recordEngineStartFailure).not.toHaveBeenCalled();
    expect(core.clearEngineStartFailure).not.toHaveBeenCalled();
    expect(manager.getLastStartFailure("proj_aaa")).toBeUndefined();
  });

  it("leaves manager behavior identical when the carrier throws or never settles", async () => {
    // A synchronously throwing seam: the fire-and-forget chain must absorb it, and the in-memory
    // record and the rejection the caller sees must stay byte-identical to the working carrier.
    (core.recordEngineStartFailure as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("sink down");
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProjectEngine as unknown as ReturnType<typeof vi.fn>).mockImplementation(function (config: any) {
      return {
        start: vi.fn().mockImplementation(async () => { throw new Error("transient"); }),
        beginDrain: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
        shutdownRemoteTunnelForProcessExit: vi.fn().mockResolvedValue(undefined),
        getTaskStore: vi.fn().mockReturnValue({ projectId: config.projectId }),
        getWorkingDirectory: vi.fn().mockReturnValue(config.workingDirectory),
        _config: config,
      };
    });
    const manager = new ProjectEngineManager(core);
    await expect(manager.ensureEngine("proj_aaa")).rejects.toThrow("transient");
    await flushAsync();
    expect(manager.getLastStartFailure("proj_aaa")).toBeDefined();
    expect(manager.getLastStartFailure("proj_aaa")!.message).toBe("transient");

    // A never-settling seam: the same behavior, with no timer left behind blocking the test.
    vi.useFakeTimers();
    const hostileCore = createMockCentralCore([project]);
    (hostileCore.recordEngineStartFailure as ReturnType<typeof vi.fn>).mockReturnValue(new Promise(() => {}));
    const manager2 = new ProjectEngineManager(hostileCore);
    await expect(manager2.ensureEngine("proj_aaa")).rejects.toThrow("transient");
    await vi.advanceTimersByTimeAsync(0);
    expect(manager2.getLastStartFailure("proj_aaa")).toBeDefined();
  });
});
