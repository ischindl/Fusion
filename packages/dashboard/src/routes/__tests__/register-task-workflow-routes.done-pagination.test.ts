// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import express from "express";
import { type TaskStore } from "@fusion/core";
import { registerTaskWorkflowRoutes } from "../register-task-workflow-routes.js";
import { request } from "../../test-request.js";
import { ApiError, sendErrorResponse } from "../../api-error.js";

function buildApp(store: TaskStore, projectId = "project-a") {
  const router = express.Router();
  const noopLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  registerTaskWorkflowRoutes({
    router,
    store,
    options: {},
    runtimeLogger: noopLogger,
    planningLogger: noopLogger,
    chatLogger: noopLogger,
    getProjectIdFromRequest: () => undefined,
    getScopedStore: async () => store,
    getProjectContext: async () => ({ store, engine: undefined, projectId }),
    prioritizeProjectsForCurrentDirectory: (projects: unknown[]) => projects,
    emitRemoteRouteDiagnostic: () => {},
    emitAuthSyncAuditLog: () => {},
    parseScopeParam: () => undefined,
    resolveAutomationStore: () => ({}) as never,
    resolveRoutineStore: () => ({}) as never,
    resolveRoutineRunner: () => ({}) as never,
    registerDispose: () => {},
    dispose: () => {},
    rethrowAsApiError: (error: unknown): never => {
      throw error instanceof ApiError ? error : new ApiError(500, String(error));
    },
  } as never, {
    runtimeLogger: noopLogger,
    upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value: unknown) => typeof value === "string" ? value : undefined,
    normalizeModelSelectionPair: (provider?: string, modelId?: string) => ({ provider: provider ?? null, modelId: modelId ?? null }),
    runGitCommand: async () => "",
    trimTaskDetailActivityLog: (item: unknown) => item,
    triggerCommentWakeForAssignedAgent: async () => {},
  } as never);

  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((_req, res) => res.status(404).json({ error: "Not found" }));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const apiError = error instanceof ApiError ? error : new ApiError(500, String(error));
    sendErrorResponse(res, apiError.statusCode, apiError.message, { details: apiError.details });
  });
  return app;
}

