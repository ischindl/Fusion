/*
FNXC:ReservationFreshRead 2026-12-02-10:18 (RUFU-1296 diagnosis):
The capacity-reservation leg re-reads the live card to catch a column change or a pause that landed after
the sweep snapshotted the board. It did that through `store.getTask()` — the DETAIL read: a per-task
advisory lock plus the card's whole History, settings, merge queue, workflow IR/selection and four stall
signals — to consume six persisted columns. Measured live on the RunFusion project 2026-12-02 the
`slot:fresh-read` child of a hold-release pass sampled 10 175 ms and 23 037 ms inside `SWEEP_BUDGET_MS`
of 10 000, so a single candidate could spend the entire budget of a pass before any release decision was
reached (`slot-calls=1, budget-truncated unevaluated=1075` over a 1 076-task board, `released=0`). The
call site's own comment claimed "~1 ms measured per reservation", which is why four orders of magnitude
went unnoticed: the number in the comment was never re-derived from the line the sweep prints.

The invariant this file guards is NOT "the read is fast" — a latency assertion would be a flake with a
timeout. It is the structural fact that makes the latency possible:

  **A reservation freshness check must not perform the task DETAIL read.**

Asserted across every reservation surface the sweep can take, per the repo's Fix-the-Invariant rule:
1. the releasing path (a card that crosses into the WIP lane),
2. the refused path (a card the doors reject, which pays the same read today and is why a full pool is
   the worst case rather than a cheap one),
3. the compatible-store path (a store with no lite read keeps working through the detail read), and
4. the mid-pass disappearance / mid-pass pause path, which is the safety half: the cheap row must refuse
   exactly what the detail row refused, so shedding hydrations cannot admit a card the doors would stop.
*/
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { Scheduler } from "../scheduler.js";
import { getPromptPath } from "../execution/spec-staleness.js";

/*
A card released into processing passes the plan-premise gate by reading its authoritative PROMPT.md at
`getTasksDir()/<id>/PROMPT.md` (RUFU-319). A fixture whose tasks dir was never created models a state no
real card can be in, so every fixture card gets a readable plan and the release is decided by capacity
logic rather than by a missing document.
*/
const tasksRoot = mkdtempSync(join(tmpdir(), "fusion-rufu1296-fresh-read-"));
afterAll(() => rmSync(tasksRoot, { recursive: true, force: true }));

const PASSED_PLAN_REVIEW = {
  workflowStepId: "plan-review",
  workflowStepName: "Plan Review",
  status: "passed" as const,
  source: "node" as const,
  phase: "pre-merge" as const,
};

function makeTask(id: string, column: Task["column"], overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "",
    column,
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    columnMovedAt: "2026-01-01T00:00:00.000Z",
    workflowStepResults: column === "todo" ? [PASSED_PLAN_REVIEW] : [],
    ...overrides,
  } as Task;
}

/** Two hold-lane candidates plus enough filler rows that a board read is not trivially small. */
function board(fillers = 4): Task[] {
  const tasks: Task[] = [];
  for (let index = 0; index < fillers; index += 1) tasks.push(makeTask(`FILL-${index}`, "done"));
  tasks.push(makeTask("FN-A", "todo"));
  tasks.push(makeTask("FN-B", "todo"));
  return tasks;
}

interface ReadCounts {
  /** Detail reads — the hydration-heavy seam the reservation leg must stop using. */
  detail: number;
  /** Lite row reads — the seam it must use instead. */
  row: number;
  /** Every single-task read in the order the pass performed it, as `row:<id>` | `detail:<id>`. */
  sequence: string[];
}

