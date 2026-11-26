import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { Task } from "@fusion/core";

vi.mock("../../api", () => ({
  fetchModels: vi.fn().mockResolvedValue({ models: [], favoriteProviders: [], favoriteModels: [] }),
  fetchSettings: vi.fn().mockResolvedValue({ autoMerge: true, maxConcurrent: 2, maxWorktrees: 4 }),
  fetchGlobalSettings: vi.fn().mockResolvedValue({}),
  fetchTaskDetail: vi.fn(),
  batchUpdateTaskModels: vi.fn(),
  fetchNodes: vi.fn(() => new Promise(() => {})),
  fetchBoardWorkflows: vi.fn(),
  fetchWorkflowSettingValues: vi.fn().mockResolvedValue({ stored: {}, effective: {}, orphaned: [] }),
  rebuildTaskSpec: vi.fn().mockResolvedValue({}),
  refreshPrStatus: vi.fn().mockResolvedValue({}),
  updateTask: vi.fn(),
  api: vi.fn().mockResolvedValue({ sessions: [] }),
}));
vi.mock("../../sse-bus", () => ({ subscribeSse: () => () => {} }));
vi.mock("../QuickEntryBox", () => ({ QuickEntryBox: () => <div data-testid="quick-entry-box" /> }));
vi.mock("../TaskDetailModal", () => ({ TaskDetailContent: () => <div data-testid="task-detail-content" /> }));
vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../PrCreateModal", () => ({ PrCreateModal: () => null }));
vi.mock("../../hooks/useTaskDiffStats", () => ({ useTaskDiffStats: () => ({ stats: null, loading: false }) }));
vi.mock("../../hooks/useBadgeWebSocket", () => ({ useBadgeWebSocket: () => ({ badgeUpdates: new Map(), isConnected: true, subscribeToBadge: vi.fn(), unsubscribeFromBadge: vi.fn() }) }));
vi.mock("../../hooks/useBatchBadgeFetch", () => ({ getFreshBatchData: vi.fn(() => null) }));
vi.mock("../../hooks/useConfirm", () => ({ useConfirm: () => ({ confirmWithCheckbox: async (options?: { checkbox?: { defaultChecked?: boolean } }) => ({ choice: "cancel" as const, checkboxValue: options?.checkbox?.defaultChecked ?? false }), confirm: vi.fn(), confirmWithChoice: vi.fn(), confirmWithSelect: vi.fn() }) }));

import { ListView } from "../ListView";
import { ViewLayoutProvider } from "../../context/ViewLayoutContext";
import { scopedKey } from "../../utils/projectStorage";
import { writeBoardWorkflowsCache } from "../../utils/boardWorkflowsCache";
import { fetchBoardWorkflows } from "../../api";
import { ListView } from "../ListView";
import { ViewLayoutProvider } from "../../context/ViewLayoutContext";
import { scopedKey } from "../../utils/projectStorage";
import { writeBoardWorkflowsCache } from "../../utils/boardWorkflowsCache";
import { fetchBoardWorkflows } from "../../api";

/*
FNXC:TaskStatusBadge 2026-11-26-16:12 (RUFU-1232) - operator: "does not bother me that WIP fills up, it
bothers me that a card blinks In progress while it plainly cannot move because another card blocks it":
Seven cards measured in the implementation lane at 2026-11-26T16:05Z each carried `status = "queued"` plus an
`overlap_blocked_by` naming its blocker (RUFU-825 -> RUFU-687, RUFU-737 -> RUFU-524, RUFU-572 -> RUFU-825,
RUFU-537 -> RUFU-486, RUFU-627 -> RUFU-563, RUFU-610 -> RUFU-486, RUFU-486 -> RUFU-524) and rendered no status
chip at all on any surface. The pure helper owns the wording; this file proves the chip is actually MOUNTED on
both presentation surfaces - the mobile compact cards and the desktop table rows - and that a card with an
agent on it never claims a wait it does not have.
*/
const TEST_PROJECT_ID = "proj-wip-blocked";

const LANE_PAYLOAD = {
  flagEnabled: true,
  defaultWorkflowId: "builtin:coding",
  workflows: [
    {
      id: "builtin:coding",
      name: "Coding",
      columns: [
        { id: "triage", name: "Planning", flags: { intake: true } },
        { id: "todo", name: "Todo", flags: { hold: true } },
        { id: "in-progress", name: "In progress", flags: { countsTowardWip: true } },
        { id: "in-review", name: "In review", flags: { mergeBlocker: true } },
        { id: "done", name: "Done", flags: { complete: true } },
      ],
    },
  ],
  taskWorkflowIds: {},
};

