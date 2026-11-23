import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Task } from "@fusion/core";
import { TaskCard } from "../TaskCard";

vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../PrCreateModal", () => ({ PrCreateModal: () => null }));
vi.mock("../../hooks/useTaskDiffStats", () => ({ useTaskDiffStats: () => ({ stats: null, loading: false }) }));
vi.mock("../../hooks/useBadgeWebSocket", () => ({ useBadgeWebSocket: () => ({ badgeUpdates: new Map(), isConnected: true, subscribeToBadge: vi.fn(), unsubscribeFromBadge: vi.fn() }) }));
vi.mock("../../hooks/useBatchBadgeFetch", () => ({ getFreshBatchData: vi.fn(() => null) }));
vi.mock("../../hooks/useConfirm", () => ({ useConfirm: () => ({ confirmWithCheckbox: async (options?: { checkbox?: { defaultChecked?: boolean } }) => ({ choice: "cancel" as const, checkboxValue: options?.checkbox?.defaultChecked ?? false }), confirm: vi.fn(), confirmWithChoice: vi.fn() }) }));
vi.mock("../../api", () => ({ fetchWorkflowSettingValues: vi.fn().mockResolvedValue({ stored: {}, effective: {}, orphaned: [] }) }));

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-209",
    title: "Frozen external obstacle",
    description: "Keep exact work",
    column: "in-progress",
    dependencies: [],
    steps: [{ name: "Implementation", status: "done" }, { name: "Testing & Verification", status: "in-progress" }],
    currentStep: 1,
    status: "blocked",
    paused: true,
    pausedReason: "external-block",
    error: "BLOCKED: host-environment/ENOSPC: no space left on device, write",
    externalBlock: {
      origin: "host-environment",
      code: "ENOSPC",
      message: "no space left on device, write",
      source: "agent-declaration",
      blockedAt: "2026-08-28T00:00:00.000Z",
      resume: { column: "in-progress", nodeId: "steps#1:step-execute", currentStep: 1, worktree: "/worktree", branch: "fusion/fn-209" },
    },
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
    ...overrides,
  } as Task;
}

const originalRect = HTMLElement.prototype.getBoundingClientRect;
const originalInnerWidth = window.innerWidth;

beforeEach(() => {
  HTMLElement.prototype.getBoundingClientRect = vi.fn(() => ({ width: 420, height: 240, top: 0, left: 0, right: 420, bottom: 240, x: 0, y: 0, toJSON: () => ({}) }));
});

afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: originalInnerWidth });
  vi.restoreAllMocks();
});

