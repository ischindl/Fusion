// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import express from "express";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TaskDetail, TaskStore } from "@fusion/core";
import { createApiRoutes } from "../routes.js";
import { request as performRequest } from "../test-request.js";

const SPLIT_PLANNING_IR = {
  version: "v2",
  name: "split-planning",
  columns: [
    { id: "ideas", name: "Ideas", traits: [{ trait: "intake", config: { autoTriage: false } }] },
    { id: "todo", name: "Planning", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "in-progress", name: "In progress", traits: [{ trait: "wip" }] },
    { id: "in-review", name: "In review", traits: [{ trait: "human-review" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [
    { id: "start", kind: "start", column: "ideas" },
    { id: "planning", kind: "prompt", column: "todo", config: { seam: "planning" } },
    { id: "plan-review", kind: "optional-group", column: "todo" },
    { id: "plan-replan", kind: "gate", column: "todo", config: { workflowAction: "plan-replan" } },
    { id: "execute", kind: "prompt", column: "in-progress" },
    { id: "end", kind: "end", column: "done" },
  ],
  edges: [
    { from: "start", to: "planning" },
    { from: "planning", to: "plan-review" },
    { from: "plan-review", to: "execute" },
    { from: "execute", to: "end" },
  ],
};

const V1_IR = { version: "v1", name: "legacy", steps: [] };

function task(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "FN-228",
    title: "Human plan review",
    description: "Review before execution",
    column: "todo",
    status: "awaiting-approval",
    awaitingApprovalReason: null,
    approvedPlanFingerprint: "old-fingerprint",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    workflowStepResults: [{
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "passed",
      startedAt: "2026-08-28T11:39:00.000Z",
      completedAt: "2026-08-28T11:39:01.000Z",
    }],
    createdAt: "2026-08-28T11:39:00.000Z",
    updatedAt: "2026-08-28T11:39:00.000Z",
    prompt: "# Reviewed plan\n",
    ...overrides,
  } as TaskDetail;
}

function createStore(options: { row?: TaskDetail; ir?: unknown } = {}) {
  const row = options.row ?? task();
  const ir = options.ir ?? SPLIT_PLANNING_IR;
  const root = mkdtempSync(join(tmpdir(), "fusion-plan-approval-split-"));
  const taskDir = join(root, ".fusion", "tasks", row.id);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, "PROMPT.md"), row.prompt ?? "# Reviewed plan\n");

  const store = {
    getSettings: vi.fn().mockResolvedValue({}),
    getRootDir: vi.fn().mockReturnValue(root),
    getTask: vi.fn().mockResolvedValue(row),
    updateTask: vi.fn().mockResolvedValue(row),
    withPlanningLifecycleLock: vi.fn(async (_id: string, fn: () => Promise<unknown>) => await fn()),
    moveTask: vi.fn().mockImplementation(async (_id: string, column: string) => ({ ...row, column })),
    logEntry: vi.fn().mockResolvedValue(undefined),
    lockCurrentPlanWhilePlanningLocked: vi.fn().mockResolvedValue(undefined),
    reconcileSpecDriftWhilePlanningLocked: vi.fn().mockResolvedValue(undefined),
    getTaskWorkflowSelectionAsync: vi.fn().mockResolvedValue({ workflowId: "wf-split" }),
    getWorkflowDefinition: vi.fn().mockResolvedValue({ id: "wf-split", name: "Split", ir }),
    listWorkflowDefinitions: vi.fn().mockResolvedValue([]),
    on: vi.fn(),
    off: vi.fn(),
    getProjectScopedPluginMcpServers: vi.fn().mockResolvedValue([]),
  } as unknown as TaskStore;

  return { store, root, promptPath: join(taskDir, "PROMPT.md") };
}

function createApp(store: TaskStore) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store));
  return app;
}

function post(store: TaskStore, path: string, body?: object) {
  return performRequest(
    createApp(store),
    "POST",
    path,
    body ? JSON.stringify(body) : undefined,
    body ? { "content-type": "application/json" } : undefined,
  );
}

