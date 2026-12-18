// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import express from "express";
import { evaluateBoostGate, getBuiltinWorkflow, type Task, type TaskStore, type WorkflowIr } from "@fusion/core";
import { createTaskBoostTool } from "@fusion/engine";
import { ApiError, sendErrorResponse } from "../api-error.js";
import { registerTaskWorkflowRoutes } from "../routes/register-task-workflow-routes.js";
import { request as performRequest } from "../test-request.js";

/*
FNXC:QueueBoostService 2026-12-18-06:20 (RUFU-1089):
Parity contract for the ONE shared lane verdict. RUFU-1089 moved the dashboard boost route's inline
resolveWorkflowIrForTask + resolveBoardColumnFlags + resolveQueuePresence call into the shared core
service (`evaluateBoostGate`), so the route and the fn_task_boost agent tool consume the SAME verdict
by construction. This file proves that on identical fixtures across the four lanes the review named:
a queue lane, a review lane, a manual-intake lane, and a card whose stored boost went inert (stored
rank from a different stay). For each fixture the route's HTTP verdict, the shared gate verdict, and
the agent tool's rendered verdict must agree - the test fails if any surface starts answering the
lane question differently.
*/

function makeTask(id: string, patch: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: id,
    column: "todo",
    dependencies: [],
    createdAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:00:00.000Z",
    columnMovedAt: "2026-12-18T10:00:00.000Z",
    ...patch,
  } as Task;
}

/** Deep-clone the builtin coding IR and turn its intake column into a MANUAL-intake column
 *  (autoTriage: false), so the manual-intake lane case is derived from the same built-in graph the
 *  other cases use - no second workflow authoring path. */
function manualIntakeWorkflowIr(): WorkflowIr {
  const definition = getBuiltinWorkflow("builtin:coding");
  if (!definition) throw new Error("builtin:coding definition missing");
  const ir = JSON.parse(JSON.stringify(definition.ir)) as WorkflowIr;
  const intakeColumn = ir.columns.find((column) => (column.traits ?? []).some((trait) => trait.trait === "intake"));
  if (!intakeColumn) throw new Error("builtin:coding has no intake column to patch");
  for (const trait of intakeColumn.traits ?? []) {
    if (trait.trait === "intake") trait.config = { ...(trait.config as object | undefined), autoTriage: false };
  }
  return ir;
}

interface FixtureOptions {
  task: Task;
  workflowId?: string;
  definitions?: Record<string, WorkflowIr>;
}

function buildHarness(options: FixtureOptions) {
  const task = options.task;
  const workflowId = options.workflowId ?? "builtin:coding";
  const boostTask = vi.fn(async () => ({
    ok: true as const,
    task: { ...task, queueBoost: { sequence: "7", workflowId, column: task.column, columnEntryAt: task.columnMovedAt, requestId: "req-parity" } },
    boost: { sequence: "7", workflowId, column: task.column },
    idempotent: false,
  }));

  const store = {
    getTask: vi.fn(async (id: string) => (id === task.id ? task : undefined)),
    getTaskDetail: vi.fn(async (id: string) => (id === task.id ? task : undefined)),
    getSettings: vi.fn(async () => ({})),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId, stepIds: [] })),
    getDefaultWorkflowId: vi.fn(async () => "builtin:coding"),
    getWorkflowDefinition: vi.fn(async (id: string) =>
      options.definitions?.[id] ? { ir: options.definitions[id] } : undefined,
    ),
    boostTask,
    listTaskQueuePage: vi.fn(async () => ({ tasks: [], total: 0, hasMore: false, nextCursor: null })),
    listCurrentTasksPage: vi.fn(async () => ({ tasks: [], total: 0, hasMore: false, nextCursor: null })),
  } as unknown as TaskStore;

  const logger = { warn: vi.fn(), error: vi.fn(), log: vi.fn() };
  const router = express.Router();
  registerTaskWorkflowRoutes({
    router,
    store,
    options: {},
    runtimeLogger: logger as never,
    planningLogger: logger as never,
    chatLogger: logger as never,
    getProjectIdFromRequest: () => "p-1",
    getScopedStore: async () => store,
    getProjectContext: async () => ({ store, engine: undefined as never, projectId: "p-1" }),
    prioritizeProjectsForCurrentDirectory: (projects: unknown) => projects,
    emitRemoteRouteDiagnostic: () => {},
    emitAuthSyncAuditLog: () => {},
    parseScopeParam: () => undefined,
    resolveAutomationStore: () => ({}) as never,
    resolveRoutineStore: () => ({}) as never,
    resolveRoutineRunner: () => ({}) as never,
    registerDispose: () => {},
    dispose: () => {},
    rethrowAsApiError: (error: unknown): never => { throw error; },
  } as never, {
    runtimeLogger: logger,
    upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value: unknown) => (typeof value === "string" ? value : undefined),
    normalizeModelSelectionPair: (provider: unknown, model: unknown) => ({
      provider: typeof provider === "string" ? provider : undefined,
      model: typeof model === "string" ? model : undefined,
    }),
    runGitCommand: async () => "",
    isGitRepo: async () => true,
    resolveIntegrationBranch: async () => "main",
    trimTaskDetailActivityLog: (task: unknown) => task,
    triggerCommentWakeForAssignedAgent: async () => {},
    resolveSelfHealingManager: () => undefined,
  } as never);

  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = error instanceof ApiError ? error.statusCode : 500;
    sendErrorResponse(res, status, error instanceof Error ? error.message : "Internal server error");
  });

  return { app, store, boostTask };
}

