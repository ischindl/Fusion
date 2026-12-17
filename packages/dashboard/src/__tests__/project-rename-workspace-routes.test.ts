// @vitest-environment node
/*
FNXC:WorkspaceRenameRoute 2026-12-17-15:00 (RUFU-590):
Route-surface tests for POST /api/projects/:id/rename-workspace. The service's own ladder is
covered in @fusion/core; this file pins the route's half: input validation, the refusal-code →
status mapping (400 input-shaped / 404 unknown project / 409 state conflicts), the engine
liveness probe handed to the service, and the cached-store eviction that only a COMPLETED
non-dry-run performs.
*/
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import { createApiRoutes } from "../routes.js";
import { request } from "../test-request.js";
import type { TaskStore } from "@fusion/core";

const mockCentralGetProject = vi.fn();
const mockCentralInit = vi.fn().mockResolvedValue(undefined);
const mockCentralClose = vi.fn().mockResolvedValue(undefined);
const mockRenameWorkspaceRoot = vi.fn();

vi.mock("@fusion/core", async () => {
  const actual = await vi.importActual<typeof import("@fusion/core")>("@fusion/core");
  return {
    ...actual,
    // The refusal error class stays REAL: the route maps it with instanceof.
    renameWorkspaceRoot: (...args: unknown[]) => mockRenameWorkspaceRoot(...args),
    CentralCore: vi.fn().mockImplementation(function () {
      return {
        init: mockCentralInit,
        close: mockCentralClose,
        getProject: mockCentralGetProject,
        listProjects: vi.fn().mockResolvedValue([]),
        reconcileProjectStatuses: vi.fn().mockResolvedValue(undefined),
        updateProject: vi.fn().mockResolvedValue(undefined),
        updateProjectHealth: vi.fn().mockResolvedValue(undefined),
      };
    }),
  };
});

const mockEvictProjectStore = vi.fn().mockResolvedValue(undefined);
vi.mock("../project-store-resolver.js", () => ({
  getOrCreateProjectStore: vi.fn(async () => mockProjectStore),
  evictProjectStore: (...args: unknown[]) => mockEvictProjectStore(...args),
}));

const mockProjectStore = {
  listTasks: vi.fn().mockResolvedValue([]),
  updateTaskAtomic: vi.fn(),
  mergeWorkspaceWorktreeEntry: vi.fn(),
  taskDir: vi.fn().mockReturnValue("/tmp/test/.fusion/tasks/X"),
  writeTaskJsonFile: vi.fn().mockResolvedValue(undefined),
  recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
  // Router-mount prerequisites (same class as project-pause-resume-routes.test.ts):
  getTask: vi.fn(),
  searchTasks: vi.fn().mockResolvedValue([]),
  getSettings: vi.fn().mockResolvedValue({}),
  getRootDir: vi.fn().mockReturnValue("/tmp/test"),
  getFusionDir: vi.fn().mockReturnValue("/tmp/test/.fusion"),
  getPluginStore: vi.fn().mockReturnValue({
    listPlugins: vi.fn().mockResolvedValue([]),
    getPlugin: vi.fn(),
    registerPlugin: vi.fn(),
    updatePlugin: vi.fn(),
    unregisterPlugin: vi.fn(),
  }),
  getMissionStore: vi.fn().mockReturnValue({
    listMissions: vi.fn().mockResolvedValue([]),
  }),
  getRoutineStore: vi.fn().mockReturnValue({
    listRoutines: vi.fn().mockResolvedValue([]),
  }),
  getAutomationStore: vi.fn().mockReturnValue({
    listScheduledTasks: vi.fn().mockResolvedValue([]),
  }),
};

const mockProjectData = {
  id: "proj_test",
  name: "Test Project",
  path: "/tmp/test",
  status: "active",
  isolationMode: "in-process" as const,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const mockEngineManager = {
  getEngine: vi.fn().mockReturnValue(null),
  getStore: vi.fn().mockReturnValue(null),
};

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(mockProjectStore as unknown as TaskStore, { engineManager: mockEngineManager as never }));
  return app;
}

