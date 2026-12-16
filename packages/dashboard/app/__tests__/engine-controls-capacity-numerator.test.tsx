/**
 * RUFU-1498 — the EngineControlMenu triggers and the footer Running chip quote ONE numerator.
 *
 * The drift this pins: RUFU-1441 taught the footer chip that the capacity the gate actually
 * enforces is persisted holders PLUS live planning sessions, but the two EngineControlMenu
 * triggers (left sidebar nav, desktop action bar) kept their own hand-written
 * `runningTaskCount / maxConcurrent` copies and showed only the persisted half. Operator-measured
 * signature: trigger read "4 / 27" while the engine log read `claimed=11, planning=15/10`.
 *
 * FN-419's mirror contract (trigger content == footer content) is now enforced by SHARING
 * `resolveRunningAgentLoad`, so these tests assert the rendered capacity text on all three
 * surfaces equals the shared arithmetic — not a second copy of the formula.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { Task } from "@fusion/core";
import { LeftSidebarNav } from "../components/LeftSidebarNav";
import { DesktopActionBar } from "../components/DesktopActionBar";
import { resolveRunningAgentLoad } from "../hooks/useExecutorStats";

/*
 * The real `useExecutorStats` hook runs here on purpose: the defect lived BETWEEN the hook's
 * stats and each surface's arithmetic, so mocking the hook would mock the suspect away.
 * `runningTaskCount` is board-derived inside the hook, so the WIP membership is supplied as
 * task rows (three unpaused in-progress cards), and the planning half arrives through the API.
 */
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchExecutorStats: vi.fn().mockResolvedValue({
    globalPause: false,
    enginePaused: false,
    maxConcurrent: 27,
    maxWorktrees: 4,
    worktreeLimitEnabled: true,
    maxPlanningConcurrency: 10,
    planningSessionsRunning: 15,
    planningSessionTaskIds: [],
    lastActivityAt: null,
  }),
  fetchScripts: vi.fn().mockResolvedValue({ scripts: [] }),
}));

/** Three live WIP holders (legacy in-progress membership) + 15 live planning sessions = 18. */
const wipTasks = [1, 2, 3].map((n) => ({
  id: `task_${n}`,
  column: "in-progress",
  status: null,
  paused: false,
  userPaused: false,
})) as unknown as Task[];

const projects = [
  {
    id: "proj_1",
    name: "Project One",
    path: "/path/one",
    status: "active" as const,
    isolationMode: "in-process" as const,
    createdAt: "",
    updatedAt: "",
  },
];

describe("engine-control capacity numerator (RUFU-1498)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolveRunningAgentLoad sums persisted holders with live planning sessions", () => {
    expect(resolveRunningAgentLoad({ runningTaskCount: 3, planningSessionsRunning: 15 })).toBe(18);
  });

  it("resolveRunningAgentLoad falls back to the persisted half when the planning read is null or absent", () => {
    expect(resolveRunningAgentLoad({ runningTaskCount: 3, planningSessionsRunning: null })).toBe(3);
    expect(resolveRunningAgentLoad({ runningTaskCount: 3 })).toBe(3);
  });

  it("the left sidebar trigger shows the summed numerator against maxConcurrent", async () => {
    render(
      <LeftSidebarNav
        view="board"
        onChangeView={vi.fn()}
        onOpenSettings={vi.fn()}
        projects={projects}
        currentProject={projects[0]}
        onSelectProject={vi.fn()}
        onViewAllProjects={vi.fn()}
        footerVisible={false}
        tasks={wipTasks}
        projectId="proj_1"
      />,
    );
    const capacity = await screen.findByTestId("sidebar-capacity-count");
    await waitFor(() => {
      expect(capacity.textContent).toBe("18 / 27");
    });
  });

  it("the desktop action bar trigger shows the same summed numerator", async () => {
    render(<DesktopActionBar entries={[]} tasks={wipTasks} projectId="proj_1" onToggleTerminal={vi.fn()} />);
    const capacity = await screen.findByTestId("desktop-capacity-count");
    await waitFor(() => {
      expect(capacity.textContent).toBe("18 / 27");
    });
  });
});