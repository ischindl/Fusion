// @vitest-environment node
/*
FNXC:PlanApprovalPinClear 2026-12-19-14:45 (RUFU-1476, adapted from upstream PR #3722):
Manual plan approval is a release boundary: a workflow IR pin written for a pre-approval node
entry must not survive the approval. A surviving pin feeds misleading
pin-behind-column/pin-ahead-of-column `task:resume-placement-mismatch` diagnostics (RUFU-300
lineage) and leaves a stale visible card state. The approve-plan route applies the SAME shared
`approvalPatch` in two write shapes — a pre-move decision-evidence write carrying
`status: "awaiting-approval"` on the split-column branch, and the final post-move write — so this
test asserts the three pin nulls on EVERY captured `updateTask` patch, for the same-column branch
(one write), the split-column/rebound branch (two writes), and a no-pin control case.
*/
import { describe, it, expect, vi } from "vitest";
import express from "express";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TaskStore, TaskDetail } from "@fusion/core";
import { createApiRoutes } from "../routes.js";
import { request as performRequest } from "../test-request.js";

vi.mock("@fusion/engine", async () => {
  const actual = await vi.importActual<typeof import("@fusion/engine")>("@fusion/engine");
  return {
    ...actual,
    planTaskResetBranchCleanup: vi.fn().mockResolvedValue({ deleted: [], retained: [], blocked: [] }),
    deleteTaskResetBranches: vi.fn().mockResolvedValue({ deleted: [], retained: [], blocked: [] }),
  };
});

