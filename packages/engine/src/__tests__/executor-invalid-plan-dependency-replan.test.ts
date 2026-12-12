import "./executor-test-helpers.js";
import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_STEPWISE_CODING_WORKFLOW_IR,
  BUILTIN_WORKFLOWS,
  TransitionRejectionError,
  parseWorkflowIr,
  resolveLifecycleColumns,
  type Task,
  type TaskDetail,
  type TaskStep,
  type WorkflowIr,
} from "@fusion/core";

import { TaskExecutor } from "../executor.js";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";
import { createNoopLegacySeams } from "../workflows/workflow-node-handlers.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";

/*
FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
Park-shape regression for BOTH producers of the `invalid-plan-dependency:*` refusal value: the parse
node (step-heading and JSON `(depends:)` validation) and the foreach DAG gate at expansion. The base
shape of this defect is measured, not argued: a `needs-replan` status written where the card stood left
an execution-lane card with no planning claimant at all (triage's planning discovery reads the planning
lane, not the status from wherever the card sits), and the same row reached its planning lane got a
planner under a minute later. So the assertion is the POST-REFUSAL LANE, never the clock: a
`moveTask`-bearing rebound carrying `lifecycleReason: "plan-invalid-step-dependencies"` whose
destination equals the card's workflow planning lane (resolved from the workflow IR, not a bare literal),
plus `needs-replan` written and `failed` never written.

Both producer cases drive the REAL producing seam and feed the PRODUCED result to the real handler --
no hand-written failure value, no hand-written visited list. Case B's executor-level result is the
anti-repro-only half: on the base it fails for exactly one reason, because the base writes the status
and never moves the card.

Visited-list honesty (measured at Step 0, this revision): `runForeach` returns an EMPTY visited list on
the DAG refusal (the array is declared before the gate and the gate returns before any instance is
materialized), while the RUN-level result names the container id (`fe`) because the executor pushes it
at the top of its per-node walk. The tests assert only those measured truths; nothing claims a visited
list tail the producing code does not return.
*/

const REASON = "plan-invalid-step-dependencies";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1019",
    title: "Dependency-refused plan must land in a claimed lane",
    description: "Regression coverage for the invalid-plan-dependency disposition.",
    column: "in-progress",
    status: null,
    error: null,
    dependencies: [],
    steps: [{ name: "Preflight", status: "pending" }],
    currentStep: 0,
    log: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as Task;
}

type WorkflowFixture = "default" | "coding-ideas";

async function executorWithPrompt(tasksDir: string, liveTask: Task, workflow: WorkflowFixture = "default") {
  const store = createMockStore();
  await mkdir(join(tasksDir, liveTask.id), { recursive: true });
  await writeFile(
    join(tasksDir, liveTask.id, "PROMPT.md"),
    "# Task: RUFU-1019 - prose only\n## What to do\nFix the routing.\n",
    "utf-8",
  );
  store.getTasksDir = vi.fn(() => tasksDir);
  store.getTask.mockResolvedValue(liveTask);
  if (workflow === "coding-ideas") {
    /*
    FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
    The plan-in-place Ideas workflow resolves its OWN planning lane through a named selection, so the
    destination assertion is not a `todo` literal the default workflow happens to use. The catalog IR
    is parsed here and the expected lane is derived from its declared traits below.
    */
    const entry = BUILTIN_WORKFLOWS.find((wf) => wf.id === "builtin:coding-ideas");
    if (!entry) throw new Error("builtin:coding-ideas is missing from the catalog");
    store.getTaskWorkflowSelection = vi.fn(() => ({ workflowId: "builtin:coding-ideas", stepIds: [] }));
    store.getWorkflowDefinition = vi.fn(async () => ({ ir: parseWorkflowIr(entry.ir as never) }));
  } else {
    // The default Coding workflow resolves when the store reports no selection and no definition.
    store.getTaskWorkflowSelection = vi.fn(() => undefined);
    store.getWorkflowDefinition = vi.fn(async () => undefined);
  }
  return { store, executor: new TaskExecutor(store, "/tmp/test") };
}

/** Resolved planning lane (hold, then intake) of a workflow IR -- the lane the claimant reads. */
function planningLaneOf(ir: WorkflowIr): string {
  const roles = resolveLifecycleColumns(ir);
  const lane = roles?.hold ?? roles?.intake;
  if (!lane) throw new Error("workflow declares no planning lane");
  return lane;
}

