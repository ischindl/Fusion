// @vitest-environment node

import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "../../test-request.js";
import { registerNodeRoutes } from "../register-node-routes.js";
import type { ApiRoutesContext } from "../types.js";

const { legacyCentralConstructor } = vi.hoisted(() => ({
  legacyCentralConstructor: vi.fn(function LegacyCentralCore() {
    throw new Error("node routes must use the injected central authority");
  }),
}));

vi.mock("@fusion/core", async () => {
  const actual = await vi.importActual<typeof import("@fusion/core")>("@fusion/core");
  return {
    ...actual,
    CentralCore: legacyCentralConstructor,
  };
});

function buildApp(centralCore: Record<string, unknown> | undefined) {
  const router = express.Router();
  registerNodeRoutes({
    router,
    options: centralCore ? { centralCore: centralCore as never } : {},
    rethrowAsApiError(error: unknown): never {
      throw error;
    },
  } as unknown as ApiRoutesContext);

  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    /*
    FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
    Honour ApiError.statusCode like the sibling route-test harnesses do; a hardcoded 500 would turn
    every deliberate refusal in this file into an indistinguishable server error.
    */
    res.status(error.statusCode ?? 500).json({ error: error.message });
  });

  return app;
}

function createFixture() {
  const centralCore = {
    init: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    listNodes: vi.fn(async () => [
      { id: "node_z", name: "Zulu", type: "remote", status: "online" },
      { id: "node_a", name: "Alpha", type: "local", status: "online" },
    ]),
    registerNode: vi.fn(async (input: Record<string, unknown>) => ({
      id: "node_remote",
      status: "offline",
      ...input,
    })),
  };

  return { app: buildApp(centralCore), centralCore };
}

describe("registerNodeRoutes PostgreSQL authority", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists nodes through the injected central authority", async () => {
    const { app, centralCore } = createFixture();

    const response = await request(app, "GET", "/api/nodes");

    expect(response.status).toBe(200);
    expect(response.body).toEqual([
      { id: "node_a", name: "Alpha", type: "local", status: "online" },
      { id: "node_z", name: "Zulu", type: "remote", status: "online" },
    ]);
    expect(centralCore.listNodes).toHaveBeenCalledOnce();
    expect(centralCore.init).not.toHaveBeenCalled();
    expect(centralCore.close).not.toHaveBeenCalled();
    expect(legacyCentralConstructor).not.toHaveBeenCalled();
  });

  it("registers nodes through the injected central authority", async () => {
    const { app, centralCore } = createFixture();

    const response = await request(
      app,
      "POST",
      "/api/nodes",
      JSON.stringify({
        name: "macbook-air",
        type: "remote",
        url: "https://macbook-air.example.test:4041",
        maxConcurrent: 1,
      }),
      { "Content-Type": "application/json" },
    );

    expect(response.status).toBe(201);
    expect(centralCore.registerNode).toHaveBeenCalledWith({
      name: "macbook-air",
      type: "remote",
      url: "https://macbook-air.example.test:4041",
      apiKey: undefined,
      maxConcurrent: 1,
      capabilities: undefined,
      dockerConfig: undefined,
    });
    expect(centralCore.init).not.toHaveBeenCalled();
    expect(centralCore.close).not.toHaveBeenCalled();
    expect(legacyCentralConstructor).not.toHaveBeenCalled();
  });

  // FNXC:NodeRegistry — a route-owned fallback authority (no injected centralCore) must close on
  // EVERY exit path, including when the underlying store operation throws mid-handler.
  it("closes a route-owned fallback authority when listNodes throws", async () => {
    const fallbackCentral = {
      init: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      listNodes: vi.fn(async () => {
        throw new Error("registry unavailable");
      }),
    };
    // Only the single fallback construction in this test uses the working fake; the default throwing
    // constructor is restored automatically afterward.
    legacyCentralConstructor.mockImplementationOnce(function ConstructedFallbackCentral() {
      return fallbackCentral;
    });

    const app = buildApp(undefined);

    const response = await request(app, "GET", "/api/nodes");

    expect(response.status).toBe(500);
    expect(legacyCentralConstructor).toHaveBeenCalledTimes(1);
    expect(fallbackCentral.init).toHaveBeenCalledOnce();
    expect(fallbackCentral.listNodes).toHaveBeenCalledOnce();
    expect(fallbackCentral.close).toHaveBeenCalledOnce();
  });
});

/*
FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
The per-node planning capacity parameter and the node-scoped work view. The /work route reads
per-project stores, so the store resolver is mocked at module scope; the fake answers only for the
fixture's owned project, which is exactly the shape the acceptance example needs (one project with
a node-pinned task, one mapped project without).
*/
vi.mock("../../project-store-resolver.js", () => ({
  getOrCreateProjectStore: vi.fn(async (projectId: string) => ({
    listTasks: vi.fn(async () =>
      projectId === "proj-owned"
        ? [
            { id: "T-1", title: "Pinned here", column: "in-progress", status: null, nodeId: "node_a" },
            { id: "T-2", title: "Pinned elsewhere", column: "todo", status: null, nodeId: "node_z" },
            /*
            FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
            T-3/T-4 carry NO pin — they are the node's real work via execution/planning attribution
            (the done-column shape the operator asked for). T-5 is a done card attributed to another
            node and must never enter this node's view.
            */
            { id: "T-3", title: "Executed here", column: "done", status: null, executedNodeId: "node_a" },
            { id: "T-4", title: "Planned here", column: "done", status: null, plannedNodeId: "node_a" },
            { id: "T-5", title: "Executed elsewhere", column: "done", status: null, executedNodeId: "node_z" },
          ]
        : [],
    ),
  })),
}));

