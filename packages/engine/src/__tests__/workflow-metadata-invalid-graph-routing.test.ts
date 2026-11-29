/**
 * FNXC:WorkflowMetadataInvalid 2026-11-29-06:00 (RUFU-771) — routing acceptance for the named refusal.
 *
 * A card whose persisted workflow metadata is malformed is refused by the review lane (see
 * `review-readonly-mcp-metadata-invalid.test.ts`). What matters for the board is what happens NEXT, and
 * the two wrong answers were both worse than the crash this replaces:
 *
 *  - plan-replan: a replan regenerates PROMPT.md, which is not the damaged artifact, so the card re-refuses
 *    on the next dispatch with its own name and field. Looping until the planning-reseed ceiling stops it is
 *    the failure mode the spec forbids.
 *  - the generic provider-failure hold: it spends `graphResumeRetryCount` re-dispatching the same malformed
 *    row twice, then parks the card with a sentence about a provider outage it never had.
 *
 * So this asserts the hold at BOTH seams that decide it — the graph executor that selects the hold value and
 * the graph-failure owner that acts on it — and pins the two neighboring arms as negative controls, because
 * a change that "fixes" this class by widening a neighbor is the same defect wearing another label.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskDetail, WorkflowIr } from "@fusion/core";
import "./executor-test-helpers.js";

import { TaskExecutor } from "../executor.js";
import { BUILTIN_CODING_WORKFLOW_IR } from "@fusion/core";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";
import { PLAN_REVIEW_PROVIDER_FAILURE_HOLD_VALUE } from "../workflows/workflow-graph-executor.js";
import { DEPENDENCY_BOOTSTRAP_CONFIGURATION_REQUIRED_VALUE } from "../errors/transient-error-detector.js";
import {
  READONLY_MCP_SERVERS_FIELD,
  workflowMetadataInvalidValue,
} from "../executor/json-string-list.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";

const MALFORMED = workflowMetadataInvalidValue(READONLY_MCP_SERVERS_FIELD, 1);
const settingsOn = () => ({ experimentalFeatures: { workflowGraphExecutor: true } });

function planReviewTask(): TaskDetail {
  const now = new Date().toISOString();
  return {
    id: "RUFU-771-ROUTE",
    title: "Malformed review metadata routing",
    description: "A refused review lane must hold, not replan",
    column: "in-progress",
    status: null,
    error: null,
    paused: false,
    userPaused: false,
    deletedAt: null,
    dependencies: [],
    steps: [],
    log: [],
    worktree: "/repo/.fusion/worktrees/rufu-771-route",
    branch: "fusion/rufu-771",
    graphResumeRetryCount: null as unknown as number,
    createdAt: now,
    updatedAt: now,
  } as unknown as TaskDetail;
}

function graphResult(value: string) {
  return {
    disposition: "failed" as const,
    outcome: "failure" as const,
    visitedNodeIds: ["plan-review"],
    context: { "node:plan-review:value": value },
  };
}

function harness(task: TaskDetail) {
  const store = createMockStore();
  store.getTask.mockResolvedValue(task);
  store.getSettings.mockResolvedValue({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 15_000, autoMerge: true });
  store.getTaskWorkflowSelection = vi.fn(() => undefined);
  store.getTaskWorkflowSelectionAsync = vi.fn(async () => undefined);
  store.getWorkflowDefinition = vi.fn(async () => null);
  store.updateTask.mockImplementation(async (_id: string, patch: Partial<TaskDetail>) => {
    Object.assign(task, patch);
  });
  store.recordRunAuditEvent = vi.fn(async () => undefined);
  store.logEntry = vi.fn(async () => undefined);
  return { store, executor: new TaskExecutor(store as any, "/repo") };
}

function logText(store: ReturnType<typeof createMockStore>): string {
  return store.logEntry.mock.calls.map((call: any[]) => String(call[1])).join("\n");
}

function patchedKeys(store: ReturnType<typeof createMockStore>): string[] {
  return store.updateTask.mock.calls.flatMap((call: any[]) => Object.keys((call[1] ?? {}) as Record<string, unknown>));
}

describe("graph executor: a Plan Review lane refuses malformed metadata without replanning", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });

  it("preserves the named value instead of collapsing it to the provider-failure hold", async () => {
    const requestFix = vi.fn(async () => true);
    const records: unknown[] = [];
    const executor = new WorkflowGraphExecutor({
      handlers: {
        prompt: async (node) => node.id === "plan-review-step"
          ? {
              outcome: "failure",
              value: MALFORMED,
              contextPatch: { output: `Code Review refused: ${READONLY_MCP_SERVERS_FIELD} carries 1 unusable element.` },
            }
          : { outcome: "success" },
      },
      recordWorkflowStepResult: async (_taskId, result) => { records.push(result); },
      requestPreMergeOptionalStepFix: requestFix,
    });

    const result = await executor.run(
      { id: "FN-771", enabledWorkflowSteps: ["plan-review"] } as TaskDetail,
      settingsOn(),
      BUILTIN_CODING_WORKFLOW_IR,
    );

    // The value an operator reads in the Workflow tab must name the defect, not a provider outage.
    expect(result.context["node:plan-review:value"]).toBe(MALFORMED);
    expect(result.outcome).toBe("failure");
    // (1)+(2) Neither the replan lane nor the remediation seam may claim this card.
    expect(requestFix).not.toHaveBeenCalled();
    expect(result.visitedNodeIds).not.toContain("plan-replan");
    expect(result.visitedNodeIds).not.toContain("execute");
    // The refusal text survives into the recorded step row instead of being replaced by an echo.
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        workflowStepId: "plan-review",
        status: "failed",
        output: expect.stringContaining(READONLY_MCP_SERVERS_FIELD),
      }),
    ]));
  });

  it("keeps its two neighbors routing exactly as before (negative controls)", async () => {
    const cases: Array<[string, string]> = [
      ["exception", PLAN_REVIEW_PROVIDER_FAILURE_HOLD_VALUE],
      [DEPENDENCY_BOOTSTRAP_CONFIGURATION_REQUIRED_VALUE, DEPENDENCY_BOOTSTRAP_CONFIGURATION_REQUIRED_VALUE],
      ["required-artifact-read-failed:PROMPT.md", PLAN_REVIEW_PROVIDER_FAILURE_HOLD_VALUE],
    ];
    for (const [nodeValue, expectedHold] of cases) {
      const requestFix = vi.fn(async () => true);
      const executor = new WorkflowGraphExecutor({
        handlers: {
          prompt: async (node) => node.id === "plan-review-step"
            ? { outcome: "failure", value: nodeValue, contextPatch: { output: "neighbour control" } }
            : { outcome: "success" },
        },
        requestPreMergeOptionalStepFix: requestFix,
      });

      const result = await executor.run(
        { id: "FN-771", enabledWorkflowSteps: ["plan-review"] } as TaskDetail,
        settingsOn(),
        BUILTIN_CODING_WORKFLOW_IR,
      );

      expect(result.context["node:plan-review:value"]).toBe(expectedHold);
      expect(requestFix).not.toHaveBeenCalled();
      expect(result.visitedNodeIds).not.toContain("plan-replan");
    }
  });

  it("still sends a real reviewer REVISE into remediation, so the new arm is not a swallowing arm", async () => {
    const requestFix = vi.fn(async () => true);
    const ir: WorkflowIr = {
      version: "v2",
      name: "revise-control",
      columns: [{ id: "work", name: "Work", traits: [] }],
      nodes: [
        { id: "start", kind: "start" },
        {
          id: "plan-review",
          kind: "optional-group",
          config: {
            name: "Plan Review",
            defaultOn: true,
            template: { nodes: [{ id: "plan-review-step", kind: "prompt", config: { prompt: "review" } }], edges: [] },
          },
        },
        { id: "end", kind: "end" },
      ],
      edges: [{ from: "start", to: "plan-review" }, { from: "plan-review", to: "end" }],
    };
    const executor = new WorkflowGraphExecutor({
      handlers: {
        prompt: async (node) => node.id === "plan-review-step"
          ? { outcome: "success", value: "REVISE", contextPatch: { output: "Plan is missing step 3" } }
          : { outcome: "success" },
      },
      requestPreMergeOptionalStepFix: requestFix,
    });

    await executor.run({ id: "FN-771R", enabledWorkflowSteps: ["plan-review"] } as TaskDetail, settingsOn(), ir);

    expect(requestFix).toHaveBeenCalledWith("FN-771R", expect.objectContaining({ verdict: "REVISE" }));
  });
});

describe("graph-failure owner: the malformed-metadata value holds for operator repair", () => {
  beforeEach(() => {
    resetExecutorMocks();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes no status, no column, and no retry budget, and names the field plus the count in History", async () => {
    const task = planReviewTask();
    const { store, executor } = harness(task);

    await (executor as any).handleGraphFailure(task, graphResult(MALFORMED));

    expect(task.status).toBeNull();
    expect(task.error).toBeNull();
    expect(task.column).toBe("in-progress");
    expect(patchedKeys(store)).not.toContain("graphResumeRetryCount");
    expect(patchedKeys(store)).not.toContain("status");
    expect(patchedKeys(store)).not.toContain("column");
    expect(store.updateTask).not.toHaveBeenCalledWith(task.id, expect.objectContaining({ status: "needs-replan" }));
    expect(store.moveTask).not.toHaveBeenCalled();
    // The card's History line is the operator surface: which field, how many entries, whose repair it is.
    const history = logText(store);
    expect(history).toContain(READONLY_MCP_SERVERS_FIELD);
    expect(history).toContain("1");
    expect(history).toContain("workflow definition");
    // No resume is scheduled: re-dispatch would re-arrive at the identical refusal.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(store.getTask.mock.calls.length).toBeLessThan(20);
  });

  it("reports an unknown count honestly when the value carries no count (the count-less payload shape)", async () => {
    const task = planReviewTask();
    const { store, executor } = harness(task);

    await (executor as any).handleGraphFailure(
      task,
      graphResult(`workflow-metadata-invalid:${READONLY_MCP_SERVERS_FIELD}`),
    );

    const history = logText(store);
    expect(history).toContain(READONLY_MCP_SERVERS_FIELD);
    expect(history).toContain("one or more unusable");
    expect(patchedKeys(store)).not.toContain("graphResumeRetryCount");
  });

  it("keeps the dependency-bootstrap hold and the provider-failure hold on their own arms", async () => {
    const dependencyTask = planReviewTask();
    const dependency = harness(dependencyTask);
    await (dependency.executor as any).handleGraphFailure(
      dependencyTask,
      graphResult(DEPENDENCY_BOOTSTRAP_CONFIGURATION_REQUIRED_VALUE),
    );
    expect(logText(dependency.store)).toContain("Dependency bootstrap requires project configuration");
    expect(patchedKeys(dependency.store)).not.toContain("graphResumeRetryCount");

    const providerTask = planReviewTask();
    const provider = harness(providerTask);
    await (provider.executor as any).handleGraphFailure(
      providerTask,
      graphResult(PLAN_REVIEW_PROVIDER_FAILURE_HOLD_VALUE),
    );
    // The neighbor that DOES spend the budget still spends it: the new arm did not absorb it.
    expect(provider.store.updateTask.mock.calls
      .map((call: any[]) => call[1] as Record<string, unknown>)
      .filter((patch) => patch?.graphResumeRetryCount !== undefined)).toEqual([{ graphResumeRetryCount: 1 }]);
  });
});
