import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { Scheduler } from "../scheduler.js";
import { decideNodeDispatch, validateProjectNodeMapping } from "../project/node-dispatch-validation.js";

/*
FNXC:RemoteDispatchWire 2026-12-08-09:47:
RUFU-1328 acceptance clause 4 — one executor per routed task. Two layers are proven here:

1. The pure decision (`decideNodeDispatch`): a task routed to a REMOTE node owned by another
   engine is refused with the named code and a reason naming the target node id; the owning
   node's own engine stays free to dispatch and claim; the pre-existing path-mapping refusal
   keeps its old code and reason byte-identical and runs FIRST, so an unmapped node is never
   refused as an ownership mismatch. Fail-open on identity only: an unresolvable local identity
   keeps the mapping-only verdict, never a refusal built on a known mismatch.

2. The scheduler gate: the refusal rides the EXISTING `slot:node-routing` leg, which writes the
   reason to the card's History exactly once per task across repeated blocked polls
   (`wasNodeDispatchValidationBlocked` dedupe) and refuses via `refuseReservation` without moving
   the card. A task with no routing target never consults the validator at all.

The scheduler-level harness mirrors `reliability-interactions/owning-node-unavailable-
interactions.test.ts`: a minimal mock store plus `new Scheduler(store, { validateNodeDispatch })`.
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
    id: "FN-1328",
    description: "remote dispatch ownership",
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

/*
Minimal store: `getTasksDir` is deliberately ABSENT so the filesystem-validation and staleness
legs take their documented minimal-store branch (valid) and the sweep reaches the node-routing
leg without real filesystem I/O.
*/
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

function makeScheduler(store: TaskStore, validateNodeDispatch: (nodeId: string) => Promise<unknown>): Scheduler {
  const scheduler = new Scheduler(store, {
    validateNodeDispatch: validateNodeDispatch as never,
  });
  (scheduler as unknown as { running: boolean }).running = true;
  return scheduler;
}

describe("decideNodeDispatch — pure verdict", () => {
  it("refuses a task routed to a remote node owned by another engine, naming the target node", () => {
    const verdict = decideNodeDispatch({
      nodeId: "node-remote-foreign",
      mappedPath: "/work/project",
      targetNode: { id: "node-remote-foreign", type: "remote" },
      localNodeId: "node-local-1",
    });
    expect(verdict).toEqual({
      allowed: false,
      code: "remote-node-owned-elsewhere",
      reason: expect.stringContaining("node-remote-foreign"),
    });
    if (!verdict.allowed) {
      expect(verdict.reason).toMatch(/remote node node-remote-foreign/);
    }
  });

  it("lets the owning node's own engine dispatch and claim a task routed to itself", () => {
    expect(
      decideNodeDispatch({
        nodeId: "node-local-1",
        mappedPath: "/work/project",
        targetNode: { id: "node-local-1", type: "remote" },
        localNodeId: "node-local-1",
      }),
    ).toEqual({ allowed: true });
  });

  it("fails open on identity: an unresolvable local identity keeps the mapping-only verdict", () => {
    expect(
      decideNodeDispatch({
        nodeId: "node-remote-foreign",
        mappedPath: "/work/project",
        targetNode: { id: "node-remote-foreign", type: "remote" },
        localNodeId: undefined,
      }),
    ).toEqual({ allowed: true });
  });

  it("fails open on identity: getLocalPeerInfo-style unresolvable identity never refuses a known-mapping target", () => {
    // A local-type target is never an ownership mismatch regardless of identity resolution.
    expect(
      decideNodeDispatch({
        nodeId: "node-local-2",
        mappedPath: "/work/project",
        targetNode: { id: "node-local-2", type: "local" },
        localNodeId: undefined,
      }),
    ).toEqual({ allowed: true });
  });

  it("fails open when the target node cannot be resolved at all (mapping present)", () => {
    expect(
      decideNodeDispatch({
        nodeId: "node-unknown",
        mappedPath: "/work/project",
        targetNode: undefined,
        localNodeId: "node-local-1",
      }),
    ).toEqual({ allowed: true });
  });

  it("refuses an unmapped node with the OLD reason, never the ownership refusal, even for a foreign remote target", () => {
    const verdict = decideNodeDispatch({
      nodeId: "node-remote-foreign",
      mappedPath: undefined,
      targetNode: { id: "node-remote-foreign", type: "remote" },
      localNodeId: "node-local-1",
    });
    expect(verdict).toEqual({
      allowed: false,
      code: "missing-project-mapping",
      reason: "Execution blocked: project has no path mapping for node node-remote-foreign",
    });
  });

  it("keeps validateProjectNodeMapping byte-identical for blank mappings", () => {
    expect(
      validateProjectNodeMapping({ nodeId: "node-1", mappedPath: "   " }),
    ).toEqual({
      allowed: false,
      code: "missing-project-mapping",
      reason: "Execution blocked: project has no path mapping for node node-1",
    });
  });
});

