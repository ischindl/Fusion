// @vitest-environment node
/*
FNXC:ForkedProductLine 2026-12-02-07:19 (RUFU-564): the HTTP boundary of the archived lane, re-adopted
after this line deleted it by misreading upstream's archive HARDENING (FN-9187) as a removal.

What the routes may and may not decide:
- `/tasks/archived` is a pass-through over `listArchivedTasks` (selection, sort, and the hasMore answer
  belong to the store), and it must be reached BEFORE `/tasks/:id`, or the literal word "archived" is
  treated as a task id and the lane receives a 404 or a single-task body.
- an unknown `sort` is refused and the store is never called: a route that quietly defaulted would
  silently change which page an operator is looking at.
- archive forwards `{ cleanup: true }` always. `cleanup` is what moves the card OUT of its live lane,
  and a lane move is the mechanism the board uses to count and to wake — a card stamped archived while
  still resident in `done` would be counted twice.
- the lineage-parent refusal is a 409 that carries the child ids, because the client's only correct
  follow-up (the store's own explicit lineage-removal option) needs to name them.
- bulk archive requires an explicit `confirm: true` BEFORE the project context is even resolved, and a
  sweep that skipped cards reports its skips rather than hiding them.
*/
import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { TaskStore } from "@fusion/core";
import { registerTaskWorkflowRoutes } from "../register-task-workflow-routes.js";
import { request } from "../../test-request.js";
import { ApiError, sendErrorResponse } from "../../api-error.js";

function buildApp(store: TaskStore) {
  const router = express.Router();
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  registerTaskWorkflowRoutes({
    router,
    store,
    options: {},
    runtimeLogger: logger,
    planningLogger: logger,
    chatLogger: logger,
    getProjectIdFromRequest: () => undefined,
    getScopedStore: async () => store,
    getProjectContext: async () => ({ store, engine: undefined, projectId: "project-a" }),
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
    runtimeLogger: logger,
    upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value: unknown) => (typeof value === "string" ? value : undefined),
    normalizeModelSelectionPair: (provider?: string, modelId?: string) => ({ provider: provider ?? null, modelId: modelId ?? null }),
    runGitCommand: async () => "",
    trimTaskDetailActivityLog: (item: unknown) => item,
    triggerCommentWakeForAssignedAgent: async () => {},
  } as never);

  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const apiError = error instanceof ApiError ? error : new ApiError(500, String(error));
    sendErrorResponse(res, apiError.statusCode, apiError.message, { details: apiError.details });
  });
  return app;
}

