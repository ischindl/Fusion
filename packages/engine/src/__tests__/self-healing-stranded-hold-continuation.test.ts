import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveColumnFlags, type Settings, type Task, type TaskStore, type WorkflowIr, type WorkflowWorkItem } from "@fusion/core";

const { recordRunAuditEventMock, resolveWorkflowIrForTaskMock } = vi.hoisted(() => ({
  recordRunAuditEventMock: vi.fn(async () => undefined),
  resolveWorkflowIrForTaskMock: vi.fn(),
}));
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveWorkflowIrForTask: resolveWorkflowIrForTaskMock,
}));
vi.mock("../util/run-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../util/run-audit.js")>()),
  createRunAuditor: vi.fn(() => ({ database: recordRunAuditEventMock })),
}));

import { SelfHealingManager, type SelfHealingOptions } from "../self-healing.js";
import { InProcessRuntime } from "../runtimes/in-process-runtime.js";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";
import { evaluateStrandedHoldContinuation } from "../plan-review-continuation.js";

const workflow: WorkflowIr = {
  version: "v2", name: "stranded-test", columns: [
    { id: "holding-area", name: "Holding", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "in-progress", name: "Working", traits: [{ trait: "wip" }] },
  ],
  nodes: [
    { id: "start", kind: "start", column: "holding-area" },
    { id: "plan-review", kind: "optional-group", column: "holding-area", config: { defaultOn: true, template: { nodes: [{ id: "reviewer", kind: "prompt", config: { prompt: "Review the plan" } }], edges: [] } } },
  ],
  edges: [{ from: "start", to: "plan-review" }],
};

function strandedTask(overrides: Partial<Task> = {}): Task {
  const stale = new Date(Date.now() - 120_000).toISOString();
  return {
    id: "FN-8592-test", title: "Real specification", description: "A real task", column: "holding-area",
    dependencies: [], steps: [], currentStep: 0, log: [], createdAt: stale, updatedAt: stale,
    columnMovedAt: stale, workflowStepResults: [], ...overrides,
  } as Task;
}

function storeFor(task: Task, settings: Partial<Settings> = {}) {
  const items: WorkflowWorkItem[] = [];
  return {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false, ...settings } as Settings)),
    listTasks: vi.fn(async () => [task]),
    getTask: vi.fn(async (id: string) => id === task.id ? task : undefined),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch)),
    listWorkflowWorkItemsForTask: vi.fn(async () => items),
    listDueWorkflowWorkItems: vi.fn(async () => items.filter((item) => item.state === "runnable" || item.state === "retrying")),
    seedStrandedPlanReviewContinuation: vi.fn(async (input: any) => {
      const item = { ...input, id: "seeded", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as WorkflowWorkItem;
      items.push(item);
      return { seeded: true, workItemId: item.id };
    }),
    withPlanningLifecycleLock: vi.fn(async (_id: string, callback: () => Promise<unknown>) => callback()),
    getTasksDir: vi.fn(() => ""),
    // FNXC:StrandedHoldContinuation 2026-08-02-00:15: 713e9320b0 routed continuation dispatch through createPlanningContinuationDispatcher, whose capacity gate reads projectId from store.getRootDir(); the mock must expose it so drainWorkflowContinuations does not throw.
    getRootDir: vi.fn(() => "fn8592-project"),
    _items: items,
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as unknown as TaskStore & { _items: WorkflowWorkItem[] };
}

