import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { Task } from "@fusion/core";
import * as api from "../../api";
import * as swrCache from "../../utils/swrCache";
import { clearTraces, getTraces } from "../../utils/dashboardTraceBuffer";
import { applyLocalTaskPatch, useTasks } from "../useTasks";

/*
FNXC:BoardPausedBadgeIntegrity 2026-12-02-08:17 (RUFU-465 Step 6):
The reported sighting was a `*` pause badge plus a stopped runtime clock on a card whose database row
carries ZERO pause bytes (`step5-payload-evidence`: not in the row, not on the by-id route, not on the
board-list route, not anywhere in its retained mutation history), which vanished on the next fetch.
That rules out server truth and rules in client state, so the invariant is pinned where client state is
WRITTEN — the one event/patch seam — rather than in any one consumer predicate. `TaskCard`, `ListView`,
the `TaskDetailModal` stall banner and `taskTiming`'s active-time accounting all read
`paused`/`userPaused` out of this hook's rows; a render-side guard could only ever suppress one badge in
one component, and a predicate built as "false when the pause has no cause" would lie about a legitimate
park (`operator-closure`, `external-block`, `branch-conflict-unrecoverable` all carry real non-null
`pausedReason` values).

Two documented behaviours are deliberately NOT narrowed here, because narrowing either one is how this
card would break a real pause instead of fixing a phantom one:
 - the project-isolation gate's LEGACY ACCEPTANCE (`taskEventProjectScope.ts`): an event carrying no
   project identity is attributed to the current project, and such an event naming THIS row's id is
   server-sent pause truth and must still render;
 - FN-5148's absent-id acceptance: a locally-authored sparse patch legitimately omits the id its host
   already knows.
What is narrowed is only what an absent id cannot prove: which row it belongs to, for the four fields
whose truth value alone renders a card as paused.
*/

vi.mock("../../api", async (importOriginal) => {
  const { createDashboardApiMock } = await import("../../test/mockApi");
  const fetchTasks = vi.fn();
  return createDashboardApiMock(() => importOriginal<typeof import("../../api")>(), {
    fetchTasks,
    fetchTaskPage: vi.fn(async (projectId?: string, options?: { query?: string }) => {
      const tasks = await fetchTasks(undefined, undefined, projectId, options?.query, options?.query ? false : true);
      return { tasks, total: tasks.length, hasMore: false, nextCursor: null };
    }),
    fetchCompletedTasks: vi.fn().mockResolvedValue({ tasks: [], total: 0, hasMore: false }),
    createTask: vi.fn(), moveTask: vi.fn(), deleteTask: vi.fn(), mergeTask: vi.fn(), retryTask: vi.fn(),
    bypassReview: vi.fn(), pauseTask: vi.fn(), unpauseTask: vi.fn(), resetTask: vi.fn(), duplicateTask: vi.fn(),
    updateTask: vi.fn(),
  });
});

class MockEventSource {
  static instances: MockEventSource[] = [];
  static CLOSED = 2;
  readyState = 1;
  listeners: Record<string, Array<(event: MessageEvent) => void>> = {};
  close = vi.fn(() => { this.readyState = MockEventSource.CLOSED; });
  constructor(readonly url: string) { MockEventSource.instances.push(this); }
  addEventListener(event: string, listener: (event: MessageEvent) => void) { (this.listeners[event] ??= []).push(listener); }
  removeEventListener(event: string, listener: (event: MessageEvent) => void) { this.listeners[event] = (this.listeners[event] ?? []).filter((candidate) => candidate !== listener); }
  emit(event: string, payload: unknown) { for (const listener of this.listeners[event] ?? []) listener({ data: JSON.stringify(payload) } as MessageEvent); }
}

/** A board row with no pause bytes at all — the shape RUFU-465 measured on the reported cards. */
const quietRow = (id: string, updatedAt = "2026-01-01T00:00:00Z"): Task => ({
  id,
  description: `card ${id}`,
  column: "in-review",
  dependencies: [],
  steps: [],
  currentStep: 0,
  log: [],
  createdAt: updatedAt,
  updatedAt,
  columnMovedAt: updatedAt,
} as Task);

const fetchTasks = vi.mocked(api.fetchTasks);

async function renderBoard(rows: Task[]) {
  fetchTasks.mockResolvedValue(rows);
  const view = renderHook(() => useTasks({ projectId: "project-a" }));
  await waitFor(() => expect(view.result.current.tasks).toHaveLength(rows.length));
  return view;
}

describe("applyLocalTaskPatch — paused-family ownership (RUFU-465 Step 5 rule)", () => {
  const current = quietRow("FN-QUIET");

  it("never lets an absent-id patch SET a paused-family field onto another row", () => {
    const patched = applyLocalTaskPatch(current, { paused: true, pausedReason: "review-revision-stall" } as Partial<Task>);

    expect(patched.paused).toBeFalsy();
    expect(patched.pausedReason).toBeUndefined();
    expect(patched).toBe(current);
  });

  it("drops ONLY the paused-family sets and preserves every other key of the same patch", () => {
    const patched = applyLocalTaskPatch(current, {
      paused: true,
      userPaused: true,
      pausedByAgentId: "agent-1",
      title: "Local rename",
      column: "done",
    } as Partial<Task>);

    expect(patched.title).toBe("Local rename");
    expect(patched.column).toBe("done");
    expect(patched.paused).toBeFalsy();
    expect(patched.userPaused).toBeFalsy();
    expect((patched as Task).pausedByAgentId).toBeUndefined();
  });

  it("still lets an absent-id lifecycle CLEAR clear a pause (it cannot poison a row)", () => {
    const parked = { ...current, paused: true, pausedReason: "review-revision-stall" } as Task;
    const cleared = applyLocalTaskPatch(parked, { paused: false, userPaused: false, pausedReason: null } as Partial<Task>);

    expect(cleared.paused).toBe(false);
    expect(cleared.pausedReason).toBeNull();
  });

  it("leaves a fully-owned paused patch untouched (FN-5148's acceptance stays intact)", () => {
    const patched = applyLocalTaskPatch(current, { id: "FN-QUIET", paused: true } as Partial<Task>);
    expect(patched.paused).toBe(true);

    const parkedByAgent = applyLocalTaskPatch(current, { id: "FN-QUIET", paused: true, pausedByAgentId: "agent-1" } as Partial<Task>);
    expect(parkedByAgent.paused).toBe(true);
    expect((parkedByAgent as Task).pausedByAgentId).toBe("agent-1");
  });

  it("keeps rejecting an explicit foreign id wholesale, as FN-5148 requires", () => {
    expect(applyLocalTaskPatch(current, { id: "FN-OTHER", paused: true, title: "Foreign" } as Partial<Task>)).toBe(current);
  });
});

