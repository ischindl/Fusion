/*
FNXC:NodeExecutionChip 2026-12-09-01:30:
Operator decision 2026-12-09: one board must show WHERE each task executes. These cases cover the
full surface of the chip contract: a remote-node id renders the registry NAME (never the bare id),
a local-type node renders nothing (the board already runs it there), an unresolvable id renders
nothing (the registry is the only naming authority), a null nodeId renders nothing, and a missing
provider degrades to the same no-chip state instead of throwing. Behaviour is asserted through the
rendered DOM (name, testids, status modifier), never through source text.
*/
import { render } from "@testing-library/react";
import type { Task } from "@fusion/core";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../api", () => ({
  fetchWorkflowSettingValues: vi.fn().mockResolvedValue({ stored: {}, effective: {}, orphaned: [] }),
}));
vi.mock("../ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../PrCreateModal", () => ({ PrCreateModal: () => null }));
vi.mock("../../hooks/useTaskDiffStats", () => ({ useTaskDiffStats: () => ({ stats: null, loading: false }) }));
vi.mock("../../hooks/useBadgeWebSocket", () => ({ useBadgeWebSocket: () => ({ badgeUpdates: new Map(), isConnected: true, subscribeToBadge: vi.fn(), unsubscribeFromBadge: vi.fn() }) }));
vi.mock("../../hooks/useBatchBadgeFetch", () => ({ getFreshBatchData: vi.fn(() => null) }));
vi.mock("../../hooks/useConfirm", () => ({ useConfirm: () => ({ confirmWithCheckbox: async (options?: { checkbox?: { defaultChecked?: boolean } }) => ({ choice: "cancel" as const, checkboxValue: options?.checkbox?.defaultChecked ?? false }), confirm: vi.fn(), confirmWithChoice: vi.fn() }) }));

import { TaskCard } from "../TaskCard";
import { NodeRegistryProvider } from "../../context/NodeRegistryContext";
import type { NodeInfo } from "../../api";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-TEST",
    title: "Node chip",
    description: "Execution node chip",
    prompt: "# Plan\n",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function node(overrides: Partial<NodeInfo> = {}): NodeInfo {
  return {
    id: "node_remote_1",
    name: "workhorse-01",
    type: "remote",
    status: "online",
    maxConcurrent: 2,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  } as NodeInfo;
}

function renderCard(t: Task, nodes: NodeInfo[] | null) {
  const element = <TaskCard task={t} projectId="p1" onOpenDetail={vi.fn()} addToast={vi.fn()} />;
  if (nodes === null) return render(element);
  return render(<NodeRegistryProvider nodes={nodes}>{element}</NodeRegistryProvider>);
}

describe("FNXC NodeExecutionChip", () => {
  it("renders the registry node NAME for a task routed to a remote node", () => {
    const { container } = renderCard(task({ nodeId: "node_remote_1" }), [node()]);
    const chip = container.querySelector('[data-testid="card-node-badge"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("workhorse-01");
    expect(chip?.getAttribute("data-node-id")).toBe("node_remote_1");
    expect(chip?.className).toContain("card-node-badge--online");
    // The bare node id is never the visible label — the registry name is.
    expect(chip?.textContent).not.toContain("node_remote_1");
  });

  it("tints an errored remote node distinctly from an online one", () => {
    const { container } = renderCard(
      task({ nodeId: "node_remote_1" }),
      [node({ status: "error" })],
    );
    const chip = container.querySelector('[data-testid="card-node-badge"]');
    expect(chip?.className).toContain("card-node-badge--error");
  });

  it("renders no chip for a task routed to a local-type node", () => {
    const { container } = renderCard(
      task({ nodeId: "node_local_1" }),
      [node({ id: "node_local_1", name: "local", type: "local" })],
    );
    expect(container.querySelector('[data-testid="card-node-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="card-node-badge-row"]')).toBeNull();
  });

  it("renders no chip for an unresolvable nodeId (registry is the only naming authority)", () => {
    const { container } = renderCard(task({ nodeId: "node_vanished" }), [node()]);
    expect(container.querySelector('[data-testid="card-node-badge"]')).toBeNull();
  });

  it("renders no chip for a null nodeId", () => {
    const { container } = renderCard(task({ nodeId: null }), [node()]);
    expect(container.querySelector('[data-testid="card-node-badge"]')).toBeNull();
  });

  it("degrades to no chip outside a registry provider instead of throwing", () => {
    const { container } = renderCard(task({ nodeId: "node_remote_1" }), null);
    expect(container.querySelector('[data-testid="card-node-badge"]')).toBeNull();
    // The card itself still renders.
    expect(container.querySelector(".card")).not.toBeNull();
  });
});