/** The single moveTask call carrying this card's dependency-refusal reason. */
function movesWithReason(store: ReturnType<typeof createMockStore>, reason: string) {
  return store.moveTask.mock.calls
    .map((call: unknown[]) => ({ column: call[1], options: call[2] as Record<string, unknown> | undefined }))
    .filter((call) => call.options?.lifecycleReason === reason);
}

/** Runs the shipped coding IR through the real parse node and returns the result shape the executor acts on. */
async function runRealParseNode(live: TaskDetail, readArtifact: () => Promise<string>) {
  const graph = new WorkflowGraphExecutor({
    seams: createNoopLegacySeams(),
    getTaskSteps: () => [],
    parseStepsDeps: { readArtifact, writeSteps: async () => {} },
    runCustomNode: async () => ({ outcome: "success" as const }),
  });
  const result = await graph.run(
    live,
    { experimentalFeatures: { workflowGraphExecutor: true } } as never,
    BUILTIN_STEPWISE_CODING_WORKFLOW_IR,
  );
  return {
    disposition: "failed" as const,
    outcome: result.outcome,
    visitedNodeIds: result.visitedNodeIds,
    context: result.context,
  };
}

/** A foreach(source: task-steps) graph over container id `fe`, edges start -> fe -> end(success). */
function foreachIr(): WorkflowIr {
  return {
    version: "v2",
    name: "foreach-refusal-test",
    columns: [{ id: "work", name: "Work", traits: [] }],
    nodes: [
      { id: "start", kind: "start" },
      {
        id: "fe",
        kind: "foreach",
        config: {
          source: "task-steps",
          template: {
            nodes: [{ id: "exec", kind: "prompt" as const, config: { seam: "step-execute" } }],
            edges: [],
          },
        },
      },
      { id: "end", kind: "end" },
    ],
    edges: [
      { from: "start", to: "fe" },
      { from: "fe", to: "end", condition: "success" },
    ],
  } as unknown as WorkflowIr;
}

/** A two-step plan whose step 0 depends on step 1: a self-or-forward edge the DAG gate refuses. */
function taskWithBadSteps(): TaskDetail {
  const steps: TaskStep[] = [
    { name: "Step 1", status: "pending", dependsOn: [1] },
    { name: "Step 2", status: "pending" },
  ];
  return { id: "RUFU-1019", steps } as unknown as TaskDetail;
}

async function runRealForeachNode(live: TaskDetail, stepExecute: ReturnType<typeof vi.fn>) {
  const graph = new WorkflowGraphExecutor({
    seams: {
      planning: async () => ({ outcome: "success" as const }),
      execute: async () => ({ outcome: "success" as const }),
      review: async () => ({ outcome: "success" as const }),
      merge: async () => ({ outcome: "success" as const }),
      schedule: async () => ({ outcome: "success" as const }),
      stepExecute,
    } as never,
  });
  const result = await graph.run(
    live,
    { experimentalFeatures: { workflowGraphExecutor: true } } as never,
    foreachIr(),
  );
  return {
    disposition: "failed" as const,
    outcome: result.outcome,
    visitedNodeIds: result.visitedNodeIds,
    context: result.context,
  };
}

