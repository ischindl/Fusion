// @vitest-environment node

import express from "express";
import { describe, expect, it, vi } from "vitest";
import { request } from "../../test-request.js";
import { createAuthMiddleware } from "../../auth-middleware.js";
import { registerProjectRoutes } from "../register-project-routes.js";

/*
FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
The default project had NO write side from the UI: `PUT /api/projects/default` answered 404 before
this card, `isDefault` was absent from every project-list row, and `CentralCore.setDefaultProjectId`
had zero production callers — so the column the server's own readers consult was permanently empty.

These tests pin the contract the card delivers:
1. ORDER — the AUTHORITY (global settings `defaultProjectId`) is written strictly BEFORE the
   best-effort central mirror. A mirror that throws still answers 200 with `mirrorSynced: false`;
   the authority write is never rolled back and never becomes a 500.
2. DELETE clears with an explicit `null` (null-as-delete — omitting the key would be `undefined`
   and would not clear) and is idempotent when nothing was set.
3. An unknown project id answers 404 and writes nothing; a missing or non-string body answers 400
   naming the CLI equivalent; an unauthenticated PUT is a 401 and the authority write never runs.
4. `isDefault` is projected onto rows from BOTH `GET /projects` and `GET /projects/across-nodes`,
   computed from ONE settings read per request (RUFU-871's N+1 lesson).
*/