describe("archived lane routes", () => {
  it("answers /tasks/archived from the dedicated read, not from /tasks/:id", async () => {
    const listArchivedTasks = vi.fn(async () => ({ tasks: [{ id: "FN-9" }], total: 1, hasMore: false }));
    const getTask = vi.fn(async () => {
      throw new Error("the literal lane name must never be resolved as a task id");
    });
    const response = await request(buildApp({ listArchivedTasks, getTask } as unknown as TaskStore), "GET", "/api/tasks/archived?limit=20");

    expect(response.status).toBe(200);
    expect(getTask).not.toHaveBeenCalled();
    expect((response.body as { tasks: unknown[] }).tasks).toEqual([{ id: "FN-9" }]);
    expect(listArchivedTasks).toHaveBeenCalledWith({ limit: 20, offset: undefined, slim: true, sort: "completion-date-desc" });
  });

  it("forwards an offset and the numeric id order the client chose", async () => {
    const listArchivedTasks = vi.fn(async () => ({ tasks: [], total: 0, hasMore: false }));
    const response = await request(buildApp({ listArchivedTasks } as unknown as TaskStore), "GET", "/api/tasks/archived?limit=20&offset=40&sort=task-id-desc");

    expect(response.status).toBe(200);
    expect(listArchivedTasks).toHaveBeenCalledWith({ limit: 20, offset: 40, slim: true, sort: "task-id-desc" });
  });

  it("refuses an unknown sort mode without touching the store", async () => {
    const listArchivedTasks = vi.fn(async () => ({ tasks: [], total: 0, hasMore: false }));
    const response = await request(buildApp({ listArchivedTasks } as unknown as TaskStore), "GET", "/api/tasks/archived?sort=id-asc");

    // The refusal must name the modes it accepts, and the read must not run with a quietly-defaulted order.
    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("task-id-desc");
    expect(listArchivedTasks).not.toHaveBeenCalled();
  });

  it("archives with the lane-cleanup move and no lineage waiver by default", async () => {
    const archiveTask = vi.fn(async () => ({ id: "FN-1", archivedAt: "2026-12-01T10:00:00.000Z" }));
    const response = await request(buildApp({ archiveTask } as unknown as TaskStore), "POST", "/api/tasks/FN-1/archive");

    expect(response.status).toBe(200);
    expect(archiveTask).toHaveBeenCalledWith("FN-1", { cleanup: true, removeLineageReferences: false });
  });

  it("passes the explicit lineage-removal option only when the caller asked for it", async () => {
    const archiveTask = vi.fn(async () => ({ id: "FN-2", archivedAt: "2026-12-01T10:00:00.000Z" }));
    const response = await request(buildApp({ archiveTask } as unknown as TaskStore), "POST", "/api/tasks/FN-2/archive?removeLineageReferences=1");

    expect(response.status).toBe(200);
    expect(archiveTask).toHaveBeenCalledWith("FN-2", { cleanup: true, removeLineageReferences: true });
  });

  it("reports a lineage-parent refusal as a 409 that carries the child ids", async () => {
    class LineageError extends Error {
      readonly name = "TaskHasLineageChildrenError";
      readonly childIds = ["FN-20", "FN-21"];
      constructor() {
        super("Task has lineage children");
      }
    }
    const archiveTask = vi.fn(async () => {
      throw new LineageError();
    });
    const response = await request(buildApp({ archiveTask } as unknown as TaskStore), "POST", "/api/tasks/FN-3/archive");

    // The client's only correct follow-up is the explicit option, and it needs the ids to retry with.
    expect(response.status).toBe(409);
    expect(JSON.stringify(response.body)).toContain("FN-20");
  });

  it("un-archives by handing the store the card id and nothing else", async () => {
    const unarchiveTask = vi.fn(async () => ({ id: "FN-4", archivedAt: null, column: "in-progress" }));
    const response = await request(buildApp({ unarchiveTask } as unknown as TaskStore), "POST", "/api/tasks/FN-4/unarchive");

    // The return lane is resolved from the card's own history; a caller-chosen destination would let a
    // request pin a card into a lane its workflow may not own.
    expect(response.status).toBe(200);
    expect(unarchiveTask).toHaveBeenCalledWith("FN-4");
    expect((response.body as { column: string }).column).toBe("in-progress");
  });

  it("refuses to archive every done card until the caller confirms", async () => {
    const archiveAllDone = vi.fn(async () => ({ archived: [], skipped: [] }));
    const response = await request(buildApp({ archiveAllDone } as unknown as TaskStore), "POST", "/api/tasks/archive-all-done", JSON.stringify({}), { "content-type": "application/json" });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toContain("confirm");
    expect(archiveAllDone).not.toHaveBeenCalled();
  });

  it("returns the skipped cards of a confirmed sweep instead of reporting a partial sweep as complete", async () => {
    const archiveAllDone = vi.fn(async () => ({
      archived: [{ id: "FN-5" }],
      skipped: [{ id: "FN-6", reason: "lineage-parent" }],
    }));
    const response = await request(
      buildApp({ archiveAllDone } as unknown as TaskStore),
      "POST",
      "/api/tasks/archive-all-done",
      JSON.stringify({ confirm: true }),
      { "content-type": "application/json" },
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      archived: [{ id: "FN-5" }],
      skipped: [{ id: "FN-6", reason: "lineage-parent" }],
    });
  });
});
