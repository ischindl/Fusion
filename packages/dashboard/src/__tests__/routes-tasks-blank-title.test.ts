// @vitest-environment node

/*
FNXC:TaskTitleCreationFloor 2026-11-25-16:20 (RUFU-864):
The HTTP edge of RULING A. A create body whose `title` carries no text is a malformed request and must
answer 400 in the same sentence the CLI and the agent tools use; an ABSENT `title` is legal and is left
to the store's create floor. Before this arm the store's own create refusal surfaced as a 500, which
names no field, and a client that sent `title: ""` could not tell which key it got wrong.

The two cases are kept together on purpose: they are the two halves of one decision, and a change that
silently converts one into the other (refusing an absent title, or accepting a blank one) breaks
identifiability from the other end of the board.
*/

import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Column, Task, TaskStore } from "@fusion/core";
import { ApiError, sendErrorResponse } from "../api-error.js";
import * as taskWorkflowRoutes from "../routes/register-task-workflow-routes.js";
import { request as performRequest } from "../test-request.js";

const fingerprintCreateLocksForTests = (taskWorkflowRoutes as {
  __fingerprintCreateLocksForTests?: Map<string, Promise<unknown>>;
}).__fingerprintCreateLocksForTests;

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

function buildApp() {
  const tasks: Task[] = [];
  const runtimeLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const store: Partial<TaskStore> = {
    searchTasks: vi.fn().mockResolvedValue(tasks),
    getSettingsFast: vi.fn().mockResolvedValue({ autoSummarizeTitles: false }),
    getSettings: vi.fn().mockResolvedValue({ autoSummarizeTitles: false }),
    getGlobalSettingsStore: vi.fn().mockReturnValue({ getSettings: vi.fn().mockResolvedValue({}) }),
    resolveOriginWorkflowOverrideId: vi.fn().mockResolvedValue(undefined),
    findRecentTasksByContentFingerprint: vi.fn().mockResolvedValue([]),
    createTask: vi.fn().mockImplementation(async (input: { title?: string; description: string }) => {
      const now = new Date().toISOString();
      // This fake mirrors the real create seam's contract: no `title` key means the seam derives one,
      // so it is written here as a name, never as an empty string.
      const task = mkTask({
        id: `FN-${tasks.length + 100}`,
        title: input.title ?? "Named by the create seam",
        description: input.description,
        column: "todo",
        createdAt: now,
        updatedAt: now,
      });
      tasks.push(task);
      return task;
    }),
    updateTask: vi.fn().mockImplementation(async (id: string) => tasks.find((task) => task.id === id) ?? null),
    recordActivity: vi.fn().mockResolvedValue(undefined),
  };

  const router = express.Router();
  taskWorkflowRoutes.registerTaskWorkflowRoutes(
    {
      router,
      store: store as TaskStore,
      options: {},
      runtimeLogger: runtimeLogger as never,
      planningLogger: runtimeLogger as never,
      chatLogger: runtimeLogger as never,
      getProjectIdFromRequest: () => undefined,
      getScopedStore: async () => store as TaskStore,
      getProjectContext: async () => ({ store: store as TaskStore, engine: undefined, projectId: "p-1" }),
      prioritizeProjectsForCurrentDirectory: (projects: unknown) => projects,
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
    },
    {
      runtimeLogger: { error: vi.fn(), warn: runtimeLogger.warn },
      upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
      taskDetailActivityLogLimit: 100,
      validateOptionalModelField: (value: unknown) => (typeof value === "string" ? value : undefined),
      normalizeModelSelectionPair: (provider: unknown, modelId: unknown) => ({ provider: provider ?? null, modelId: modelId ?? null }),
      runGitCommand: async () => "",
      trimTaskDetailActivityLog: (task: Task) => task,
      triggerCommentWakeForAssignedAgent: async () => {},
    } as never,
  );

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

async function post(app: express.Express, body: unknown) {
  return performRequest(app, "POST", "/api/tasks", JSON.stringify(body), { "content-type": "application/json" });
}

describe("POST /api/tasks title edge", () => {
  beforeEach(() => fingerprintCreateLocksForTests?.clear());
  afterEach(() => fingerprintCreateLocksForTests?.clear());

  it.each([{ title: "" }, { title: "   " }, { title: "\t\n" }])(
    "refuses a blank title with 400 in the shared refusal sentence for $title",
    async ({ title }) => {
      const { app, store } = buildApp();
      const res = await post(app, { title, description: "Remediate the cards that have no name" });

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain("cannot create this task without a title");
      expect(store.createTask).not.toHaveBeenCalled();
    },
  );

  it("accepts an absent title and lets the create seam name the row", async () => {
    const { app, store } = buildApp();
    const res = await post(app, { description: "Remediate the cards that have no name" });

    expect(res.status).toBe(201);
    const [createInput] = vi.mocked(store.createTask).mock.calls[0] as [{ title?: string }];
    // The route invents no label of its own - the floor belongs to the store, one owner.
    expect(createInput.title).toBeUndefined();
  });

  it("keeps an explicit non-blank title verbatim", async () => {
    const { app, store } = buildApp();
    const res = await post(app, { title: "Untitled-card remediation", description: "Name the 82 blank rows" });

    expect(res.status).toBe(201);
    const [createInput] = vi.mocked(store.createTask).mock.calls[0] as [{ title?: string }];
    expect(createInput.title).toBe("Untitled-card remediation");
  });
});