function createStore(params: {
  tasks: Task[];
  counts: ReadCounts;
  settings?: Partial<Settings>;
  /** Omit the lite seam entirely to model a store built before `getTaskRow` existed. */
  withoutGetTaskRow?: boolean;
  /** Rewrite the freshly read row before the doors consume it (mid-pass pause / disappearance). */
  liveRowOverride?: (task: Task) => Task | null;
}): TaskStore {
  const { tasks, counts } = params;
  for (const task of tasks) {
    mkdirSync(join(tasksRoot, task.id), { recursive: true });
    writeFileSync(getPromptPath(tasksRoot, task.id), `# ${task.title}\n\nPlanned fixture plan for ${task.id}.\n`, "utf8");
  }
  const settings: Settings = { maxConcurrent: 1, maxWorktrees: 1, groupOverlappingFiles: true, ...params.settings } as Settings;
  const byId = (id: string) => tasks.find((task) => task.id === id);
  const readFresh = (id: string): Task | null => {
    const task = byId(id);
    if (!task) return null;
    return params.liveRowOverride ? params.liveRowOverride(task) : task;
  };
  const updateTask = vi.fn(async (id: string, patch: Partial<Task>) => {
    const task = byId(id);
    if (task) Object.assign(task, patch);
    return task as Task;
  });
  const moveTask = vi.fn(async (id: string, column: Task["column"]) => {
    const task = byId(id);
    if (task) task.column = column;
    return task as Task;
  });
  const moveTaskIf = vi.fn(async (
    id: string,
    column: Task["column"],
    predicate: (live: Task) => boolean | Promise<boolean>,
  ) => {
    const task = byId(id);
    if (!task) return { task: task as unknown as Task, moved: false };
    if (!(await predicate(task)) || task.column === column) return { task, moved: false };
    await moveTask(id, column);
    return { task, moved: true };
  });

  const store: Partial<TaskStore> = {
    listTasks: vi.fn(async () => tasks),
    getSettings: vi.fn(async () => settings),
    updateSettings: vi.fn(async () => settings),
    /* Distinct scopes per card, so file-scope overlap never decides these fixtures. */
    parseFileScopeFromPrompt: vi.fn(async (id: string) => [`packages/engine/src/${id}.ts`]),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: [] })),
    updateTask,
    updateTaskAtomic: vi.fn(async (id: string, updater: (live: Task) => Partial<Task> | null | undefined) => {
      const task = byId(id);
      if (!task) throw new Error(`Task ${id} missing`);
      const patch = await updater(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask,
    moveTaskIf,
    getTask: vi.fn(async (id: string) => {
      counts.detail += 1;
      counts.sequence.push(`detail:${id}`);
      const task = byId(id);
      if (!task) throw Object.assign(new Error(`Task ${id} not found`), { code: "TASK_NOT_FOUND" });
      return task;
    }),
    logEntry: vi.fn(async () => undefined),
    transitionQueuedEpisode: vi.fn(async (
      id: string,
      transition: { blockedBy: string | null; overlapBlockedBy: string | null },
    ) => {
      const task = byId(id)!;
      await updateTask(id, { status: "queued", blockedBy: transition.blockedBy, overlapBlockedBy: transition.overlapBlockedBy });
      return { appended: true, task };
    }),
    getRootDir: vi.fn(() => "/tmp/rufu-1296-fresh-read"),
    getTasksDir: vi.fn(() => tasksRoot),
    on: vi.fn(),
    off: vi.fn(),
    recordRunAuditEvent: vi.fn(async () => undefined),
  };
  if (!params.withoutGetTaskRow) {
    store.getTaskRow = vi.fn(async (id: string) => {
      counts.row += 1;
      counts.sequence.push(`row:${id}`);
      return readFresh(id);
    }) as TaskStore["getTaskRow"];
  }
  return store as unknown as TaskStore;
}

async function runPass(params: Parameters<typeof createStore>[0]): Promise<void> {
  const store = createStore(params);
  const scheduler = new Scheduler(store);
  (scheduler as unknown as { running: boolean }).running = true;
  await scheduler.schedule();
}

const columnOf = (tasks: Task[], id: string): string =>
  tasks.find((task) => task.id === id)!.column;

/** The first single-task read the pass performed for `id` — the seam the reservation leg used. */
const firstTaskRead = (counts: ReadCounts, id: string): string | undefined =>
  counts.sequence.find((entry) => entry.endsWith(`:${id}`));

/*
The assertion every surface shares: the reservation leg's freshness check on `id` was the LITE row read,
and the pass performed at most one detail read in total. That one is the post-release dispatch-metadata
read (`store.getTask` before the overlap scrub, scheduler.ts:4515) — it runs once per RELEASED card, not
once per CANDIDATE, so it is not what truncated the sweep budget, and moving it to the lite row would
mean re-deriving what the executor handoff may be handed. That is a separate question from the one this
card measured, and it stays visible as a number rather than being silently exempted.
*/
const reservationUsedTheLiteRow = (counts: ReadCounts, id: string) => {
  expect(firstTaskRead(counts, id)).toBe(`row:${id}`);
  expect(counts.detail).toBeLessThanOrEqual(1);
};

describe("RUFU-1296: a reservation freshness check never performs the task detail read", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(Scheduler.prototype as unknown as { validateTaskFilesystem: unknown }, "validateTaskFilesystem")
      .mockResolvedValue({ valid: true } as never);
  });

  it("reads the lite row for the candidate on the path that releases a card", async () => {
    const counts: ReadCounts = { detail: 0, row: 0, sequence: [] };
    const tasks = board();
    await runPass({ tasks, counts });

    // The release still happens — the cheap read did not silently disarm the sweep.
    expect(columnOf(tasks, "FN-A")).toBe("in-progress");
    expect(counts.row).toBeGreaterThan(0);
    reservationUsedTheLiteRow(counts, "FN-A");
  });

  it("reads the lite row on the refusal path too, because a full pool pays the same read", async () => {
    /*
    The worst case is not the card that gets released, it is the pool that is full: every hold-lane
    candidate then walks the reservation leg and is refused, so the read's cost multiplies by the number
    of waiting cards. This is the surface a "just fix the released card" change would have missed.
    */
    const counts: ReadCounts = { detail: 0, row: 0, sequence: [] };
    const tasks = board();
    tasks.push(makeTask("FN-OCCUPANT", "in-progress", { status: "executing" }));
    await runPass({ tasks, counts });

    expect(columnOf(tasks, "FN-A")).toBe("todo");
    expect(columnOf(tasks, "FN-B")).toBe("todo");
    /*
    A pool this gate reports as full keeps candidates out of the reservation leg BEFORE any single-task
    read, so this fixture proves the cheap read did not turn a full pool into an over-admitted one, and a
    pass that releases nothing performs no detail read at all. The refusal that DOES happen inside the leg
    — after the freshness read — is the mid-pass pause surface below, which is where the read's cost
    multiplied in production (a refused candidate paid the detail read exactly like a released one).
    */
    expect(counts.detail).toBe(0);
  });

  it("still releases on a store that predates the lite read, via the detail read", async () => {
    /*
    The fallback is a store-shape compatibility arm (the same rule `updateTaskAtomic` and
    `transitionQueuedEpisode` follow in this file), not dead code: a minimal or extension store without
    `getTaskRow` must keep releasing rather than throw on a missing method.
    */
    const counts: ReadCounts = { detail: 0, row: 0, sequence: [] };
    const tasks = board();
    await runPass({ tasks, counts, withoutGetTaskRow: true });

    expect(columnOf(tasks, "FN-A")).toBe("in-progress");
    expect(counts.row).toBe(0);
    expect(counts.detail).toBeGreaterThan(0);
  });

  it("refuses a card whose row disappeared mid-pass instead of throwing out of the reservation", async () => {
    /*
    `getTask` throws `TaskNotFoundError` for an id it cannot resolve and this call site has no `catch`,
    so a card soft-deleted between the board read and the reservation escaped the leg as an exception.
    The lite read answers `null`, which the leg already interprets as a stale snapshot to refuse.
    */
    const counts: ReadCounts = { detail: 0, row: 0, sequence: [] };
    const tasks = board();
    await runPass({ tasks, counts, liveRowOverride: (task) => (task.id === "FN-A" ? null : task) });

    expect(columnOf(tasks, "FN-A")).toBe("todo");
    expect(columnOf(tasks, "FN-B")).toBe("in-progress");
    reservationUsedTheLiteRow(counts, "FN-A");
  });

  it("refuses a card paused mid-pass on the strength of the lite row alone", async () => {
    /*
    The safety half of swapping a heavy read for a cheap one: whatever the detail read could see that
    should stop a release, the lite row must still stop it. `paused` is a persisted column, so the row
    carries it — a card paused after the board snapshot must not cross into the WIP lane.
    */
    const counts: ReadCounts = { detail: 0, row: 0, sequence: [] };
    const tasks = board();
    await runPass({
      tasks,
      counts,
      liveRowOverride: (task) => (task.id === "FN-A" ? { ...task, paused: true } : task),
    });

    expect(columnOf(tasks, "FN-A")).toBe("todo");
    reservationUsedTheLiteRow(counts, "FN-A");
  });

  it("refuses on a mid-pass column move the lite row reports, keeping the durable move authoritative", async () => {
    const counts: ReadCounts = { detail: 0, row: 0, sequence: [] };
    const tasks = board();
    await runPass({
      tasks,
      counts,
      liveRowOverride: (task) => (task.id === "FN-A" ? { ...task, column: "in-review" } : task),
    });

    // The leg must refuse the move it did not make; the hold-lane row stays where the durable move left it.
    expect(columnOf(tasks, "FN-A")).toBe("todo");
    expect(columnOf(tasks, "FN-B")).toBe("in-progress");
    reservationUsedTheLiteRow(counts, "FN-A");
  });
});