describe("plan approval on a split intake and hold workflow", () => {
  it("approves a task parked in the hold planning column", async () => {
    const { store } = createStore();

    const response = await post(store, "/api/tasks/FN-228/approve-plan");

    expect(response.status).toBe(200);
  });

  it("rejects and regenerates in the current planning column", async () => {
    const { store, promptPath } = createStore();

    const response = await post(store, "/api/tasks/FN-228/reject-plan");

    expect(response.status).toBe(200);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(existsSync(promptPath)).toBe(false);
    expect(store.updateTask).toHaveBeenCalledWith("FN-228", {
      status: null,
      approvedPlanFingerprint: null,
    });
  });

  it("preserves and supersedes the plan while respecifying in place", async () => {
    const { store, promptPath } = createStore();

    const response = await post(store, "/api/tasks/FN-228/spec/revise", {
      feedback: "Clarify the acceptance criteria",
      preservePlan: true,
    });

    expect(response.status).toBe(200);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(existsSync(promptPath)).toBe(true);
    const patch = vi.mocked(store.updateTask).mock.calls.at(-1)?.[1];
    expect(patch).toMatchObject({
      status: "needs-replan",
      approvedPlanFingerprint: null,
      awaitingApprovalReason: null,
    });
    expect(patch?.workflowStepResults?.[0]).toMatchObject({
      workflowStepId: "plan-review",
      supersededReason: "respecify",
    });
  });

  it("removes the plan while destructively respecifying in place", async () => {
    const { store, promptPath } = createStore();

    const response = await post(store, "/api/tasks/FN-228/spec/revise", {
      feedback: "Start the plan over",
    });

    expect(response.status).toBe(200);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(existsSync(promptPath)).toBe(false);
    /*
    FNXC:SpecReviseClaimability 2026-12-15-20:25 (RUFU-1274):
    The destructive arm now clears the approval carriers through the SAME shared respecify helper as
    the preserve arm, so the patch is the full needs-replan patch. The pre-fix bare
    `{ status: "needs-replan" }` left `approvedPlanFingerprint` / `awaitingApprovalReason` /
    plan-review evidence standing, which is the silent-strand this card removes.
    */
    expect(store.updateTask).toHaveBeenCalledWith("FN-228", expect.objectContaining({
      status: "needs-replan",
      approvedPlanFingerprint: null,
      awaitingApprovalReason: null,
    }));
    const destructivePatch = vi.mocked(store.updateTask).mock.calls.at(-1)?.[1];
    expect(destructivePatch?.workflowStepResults?.[0]).toMatchObject({
      workflowStepId: "plan-review",
      supersededReason: "respecify",
    });
  });

  it("moves respecify from an implementation column to the workflow's planning column", async () => {
    const { store } = createStore({ row: task({ column: "in-progress", status: "failed" }) });

    const response = await post(store, "/api/tasks/FN-228/spec/revise", {
      feedback: "Rework the approach",
      preservePlan: true,
    });

    expect(response.status).toBe(200);
    /*
    FNXC:SpecReviseClaimability 2026-12-15-20:25 (RUFU-1274):
    The destination is the SHARED resolver's answer, not an intake-first guess. This workflow declares
    `todo` as its hold/planning lane (the planning, plan-review and plan-replan nodes all live there)
    and `ideas` as a manual-capture intake (`autoTriage: false`) that no claimant scans. The pre-fix
    route moved the card to `ideas` - parking it where nothing would ever replan it. The resolver
    checks `triage`, then `todo`, then roles, so `todo` wins here; the move carries the user-sourced
    shape so it can cross from an implementation column into the declared planning lane.
    */
    expect(store.moveTask).toHaveBeenCalledWith("FN-228", "todo", {
      moveSource: "user",
      recoveryRehome: true,
    });
  });

  it("refuses respecify with the named code when a v1 workflow declares no planning column", async () => {
    const { store, promptPath } = createStore({ row: task({ column: "todo", status: "failed" }), ir: V1_IR });

    const response = await post(store, "/api/tasks/FN-228/spec/revise", {
      feedback: "Rework the legacy plan",
      preservePlan: true,
    });

    /*
    FNXC:SpecReviseClaimability 2026-12-15-20:25 (RUFU-1274):
    A column-less v1 IR declares no replanning column, so the shared resolver answers `undefined` and
    the route REFUSES with the stable machine code instead of moving the card to a column its own
    workflow does not declare (the pre-fix route hardcoded a `triage` destination here). Zero mutation:
    no move, no needs-replan patch, PROMPT.md untouched; the feedback line and a named refusal line
    are still recorded so the round ends in a counted result, never a silent return.
    */
    expect(response.status).toBe(409);
    expect(JSON.stringify(response.body)).toContain("spec-revision-no-planning-column");
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(existsSync(promptPath)).toBe(true);
    expect(store.logEntry).toHaveBeenCalledWith("FN-228", "AI spec revision requested", "Rework the legacy plan");
    expect(vi.mocked(store.logEntry).mock.calls.some((call) => String(call[1]).includes("spec-revision-no-planning-column"))).toBe(true);
  });

  it("keeps a v1 rejection in place when the workflow cannot declare a replanning column", async () => {
    const { store } = createStore({ ir: V1_IR });

    const response = await post(store, "/api/tasks/FN-228/reject-plan");

    expect(response.status).toBe(200);
    /*
    FNXC:SpecReviseClaimability 2026-12-15-20:55 (RUFU-1274):
    The legacy rejection arm used to rehome to a hardcoded `triage` destination for column-less v1
    IRs — a column the workflow does not declare. The shared resolver now answers `undefined` for a
    column-less IR and the card STAYS in its accepted planning/hold column (the handler's
    precondition already proved it stands in a lane triage scans), so no move is performed.
    */
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it.each(["approve-plan", "reject-plan"])("refuses %s outside the planning lane", async (route) => {
    const { store } = createStore({ row: task({ column: "in-progress" }) });

    const response = await post(store, `/api/tasks/FN-228/${route}`);

    expect(response.status).toBe(400);
  });
});
