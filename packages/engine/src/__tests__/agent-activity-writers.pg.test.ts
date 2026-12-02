/*
FNXC:AgentActivityStream 2026-08-09-19:03:
The engine owns handoff production wiring but reaches the outbox through TaskStore. Exercise that
real facade against PostgreSQL so a mocked recordAgentActivity method cannot masquerade as durable
writer coverage.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { queryAgentActivityEvents } from "../../../core/src/task-store/async/async-agent-activity.js";
import { TaskExecutor } from "../executor.js";
import { completeTask } from "../merger.js";
import { SelfHealingManager } from "../self-healing.js";
import { WorkflowGraphTaskRunner } from "../workflows/workflow-graph-task-runner.js";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../../core/src/__test-utils__/pg-test-harness.js";
import "./executor-test-helpers.js";

/*
FNXC:PgTestNamingContract 2026-11-23-04:50 (RUFU-869):
This file is the PostgreSQL half of what was a single file until this card, and its suffix is now the
statement of why it may require a database. The misrouting that motivated the split: register record 17
of docs/solutions/test-failures/suite-only-flakes-observed-register.md booked the combined file as an
"assertion flake" while the reported direct run was PostgresError: password authentication failed for
user "schindler" with every assertion intact, and scripts/check-quarantine-ledger.mjs quarantines by
whole file with a per-file vitest exclude - so that verdict silently disabled the database-free cases
as well. Those cases are agent-activity-writers.test.ts now and run with no database present. Every
case below is byte-identical to the block that moved, and register record 17's File: pointer names
this file. scripts/check-pg-test-naming.mjs refuses a plain name for them if they ever move back.
*/