describe("TaskCard external Blocked overlay", () => {
  it("shows the raw obstacle and routes explanation and exact Retry on desktop", async () => {
    const onOpenChatWithPrefill = vi.fn();
    const onRetryTask = vi.fn().mockResolvedValue(task({ status: undefined, externalBlock: undefined }));
    const { container } = render(<TaskCard task={task()} onOpenDetail={vi.fn()} addToast={vi.fn()} onOpenChatWithPrefill={onOpenChatWithPrefill} onRetryTask={onRetryTask} />);

    expect(screen.getByTestId("external-block-card-FN-209")).toHaveTextContent("Blocked");
    expect(screen.getByText("ENOSPC: no space left on device, write")).toBeInTheDocument();
    expect(screen.queryByText("paused")).toBeNull();
    expect(container.querySelector(".card-error")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Explain this error" }));
    expect(onOpenChatWithPrefill).toHaveBeenCalledWith("Explain this error ENOSPC: no space left on device, write and how to resolve it.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(onRetryTask).toHaveBeenCalledWith("FN-209"));
    /*
    FNXC:ColumnRestart 2026-09-17-09:16:
    FN-499 negative control: an externally blocked resume is short-circuited by the route before any
    stage restart, so it must never gain a preserve-work confirmation or a second argument.
    */
    expect(onRetryTask.mock.calls[0]).toEqual(["FN-209"]);
  });

  it("keeps both mobile actions usable at the 768px breakpoint", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 768 });
    render(<TaskCard task={task()} onOpenDetail={vi.fn()} addToast={vi.fn()} onOpenChatWithPrefill={vi.fn()} onRetryTask={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Explain this error" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.getByTestId("external-block-card-FN-209")).toBeVisible();
  });

  it("renders no empty overlay or action shells for incomplete and read-only shapes", () => {
    const { rerender } = render(<TaskCard task={task({ externalBlock: undefined })} onOpenDetail={vi.fn()} addToast={vi.fn()} />);
    expect(screen.queryByTestId("external-block-card-FN-209")).toBeNull();

    rerender(<TaskCard task={task()} onOpenDetail={vi.fn()} addToast={vi.fn()} />);
    expect(screen.getByTestId("external-block-card-FN-209")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Explain this error" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

/*
FNXC:OperatorClosurePark 2026-11-20-21:40 (RUFU-648):
AC4 of the terminal-until-human park is "observable without SQL". The card face is that surface, and two
properties are asserted here because each one failed a different way before this card:

- The fence, not the status mirror, decides rendering. The RUFU-292 fixture is `in-review` + `failed`: a
  step failed after the park, so `status` moved off `blocked` while the fence stood. Under the old
  conjunction the notice disappeared and the operator read an ordinary failure on a card no recovery
  guard would touch — the invisible-frozen state this card exists to remove.
- The message must name the clearing action. An operator who sees "Blocked" with no remedy presses the
  card's ordinary Retry, is refused, and concludes the badge is broken; the sentence therefore carries
  the door (Blocked-panel Retry) rather than a cause.
*/
function closureTask(overrides: Partial<Task> = {}): Task {
  return task({
    title: "HOTOVÉ na main - OPERATOR-ONLY: uzavriet ako dodanu, NERESTARTOVAT",
    error: "BLOCKED: OPERATOR_CLOSE_REQUIRED: already delivered - operator close required",
    externalBlock: {
      origin: "operator-closure",
      code: "OPERATOR_CLOSE_REQUIRED",
      message: "Already delivered/withdrawn - operator action required: Retry on the Blocked panel re-admits this card; otherwise close it.",
      source: "agent-declaration",
      blockedAt: "2026-10-12T00:00:00.000Z",
      resume: { column: "todo", nodeId: "implement", currentStep: 0 },
    },
    ...overrides,
  } as Task);
}

describe("TaskCard operator-closure park", () => {
  it("names the disposition and its clearing action and offers Retry on desktop", () => {
    const onRetryTask = vi.fn().mockResolvedValue(closureTask({ externalBlock: undefined, status: undefined }));
    render(<TaskCard task={closureTask()} onOpenDetail={vi.fn()} addToast={vi.fn()} onOpenChatWithPrefill={vi.fn()} onRetryTask={onRetryTask} />);

    const notice = screen.getByTestId("external-block-card-FN-209");
    expect(notice).toHaveTextContent("Blocked");
    // The grep-able token an operator quotes, and the sentence that names the door.
    expect(notice).toHaveTextContent("OPERATOR_CLOSE_REQUIRED");
    expect(notice).toHaveTextContent("Retry on the Blocked panel re-admits this card");
    // No pause vocabulary leaks in: the park is not a pause and must not read as one.
    expect(screen.queryByText(/paused/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryTask).toHaveBeenCalledWith("FN-209");
  });

  it("keeps the closure notice usable at the 768px breakpoint", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 768 });
    render(<TaskCard task={closureTask()} onOpenDetail={vi.fn()} addToast={vi.fn()} onOpenChatWithPrefill={vi.fn()} onRetryTask={vi.fn()} />);

    expect(screen.getByTestId("external-block-card-FN-209")).toBeVisible();
    expect(screen.getByRole("button", { name: "Explain this error" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("still shows the notice when a step failed after the park (the RUFU-292 shape)", () => {
    /*
    The status mirror moved to `failed`; the fence did not. Rendering here is the presence predicate
    doing work that the `status === "blocked"` conjunction structurally could not do.
    */
    render(<TaskCard
      task={closureTask({ column: "in-review", status: "failed", error: "BLOCKED: OPERATOR_CLOSE_REQUIRED: already delivered - operator close required" })}
      onOpenDetail={vi.fn()}
      addToast={vi.fn()}
      onOpenChatWithPrefill={vi.fn()}
      onRetryTask={vi.fn()}
    />);

    expect(screen.getByTestId("external-block-card-FN-209")).toHaveTextContent("OPERATOR_CLOSE_REQUIRED");
  });

  it("renders no closure affordance for an ordinary card", () => {
    render(<TaskCard task={task({ externalBlock: undefined, status: undefined, paused: undefined, pausedReason: undefined, error: undefined })} onOpenDetail={vi.fn()} addToast={vi.fn()} onOpenChatWithPrefill={vi.fn()} onRetryTask={vi.fn()} />);

    expect(screen.queryByTestId("external-block-card-FN-209")).toBeNull();
  });
});