describe("invalid-plan-dependency refusal: rebound to a claimed planning lane (RUFU-1019)", () => {
  it("Case A: the real parse node's refusal lands the card in its workflow planning lane", async () => {
    resetExecutorMocks();
    const tasksDir = await mkdtemp(join(tmpdir(), "fusion-dep-refusal-parse-"));
    const liveTask = task();
    const { store, executor } = await executorWithPrompt(tasksDir, liveTask);

    try {
      // Real producing seam: a `(depends: 1)` coordinate inside Step 1 is a self-or-forward edge.
      const result = await runRealParseNode(
        liveTask as unknown as TaskDetail,
        async () => "### Step 0: Preflight\n### Step 1: Fence the reclaim write (depends: 1)",
      );
      expect(result.context?.["node:parse:value"]).toMatch(/^invalid-plan-dependency:/);

      await (executor as any).handleGraphFailure(liveTask, result);

      const moves = movesWithReason(store, REASON);
      expect(moves.length).toBe(1);
      // The destination is the resolved planning lane of the default Coding workflow, not a bare literal.
      const expectedLane = planningLaneOf(BUILTIN_STEPWISE_CODING_WORKFLOW_IR as WorkflowIr);
      expect(moves[0].column).toBe(expectedLane);
      expect(store.updateTask).toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({
          status: "needs-replan",
          error: null,
          recoveryRetryCount: null,
          nextRecoveryAt: null,
          graphResumeRetryCount: 0,
        }),
        undefined,
      );
      expect(store.updateTask).not.toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({ status: "failed" }),
        expect.anything(),
      );
      const diagnostic = String(result.context?.["node:parse:value"]).slice("invalid-plan-dependency:".length);
      expect(store.logEntry).toHaveBeenCalledWith(
        liveTask.id,
        "AI spec revision requested",
        expect.stringContaining(diagnostic.trim()),
        undefined,
      );
    } finally {
      await rm(tasksDir, { recursive: true, force: true });
    }
  });

  /*
  FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
  Case B is the anti-repro-only half. The foreach producer refuses pre-dispatch: the run-level result
  carries the container id and the value, `runForeach`'s own returned visited list is empty (measured),
  and ZERO template instances ran. The disposition keys on the value alone, so this produced result --
  which names no failed node the foreach seam authored -- reaches the same door as the parse refusal.
  On the base this case fails for exactly one reason: no move is issued.
  */
  it("Case B: the real foreach expansion's refusal lands the card in its workflow planning lane", async () => {
    resetExecutorMocks();
    const tasksDir = await mkdtemp(join(tmpdir(), "fusion-dep-refusal-foreach-"));
    const liveTask = task();
    const { store, executor } = await executorWithPrompt(tasksDir, liveTask);

    try {
      const stepExecute = vi.fn(async () => ({ outcome: "success" as const }));
      const result = await runRealForeachNode(taskWithBadSteps(), stepExecute);

      // Measured producer truths: failure value on the container key, no instance ids, zero dispatches.
      expect(result.outcome).toBe("failure");
      expect(result.context?.["node:fe:value"]).toMatch(/^invalid-plan-dependency:/);
      expect(result.visitedNodeIds.some((id) => id.startsWith("fe#"))).toBe(false);
      expect(stepExecute).not.toHaveBeenCalled();

      await (executor as any).handleGraphFailure(liveTask, result);

      const moves = movesWithReason(store, REASON);
      expect(moves.length).toBe(1);
      const expectedLane = planningLaneOf(BUILTIN_STEPWISE_CODING_WORKFLOW_IR as WorkflowIr);
      expect(moves[0].column).toBe(expectedLane);
      expect(store.updateTask).toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({
          status: "needs-replan",
          error: null,
          recoveryRetryCount: null,
          nextRecoveryAt: null,
          graphResumeRetryCount: 0,
        }),
        undefined,
      );
      expect(store.updateTask).not.toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({ status: "failed" }),
        expect.anything(),
      );
    } finally {
      await rm(tasksDir, { recursive: true, force: true });
    }
  });

  it("Case C: the plan-in-place Ideas workflow resolves the destination to its own planning lane", async () => {
    resetExecutorMocks();
    const tasksDir = await mkdtemp(join(tmpdir(), "fusion-dep-refusal-ideas-"));
    const liveTask = task();
    const { store, executor } = await executorWithPrompt(tasksDir, liveTask, "coding-ideas");

    try {
      const result = await runRealParseNode(
        liveTask as unknown as TaskDetail,
        async () => "### Step 0: Preflight\n### Step 1: Fence the reclaim write (depends: 1)",
      );
      await (executor as any).handleGraphFailure(liveTask, result);

      const moves = movesWithReason(store, REASON);
      expect(moves.length).toBe(1);
      // Derived from the selected workflow's own IR, never a `todo` literal borrowed from the default.
      const entry = BUILTIN_WORKFLOWS.find((wf) => wf.id === "builtin:coding-ideas")!;
      expect(moves[0].column).toBe(planningLaneOf(parseWorkflowIr(entry.ir as never)));
      expect(store.updateTask).toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({ status: "needs-replan" }),
        undefined,
      );
    } finally {
      await rm(tasksDir, { recursive: true, force: true });
    }
  });

  /*
  FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
  Case D is a handler-unit case for the containment outcome, like the RUFU-693 review case: the graph
  executor resumes a review-lane card at its review column and never runs the parse node, so the real
  producer cannot be driven from that lane. The value-keyed branch is what the case exercises, and the
  producer reproduction lives in Cases A and B.
  */
  it("Case D: a review-lane source is contained in place with the cause named in History", async () => {
    resetExecutorMocks();
    const tasksDir = await mkdtemp(join(tmpdir(), "fusion-dep-refusal-review-"));
    const liveTask = task({ column: "in-review" });
    const { store, executor } = await executorWithPrompt(tasksDir, liveTask);

    try {
      await (executor as any).handleGraphFailure(liveTask, {
        disposition: "failed",
        outcome: "failure",
        visitedNodeIds: ["parse"],
        context: { "node:parse:value": "invalid-plan-dependency:step 1 depends on invalid step 2 (self-or-forward)" },
      });

      expect(store.moveTask).not.toHaveBeenCalled();
      expect(store.updateTask).toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({ status: "needs-replan", error: null }),
        undefined,
      );
      expect(store.updateTask).not.toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({ status: "failed" }),
        expect.anything(),
      );
      expect(store.logEntry).toHaveBeenCalledWith(
        liveTask.id,
        "AI spec revision requested",
        expect.stringContaining("lifecycle containment kept it there"),
        undefined,
      );
    } finally {
      await rm(tasksDir, { recursive: true, force: true });
    }
  });

  it("Case E: a destination refusing at capacity holds needs-replan in place and names the cause", async () => {
    resetExecutorMocks();
    const tasksDir = await mkdtemp(join(tmpdir(), "fusion-dep-refusal-capacity-"));
    const liveTask = task();
    const { store, executor } = await executorWithPrompt(tasksDir, liveTask);
    store.moveTask.mockRejectedValue(new TransitionRejectionError(
      { code: "capacity-exhausted", detail: "planning lane at capacity" },
      "destination at capacity",
    ));

    try {
      const result = await runRealParseNode(
        liveTask as unknown as TaskDetail,
        async () => "### Step 0: Preflight\n### Step 1: Fence the reclaim write (depends: 1)",
      );
      await (executor as any).handleGraphFailure(liveTask, result);

      expect(store.moveTask).toHaveBeenCalled();
      expect(store.updateTask).toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({ status: "needs-replan", error: null }),
        undefined,
      );
      expect(store.updateTask).not.toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({ status: "failed" }),
        expect.anything(),
      );
      expect(store.logEntry).toHaveBeenCalledWith(
        liveTask.id,
        "AI spec revision requested",
        expect.stringContaining("in place"),
        undefined,
      );
    } finally {
      await rm(tasksDir, { recursive: true, force: true });
    }
  });

  it("Case F: a user-paused card is untouched - no needs-replan, no move", async () => {
    resetExecutorMocks();
    const tasksDir = await mkdtemp(join(tmpdir(), "fusion-dep-refusal-paused-"));
    const liveTask = task({ userPaused: true, paused: true });
    const { store, executor } = await executorWithPrompt(tasksDir, liveTask);

    try {
      const result = await runRealParseNode(
        liveTask as unknown as TaskDetail,
        async () => "### Step 0: Preflight\n### Step 1: Fence the reclaim write (depends: 1)",
      );
      await (executor as any).handleGraphFailure(liveTask, result);

      const replanned = store.updateTask.mock.calls.some(
        (call: unknown[]) => (call[1] as Record<string, unknown>).status === "needs-replan",
      );
      expect(replanned).toBe(false);
      expect(store.moveTask).not.toHaveBeenCalled();
    } finally {
      await rm(tasksDir, { recursive: true, force: true });
    }
  });

  it("Case G: a card already standing in its planning lane writes the status without claiming a move", async () => {
    resetExecutorMocks();
    const tasksDir = await mkdtemp(join(tmpdir(), "fusion-dep-refusal-already-there-"));
    const expectedLane = planningLaneOf(BUILTIN_STEPWISE_CODING_WORKFLOW_IR as WorkflowIr);
    const liveTask = task({ column: expectedLane });
    const { store, executor } = await executorWithPrompt(tasksDir, liveTask);

    try {
      const result = await runRealParseNode(
        liveTask as unknown as TaskDetail,
        async () => "### Step 0: Preflight\n### Step 1: Fence the reclaim write (depends: 1)",
      );
      await (executor as any).handleGraphFailure(liveTask, result);

      // The primitive skips the move when the card already stands in the destination.
      expect(store.moveTask).not.toHaveBeenCalled();
      expect(store.updateTask).toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({
          status: "needs-replan",
          error: null,
          recoveryRetryCount: null,
          nextRecoveryAt: null,
          graphResumeRetryCount: 0,
        }),
        undefined,
      );
      expect(store.updateTask).not.toHaveBeenCalledWith(
        liveTask.id,
        expect.objectContaining({ status: "failed" }),
        expect.anything(),
      );
      // The History sentence must not claim a move that did not happen.
      const historyCalls = store.logEntry.mock.calls.filter(
        (call: unknown[]) => call[1] === "AI spec revision requested",
      );
      expect(historyCalls.length).toBe(1);
      expect(String(historyCalls[0][2])).toContain("already standing in its planning lane");
      expect(String(historyCalls[0][2])).not.toContain("returned to the planning lane");
    } finally {
      await rm(tasksDir, { recursive: true, force: true });
    }
  });
});