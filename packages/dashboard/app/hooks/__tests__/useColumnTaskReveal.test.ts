/*
FNXC:TaskReveal 2026-12-03-20:16:
RUFU-1233 — a lane's answer to "show me this card", asserted across every state a lane can be in, not
only the reported case:

- the card is already painted → align and answer, no page fetched;
- the card is loaded but the virtualiser has not painted it → align by key, which is why the virtualiser
  is asked and not the DOM (a row that has never existed has no element to scroll to);
- the card is not in this lane at all → page, bounded, and answer `not-loaded` when the lane is at its
  end. A card sitting beyond the first lane page is the real case (a backlog lane holds hundreds), so an
  implementation that only reveals painted rows would pass a naive test and fail the operator;
- a lane that is not the owner says nothing at all: accepting a request for another lane would put the
  highlight on the wrong column;
- exactly one outcome per request, whatever number of renders follow it — a lane that answers twice would
  let the caller clear its own pending state mid-reveal.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useColumnTaskReveal } from "../useColumnTaskReveal";
import { __test_clearTaskRevealListeners, notifyTaskRevealRequested, type TaskRevealRequest } from "../../utils/taskRevealEvents";
import type { TaskRevealOutcome } from "../../utils/taskReveal";

const PROJECT = "project-a";

function mountLane(cardIds: string[]) {
  const body = document.createElement("div");
  body.className = "column-body";
  for (const id of cardIds) {
    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("data-id", id);
    body.appendChild(card);
  }
  document.body.appendChild(body);
  return body;
}

function args(over: Partial<Parameters<typeof useColumnTaskReveal>[0]> = {}) {
  const base = {
    projectId: PROJECT,
    column: "todo",
    workflowId: "wf-a",
    loadedTaskIds: new Set(["RUFU-1233"]),
    scrollerRef: { current: mountLane(["RUFU-1233"]) },
    scrollToKey: vi.fn(),
    hasMore: false,
    loadingMore: false,
    paginationError: false,
    onLoadMore: vi.fn(),
  };
  const merged = { ...base, ...over };
  // Always hand the hook a Set: the hook's one membership question is `.has`, and a fixture array would
  // make the test fail for the wrong reason.
  merged.loadedTaskIds = new Set(over.loadedTaskIds ?? base.loadedTaskIds);
  return merged;
}

function request(
  overrides: Partial<Omit<TaskRevealRequest, "onOutcome">> & { onOutcome?: (outcome: TaskRevealOutcome) => void } = {},
): TaskRevealRequest {
  return {
    requestId: "req-1",
    taskId: "RUFU-1233",
    column: "todo",
    workflowId: "wf-a",
    soleLaneForColumn: true,
    onOutcome: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(() => {
  __test_clearTaskRevealListeners();
  document.body.innerHTML = "";
});

describe("useColumnTaskReveal", () => {
  it("reveals a painted card by aligning the virtualiser to its key", () => {
    const a = args();
    const onOutcome = request().onOutcome;
    renderHook(() => useColumnTaskReveal(a));
    act(() => { notifyTaskRevealRequested(PROJECT, request({ onOutcome })); });

    expect(a.scrollToKey).toHaveBeenCalledWith("RUFU-1233", "center");
    expect(onOutcome).toHaveBeenCalledTimes(1);
    expect(onOutcome).toHaveBeenCalledWith("revealed");
    expect(a.onLoadMore).not.toHaveBeenCalled();
  });

  /*
  FNXC:TaskReveal 2026-12-03-20:42 (production repro: a reveal from a search result reported `no-lane`):
  A header search hands back a task row with no `workflowId`, so the request names no workflow while the
  lane on the deployed board names one (`[data-workflow-id="WF-001"]`). These two cases are the whole
  regression: the lane must answer for a card it holds, and must stay silent rather than page its own
  backlog when another lane of the same column could be the owner.
  */
  it("answers a request that names no workflow, which is every request a search result sends", () => {
    const a = args();
    const onOutcome = vi.fn();
    renderHook(() => useColumnTaskReveal(a));
    act(() => {
      notifyTaskRevealRequested(PROJECT, request({ workflowId: null, soleLaneForColumn: true, onOutcome }));
    });

    expect(onOutcome).toHaveBeenCalledTimes(1);
    expect(onOutcome).toHaveBeenCalledWith("revealed");
    expect(a.scrollToKey).toHaveBeenCalledWith("RUFU-1233", "center");
  });

  it("stays silent for an unnamed-workflow request it does not hold while another lane of that column exists", () => {
    const a = args({ loadedTaskIds: ["RUFU-1233"], hasMore: true, scrollerRef: { current: mountLane(["RUFU-1233"]) } });
    const onOutcome = vi.fn();
    renderHook(() => useColumnTaskReveal(a));
    act(() => {
      notifyTaskRevealRequested(PROJECT, request({
        taskId: "RUFU-9999",
        workflowId: null,
        soleLaneForColumn: false,
        onOutcome,
      }));
    });

    expect(onOutcome).not.toHaveBeenCalled();
    expect(a.onLoadMore).not.toHaveBeenCalled();
  });

  it("still refuses a request naming another workflow, even though it holds the card", () => {
    const a = args();
    const onOutcome = vi.fn();
    renderHook(() => useColumnTaskReveal(a));
    act(() => {
      notifyTaskRevealRequested(PROJECT, request({ workflowId: "wf-b", onOutcome }));
    });

    expect(onOutcome).not.toHaveBeenCalled();
  });

  it("aligns a loaded-but-unpainted row, which is the only way to reach a card with no element yet", () => {
    const a = args({ loadedTaskIds: ["RUFU-1233"], scrollerRef: { current: mountLane([]) } });
    const onOutcome = request().onOutcome;
    renderHook(() => useColumnTaskReveal(a));
    act(() => { notifyTaskRevealRequested(PROJECT, request({ onOutcome })); });

    expect(a.scrollToKey).toHaveBeenCalledWith("RUFU-1233", "center");
    expect(onOutcome).toHaveBeenCalledWith("revealed");
  });

  it("pages the lane when the card is not among its rows, then answers once the page is exhausted", () => {
    const a = args({ loadedTaskIds: ["RUFU-1233"], hasMore: true, scrollerRef: { current: mountLane(["RUFU-1233"]) } });
    const onOutcome = request({ taskId: "RUFU-9999" }).onOutcome;
    const { rerender } = renderHook(({ current }: { current: ReturnType<typeof args> }) => useColumnTaskReveal(current), {
      initialProps: { current: a },
    });

    act(() => { notifyTaskRevealRequested(PROJECT, request({ taskId: "RUFU-9999", onOutcome })); });
    expect(a.onLoadMore).toHaveBeenCalledTimes(1);
    expect(onOutcome).not.toHaveBeenCalled();

    // The page came back and it was the last one; the card is still not there.
    rerender({
      current: {
        ...a,
        loadedTaskIds: new Set(["RUFU-1233", "RUFU-1234"]),
        hasMore: false,
        scrollerRef: { current: mountLane(["RUFU-1233", "RUFU-1234"]) },
      },
    });
    expect(onOutcome).toHaveBeenCalledTimes(1);
    expect(onOutcome).toHaveBeenCalledWith("not-loaded");
  });

  it("bounds the paging it will trigger for one reveal instead of fetching a whole backlog", () => {
    const a = args({ loadedTaskIds: ["RUFU-1233"], hasMore: true, scrollerRef: { current: mountLane(["RUFU-1233"]) } });
    const onOutcome = request({ taskId: "RUFU-9999" }).onOutcome;
    const { rerender } = renderHook(({ current }: { current: ReturnType<typeof args> }) => useColumnTaskReveal(current), {
      initialProps: { current: a },
    });

    act(() => { notifyTaskRevealRequested(PROJECT, request({ taskId: "RUFU-9999", onOutcome })); });
    // Keep re-rendering as if each page arrived while `hasMore` never clears.
    for (let page = 0; page < 12; page += 1) {
      rerender({ current: { ...a, hasMore: true } });
    }

    expect(a.onLoadMore.mock.calls.length).toBeLessThanOrEqual(8);
    expect(onOutcome).toHaveBeenCalledWith("not-loaded");
  });

  it("stays silent for a lane it does not own, so the request reaches the real owner", () => {
    const a = args();
    const onOutcome = request({ column: "review", requestId: "req-other" }).onOutcome;
    renderHook(() => useColumnTaskReveal(a));
    const accepted = notifyTaskRevealRequested(PROJECT, request({ column: "review", requestId: "req-other", onOutcome }));

    expect(accepted).toBe(0);
    expect(onOutcome).not.toHaveBeenCalled();
    expect(a.scrollToKey).not.toHaveBeenCalled();
  });

  /*
  FNXC:TaskReveal 2026-12-03-20:42 (this assertion is the bug, not the contract):
  This case used to demand `accepted === 0` — a lane that names a workflow was not allowed to answer a
  request that names none. That is exactly what made every reveal from a header search report `no-lane`
  on the deployed board, because a search result carries no workflowId while every mounted lane names one.
  The corrected invariant keeps the refusal, but moves it off workflow identity and onto ownership: a lane
  answers a workflow-less request when it holds the card, and refuses while another lane of that column
  could hold it (covered above), so no lane pages a backlog on a hunch.
  */
  it("answers a workflow-less request from a lane that holds the card, whatever workflow it names", () => {
    const a = args({ workflowId: "wf-a" });
    const onOutcome = vi.fn();
    renderHook(() => useColumnTaskReveal(a));

    let accepted = 0;
    act(() => {
      accepted = notifyTaskRevealRequested(PROJECT, request({ workflowId: null, onOutcome }));
    });

    expect(accepted).toBe(1);
    expect(onOutcome).toHaveBeenCalledWith("revealed");
  });

  it("answers exactly once however many renders follow the answer", () => {
    const a = args();
    const onOutcome = request().onOutcome;
    const { rerender } = renderHook(({ current }: { current: ReturnType<typeof args> }) => useColumnTaskReveal(current), {
      initialProps: { current: a },
    });
    act(() => { notifyTaskRevealRequested(PROJECT, request({ onOutcome })); });
    for (let i = 0; i < 5; i += 1) rerender({ current: { ...a } });

    expect(onOutcome).toHaveBeenCalledTimes(1);
  });

  it("reports a broken page rather than looping on a lane whose paging errors", () => {
    const a = args({
      loadedTaskIds: ["RUFU-1233"],
      hasMore: true,
      paginationError: true,
      scrollerRef: { current: mountLane(["RUFU-1233"]) },
    });
    const onOutcome = request({ taskId: "RUFU-9999" }).onOutcome;
    renderHook(({ current }: { current: ReturnType<typeof args> }) => useColumnTaskReveal(current), {
      initialProps: { current: a },
    });
    act(() => { notifyTaskRevealRequested(PROJECT, request({ taskId: "RUFU-9999", onOutcome })); });

    expect(a.onLoadMore).not.toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledWith("not-loaded");
  });
});