/*
FNXC:BoardFeedCompaction 2026-10-21-22:41 (RUFU-385):
The forwarded reader contract these cases pin is `{ limit, cursor, slim: true, compactBoardFeed: true }`.
Two landed changes moved it and these expectations had not followed: RUFU-378 added `compactBoardFeed: true`
(the Done lane renders `TaskCard` identity, never a step body, so it takes the compacted row) and FN-509
deleted `sort` from the forwarded object entirely. Each expectation below is an exact object, so it fails
both when `compactBoardFeed` is missing and if a `sort` key were ever re-added — the two directions of the
same regression.
*/
describe("GET /tasks/done pagination", () => {
  it("returns the exact total with the default bounded page", async () => {
    const listCompletedTasks = vi.fn(async () => ({ tasks: [], total: 1_284, hasMore: true }));
    const response = await request(buildApp({ listCompletedTasks } as unknown as TaskStore), "GET", "/api/tasks/done");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ tasks: [], total: 1_284, hasMore: true });
    expect(listCompletedTasks).toHaveBeenCalledWith({ limit: undefined, cursor: undefined, slim: true, compactBoardFeed: true });
  });

  it("forwards pagination and rejects invalid values before reading the store", async () => {
    const listCompletedTasks = vi.fn(async () => ({ tasks: [], total: 0, hasMore: false }));
    const app = buildApp({ listCompletedTasks } as unknown as TaskStore);

    expect((await request(app, "GET", "/api/tasks/done?limit=50&cursor=opaque")).status).toBe(200);
    expect(listCompletedTasks).toHaveBeenCalledWith({ limit: 50, cursor: "opaque", slim: true, compactBoardFeed: true });
    expect((await request(app, "GET", "/api/tasks/done?limit=0")).status).toBe(400);
    expect((await request(app, "GET", "/api/tasks/done?limit=-1")).status).toBe(400);
    expect(listCompletedTasks).toHaveBeenCalledTimes(1);
  });

  /*
  FNXC:TaskQueueOrder 2026-09-17-13:51:
  FN-509 deleted the selectable Done sort together with the column "..." menu: Done is always most
  recent arrival first. This case previously asserted that `task-id-desc` was forwarded to the
  store; keeping that assertion alive would require re-adding the removed contract, so it now
  records the new truth — ANY explicit `sort` is refused before the store is read.
  */
  it("refuses any explicit server sort before reading the store", async () => {
    const listCompletedTasks = vi.fn(async () => ({ tasks: [], total: 0, hasMore: false }));
    const app = buildApp({ listCompletedTasks } as unknown as TaskStore);

    for (const sort of ["task-id-desc", "oldest", ""]) {
      expect((await request(app, "GET", `/api/tasks/done?sort=${sort}`)).status).toBe(400);
    }
    expect(listCompletedTasks).not.toHaveBeenCalled();

    expect((await request(app, "GET", "/api/tasks/done")).status).toBe(200);
    expect(listCompletedTasks).toHaveBeenCalledWith({ limit: undefined, cursor: undefined, slim: true, compactBoardFeed: true });
  });

  it("maps a malformed or scope-mismatched opaque cursor to 400", async () => {
    const listCompletedTasks = vi.fn(async () => { throw new TypeError("Invalid completed-task cursor"); });
    const response = await request(buildApp({ listCompletedTasks } as unknown as TaskStore), "GET", "/api/tasks/done?cursor=bad");
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ error: "Invalid completed-task cursor" });
  });

  /*
  FNXC:ForkedProductLine 2026-12-02-16:41 (RUFU-564):
  This case asserted 404 for `/tasks/archived`, `/tasks/:id/archive`, `/tasks/:id/unarchive` and
  `/tasks/archive-all-done`. That was the contract d3204c1eeb created when this line dropped the
  archived lane by misreading upstream's archive HARDENING (FN-9187) as an upstream removal; RUFU-564
  re-adopted the lane, so the words "removed archive endpoints" name a contract that no longer exists.
  Per the rule that a test asserting a deliberately removed contract guards nothing, this case is
  INVERTED rather than deleted: it now pins the registration invariant in the opposite direction — each
  archive path is served by its OWN store method, and the 404 catch-all still owns a path nothing
  registered. The per-endpoint request/response contracts (sort modes, lineage-waiver query, 409 with
  child ids, confirm gate, skipped list) live in
  `register-task-workflow-routes.archived-lane.test.ts`; this case deliberately does not duplicate them.
  */
  it("serves the archive endpoints from their own store methods", async () => {
    const listArchivedTasks = vi.fn(async () => ({ tasks: [], total: 0, hasMore: false }));
    const archiveTask = vi.fn(async (id: string) => ({ id, column: "archived" }));
    const unarchiveTask = vi.fn(async (id: string) => ({ id, column: "todo" }));
    const archiveAllDone = vi.fn(async () => ({ archived: ["FN-1"], skipped: [] }));
    const store = {
      listArchivedTasks,
      archiveTask,
      unarchiveTask,
      archiveAllDone,
    } as unknown as TaskStore;
    const app = buildApp(store);

    expect((await request(app, "GET", "/api/tasks/archived")).status).toBe(200);
    expect((await request(app, "POST", "/api/tasks/FN-1/archive")).status).toBe(200);
    expect((await request(app, "POST", "/api/tasks/FN-1/unarchive")).status).toBe(200);
    expect((await request(app, "POST", "/api/tasks/archive-all-done", JSON.stringify({ confirm: true }), { "Content-Type": "application/json" })).status).toBe(200);

    expect(listArchivedTasks).toHaveBeenCalledTimes(1);
    expect(archiveTask).toHaveBeenCalledTimes(1);
    expect(unarchiveTask).toHaveBeenCalledTimes(1);
    expect(archiveAllDone).toHaveBeenCalledTimes(1);

    // The 200s above are handlers answering, not a fallthrough: an unregistered path under the same
    // prefix still reaches the catch-all the harness installs.
    expect((await request(app, "GET", "/api/tasks/FN-1/not-a-registered-endpoint")).status).toBe(404);
  });
});

describe("GET /tasks/page pagination", () => {
  it("returns bounded page metadata and forwards the exclusive cursor", async () => {
    const listCurrentTasksPage = vi.fn(async () => ({ tasks: [], total: 1_000, hasMore: true, nextCursor: "next" }));
    const response = await request(buildApp({ listCurrentTasksPage } as unknown as TaskStore), "GET", "/api/tasks/page?limit=75&cursor=opaque");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ tasks: [], total: 1_000, hasMore: true, nextCursor: "next" });
    expect(listCurrentTasksPage).toHaveBeenCalledWith({ limit: 75, cursor: "opaque" });
  });

  it("forwards a trimmed search scope to the same bounded page reader", async () => {
    const listCurrentTasksPage = vi.fn(async () => ({ tasks: [], total: 0, hasMore: false, nextCursor: null }));
    const response = await request(buildApp({ listCurrentTasksPage } as unknown as TaskStore), "GET", "/api/tasks/page?limit=25&q=%20incident%20");
    expect(response.status).toBe(200);
    expect(listCurrentTasksPage).toHaveBeenCalledWith({ limit: 25, query: "incident" });
  });

  it.each(["limit=0", "limit=201", "limit=nope", "limit=1.5"])("rejects invalid input before reading the store: %s", async (query) => {
    const listCurrentTasksPage = vi.fn();
    const response = await request(buildApp({ listCurrentTasksPage } as unknown as TaskStore), "GET", `/api/tasks/page?${query}`);
    expect(response.status).toBe(400);
    expect(listCurrentTasksPage).not.toHaveBeenCalled();
  });

  it("maps a malformed cursor to 400", async () => {
    const listCurrentTasksPage = vi.fn(async () => { throw new TypeError("Invalid task list cursor"); });
    const response = await request(buildApp({ listCurrentTasksPage } as unknown as TaskStore), "GET", "/api/tasks/page?cursor=bad");
    expect(response.status).toBe(400);
  });
});
