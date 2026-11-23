import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { Task } from "@fusion/core";
import { ExternalBlockNotice } from "../TaskCard";

vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../PrCreateModal", () => ({ PrCreateModal: () => null }));
vi.mock("../../hooks/useTaskDiffStats", () => ({ useTaskDiffStats: () => ({ stats: null, loading: false }) }));
vi.mock("../../hooks/useBadgeWebSocket", () => ({ useBadgeWebSocket: () => ({ badgeUpdates: new Map(), isConnected: true, subscribeToBadge: vi.fn(), unsubscribeFromBadge: vi.fn() }) }));
vi.mock("../../hooks/useBatchBadgeFetch", () => ({ getFreshBatchData: vi.fn(() => null) }));
vi.mock("../../hooks/useConfirm", () => ({ useConfirm: () => ({ confirmWithCheckbox: async (options?: { checkbox?: { defaultChecked?: boolean } }) => ({ choice: "cancel" as const, checkboxValue: options?.checkbox?.defaultChecked ?? false }), confirm: vi.fn(), confirmWithChoice: vi.fn() }) }));
vi.mock("../../api", () => ({ fetchWorkflowSettingValues: vi.fn().mockResolvedValue({ stored: {}, effective: {}, orphaned: [] }) }));

/*
FNXC:OperatorClosurePark 2026-11-23-14:20 (RUFU-648):
Same fixture hygiene as `ListView.external-block.test.tsx`: the required `TaskExternalBlock` members are stated
and the union-valued literals are pinned with `as const`, so the cast compiles under the dashboard's blocking
test-file typecheck instead of the fixture being described loosely.
*/
const blocked = {
  id: "FN-209", title: "Blocked", description: "", column: "in-progress", dependencies: [], steps: [], currentStep: 0,
  status: "blocked" as const, paused: true, pausedReason: "external-block",
  externalBlock: { origin: "credentials" as const, code: "AUTH_REQUIRED", message: "credentials expired", source: "session-failure" as const, blockedAt: "2026-08-28T00:00:00.000Z", resume: { column: "in-progress" as const, currentStep: 0 } },
  log: [], createdAt: "2026-08-28T00:00:00.000Z", updatedAt: "2026-08-28T00:00:00.000Z",
} as Task;

describe("Task Detail external Blocked affordance", () => {
  it("shows the same raw reason and exact resume actions", () => {
    const retry = vi.fn().mockResolvedValue(blocked);
    render(<ExternalBlockNotice task={blocked} variant="detail" onOpenChatWithPrefill={vi.fn()} onRetryTask={retry} />);
    expect(screen.getByTestId("external-block-detail-FN-209")).toHaveTextContent("AUTH_REQUIRED: credentials expired");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledWith("FN-209");
  });

  it("does not render a blocked notice for an ordinary failed task", () => {
    const failedTask = { ...blocked, status: "failed" } as Task;
    render(<ExternalBlockNotice task={failedTask} variant="detail" onOpenChatWithPrefill={vi.fn()} onRetryTask={vi.fn()} />);
    expect(screen.queryByTestId("external-block-detail-FN-209")).not.toBeInTheDocument();
  });
});