describe("registerNodeRoutes planning capacity parameter (RUFU-1446)", () => {
  function createCapacityFixture() {
    const centralCore = {
      init: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      registerNode: vi.fn(async (input: Record<string, unknown>) => ({
        id: "node_remote",
        status: "offline",
        ...input,
      })),
      updateNode: vi.fn(async (id: string, updates: Record<string, unknown>) => ({
        id,
        name: "Alpha",
        type: "local",
        status: "online",
        maxConcurrent: 2,
        ...updates,
      })),
      getNode: vi.fn(async (id: string) =>
        id === "node_a"
          ? {
              id: "node_a",
              name: "Alpha",
              type: "local",
              status: "online",
              maxConcurrent: 2,
              maxPlanningConcurrency: 3,
            }
          : null,
      ),
      listProjects: vi.fn(async () => [
        { id: "proj-owned", name: "Owned Project", path: "/srv/owned", status: "active", nodeId: "node_a" },
        { id: "proj-mapped", name: "Mapped Project", path: "/srv/mapped", status: "active", nodeId: "node_z" },
        { id: "proj-unrelated", name: "Unrelated", path: "/srv/unrelated", status: "active", nodeId: "node_z" },
      ]),
      listProjectNodePathMappingsForNode: vi.fn(async (nodeId: string) =>
        nodeId === "node_a" ? [{ projectId: "proj-mapped", nodeId: "node_a", path: "/srv/mapped" }] : [],
      ),
    };
    return { app: buildApp(centralCore), centralCore };
  }

  it("refuses a non-integer maxPlanningConcurrency on create", async () => {
    const { app, centralCore } = createCapacityFixture();

    const response = await request(
      app,
      "POST",
      "/api/nodes",
      JSON.stringify({ name: "beta", type: "remote", url: "https://beta.test", maxPlanningConcurrency: 1.5 }),
      { "Content-Type": "application/json" },
    );

    expect(response.status).toBe(400);
    expect(centralCore.registerNode).not.toHaveBeenCalled();
  });

  it("passes maxPlanningConcurrency through to registerNode on create", async () => {
    const { app, centralCore } = createCapacityFixture();

    const response = await request(
      app,
      "POST",
      "/api/nodes",
      JSON.stringify({ name: "beta", type: "remote", url: "https://beta.test", maxPlanningConcurrency: 3 }),
      { "Content-Type": "application/json" },
    );

    expect(response.status).toBe(201);
    expect(centralCore.registerNode).toHaveBeenCalledWith(
      expect.objectContaining({ maxPlanningConcurrency: 3 }),
    );
  });

  it("clears maxPlanningConcurrency with null on update", async () => {
    const { app, centralCore } = createCapacityFixture();

    const response = await request(
      app,
      "PATCH",
      "/api/nodes/node_a",
      JSON.stringify({ maxPlanningConcurrency: null }),
      { "Content-Type": "application/json" },
    );

    expect(response.status).toBe(200);
    expect(centralCore.updateNode).toHaveBeenCalledWith("node_a", { maxPlanningConcurrency: null });
  });

  it("refuses a negative maxPlanningConcurrency on update", async () => {
    const { app, centralCore } = createCapacityFixture();

    const response = await request(
      app,
      "PATCH",
      "/api/nodes/node_a",
      JSON.stringify({ maxPlanningConcurrency: 0 }),
      { "Content-Type": "application/json" },
    );

    expect(response.status).toBe(400);
    expect(centralCore.updateNode).not.toHaveBeenCalled();
  });

  it("serves the node work view as owned + mapped projects with pinned, executed and planned tasks", async () => {
    const { app, centralCore } = createCapacityFixture();

    const response = await request(app, "GET", "/api/nodes/node_a/work");

    expect(response.status).toBe(200);
    expect(response.body.node).toEqual({
      id: "node_a",
      name: "Alpha",
      type: "local",
      status: "online",
      maxConcurrent: 2,
      maxPlanningConcurrency: 3,
    });
    // Owned leg first, mapped leg second; the unrelated project is excluded.
    expect(response.body.projects.map((project: { id: string; role: string }) => [project.id, project.role])).toEqual([
      ["proj-owned", "owner"],
      ["proj-mapped", "mapped"],
    ]);
    /*
    FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
    the list is pinned ∪ executed ∪ planned — T-3/T-4 join without a pin, T-2 (pinned to node_z)
    and T-5 (executed on node_z) stay out. The counts run over the whole responsible set, so the
    DONE count is exact even if the list truncates.
    */
    expect(response.body.projects[0].tasks).toEqual([
      { id: "T-1", title: "Pinned here", column: "in-progress", status: null },
      { id: "T-3", title: "Executed here", column: "done", status: null },
      { id: "T-4", title: "Planned here", column: "done", status: null },
    ]);
    expect(response.body.projects[0].columnCounts).toEqual({ "in-progress": 1, done: 2 });
    expect(response.body.projects[0].tasksTruncated).toBe(false);
    expect(centralCore.listProjectNodePathMappingsForNode).toHaveBeenCalledWith("node_a");
  });

  it("reports 404 for the work view of an unknown node", async () => {
    const { app } = createCapacityFixture();

    const response = await request(app, "GET", "/api/nodes/node_missing/work");

    expect(response.status).toBe(404);
  });
});
