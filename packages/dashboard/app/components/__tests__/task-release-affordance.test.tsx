import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Column, Task, TaskReleaseGateVerdict } from "@fusion/core";
import { TaskCard } from "../TaskCard";
import { ListView } from "../ListView";
import { writeBoardWorkflowsCache } from "../../utils/boardWorkflowsCache";
import { readAppFile, listComponentFiles } from "../../test/cssFixture";
import { noop, noopDelete } from "./TaskDetailModal.test-helpers";

/*
FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
Symptom verification + host census for the operator release entry point.

Original symptom: an operator could not move a card from `todo` to `in-progress` while WIP was
0/10 and the plan was approved — no UI element offered a release, and POST /api/tasks/:id/promote
was unreachable from the interface. Exact reproduction: a card in a hold lane whose row carries the
server release verdict with a release target; pressing the menu's release item must call the
promote operation, and a refused press must surface a readable, catalog-resolved sentence rather
than a raw `board.rejection.*` key. The census half clones `task-priority-removal.test.tsx`'s Boost
census: a host that renders a live card but forgets to forward `onPromoteTask` silently withholds
the operator's only manual release lever, with no error anywhere.
*/

vi.mock("../../hooks/useToast", () => ({
  useOptionalToast: () => null,
  useToast: () => ({ addToast: vi.fn(), removeToast: vi.fn(), toasts: [] }),
}));

const COMPONENT_FILES = listComponentFiles().filter((file) => !file.includes("__tests__/"));

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length));
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-198",
    title: "Held card ready for release",
    description: "A card in a hold lane with a server release verdict.",
    column: "todo" as Column,
    status: undefined,
    steps: [],
    currentStep: 0,
    dependencies: [],
    log: [],
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function releaseVerdict(overrides: Partial<TaskReleaseGateVerdict> = {}): TaskReleaseGateVerdict {
  return {
    promoteBlocked: false,
    unplannedForExecution: false,
    blockedOnApproval: false,
    reason: null,
    readyAtCapacityBoundary: false,
    releaseTargetColumn: "in-progress",
    evaluatedAt: "2026-12-12T00:00:00.000Z",
    ...overrides,
  };
}

/** The structured 409 shape `extractTransitionRejection` reads out of an ApiRequestError. */
function promoteRejection(messageKey = "board.rejection.promoteRejected"): Error {
  const err = new Error("Request failed: 409") as Error & { details?: Record<string, unknown> };
  err.details = { code: "guard-rejected", messageKey, retryable: false };
  return err;
}

const menuItems = () => Array.from(document.querySelectorAll<HTMLElement>("[role='menuitem']"));

function mockMobileViewport(): () => void {
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: vi.fn() });
  }
  Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });
  const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query === "(max-width: 768px)" || query === "(max-width: 768px), (max-height: 480px)",
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  return () => {
    matchMediaSpy.mockRestore();
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  };
}