const ROWS = [
  {
    id: "proj-a",
    name: "Project A",
    path: "/p/a",
    status: "active",
    isolationMode: "in-process",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "proj-b",
    name: "Project B",
    path: "/p/b",
    status: "active",
    isolationMode: "in-process",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

function buildApp(options: {
  centralOverrides?: Record<string, unknown>;
  settingsDefaultProjectId?: string;
  settingsReadThrows?: boolean;
  updateGlobalSettings?: ReturnType<typeof vi.fn>;
  setDefaultProjectId?: ReturnType<typeof vi.fn>;
  token?: string;
} = {}) {
  const getProject = options.centralOverrides?.getProject as ReturnType<typeof vi.fn>
    ?? vi.fn(async (id: string) => ROWS.find((row) => row.id === id) ?? null);
  const setDefaultProjectId = options.setDefaultProjectId ?? vi.fn(async (_id: string | null) => undefined);
  const getSettings = vi.fn(async () => {
    if (options.settingsReadThrows) throw new Error("settings unreadable");
    return { defaultProjectId: options.settingsDefaultProjectId };
  });
  const updateGlobalSettings = options.updateGlobalSettings ?? vi.fn(async (patch: Record<string, unknown>) => patch);

  const central = {
    isInitialized: () => true,
    reconcileProjectStatuses: vi.fn(async () => undefined),
    listProjects: vi.fn(async () => ROWS),
    listNodes: vi.fn(async () => []),
    getProjectRuntimeEnabledFlags: vi.fn(async () => ({ "proj-a": true, "proj-b": true })),
    getProject,
    setDefaultProjectId,
    ...options.centralOverrides,
  };

  const router = express.Router();
  registerProjectRoutes({
    router,
    store: {
      updateGlobalSettings,
      getGlobalSettingsStore: () => ({ getSettings }),
    },
    options: {
      centralCore: central,
      engineManager: { getStore: () => null, getAllEngines: () => new Map() },
    },
    runtimeLogger: { child: () => ({ warn: vi.fn() }) },
    prioritizeProjectsForCurrentDirectory: vi.fn((projects: unknown[]) => projects),
    rethrowAsApiError: (error: unknown) => { throw error; },
  } as never);

  const app = express();
  app.use(express.json());
  if (options.token) app.use(createAuthMiddleware(options.token));
  app.use("/api", router);
  app.use((error: { statusCode?: number; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 500).json({ error: error.message });
  });
  return { app, updateGlobalSettings, setDefaultProjectId, getSettings };
}

describe("PUT /api/projects/default", () => {
  it("writes the authority BEFORE the central mirror and answers 200 with mirrorSynced true", async () => {
    const calls: string[] = [];
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => {
      calls.push(`authority:${JSON.stringify(patch)}`);
      return patch;
    });
    const setDefaultProjectId = vi.fn(async (_id: string | null) => {
      calls.push(`mirror:${String(_id)}`);
    });
    const { app } = buildApp({ updateGlobalSettings, setDefaultProjectId });

    const response = await request(app, "PUT", "/api/projects/default", JSON.stringify({ projectId: "proj-b" }), {
      "content-type": "application/json",
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, projectId: "proj-b", mirrorSynced: true, restartRequired: false });
    expect(updateGlobalSettings).toHaveBeenCalledTimes(1);
    const patch = (updateGlobalSettings as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0];
    expect(patch).toEqual({ defaultProjectId: "proj-b" });
    expect(setDefaultProjectId).toHaveBeenCalledWith("proj-b");
    // The ordering contract: authority strictly before mirror.
    expect(calls).toEqual(["authority:{\"defaultProjectId\":\"proj-b\"}", "mirror:proj-b"]);
  });

  it("passes the request actor for attribution on the authority write", async () => {
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => patch);
    const { app } = buildApp({ updateGlobalSettings });

    await request(app, "PUT", "/api/projects/default", JSON.stringify({ projectId: "proj-a" }), {
      "content-type": "application/json",
    });

    const changedBy = (updateGlobalSettings as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][1] as
      | { kind?: string; id?: string }
      | undefined;
    expect(changedBy).toBeDefined();
    expect(changedBy!.kind).toBe("api");
  });

  it("answers 200 with mirrorSynced false when the central mirror throws — no 500, no rollback", async () => {
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => patch);
    const setDefaultProjectId = vi.fn(async () => {
      throw new Error("central database unavailable");
    });
    const { app } = buildApp({ updateGlobalSettings, setDefaultProjectId });

    const response = await request(app, "PUT", "/api/projects/default", JSON.stringify({ projectId: "proj-a" }), {
      "content-type": "application/json",
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, projectId: "proj-a", mirrorSynced: false });
    // The authority write landed and was not rolled back.
    expect(updateGlobalSettings).toHaveBeenCalledWith({ defaultProjectId: "proj-a" }, expect.objectContaining({ kind: "api" }));
  });

  it("answers 404 for an unknown project id and writes nothing", async () => {
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => patch);
    const setDefaultProjectId = vi.fn(async () => undefined);
    const { app } = buildApp({ updateGlobalSettings, setDefaultProjectId });

    const response = await request(app, "PUT", "/api/projects/default", JSON.stringify({ projectId: "ghost" }), {
      "content-type": "application/json",
    });

    expect(response.status).toBe(404);
    expect(updateGlobalSettings).not.toHaveBeenCalled();
    expect(setDefaultProjectId).not.toHaveBeenCalled();
  });

  it("answers 400 naming the CLI equivalent for a missing or non-string body", async () => {
    const { app } = buildApp();

    const missing = await request(app, "PUT", "/api/projects/default", JSON.stringify({}), {
      "content-type": "application/json",
    });
    expect(missing.status).toBe(400);
    expect(String((missing.body as { error?: string }).error)).toContain("fn project set-default");

    const wrongType = await request(app, "PUT", "/api/projects/default", JSON.stringify({ projectId: 42 }), {
      "content-type": "application/json",
    });
    expect(wrongType.status).toBe(400);
  });

  /*
  FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270, RUFU-572 drift guard):
  The reserved token gets a NAMED 400, not the generic 404 an unknown id would earn: the CLI refuses
  `@default` before opening the registry (self-dereferencing default), and this route must not become
  the only door that CAN store it. Storing it would make `--project @default` resolve to itself.
  */
  it("refuses the reserved @default token with a named 400 before any read or write", async () => {
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => patch);
    const setDefaultProjectId = vi.fn(async () => undefined);
    const getProject = vi.fn(async () => null);
    const { app } = buildApp({ updateGlobalSettings, setDefaultProjectId, centralOverrides: { getProject } });

    const response = await request(app, "PUT", "/api/projects/default", JSON.stringify({ projectId: "@default" }), {
      "content-type": "application/json",
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error?: string }).error)).toContain("@default");
    // The refusal is pre-registry: no existence probe, no authority write, no mirror.
    expect(getProject).not.toHaveBeenCalled();
    expect(updateGlobalSettings).not.toHaveBeenCalled();
    expect(setDefaultProjectId).not.toHaveBeenCalled();
  });

  it("answers 401 with the middleware mounted and never invokes the authority write", async () => {
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => patch);
    const setDefaultProjectId = vi.fn(async () => undefined);
    const { app } = buildApp({ updateGlobalSettings, setDefaultProjectId, token: "daemon-token" });

    const response = await request(app, "PUT", "/api/projects/default", JSON.stringify({ projectId: "proj-a" }), {
      "content-type": "application/json",
    });

    expect(response.status).toBe(401);
    expect(updateGlobalSettings).not.toHaveBeenCalled();
    expect(setDefaultProjectId).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/projects/default", () => {
  it("clears with an explicit null (null-as-delete) and answers 204", async () => {
    const calls: string[] = [];
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => {
      calls.push(`authority:${JSON.stringify(patch)}`);
      return patch;
    });
    const setDefaultProjectId = vi.fn(async (id: string | null) => {
      calls.push(`mirror:${JSON.stringify(id)}`);
    });
    const { app } = buildApp({ updateGlobalSettings, setDefaultProjectId });

    const response = await request(app, "DELETE", "/api/projects/default");

    expect(response.status).toBe(204);
    const patch = (updateGlobalSettings as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0];
    // The key is PRESENT with null — undefined would not clear.
    expect(Object.keys(patch as object)).toEqual(["defaultProjectId"]);
    expect(patch).toEqual({ defaultProjectId: null });
    expect(setDefaultProjectId).toHaveBeenCalledWith(null);
    expect(calls).toEqual(['authority:{"defaultProjectId":null}', "mirror:null"]);
  });

  it("is idempotent when nothing was set", async () => {
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => patch);
    const { app } = buildApp({ updateGlobalSettings });

    const response = await request(app, "DELETE", "/api/projects/default");

    expect(response.status).toBe(204);
    expect(updateGlobalSettings).toHaveBeenCalledTimes(1);
  });

  it("answers 401 with the middleware mounted and writes nothing", async () => {
    const updateGlobalSettings = vi.fn(async (patch: Record<string, unknown>) => patch);
    const { app } = buildApp({ updateGlobalSettings, token: "daemon-token" });

    const response = await request(app, "DELETE", "/api/projects/default");

    expect(response.status).toBe(401);
    expect(updateGlobalSettings).not.toHaveBeenCalled();
  });
});

