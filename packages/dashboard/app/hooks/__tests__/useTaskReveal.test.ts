/*
FNXC:TaskReveal 2026-12-03-20:22:
RUFU-1233 — the host-side orchestration: what a reveal is ALLOWED to do to the screen, and what it must
never claim.

Asserted surfaces, per the card's Surface Enumeration:
- the reveal washes the located card and only that card, and the wash is bounded in time;
- a second reveal replaces the first wash instead of stacking two "this is the card" signals;
- the board slides sideways to the owning lane, which is the difference between "found" and "found but
  off-screen on a nine-lane board";
- a card that belongs to another workflow view is reached by switching that view through the SAME seam an
  operator's own dropdown uses — not by any private board state;
- List view routes to the Board rather than pretending to reveal inside a table;
- nothing at all is claimed when the card cannot be shown: no class, no scroll, and the operator is told
  which id failed. An honest failure is a first-class outcome of this feature, not an error path.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { Task } from "@fusion/core";

vi.mock("../../utils/boardWorkflowSelectionEvents", () => ({
  notifyBoardWorkflowSelectionChanged: vi.fn(),
}));

import { notifyBoardWorkflowSelectionChanged } from "../../utils/boardWorkflowSelectionEvents";
import { readBoardWorkflowViewSelection, writeBoardWorkflowSelection } from "../../utils/boardWorkflowSelection";
import { TASK_REVEAL_HIGHLIGHT_MS } from "../../utils/taskReveal";
import { subscribeTaskReveal, type TaskRevealRequest } from "../../utils/taskRevealEvents";
import { useTaskReveal } from "../useTaskReveal";

const PROJECT = "project-a";
const noWait = async () => undefined;

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1233",
    title: "Locate me",
    column: "todo",
    description: "",
    dependencies: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    workflowId: "wf-a",
    ...overrides,
  } as Task;
}

/** Build the board DOM the reveal addresses: `#board` → lane → lane body → cards. */
function mountBoard(lanes: { column: string; workflowId: string | null; cards: string[] }[]) {
  const board = document.createElement("main");
  board.className = "board";
  board.id = "board";
  for (const lane of lanes) {
    const laneEl = document.createElement("div");
    laneEl.className = "column";
    laneEl.setAttribute("data-column", lane.column);
    laneEl.setAttribute("data-workflow-id", lane.workflowId ?? "");
    const body = document.createElement("div");
    body.className = "column-body";
    for (const id of lane.cards) {
      const card = document.createElement("div");
      card.className = "card";
      // Production shape: TaskCard carries `data-column` as well as `data-id`, so a reveal that
      // addressed `[data-column="…"]` without the lane class would land on a card.
      card.setAttribute("data-column", lane.column);
      card.setAttribute("data-id", id);
      body.appendChild(card);
    }
    laneEl.appendChild(body);
    board.appendChild(laneEl);
  }
  document.body.appendChild(board);
  return board;
}

/** A stand-in for `Column`: accept the requests this lane owns and answer them. */
function fakeLane(answers: (request: TaskRevealRequest) => void) {
  return subscribeTaskReveal(PROJECT, (request) => {
    answers(request);
    return true;
  });
}

