// @vitest-environment node

/*
FNXC:CrossRepoProvisioning 2026-09-05-00:55:
STAS-286. `targetRepository` is the one field whose value decides which repository
a card's lane is provisioned in, so the HTTP boundary has to refuse a declaration
the engine would only be able to fail on later: provisioning rejects a relative or
`~`-prefixed path outright. These clauses pin both halves — an absolute declaration
must reach the store verbatim, and a path the engine cannot use must be refused at
the route instead of being stored and discovered at acquisition time.
*/

import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Column, Task, TaskStore } from "@fusion/core";
import { registerTaskWorkflowRoutes } from "../routes/register-task-workflow-routes.js";
import { request as performRequest } from "../test-request.js";
import { ApiError, sendErrorResponse } from "../api-error.js";

function mkTask(overrides: Partial<Task> & { id: string; description: string; column: Column }): Task {
  const now = new Date().toISOString();
  return {
    id: overrides.id,
    description: overrides.description,
    column: overrides.column,
    dependencies: [],
    createdAt: now,
    updatedAt: now,
    size: "M",
    subtasks: [],
    log: [],
    tags: [],
    blockedBy: [],
    source: { sourceType: "api" },
    ...overrides,
  } as Task;
}

function buildApp(seed: Task[] = []) {
  const tasks = [...seed];
  const runtimeLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const store: Partial<TaskStore> = {
    searchTasks: vi.fn().mockResolvedValue(tasks),
    listTasks: vi.fn().mockResolvedValue(tasks),
    getTask: vi.fn().mockImplementation(async (id: string) => tasks.find((task) => task.id === id) ?? null),
    findRecentTasksByContentFingerprint: vi.fn().mockResolvedValue([]),
    getSettingsFast: vi.fn().mockResolvedValue({ autoSummarizeTitles: false }),
    createTask: vi.fn().mockImplementation(async (input: any) => {
      const created = mkTask({
        id: `FN-${tasks.length + 100}`,
        title: input.title,
        description: input.description,
        column: "todo",
        ...(input.targetRepository ? { targetRepository: input.targetRepository } : {}),
      });
      tasks.push(created);
      return created;
    }),
    updateTask: vi.fn().mockImplementation(async (id: string, patch: any) => {
      const index = tasks.findIndex((task) => task.id === id);
      const updated = { ...tasks[index], ...patch, updatedAt: new Date().toISOString() } as Task;
      tasks[index] = updated;
      return updated;
    }),
    recordActivity: vi.fn().mockResolvedValue(undefined),
  };

  const router = express.Router();
  registerTaskWorkflowRoutes({
    router,
    store: store as TaskStore,
    options: {},
    runtimeLogger: runtimeLogger as never,
    planningLogger: runtimeLogger as never,
    chatLogger: runtimeLogger as never,
    getProjectIdFromRequest: () => undefined,
    getScopedStore: async () => store as TaskStore,
    getProjectContext: async () => ({ store: store as TaskStore, engine: undefined, projectId: "p-1" }),
    prioritizeProjectsForCurrentDirectory: (projects) => projects,
    emitRemoteRouteDiagnostic: () => {},
    emitAuthSyncAuditLog: () => {},
    parseScopeParam: () => undefined,
    resolveAutomationStore: () => ({}) as never,
    resolveRoutineStore: () => ({}) as never,
    resolveRoutineRunner: () => ({}) as never,
    registerDispose: () => {},
    dispose: () => {},
    rethrowAsApiError: (error: unknown): never => {
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, error instanceof Error ? error.message : "Internal server error");
    },
  }, {
    runtimeLogger: { error: vi.fn(), warn: runtimeLogger.warn },
    upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value) => (typeof value === "string" ? value : undefined),
    normalizeModelSelectionPair: (provider, modelId) => ({ provider: provider ?? null, modelId: modelId ?? null }),
    runGitCommand: async () => "",
    trimTaskDetailActivityLog: (task) => task,
    triggerCommentWakeForAssignedAgent: async () => {},
  });

  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof ApiError) {
      sendErrorResponse(res, error.statusCode, error.message, { details: error.details });
      return;
    }
    sendErrorResponse(res, 500, error instanceof Error ? error.message : "Internal server error");
  });

  return { app, store, tasks };
}