describe("isDefault projection on the list routes", () => {
  it("marks exactly the default row on GET /projects from ONE settings read", async () => {
    const { app, getSettings } = buildApp({ settingsDefaultProjectId: "proj-b" });

    const response = await request(app, "GET", "/api/projects");

    expect(response.status).toBe(200);
    const rows = response.body as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === "proj-b")?.isDefault).toBe(true);
    expect(rows.find((row) => row.id === "proj-a")?.isDefault).toBe(false);
    // One settings read per request, not one per row (RUFU-871's N+1 lesson).
    expect(getSettings).toHaveBeenCalledTimes(1);
  });

  it("marks exactly the default row on GET /projects/across-nodes too", async () => {
    const { app } = buildApp({ settingsDefaultProjectId: "proj-a" });

    const response = await request(app, "GET", "/api/projects/across-nodes");

    expect(response.status).toBe(200);
    const rows = response.body as Array<Record<string, unknown>>;
    expect(rows.find((row) => row.id === "proj-a")?.isDefault).toBe(true);
    expect(rows.find((row) => row.id === "proj-b")?.isDefault).toBe(false);
  });

  it("renders no badge anywhere when the stored default id is an orphan (names a deleted project)", async () => {
    const { app } = buildApp({ settingsDefaultProjectId: "deleted-project" });

    const response = await request(app, "GET", "/api/projects");

    const rows = response.body as Array<Record<string, unknown>>;
    expect(rows.every((row) => row.isDefault === false)).toBe(true);
  });

  it("degrades to no default when the settings read throws — never a 500 on the list", async () => {
    const { app } = buildApp({ settingsReadThrows: true });

    const response = await request(app, "GET", "/api/projects");

    expect(response.status).toBe(200);
    const rows = response.body as Array<Record<string, unknown>>;
    expect(rows.every((row) => row.isDefault === false)).toBe(true);
  });

  it("shows no default when nothing is set", async () => {
    const { app } = buildApp();

    const response = await request(app, "GET", "/api/projects");

    const rows = response.body as Array<Record<string, unknown>>;
    expect(rows.every((row) => row.isDefault === false)).toBe(true);
  });
});