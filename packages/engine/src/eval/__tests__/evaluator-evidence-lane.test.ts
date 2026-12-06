/**
 * FNXC:AgentLogLaneAttribution 2026-12-06-00:40 (RUFU-215) — Step 4 compatibility audit, evaluator evidence.
 *
 * The evaluation bundle hands a scoring model a bounded tail of the card's log. This surface takes the OPPOSITE
 * default from every clock: rows are KEPT across all lanes, because an evaluator diagnosing heartbeat
 * contamination has to see the poll rows. What changed is that each row now names its writer — `lane` beside
 * `agentId`, and a lane suffix on the `label` the evaluator prompt reads first.
 *
 * So the compatibility claim here is not "a heartbeat row is excluded", it is:
 *  - an unattributed row's evidence text and label are BYTE-IDENTICAL to the pre-attribution bundle (an
 *    evaluation scored before this field exists must not gain a phantom lane, and the 25-row cap and the
 *    500-char excerpt clamp must not move);
 *  - a heartbeat row is still PRESENT (deleting it would hide the very thing being diagnosed) but is labelled,
 *    so a scoring model cannot attribute a poll's lines to the card's own session.
 */
import { describe, expect, it } from "vitest";
import type { AgentLogEntry } from "@fusion/core";
import { collectAgentLogEvidence } from "../evaluator-evidence.js";

const TASK_ID = "RUFU-215";
const RUN_ID = "run-1";

const EVIDENCE_CAP = 25; // EVIDENCE_LIMITS.agentLogs

function row(index: number, extra: Partial<AgentLogEntry> = {}): AgentLogEntry {
  return {
    // Strictly increasing: the collector sorts chronologically-then-id before it applies the cap, so a
    // non-monotonic fixture would make the retained tail and its ids a function of the sort, not of the input.
    timestamp: `2026-12-06T00:${String(index).padStart(2, "0")}:00.000Z`,
    type: "text",
    text: `row ${index}`,
    agent: "executor",
    ...extra,
  } as AgentLogEntry;
}

describe("evaluator agent-log evidence stays backfill-free (RUFU-215 Step 4)", () => {
  it("keeps an unattributed row's label and fields exactly as the pre-attribution bundle built them", () => {
    const entries = [row(0), row(1, { type: "tool", text: "bash", detail: "pnpm test" })];

    const evidence = collectAgentLogEvidence(TASK_ID, RUN_ID, entries);

    expect(evidence[0]).toMatchObject({
      id: "agent-log-1",
      label: "text",
      logType: "text",
      agentId: "executor",
      taskId: TASK_ID,
      runId: RUN_ID,
    });
    // The pre-attribution label carried no lane suffix, and an absent lane must not invent one.
    expect(evidence[0]!.label).not.toContain("lane:");
    expect(evidence[0]!.lane).toBeUndefined();
    // text-first ordering keeps the identifying tool name before a long detail is clamped.
    expect(evidence[1]!.label).toBe("tool");
    expect(evidence[1]!.excerpt).toContain("bash");
  });

  it("keeps a heartbeat row in the bundle but labels it, so a poll is not scored as the card's work", () => {
    const entries = [
      row(0, { text: "planned the step" }),
      row(1, { text: "idle poll: checking the board", lane: "heartbeat" }),
    ];

    const evidence = collectAgentLogEvidence(TASK_ID, RUN_ID, entries);

    // Exclusion here would hide the contamination an evaluator is being asked about.
    expect(evidence).toHaveLength(2);
    expect(evidence[1]).toMatchObject({ lane: "heartbeat", label: "text [lane:heartbeat]" });
    expect(evidence[0]!.label).toBe("text");
  });

  it("labels a task-lane row with its lane, which is not the same field as the logger's role", () => {
    const entries = [row(0, { agent: "executor", lane: "triage" })];

    const evidence = collectAgentLogEvidence(TASK_ID, RUN_ID, entries);

    expect(evidence[0]).toMatchObject({ agentId: "executor", lane: "triage", label: "text [lane:triage]" });
  });

  it("holds the bounded tail and the id sequence when heartbeat rows are mixed in", () => {
    const entries = Array.from({ length: 40 }, (_, index) =>
      row(index, index % 2 === 0 ? { lane: "heartbeat" } : { lane: "executor" }),
    );

    const evidence = collectAgentLogEvidence(TASK_ID, RUN_ID, entries);

    // The cap counts rows of every lane, exactly as it did before the field existed.
    expect(evidence.length).toBe(EVIDENCE_CAP);
    expect(evidence[0]!.id).toBe(`agent-log-${40 - EVIDENCE_CAP + 1}`);
    expect(evidence.at(-1)!.id).toBe("agent-log-40");
  });
});
