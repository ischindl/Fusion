/**
 * FNXC:AgentLogLaneAttribution 2026-12-06-00:40 (RUFU-215) — Step 4 compatibility audit, chat-tab model icon.
 *
 * `getRuntimeModelForRole` walks the log NEWEST-FIRST and returns the first row that parses as a "using model"
 * marker for the role, which makes it the surface where the most recent WRITER wins. Before attribution a
 * heartbeat row written under the bound lane's role, carrying marker-shaped text, was read back as "the model
 * this lane is running" — so the icon and the thinking-effort badge reported the model an idle poll was using.
 *
 * Two claims, newest-last ordering on purpose:
 *  - an unattributed marker row resolves EXACTLY as it did pre-lane (the model the board showed before this
 *    field existed is still the model it shows, including the parenthesized thinking-effort annotation);
 *  - a heartbeat row does not win, even as the newest row, and does not MASK an older real marker.
 */
import { describe, expect, it } from "vitest";
import type { AgentLogEntry } from "@fusion/core";
import { getRuntimeModelForRole } from "../TaskChatTab";

const EXECUTOR_MARKER = "Executor using model: anthropic/claude-sonnet-4-5";
const EXECUTOR_MARKER_WITH_EFFORT = "Executor using model: anthropic/claude-sonnet-4-5 (thinking effort: high)";
const HEARTBEAT_MARKER = "Executor using model: google/gemini-flash (thinking effort: off)";

function marker(text: string, extra: Partial<AgentLogEntry> = {}): AgentLogEntry {
  return { timestamp: "2026-12-06T00:40:00.000Z", type: "status", text, agent: "executor", ...extra } as AgentLogEntry;
}

describe("chat-tab runtime model resolution stays backfill-free (RUFU-215 Step 4)", () => {
  it("resolves an unattributed marker row exactly as the pre-lane scan did", () => {
    const entries = [marker(EXECUTOR_MARKER)];

    expect(getRuntimeModelForRole(entries, "executor")).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
  });

  it("keeps resolving the thinking-effort annotation on an unattributed row", () => {
    const entries = [marker(EXECUTOR_MARKER_WITH_EFFORT)];

    expect(getRuntimeModelForRole(entries, "executor")).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      thinkingLevel: "high",
    });
  });

  it("refuses a heartbeat marker even when it is the newest row, and still finds the real one beneath it", () => {
    const entries = [
      marker(EXECUTOR_MARKER, { timestamp: "2026-12-06T00:40:00.000Z" }),
      marker(HEARTBEAT_MARKER, { timestamp: "2026-12-06T00:41:00.000Z", lane: "heartbeat" }),
    ];

    expect(getRuntimeModelForRole(entries, "executor")).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
  });

  it("reports nothing when the only marker in the log is a heartbeat's", () => {
    const entries = [marker(HEARTBEAT_MARKER, { lane: "heartbeat" })];

    // Null means "no runtime marker for this lane", which sends the caller to explicit/configured sources —
    // the pre-existing empty answer, not a new failure mode.
    expect(getRuntimeModelForRole(entries, "executor")).toBeNull();
  });

  it("refuses a marker labelled for a different task lane than the one being asked about", () => {
    const entries = [marker(EXECUTOR_MARKER, { lane: "reviewer" })];

    expect(getRuntimeModelForRole(entries, "executor")).toBeNull();
  });

  it("answers nothing for a missing role, exactly as the guard at the top of the scan has always done", () => {
    expect(getRuntimeModelForRole([marker(EXECUTOR_MARKER)], undefined)).toBeNull();
  });
});
