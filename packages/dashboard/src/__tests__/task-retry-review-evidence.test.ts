// @vitest-environment node
/*
FNXC:ReviewEvidenceRetry 2026-12-12-19:05 (RUFU-979, board surface):

## Symptom Verification

Original symptom: RUFU-379 at 2026-11-12T08:33:53Z - a review-lane card holding BOTH pre-merge gate
approvals (`plan-review` and `code-review`, both APPROVE) came back from a Retry with 0 gate rows,
11 `pending` steps, `column = todo`, `branch = NULL`, `worktree = NULL`, no refusal sentence and no
History line. The destructive leg on this surface is the locked stage planner: its `shouldDiscard`
(task-column-restart.ts) drops the column's gate rows, so the approvals died to a stage restart even
though a row-preserving answer existed.

Exact reproduction: `POST /api/tasks/:id/retry` against an in-review card with `status: "failed"`, a
liftable deadlock park, and two approving required pre-merge gate rows.

Assertion it is gone: the POST succeeds AND the card never moves - the approvals survive
byte-identical, the steps stay done, the park is cleared, the merge-retry counters are reset, and
`moveTask` is never called.

## Surface Enumeration

- The in-place arm for a liftable park (RUFU-379 shape) - rows, steps, lane, branch all preserved.
- The held arm for a non-liftable park (pause reason outside the buildAutoPauseClearPatch
  allow-list) - 409 with the fixed code `review-evidence-park-held`, both remedies named, and zero
  lifecycle writes.
- Approved row + failed row (REVISE verdict) - the guard still fires and the failed row is left
  alone, never dropped or rewritten.
- A renamed review lane - the lane is resolved from the IR's traits, so a board that renamed
  `in-review` gets the same answer.
- The ordering contract (waiver classifier answers first) is pinned structurally by the step-5
  ratchet, because on this surface the waiver classifier lives inside `restartTaskStage`.
*/
import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { Task, TaskStore } from "@fusion/core";
import { registerTaskWorkflowRoutes } from "../routes/register-task-workflow-routes.js";
import { request as performRequest } from "../test-request.js";
import { ApiError, sendErrorResponse } from "../api-error.js";

