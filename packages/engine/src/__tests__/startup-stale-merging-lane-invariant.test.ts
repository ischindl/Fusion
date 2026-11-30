import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";

/*
FNXC:ManualMergeDeadlock 2026-10-12-09:43 (operator-authorized, found auditing what the restarts stranded):
Original symptom: `ALFA-007` reached the `done` lane still carrying `status: "merging"` and stayed that way
for 33 days across four engine restarts, because the startup clear read ONLY the review-role lanes.
`getTaskMergeBlocker` treats that status as merge-active and `isMergePending` refuses finalization on it, so
the identical leftover on a card that stayed in a review lane would have blocked its manual merge forever —
there is no other recovery path for a status no sweep reads.

Assertion below is the invariant, not the repro: the clear is lane-agnostic across every live lane, keeps
clearing the review-lane case it always handled, leaves non-merge statuses alone, and never SELECTs the
`log` column to do it (it reads `id` and `status` only, and `log` is the heaviest column on the board).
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

function card(id: string, column: string, status: string | null): Task {
  return { id, column, status, paused: false, mergeRetries: 0 } as Task;
}

/*
FNXC:TaskReadImmutability 2026-11-30-12:19 (RUFU-1004 — the fixture must be the production shape):
Every board this file hands the fake store is FROZEN, row by row and array-wide, because that is exactly
what `TaskStore.listTasks` hands back: `packages/core/src/task-store/reads.ts` freezes at fill time in both
its sharing seams — the RUFU-201 startup slim-list memo (`Object.freeze(memoTask)`) and the RUFU-627
in-flight read coalescing (`for (const row of rows) Object.freeze(row)`) — and the coalescing seam returns
the frozen array to the caller that STARTED the fetch, so a lone reader gets it too. This file's own read
shape (`{ derive: false, excludeLog: true }`, asserted below) is coalescable, so the unfrozen fixture here
was NOT the shape production uses: that is the whole reason the suite stayed green for a week while
production threw `TypeError: Cannot assign to read only property 'status'` and killed `engine.start()`.
A green run over an editable fixture proves nothing about the data the store actually gives away.
Freezing lives in `makeEngine` rather than at each call site so no future case can opt out of it.
*/
function freezeBoard(board: Task[]): Task[] {
  for (const row of board) Object.freeze(row);
  return Object.freeze(board) as Task[];
}

function makeEngine(board: Task[]) {
  const rows = freezeBoard(board);
  const listTasks = vi.fn(async () => rows);
  const updateTask = vi.fn(async () => undefined);
  const store = { listTasks, updateTask } as unknown as TaskStore;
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
  ) as unknown as { clearStaleMergingStatuses(store: TaskStore): Promise<Task[]> };
  // `rows` is the SAME frozen array the fake store hands the sweep, so a test can prove afterwards that
  // the sweep did not patch the shared snapshot it was given.
  return { engine, store, listTasks, updateTask, rows };
}

describe("startup stale-merging clear covers every live lane", () => {
  it("clears a crash-leftover merging status on a card that is no longer in a review lane", async () => {
    const rows = [
      card("ALFA-007", "done", "merging"),
      card("R-PR", "in-review", "merging-pr"),
      card("P-STUCK", "parked", "merging"),
      card("T-BACK", "todo", "merging-pr"),
    ];
    const { engine, store, updateTask, rows: board } = makeEngine(rows);

    const cleared = await engine.clearStaleMergingStatuses(store);

    expect(updateTask.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["ALFA-007", { status: null }],
      ["R-PR", { status: null }],
      ["P-STUCK", { status: null }],
      ["T-BACK", { status: null }],
    ]);
    // Callers that keep the returned rows must see the cleared value, not the stale one.
    // `undefined` not `null` since RUFU-1004: the sweep used to patch the shared row in place and hand it
    // back, so the cleared view carried the `null` it wrote to the store. It now returns cleared COPIES,
    // because `store.listTasks` may hand out a frozen shared snapshot (see `FNXC:TaskReadImmutability` at
    // the method) and `Task["status"]` is `status?: string`. The PERSISTED clear above stays `null`.
    expect(cleared.map((t) => t.status)).toEqual([undefined, undefined, undefined, undefined]);
    // The rows the store handed out are the caller's own view of the board, never this sweep's scratch pad:
    // patching them would corrupt every other consumer reading the same materialisation.
    expect(board.map((t) => t.status)).toEqual(["merging", "merging-pr", "merging", "merging-pr"]);
  });

  /*
  FNXC:TaskReadImmutability 2026-11-30-12:19 (RUFU-1004 — the symptom case, not the happy path):
  The reported failure was `journalctl --user -u fusion-engine.service` carrying
  `Failed to start engine for project <id>: Cannot assign to read only property 'status' of
  object '#<Object>'` (measured six times for one project), while that project had no scheduler and its
  `agent_runs` rows still read `status = 'active'` with `ended_at IS NULL`. Cause: this sweep persisted its
  clear and THEN wrote the cleared value into the row object the store handed back; that row is frozen, so
  the write threw a TypeError in strict ESM, and because the sweep is awaited UNWRAPPED on the critical
  startup path (`FNXC:FasterStartup`) the throw aborted the whole engine start.

  Pre-fix, THIS test is the failing one: the same fixture unfrozen passes, which is exactly the blind spot
  that let the bug ship. The last two assertions are what make it an immutability test rather than a
  no-throw test — the shared snapshot must be byte-identical afterwards, and a write into it must still
  throw, so the fixture can never be softened into an editable object to make a future regression pass.
  */
  it("clears a stale merging row handed over FROZEN, the shape the real store returns", async () => {
    const { engine, store, updateTask, rows } = makeEngine([card("STAS-484", "in-review", "merging")]);

    // The precondition the production throw rested on. Measured here, not assumed.
    expect(Object.isFrozen(rows)).toBe(true);
    expect(Object.isFrozen(rows[0])).toBe(true);

    const cleared = await engine.clearStaleMergingStatuses(store);

    // The persisted clear is unchanged: `null` at the store, exactly as before the fix.
    expect(updateTask.mock.calls.map((c) => [c[0], c[1]])).toEqual([["STAS-484", { status: null }]]);
    // The caller-visible cleared view is a COPY carrying the cleared value (`Task["status"]` is optional).
    expect(cleared.map((t) => t.status)).toEqual([undefined]);
    expect(Object.is(cleared[0], rows[0])).toBe(false);
    // The shared snapshot is untouched: it is the caller's view of the board, never this sweep's scratch pad.
    expect(rows[0].status).toBe("merging");
    expect(() => {
      (rows[0] as unknown as { status: string | null }).status = null;
    }).toThrow(TypeError);
  });

  it("leaves non-merge statuses untouched and reads the board without the log column", async () => {
    const rows = [
      card("R-OK", "in-review", "review"),
      card("R-NONE", "in-review", null),
      card("D-OK", "done", null),
      card("R-DONE", "done", "done"),
    ];
    const { engine, store, listTasks, updateTask } = makeEngine(rows);

    await engine.clearStaleMergingStatuses(store);

    expect(updateTask).not.toHaveBeenCalled();
    const options = listTasks.mock.calls[0]?.[0];
    expect(options).toEqual(expect.objectContaining({ derive: false, excludeLog: true }));
  });
});
