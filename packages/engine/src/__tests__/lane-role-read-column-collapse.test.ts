import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";

/*
FNXC:LaneRoleReadColumnCollapse 2026-12-16-20:57 (RUFU-1396):
`listTasksInLaneRoles` was the process's dominant `listTasks` fan-out — one read per resolved column,
serially, from the 45 s planner-overseer poll and its sibling review/WIP readers. Measured 2112 calls per
5-minute attribution window with this helper as the top caller (14/66 stack samples), and every
wall-bound gate downstream (planning lock 5 s, admission drains 30 s, triage poll watchdog) expired on
the event loop those reads saturated.

The collapse trades N reads for ONE plural-`columns` read. That is only safe if the CANDIDATE SET and
its ORDER are unchanged, because consumers filter, sort and pick from the array. This file is the parity
proof the card's acceptance criteria name: the same board read per-column (the pre-collapse shape) and
through the collapsed helper (the post-collapse shape) must hand identical ids in identical order, and
the collapsed path must issue exactly one read carrying the whole lane group.
*/

vi.mock("../runtimes/in-process-runtime.js", () => ({
  InProcessRuntime: vi.fn().mockImplementation(function () {
    return {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      getTaskStore: () => null,
      getAgentStore: vi.fn(),
      getMessageStore: vi.fn(),
      getRoutineStore: vi.fn(),
      getRoutineRunner: vi.fn(),
      getHeartbeatMonitor: vi.fn(),
      getTriggerScheduler: vi.fn(),
      configurePrMonitoring: vi.fn(),
      setActiveMergeTaskIdProvider: vi.fn(),
      setActiveMergeStartedAtMsProvider: vi.fn(),
      setActiveMergeAborter: vi.fn(),
      setMergeEnqueuer: vi.fn(),
      setMergeActiveClearer: vi.fn(),
      setMergePendingProvider: vi.fn(),
      setMergeRequester: vi.fn(),
      resumeAfterUnpause: vi.fn(async () => undefined),
      getPluginRunner: vi.fn(() => undefined),
    };
  }),
}));

import { ProjectEngine } from "../project-engine.js";

type LaneRole = "countsTowardWip" | "mergeOrchestration" | "humanReview";

function card(id: string, column: string): Task {
  // The production rows carry the persisted `column` the regrouping below keys on.
  return { id, column, status: null, paused: false, mergeRetries: 0 } as Task;
}

/*
The fixture board is deliberately INTERLEAVED across the two legacy columns in created-asc order: a
single multi-column query returns rows in that global order, while the pre-collapse per-column loop
returned each column's slice concatenated column-major. The parity assertion below is only meaningful
if the two orders differ, so the fixture guarantees they do.
*/
const BOARD: Task[] = [
  card("W-1", "in-progress"),
  card("R-1", "in-review"),
  card("W-2", "in-progress"),
  card("R-2", "in-review"),
  card("W-3", "in-progress"),
];

interface ReadCall {
  column?: string;
  columns?: readonly string[];
  derive?: boolean;
  excludeLog?: boolean;
}

function makeEngine(board: Task[]) {
  const rows = board.map((row) => Object.freeze(row));
  const frozenBoard = Object.freeze(rows) as Task[];
  const calls: ReadCall[] = [];
  const listTasks = vi.fn(async (options: ReadCall = {}) => {
    calls.push({ column: options.column, columns: options.columns, derive: options.derive, excludeLog: options.excludeLog });
    if (options.column !== undefined) return frozenBoard.filter((row) => row.column === options.column);
    if (options.columns !== undefined) return frozenBoard.filter((row) => options.columns!.includes(row.column));
    return frozenBoard;
  });
  // No `listWorkflowDefinitions`: the lane-vocabulary resolver degrades to the LEGACY column floor for
  // the requested roles (documented degradation arm), which is deterministic across runs.
  const store = { listTasks } as unknown as TaskStore;
  const engine = new ProjectEngine(
    {
      projectId: "proj_test",
      workingDirectory: "/tmp/proj_test",
      isolationMode: "in-process",
      maxConcurrent: 2,
      maxWorktrees: 2,
    },
    {} as never,
    { skipNotifier: true },
  ) as unknown as {
    listTasksInLaneRoles(store: TaskStore, roles: readonly LaneRole[]): Promise<Task[]>;
  };
  return { engine, store, listTasks, calls };
}

describe("RUFU-1396: the lane-role read collapses to one scoped read with identical candidates", () => {
  const ROLES: readonly LaneRole[] = ["countsTowardWip", "mergeOrchestration", "humanReview"];

  it("issues exactly ONE read carrying the whole lane group, never one read per column", async () => {
    const { engine, store, calls } = makeEngine(BOARD);

    await engine.listTasksInLaneRoles(store, ROLES);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.column).toBeUndefined();
    expect([...(calls[0]!.columns ?? [])].sort()).toEqual(["in-progress", "in-review"]);
    // The narrowing shape survives the collapse: derivation off, log column out.
    expect(calls[0]!.derive).toBe(false);
    expect(calls[0]!.excludeLog).toBe(true);
  });

  it("returns the SAME ids in the SAME column-major order the per-column loop produced", async () => {
    const { engine, store } = makeEngine(BOARD);

    const collapsed = await engine.listTasksInLaneRoles(store, ROLES);

    // Pre-collapse semantics, computed independently of the helper: every row of each resolved column,
    // columns in resolution order, each column's rows in the query's own (created-asc, id) order.
    const perColumnConcatenation = [
      ...BOARD.filter((row) => row.column === "in-progress"),
      ...BOARD.filter((row) => row.column === "in-review"),
    ];
    expect(collapsed.map((row) => row.id)).toEqual(perColumnConcatenation.map((row) => row.id));
    // The interleaved single-query order must NOT leak through: that is the parity regression this pins.
    expect(collapsed.map((row) => row.id)).not.toEqual(BOARD.map((row) => row.id));
  });

  it("emits every row exactly once even when a column resolves to no rows", async () => {
    const { engine, store } = makeEngine([card("R-1", "in-review"), card("R-2", "in-review")]);

    const collapsed = await engine.listTasksInLaneRoles(store, ROLES);

    expect(collapsed.map((row) => row.id)).toEqual(["R-1", "R-2"]);
  });

  it("returns [] without a read when the lane group resolves to no columns", async () => {
    const { engine, store, listTasks } = makeEngine(BOARD);

    const collapsed = await engine.listTasksInLaneRoles(store, []);

    expect(collapsed).toEqual([]);
    expect(listTasks).not.toHaveBeenCalled();
  });
});