const REVIEW_IR = {
  version: "v2",
  name: "review evidence retry",
  columns: [
    { id: "todo", name: "Todo", traits: [{ trait: "intake" }] },
    { id: "in-review", name: "In Review", traits: [{ trait: "merge-blocker" }, { trait: "human-review" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [
    { id: "start", kind: "start" },
    // FNXC:ReviewEvidenceRetry 2026-12-12-19:15: the classifier resolves required pre-merge gates from
    // the IR's optional-group NODES, so the fixture declares the two gates the RUFU-379 shape carries.
    { id: "plan-review", kind: "optional-group", column: "todo", config: { name: "Plan Review", defaultOn: true } },
    { id: "code-review", kind: "optional-group", column: "in-review", config: { name: "Code Review", defaultOn: true } },
  ],
  edges: [{ from: "start", to: "plan-review" }, { from: "plan-review", to: "code-review" }, { from: "code-review", to: "done" }],
} as never;

/** A board that renamed the review lane: same lifecycle role, different id. */
const RENAMED_REVIEW_IR = {
  version: "v2",
  name: "renamed review evidence retry",
  columns: [
    { id: "todo", name: "Todo", traits: [{ trait: "intake" }] },
    { id: "quality-gate", name: "Quality Gate", traits: [{ trait: "merge-blocker" }, { trait: "human-review" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [
    { id: "start", kind: "start" },
    { id: "plan-review", kind: "optional-group", column: "todo", config: { name: "Plan Review", defaultOn: true } },
    { id: "code-review", kind: "optional-group", column: "quality-gate", config: { name: "Code Review", defaultOn: true } },
  ],
  edges: [{ from: "start", to: "plan-review" }, { from: "plan-review", to: "code-review" }, { from: "code-review", to: "done" }],
} as never;

const APPROVE_ROWS = [
  {
    workflowStepId: "plan-review",
    workflowStepName: "plan-review",
    status: "passed",
    verdict: "APPROVE",
    phase: "pre-merge",
    completedAt: "2026-11-12T02:53:19.641Z",
  },
  {
    workflowStepId: "code-review",
    workflowStepName: "code-review",
    status: "passed",
    verdict: "APPROVE",
    phase: "pre-merge",
    completedAt: "2026-11-12T05:10:07.503Z",
  },
];

/** The measured RUFU-379 shape: review lane, failed status, liftable park, both gates APPROVE. */
function mkReviewEvidenceTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-379",
    title: "review evidence preserving retry",
    description: "d",
    column: "in-review",
    status: "failed",
    error: "merge retries exhausted",
    paused: true,
    pausedReason: "in-review-stall-deadlock",
    mergeRetries: 3,
    dependencies: [],
    createdAt: "2026-11-12T01:00:00.000Z",
    updatedAt: "2026-11-12T08:00:00.000Z",
    size: "M",
    subtasks: [],
    log: [],
    tags: [],
    blockedBy: [],
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: structuredClone(APPROVE_ROWS),
    steps: [
      { status: "done" }, { status: "done" }, { status: "done" }, { status: "done" }, { status: "done" },
      { status: "done" }, { status: "done" }, { status: "done" }, { status: "done" }, { status: "done" },
      { status: "done" },
    ],
    branch: "fusion/rufu-379",
    worktree: ".fusion/worktrees/rufu-379",
    source: { sourceType: "api" },
    ...overrides,
  } as unknown as Task;
}

function buildApp(input: {
  task: Task;
  settings?: { autoMerge?: boolean };
  workflowIr?: unknown;
}) {
  const updateTask = vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(input.task, patch));
  const moveTask = vi.fn(async () => input.task);
  const logEntry = vi.fn(async () => {});
  const store = {
    getTask: async () => input.task,
    getTaskDetail: async () => input.task,
    updateTask,
    moveTask,
    logEntry,
    getSettings: async () => ({ autoMerge: true, ...input.settings }),
    getSettingsFast: async () => ({ autoMerge: true, ...input.settings }),
    getRootDir: () => "/tmp/does-not-exist",
    listTasks: async () => [input.task],
    withPlanningLifecycleLock: async (_taskId: string, work: () => Promise<unknown>) => work(),
    updateTaskAtomic: async (_taskId: string, updater: (current: Task) => Partial<Task> | null | undefined | Promise<Partial<Task> | null | undefined>) => {
      const patch = await updater(structuredClone(input.task));
      if (patch) Object.assign(input.task, patch);
      return input.task;
    },
    cancelActiveWorkflowWorkItemsForTask: async () => {},
    listWorkflowWorkItemsForTask: async () => [],
    getTaskWorkflowSelectionAsync: async () => ({ workflowId: "wf-review-evidence" }),
    getWorkflowDefinition: async () => ({ id: "wf-review-evidence", name: "Review evidence", ir: input.workflowIr ?? REVIEW_IR }),
    resetTerminalFailureAutoRecoveryBudget: async () => {},
  } as unknown as TaskStore;

  const runtimeLogger = { warn: vi.fn(), error: vi.fn(), log: vi.fn() };
  const router = express.Router();
  registerTaskWorkflowRoutes({
    router,
    store,
    options: {},
    runtimeLogger: runtimeLogger as never,
    planningLogger: runtimeLogger as never,
    chatLogger: runtimeLogger as never,
    getProjectIdFromRequest: () => undefined,
    getScopedStore: async () => store,
    getProjectContext: async () => ({ store, engine: undefined, projectId: "p-1" }),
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
  } as never, {
    runtimeLogger,
    upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value: unknown) => (typeof value === "string" ? value : undefined),
    normalizeModelSelectionPair: (provider: string | null, modelId: string | null) => ({ provider: provider ?? null, modelId: modelId ?? null }),
    runGitCommand: async () => "",
    isGitRepo: async () => true,
    resolveIntegrationBranch: async () => "main",
    trimTaskDetailActivityLog: (task: unknown) => task,
    triggerCommentWakeForAssignedAgent: async () => {},
    resolveSelfHealingManager: () => ({
      reconcileLandedReviewTask: vi.fn().mockResolvedValue({ outcome: "not-landed", baseBranch: "main" }),
      getActiveMergeTaskId: () => null,
      getStaleMergingStatusMinAgeMs: () => undefined,
    }),
  } as never);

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
  return { app, updateTask, moveTask, logEntry };
}

async function postRetry(app: express.Express, id: string) {
  return performRequest(app, "POST", `/api/tasks/${id}/retry`, "{}", { "content-type": "application/json" });
}

describe("POST /api/tasks/:id/retry - review evidence preservation", () => {
  it("clears the RUFU-379 shape in place: approvals survive, card never moves", async () => {
    const task = mkReviewEvidenceTask();
    const seededRows = structuredClone(APPROVE_ROWS);
    const { app, moveTask } = buildApp({ task });

    const response = await postRetry(app, task.id);

    expect(response.status).toBe(200);
    // The move is gone: the card keeps its lane, its rows, its steps, its branch and worktree.
    expect(moveTask).not.toHaveBeenCalled();
    expect(task.column).toBe("in-review");
    expect(task.workflowStepResults).toEqual(seededRows);
    expect(task.steps.every((step) => step.status === "done")).toBe(true);
    expect(task.branch).toBe("fusion/rufu-379");
    expect(task.worktree).toBe(".fusion/worktrees/rufu-379");
    // The park is gone and the merge-retry counters were reset by the same write.
    expect(task.status ?? null).toBeNull();
    expect(task.error ?? null).toBeNull();
    expect(task.paused).toBeFalsy();
    expect(task.pausedReason).toBeFalsy();
    expect(task.mergeRetries).toBe(0);
  });

  it("refuses a non-liftable park with the fixed code, both remedies, and zero lifecycle writes", async () => {
    const task = mkReviewEvidenceTask({ pausedReason: "merge-publish-hold" as Task["pausedReason"] });
    const seededRows = structuredClone(APPROVE_ROWS);
    const { app, updateTask, moveTask } = buildApp({ task });

    const response = await postRetry(app, task.id);

    expect(response.status).toBe(409);
    const body = response.body as { message?: string; error?: string };
    const refusalText = `${body.message ?? ""} ${body.error ?? ""}`;
    expect(refusalText).toContain("review-evidence-park-held");
    // Both surviving authorities are named verbatim; Retry is never offered as the fix.
    expect(refusalText).toContain("fn_task_bypass_review");
    expect(refusalText).toContain("review_gate_bypass");
    expect(refusalText).toContain("fresh code review");
    // Zero lifecycle writes: no move, no task update. The only write is the bounded narration line.
    expect(moveTask).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(task.column).toBe("in-review");
    expect(task.workflowStepResults).toEqual(seededRows);
    expect(task.status).toBe("failed");
    expect(task.paused).toBeTruthy();
    expect(task.pausedReason).toBe("merge-publish-hold");
    expect(task.mergeRetries).toBe(3);
  });

  it("keeps a failed row beside an approving row untouched and still preserves the approval in place", async () => {
    const task = mkReviewEvidenceTask({
      workflowStepResults: [
        ...structuredClone(APPROVE_ROWS),
        {
          workflowStepId: "post-merge-verification",
          workflowStepName: "Post-merge Verification",
          status: "failed",
          verdict: "REVISE",
          phase: "post-merge",
          completedAt: "2026-11-12T06:00:00.000Z",
        },
      ],
    });
    const seededRows = structuredClone(task.workflowStepResults);
    const { app, moveTask } = buildApp({ task });

    const response = await postRetry(app, task.id);

    expect(response.status).toBe(200);
    expect(moveTask).not.toHaveBeenCalled();
    // The failed row is left alone - never dropped, never rewritten - and the approving rows survive.
    expect(task.workflowStepResults).toEqual(seededRows);
    expect(task.status ?? null).toBeNull();
  });

  it("answers the same way on a renamed review lane, resolved from the IR's traits", async () => {
    const task = mkReviewEvidenceTask({ column: "quality-gate" });
    const seededRows = structuredClone(APPROVE_ROWS);
    const { app, moveTask } = buildApp({ task, workflowIr: RENAMED_REVIEW_IR });

    const response = await postRetry(app, task.id);

    expect(response.status).toBe(200);
    expect(moveTask).not.toHaveBeenCalled();
    expect(task.column).toBe("quality-gate");
    expect(task.workflowStepResults).toEqual(seededRows);
    expect(task.status ?? null).toBeNull();
  });

  it("leaves a failed-only card to the existing paths: the guard does not intercept", async () => {
    const task = mkReviewEvidenceTask({
      workflowStepResults: [
        {
          workflowStepId: "code-review",
          workflowStepName: "code-review",
          status: "failed",
          verdict: "REVISE",
          phase: "pre-merge",
          findings: [{ id: "rufu-979-revise", severity: "major" }],
          completedAt: "2026-11-12T05:10:07.503Z",
        },
      ],
    });
    const seededRows = structuredClone(task.workflowStepResults);
    const { app } = buildApp({ task });

    const response = await postRetry(app, task.id);

    // Whatever the existing ladder answers for this shape, it is NOT the evidence-park refusal: a card
    // with no approving evidence is not this guard's card. The rows must survive untouched either way.
    const body = response.body as { error?: string; message?: string };
    const text = `${body.error ?? ""} ${body.message ?? ""}`;
    expect(text).not.toContain("review-evidence-park-held");
    expect(task.workflowStepResults).toEqual(seededRows);
  });
});