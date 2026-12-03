import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

/*
FNXC:ArchiveLane 2026-12-02-07:18 (RUFU-564): the archived lane is a real lane of a forked product line.
It is the ONLY lane that can collapse (a viewing choice about history, never about live work), it marks
itself for styling, and it keeps its rows mounted while expanded so an operator can read them.
*/

vi.mock("../TaskCard", () => ({
  TaskCard: ({ task }: { task: { id: string } }) => <span>card-{task.id}</span>,
}));

vi.mock("../QuickEntryBox", () => ({ QuickEntryBox: () => <div data-testid="mock-quick-entry" /> }));

import { Column } from "../Column";

/** A card sitting in the archived lane (the resolved lane id, whatever the workflow names it). */
const FILED_TASK = {
  id: "FN-ARCH-1",
  label: "RUFU-564",
  description: "Restore task archiving",
  column: "archived",
  status: null,
  archivedAt: "2026-12-01T10:00:00.000Z",
  completedAt: "2026-11-30T10:00:00.000Z",
  createdAt: "2026-11-30T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  dependencies: [],
  steps: [],
  currentStep: 0,
  log: [],
};

const noopProps = {
  projectId: undefined,
  maxWorktrees: 3,
  showWorktreeGrouping: false,
  onOpenHistory: undefined,
  onMoveTask: vi.fn(async () => FILED_TASK),
  onBoostTask: vi.fn(async () => FILED_TASK),
  onPauseTask: vi.fn(async () => FILED_TASK),
  onUnpauseTask: vi.fn(async () => FILED_TASK),
  onResetTask: vi.fn(async () => FILED_TASK),
  onDuplicateTask: vi.fn(async () => FILED_TASK),
  onMergeTask: vi.fn(async () => FILED_TASK),
  onOpenDetail: vi.fn(),
  onRefinementCreated: vi.fn(),
  onOpenGroupModal: vi.fn(),
  addToast: vi.fn(),
  onQuickCreate: undefined,
  autoMerge: true,
  globalPaused: false,
  onUpdateTask: vi.fn(async () => FILED_TASK),
  onRetryTask: undefined,
  onOpenChatWithPrefill: undefined,
  onRevertTask: undefined,
  onRestoreRevertTask: undefined,
  onDeleteTask: undefined,
  totalTaskCount: undefined,
};

function renderLane(over: Record<string, unknown> = {}) {
  return render(
    <Column
      column={"archived" as never}
      columnDisplayName="Archived"
      columnFlags={{ archived: true, complete: true }}
      tasks={[FILED_TASK] as never}
      {...(noopProps as never)}
      {...(over as never)}
    />,
  );
}

describe("Column archived lane", () => {
  it("renders its cards expanded, marks the lane for styling, and reports the expanded state", () => {
    const { container } = renderLane();
    expect(screen.getByText("card-FN-ARCH-1")).toBeDefined();
    const lane = container.querySelector(".column");
    expect(lane?.className).toContain("column-archived");
    expect(lane?.getAttribute("data-collapsed")).toBe("false");
  });

  it("hides its rows while collapsed but keeps the header and its expand control", () => {
    const onToggleCollapse = vi.fn();
    renderLane({ collapsed: true, onToggleCollapse });
    // The body is unmounted (the cheap choice for history), while the header stays operable.
    expect(screen.queryByText("card-FN-ARCH-1")).toBeNull();
    expect(screen.getByText("Archived")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /archived/i }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
  });

  it("lets no other lane collapse, whatever a caller passes", () => {
    // Only the archive may be folded away. A live lane that could collapse would hide WIP behind a
    // viewing state, so `collapsed` is inert outside the archived lane by construction.
    const { container } = render(
      <Column
        column={"in-progress" as never}
        columnDisplayName="In progress"
        columnFlags={{ countsTowardWip: true }}
        tasks={[{ ...FILED_TASK, column: "in-progress" }] as never}
        collapsed
        onToggleCollapse={vi.fn()}
        {...(noopProps as never)}
      />,
    );
    expect(screen.getByText("card-FN-ARCH-1")).toBeDefined();
    const lane = container.querySelector(".column");
    expect(lane?.className).not.toContain("column-collapsed");
    expect(lane?.className).not.toContain("column-archived");
    expect(lane?.getAttribute("data-collapsed")).toBeNull();
  });

  it("treats a trait-named lane as the archive, not the built-in id", () => {
    // A renamed archive lane (traits carry the behavior, not the id) collapses and marks identically.
    const { container } = render(
      <Column
        column={"tombstone" as never}
        columnDisplayName="Tombstone"
        columnFlags={{ archived: true, complete: true }}
        tasks={[{ ...FILED_TASK, column: "tombstone" }] as never}
        collapsed
        onToggleCollapse={vi.fn()}
        {...(noopProps as never)}
      />,
    );
    const lane = container.querySelector(".column");
    expect(lane?.className).toContain("column-archived");
    expect(lane?.getAttribute("data-collapsed")).toBe("true");
    expect(screen.queryByText("card-FN-ARCH-1")).toBeNull();
  });
});
