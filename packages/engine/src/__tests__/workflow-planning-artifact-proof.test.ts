import { describe, expect, it, vi } from "vitest";
import "@fusion/core"; // registers built-in traits into the shared registry
import {
  buildBootstrapPrompt,
  computeWorkflowIrPin,
  FAST_LANE_SKIP_VALUE,
  type TaskDetail,
} from "@fusion/core";

import type { WorkflowRuntimePrimitives } from "../execution/runtime-primitives.js";
import { primitiveNodeContext } from "../execution/runtime-primitives.js";
import {
  requiredArtifactMissingValue,
  requiredArtifactReadFailedValue,
} from "../execution/required-workflow-artifacts.js";
import { WorkflowPlanningService } from "../workflows/workflow-planning-service.js";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";
import { createWorkflowColumnBoundary } from "../workflows/workflow-column-boundary.js";
import type { TaskStore } from "@fusion/core";
import { evaluateUnplannedForExecution, type HoldReleasePass } from "../execution/hold-release.js";
import { codingIr, settingsOn } from "./fixtures/resume-placement-harness.js";

/*
FNXC:WorkflowPlanningArtifactProof 2026-12-19-07:37 (RUFU-651):
GRAPH-LEVEL reproduction and regression guard for the planning seam hole. A card whose PROMPT.md
is still the untouched starter text used to walk `plan` -> `plan-review` carrying NO artifact
evidence: the seam reported success without reading anything, and the run "completed"
specification work it never did. These legs drive the REAL WorkflowPlanningService through the
primitive prompt handler (the live production path — `createDefaultNodeHandlers` prefers the
primitives handler whenever `deps.primitives` is set) and assert the run can no longer certify an
unspecified card: the planning node fails with the typed missing-artifact value, the failure edge
to `end` keeps the failure aggregate (the `end` terminal never flips it to success), the run never
reaches `plan-review`, and no column move into a complete/Done column is observed.
*/

const TASK_ID = "RUFU-651-GRAPH";
const TITLE = "Planner graph finishes without writing PROMPT.md";
const DESCRIPTION = "Planner sessions complete without producing a spec.";

const SEED = buildBootstrapPrompt(TASK_ID, TITLE, DESCRIPTION);
const REAL_SPEC = "# Task\n\n## Steps\n\n### Step 0: Write the spec\n- [ ] do it\n";
const MISSING_VALUE = requiredArtifactMissingValue(["PROMPT.md"]);
const READ_FAILED_VALUE = requiredArtifactReadFailedValue("PROMPT.md");

function seededTask(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: TASK_ID,
    title: TITLE,
    description: DESCRIPTION,
    prompt: SEED,
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    enabledWorkflowSteps: [],
    workflowStepResults: [],
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...over,
  } as unknown as TaskDetail;
}

/** Primitives with the REAL planning service; every other primitive is a recording stub. */
function proofPrimitives(
  calls: string[],
  readArtifact: (task: TaskDetail, key: string) => Promise<string | undefined>,
): WorkflowRuntimePrimitives {
  const planning = new WorkflowPlanningService({ readArtifact });
  const ok = { outcome: "success" as const };
  return {
    prepareWorktree: async () => ({ outcome: "success", data: { worktreePath: "/memory/worktree" } }),
    readArtifact: async (_c: unknown, _t: unknown, key: string) => (key === "PROMPT.md" ? SEED : undefined),
    writeArtifact: async (_c: unknown, _t: unknown, key: string) => ({ outcome: "success", data: { key } }),
    runPlanningSession: (ctx, task) => planning.runPlanningSession(ctx, task),
    runCodingSession: async () => { calls.push("execute"); return { outcome: "success", data: { taskDone: true, modifiedFiles: [] } }; },
    runTaskStep: async () => { calls.push("step-execute"); return { outcome: "success", baselineSha: "b", checkpointId: "c" }; },
    resetTaskStep: async () => ({ ok: true }),
    runReview: async () => { calls.push("review"); return { outcome: "success", data: { verdict: "APPROVE" } }; },
    runVerification: async () => ({ outcome: "success", data: { verdict: "skipped" } }),
    updateSteps: async () => ok,
    transitionTask: async () => ok,
    requestMerge: async () => ({ outcome: "success", value: "merged", data: { status: "merged" } }),
    abortRun: async () => ok,
    audit: () => undefined,
  } as unknown as WorkflowRuntimePrimitives;
}

function parseStepsDeps() {
  return {
    readArtifact: async (_target: unknown, key: string) => (key === "PROMPT.md" ? SEED : undefined),
    writeSteps: async () => undefined,
  };
}

/** A column boundary that records every move, so "never Done" is observed, not structural. */
function recordingBoundary(task: TaskDetail) {
  const moves: Array<{ toColumn: string; fromColumn?: string; nodeId?: string }> = [];
  const row = { ...task };
  const store = {
    updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(row, patch);
      return row;
    }),
    getTask: vi.fn(async () => row),
  };
  const boundary = createWorkflowColumnBoundary({
    taskId: task.id,
    workflowId: "builtin:coding",
    ir: codingIr,
    initialColumn: task.column,
    moveTask: async (toColumn: string, ctx: { fromColumn?: string; nodeId?: string }) => {
      moves.push({ toColumn, ...ctx });
      return row;
    },
    emitAudit: () => undefined,
    pinNodeEntry: (pin: { irHash: string; nodeId: string; columnId?: string | null }) => {
      void store.updateTask(task.id, {
        workflowIrPin: pin.irHash,
        workflowIrPinNodeId: pin.nodeId,
        workflowIrPinColumnId: pin.columnId ?? null,
      });
    },
    priorPin: computeWorkflowIrPin(codingIr, "parse"),
  } as never);
  return { boundary, moves, row };
}