/** The post-#2515 default lineage: ONE pre-implementation column, id `todo` (intake + hold). */
const MERGED_CODING_IR = {
  version: "v2",
  name: "builtin-stepwise-coding",
  columns: [
    { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold" }] },
    { id: "in-progress", name: "In progress", traits: [{ trait: "wip" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [{ id: "start", kind: "start", column: "todo" }, { id: "end", kind: "end", column: "done" }],
  edges: [{ from: "start", to: "end" }],
};

/** Split intake/hold lineage: intake `ideas`, hold/rebound target `todo`. */
const SPLIT_CODING_IR = {
  version: "v2",
  name: "split-coding",
  columns: [
    { id: "ideas", name: "Ideas", traits: [{ trait: "intake", config: { autoTriage: false } }] },
    { id: "todo", name: "Planning", traits: [{ trait: "hold" }] },
    { id: "in-progress", name: "In progress", traits: [{ trait: "wip" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [
    { id: "start", kind: "start", column: "ideas" },
    { id: "planning", kind: "prompt", column: "todo", config: { seam: "planning" } },
    { id: "end", kind: "end", column: "done" },
  ],
  edges: [{ from: "start", to: "planning" }, { from: "planning", to: "end" }],
};

const STALE_PIN = {
  workflowIrPin: "stale-hash:123",
  workflowIrPinNodeId: "execute",
  workflowIrPinColumnId: "in-progress",
} as const;

/** A card parked awaiting approval, optionally carrying a stale pre-approval workflow IR pin. */
function planningTask(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "FN-500",
    title: "awaiting approval",
    description: "",
    column: "todo",
    status: "awaiting-approval",
    sourceType: "task_refine",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    prompt: "# Plan",
    ...overrides,
  } as unknown as TaskDetail;
}

function createMockStore(task: TaskDetail, ir: unknown, workflowId: string): TaskStore {
  /*
  FNXC:SpecLockApproval 2026-08-15-05:10:
  approve-plan refuses (409) when the approved card's PROMPT.md is unreadable — approval is the
  spec-lock release boundary. Materialize the fixture card's on-disk plan so the approval cases
  exercise the success path, and mock the spec-lock/drift seams the route calls inside the
  planning fence.
  */
  const root = mkdtempSync(join(tmpdir(), "kb-plan-approval-pin-"));
  mkdirSync(join(root, ".fusion", "tasks", task.id), { recursive: true });
  writeFileSync(join(root, ".fusion", "tasks", task.id, "PROMPT.md"), "# Plan\n");
  return {
    getSettings: vi.fn().mockResolvedValue({}),
    getRootDir: vi.fn().mockReturnValue(root),
    lockCurrentPlanWhilePlanningLocked: vi.fn().mockResolvedValue(undefined),
    reconcileSpecDriftWhilePlanningLocked: vi.fn().mockResolvedValue(undefined),
    resetTerminalFailureAutoRecoveryBudget: vi.fn().mockResolvedValue(undefined),
    getTask: vi.fn().mockResolvedValue(task),
    updateTask: vi.fn().mockResolvedValue(task),
    withPlanningLifecycleLock: vi.fn(async (_id, fn) => await fn()),
    moveTask: vi.fn().mockResolvedValue(task),
    logEntry: vi.fn().mockResolvedValue(undefined),
    getTaskWorkflowSelectionAsync: vi.fn().mockResolvedValue({ workflowId }),
    getWorkflowDefinition: vi.fn().mockResolvedValue({ id: workflowId, name: "Coding", ir }),
    listWorkflowDefinitions: vi.fn().mockResolvedValue([]),
    on: vi.fn(),
    off: vi.fn(),
    getProjectScopedPluginMcpServers: vi.fn().mockResolvedValue([]),
    listWorkflowWorkItemsForTask: vi.fn().mockResolvedValue([]),
    cancelActiveWorkflowWorkItemsForTask: vi.fn().mockResolvedValue(undefined),
    replaceActiveTaskWorkflowContinuation: vi.fn().mockResolvedValue(undefined),
    pauseTask: vi.fn().mockResolvedValue(task),
  } as unknown as TaskStore;
}

function createApp(store: TaskStore) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store));
  return app;
}

function updateTaskPatches(store: TaskStore): Array<Record<string, unknown>> {
  return vi.mocked(store.updateTask).mock.calls.map((call) => call[1] as Record<string, unknown>);
}

function expectPinCleared(patch: Record<string, unknown>, label: string): void {
  expect(patch.workflowIrPin, `${label}: workflowIrPin`).toBeNull();
  expect(patch.workflowIrPinNodeId, `${label}: workflowIrPinNodeId`).toBeNull();
  expect(patch.workflowIrPinColumnId, `${label}: workflowIrPinColumnId`).toBeNull();
}

describe("approve-plan clears the stale workflow IR pin (RUFU-1476)", () => {
  it("same-column branch: the single approval patch clears all three pin fields", async () => {
    const task = planningTask({ column: "todo", ...STALE_PIN });
    const store = createMockStore(task, MERGED_CODING_IR, "builtin:stepwise-coding");

    const res = await performRequest(createApp(store), "POST", "/api/tasks/FN-500/approve-plan");

    expect(res.status).toBe(200);
    // Rebound resolves to `todo` (the hold column) === task.column, so the route takes the
    // historical bare-move path and performs exactly ONE updateTask write.
    const patches = updateTaskPatches(store);
    expect(patches).toHaveLength(1);
    expectPinCleared(patches[0], "same-column final patch");
    expect(vi.mocked(store.moveTask).mock.calls).toHaveLength(1);
    const moveCall = vi.mocked(store.moveTask).mock.calls[0];
    expect(moveCall[0]).toBe("FN-500");
    expect(moveCall[1]).toBe("todo");
    expect(moveCall[2], "same-column move keeps the bare no-options shape").toBeUndefined();

    // Control assertions: the approval patch keeps its existing semantics and nulls nothing else.
    const patch = patches[0];
    expect(patch.status).toBeNull();
    expect(patch.awaitingApprovalReason).toBeNull();
    expect(typeof patch.approvedPlanFingerprint).toBe("string");
    expect("branch" in patch).toBe(false);
    expect("error" in patch).toBe(false);
  });

  it("split-column/rebound branch: BOTH approval writes clear all three pin fields", async () => {
    const task = planningTask({ column: "ideas", ...STALE_PIN });
    const store = createMockStore(task, SPLIT_CODING_IR, "wf-split");

    const res = await performRequest(createApp(store), "POST", "/api/tasks/FN-500/approve-plan");

    expect(res.status).toBe(200);
    // Rebound resolves to `todo` (hold) !== task.column `ideas`, so the route performs TWO
    // updateTask writes around the rebound move.
    const patches = updateTaskPatches(store);
    expect(patches).toHaveLength(2);
    expectPinCleared(patches[0], "split pre-move decision-evidence patch");
    expectPinCleared(patches[1], "split final patch");
    expect(patches[0].status).toBe("awaiting-approval");
    expect(patches[1].status).toBeNull();

    const moveCall = vi.mocked(store.moveTask).mock.calls[0];
    expect(moveCall[0]).toBe("FN-500");
    expect(moveCall[1]).toBe("todo");
    expect(moveCall[2]).toMatchObject({ preserveStatus: true, workflowMoveSource: "plan-approval" });

    const finalPatch = patches[1];
    expect(finalPatch.awaitingApprovalReason).toBeNull();
    expect(typeof finalPatch.approvedPlanFingerprint).toBe("string");
    expect("branch" in finalPatch).toBe(false);
    expect("error" in finalPatch).toBe(false);
  });

  it("no-pin control: a card with no pin set still approves and the patch carries the three nulls", async () => {
    const task = planningTask({ column: "todo" });
    const store = createMockStore(task, MERGED_CODING_IR, "builtin:stepwise-coding");

    const res = await performRequest(createApp(store), "POST", "/api/tasks/FN-500/approve-plan");

    expect(res.status).toBe(200);
    const patches = updateTaskPatches(store);
    expect(patches).toHaveLength(1);
    // The clear is idempotent: null maps to undefined in the store whether or not the field was set.
    expectPinCleared(patches[0], "no-pin control patch");
  });
});