/** Drive all three surfaces over ONE fixture and assert they answer the lane question the same way. */
async function expectVerdictParity(options: FixtureOptions, expected: "allowed" | "refused") {
  const { app, store, boostTask } = buildHarness(options);
  const taskId = options.task.id;

  // Surface 1: the dashboard route (status codes are the compatibility contract).
  const response = await performRequest(
    app,
    "POST",
    `/api/tasks/${taskId}/boost`,
    JSON.stringify({ requestId: "req-parity" }),
    { "Content-Type": "application/json" },
  );

  // Surface 2: the shared lane verdict the agent tool delegates to.
  const gate = await evaluateBoostGate(store, taskId);

  // Surface 3: the agent tool itself (unbound coordination instance), through the real service.
  const tool = createTaskBoostTool(store, "");
  const toolResult = await tool.execute("c-parity", { task_id: taskId });

  if (expected === "allowed") {
    expect(response.status, `route: ${JSON.stringify(response.body)}`).toBe(200);
    expect(gate.ok, `gate: ${JSON.stringify(gate)}`).toBe(true);
    expect(toolResult.isError, `tool: ${toolResult.content?.[0]?.text}`).toBeUndefined();
    expect(String(toolResult.content?.[0]?.text)).toContain("Boosted");
    expect(boostTask, "each surface writes its own rank").toHaveBeenCalledTimes(2);
  } else {
    expect(response.status).toBe(409);
    expect(String(response.body.error)).toContain("no-queue");
    expect(gate.ok).toBe(false);
    if (gate.ok) throw new Error("unreachable");
    expect(gate.reason).toBe("no-queue");
    expect(toolResult.isError).toBe(true);
    expect(String(toolResult.content?.[0]?.text)).toContain("no-queue");
    expect(boostTask, "a refused lane still wrote a rank").not.toHaveBeenCalled();
  }
}

describe("boost lane verdict parity: route vs shared gate vs agent tool", () => {
  it("queue lane (todo): all three surfaces allow the boost", async () => {
    await expectVerdictParity({ task: makeTask("FN-Q1", { column: "todo" }) }, "allowed");
  });

  it("review lane (in-review): all three surfaces allow the boost", async () => {
    await expectVerdictParity({ task: makeTask("FN-R1", { column: "in-review" }) }, "allowed");
  });

  it("manual-intake lane: all three surfaces refuse with no-queue and nothing is written", async () => {
    await expectVerdictParity(
      {
        task: makeTask("FN-M1", { column: "triage" }),
        workflowId: "WF-manual-intake",
        definitions: { "WF-manual-intake": manualIntakeWorkflowIr() },
      },
      "refused",
    );
  });

  it("card whose stored boost went inert: the lane verdict still allows (inertness is a reader fact, not a lane fact)", async () => {
    const task = makeTask("FN-I1", {
      column: "todo",
      queueBoost: {
        sequence: "3",
        workflowId: "builtin:coding",
        column: "in-progress",
        columnEntryAt: "2026-11-01T10:00:00.000Z",
        requestId: "req-stale",
      },
    });
    await expectVerdictParity({ task }, "allowed");
  });
});