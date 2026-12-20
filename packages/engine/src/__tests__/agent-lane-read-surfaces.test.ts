import { describe, expect, it, vi } from "vitest";
import type { Agent, AgentStore } from "@fusion/core";
import { formatAgentDiagnosticLines } from "@fusion/core";

/*
FNXC:AgentLaneState 2026-11-28-06:29 (RUFU-1224):
ONE agent identity answered "is this lane up?" two ways on 2026-11-28. `fn_list_agents` printed
`State: paused` plus `Pause Reason: error-retry-exhausted — Automatic retries exhausted` because it pushes
the shared core projection; `fn_get_agent_config`, asked about the same `agent-bfca6568`, printed the raw
`state` column and nothing else because it composed its own state line and never called the projection.
Neither surface was wrong about the data - they were consulting different AUTHORITIES, one that reasoned
about the state and one that transcribed it, and there was no third place in the code that decided which
answer was true.

This file is the structural guarantee that the contradiction cannot come back: it renders the SAME row
through BOTH tool surfaces and requires the lane verdict line to be byte-identical. It asserts the whole
rendered text rather than the classifier's return value, because the defect was in what each tool EMITTED
- a test that only compared `classifyAgentLaneState` outputs would have stayed green while the two tools
printed different sentences, which is exactly the state the board was in.

The row fixtures below are the measured shape (`paused` + `error-retry-exhausted`) plus its two honest
neighbours: a stopped lane that recorded no reason at all (RUFU-247's blank-is-a-finding case), and a
healthy lane, where an absent verdict line would read as "nothing to report" and re-open the same ambiguity
by omission.
*/

import { createGetAgentConfigTool, createListAgentsTool } from "../agent-tools.js";

const CALLER = "manager-1";

function agentRow(overrides: Partial<Agent> = {}): Agent {
  const now = new Date().toISOString();
  return {
    id: "agent-report-1",
    name: "Workflow Executor",
    role: "executor",
    state: "active",
    createdAt: now,
    updatedAt: now,
    metadata: {},
    reportsTo: CALLER,
    ...overrides,
  };
}

function storeHolding(row: Agent): AgentStore {
  return {
    getAgent: vi.fn().mockResolvedValue(row),
    listAgents: vi.fn().mockResolvedValue([row]),
    resolveCurrentTaskLink: vi.fn().mockResolvedValue(null),
  } as unknown as AgentStore;
}

/** The lane verdict line out of a rendered tool output, or null when the surface printed none. */
function laneLineOf(text: string): string | null {
  return text.split("\n").find((line) => line.startsWith("Lane: ")) ?? null;
}

async function rosterText(row: Agent): Promise<string> {
  const result = await createListAgentsTool(storeHolding(row)).execute(
    "session",
    {},
    undefined as never,
    undefined as never,
    undefined as never,
  );
  return (result.content[0] as { text: string }).text;
}

async function configText(row: Agent): Promise<string> {
  const result = await createGetAgentConfigTool(storeHolding(row), CALLER).execute(
    "session",
    { agent_id: row.id },
    undefined as never,
    undefined as never,
    undefined as never,
  );
  return (result.content[0] as { text: string }).text;
}

describe("agent lane verdict - the two read surfaces must agree", () => {
  it("states the same verdict for the measured downed lane (paused + error-retry-exhausted)", async () => {
    const row = agentRow({ state: "paused", pauseReason: "error-retry-exhausted" });
    const roster = await rosterText(row);
    const config = await configText(row);

    expect(laneLineOf(roster)).toBe("Lane: down - Automatic retries exhausted (error-retry-exhausted)");
    // Byte-identical is the contract; `toContain` on a shared substring would not catch a wording drift.
    expect(laneLineOf(config)).toBe(laneLineOf(roster));
  });

  it("states the same verdict for a stopped lane that recorded no reason", async () => {
    // RUFU-247's blank case is the one that must never render as nothing on either surface.
    const row = agentRow({ state: "paused", pauseReason: null });
    const roster = await rosterText(row);
    const config = await configText(row);

    expect(laneLineOf(roster)).toBe("Lane: down - no pause reason recorded (inspect agent logs/runlog) (unknown)");
    expect(laneLineOf(config)).toBe(laneLineOf(roster));
  });

  it("states the same verdict for a healthy lane, where an absent line would be the old ambiguity again", async () => {
    const row = agentRow({ state: "active", pauseReason: null });
    const roster = await rosterText(row);
    const config = await configText(row);

    expect(laneLineOf(roster)).toBe("Lane: up");
    expect(laneLineOf(config)).toBe("Lane: up");
  });

  it("agrees across an operator hold too, which is a down lane a retry cannot fix", async () => {
    const row = agentRow({ state: "paused", pauseReason: "manual" });
    expect(laneLineOf(await configText(row))).toBe(laneLineOf(await rosterText(row)));
    expect(laneLineOf(await rosterText(row))).toBe("Lane: down - Paused by an operator (manual)");
  });

  it("renders the verdict from the shared projection rather than a surface-local state line", async () => {
    /*
    The regression this pins is specific: a surface that goes back to `State: ${agent.state}` alone would
    still print a plausible line, so the assertion asks that the verdict the tool prints EQUALS what the
    projection produces for the same row. A tool that stopped calling the projection could then not pass.
    */
    for (const row of [
      agentRow({ state: "paused", pauseReason: "error-retry-exhausted" }),
      agentRow({ state: "error" }),
      agentRow({ state: "active" }),
    ]) {
      const [expected] = formatAgentDiagnosticLines(row, { compact: false });
      expect(laneLineOf(await configText(row))).toBe(expected);
      expect(laneLineOf(await rosterText(row))).toBe(expected);
    }
  });
});