/*
FNXC:StrandedHoldContinuation 2026-07-26-16:55:
These fixtures reproduce the FN-8591 durable shape rather than an abort timing:
a real prompt plus no all-kind active continuation is sufficient for recovery.
They also pin the audit-noise boundary: healthy active ownership is silent.
*/
describe("FN-8592 stranded hold continuation recovery", () => {
  let root = "";
  beforeEach(async () => {
    vi.clearAllMocks();
    root = await mkdtemp(join(tmpdir(), "fusion-fn8592-"));
    resolveWorkflowIrForTaskMock.mockResolvedValue(workflow);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  async function writePrompt(id: string, text = "# Task\n\n## Steps\n\n### Step 0: Real work") {
    const dir = join(root, id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "PROMPT.md"), text);
  }

  it("defers re-seeding while planning owns the card, then recovers after release", async () => {
    const task = strandedTask();
    const store = storeFor(task);
    store.getTasksDir.mockReturnValue(root);
    await writePrompt(task.id);
    const planningIds = new Set([task.id]);
    const manager = new SelfHealingManager(store, {
      rootDir: root,
      getPlanningTaskIds: () => planningIds,
    } as SelfHealingOptions);

    await expect(manager.reconcileStrandedHoldContinuations()).resolves.toBe(0);
    expect(store.seedStrandedPlanReviewContinuation).not.toHaveBeenCalled();

    planningIds.clear();
    await expect(manager.reconcileStrandedHoldContinuations()).resolves.toBe(1);
    expect(store.seedStrandedPlanReviewContinuation).toHaveBeenCalledOnce();
  });

  it("re-seeds a real-spec hold card and records ids-only recovery metadata", async () => {
    const task = strandedTask();
    const store = storeFor(task);
    store.getTasksDir.mockReturnValue(root);
    await writePrompt(task.id);
    const manager = new SelfHealingManager(store, { rootDir: root });

    await expect(manager.reconcileStrandedHoldContinuations()).resolves.toBe(1);
    expect(store.seedStrandedPlanReviewContinuation).toHaveBeenCalledOnce();
    expect(store.withPlanningLifecycleLock).toHaveBeenCalledWith(task.id, expect.any(Function), { holderLabel: "sweep" });
    expect(store._items).toHaveLength(1);
    expect(recordRunAuditEventMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "task:reconcile-stranded-hold-continuation",
      metadata: expect.objectContaining({ taskId: task.id, column: "holding-area" }),
    }));
    expect(JSON.stringify(recordRunAuditEventMock.mock.calls)).not.toContain("Real work");
  });

  it("defers the exact stale null-status persisted-plan episode to lifecycle recovery", () => {
    const stale = new Date(Date.now() - 31 * 60_000).toISOString();
    const task = strandedTask({
      status: null as never,
      steps: [{ name: "Persisted planner step", status: "pending" }],
      updatedAt: stale,
      columnMovedAt: stale,
    });

    expect(evaluateStrandedHoldContinuation({
      task,
      columnFlags: { hold: true, intake: true },
      ir: workflow,
      continuations: [],
      stepResults: [],
      effectiveSettings: {},
      enginePaused: false,
      promptContent: "# Task\n\n## Steps\n\n### Step 0: Persisted planner step",
      live: false,
      stalenessMs: 31 * 60_000,
      graceMs: 60_000,
      now: Date.now(),
    })).toMatchObject({ stranded: false, candidate: false, reason: "planning-recovery-owned" });
  });

  it("treats a Fast hold card as a non-candidate for Plan Review reseeding", () => {
    const task = strandedTask({ executionMode: "fast" });

    expect(evaluateStrandedHoldContinuation({
      task,
      columnFlags: { hold: true },
      ir: workflow,
      continuations: [],
      stepResults: [],
      effectiveSettings: {},
      enginePaused: false,
      promptContent: "# FN-8592-test: Real specification\n\nA Fast request",
      live: false,
      stalenessMs: 120_000,
      graceMs: 60_000,
    })).toMatchObject({ stranded: false, candidate: false, reason: "fast-lane" });
  });

  it("keeps ordinary null-status continuation recovery outside the conservative legacy shape", () => {
    const task = strandedTask({ status: null as never, steps: [] });

    expect(evaluateStrandedHoldContinuation({
      task,
      columnFlags: { hold: true, intake: true },
      ir: workflow,
      continuations: [],
      stepResults: [],
      effectiveSettings: {},
      enginePaused: false,
      promptContent: "# Task\n\n## Steps\n\n### Step 0: Ordinary continuation",
      live: false,
      stalenessMs: 120_000,
      graceMs: 60_000,
      now: Date.now(),
    })).toMatchObject({ stranded: true, candidate: true, reason: "ready" });
  });

  it("drives the repaired continuation through the runtime processor and graph reviewer seam", async () => {
    const task = strandedTask();
    const store = storeFor(task);
    store.getTasksDir.mockReturnValue(root);
    await writePrompt(task.id);
    const manager = new SelfHealingManager(store, { rootDir: root });
    // Optional groups run only when this task's resolved graph selection enables it.
    (task as any).enabledWorkflowSteps = ["plan-review"];

    expect(evaluateStrandedHoldContinuation({ task, columnFlags: { hold: true }, ir: workflow, continuations: [], stepResults: [], effectiveSettings: {}, enginePaused: false, promptContent: "# Task\\n\\n## Steps\\n\\n### Step 0: Real work", live: false, stalenessMs: 120_000, graceMs: 60_000 })).toMatchObject({ stranded: true });
    await expect(manager.reconcileStrandedHoldContinuations()).resolves.toBe(1);

    const reviewer = vi.fn(async () => ({ outcome: "success" as const, value: "APPROVE" }));
    const graph = new WorkflowGraphExecutor({
      handlers: { prompt: reviewer },
      recordWorkflowStepResult: async (_taskId, result) => {
        await store.updateTask(task.id, { workflowStepResults: [result] as any });
      },
    });
    // Invoke the production continuation drain, which selects the seeded row and
    // dispatches it to the graph executor; this is deliberately not a direct
    // reviewer call or a hand-written workflowStepResults fixture.
    const runtime = Object.create(InProcessRuntime.prototype) as any;
    runtime.status = "active";
    runtime.workflowContinuationDrainActive = false;
    runtime.taskStore = store;
    let dispatched!: Promise<unknown>;
    runtime.executor = { execute: vi.fn((dispatchedTask: Task) => {
      dispatched = graph.run(dispatchedTask as any, {} as any, workflow);
      return dispatched;
    }) };
    await runtime.drainWorkflowContinuations();
    await dispatched;

    expect(runtime.executor.execute).toHaveBeenCalledWith(task);
    expect(reviewer).toHaveBeenCalled();
    expect(task.workflowStepResults).toEqual([expect.objectContaining({ workflowStepId: "plan-review", status: "passed" })]);
    expect(evaluateStrandedHoldContinuation({ task, columnFlags: { hold: true }, ir: workflow, continuations: [], stepResults: task.workflowStepResults, effectiveSettings: {}, enginePaused: false, promptContent: "# Task\\n\\n## Steps\\n\\n### Step 0: Real work", live: false, stalenessMs: 120_000, graceMs: 60_000 })).toMatchObject({ candidate: false, reason: "plan-review-passed" });
  });

  /*
  FNXC:TaskContinuationSlotScope 2026-12-04-00:37 (RUFU-1311, correcting 606809753f / RUFU-1315):
  This test asserted that a live row of a FOREIGN kind (`workflow-step`, `merge`, …) makes the sweep leave a
  stranded card alone. `606809753f` removed that contract the same day and deliberately: the guard used a
  state-only scope, so STAS-511 — whose only active row was an unleased `merge`-kind `runnable` row whose row
  clock had not moved for ~40 h — was classified `active-continuation` and never seeded by the sweep that
  exists to seed it. The slot is the unique index, and the index is
  `WHERE kind = 'task' AND state IN (runnable, running, held, retrying)`: a foreign-kind row neither defends
  that slot nor conflicts with the row this sweep inserts.
  That commit left this assertion behind, so `main` carried a red test here and no test anywhere for the new
  behaviour. Both polarities are pinned now, because the pair IS the contract: a foreign row no longer blocks
  the seed, a live `task` row still does.
  */
  it("seeds a stranded card whose only live row is a foreign kind, and skips one with a live task row", async () => {
    const foreign = strandedTask({ id: "FN-foreign-kind" });
    const foreignStore = storeFor(foreign);
    foreignStore.getTasksDir.mockReturnValue(root);
    foreignStore._items.push({ id: "step", taskId: foreign.id, kind: "workflow-step", state: "held" } as WorkflowWorkItem);
    await writePrompt(foreign.id);

    await expect(new SelfHealingManager(foreignStore, { rootDir: root }).reconcileStrandedHoldContinuations()).resolves.toBe(1);
    expect(foreignStore.seedStrandedPlanReviewContinuation).toHaveBeenCalledTimes(1);
  });

  it("still leaves a stranded card alone while a live task-kind continuation defends the slot", async () => {
    const occupied = strandedTask({ id: "FN-task-kind" });
    const occupiedStore = storeFor(occupied);
    occupiedStore.getTasksDir.mockReturnValue(root);
    occupiedStore._items.push({ id: "task-row", taskId: occupied.id, kind: "task", state: "held" } as WorkflowWorkItem);
    await writePrompt(occupied.id);

    await expect(new SelfHealingManager(occupiedStore, { rootDir: root }).reconcileStrandedHoldContinuations()).resolves.toBe(0);
    expect(occupiedStore.seedStrandedPlanReviewContinuation).not.toHaveBeenCalled();
    expect(recordRunAuditEventMock).not.toHaveBeenCalled();
  });

  it("audits but does not repair a globally paused candidate, then recovers once cleared", async () => {
    const task = strandedTask();
    const store = storeFor(task, { globalPause: true });
    store.getTasksDir.mockReturnValue(root);
    await writePrompt(task.id);
    const manager = new SelfHealingManager(store, { rootDir: root });

    await expect(manager.reconcileStrandedHoldContinuations()).resolves.toBe(0);
    expect(store.seedStrandedPlanReviewContinuation).not.toHaveBeenCalled();
    expect(recordRunAuditEventMock).toHaveBeenCalledWith(expect.objectContaining({ type: "task:reconcile-stranded-hold-continuation-no-action", metadata: expect.objectContaining({ reason: "engine-paused" }) }));
    await expect(manager.reconcileStrandedHoldContinuations()).resolves.toBe(0);
    expect(recordRunAuditEventMock).toHaveBeenCalledTimes(1);
    store.getSettings.mockResolvedValue({ globalPause: false, enginePaused: false } as Settings);
    await expect(manager.reconcileStrandedHoldContinuations()).resolves.toBe(1);
  });

  /*
  FNXC:StrandedHoldContinuationRecovery 2026-11-26-20:41 (RUFU-1223):
  Behavior half of the pass summary. A card whose prompt is missing bails with `candidate: false`, which by
  contract writes no run-audit row — that is the legitimate quiet path. What was NOT legitimate was that the
  quiet path was indistinguishable from the sweep never having run: the operator-side question "did anything
  ever look at my card?" had no artifact at all. The summary line is what the question is now answered from.
  */
  it("names what it examined and why each card was not a candidate, so silence is not the only answer", async () => {
    const task = strandedTask();
    const store = storeFor(task);
    store.getTasksDir.mockReturnValue(root);
    // Deliberately no PROMPT.md: the classifier must bail quietly (`prompt-missing`, candidate false).
    const manager = new SelfHealingManager(store, { rootDir: root });
    const seen: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { seen.push(String(args[0])); });

    await expect(manager.reconcileStrandedHoldContinuations()).resolves.toBe(0);
    errorSpy.mockRestore();

    const summary = seen.find((line) => line.includes("Stranded-hold sweep:"));
    expect(summary).toBeDefined();
    expect(summary).toContain("pages=1");
    expect(summary).toContain("examined=1");
    expect(summary).toContain("candidates=0");
    expect(summary).toContain("seeded=0");
    const tally = summary!.slice(summary!.indexOf("silent-bails"));
    /*
    FNXC:StrandedHoldScanCost 2026-12-04-00:37 (RUFU-1311): the sweep line grew a scan-progress tail
    (`truncated= resumedFrom= scanMs=`) because a pass that stops early must say so — 131 truncated passes
    printed nothing here in 24 h. The assertion meant "the bail tally names exactly this one reason", which
    `startsWith` states without pinning whatever the progress tail happens to print.
    */
    expect(tally.startsWith("silent-bails=1 (classifier:prompt-missing=1)")).toBe(true);
    expect(store.seedStrandedPlanReviewContinuation).not.toHaveBeenCalled();
    expect(recordRunAuditEventMock).not.toHaveBeenCalled();
  });
});