const json = { "content-type": "application/json" };
/* The in-memory harness answers with raw bytes, not superagent's `text`. */
const textOf = (response: { bodyBuffer: Buffer }) => response.bodyBuffer.toString("utf-8");
const post = (app: express.Express, body: unknown) =>
  performRequest(app, "POST", "/api/tasks", JSON.stringify(body), json);
const patch = (app: express.Express, id: string, body: unknown) =>
  performRequest(app, "PATCH", `/api/tasks/${id}`, JSON.stringify(body), json);

afterEach(() => vi.restoreAllMocks());

describe("POST /api/tasks accepts a targetRepository declaration only when it can be provisioned", () => {
  it("carries an absolute declaration through to the store verbatim", async () => {
    const { app, store } = buildApp();

    const response = await post(app, { description: "Work inside the engine repo", targetRepository: "/srv/repos/engine" });

    expect(response.status).toBe(201);
    expect(store.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ targetRepository: "/srv/repos/engine" }),
      expect.anything(),
    );
  });

  it.each([
    ["a relative path", "packages/engine"],
    ["a home-relative path", "~/repos/engine"],
    ["a parent-relative path", "../sibling-repo"],
  ])("refuses %s with 400 and stores nothing", async (_label, declared) => {
    const { app, store, tasks } = buildApp();

    const response = await post(app, { description: "Cross-repo card", targetRepository: declared });

    expect(response.status).toBe(400);
    expect(textOf(response)).toContain("absolute");
    expect(store.createTask).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(0);
  });

  it("leaves the field alone when the caller does not declare one (byte-identical no-op)", async () => {
    const { app, store } = buildApp();

    const response = await post(app, { description: "Ordinary card" });

    expect(response.status).toBe(201);
    const input = (store.createTask as any).mock.calls[0]?.[0];
    expect(input).not.toHaveProperty("targetRepository");
  });
});

describe("PATCH /api/tasks/:id treats the declaration as operator-authored policy", () => {
  function seeded() {
    const plain = mkTask({ id: "FN-7", description: "Plain card", column: "todo" });
    const declared = mkTask({ id: "FN-8", description: "Cross-repo card", column: "todo", targetRepository: "/srv/repos/engine" });
    return buildApp([plain, declared]);
  }

  it("writes an absolute declaration", async () => {
    const { app, tasks } = seeded();

    const response = await patch(app, "FN-7", { targetRepository: "/srv/repos/other" });

    expect(response.status).toBe(200);
    expect(tasks.find((task) => task.id === "FN-7")?.targetRepository).toBe("/srv/repos/other");
  });

  it("clears the declaration when handed null", async () => {
    const { app, tasks } = seeded();

    const response = await patch(app, "FN-8", { targetRepository: null });

    expect(response.status).toBe(200);
    expect(tasks.find((task) => task.id === "FN-8")?.targetRepository ?? null).toBeNull();
  });

  it("refuses an unusable path and leaves the stored declaration untouched", async () => {
    const { app, tasks } = seeded();

    const response = await patch(app, "FN-8", { targetRepository: "relative/path" });

    expect(response.status).toBe(400);
    expect(tasks.find((task) => task.id === "FN-8")?.targetRepository).toBe("/srv/repos/engine");
  });

  it("surfaces the declaration on the task read the scheduler and dashboard consume", async () => {
    const { app } = seeded();

    const response = await performRequest(app, "GET", "/api/tasks/FN-8");

    expect(response.status).toBe(200);
    expect(JSON.parse(textOf(response)).targetRepository).toBe("/srv/repos/engine");
  });
});