describe("useTasks — cross-row pause isolation at the event seam", () => {
  const originalEventSource = globalThis.EventSource;

  beforeEach(() => {
    MockEventSource.instances = [];
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
    fetchTasks.mockReset();
    clearTraces();
    vi.spyOn(swrCache, "readCache").mockReturnValue(null);
    vi.spyOn(swrCache, "writeCache").mockReturnValue(undefined);
  });

  afterEach(() => {
    MockEventSource.instances.forEach((source) => source.close());
    globalThis.EventSource = originalEventSource;
    vi.restoreAllMocks();
  });

  it("does not let a stamped foreign-project event pause this project's colliding row, and still traces the drop", async () => {
    const { result } = await renderBoard([quietRow("KB-001")]);

    act(() => MockEventSource.instances.at(-1)?.emit("task:updated", {
      ...quietRow("KB-001", "2026-01-05T00:00:00Z"),
      projectId: "project-b",
      paused: true,
      userPaused: true,
      pausedReason: "review-revision-stall",
    }));

    expect(result.current.tasks[0]?.paused).toBeFalsy();
    expect(result.current.tasks[0]?.userPaused).toBeFalsy();
    expect(result.current.tasks[0]?.pausedReason).toBeUndefined();
    expect(getTraces()).toContainEqual(expect.objectContaining({
      source: "useTasks",
      event: "dropped-foreign-project-event",
      detail: expect.objectContaining({ eventProjectId: "project-b", projectId: "project-a" }),
    }));
  });

  it("still renders a legitimate same-project pause: an unscoped lifecycle event naming this row's id sets it", async () => {
    /*
    The legacy-acceptance half of the contract. `updateTaskImpl`'s `task:updated` core rows deliberately
    omit a project field, so an absent stamp is NOT evidence of foreignness — refusing here would mean an
    operator pressing Pause never saw a badge until the next fetch.
    */
    const { result } = await renderBoard([quietRow("KB-001")]);

    act(() => MockEventSource.instances.at(-1)?.emit("task:updated", {
      ...quietRow("KB-001", "2026-01-05T00:00:00Z"),
      paused: true,
      pausedReason: "agent",
    }));

    expect(result.current.tasks[0]?.paused).toBe(true);
    expect(result.current.tasks[0]?.pausedReason).toBe("agent");
  });

  it("clears the pause from client state when an authoritative fetch omits every pause key", async () => {
    /*
    The by-id and board-list routes strip `paused`/`userPaused`/`pausedByAgentId`/`pausedReason`/
    `pausedReasonDetail` whenever they are unset (core's STRIP_ON_CLEAR_FIELDS), so a fetch that returns
    the row WITHOUT those keys is the server saying "not paused". If a live mutation re-asserted the old
    paused copy over that response, the badge would survive a refresh — which is precisely the diagnosis
    the measured transience of this sighting already ruled out. This test pins that it cannot.
    */
    const { result } = await renderBoard([quietRow("KB-001")]);

    act(() => MockEventSource.instances.at(-1)?.emit("task:updated", {
      ...quietRow("KB-001", "2026-01-05T00:00:00Z"),
      paused: true,
      pausedReason: "agent",
    }));
    expect(result.current.tasks[0]?.paused).toBe(true);

    fetchTasks.mockResolvedValueOnce([quietRow("KB-001", "2026-01-06T00:00:00Z")]);
    await act(async () => { await result.current.refreshTasks(); });

    expect(result.current.tasks[0]?.paused).toBeFalsy();
    expect(result.current.tasks[0]?.pausedReason).toBeFalsy();
  });

  it("never lets one row's pause reach a sibling row across a mixed board refresh", async () => {
    const parked = { ...quietRow("KB-PARKED", "2026-01-05T00:00:00Z"), paused: true, pausedReason: "review-revision-stall" } as Task;
    const { result } = await renderBoard([parked, quietRow("KB-QUIET")]);

    expect(result.current.tasks.find((row) => row.id === "KB-PARKED")?.paused).toBe(true);
    expect(result.current.tasks.find((row) => row.id === "KB-QUIET")?.paused).toBeFalsy();

    // A same-project update to the parked row must not bleed onto the quiet sibling.
    act(() => MockEventSource.instances.at(-1)?.emit("task:updated", {
      ...parked,
      updatedAt: "2026-01-07T00:00:00Z",
      title: "Parked renamed",
    }));

    const quiet = result.current.tasks.find((row) => row.id === "KB-QUIET");
    expect(quiet?.paused).toBeFalsy();
    expect(quiet?.userPaused).toBeFalsy();
    expect(quiet?.pausedReason).toBeUndefined();
  });
});
