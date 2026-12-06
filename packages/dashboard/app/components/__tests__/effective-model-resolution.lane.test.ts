import { describe, expect, it } from "vitest";
import type { AgentLogEntry } from "@fusion/core";
import {
  extractExecutorModelFromLog,
  extractPlanningModelFromLog,
  extractReviewerModelFromLog,
  extractThinkingLevelFromLog,
} from "../effective-model-resolution.js";

/**
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * The model/thinking markers are parsed out of row TEXT, and `entry.agent` is the logger constructor's role
 * rather than the session that wrote the row. A heartbeat session bound to a card appends into the same
 * per-card log, so a marker-shaped line from a poll — a re-resolved model line, or any text that happens to
 * read like one — would set the model and thinking level the Model settings surfaces display.
 *
 * These assertions pin the composed rule (lane attribution AND role match), and pin the legacy half of it:
 * an unattributed marker row must still resolve, or every historical task loses its provider icons.
 */

function marker(
  text: string,
  overrides: Partial<AgentLogEntry> = {},
): AgentLogEntry {
  return {
    timestamp: "2026-01-01T00:00:00.000Z",
    taskId: "FN-11",
    type: "status",
    text,
    ...overrides,
  } as AgentLogEntry;
}

describe("effective model resolution honors lane attribution (RUFU-215)", () => {
  it("resolves an executor marker written by the executor lane", () => {
    expect(
      extractExecutorModelFromLog([
        marker("Executor using model: anthropic/claude-opus-5", { agent: "executor", lane: "executor" }),
      ]),
    ).toEqual({ provider: "anthropic", modelId: "claude-opus-5" });
  });

  it("resolves an unattributed legacy marker row unchanged", () => {
    expect(
      extractExecutorModelFromLog([marker("Executor using model: anthropic/claude-opus-5", { agent: "executor" })]),
    ).toEqual({ provider: "anthropic", modelId: "claude-opus-5" });
  });

  it("refuses a heartbeat row carrying the executor role, the contamination this closes", () => {
    expect(
      extractExecutorModelFromLog([
        marker("Executor using model: anthropic/claude-opus-5", { agent: "executor", lane: "heartbeat" }),
      ]),
    ).toBeNull();
  });

  it("refuses a marker row labeled for a different task lane", () => {
    expect(
      extractExecutorModelFromLog([
        marker("Executor using model: anthropic/claude-opus-5", { agent: "executor", lane: "reviewer" }),
      ]),
    ).toBeNull();
  });

  it("keeps a task-lane marker when a heartbeat row of the same role is the newest row", () => {
    const resolved = extractExecutorModelFromLog([
      marker("Executor using model: anthropic/claude-opus-5", {
        agent: "executor",
        lane: "executor",
        timestamp: "2026-01-01T00:00:01.000Z",
      }),
      marker("Executor using model: openai/gpt-imposter", {
        agent: "executor",
        lane: "heartbeat",
        timestamp: "2026-01-01T00:00:09.000Z",
      }),
    ]);
    // Newest-first scan: the heartbeat row must not outrank the lane's own marker.
    expect(resolved).toEqual({ provider: "anthropic", modelId: "claude-opus-5" });
  });

  it("applies the same rule to the reviewer and planning lanes", () => {
    expect(
      extractReviewerModelFromLog([
        marker("Reviewer using model: anthropic/claude-opus-5", { agent: "reviewer", lane: "heartbeat" }),
      ]),
    ).toBeNull();
    expect(
      extractReviewerModelFromLog([
        marker("Reviewer using model: anthropic/claude-opus-5", { agent: "reviewer", lane: "reviewer" }),
      ]),
    ).toEqual({ provider: "anthropic", modelId: "claude-opus-5" });

    expect(
      extractPlanningModelFromLog([
        marker("Planning using model: anthropic/claude-opus-5", { agent: "triage", lane: "heartbeat" }),
      ]),
    ).toBeNull();
    expect(
      extractPlanningModelFromLog([
        marker("Planning using model: anthropic/claude-opus-5", { agent: "triage", lane: "triage" }),
      ]),
    ).toEqual({ provider: "anthropic", modelId: "claude-opus-5" });
  });

  it("applies the same rule to the thinking-level marker", () => {
    const text = "Executor using model: anthropic/claude-opus-5 (thinking effort: high)";
    expect(
      extractThinkingLevelFromLog(
        [marker(text, { agent: "executor", lane: "heartbeat" })],
        "execution",
      ),
    ).toBeUndefined();
    expect(
      extractThinkingLevelFromLog(
        [marker(text, { agent: "executor", lane: "executor" })],
        "execution",
      ),
    ).toBe("high");
    expect(
      extractThinkingLevelFromLog([marker(text, { agent: "executor" })], "execution"),
    ).toBe("high");
  });
});