describe("scheduler node-routing gate — RUFU-1328 refusal surfaces through the existing leg", () => {
  const FOREIGN_REASON =
    "Execution blocked: task is routed to remote node node-remote-foreign, which is owned by another engine; this node must not dispatch it";

  function foreignRemoteValidator(): (nodeId: string) => Promise<unknown> {
    return async (nodeId: string) =>
      decideNodeDispatch({
        nodeId,
        mappedPath: "/work/project",
        targetNode: { id: nodeId, type: "remote" },
        localNodeId: "node-local-1",
      });
  }

  it("refuses dispatch for a task routed to a foreign remote node and writes the named reason to History", async () => {
    const task = createMockTask({ nodeId: "node-remote-foreign" });
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    const validateNodeDispatch = vi.fn(foreignRemoteValidator());
    const scheduler = makeScheduler(store, validateNodeDispatch);

    await scheduler.schedule();

    expect(validateNodeDispatch).toHaveBeenCalledWith("node-remote-foreign");
    expect(store.logEntry).toHaveBeenCalledWith(task.id, FOREIGN_REASON);
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("writes the History line exactly once per task across repeated blocked polls", async () => {
    const task = createMockTask({ nodeId: "node-remote-foreign" });
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    const scheduler = makeScheduler(store, foreignRemoteValidator());

    await scheduler.schedule();
    await scheduler.schedule();
    await scheduler.schedule();

    /*
    The contract is the REASON line: the node-routing leg's `wasNodeDispatchValidationBlocked`
    dedupe writes `FOREIGN_REASON` to History exactly once per task, however many polls stay
    blocked on it. The per-pass "WIP admission withheld" lines are the pre-existing hold-release
    sweep narration (RUFU-393 episode) and are not this leg's History write.
    */
    const reasonWrites = (store.logEntry as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter(([, message]) => message === FOREIGN_REASON);
    expect(reasonWrites).toHaveLength(1);
    expect(store.logEntry).toHaveBeenCalledWith(task.id, FOREIGN_REASON);
  });

  it("proceeds (no ownership refusal) when the routed node is this engine's own identity", async () => {
    const task = createMockTask({ nodeId: "node-local-1" });
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    const validateNodeDispatch = vi.fn(async (nodeId: string) =>
      decideNodeDispatch({
        nodeId,
        mappedPath: "/work/project",
        targetNode: { id: nodeId, type: "remote" },
        localNodeId: "node-local-1",
      }),
    );
    const scheduler = makeScheduler(store, validateNodeDispatch);

    await scheduler.schedule();

    expect(validateNodeDispatch).toHaveBeenCalledWith("node-local-1");
    expect(store.logEntry).not.toHaveBeenCalledWith(task.id, expect.stringContaining("owned by another engine"));
  });

  it("leaves a task with no routing target unaffected: the validator is never consulted", async () => {
    const task = createMockTask(); // no nodeId, no project default
    const store = createMockStore(task, { maxConcurrent: 1, maxWorktrees: 1 });
    const validateNodeDispatch = vi.fn(foreignRemoteValidator());
    const scheduler = makeScheduler(store, validateNodeDispatch);

    await scheduler.schedule();

    expect(validateNodeDispatch).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalledWith(task.id, expect.stringContaining("owned by another engine"));
  });
});

afterEach(() => {
  vi.clearAllMocks();
});