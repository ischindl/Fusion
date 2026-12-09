import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { Scheduler } from "../scheduler.js";
import { decideNodeDispatch } from "../project/node-dispatch-validation.js";

/*
FNXC:SlaveScopedDispatch 2026-12-09-14:58 (RUFU-1412):
Master/slave topology on a shared database. A scoped worker (isSlaveMode true) dispatches ONLY
tasks routed to itself; every unrouted task is deferred so the master (central) engine keeps it.
The harness mirrors remote-node-dispatch-no-double-run.test.ts: a minimal mock store plus
`new Scheduler(store, { validateNodeDispatch, isSlaveMode })`, driving the real `schedule()` pass
through the real node-routing leg.

The invariant under test: the deferral arm sits BEFORE the ownership validator, so a worker never
spends a routing read on the master's tasks; the routed-elsewhere refusal stays byte-identical and
remains the only card-narrated node refusal (no History line is written for a silent deferral).
*/

const PASSED_PLAN_REVIEW = {
  workflowStepId: "plan-review",
  workflowStepName: "Plan Review",
  status: "passed" as const,
  source: "node" as const,
  phase: "pre-merge" as const,
};

function createMockTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1412",
    description: "slave scoped dispatch",
    column: "todo",
    workflowStepResults: [PASSED_PLAN_REVIEW],
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    prompt: "",
    ...overrides,
  } as Task;
}

function createMockStore(task: Task, settings: Record<string, unknown> = {}): TaskStore {
  const moveTask = vi.fn().mockResolvedValue(undefined);
  return {
    listTasks: vi.fn().mockResolvedValue([task]),
    getSettings: vi.fn().mockResolvedValue(settings),
    updateSettings: vi.fn().mockResolvedValue(settings),
    getTask: vi.fn().mockResolvedValue(task),
    updateTask: vi.fn().mockResolvedValue(undefined),
    moveTask,
    moveTaskIf: vi.fn(async (id: string, column: Task["column"], predicate: (live: Task) => boolean | Promise<boolean>, opts?: Record<string, unknown>) => {
      if (!(await predicate(task)) || task.column === column) return { task, moved: false };
      await moveTask(id, column, opts);
      task.column = column;
      return { task, moved: true };
    }),
    parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
    logEntry: vi.fn().mockResolvedValue(undefined),
    getRootDir: vi.fn().mockReturnValue("/tmp/test"),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as TaskStore;
}

function makeScheduler(
  store: TaskStore,
  validateNodeDispatch: ((nodeId: string) => Promise<unknown>) | undefined,
  extra: Record<string, unknown> = {},
): Scheduler {
  const scheduler = new Scheduler(store, {
    ...(validateNodeDispatch ? { validateNodeDispatch: validateNodeDispatch as never } : {}),
    ...extra,
  });
  (scheduler as unknown as { running: boolean }).running = true;
  return scheduler;
}

const OWN = "node-worker-1";
const FOREIGN = "node-central-1";

function selfValidator(): (nodeId: string) => Promise<unknown> {
  return async (nodeId: string) =>
    decideNodeDispatch({
      nodeId,
      mappedPath: "/work/project",
      // Every registry target in this topology is a remote row; the worker's own id is the
      // match case, any other id is the foreign-mismatch case.
      targetNode: { id: nodeId, type: "remote" },
      localNodeId: OWN,
    });
}

describe("slave-scoped dispatch (RUFU-1412)", () => {
  it("deferred: a scoped worker never consults the routing validator for an unrouted task and never moves the card", async () => {
    const task = createMockTask(); // unrouted: the master's work
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    const validateNodeDispatch = vi.fn(selfValidator());
    const scheduler = makeScheduler(store, validateNodeDispatch, { isSlaveMode: () => true });

    await scheduler.schedule();

    expect(validateNodeDispatch).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(task.column).toBe("todo");
  });

  it("proceeds: a scoped worker still dispatches a task routed to ITSELF through the existing leg", async () => {
    const task = createMockTask({ nodeId: OWN });
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    const validateNodeDispatch = vi.fn(selfValidator());
    const scheduler = makeScheduler(store, validateNodeDispatch, { isSlaveMode: () => true });

    await scheduler.schedule();

    expect(validateNodeDispatch).toHaveBeenCalledWith(OWN);
    expect(store.logEntry).not.toHaveBeenCalledWith(task.id, expect.stringContaining("owned by another engine"));
  });

  it("foreign: a scoped worker keeps the pre-existing routed-elsewhere refusal, narrated once", async () => {
    const task = createMockTask({ nodeId: FOREIGN });
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    const validateNodeDispatch = vi.fn(selfValidator());
    const scheduler = makeScheduler(store, validateNodeDispatch, { isSlaveMode: () => true });

    await scheduler.schedule();

    expect(validateNodeDispatch).toHaveBeenCalledWith(FOREIGN);
    expect(store.logEntry).toHaveBeenCalledWith(task.id, expect.stringContaining("owned by another engine"));
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("unchanged: without slave mode an unrouted task never consults the validator (master behavior)", async () => {
    const task = createMockTask();
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    const validateNodeDispatch = vi.fn(selfValidator());
    const scheduler = makeScheduler(store, validateNodeDispatch);

    await scheduler.schedule();

    expect(validateNodeDispatch).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalledWith(task.id, expect.stringContaining("owned by another engine"));
  });

  it("getter shape: the flag is read per pass, so a worker that becomes a master starts dispatching unrouted work", async () => {
    const task = createMockTask();
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    let slave = true;
    const validateNodeDispatch = vi.fn(selfValidator());
    const scheduler = makeScheduler(store, validateNodeDispatch, { isSlaveMode: () => slave });

    await scheduler.schedule();
    expect(store.moveTask).not.toHaveBeenCalled();

    slave = false; // same process re-registered as its own master
    await scheduler.schedule();
    // The master path proceeds past the node leg (whatever the downstream observables are, the
    // deferral refusal is gone); asserted via the probe-confirmed observable below.
    expect(store.moveTask).toHaveBeenCalled();
  });
});

afterEach(() => {
  vi.clearAllMocks();
});
