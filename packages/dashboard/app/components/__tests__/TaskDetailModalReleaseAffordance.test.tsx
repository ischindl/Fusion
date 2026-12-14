import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Column, Task, TaskReleaseGateVerdict } from "@fusion/core";
import {
  makeTask,
  noop,
  noopDelete,
  noopMerge,
  noopOpenDetail,
  openTaskDetailActionsMenu,
  resetTaskDetailFetchMock,
  setupTaskDetailModalHooks,
} from "./TaskDetailModal.test-helpers";
import { TaskDetailModal } from "../TaskDetailModal";
import * as dashboardApi from "../../api";
import type { TaskDetail } from "@fusion/core";

/*
FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
Per-host render coverage for the Task Detail surface of the operator release entry point. The
symptom this card closes: a held card with an approved plan and zero WIP offered NO interface
element anywhere that asked the release authority to run, so a wrongly refused release left the
operator with direct database surgery as the only lever. Task Detail is one of the three menu
hosts (with the board card and the list row); its Actions overflow menu must offer the same
enabled "Release from hold" item for a row carrying the server release verdict, and the press
must reach the wired onPromoteTask operation. A card WITHOUT a verdict must offer nothing — not
a disabled shell, not a note-styled row.
*/

setupTaskDetailModalHooks();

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

function renderModal(task: TaskDetail, overrides: Record<string, unknown> = {}) {
  vi.mocked(dashboardApi.fetchTaskDetail).mockResolvedValue(task);
  return render(
    <TaskDetailModal
      task={task}
      initialTab="definition"
      onClose={noop}
      onDeleteTask={noopDelete}
      onMergeTask={noopMerge}
      onOpenDetail={noopOpenDetail}
      addToast={noop}
      {...(overrides as object)}
    />,
  );
}

describe("Task Detail release affordance (RUFU-999)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("a held card with a release verdict offers Release from hold and pressing it calls the promote operation", async () => {
    const onPromoteTask = vi.fn(async () => ({ column: "in-progress" } as Task));
    renderModal(makeTask({ column: "todo" as Column, releaseGate: releaseVerdict() }), { onPromoteTask });

    const menu = await openTaskDetailActionsMenu();
    const item = within(menu).getByTestId("task-release-from-hold");
    // Enabled, pressable, never a disabled or note-styled shell.
    expect(item).not.toHaveAttribute("aria-disabled", "true");
    expect((item as HTMLButtonElement).disabled).toBe(false);
    expect(item.textContent).toContain("Release from hold");

    fireEvent.click(item);
    await waitFor(() => expect(onPromoteTask).toHaveBeenCalledWith("FN-099"));
  });

  it("a refused press surfaces the catalog-resolved sentence, never a raw board.rejection key", async () => {
    const addToast = vi.fn();
    const onPromoteTask = vi.fn(async () => {
      throw promoteRejection();
    });
    renderModal(
      makeTask({ column: "todo" as Column, releaseGate: releaseVerdict({ promoteBlocked: true, reason: "plan-review-pending" }) }),
      { onPromoteTask, addToast },
    );

    const menu = await openTaskDetailActionsMenu();
    fireEvent.click(within(menu).getByTestId("task-release-from-hold"));

    await waitFor(() => expect(onPromoteTask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(addToast).toHaveBeenCalled());
    const refusal = String(addToast.mock.calls.map((call) => call[0]).join("\n"));
    // The test i18n falls back to the code default: the sentence, never the key.
    expect(refusal).not.toContain("board.rejection");
    expect(refusal).toMatch(/workflow guard still holds this card/i);
  });

  it("a card with no release verdict offers no release item at all", async () => {
    const onPromoteTask = vi.fn(async () => ({ column: "in-progress" } as Task));
    renderModal(makeTask({ column: "todo" as Column }), { onPromoteTask });

    const menu = await openTaskDetailActionsMenu();
    expect(within(menu).queryByTestId("task-release-from-hold")).toBeNull();
    expect(Array.from(menu.querySelectorAll("[role='menuitem']")).some((item) => /Release from hold/.test(item.textContent ?? ""))).toBe(false);
    expect(onPromoteTask).not.toHaveBeenCalled();
  });
});