pgDescribe("engine agent activity durable writer", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_engine_agent_activity",
    projectId: "proj_engine_agent_activity",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /*
  FNXC:AgentActivityStream 2026-08-09-21:19:
  Task start is emitted inside the executor's real implementation phase, not graph routing.
  Stop at its normal unmet-dependency exit immediately after startup so this PostgreSQL test proves
  the production run-context choke point without starting an agent or creating a worktree.
  */
  it("persists task start from the real executor implementation path", async () => {
    const task = await h.createTestTask();
    const liveTask = {
      ...await h.store().moveTask(task.id, "in-progress", { moveSource: "agent" }),
      dependencies: ["FN-blocking-activity"],
    } as any;
    const store = Object.assign(Object.create(h.store()), {
      listTasks: vi.fn().mockResolvedValue([{ id: "FN-blocking-activity", column: "todo" }]),
    }) as any;
    const executor = new TaskExecutor(store, h.rootDir());
    const workEngine = vi.spyOn(executor as any, "maybeDispatchWorkflowWorkEngine").mockResolvedValue(false);

    try {
      await (executor as any).runImplementation(liveTask, vi.fn());
    } finally {
      workEngine.mockRestore();
      /*
      FNXC:AgentActivityStream 2026-08-09-21:19:
      Constructor listeners are production lifecycle resources; remove them in this direct
      implementation-path test so the shared harness cannot retain a stale executor.
      */
      (executor as any).unregisterTaskMoveDisposer?.();
    }

    const { events } = await queryAgentActivityEvents(h.layer(), { taskId: task.id, type: "task:started" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "task:started",
      taskId: task.id,
      agentId: "executor",
      agentAttribution: "lane",
    });
    expect(events[0]?.metadata?.runId).toMatch(/^exec-/);
  });

  it("persists the real executor review handoff through TaskStore", async () => {
    const task = await h.createTestTask();
    const executableTask = await h.store().moveTask(task.id, "in-progress", { moveSource: "agent" });
    const executor = new TaskExecutor(h.store(), h.rootDir());

    await (executor as any).handoffTaskToReview(executableTask, "review-handoff-requested", "exec-KB-001-1234567890-abcd");

    const { events } = await queryAgentActivityEvents(h.layer(), { taskId: task.id });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "task:handed-off",
      taskId: task.id,
      agentId: "executor",
      agentAttribution: "lane",
      metadata: {
        runId: "exec-KB-001-1234567890-abcd",
        reason: "review-handoff-requested",
        source: "executor",
      },
    });
  });

  it("persists a terminal graph gate through the production TaskStore outbox facade", async () => {
    const task = await h.createTestTask();
    const liveTask = {
      ...task,
      assignedAgentId: undefined,
      workflowStepResults: [],
      column: "in-progress",
    } as any;
    /*
    FNXC:AgentActivityStream 2026-08-09-19:21:
    Keep graph-routing dependencies narrow, but inherit recordAgentActivity from the live
    PostgreSQL TaskStore. This proves the terminal sink reaches the durable outbox rather than
    only satisfying a mocked facade expectation.
    */
    const store = Object.assign(Object.create(h.store()), {
      on: vi.fn(),
      getRootDir: vi.fn().mockReturnValue(h.rootDir()),
      getTask: vi.fn().mockResolvedValue(liveTask),
      updateTask: vi.fn().mockImplementation(async (_taskId: string, patch: object) => {
        Object.assign(liveTask, patch);
        return liveTask;
      }),
      getSettings: vi.fn().mockResolvedValue({ experimentalFeatures: { workflowGraphExecutor: true } }),
      getTaskWorkflowSelectionAsync: vi.fn().mockResolvedValue({ workflowId: "WF-activity", stepIds: [] }),
      getWorkflowDefinition: vi.fn().mockResolvedValue({ id: "WF-activity", ir: { version: "v1", name: "Activity", nodes: [], edges: [] } }),
      listWorkflowWorkItemsForTask: vi.fn().mockResolvedValue([]),
    }) as any;
    const executor = new TaskExecutor(store, h.rootDir());
    const run = vi.spyOn(WorkflowGraphTaskRunner.prototype, "run").mockImplementation(async function (_task, _settings, _startNode, context) {
      await (this as any).deps.recordWorkflowStepResult(task.id, {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "passed",
        startedAt: "2026-08-09T20:16:00.000Z",
        completedAt: "2026-08-09T20:16:01.000Z",
      });
      return { disposition: "completed", outcome: "success", visitedNodeIds: ["code-review"] } as any;
    });

    try {
      await (executor as any).executeWorkflowGraph(liveTask);
    } finally {
      run.mockRestore();
    }

    const { events } = await queryAgentActivityEvents(h.layer(), { taskId: task.id, type: "workflow:gate-passed" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "workflow:gate-passed",
      agentId: "executor",
      agentAttribution: "lane",
      taskId: task.id,
      metadata: { stepId: "code-review", status: "passed", attempt: 0 },
    });
  });

  /*
  FNXC:AgentActivityStream 2026-08-09-21:19:
  Completion is the merger's shared finalization sink for every successful merge path. Export the
  narrow orchestration seam so this PostgreSQL test can prove its real durable write without
  simulating git, network, or an AI merge session.
  */
  it("persists task completion through the merger finalization path", async () => {
    const task = await h.createTestTask();
    /* FNXC:RequiredPreMergeSteps 2026-08-23-00:20: this asserts agent-activity persistence on
       completion, not review gating. The shared harness task carries the workflow's default-on
       optional groups with no results, so the done-transition door refused it before the writer
       under test ran. Declaring no optional gates states this fixture's intent. */
    await h.store().updateTask(task.id, { enabledWorkflowSteps: [] });
    const settings = await h.store().getSettings();
    await h.store().moveTask(task.id, "in-progress", { moveSource: "agent" });
    await h.store().moveTask(task.id, "in-review", { moveSource: "agent" });

    await completeTask(h.store(), task.id, { merged: true, commitSha: "a".repeat(40) } as any);

    const { events } = await queryAgentActivityEvents(h.layer(), { taskId: task.id, type: "task:completed" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "task:completed",
      taskId: task.id,
      agentId: "merger",
      agentAttribution: "lane",
      metadata: { sha: "a".repeat(40), strategy: settings.mergeStrategy },
    });
  });

  it("persists a self-healing review handoff through the production outbox facade", async () => {
    const task = await h.createTestTask();
    const store = Object.assign(Object.create(h.store()), {
      /*
      FNXC:AgentActivityStream 2026-08-09-21:19:
      The transition itself is covered by focused self-healing tests. Avoid scheduling its unrelated
      asynchronous merge-worktree follow-up here; recordAgentActivity remains the real PostgreSQL
      facade this production writer must use.
      */
      handoffToReview: vi.fn().mockResolvedValue({ ...task, column: "in-review" }),
      // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
      workflowDefinitionEpoch: vi.fn(() => 0),
    }) as any;
    const manager = new SelfHealingManager(store, { rootDir: h.rootDir() });

    try {
      await (manager as any).handoffTaskToReview(task.id, "completed-task-recovered");
    } finally {
      manager.stop();
    }

    const { events } = await queryAgentActivityEvents(h.layer(), { taskId: task.id, type: "task:handed-off" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      agentId: "executor",
      agentAttribution: "lane",
      metadata: { reason: "completed-task-recovered", source: "self-healing" },
    });
  });
});
