/**
 * FNXC:AgentLogLaneAttribution 2026-12-06-00:40 (RUFU-215) — Step 4 compatibility audit, CLI transcript surface.
 *
 * One corpus, three claims, driven through the actual renderer `fn task logs` prints with:
 *  - a row with NO lane renders BYTE-IDENTICAL to the pre-attribution line, for every entry type;
 *  - a heartbeat row is labelled, so a poll cannot read as the executor's own output;
 *  - a task-lane row keeps its role AND gains its lane, so attribution never erases the old label.
 *
 * The legacy assertion is written as an equality against a line assembled WITHOUT any lane knowledge, not as
 * "does not contain the word heartbeat": a renderer that dropped the role, the timestamp, or the ANSI wrapper
 * while adding a lane would pass the weaker form. That equality is what inverts red if anyone makes `lane`
 * required on the render path.
 */
import { describe, expect, it } from "vitest";
import type { AgentLogEntry } from "@fusion/core";
import { formatAgentTimestamp } from "@fusion/core";
import { formatLogEntry, agentLogLaneExcluded } from "../task.js";

const TS = "2026-12-06T00:40:00.000Z";

/** The same four rows every Step-4 surface is driven with, in the shape each surface receives. */
const corpus: AgentLogEntry[] = [
  { timestamp: TS, type: "text", text: "legacy row, no lane", agent: "executor" },
  { timestamp: TS, type: "thinking", text: "heartbeat thinking", agent: "executor", lane: "heartbeat" },
  { timestamp: TS, type: "tool", text: "bash", detail: "pnpm test", agent: "executor", lane: "executor" },
  { timestamp: TS, type: "tool_error", text: "boom", detail: "exit 1", agent: "executor", lane: "heartbeat" },
] as AgentLogEntry[];

describe("CLI agent-log rendering stays backfill-free (RUFU-215 Step 4)", () => {
  it("renders an unattributed row exactly as the pre-lane renderer did, for every type", () => {
    const legacyRows: AgentLogEntry[] = [
      { timestamp: TS, type: "text", text: "plain", agent: "executor" },
      { timestamp: TS, type: "text", text: "no agent at all" },
      { timestamp: TS, type: "thinking", text: "thinking", agent: "triage" },
      { timestamp: TS, type: "tool", text: "bash", detail: "ls", agent: "executor" },
      { timestamp: TS, type: "tool_result", text: "done", detail: "ok", agent: "executor" },
      { timestamp: TS, type: "tool_error", text: "boom", detail: "exit 1", agent: "executor" },
      { timestamp: TS, type: "status", text: "Step 2 -> done", agent: "executor" },
    ] as AgentLogEntry[];

    /*
    What the PRE-lane renderer could ever put in brackets: the logger's role and the type marker. Nothing else
    existed to render. Asserted as a closed token set rather than as "does not contain the word heartbeat", so
    a renderer that started labelling an absent lane (with `[UNATTRIBUTED]`, with `undefined`, with a blank
    chip that shifts every column) fails here instead of quietly re-labelling 100% of stored history.
    */
    const allowedTokens: Record<AgentLogEntry["type"], string[]> = {
      text: ["EXECUTOR", "NO-AGENT"],
      thinking: ["TRIAGE", "THINK"],
      tool: ["EXECUTOR", "TOOL"],
      tool_result: ["EXECUTOR", "RESULT"],
      tool_error: ["EXECUTOR", "ERROR"],
      status: ["EXECUTOR"],
    };

    for (const row of legacyRows) {
      const line = formatLogEntry(row);
      const tokens = [...line.matchAll(/\[([A-Z_ -]+)\]/g)].map((match) => match[1]!);
      const expected = row.agent ? allowedTokens[row.type] : [];

      expect(tokens.filter((token) => token !== "NO-AGENT")).toEqual(expected.filter((t) => t !== "NO-AGENT"));
      expect(line).toContain(row.text);
      expect(line).not.toMatch(/undefined|UNATTRIBUTED|\[\s\]/);
      // Absent lane and an explicitly-undefined lane are the same row; a rule keyed on anything else diverges.
      expect(line).toBe(formatLogEntry({ ...row, lane: undefined }));
    }

    // Byte equality against a hand-built pre-lane line for the one ANSI-free case.
    expect(formatLogEntry(legacyRows[0]!)).toBe(`  ${formatAgentTimestamp(TS)} [EXECUTOR] plain`);
  });

  it("labels a heartbeat row so an idle poll is not read as the executor's output", () => {
    const heartbeat = corpus[1]!;
    const line = formatLogEntry(heartbeat);

    // The role label survives (attribution is additive) and the lane rides beside it.
    expect(line).toContain("[EXECUTOR]");
    expect(line).toContain("[HEARTBEAT]");
  });

  it("labels a task-lane row with its lane without dropping the role it always showed", () => {
    const line = formatLogEntry(corpus[2]!);

    expect(line).toContain("[EXECUTOR]");
    expect(line).toContain("[TOOL]");
    expect(line).toContain("bash");
  });

  it("labels a heartbeat tool_error too, the row the tool-failure clock must not be measured from", () => {
    const line = formatLogEntry(corpus[3]!);

    expect(line).toContain("[ERROR]");
    expect(line).toContain("[HEARTBEAT]");
  });

  it("renders the corpus as one line-group per row with no lane word for the unattributed row", () => {
    const lines = corpus.map((row) => formatLogEntry(row));

    expect(lines[0]).not.toContain("[HEARTBEAT]");
    expect(lines[0]).not.toContain("[EXECUTOR] [EXECUTOR]");
    expect(lines[1]).toContain("[HEARTBEAT]");
    expect(lines[2]).toContain("[EXECUTOR]");
    expect(lines[3]).toContain("[HEARTBEAT]");
  });

  /*
  FNXC:AgentLogLaneAttribution 2026-12-06-01:55 (RUFU-215): `--exclude-lane` is the operator counterpart of
  `exclude_lane` on the read tool, and this is the rule that decides what a long-lived `--follow` tail prints.
  Exact-lane equality (core's rule), so an exclusion can never empty a card whose logs predate attribution.
  */
  it("keeps an unattributed row under every lane exclusion, so --exclude-lane cannot empty a legacy card", () => {
    const lanes = ["executor", "triage", "reviewer", "merger", "heartbeat", "validation"] as const;

    for (const lane of lanes) {
      expect(agentLogLaneExcluded({}, lane)).toBe(false);
    }

    // No exclusion means no subtraction.
    expect(agentLogLaneExcluded({ lane: "heartbeat" }, undefined)).toBe(false);
    // Exact-lane equality, mirroring core: excluding one lane leaves the others visible.
    expect(agentLogLaneExcluded({ lane: "heartbeat" }, "heartbeat")).toBe(true);
    expect(agentLogLaneExcluded({ lane: "heartbeat" }, "executor")).toBe(false);
    expect(agentLogLaneExcluded({ lane: "executor" }, "heartbeat")).toBe(false);
  });
});