/*
FNXC:StrandedHoldPlanningLane 2026-12-07-04:20 (RUFU-1322):
Which lane is the planning lane, measured per lane rather than assumed.

`evaluateStrandedHoldContinuation` opened with `if (!columnFlags.hold) return not-hold-column`, and the
`columnFlags.intake` arm far below it (`planning-recovery-owned`, FNXC:PlanningDependencyReseed
2026-08-04) was therefore DEAD CODE: an intake-trait card could never reach the reason written for it, so
the classifier's published vocabulary named an owner that could never answer. Widening the first guard to
hold OR intake is only honest if the binding constraint underneath still refuses everything else, so every
lane in the list below is asserted, in both directions, from the real trait flags `resolveColumnFlags`
derives. No case here performs a column move; this function classifies and nothing else.
*/
const LANE_IR_COLUMNS = [
  { id: "ideas", name: "Ideas", traits: [{ trait: "intake", config: { autoTriage: false } }] },
  { id: "todo", name: "Planning", traits: [{ trait: "hold", config: { release: "capacity" } }] },
  { id: "in-progress", name: "Working", traits: [{ trait: "wip" }] },
  { id: "in-review", name: "Reviewing", traits: [{ trait: "human-review" }, { trait: "merge-blocker" }] },
  { id: "done", name: "Done", traits: [{ trait: "complete" }] },
];

