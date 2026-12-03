/*
FNXC:TaskReveal 2026-12-03-20:52:
RUFU-1233 — the real `Column` answering a locate request, which is where the design is actually wired.

The seam and orchestration unit tests prove the contract in the abstract. This file proves the two things
only a lane can get right:

1. the lane carries the identity a reveal addresses it BY. In the aggregate workflow view every workflow
   contributes a lane named `todo`, so `data-column` alone would let a reveal scroll the first `todo` it
   finds — a different workflow's card, washed as though it were the answer;
2. the lane answers inside its OWN scroll and paging ownership: `scrollToKey` for a row it has loaded but
   not painted (a card past the painted window is the normal case in a long lane, and no element exists to
   scroll to), and its own server page for a row it has never loaded. A board-level pager would be a
   second owner of lane paging, and the two would disagree about `hasMore`.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, type RenderResult } from "@testing-library/react";
import type { Task } from "@fusion/core";
import { Column } from "../Column";
import { __test_clearTaskRevealListeners, notifyTaskRevealRequested, type TaskRevealRequest } from "../../utils/taskRevealEvents";
import type { TaskRevealOutcome } from "../../utils/taskReveal";

vi.mock("../TaskCard", () => ({
  // Replaced by the minimum a reveal can address: a `.card` element carrying its id. A real TaskCard would
  // pull in badge sockets and enrichment this contract does not touch.
  TaskCard: ({ task }: { task: Task }) => <div className="card" data-id={task.id}>{task.title}</div>,
}));

const PROJECT = "project-a";

function task(id: string): Task {
  return {
    id,
    title: id,
    column: "todo",
    description: "",
    dependencies: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as Task;
}

interface LaneArgs {
  tasks?: Task[];
  serverHasMore?: boolean;
  onLoadMoreServer?: () => void;
  workflowId?: string | undefined;
}

function mountLane(args: LaneArgs = {}): { view: RenderResult; board: HTMLElement } {
  const props = {
    projectId: PROJECT,
    column: "todo" as never,
    maxConcurrent: 2,
    maxWorktrees: 2,
    showWorktreeGrouping: false,
    onMoveTask: vi.fn().mockResolvedValue({} as Task),
    onOpenDetail: vi.fn(),
    addToast: vi.fn(),
    workflowMode: true,
    // An explicit `workflowId: undefined` in the arguments means "this lane has no workflow", which is a
    // different case from "the caller did not say".
    workflowId: "workflowId" in args ? args.workflowId : "wf-a",
    tasks: args.tasks ?? [task("RUFU-1233"), task("RUFU-1234")],
    ...(args.serverHasMore !== undefined ? { serverHasMore: args.serverHasMore } : {}),
    ...(args.onLoadMoreServer ? { onLoadMoreServer: args.onLoadMoreServer } : {}),
  };
  const view = render(
    <main className="board" id="board">
      <Column {...(props as never)} />
    </main>,
  );
  const board = view.container.querySelector<HTMLElement>("#board")!;
  return { view, board };
}

function request(
  overrides: Partial<Omit<TaskRevealRequest, "onOutcome">> & { onOutcome?: (outcome: TaskRevealOutcome) => void } = {},
): TaskRevealRequest {
  return {
    requestId: "req-1",
    taskId: "RUFU-1233",
    column: "todo",
    workflowId: "wf-a",
    onOutcome: vi.fn(),
    ...overrides,
  };
}

function laneBody() {
  return document.querySelector<HTMLElement>('[data-column="todo"] .column-body')!;
}

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(() => {
  __test_clearTaskRevealListeners();
  document.body.innerHTML = "";
});

describe("Column answers a locate request", () => {
  it("names its lane by column and workflow, which is how a reveal addresses it", () => {
    mountLane();
    expect(document.querySelector<HTMLElement>('[data-column="todo"]')?.getAttribute("data-workflow-id")).toBe("wf-a");
  });

  it("marks a workflow-less lane with the empty workflow value instead of guessing one", () => {
    mountLane({ workflowId: undefined });
    expect(document.querySelector<HTMLElement>('[data-column="todo"]')?.getAttribute("data-workflow-id")).toBe("");
  });

  it("reveals a card it has painted without fetching anything", async () => {
    const onLoadMoreServer = vi.fn();
    mountLane({ onLoadMoreServer });
    const onOutcome = vi.fn();
    let accepted = 0;

    await act(async () => { accepted = notifyTaskRevealRequested(PROJECT, request({ onOutcome })); });

    expect(accepted).toBe(1);
    expect(onOutcome).toHaveBeenCalledWith("revealed");
    expect(onLoadMoreServer).not.toHaveBeenCalled();
  });

  it("aligns a loaded row the virtualiser has not painted, because no element exists to scroll to yet", async () => {
    const many = Array.from({ length: 80 }, (_unused, index) => task(`RUFU-${index}`));
    const onLoadMoreServer = vi.fn();
    mountLane({ tasks: many, onLoadMoreServer });
    expect(laneBody().querySelector('[data-id="RUFU-79"]')).toBeNull();
    const onOutcome = vi.fn();

    await act(async () => { notifyTaskRevealRequested(PROJECT, request({ taskId: "RUFU-79", onOutcome })); });

    expect(onOutcome).toHaveBeenCalledWith("revealed");
    // The lane moved: the only way a row that has never been painted becomes visible.
    expect(laneBody().scrollTop).toBeGreaterThan(0);
    expect(onLoadMoreServer).not.toHaveBeenCalled();
  });

  it("fetches its own next page for a card it never loaded, and answers honestly once the lane is at its end", async () => {
    const onLoadMoreServer = vi.fn();
    const { view } = mountLane({ tasks: [task("RUFU-1233")], serverHasMore: true, onLoadMoreServer });
    const onOutcome = vi.fn();

    await act(async () => { notifyTaskRevealRequested(PROJECT, request({ taskId: "RUFU-9999", onOutcome })); });
    expect(onLoadMoreServer).toHaveBeenCalledTimes(1);
    expect(onOutcome).not.toHaveBeenCalled();

    // The page arrived, it was the last one, and the card is still not in the lane.
    view.rerender(
      <main className="board" id="board">
        <Column
          {...({
            projectId: PROJECT,
            column: "todo",
            maxConcurrent: 2,
            maxWorktrees: 2,
            showWorktreeGrouping: false,
            onMoveTask: vi.fn(),
            onOpenDetail: vi.fn(),
            addToast: vi.fn(),
            workflowMode: true,
            workflowId: "wf-a",
            tasks: [task("RUFU-1233"), task("RUFU-1234")],
            serverHasMore: false,
            onLoadMoreServer,
          } as never)}
        />
      </main>,
    );

    expect(onOutcome).toHaveBeenCalledTimes(1);
    expect(onOutcome).toHaveBeenCalledWith("not-loaded");
    // Bounded: the reveal did not keep asking a lane that had told it there is nothing more.
    expect(onLoadMoreServer).toHaveBeenCalledTimes(1);
  });

  it("says nothing for a lane it does not own, in column or in workflow", async () => {
    mountLane();
    const otherColumn = vi.fn();
    const otherWorkflow = vi.fn();

    await act(async () => {
      expect(notifyTaskRevealRequested(PROJECT, request({ column: "review", onOutcome: otherColumn }))).toBe(0);
      expect(notifyTaskRevealRequested(PROJECT, request({ workflowId: "wf-b", onOutcome: otherWorkflow }))).toBe(0);
    });
    expect(otherColumn).not.toHaveBeenCalled();
    expect(otherWorkflow).not.toHaveBeenCalled();
  });

  it("is silent for another project's request", async () => {
    mountLane();
    const onOutcome = vi.fn();
    await act(async () => {
      expect(notifyTaskRevealRequested("project-b", request({ onOutcome }))).toBe(0);
    });
    expect(onOutcome).not.toHaveBeenCalled();
  });
});