describe("RUFU-999 symptom: a held card with a release verdict offers a working release surface", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("board card: the menu offers Release from hold and pressing it calls the promote operation", async () => {
    const onPromoteTask = vi.fn(async () => makeTask({ column: "in-progress" as Column }));
    render(
      <TaskCard
        task={makeTask({ releaseGate: releaseVerdict() })}
        onOpenDetail={noop}
        addToast={noop}
        onPromoteTask={onPromoteTask}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
    const item = await screen.findByRole("menuitem", { name: "Release from hold" });
    fireEvent.click(item);
    await waitFor(() => expect(onPromoteTask).toHaveBeenCalledWith("FN-198"));
  });

  it("board card: a refused press surfaces a readable sentence, never a raw board.rejection key", async () => {
    const onPromoteTask = vi.fn(async () => {
      throw promoteRejection();
    });
    const addToast = vi.fn();
    render(
      <TaskCard
        task={makeTask({ releaseGate: releaseVerdict({ promoteBlocked: true, reason: "plan-review-pending" }) })}
        onOpenDetail={noop}
        addToast={addToast}
        onPromoteTask={onPromoteTask}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
    const item = await screen.findByRole("menuitem", { name: "Release from hold" });
    fireEvent.click(item);
    await waitFor(() => expect(onPromoteTask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(addToast).toHaveBeenCalled());
    const refusal = String(addToast.mock.calls.map((call) => call[0]).join("\n"));
    // The catalog-resolved sentence (test i18n falls back to the code default), never the key.
    expect(refusal).not.toContain("board.rejection");
    expect(refusal).toMatch(/workflow guard still holds this card/i);
  });

  it("board card: a card with no release verdict offers no release item", async () => {
    const onPromoteTask = vi.fn(async () => makeTask());
    render(
      <TaskCard
        task={makeTask()}
        onOpenDetail={noop}
        addToast={noop}
        onDeleteTask={noopDelete}
        onPromoteTask={onPromoteTask}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
    await screen.findByRole("menuitem", { name: "Delete" });
    expect(menuItems().some((item) => /Release from hold/.test(item.textContent ?? ""))).toBe(false);
    expect(onPromoteTask).not.toHaveBeenCalled();
  });

  it("list row (desktop): the context menu offers the release item and pressing it calls the promote operation", async () => {
    const onPromoteTask = vi.fn(async () => makeTask({ column: "in-progress" as Column }));
    writeBoardWorkflowsCache("project-fn-199", {
      flagEnabled: true,
      defaultWorkflowId: "builtin:coding",
      workflows: [{
        id: "builtin:coding",
        name: "Coding",
        columns: [
          { id: "todo", name: "Todo", flags: { hold: true } },
          { id: "in-progress", name: "In Progress", flags: { countsTowardWip: true } },
        ],
      }],
      taskWorkflowIds: { "FN-198": "builtin:coding" },
    });
    render(
      <ListView
        tasks={[makeTask({ releaseGate: releaseVerdict() })]}
        onDeleteTask={async () => makeTask()}
        onMergeTask={async () => ({ merged: false, task: makeTask(), branch: "main", worktreeRemoved: false, branchDeleted: false })}
        onOpenDetail={noop}
        addToast={noop}
        projectId="project-fn-199"
        onPromoteTask={onPromoteTask}
      />,
    );
    await waitFor(() => expect(document.querySelector(".list-row[data-id='FN-198']")).toBeTruthy());
    fireEvent.contextMenu(document.querySelector<HTMLElement>(".list-row[data-id='FN-198']")!, { clientX: 40, clientY: 40 });
    const item = await screen.findByRole("menuitem", { name: "Release from hold" });
    fireEvent.click(item);
    await waitFor(() => expect(onPromoteTask).toHaveBeenCalledWith("FN-198"));
  });

  it("mobile phone breakpoint: a long-pressed held card row offers the release item", async () => {
    vi.useFakeTimers();
    const restoreViewport = mockMobileViewport();
    try {
      const onPromoteTask = vi.fn(async () => makeTask({ column: "in-progress" as Column }));
      writeBoardWorkflowsCache("project-fn-199-mobile", {
        flagEnabled: true,
        defaultWorkflowId: "builtin:coding",
        workflows: [{
          id: "builtin:coding",
          name: "Coding",
          columns: [
            { id: "todo", name: "Todo", flags: { hold: true } },
            { id: "in-progress", name: "In Progress", flags: { countsTowardWip: true } },
          ],
        }],
        taskWorkflowIds: { "FN-198": "builtin:coding" },
      });
      render(
        <ListView
          tasks={[makeTask({ releaseGate: releaseVerdict() })]}
          onDeleteTask={async () => makeTask()}
          onMergeTask={async () => ({ merged: false, task: makeTask(), branch: "main", worktreeRemoved: false, branchDeleted: false })}
          onOpenDetail={noop}
          addToast={noop}
          projectId="project-fn-199-mobile"
          onPromoteTask={onPromoteTask}
        />,
      );
      const card = document.querySelector<HTMLElement>(".list-card[data-id='FN-198']");
      expect(card).not.toBeNull();
      fireEvent.pointerDown(card!, { pointerType: "touch", pointerId: 1, clientX: 24, clientY: 32 });
      act(() => {
        vi.advanceTimersByTime(550);
      });
      // Synchronous assertion after the timer advance — waitFor would poll on fake timers.
      expect(menuItems().some((item) => /Release from hold/.test(item.textContent ?? ""))).toBe(true);
      expect(onPromoteTask).not.toHaveBeenCalled();
    } finally {
      restoreViewport();
      vi.useRealTimers();
    }
  });
});

describe("RUFU-999 census: the release operation reaches every live TaskCard host", () => {
  /*
  Hosts are enumerated from the source — every production component containing a `<TaskCard`
  element — and each one must land in exactly one of the two verdicts below, so a new host fails
  the census until someone decides which verdict it belongs to. The classification mirrors the
  Boost census in `task-priority-removal.test.tsx`: the same hosts stand in the operator's queue,
  and the same two hosts are outside it by a recorded decision.
  */
  const TASK_CARD_HOSTS = COMPONENT_FILES
    .filter((file) => stripComments(readAppFile(`components/${file}`)).includes("<TaskCard"))
    .map((file) => file.replace(/^(components\/)+/, ""));

  /** Hosts standing in the operator's queue: the release item must be reachable on each of them. */
  const HOSTS_FORWARDING_PROMOTE = [
    "Column.tsx",
    "WorktreeGroup.tsx",
    "DockTaskList.tsx",
    "useRightDockController.tsx",
    /*
    FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
    MainContent renders a plugin card directly but its List seam (MainContentListView) also hosts
    ListView rows, and that seam carries the release operation through — a deliberate asymmetry
    with the Boost census, where MainContent forwards nothing. Recorded here so the classification
    stays a written decision rather than a substring accident.
    */
    "dashboard/MainContent.tsx",
  ];

  /**
   * Hosts outside the queue lane, classified exactly as the Boost census classifies them: the
   * search popover is a compact live row that passes no boost/release input. Recording it here
   * keeps an omission a decision somebody wrote down, not an absence nobody looked at.
   */
  const HOSTS_WITHOUT_PROMOTE = [
    "TaskSearchResultsPopover.tsx",
  ];

  it("every TaskCard host is classified as forwarding the release operation or deliberately not", () => {
    expect([...TASK_CARD_HOSTS].sort()).toEqual(
      [...HOSTS_FORWARDING_PROMOTE, ...HOSTS_WITHOUT_PROMOTE].sort(),
    );
  });

  it.each(HOSTS_FORWARDING_PROMOTE)("%s forwards onPromoteTask", (host) => {
    expect(stripComments(readAppFile(`components/${host}`))).toContain("onPromoteTask");
  });

  it.each(HOSTS_WITHOUT_PROMOTE)("%s omits onPromoteTask as classified, not by accident", (host) => {
    expect(stripComments(readAppFile(`components/${host}`))).not.toContain("onPromoteTask");
  });

  /* Board.tsx renders no card but carries the callback from the board down to its columns;
     dropping it there would strip the release item from every column at once. */
  it("keeps Board.tsx forwarding the release operation down to its columns", () => {
    expect(stripComments(readAppFile("components/Board.tsx"))).toContain("onPromoteTask");
  });

  it("forwards the release operation to BOTH WorktreeGroup branches, active and queued", () => {
    const source = readAppFile("components/WorktreeGroup.tsx");
    const forwards = source.split("onPromoteTask={onPromoteTask}").length - 1;
    expect(forwards).toBe(2);
  });

  it("the release label never matches FN-198's destination-choice guard", () => {
    const noMoveLabels = /^(Move to|Back to|Done \(no merge\)|Move All to Todo)/;
    const modelSource = stripComments(readAppFile("components/TaskContextMenu.tsx"));
    expect(modelSource).toContain("release-from-hold");
    expect(noMoveLabels.test("Release from hold")).toBe(false);
  });
});