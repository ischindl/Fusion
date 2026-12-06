/**
 * FNXC:AgentLogLaneAttribution 2026-12-06-00:40 (RUFU-215) — Step 4 compatibility audit, direct-review text surface.
 *
 * The direct-mode Review tab builds review items out of log TEXT matched by a content regex, so this is the
 * surface where a heartbeat's prose could become feedback addressed back to the card and then be applied to it.
 * Two claims, one corpus:
 *  - a pre-attribution reviewer row produces EXACTLY the text it produced before the lane field existed
 *    (equality against the hand-rolled pre-lane selection, not a substring probe);
 *  - a heartbeat row carrying the reviewer role contributes nothing, while a lane-labelled reviewer row and an
 *    unattributed row contribute the same thing they always did.
 *
 * Order is part of the contract: the join order feeds the block regex, so the legacy rows' relative order is
 * asserted too.
 */
import { describe, expect, it } from "vitest";
import type { AgentLogEntry } from "@fusion/core";
import { selectReviewerAgentLogText } from "../routes/register-task-workflow-routes.js";

const REVIEW_TEXT = "## Review\nBlocking: the guard never runs.";
const OTHER_REVIEW = "## Review\nNon-blocking: naming drift.";

/** Pre-lane selection, written the way the code did before RUFU-215 — the thing legacy rows must still equal. */
function preLaneSelection(entries: readonly AgentLogEntry[]): string {
  return entries
    .filter((entry) => entry.agent === "reviewer" && entry.type === "text")
    .map((entry) => entry.text)
    .join("\n");
}

describe("direct-review reviewer text stays backfill-free (RUFU-215 Step 4)", () => {
  it("selects unattributed reviewer rows exactly as the pre-lane filter did", () => {
    const legacy: AgentLogEntry[] = [
      { timestamp: "2026-12-06T00:40:00.000Z", type: "text", text: REVIEW_TEXT, agent: "reviewer" },
      { timestamp: "2026-12-06T00:40:01.000Z", type: "tool", text: "bash", agent: "reviewer" },
      { timestamp: "2026-12-06T00:40:02.000Z", type: "text", text: "not a review", agent: "executor" },
      { timestamp: "2026-12-06T00:40:03.000Z", type: "text", text: OTHER_REVIEW, agent: "reviewer" },
    ];

    expect(selectReviewerAgentLogText(legacy)).toBe(preLaneSelection(legacy));
    expect(selectReviewerAgentLogText(legacy)).toBe(`${REVIEW_TEXT}\n${OTHER_REVIEW}`);
  });

  it("refuses a heartbeat row carrying the reviewer role, the contamination this closes", () => {
    const contaminated: AgentLogEntry[] = [
      { timestamp: "2026-12-06T00:40:00.000Z", type: "text", text: REVIEW_TEXT, agent: "reviewer" },
      {
        timestamp: "2026-12-06T00:40:01.000Z",
        type: "text",
        text: "## Review\nI am a poll's meta-reasoning about another card.",
        agent: "reviewer",
        lane: "heartbeat",
      },
    ];

    const selected = selectReviewerAgentLogText(contaminated);

    expect(selected).toBe(REVIEW_TEXT);
    expect(selected).not.toContain("meta-reasoning");
  });

  it("selects an explicitly reviewer-labelled row, and still refuses other task lanes", () => {
    const labelled: AgentLogEntry[] = [
      { timestamp: "2026-12-06T00:40:00.000Z", type: "text", text: REVIEW_TEXT, agent: "reviewer", lane: "reviewer" },
      // A row whose ROLE tag says reviewer but whose lane is executor is not review text.
      { timestamp: "2026-12-06T00:40:01.000Z", type: "text", text: OTHER_REVIEW, agent: "reviewer", lane: "executor" },
    ];

    expect(selectReviewerAgentLogText(labelled)).toBe(REVIEW_TEXT);
  });

  it("returns the empty string for a log with no reviewer rows, so the caller's task-log fallback still runs", () => {
    expect(selectReviewerAgentLogText([])).toBe("");
    expect(
      selectReviewerAgentLogText([
        { timestamp: "2026-12-06T00:40:00.000Z", type: "text", text: "planning chatter", agent: "triage" },
      ] as AgentLogEntry[]),
    ).toBe("");
  });
});
