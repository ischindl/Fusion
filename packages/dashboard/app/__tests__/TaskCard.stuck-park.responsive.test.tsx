/*
FNXC:StuckKillBudget 2026-12-10-02:10 (RUFU-901):
The card-face half of end state E2, asserted at both the desktop and the narrow mobile card
breakpoints. The detector's exhaustion park writes `STUCK_LOOP_EXHAUSTED_PAUSE_REASON`; the shared
pause-reason table (core) carries its words, and the stall chip must render those words at every
breakpoint — never the raw slug the resolver's generic fallback would interpolate. The same case
also pins the 2026-08-17 operator removal: no stuck badge, no `stuck` card class, ever comes back.

No dedicated responsive card suite existed before this file; the File Scope glob
`packages/dashboard/app/__tests__/*.responsive*.test.tsx` authorises creating it here rather than
re-editing the 9,000-line TaskCard.test.tsx harness.
*/
import React from "react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { createLucideMock } from "../test/mockLucide";
import { TaskCard } from "../components/TaskCard";
import { STUCK_LOOP_EXHAUSTED_PAUSE_REASON } from "@fusion/core";
import type { Task } from "@fusion/core";

vi.mock("../hooks/useToast", () => ({
  useOptionalToast: () => null,
  useToast: () => ({ addToast: vi.fn(), removeToast: vi.fn(), toasts: [] }),
}));
vi.mock("lucide-react", async (importActual) => createLucideMock(importActual as () => Promise<Record<string, unknown>>));
vi.mock("../components/ProviderIcon", () => ({
  ProviderIcon: ({ provider }: { provider: string }) => <span data-testid={`provider-icon-${provider}`} />,
}));
vi.mock("../components/PrCreateModal", () => ({
  PrCreateModal: () => <div data-testid="pr-create-modal" />,
}));
vi.mock("../hooks/useTaskDiffStats", () => ({
  useTaskDiffStats: () => ({ stats: null, loading: false }),
}));
vi.mock("../hooks/useBadgeWebSocket", () => ({
  useBadgeWebSocket: () => ({
    badgeUpdates: new Map<string, unknown>(),
    isConnected: true,
    subscribeToBadge: vi.fn(),
    unsubscribeFromBadge: vi.fn(),
  }),
}));
vi.mock("../hooks/useBatchBadgeFetch", () => ({
  getFreshBatchData: vi.fn(() => null),
}));
vi.mock("../api", () => ({
  addressPrFeedback: vi.fn(),
  fetchTaskDetail: vi.fn(),
  uploadAttachment: vi.fn(),
  fetchMission: vi.fn(),
  fetchAgent: vi.fn(),
  fetchAgents: vi.fn(),
  rebuildTaskSpec: vi.fn(),
  refreshPrStatus: vi.fn(),
  refineTask: vi.fn(),
  fetchBoardWorkflows: vi.fn().mockResolvedValue({ flagEnabled: true, defaultWorkflowId: "wf-a", workflows: [], taskWorkflowIds: {} }),
  fetchWorkflowSettingValues: vi.fn().mockResolvedValue({ stored: {}, effective: {}, orphaned: [] }),
}));
vi.mock("../hooks/useConfirm", () => ({
  useConfirm: () => ({
    confirm: vi.fn(),
    confirmWithChoice: vi.fn(),
    confirmWithCheckbox: vi.fn(),
    confirmWithSelect: vi.fn(),
  }),
}));

const noop = () => {};

function parkedTask(): Task {
  return {
    id: "FN-901",
    title: "Stuck-kill parked card",
    column: "in-progress",
    status: "failed",
    error: "STUCK_LOOP_EXHAUSTED: stuck detector killed FN-901 6/6 times without forward progress",
    paused: true,
    pausedReason: STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
    pausedByAgentId: "stuck-detector",
    stuckKillCount: 6,
    steps: [],
    dependencies: [],
    description: "",
  } as unknown as Task;
}

function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
}

describe("TaskCard stuck-kill park face (RUFU-901, E2)", () => {
  afterEach(() => {
    cleanup();
  });

  it.each([
    { breakpoint: "desktop", width: 1440 },
    { breakpoint: "narrow mobile", width: 390 },
  ])("at the $breakpoint breakpoint the chip renders the table's words, never the raw slug, and no stuck badge exists", ({ width }) => {
    setViewportWidth(width);
    render(<TaskCard task={parkedTask()} onOpenDetail={noop} addToast={noop} />);

    // E2: the parked card's stall chip resolves the shared table's human words.
    const chip = screen.getByTestId("card-stall-reason-FN-901");
    expect(chip.textContent).toContain("Stuck-session recovery exhausted");
    // The raw pause-reason slug must never reach the face.
    expect(chip.textContent).not.toContain(STUCK_LOOP_EXHAUSTED_PAUSE_REASON);
    expect(document.body.textContent).not.toContain(STUCK_LOOP_EXHAUSTED_PAUSE_REASON);

    // The 2026-08-17 operator removal holds: no stuck status badge, no stuck card class.
    expect(screen.queryByText("Stuck", { exact: true })).toBeNull();
    expect(document.querySelector(".card.stuck")).toBeNull();
    expect(document.querySelector(".card-status-badge.stuck")).toBeNull();
  });
});