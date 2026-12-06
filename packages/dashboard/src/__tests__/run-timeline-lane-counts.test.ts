import { describe, expect, it } from "vitest";
import type { AgentLogEntry } from "@fusion/core";
import { countAgentLogEntriesByLane, countTaskLaneAgentLogEntries } from "../routes/register-agent-runtime-routes.js";

/**
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * The run timeline's answer to heartbeat contamination is a SPLIT count, not an exclusion: the timeline keeps
 * every lane visible because an operator opening it to diagnose contamination has to SEE the poll rows, while
 * `counts.logEntries` alone let `logEntries: 412` stand as a claim about a run that said nothing about which
 * session produced them. The three buckets are exhaustive by construction, so a count can neither lose a row
 * nor double-count one — which is what makes the number quotable.
 */

function entry(overrides: Partial<AgentLogEntry> = {}): AgentLogEntry {
  return {
    timestamp: "2026-01-01T00:00:00.000Z",
    taskId: "FN-7",
    type: "text",
    text: "row",
    ...overrides,
  } as AgentLogEntry;
}

describe("run-timeline per-lane counts (RUFU-215)", () => {
  it("splits heartbeat, task-lane, and unattributed rows exhaustively", () => {
    const counts = countAgentLogEntriesByLane([
      entry({ agent: "executor", lane: "executor" }),
      entry({ agent: "executor", lane: "heartbeat" }),
      entry({ agent: "merger", lane: "heartbeat" }),
      entry({ agent: "triage" }),
      entry(),
    ]);

    expect(counts).toEqual({ heartbeat: 2, taskLane: 1, unattributed: 2 });
    expect(counts.heartbeat + counts.taskLane + counts.unattributed).toBe(5);
  });

  it("counts a validation lane as task-lane work, so a validation session is not filed with the poll", () => {
    expect(countAgentLogEntriesByLane([entry({ lane: "validation" })])).toEqual({
      heartbeat: 0,
      taskLane: 1,
      unattributed: 0,
    });
  });

  it("reports all zeros for an empty window rather than omitting the breakdown", () => {
    expect(countAgentLogEntriesByLane([])).toEqual({ heartbeat: 0, taskLane: 0, unattributed: 0 });
  });

  /*
  FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215):
  `counts.logEntries` is the number a run is quoted by, so it is asserted against all three row shapes in one
  case: the heartbeat row must drop out (that is the contamination being removed), while BOTH the attributed
  task-lane row and the unattributed legacy row stay in. The legacy half is the no-backfill guarantee made
  numeric — for a window containing no heartbeat row the count equals the old `windowLogs.length`, so an
  existing run's reported volume does not silently shrink.
  */
  it("counts logEntries over task-lane rows only, and keeps every legacy unattributed row inside", () => {
    const window = [
      entry({ agent: "executor", lane: "executor" }),
      entry({ agent: "executor", lane: "heartbeat" }),
      entry({ agent: "merger", lane: "heartbeat" }),
      entry({ agent: "triage" }),
      entry(),
    ];

    expect(countTaskLaneAgentLogEntries(window)).toBe(3);
    // The exhaustive split agrees with the count: taskLane + unattributed, heartbeat excluded.
    const split = countAgentLogEntriesByLane(window);
    expect(split.taskLane + split.unattributed).toBe(countTaskLaneAgentLogEntries(window));
  });

  it("equals the raw window length for a window with no heartbeat row, so a legacy run's volume is unchanged", () => {
    const legacyWindow = [entry({ agent: "executor" }), entry({ agent: "reviewer" }), entry()];
    expect(countTaskLaneAgentLogEntries(legacyWindow)).toBe(legacyWindow.length);
  });
});
