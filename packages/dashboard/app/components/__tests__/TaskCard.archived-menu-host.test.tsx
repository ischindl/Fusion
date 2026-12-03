import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Task } from "@fusion/core";
import { TaskCard } from "../TaskCard";

/*
FNXC:ArchiveLane 2026-12-02-20:04 (RUFU-564):
Task archiving was deleted from this product line by a misread of upstream (`d3204c1eeb`), and re-adopting
the lane puts a card in a lane that is terminal-but-not-complete: the built-in archive column carries ONLY
the `archived` trait, so `isCompleteColumn` is false for a filed card. TaskCard's context-menu emptiness
guard reads `isCompleteColumn` plus a list of wired handlers, and until now that list named no archive
handler — so on the handler-less surfaces the guard exists for (read-only docks, plugin embeddings, any
host that has not wired delete/update), an archived card rendered with NO ⋯ button and therefore no
Un-archive: a one-way door, on every input modality that is not a direct API call.

These two cases are the whole contract and they pull in opposite directions, which is why both live here:

  1. A host that wires the archive seam and nothing else still gets the menu, containing Un-archive and
     none of the live-work actions the store would refuse anyway.
  2. A host that wires NOTHING still renders no empty ⋯ shell — the guard's original purpose, which a
     careless fix would have destroyed.

The shared action model is covered by `TaskContextMenu.archived-lane.test.ts`; what only a render can see
is the guard that stands between the model and the button. The end-to-end shape, including the portaled
menu at phone width, is `packages/dashboard/src/__tests__/archive-lane-browser.test.ts`.
*/

vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../PluginSlot", () => ({ PluginSlot: () => null }));
vi.mock("../../hooks/useTaskDiffStats", () => ({ useTaskDiffStats: () => ({ stats: null, loading: false }) }));
vi.mock("../../hooks/useAgentsMapCache", () => ({
  useAgentsMapCache: () => ({ agentsMap: new Map(), agents: [], loading: false, refresh: vi.fn() }),
}));
vi.mock("../../hooks/useToast", () => ({
  useOptionalToast: () => null,
  useToast: () => ({ addToast: vi.fn(), removeToast: vi.fn(), toasts: [] }),
}));

/** Exactly what the built-in archive lane resolves to: `archived`, and deliberately no `complete`. */
const ARCHIVED_FLAGS = { archived: true, hiddenFromBoard: true } as const;

const LIVE_WORK_TEST_IDS = [
  "task-action-retry",
  "task-action-reset",
  "task-action-pause",
  "task-action-merge",
  "task-action-revert",
] as const;

function filedTask(): Task {
  return {
    id: "RUFU-5641",
    title: "A card filed into the archive",
    column: "archived",
    status: "done",
    steps: [],
    dependencies: [],
    description: "",
  } as Task;
}

function renderFiledCard(props: Partial<React.ComponentProps<typeof TaskCard>> = {}) {
  return render(
    <TaskCard
      task={filedTask()}
      onOpenDetail={vi.fn()}
      addToast={vi.fn()}
      projectId="project-1"
      taskColumnFlags={ARCHIVED_FLAGS}
      {...props}
    />,
  );
}

describe("TaskCard action menu on an archive-only host", () => {
  it("keeps the menu, and Un-archive inside it, when the host wires only the archive seam", async () => {
    const onUnarchiveTask = vi.fn().mockResolvedValue(filedTask());
    renderFiledCard({ onUnarchiveTask });

    const menuButton = document.querySelector<HTMLElement>('[data-testid="card-menu-btn-RUFU-5641"]');
    expect(menuButton, "a filed card on an archive-only host must not be left without its action menu").toBeTruthy();

    fireEvent.click(menuButton!);
    await waitFor(() => expect(screen.queryByTestId("task-action-unarchive")).toBeTruthy());

    /* The lane's one door, and no action that mutates live work beside it. */
    expect(screen.getByText(/unarchive/i)).toBeTruthy();
    expect(screen.queryByTestId("task-action-archive"), "a filed card is never also archivable").toBeNull();
    for (const liveWorkTestId of LIVE_WORK_TEST_IDS) {
      expect(screen.queryByTestId(liveWorkTestId), `${liveWorkTestId} is inert on a filed card`).toBeNull();
    }
  });

  it("renders no empty action shell on a host that wires nothing at all", () => {
    renderFiledCard();
    /*
    The guard's own purpose survives the fix: an affordance that can do nothing is worse than no
    affordance, which is the dead-affordance class this card refuses everywhere.
    */
    expect(document.querySelector('[data-testid="card-menu-btn-RUFU-5641"]')).toBeNull();
  });
});
