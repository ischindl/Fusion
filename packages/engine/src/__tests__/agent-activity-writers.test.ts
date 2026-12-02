import { describe, expect, it, vi } from "vitest";
import { isTerminalStepResult } from "@fusion/core";
import { TaskExecutor, resolveWorkflowGateActivityClaim } from "../executor.js";
import { SelfHealingManager } from "../self-healing.js";
import { WorkflowGraphTaskRunner } from "../workflows/workflow-graph-task-runner.js";
import "./executor-test-helpers.js";

/*
FNXC:PgTestNamingContract 2026-11-23-06:10 (RUFU-869):
This suite is the database-free half; the PostgreSQL half moved to agent-activity-writers.pg.test.ts.
The two halves shared one file until this card, and that is the shape the 14-day flaky-test deletion
ratchet cannot survive: scripts/check-quarantine-ledger.mjs quarantines by whole file with a per-file
vitest exclude, so a lane misrouting on the database half silently disabled these tests too. Register
record 17 of docs/solutions/test-failures/suite-only-flakes-observed-register.md booked the combined
file as an "assertion flake" while the reported direct run was PostgresError: password authentication
failed for user "schindler" with every assertion here intact. A filename is now the statement of which
lane a file belongs to, and scripts/check-pg-test-naming.mjs refuses this half if a PostgreSQL hook
ever comes back to it.
*/