function harness(over: Partial<Parameters<typeof useTaskReveal>[0]> = {}) {
  const addToast = vi.fn();
  const base = {
    projectId: PROJECT,
    taskView: "board",
    addToast,
    sleep: noWait,
    translate: (key: string, fallback: string) => { void key; return fallback; },
  };
  return { addToast, options: { ...base, ...over } };
}

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  vi.mocked(notifyBoardWorkflowSelectionChanged).mockReset();
});

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("useTaskReveal", () => {
  /*
  FNXC:TaskReveal 2026-12-03-20:42 (production repro: "1233 nefunguje — it shows a yellow message"):
  Measured on the deployed board: `.column[data-column="done"]` carries `data-workflow-id="WF-001"`, while
  the task row the header search returns has no workflowId (measured through the running API: `/api/tasks?q=`
  answers `workflowId: null`). The shipped reveal demanded `[data-workflow-id=""]`, matched nothing, and
  returned `no-lane` — the yellow "cannot be shown on the board" toast — for a card that was rendered in a
  mounted lane. This is the DOM the board actually renders, not a fixture of my own assumption.
  */
  it("reveals a card whose request names no workflow, in a lane that names one", async () => {
    mountBoard([{ column: "todo", workflowId: "WF-001", cards: ["RUFU-1233"] }]);
    const seen: TaskRevealRequest[] = [];
    const unsubscribe = fakeLane((request) => {
      seen.push(request);
      request.onOutcome("revealed");
    });
    const { result } = renderHook(() => useTaskReveal(harness().options));

    const outcome = await act(async () => result.current.revealTask(task({ workflowId: undefined } as Partial<Task>)));

    expect(outcome).toBe("revealed");
    expect(seen).toHaveLength(1);
    expect(seen[0].workflowId).toBeNull();
    expect(seen[0].soleLaneForColumn).toBe(true);
    expect(document.querySelector(".card--located")?.getAttribute("data-id")).toBe("RUFU-1233");
    unsubscribe();
  });

  it("tells the lane it may not page when the column contributes more than one lane", async () => {
    mountBoard([
      { column: "todo", workflowId: "WF-001", cards: ["RUFU-1233"] },
      { column: "todo", workflowId: "WF-002", cards: ["RUFU-1233"] },
    ]);
    const seen: TaskRevealRequest[] = [];
    const unsubscribe = fakeLane((request) => {
      seen.push(request);
      request.onOutcome("revealed");
    });
    const { result } = renderHook(() => useTaskReveal(harness().options));

    await act(async () => result.current.revealTask(task({ workflowId: undefined } as Partial<Task>)));

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0].soleLaneForColumn).toBe(false);
    unsubscribe();
  });

  it("washes the located card and lets the wash expire on its own", async () => {
    vi.useFakeTimers();
    mountBoard([{ column: "todo", workflowId: "wf-a", cards: ["RUFU-1233", "RUFU-1234"] }]);
    const unsubscribe = fakeLane((request) => request.onOutcome("revealed"));
    const { result } = renderHook(() => useTaskReveal(harness().options));

    const outcome = await act(async () => result.current.revealTask(task()));
    expect(outcome).toBe("revealed");
    const washed = document.querySelectorAll(".card--located");
    expect(washed).toHaveLength(1);
    expect(washed[0].getAttribute("data-id")).toBe("RUFU-1233");

    await act(async () => { await vi.advanceTimersByTimeAsync(TASK_REVEAL_HIGHLIGHT_MS + 10); });
    expect(document.querySelectorAll(".card--located")).toHaveLength(0);
    unsubscribe();
    vi.useRealTimers();
  });

  it("a second locate replaces the previous wash instead of marking two cards", async () => {
    mountBoard([{ column: "todo", workflowId: "wf-a", cards: ["RUFU-1", "RUFU-2"] }]);
    const unsubscribe = fakeLane((request) => request.onOutcome("revealed"));
    const { result } = renderHook(() => useTaskReveal(harness().options));

    await act(async () => { await result.current.revealTask(task({ id: "RUFU-1" })); });
    await act(async () => { await result.current.revealTask(task({ id: "RUFU-2" })); });

    const washed = [...document.querySelectorAll(".card--located")].map((el) => el.getAttribute("data-id"));
    expect(washed).toEqual(["RUFU-2"]);
    unsubscribe();
  });

  it("slides the board sideways to the lane that owns the card", async () => {
    const board = mountBoard([
      { column: "done", workflowId: "wf-a", cards: [] },
      { column: "todo", workflowId: "wf-a", cards: ["RUFU-1233"] },
    ]);
    Object.defineProperty(board, "scrollLeft", { value: 0, writable: true, configurable: true });
    board.getBoundingClientRect = () => ({ left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const lane = board.querySelector<HTMLElement>('[data-column="todo"]')!;
    lane.getBoundingClientRect = () => ({ left: 1400, right: 1800, top: 0, bottom: 600, width: 400, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    const unsubscribe = fakeLane((request) => request.onOutcome("revealed"));
    const { result } = renderHook(() => useTaskReveal(harness().options));
    await act(async () => { await result.current.revealTask(task()); });

    expect(board.scrollLeft).toBe(1000);
    unsubscribe();
  });

  it("reaches a card owned by another workflow view through the operator's own selection seam", async () => {
    writeBoardWorkflowSelection(PROJECT, "wf-other");
    mountBoard([{ column: "done", workflowId: "wf-other", cards: [] }]);
    // The view switch is what makes the owning lane exist, so the mock plays the part of React.
    vi.mocked(notifyBoardWorkflowSelectionChanged).mockImplementation(() => {
      const lane = document.createElement("div");
      lane.className = "column";
      lane.setAttribute("data-column", "todo");
      lane.setAttribute("data-workflow-id", "wf-a");
      lane.innerHTML = '<div class="column-body"><div class="card" data-id="RUFU-1233"></div></div>';
      document.getElementById("board")!.appendChild(lane);
    });
    const unsubscribe = fakeLane((request) => request.onOutcome("revealed"));
    const { result } = renderHook(() => useTaskReveal(harness().options));

    await waitFor(async () => {
      const outcome = await result.current.revealTask(task());
      expect(outcome).toBe("revealed");
    });

    expect(notifyBoardWorkflowSelectionChanged).toHaveBeenCalledWith(PROJECT, "wf-a");
    // The durable preference moves too: a refresh must not put the board back on the view the operator
    // never chose, which is what publishing without writing would have done.
    expect(readBoardWorkflowViewSelection(PROJECT)).toBe("wf-a");
    unsubscribe();
  });

  it("routes a reveal started from List view onto the Board instead of failing quietly", async () => {
    const onChangeToBoard = vi.fn();
    mountBoard([{ column: "todo", workflowId: "wf-a", cards: ["RUFU-1233"] }]);
    const unsubscribe = fakeLane((request) => request.onOutcome("revealed"));
    const { result } = renderHook(() => useTaskReveal(harness({ taskView: "list", onChangeToBoard }).options));

    const outcome = await act(async () => result.current.revealTask(task()));
    expect(onChangeToBoard).toHaveBeenCalledTimes(1);
    expect(outcome).toBe("revealed");
    unsubscribe();
  });

  it("claims nothing when no lane owns the card: no wash, no scroll, and the id is named to the operator", async () => {
    const board = mountBoard([{ column: "done", workflowId: "wf-a", cards: [] }]);
    Object.defineProperty(board, "scrollLeft", { value: 0, writable: true, configurable: true });
    const { addToast } = harness();
    const { result } = renderHook(() => useTaskReveal({ ...harness().options, addToast }));

    const outcome = await act(async () => result.current.revealTask(task()));
    expect(outcome).toBe("no-lane");
    expect(document.querySelectorAll(".card--located")).toHaveLength(0);
    expect(board.scrollLeft).toBe(0);

    act(() => { result.current.reportRevealFailure(task(), outcome); });
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast.mock.calls[0][0]).toContain("RUFU-1233");
    expect(addToast.mock.calls[0][1]).toBe("warning");
  });

  it("keeps the two failure classes apart in what it tells the operator", () => {
    const { addToast } = harness();
    const { result } = renderHook(() => useTaskReveal({ ...harness().options, addToast }));
    act(() => { result.current.reportRevealFailure(task(), "not-loaded"); });
    expect(addToast.mock.calls[0][0]).toContain("not in its lane");
    act(() => { result.current.reportRevealFailure(task(), "no-lane"); });
    expect(addToast.mock.calls[1][0]).toContain("cannot be shown");
  });

  it("does not claim a wash for a lane that accepted but never delivered the row", async () => {
    mountBoard([{ column: "todo", workflowId: "wf-a", cards: [] }]);
    const unsubscribe = fakeLane((request) => request.onOutcome("revealed"));
    const { result } = renderHook(() => useTaskReveal(harness().options));

    const outcome = await act(async () => result.current.revealTask(task()));
    expect(outcome).toBe("not-renderable");
    expect(document.querySelectorAll(".card--located")).toHaveLength(0);
    unsubscribe();
  });
});
