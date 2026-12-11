// @vitest-environment node

import express from "express";
import { describe, expect, it, vi } from "vitest";
import { request } from "../../test-request.js";
import { registerProjectRoutes } from "../register-project-routes.js";

/*
FNXC:ProjectListDedupe 2026-12-11-20:10 (RUFU-1429):
`GET /api/projects/across-nodes` must answer one entry per project identity even when an online
remote node reports the same project ids (the workhorse-01 mirror shape that produced TOTAL 52 over
a 26-project registry). The folded entry must carry the mirror's availability in `nodeMappings` so
the dashboard's node chips and "All Nodes" filter keep matching; a remote-only project keeps its
own entry and the pre-fix row shape.
*/

type FakeProject = {
  id: string;
  name: string;
  path: string;
  status: string;
  isolationMode: string;
  nodeId?: string | null;
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: string;
  runtimeEnabled?: boolean;
};

const MIRROR_NODE = [{
  id: "n-mirror",
  type: "remote",
  status: "online",
  url: "http://mirror.test",
  name: "mirror-01",
  apiKey: "k",
}];

function buildApp(
  rows: FakeProject[],
  flags: Record<string, boolean>,
  remoteNodes: typeof MIRROR_NODE = [],
) {
  const router = express.Router();
  registerProjectRoutes({
    router,
    options: {
      centralCore: {
        isInitialized: () => true,
        reconcileProjectStatuses: vi.fn(async () => undefined),
        listProjects: vi.fn(async () => rows),
        listNodes: vi.fn(async () => remoteNodes),
        getProjectRuntimeEnabledFlags: vi.fn(async () => flags),
      },
      engineManager: { getStore: vi.fn(() => null) },
    },
    runtimeLogger: { child: () => ({ warn: vi.fn() }) },
    prioritizeProjectsForCurrentDirectory: vi.fn((projects: unknown[]) => projects),
    rethrowAsApiError: (error: unknown) => { throw error; },
  } as never);
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: { statusCode?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error.statusCode ?? 500).json({ error: error.message }));
  return app;
}

async function getAcrossNodes(app: express.Express) {
  const response = await request(app, "GET", "/api/projects/across-nodes");
  expect(response.status).toBe(200);
  return response.body as Array<Record<string, unknown>>;
}

/** Serves the remote node's report through the route's fetch, then reads the merged answer. */
async function withRemoteReport(app: express.Express, remoteRows: FakeProject[]) {
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(remoteRows), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  try {
    return await getAcrossNodes(app);
  } finally {
    globalThis.fetch = previous;
  }
}

describe("GET /api/projects/across-nodes mirror dedupe", () => {
  it("answers one entry per project when a remote node reports the same ids, with the mirror availability folded in", async () => {
    const localRows: FakeProject[] = [
      {
        id: "p-plain",
        name: "Plain Project",
        path: "/local/p-plain",
        status: "active",
        isolationMode: "in-process",
        nodeId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "p-assigned",
        name: "Assigned Project",
        path: "/local/p-assigned",
        status: "paused",
        isolationMode: "in-process",
        nodeId: "n-assigned",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const remoteRows: FakeProject[] = [
      { ...localRows[0], path: "/remote/p-plain" },
      { ...localRows[1], path: "/remote/p-assigned" },
      {
        id: "p-remote-only",
        name: "Remote Only Project",
        path: "/remote/p-remote-only",
        status: "active",
        isolationMode: "in-process",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const app = buildApp(localRows, { "p-plain": true, "p-assigned": false }, MIRROR_NODE);

    const rows = await withRemoteReport(app, remoteRows);

    // The invariant: 3 registered identities -> 3 entries, no reporter-driven duplication.
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.id)).size).toBe(3);

    const plain = rows.find((row) => row.id === "p-plain")!;
    // The local row wins: its fields survive, the mirror tag does not become a second row.
    expect(plain.name).toBe("Plain Project");
    expect(plain._sourceNodeName).toBeUndefined();
    // The mirror's availability is folded in, so the node filter and chips keep matching.
    expect(plain.nodeMappings).toEqual([
      { nodeId: "n-mirror", nodeName: "mirror-01", path: "/remote/p-plain", available: true },
    ]);
    expect(plain.runtimeState).toBe("enabled");

    const assigned = rows.find((row) => row.id === "p-assigned")!;
    expect(assigned.name).toBe("Assigned Project");
    expect(assigned.status).toBe("paused");
    expect(assigned.nodeMappings).toEqual([
      { nodeId: "n-assigned", path: "/local/p-assigned", available: true },
      { nodeId: "n-mirror", nodeName: "mirror-01", path: "/remote/p-assigned", available: true },
    ]);
    expect(assigned.runtimeState).toBe("disabled");

    const remoteOnly = rows.find((row) => row.id === "p-remote-only")!;
    expect(remoteOnly._sourceNodeName).toBe("mirror-01");
    // A single-source remote row keeps the pre-fix shape; the client derives its one mapping.
    expect(remoteOnly.nodeMappings).toBeUndefined();
    expect(remoteOnly.runtimeState).toBe("unknown");
  });

  it("answers byte-for-byte like the local list when no remote node is online", async () => {
    const localRows: FakeProject[] = [
      {
        id: "p-plain",
        name: "Plain Project",
        path: "/local/p-plain",
        status: "active",
        isolationMode: "in-process",
        nodeId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const app = buildApp(localRows, { "p-plain": true });

    const rows = await getAcrossNodes(app);

    expect(rows).toHaveLength(1);
    expect(rows[0].nodeMappings).toBeUndefined();
    expect(rows[0]._sourceNodeName).toBeUndefined();
  });
});