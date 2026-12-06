/**
 * RUFU-215 — every persisted agent-log row can say which SESSION wrote it, and every reader asks the
 * one predicate rather than inventing a rule.
 *
 * The defect this pins is not a wrong answer about a heartbeat row; it is that no row could state its
 * session at all. `agent` is written by the logger's CONSTRUCTOR, so an executor-role durable agent's idle
 * poll and its assigned card's streamed work both land as `agent: "executor"` in one per-card JSONL, and
 * every liveness/silence clock that trusted that field said "the card is working".
 *
 * The invariant has three halves, and a test that covers only the first is how a legacy transcript gets
 * silently re-labelled:
 *   1. attribution exists, is persisted, and survives the read;
 *   2. `heartbeat` credits no lane and no clock, whatever `agent` claims;
 *   3. a row with NO lane — every row written before this change — keeps the role-matching behavior it
 *      always had, so no pre-existing card gains a false silence.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  agentLogLaneForAgentRole,
  agentLogRowCreditsForLane,
  agentLogRowCreditsTaskLane,
} from "../types/task/task-log.js";
import {
  appendAgentLogEntriesSync,
  countAgentLogEntries,
  getAgentLogFilePath,
  readAgentLogEntries,
  readAgentLogEntriesByTimeRange,
} from "../agents/agent-log-file-store.js";
import type { AgentLogFileAppendInput } from "../agents/agent-log-file-store.js";

describe("agent-log lane vocabulary", () => {
  it("derives a lane only from the four board roles, never from a durable-agent role tag", () => {
    expect(agentLogLaneForAgentRole("executor")).toBe("executor");
    expect(agentLogLaneForAgentRole("triage")).toBe("triage");
    expect(agentLogLaneForAgentRole("reviewer")).toBe("reviewer");
    expect(agentLogLaneForAgentRole("merger")).toBe("merger");

    // The durable-agent role tags are not session purposes. A `custom`-tagged session that resolves a
    // task-lane model must not have its rows read as the card's own executor output, and a poll must never
    // be derivable from a role at all — that derivation is the conflation this card removes.
    expect(agentLogLaneForAgentRole("engineer")).toBeUndefined();
    expect(agentLogLaneForAgentRole("scheduler")).toBeUndefined();
    expect(agentLogLaneForAgentRole("custom")).toBeUndefined();
    expect(agentLogLaneForAgentRole(undefined)).toBeUndefined();
    expect(agentLogLaneForAgentRole(null)).toBeUndefined();
    expect(agentLogLaneForAgentRole("")).toBeUndefined();

    // Not derivable from a role, by construction: the whitelist has four members.
    for (const role of ["executor", "triage", "reviewer", "merger"]) {
      expect(agentLogLaneForAgentRole(role)).not.toBe("heartbeat");
    }
  });
});

describe("agentLogRowCreditsForLane", () => {
  it("clause 1: an explicit heartbeat lane credits no lane, whatever its agent field claims", () => {
    const poll = { lane: "heartbeat" as const, agent: "executor" as const };
    expect(agentLogRowCreditsForLane(poll, "executor")).toBe(false);
    expect(agentLogRowCreditsForLane(poll, "triage")).toBe(false);
    expect(agentLogRowCreditsForLane(poll, "reviewer")).toBe(false);
    expect(agentLogRowCreditsForLane(poll, "merger")).toBe(false);
    expect(agentLogRowCreditsForLane(poll, "heartbeat")).toBe(false);
    expect(agentLogRowCreditsTaskLane(poll)).toBe(false);
  });

  it("clause 2: an explicit task lane outranks the constructor's role", () => {
    // A `custom`-tagged session that labels its own rows `executor` is trusted over its role tag…
    expect(agentLogRowCreditsForLane({ lane: "executor", agent: undefined }, "executor")).toBe(true);
    expect(agentLogRowCreditsForLane({ lane: "executor", agent: "reviewer" }, "executor")).toBe(true);
    // …and credits nothing else, because a lane credits exactly one lane.
    expect(agentLogRowCreditsForLane({ lane: "executor", agent: "reviewer" }, "reviewer")).toBe(false);
    expect(agentLogRowCreditsForLane({ lane: "validation", agent: "reviewer" }, "reviewer")).toBe(false);
    expect(agentLogRowCreditsTaskLane({ lane: "validation" })).toBe(true);
  });

  it("clause 3: an unattributed row falls back to role matching, exactly as every reader did before", () => {
    // Legacy rows are the majority of every live transcript. A reader that hand-rolls `lane === "heartbeat"`
    // or `lane !== undefined` mis-scores all of them; this clause is why the predicate is mandatory.
    expect(agentLogRowCreditsForLane({ lane: undefined, agent: "reviewer" }, "reviewer")).toBe(true);
    expect(agentLogRowCreditsForLane({ lane: undefined, agent: "executor" }, "reviewer")).toBe(false);
    expect(agentLogRowCreditsForLane({ lane: undefined, agent: undefined }, "executor")).toBe(false);
    expect(agentLogRowCreditsTaskLane({ lane: undefined })).toBe(true);
    // A row written before the lane existed can never be re-labelled a heartbeat after the fact.
    expect(agentLogRowCreditsTaskLane({})).toBe(true);
  });
});

describe("persisted lane round-trip", () => {
  let taskDir = "";

  beforeEach(() => {
    taskDir = mkdtempSync(join(tmpdir(), "rufu-215-lane-"));
  });

  afterEach(() => {
    rmSync(taskDir, { recursive: true, force: true });
  });

  function entry(overrides: Partial<AgentLogFileAppendInput> & { timestamp: string }): AgentLogFileAppendInput {
    return {
      taskId: "RUFU-215",
      type: "text",
      text: "row",
      agent: "executor",
      ...overrides,
    };
  }

  it("persists the lane and rehydrates it on every read surface", () => {
    appendAgentLogEntriesSync(taskDir, [
      entry({ timestamp: "2026-12-05T10:00:00.000Z", lane: "executor" }),
      entry({ timestamp: "2026-12-05T10:00:01.000Z", lane: "heartbeat", agent: "engineer" as never }),
    ]);

    const stored = JSON.parse(readFileSync(getAgentLogFilePath(taskDir), "utf8").trim().split("\n")[1]!);
    expect(stored.lane).toBe("heartbeat");

    const rows = readAgentLogEntries(taskDir);
    expect(rows.map((row) => row.lane)).toEqual(["executor", "heartbeat"]);
    expect(readAgentLogEntriesByTimeRange(taskDir, "2026-12-05T09:00:00.000Z", null).map((r) => r.lane))
      .toEqual(["executor", "heartbeat"]);
  });

  it("leaves an unattributed row byte-identical to the pre-attribution shape", () => {
    appendAgentLogEntriesSync(taskDir, [entry({ timestamp: "2026-12-05T10:00:00.000Z" })]);
    const row = JSON.parse(readFileSync(getAgentLogFilePath(taskDir), "utf8").trim().split("\n")[0]!);
    expect("lane" in row).toBe(false);
    expect(readAgentLogEntries(taskDir)[0]?.lane).toBeUndefined();
  });

  it("tolerates a legacy on-disk row that predates the field entirely", () => {
    appendFileSync(getAgentLogFilePath(taskDir), `${JSON.stringify({
      taskId: "RUFU-215",
      timestamp: "2026-09-10T01:08:26.000Z",
      type: "text",
      text: "written before attribution existed",
      agent: "engineer",
    })}\n`);

    const rows = readAgentLogEntries(taskDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.lane).toBeUndefined();
    expect(agentLogRowCreditsTaskLane(rows[0]!)).toBe(true);
    expect(countAgentLogEntries(taskDir)).toBe(1);
  });

  it("excludes a named lane BEFORE paging and counting, so a page and its total agree", () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => entry({
        timestamp: `2026-12-05T10:00:0${i}.000Z`, lane: "heartbeat", agent: "engineer" as never,
      })),
      entry({ timestamp: "2026-12-05T10:00:10.000Z", lane: "executor" }),
      entry({ timestamp: "2026-12-05T10:00:11.000Z", lane: "triage", agent: "triage" }),
    ];
    appendAgentLogEntriesSync(taskDir, rows);
    const total = rows.length;

    expect(countAgentLogEntries(taskDir)).toBe(total);
    expect(countAgentLogEntries(taskDir, { excludeLane: "heartbeat" })).toBe(2);

    const kept = readAgentLogEntries(taskDir, { excludeLane: "heartbeat" });
    expect(kept.map((row) => row.lane)).toEqual(["executor", "triage"]);

    /*
     * Paging is a TAIL window and `offset` skips from the NEWEST end, so an exclusion that happened after the
     * slice instead of before it is measurable here rather than merely asserted: with three poll rows in front
     * of the two task rows, excluding first and then skipping one newest row still returns `executor`, while
     * slicing the unfiltered file first and filtering afterwards returns NOTHING for the same request. A
     * reader that filtered post-slice would also under-report `limit: 3` as two rows.
     */
    expect(readAgentLogEntries(taskDir, { excludeLane: "heartbeat", offset: 1 }).map((row) => row.lane))
      .toEqual(["executor"]);
    expect(readAgentLogEntries(taskDir, { excludeLane: "heartbeat", limit: 3 }).map((row) => row.lane))
      .toEqual(["executor", "triage"]);
    expect(readAgentLogEntries(taskDir, { excludeLane: "heartbeat", limit: 1 }).map((row) => row.lane))
      .toEqual(["triage"]);
    // The same request against the unfiltered file answers a different question — 5 rows, newest first.
    expect(readAgentLogEntries(taskDir, { limit: 3 }).map((row) => row.lane))
      .toEqual(["heartbeat", "executor", "triage"]);

    expect(readAgentLogEntriesByTimeRange(
      taskDir,
      "2026-12-05T10:00:00.000Z",
      "2026-12-05T10:00:11.500Z",
      { excludeLane: "heartbeat" },
    )).toHaveLength(2);

    // The unfiltered read still returns every row: attribution labels a poll, it does not mute it.
    expect(readAgentLogEntries(taskDir)).toHaveLength(total);
    expect(countAgentLogEntries(taskDir, { excludeLane: "validation" })).toBe(total);
  });

  it("keeps the file readable when an unknown lane value is present (forward tolerance, not a crash)", () => {
    appendFileSync(getAgentLogFilePath(taskDir), `${JSON.stringify({
      taskId: "RUFU-215",
      timestamp: "2026-12-05T10:00:00.000Z",
      type: "text",
      text: "written by a newer build",
      lane: "some-future-lane",
    })}\n`);

    const rows = readAgentLogEntries(taskDir);
    expect(rows).toHaveLength(1);
    // An unrecognized lane is not `heartbeat`, so it stays the card's own activity rather than vanishing.
    expect(agentLogRowCreditsTaskLane(rows[0]!)).toBe(true);
    expect(agentLogRowCreditsForLane(rows[0]!, "executor")).toBe(false);
  });
});