function laneIr(reviewColumn: string): WorkflowIr {
  return {
    version: "v2",
    name: "lane-reachability",
    columns: LANE_IR_COLUMNS.map((column) => ({ ...column })) as WorkflowIr["columns"],
    nodes: [
      { id: "start", kind: "start", column: "ideas" },
      { id: "plan-review", kind: "optional-group", column: reviewColumn, config: { defaultOn: true } },
    ],
    edges: [{ from: "start", to: "plan-review" }],
  } as unknown as WorkflowIr;
}

function laneCard(column: string): Task {
  const stale = new Date(Date.now() - 120_000).toISOString();
  return {
    id: "RUFU-1322-lane", title: "Real specification", description: "d", column,
    status: null, dependencies: [], steps: [], currentStep: 0, log: [],
    createdAt: stale, updatedAt: stale, columnMovedAt: stale, workflowStepResults: [],
  } as unknown as Task;
}

function classifyLane(column: string, reviewColumn: string) {
  const ir = laneIr(reviewColumn);
  const irColumn = ir.columns.find((entry) => entry.id === column)!;
  return evaluateStrandedHoldContinuation({
    task: laneCard(column),
    columnFlags: resolveColumnFlags(irColumn),
    ir,
    continuations: [],
    stepResults: [],
    effectiveSettings: {},
    enginePaused: false,
    promptContent: "# Task\n\n## Steps\n\n### Step 0: Real measured work",
    live: false,
    stalenessMs: 120_000,
    graceMs: 60_000,
  });
}

