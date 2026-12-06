import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { AgentLogViewer } from "../AgentLogViewer";
import { makeEntry } from "./AgentLogViewer.test-helpers";
import type { AgentLogEntry } from "@fusion/core";

/**
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * The Activity tab is the surface where heartbeat contamination is DISCERNIBLE, so the viewer owes two
 * things: a heartbeat row must stay visible (the operator has to see the volume), and it must never be
 * glued into the neighbouring task-lane run.
 *
 * Before lane attribution a heartbeat session bound to the card appended `text` rows carrying the bound
 * lane's role, and the grouping pass merged same-role text runs — so a heartbeat's narration was rendered
 * inside the executor's run and read as the executor thinking, with no badge boundary to mark the seam.
 * Those rows are now attributed, which both the grouping key and the badge row read.
 *
 * The rendering shape is the contract: a chip that appeared only when the LABEL changed could not exist,
 * because the old badge comparison used `agent` alone, and a heartbeat row sharing a role with the task lane
 * was label-invisible by construction.
 */

vi.mock("lucide-react", () => ({
  Maximize2: () => null,
  Minimize2: () => null,
  Loader2: () => null,
  Cpu: () => null,
  ChevronDown: () => null,
  ChevronRight: () => null,
}));

function laneChips(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-testid='agent-log-lane-badge']")).map(
    (node) => node.textContent ?? "",
  );
}

function textCardBodies(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(".agent-log-text .markdown-body")).map(
    (node) => node.textContent?.trim() ?? "",
  );
}

describe("AgentLogViewer lane attribution", () => {
  it("labels an attributed row with its lane, so the writer's role is not the only label a row carries", () => {
    const { container } = render(
      <AgentLogViewer
        entries={[makeEntry({ agent: "executor", lane: "executor", text: "implementing step 2" })]}
        loading={false}
      />,
    );

    expect(laneChips(container)).toEqual(["executor"]);
  });

  it("renders NO lane chip for an unattributed legacy row, so pre-attribution logs are unchanged", () => {
    const { container } = render(
      <AgentLogViewer entries={[makeEntry({ agent: "executor", text: "legacy row" })]} loading={false} />,
    );

    expect(laneChips(container)).toEqual([]);
    // The role badge is still the only label it ever had.
    expect(container.querySelectorAll(".agent-log-agent-badge")).toHaveLength(1);
  });

  it("labels a heartbeat row heartbeat even when it carries the bound lane's role", () => {
    const { container } = render(
      <AgentLogViewer
        entries={[makeEntry({ agent: "merger", lane: "heartbeat", text: "heartbeat poll" })]}
        loading={false}
      />,
    );

    expect(laneChips(container)).toEqual(["heartbeat"]);
    // Visibility is preserved: the poll is attributed, not muted.
    expect(container.textContent).toContain("heartbeat poll");
  });

  it("starts a new group at a lane boundary, so a heartbeat cannot be glued into a task run", () => {
    const entries: AgentLogEntry[] = [
      makeEntry({ agent: "executor", lane: "executor", text: "chunk one", timestamp: "2026-01-01T00:00:01Z" }),
      makeEntry({ agent: "executor", lane: "heartbeat", text: "heartbeat glue", timestamp: "2026-01-01T00:00:02Z" }),
      makeEntry({ agent: "executor", lane: "executor", text: "chunk two", timestamp: "2026-01-01T00:00:03Z" }),
    ];

    const { container } = render(<AgentLogViewer entries={entries} loading={false} />);

    const bodies = textCardBodies(container);
    // Three runs, not one. The single-run shape IS the defect: it renders the poll's text as though the
    // executor had typed it inside one continuous thought.
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toBe("chunk one");
    expect(bodies[1]).toBe("heartbeat glue");
    expect(bodies[2]).toBe("chunk two");
    expect(laneChips(container)).toEqual(["executor", "heartbeat", "executor"]);
  });

  it("breaks a thinking run at a lane boundary too, because the rule is not text-only", () => {
    const { container } = render(
      <AgentLogViewer
        entries={[
          makeEntry({ type: "thinking", agent: "executor", lane: "executor", text: "planning the edit", timestamp: "2026-01-01T00:00:01Z" }),
          makeEntry({ type: "thinking", agent: "executor", lane: "executor", text: " and the test", timestamp: "2026-01-01T00:00:02Z" }),
          makeEntry({ type: "thinking", agent: "executor", lane: "heartbeat", text: " poll thought", timestamp: "2026-01-01T00:00:03Z" }),
          makeEntry({ type: "thinking", agent: "executor", lane: "heartbeat", text: " another poll", timestamp: "2026-01-01T00:00:04Z" }),
        ]}
        loading={false}
      />,
    );

    // Two thinking cards, one per lane, instead of one run that mixes the poll into the lane's reasoning.
    expect(container.querySelectorAll(".agent-log-thinking")).toHaveLength(2);
    expect(laneChips(container)).toEqual(["executor", "heartbeat"]);
  });

  it("keeps a badge row at a lane boundary whose role label is identical, the label-invisible case", () => {
    const { container } = render(
      <AgentLogViewer
        entries={[
          makeEntry({ agent: "executor", lane: "executor", text: "task row", timestamp: "2026-01-01T00:00:01Z" }),
          makeEntry({ agent: "executor", lane: "heartbeat", text: "poll row", timestamp: "2026-01-01T00:00:02Z" }),
        ]}
        loading={false}
      />,
    );

    expect(container.querySelectorAll(".agent-log-badge-row")).toHaveLength(2);
  });
});