describe("graph planning run cannot certify an unspecified card (RUFU-651)", () => {
  it("fails the planning node on a byte-exact seed and never reaches plan-review", async () => {
    const calls: string[] = [];
    const task = seededTask();
    const { boundary, moves } = recordingBoundary(task);
    const executor = new WorkflowGraphExecutor({
      primitives: proofPrimitives(calls, async () => SEED),
      parseStepsDeps: parseStepsDeps(),
      columnBoundary: boundary,
    } as never);

    const result = await executor.run(task, settingsOn(), codingIr, "start");

    // The run is a FAILURE, so the runner disposition is "failed" — never "completed",
    // which is the only disposition that advances a card into a complete/Done column.
    expect(result.outcome).toBe("failure");
    expect(result.visitedNodeIds).toContain("plan");
    expect(result.visitedNodeIds).not.toContain("plan-review");
    // The typed value rides the graph context the failure routers read.
    expect(result.context["node:plan:value"]).toBe(MISSING_VALUE);
    // The failure edge to `end` kept the failure aggregate — the Done-column terminal
    // did not flip it to success.
    expect(moves.some((move) => move.toColumn === "done")).toBe(false);
    expect(moves).toEqual([]);
  });

  it("distinguishes an unreadable artifact read from a confirmed absence", async () => {
    const calls: string[] = [];
    const task = seededTask();
    const executor = new WorkflowGraphExecutor({
      primitives: proofPrimitives(calls, async () => {
        throw new Error("store outage");
      }),
      parseStepsDeps: parseStepsDeps(),
    } as never);

    const result = await executor.run(task, settingsOn(), codingIr, "start");

    expect(result.outcome).toBe("failure");
    expect(result.context["node:plan:value"]).toBe(READ_FAILED_VALUE);
    expect(result.visitedNodeIds).not.toContain("plan-review");
  });

  it("lets a card with a real specification traverse planning to plan-review unchanged", async () => {
    const calls: string[] = [];
    const task = seededTask({ prompt: REAL_SPEC });
    const executor = new WorkflowGraphExecutor({
      primitives: proofPrimitives(calls, async () => REAL_SPEC),
      parseStepsDeps: parseStepsDeps(),
    } as never);

    const result = await executor.run(task, settingsOn(), codingIr, "start");

    expect(result.visitedNodeIds).toContain("plan");
    expect(result.visitedNodeIds).toContain("plan-review");
    expect(result.context["node:plan:value"]).toBe("pre-specified");
    // The proven artifact keys ride the graph context as evidence (the handler forwards them).
    expect(result.context["planning:artifact-keys"]).toEqual(["PROMPT.md"]);
  });

  it("keeps the Fast lane's planning bypass untouched even with a seed prompt", async () => {
    const calls: string[] = [];
    const task = seededTask({ executionMode: "fast" });
    const executor = new WorkflowGraphExecutor({
      primitives: proofPrimitives(calls, async () => SEED),
      parseStepsDeps: parseStepsDeps(),
    } as never);

    const result = await executor.run(task, settingsOn(), codingIr, "start");

    // Fast bypasses the planning node before its runner can dispatch; the seam's own
    // Fast branch is the defense-in-depth net for direct calls, not the in-graph path.
    // The planning node must therefore never carry the typed missing-artifact value.
    expect(result.context["node:plan:value"]).toBe(FAST_LANE_SKIP_VALUE);
    expect(result.context["node:plan:value"]).not.toBe(MISSING_VALUE);
    expect(result.visitedNodeIds).toContain("plan-review");
  });

  it("answers a seed identically at the release-to-execution gate and at the planning seam", async () => {
    // One seed question, two documented call sites: hold-release reads PROMPT.md through its
    // pass memo and calls isUnplannedSeedPrompt directly; the seam reads the same content
    // through its injected artifact reader and calls the same predicate. A drift between the
    // two lanes is exactly the badge/engine disagreement this predicate exists to end.
    const task = seededTask({
      workflowStepResults: [{
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
        verdict: "APPROVE_WITH_NOTES",
        completedAt: "2026-12-19T00:00:00.000Z",
      }],
    });
    const store = { getTasksDir: () => "/memory/tasks" } as unknown as TaskStore;
    const pass = {
      now: () => Date.now(),
      phases: new Map(),
      slotChildren: new Map(),
      netWallMs: new Map(),
      prefetchChildren: new Map(),
      slotCalls: 0,
      promptMemo: new Map([[task.id, SEED]]),
      workItemMemo: new Map(),
      refusalVerdicts: new Map(),
      recordedMs: () => 0,
      time: async <T>(_name: string, fn: () => T | Promise<T>) => fn(),
      net: async <T>(_name: string, fn: () => T | Promise<T>) => fn(),
      wall: async <T>(_name: string, fn: () => T | Promise<T>) => fn(),
      wallNet: async <T>(_name: string, fn: () => T | Promise<T>) => fn(),
      prefetchWall: async <T>(_name: string, fn: () => T | Promise<T>) => fn(),
    } as unknown as HoldReleasePass;

    const evaluation = await evaluateUnplannedForExecution(store, task, codingIr, pass);
    expect(evaluation).toMatchObject({ unplanned: true, reason: "seed-prompt" });

    const service = new WorkflowPlanningService({ readArtifact: async () => SEED });
    const result = await service.runPlanningSession(
      primitiveNodeContext(
        { runId: "run-1", taskId: task.id, workflowId: "builtin:coding" },
        { id: "plan", kind: "prompt" },
      ),
      task,
    );
    expect(result.outcome).toBe("failure");
    expect(result.value).toBe(MISSING_VALUE);
  });
});