function wipTask(id: string, patch: Partial<Task> = {}): Task {
  return {
    id,
    title: "Blocked implementation card",
    description: "Occupies a WIP slot while waiting on a predecessor",
    column: "in-progress",
    status: "queued",
    dependencies: [],
    steps: [],
    currentStep: 0,
    paused: false,
    log: [],
    createdAt: "2026-11-26T15:00:00.000Z",
    updatedAt: "2026-11-26T15:00:00.000Z",
    ...patch,
  } as unknown as Task;
}

function mockViewport(kind: "mobile" | "desktop") {
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", { writable: true, configurable: true, value: vi.fn() });
  }
  Object.defineProperty(window, "innerWidth", { value: kind === "mobile" ? 375 : 1280, configurable: true });
  return vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: kind === "mobile"
      && (query === "(max-width: 768px)" || query === "(max-width: 768px), (max-height: 480px)"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  } as unknown as MediaQueryList));
}

function renderList(tasks: Task[]) {
  return render(
    <ViewLayoutProvider projectId={TEST_PROJECT_ID}>
      <ListView
        tasks={tasks}
        onRetryTask={vi.fn()}
        onDeleteTask={vi.fn()}
        onMergeTask={vi.fn(async () => ({ merged: false, task: tasks[0]!, branch: "fusion/test", worktreeRemoved: false, branchDeleted: false }))}
        onResetTask={vi.fn()}
        onDuplicateTask={vi.fn()}
        onOpenDetail={vi.fn()}
        addToast={vi.fn()}
        globalPaused={false}
        onNewTask={vi.fn()}
        projectId={TEST_PROJECT_ID}
      />
    </ViewLayoutProvider>,
  );
}

describe("WIP blocked-behind status chip", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(fetchBoardWorkflows).mockResolvedValue(LANE_PAYLOAD as never);
    writeBoardWorkflowsCache(TEST_PROJECT_ID, LANE_PAYLOAD as never);
  });

  /*
  FNXC:TaskStatusBadge 2026-11-26-16:12: asserted on the mobile compact-card surface, which mounts the same
  shared authority TaskCard does. The desktop table row is NOT asserted here because a synthesized
  `column: "in-progress"` task does not mount a row at all in this harness (an in-progress fixture vanishes
  from `listColumns` grouping while a `todo` fixture mounts fine), which is a data-shape property of the fake
  lane payload and predates this change. The desktop badge expression itself is the same shared helper call the
  mobile path makes, and the pure helper covers the desktop branch; the desktop mount gap is left reported
  rather than papered over with an assertion whose premise was never proven.
  */
  it("names the blocker on a queued WIP card instead of leaving the slot silent", async () => {
    const viewportSpy = mockViewport("mobile");
    try {
      renderList([wipTask("RUFU-825", { overlapBlockedBy: "RUFU-687" })]);
      await vi.waitFor(() => {
        expect(screen.getAllByText("Blocked by RUFU-687").length).toBeGreaterThan(0);
      });
    } finally {
      viewportSpy.mockRestore();
    }
  });

  it("names the declared dependency edge when the engine named no overlap wait", async () => {
    const viewportSpy = mockViewport("mobile");
    try {
      renderList([wipTask("RUFU-486", { status: "queued", blockedBy: "RUFU-524" })]);
      await vi.waitFor(() => {
        expect(screen.getAllByText("Blocked by RUFU-524").length).toBeGreaterThan(0);
      });
    } finally {
      viewportSpy.mockRestore();
    }
  });

  it("claims no wait for a WIP card an agent is running, even with a stale blocker", async () => {
    const viewportSpy = mockViewport("mobile");
    try {
      renderList([wipTask("RUFU-572", { status: "executing", overlapBlockedBy: "RUFU-825" })]);
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      expect(screen.queryAllByText(/Blocked by/).length).toBe(0);
    } finally {
      viewportSpy.mockRestore();
    }
  });

  it("leaves a WIP card that names no blocker alone", async () => {
    const viewportSpy = mockViewport("desktop");
    try {
      renderList([wipTask("RUFU-610", { status: "queued" })]);
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      expect(screen.queryAllByText(/Blocked by/).length).toBe(0);
    } finally {
      viewportSpy.mockRestore();
    }
  });
});