describe("POST /api/projects/:id/rename-workspace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCentralGetProject.mockResolvedValue(mockProjectData);
    mockCentralInit.mockResolvedValue(undefined);
    mockCentralClose.mockResolvedValue(undefined);
    mockEvictProjectStore.mockResolvedValue(undefined);
    mockEngineManager.getEngine.mockReturnValue(null);
    mockEngineManager.getStore.mockReturnValue(null);
  });

  it("400 when newPath is missing", async () => {
    const res = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({}), { "content-type": "application/json" });
    expect(res.status).toBe(400);
    expect(mockRenameWorkspaceRoot).not.toHaveBeenCalled();
  });

  it("400 when newPath carries a null byte", async () => {
    const res = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({ newPath: "/tmp/bad\0path" },), { "content-type": "application/json" });
    expect(res.status).toBe(400);
    expect(mockRenameWorkspaceRoot).not.toHaveBeenCalled();
  });

  it("400 when dryRun is not a boolean", async () => {
    const res = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({ newPath: "/tmp/new", dryRun: "yes" },), { "content-type": "application/json" });
    expect(res.status).toBe(400);
  });

  it("404 for an unknown project", async () => {
    mockCentralGetProject.mockResolvedValue(null);
    const res = await request(buildApp(), "POST", "/api/projects/proj_missing/rename-workspace", JSON.stringify({ newPath: "/tmp/new" },), { "content-type": "application/json" });
    expect(res.status).toBe(404);
    expect(mockRenameWorkspaceRoot).not.toHaveBeenCalled();
  });

  it("maps an engine-running refusal to 409 with the typed code", async () => {
    const { WorkspaceRenameRefusedError } = await import("@fusion/core");
    mockRenameWorkspaceRoot.mockRejectedValue(
      new WorkspaceRenameRefusedError({ code: "engine-running", details: { projectId: "proj_test" } }),
    );
    const res = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({ newPath: "/tmp/new" },), { "content-type": "application/json" });
    expect(res.status).toBe(409);
    // The typed refusal code rides the response details; the error sentence is operator-facing.
    expect((res.body as { details?: { code?: string } }).details?.code).toBe("engine-running");
    // A refusal evicts nothing: the tree did not move.
    expect(mockEvictProjectStore).not.toHaveBeenCalled();
  });

  it("maps input-shaped refusals to 400 and state conflicts to 409", async () => {
    const { WorkspaceRenameRefusedError } = await import("@fusion/core");
    mockRenameWorkspaceRoot.mockRejectedValueOnce(new WorkspaceRenameRefusedError({ code: "new-path-missing" }));
    const first = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({ newPath: "/tmp/new" },), { "content-type": "application/json" });
    expect(first.status).toBe(400);

    mockRenameWorkspaceRoot.mockRejectedValueOnce(new WorkspaceRenameRefusedError({ code: "cross-device" }));
    const second = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({ newPath: "/tmp/new" },), { "content-type": "application/json" });
    expect(second.status).toBe(409);
  });

  it("completed renames evict the cached store before answering", async () => {
    const result = {
      projectId: "proj_test",
      mode: "moved",
      oldPath: "/tmp/test",
      newPath: "/tmp/new",
      dryRun: false,
      movedTaskCount: 3,
      rebasedPointerCount: 4,
      rebasedMappingCount: 1,
      repairedWorktreeCount: 1,
      postVerified: false,
    };
    mockRenameWorkspaceRoot.mockResolvedValue(result);

    const res = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({ newPath: "/tmp/new" },), { "content-type": "application/json" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject(result);
    expect(mockEvictProjectStore).toHaveBeenCalledWith("proj_test");

    // The service received the store host and a liveness probe backed by the engine manager.
    const [centralArg, input] = mockRenameWorkspaceRoot.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(centralArg).toBeDefined();
    expect(input.projectId).toBe("proj_test");
    expect(input.newPath).toBe("/tmp/new");
    const probe = input.probeEngine as () => Promise<boolean>;
    expect(typeof probe).toBe("function");
    expect(await probe()).toBe(false);
    mockEngineManager.getEngine.mockReturnValue({ id: "engine-1" });
    expect(await probe()).toBe(true);
  });

  it("dry-run never evicts the cached store", async () => {
    mockRenameWorkspaceRoot.mockResolvedValue({
      projectId: "proj_test",
      mode: "moved",
      oldPath: "/tmp/test",
      newPath: "/tmp/new",
      dryRun: true,
      movedTaskCount: 3,
      rebasedPointerCount: 4,
      rebasedMappingCount: 1,
      repairedWorktreeCount: 1,
      postVerified: false,
    });

    const res = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({ newPath: "/tmp/new", dryRun: true },), { "content-type": "application/json" });
    expect(res.status).toBe(200);
    expect(res.body.dryRun).toBe(true);
    expect(mockEvictProjectStore).not.toHaveBeenCalled();
    const [, input] = mockRenameWorkspaceRoot.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(input.dryRun).toBe(true);
  });

  it("reconcile mode is forwarded verbatim", async () => {
    mockRenameWorkspaceRoot.mockResolvedValue({
      projectId: "proj_test",
      mode: "reconciled",
      oldPath: "/tmp/test",
      newPath: "/tmp/new",
      dryRun: false,
      movedTaskCount: 0,
      rebasedPointerCount: 0,
      rebasedMappingCount: 0,
      repairedWorktreeCount: 0,
      postVerified: false,
    });

    const res = await request(buildApp(), "POST", "/api/projects/proj_test/rename-workspace", JSON.stringify({ newPath: "/tmp/new", reconcileExistingRoot: true },), { "content-type": "application/json" });
    expect(res.status).toBe(200);
    const [, input] = mockRenameWorkspaceRoot.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(input.reconcileExistingRoot).toBe(true);
  });
});