/*
FNXC:AgentActivityStream 2026-08-09-12:59:
Drive the executor's review-handoff choke point rather than a copied helper. The store facade is
its production seam, so this guards the event against a future refactor that only wires test-only
or optional core-store dependencies.
*/
describe("engine agent activity writers", () => {
  it("prefers the routed workflow reviewer over the task assignee for gate attribution", () => {
    const claim = resolveWorkflowGateActivityClaim("agent-reviewer", "agent-assignee");

    expect(claim.agentId).toBe("agent-reviewer");
    expect(claim.claimedAttribution).toBe("agent");
  });

  it("falls back to the engine lane only when no workflow principal is available", () => {
    const claim = resolveWorkflowGateActivityClaim(undefined, undefined);

    expect(claim.agentId).toBe("executor");
    expect(claim.claimedAttribution).toBe("lane");
  });

  it("preserves a routed reviewer through the graph gate-result lifecycle", async () => {
    const task = {
      id: "FN-8864",
      assignedAgentId: "agent-assignee",
      description: "activity",
      column: "in-progress",
      dependencies: [],
      steps: [],
      currentStep: 0,
    } as any;
    const store = {
      on: vi.fn(),
      getRootDir: vi.fn().mockReturnValue("/repo"),
      getTask: vi.fn().mockResolvedValue(task),
      updateTask: vi.fn().mockResolvedValue(task),
      getSettings: vi.fn().mockResolvedValue({ experimentalFeatures: { workflowGraphExecutor: true } }),
      getTaskWorkflowSelectionAsync: vi.fn().mockResolvedValue({ workflowId: "WF-activity", stepIds: [] }),
      getWorkflowDefinition: vi.fn().mockResolvedValue({
        id: "WF-activity",
        ir: { version: "v1", name: "Activity", nodes: [], edges: [] },
      }),
      listWorkflowWorkItemsForTask: vi.fn().mockResolvedValue([]),
      recordAgentActivity: vi.fn().mockResolvedValue({ seq: "1" }),
    } as any;
    const agentStore = {
      workflowProjectId: "/repo",
      acquireWorkflowSessionCapacity: vi.fn().mockResolvedValue("acquired"),
      releaseWorkflowSessionCapacity: vi.fn().mockResolvedValue(undefined),
      listAgents: vi.fn().mockResolvedValue([
        { id: "agent-assignee", state: "active", roles: ["executor"] },
        { id: "agent-reviewer", state: "active", roles: ["reviewer"] },
      ]),
    };
    const executor = new TaskExecutor(store, "/repo", { agentStore: agentStore as any });
    let preflightResult: unknown;
    let terminalResult = false;
    let lifecycleError: unknown;
    const run = vi.spyOn(WorkflowGraphTaskRunner.prototype, "run").mockImplementation(async function (_task, _settings, _startNode, context) {
      try {
        const graphContext = context ?? {};
        const node = {
          id: "code-review",
          kind: "prompt",
          reviewerAgentId: "agent-reviewer",
          config: { workflowRole: "reviewer" },
        } as any;
        preflightResult = await (this as any).deps.beforeNodeExecution(node, task, graphContext);
        if (preflightResult) return { disposition: "suspended", outcome: "failure", visitedNodeIds: [] } as any;
        const result = {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          status: "passed",
          startedAt: "2026-08-09T13:43:00.000Z",
          completedAt: "2026-08-09T13:44:00.000Z",
        };
        terminalResult = isTerminalStepResult(result);
        /*
        FNXC:AgentActivityStream 2026-08-09-13:59:
        Reproduce production ordering: the graph releases its per-attempt principal before the
        terminal lifecycle sink, so attribution must survive outside the live-principal map.
        */
        (graphContext["workflow:release-principal"] as (() => void) | undefined)?.();
        await (this as any).deps.recordWorkflowStepResult(task.id, result);
        return { disposition: "completed", outcome: "success", visitedNodeIds: ["code-review"] } as any;
      } catch (error) {
        lifecycleError = error;
        return { disposition: "failed", outcome: "failure", visitedNodeIds: [] } as any;
      }
    });

    try {
      expect((executor as any).store.recordAgentActivity).toBe(store.recordAgentActivity);
      await (executor as any).executeWorkflowGraph(task);
      expect(run).toHaveBeenCalledTimes(1);
      expect(preflightResult).toBeUndefined();
      expect(lifecycleError).toBeUndefined();
      expect(terminalResult).toBe(true);
      expect(store.recordAgentActivity).toHaveBeenCalledWith(expect.objectContaining({
        type: "workflow:gate-passed",
        attributionClaim: expect.objectContaining({ agentId: "agent-reviewer", claimedAttribution: "agent" }),
        taskId: "FN-8864",
      }));
    } finally {
      run.mockRestore();
    }
  });

  it("gives workflow-gate retries distinct durable identities and ordinals", async () => {
    const task = {
      id: "FN-8864",
      assignedAgentId: "agent-reviewer",
      description: "activity",
      column: "in-progress",
      dependencies: [],
      steps: [],
      currentStep: 0,
      workflowStepResults: [],
    } as any;
    const store = {
      on: vi.fn(),
      getRootDir: vi.fn().mockReturnValue("/repo"),
      getTask: vi.fn().mockResolvedValue(task),
      updateTask: vi.fn().mockImplementation(async (_taskId, patch) => {
        Object.assign(task, patch);
        return task;
      }),
      getSettings: vi.fn().mockResolvedValue({ experimentalFeatures: { workflowGraphExecutor: true } }),
      getTaskWorkflowSelectionAsync: vi.fn().mockResolvedValue({ workflowId: "WF-activity", stepIds: [] }),
      getWorkflowDefinition: vi.fn().mockResolvedValue({ id: "WF-activity", ir: { version: "v1", name: "Activity", nodes: [], edges: [] } }),
      listWorkflowWorkItemsForTask: vi.fn().mockResolvedValue([]),
      recordAgentActivity: vi.fn().mockResolvedValue({ seq: "1" }),
    } as any;
    const executor = new TaskExecutor(store, "/repo", {
      agentStore: {
        workflowProjectId: "/repo",
        acquireWorkflowSessionCapacity: vi.fn().mockResolvedValue("acquired"),
        releaseWorkflowSessionCapacity: vi.fn().mockResolvedValue(undefined),
        listAgents: vi.fn().mockResolvedValue([{ id: "agent-reviewer", state: "active", roles: ["reviewer"] }]),
      } as any,
    });
    let runCount = 0;
    const run = vi.spyOn(WorkflowGraphTaskRunner.prototype, "run").mockImplementation(async function (_task, _settings, _startNode, context) {
      runCount++;
      const startedAt = `2026-08-09T14:2${runCount}:00.000Z`;
      await (this as any).deps.recordWorkflowStepResult(task.id, {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "failed",
        startedAt,
        completedAt: `2026-08-09T14:2${runCount}:01.000Z`,
      });
      return { disposition: "completed", outcome: "failure", visitedNodeIds: ["code-review"] } as any;
    });

    try {
      // Exceed the bounded five-entry history. The durable identity must still retain every
      // later retry rather than reusing the capped priorAttempts length.
      for (let attempt = 0; attempt < 7; attempt++) {
        await (executor as any).executeWorkflowGraph(task);
      }

      expect(task.workflowStepResults[0]?.priorAttempts).toHaveLength(5);
      const gateEvents = store.recordAgentActivity.mock.calls
        .map(([input]: [any]) => input)
        .filter((input: any) => input.type === "workflow:gate-failed");
      expect(gateEvents).toHaveLength(7);
      expect(gateEvents.map((input: any) => input.discriminator)).toEqual([
        "code-review:2026-08-09T14:21:00.000Z",
        "code-review:2026-08-09T14:22:00.000Z",
        "code-review:2026-08-09T14:23:00.000Z",
        "code-review:2026-08-09T14:24:00.000Z",
        "code-review:2026-08-09T14:25:00.000Z",
        "code-review:2026-08-09T14:26:00.000Z",
        "code-review:2026-08-09T14:27:00.000Z",
      ]);
    } finally {
      run.mockRestore();
    }
  });

  it("deduplicates replayed self-healing handoffs on the durable handoff transition", async () => {
    const task = {
      id: "FN-8864",
      assignedAgentId: "agent-deadbeef",
      column: "in-review",
      updatedAt: "2026-08-09T14:07:00.000Z",
      autoMerge: true,
    } as any;
    const store = {
      handoffToReview: vi.fn().mockResolvedValue(task),
      getSettings: vi.fn().mockResolvedValue({}),
      recordAgentActivity: vi.fn().mockResolvedValue({ seq: "1" }),
      // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
      workflowDefinitionEpoch: vi.fn(() => 0),
    } as any;
    const manager = new SelfHealingManager(store, { rootDir: "/repo" });

    try {
      await (manager as any).handoffTaskToReview(task.id, "stuck-no-progress-churn");
      await (manager as any).handoffTaskToReview(task.id, "stuck-no-progress-churn");

      expect(store.recordAgentActivity).toHaveBeenCalledTimes(2);
      const [first, replay] = store.recordAgentActivity.mock.calls.map(([input]: [any]) => input);
      expect(first).toEqual(expect.objectContaining({
        type: "task:handed-off",
        taskId: task.id,
        discriminator: "2026-08-09T14:07:00.000Z:stuck-no-progress-churn",
        metadata: expect.objectContaining({ source: "self-healing", reason: "stuck-no-progress-churn" }),
      }));
      expect(replay.discriminator).toBe(first.discriminator);
    } finally {
      manager.stop();
    }
  });

  it("records one handoff event after the real handoff transition", async () => {
    const task = { id: "FN-8864", assignedAgentId: "agent-deadbeef", description: "activity", column: "in-progress", dependencies: [], steps: [], currentStep: 0 } as any;
    const store = {
      on: vi.fn(),
      handoffToReview: vi.fn().mockResolvedValue({ ...task, column: "in-review" }),
      getSettings: vi.fn().mockResolvedValue({}),
      recordAgentActivity: vi.fn().mockResolvedValue({ seq: "1" }),
    } as any;
    const executor = new TaskExecutor(store, "/repo");

    await (executor as any).handoffTaskToReview(task, "review-handoff-requested", "exec-FN-8864-1234567890-abcd");

    expect(store.handoffToReview).toHaveBeenCalledWith("FN-8864", expect.any(Object));
    expect(store.recordAgentActivity).toHaveBeenCalledTimes(1);
    expect(store.recordAgentActivity).toHaveBeenCalledWith(expect.objectContaining({
      type: "task:handed-off",
      taskId: "FN-8864",
      discriminator: "exec-FN-8864-1234567890-abcd:review-handoff-requested",
      metadata: { runId: "exec-FN-8864-1234567890-abcd", reason: "review-handoff-requested", source: "executor" },
    }));
  });
});