describe("stranded-hold classifier lane reachability (RUFU-1322)", () => {
  it("treats the planning hold lane as its own even when its id is the literal `todo`", () => {
    expect(classifyLane("todo", "todo")).toMatchObject({ stranded: true, candidate: true, reason: "ready" });
  });

  it("refuses every lane that is not the planning lane, and does not reach across the seam", () => {
    // WIP, review, and terminal lanes stay refused: this widening is the planning lane and nothing else.
    expect(classifyLane("in-progress", "in-progress")).toMatchObject({ stranded: false, candidate: false, reason: "not-hold-column" });
    expect(classifyLane("in-review", "in-review")).toMatchObject({ stranded: false, candidate: false, reason: "not-hold-column" });
    expect(classifyLane("done", "done")).toMatchObject({ stranded: false, candidate: false, reason: "not-hold-column" });
  });

  it("reaches the planning-recovery-owned arm from an intake lane instead of dying at the lane guard", () => {
    /*
    The shape FNXC:PlanningDependencyReseed wrote this arm for: a pre-U11 planning handoff with a real
    PROMPT, persisted parsed steps, and `null` status resting in the merged intake lane. Before this card
    the first guard returned `not-hold-column` for it and the arm could not fire at all.
    */
    const ir = laneIr("ideas");
    const stale = new Date(Date.now() - 31 * 60_000).toISOString();
    const decision = evaluateStrandedHoldContinuation({
      task: {
        id: "RUFU-1322-intake", title: "Real specification", description: "d", column: "ideas",
        status: null, dependencies: [], steps: [{ name: "Persisted planner step", status: "pending" }],
        currentStep: 0, log: [], createdAt: stale, updatedAt: stale, columnMovedAt: stale,
        workflowStepResults: [],
      } as unknown as Task,
      columnFlags: resolveColumnFlags(ir.columns.find((entry) => entry.id === "ideas")!),
      ir,
      continuations: [],
      stepResults: [],
      effectiveSettings: {},
      enginePaused: false,
      promptContent: "# RUFU-1322-intake\n\n## Steps\n\n### Step 0: Persisted planner step",
      live: false,
      stalenessMs: 31 * 60_000,
      graceMs: 60_000,
      now: Date.now(),
    });
    expect(decision).toMatchObject({ stranded: false, candidate: false, reason: "planning-recovery-owned" });
  });

  it("keeps a card with terminal plan work items continuation-owned instead of handing it to planning-recovery", () => {
    /*
    FNXC:StrandedHandoffOwnerGap 2026-12-08-04:54: the RUFU-1402 shape, the exact
    opposite polarity of the sibling test above. The graph ran (two terminal
    `plan|succeeded` work items) but never produced a plan-review continuation.
    `recoverApprovedTask` REFUSES this shape (its `legacyNullStatusCandidate` arm
    requires zero work items), so guard 10 must NOT claim it as
    `planning-recovery-owned` — that handoff would strand the card between two
    owners that each refuse it. It stays continuation-owned so THIS sweep seeds its
    Plan Review. Before the fix this card classified `planning-recovery-owned` and
    sat 2h+ with no claimant. The `continuations: []` sibling above still pins the
    genuine pre-U11 reseed handoff, so the pair locks both polarities.
    */
    const ir = laneIr("ideas");
    const stale = new Date(Date.now() - 31 * 60_000).toISOString();
    const decision = evaluateStrandedHoldContinuation({
      task: {
        id: "RUFU-1402-shape", title: "Real specification", description: "d", column: "ideas",
        status: null, dependencies: [], steps: [{ name: "Persisted planner step", status: "pending" }],
        currentStep: 0, log: [], createdAt: stale, updatedAt: stale, columnMovedAt: stale,
        workflowStepResults: [],
      } as unknown as Task,
      columnFlags: resolveColumnFlags(ir.columns.find((entry) => entry.id === "ideas")!),
      ir,
      continuations: [
        { id: "plan-1", taskId: "RUFU-1402-shape", kind: "task", state: "succeeded" },
        { id: "plan-2", taskId: "RUFU-1402-shape", kind: "task", state: "succeeded" },
      ] as WorkflowWorkItem[],
      stepResults: [],
      effectiveSettings: {},
      enginePaused: false,
      promptContent: "# RUFU-1402-shape\n\n## Steps\n\n### Step 0: Persisted planner step",
      live: false,
      stalenessMs: 31 * 60_000,
      graceMs: 60_000,
      now: Date.now(),
    });
    expect(decision.reason).not.toBe("planning-recovery-owned");
    expect(decision).toMatchObject({ stranded: true, candidate: true, reason: "ready" });
  });

  it("still refuses a planning-lane card whose Plan Review node is pinned in another column", () => {
    // Built-in shape: plan review is pinned at `todo`, so an intake-lane card is not this sweep's.
    expect(classifyLane("ideas", "todo")).toMatchObject({ stranded: false, candidate: false, reason: "no-pre-release-review" });
    // ...while a card in a lane whose own node lives there is a candidate.
    expect(classifyLane("ideas", "ideas")).toMatchObject({ stranded: true, reason: "ready" });
  });
});
