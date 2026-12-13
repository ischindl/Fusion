// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { Task, TaskStore } from "@fusion/core";
import { ApiError, sendErrorResponse } from "../api-error.js";
import { registerTaskWorkflowRoutes } from "../routes/register-task-workflow-routes.js";
import { request as performRequest } from "../test-request.js";

function makeTask(id: string, patch: Partial<Task> = {}): Task {
  return { id, title: id, description: id, column: "todo", dependencies: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...patch } as Task;
}

function buildApp(tasks: Task[], extraStore: Record<string, unknown> = {}) {
  const store = {
    getTask: async (id: string) => tasks.find((task) => task.id === id),
    getTaskDetail: async (id: string) => tasks.find((task) => task.id === id),
    getSettings: async () => ({}),
    parseFileScopeFromPrompt: async (id: string) => id === "FN-2" ? ["src/*"] : ["src/a.ts"],
    /*
    FNXC:OverlapReleaseClause 2026-12-13-09:25 (RUFU-1118):
    The refusal-to-409 fold in the route turns a non-dryRun refusal into ApiError(409, result.message)
    verbatim, so the named release clause reaches the HTTP body only through that message string. The
    POST cases below inject a store whose repair result carries a clause so the fold is exercised at
    the HTTP level instead of being assumed from the store unit tests.
    */
    ...extraStore,
  } as unknown as TaskStore;
  const logger = { warn: vi.fn(), error: vi.fn(), log: vi.fn() };
  const router = express.Router();
  registerTaskWorkflowRoutes({
    router, store, options: {}, runtimeLogger: logger as never, planningLogger: logger as never, chatLogger: logger as never,
    getProjectIdFromRequest: () => undefined, getScopedStore: async () => store,
    getProjectContext: async () => ({ store, engine: undefined as never, projectId: "p-1" }),
    prioritizeProjectsForCurrentDirectory: (projects: unknown) => projects, emitRemoteRouteDiagnostic: () => {}, emitAuthSyncAuditLog: () => {}, parseScopeParam: () => undefined,
    resolveAutomationStore: () => ({}) as never, resolveRoutineStore: () => ({}) as never, resolveRoutineRunner: () => ({}) as never,
    registerDispose: () => {}, dispose: () => {}, rethrowAsApiError: (error: unknown): never => { throw error; },
  } as never, {
    runtimeLogger: logger, upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() }, taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value: unknown) => typeof value === "string" ? value : undefined,
    normalizeModelSelectionPair: (provider: string | null, modelId: string | null) => ({ provider: provider ?? null, modelId: modelId ?? null }),
    runGitCommand: async () => "", isGitRepo: async () => true, resolveIntegrationBranch: async () => "main", trimTaskDetailActivityLog: (task: unknown) => task,
    triggerCommentWakeForAssignedAgent: async () => {}, resolveSelfHealingManager: () => undefined,
  } as never);
  // FNXC:OverlapReleaseClause 2026-12-13-09:25 (RUFU-1118): JSON body parsing is required so the
  // POST cases below deliver dryRun bodies the way the real server does (express.json before the router).
  const app = express(); app.use(express.json()); app.use("/api", router); app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = error instanceof ApiError ? error.statusCode : 500;
    sendErrorResponse(res, status, error instanceof Error ? error.message : "Internal server error");
  });
  return app;
}

describe("GET /tasks/:id/overlap-blocker", () => {
  it("returns matching paths and scope counts", async () => {
    const app = buildApp([makeTask("FN-1", { overlapBlockedBy: "FN-2" }), makeTask("FN-2", { column: "in-progress" })]);
    const response = await performRequest(app, "GET", "/api/tasks/FN-1/overlap-blocker");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ taskScopeCount: 1, blockerScopeCount: 1, overlaps: [{ path: "src/a.ts", blockerPath: "src/*" }] });
  });

  it("reports no blocker without failing", async () => {
    const response = await performRequest(buildApp([makeTask("FN-1")]), "GET", "/api/tasks/FN-1/overlap-blocker");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ reason: "no-overlap-blocker", overlaps: [] });
  });

  it("returns 404 for unknown tasks", async () => {
    const response = await performRequest(buildApp([]), "GET", "/api/tasks/FN-missing/overlap-blocker");
    expect(response.status).toBe(404);
  });
});

/*
FNXC:OverlapReleaseClause 2026-12-13-09:25 (RUFU-1118):
The route folds every non-dryRun refusal into ApiError(409, result.message) verbatim, so the
machine-readable releaseRefusalClause must also be readable from the HTTP body through the message.
These cases pin that fold: a withheld release still answers 409, and the body names the clause.
*/
describe("POST /tasks/:id/repair-overlap-blocker", () => {
  function refusalResult(overrides: Record<string, unknown> = {}) {
    return {
      taskId: "FN-1",
      dryRun: false,
      repaired: false,
      statusCleared: false,
      previousOverlapBlockedBy: "FN-2",
      currentOverlapBlockedBy: "FN-2",
      reason: "scopes-still-overlap",
      releaseRefusalClause: "not-paused",
      message: "Task FN-2 still overlaps FN-1; speculative release withheld: not-paused",
      task: makeTask("FN-1"),
      ...overrides,
    };
  }

  it("answers a refused release with 409 whose body names the refusal clause", async () => {
    const repairOverlapBlocker = vi.fn(async () => refusalResult());
    const app = buildApp([makeTask("FN-1"), makeTask("FN-2", { column: "in-progress" })], { repairOverlapBlocker });
    const response = await performRequest(app, "POST", "/api/tasks/FN-1/repair-overlap-blocker", JSON.stringify({ dryRun: false }), { "content-type": "application/json" });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: expect.stringContaining("not-paused") });
    expect(repairOverlapBlocker).toHaveBeenCalledWith("FN-1", { dryRun: false });
  });

  it("returns the dryRun verdict as 200 without folding it into an error", async () => {
    const repairOverlapBlocker = vi.fn(async () => refusalResult({ dryRun: true }));
    const app = buildApp([makeTask("FN-1"), makeTask("FN-2", { column: "in-progress" })], { repairOverlapBlocker });
    const response = await performRequest(app, "POST", "/api/tasks/FN-1/repair-overlap-blocker", JSON.stringify({ dryRun: true }), { "content-type": "application/json" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ reason: "scopes-still-overlap", releaseRefusalClause: "not-paused", dryRun: true });
  });

  it("answers a successful release with 200 and the repaired result", async () => {
    const repairOverlapBlocker = vi.fn(async () => refusalResult({
      repaired: true,
      reason: "released-speculative-lease",
      releaseRefusalClause: undefined,
      releaseReceiptCommitted: true,
      message: "Task FN-2 has a paused claim with no implementation work that would be safely released",
    }));
    const app = buildApp([makeTask("FN-1"), makeTask("FN-2", { column: "in-progress" })], { repairOverlapBlocker });
    const response = await performRequest(app, "POST", "/api/tasks/FN-1/repair-overlap-blocker", JSON.stringify({}), { "content-type": "application/json" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ repaired: true, reason: "released-speculative-lease" });
  });
});
