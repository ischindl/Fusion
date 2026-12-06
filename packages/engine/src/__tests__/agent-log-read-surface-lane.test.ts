import { describe, expect, it, vi } from "vitest";
import type { AgentLogEntry, TaskStore } from "@fusion/core";
import { createTaskLogsReadTool } from "../executor/shared-worker-tools.js";

/*
FNXC:AgentLogLaneAttribution 2026-12-06-01:55 (RUFU-215) — RUFU-215 Step 5 (read usability survives attribution).

Attribution must not cost anybody the ability to read a card's log. Three claims, all at the tool seam an agent
actually calls, so none of them can be satisfied by a lower layer behaving while the surface disagrees:

1. The DEFAULT is unchanged. A read that names no lane gets every row, heartbeat polls included. Nothing an
   operator or an agent could read before attribution became harder to read.
2. Every returned row names its own lane, so the default read is USABLE for the diagnosis rather than merely
   permissive — a reader can tell a poll from the card's own work without guessing.
3. `exclude_lane` is handed to the store for BOTH the page and the count and is echoed in the header and the
   details. Exclusion-before-paging is core's claim (asserted over a real file in core's
   agent-log-lane-attribution.test.ts); this seam's claim is that the tool never filters after the page and
   never reports a total from a different population than the one it returned. A tool that filtered the rows
   itself would print 8 rows under `total=120` and read as a broken pager.

The lane flag is carried by both the executor-lane registration and the heartbeat/chat registrations; this
file drives the executor-lane forwarder, which is the same shared factory.
*/

function row(lane: AgentLogEntry["lane"] | undefined, text: string): AgentLogEntry {
  return {
    timestamp: "2026-12-05T00:00:00.000Z",
    type: "text",
    agent: lane === "heartbeat" ? "heartbeat" : "executor",
    ...(lane ? { lane } : {}),
    text,
  };
}

const CORPUS: AgentLogEntry[] = [
  row(undefined, "legacy row written before the lane field existed"),
  row("executor", "the card's own work"),
  row("heartbeat", "idle heartbeat tick"),
];

function depsFor(store: Partial<TaskStore>) {
  return { store: store as unknown as TaskStore, getRunContextFor: vi.fn() } as unknown as Parameters<typeof createTaskLogsReadTool>[0];
}

function toolFor(store: Partial<TaskStore>) {
  return createTaskLogsReadTool(depsFor(store), "RUFU-215");
}

function textOf(result: unknown): string {
  const content = (result as { content?: { text?: string }[] }).content ?? [];
  return content.map((part) => part.text ?? "").join("\n");
}

function detailsOf(result: unknown): Record<string, unknown> {
  return ((result as { details?: Record<string, unknown> }).details ?? {});
}

describe("fn_task_logs_read stays usable across lanes (RUFU-215 Step 5)", () => {
  it("returns every lane by default, and labels each row with the lane it carries", async () => {
    const readOpts: unknown[] = [];
    const tool = toolFor({
      getAgentLogs: vi.fn(async (_id: string, opts?: unknown) => {
        readOpts.push(opts);
        return CORPUS;
      }),
      getAgentLogCount: vi.fn(async (_id: string) => CORPUS.length),
    });

    const result = await tool.execute("call", {}, undefined, undefined, undefined);
    const text = textOf(result);

    expect(readOpts[0]).not.toHaveProperty("excludeLane");
    expect(text).toContain("the card's own work");
    expect(text).toContain("idle heartbeat tick");
    expect(text).toContain("legacy row written before the lane field existed");
    // Labelled, not silently mixed: the reader can tell a poll from the card's own work.
    expect(text).toContain("[lane:heartbeat]");
    expect(text).toContain("[lane:executor]");
    // A legacy row is not assigned a lane by the reader either: header shows the role, and no lane chip.
    expect(text).toContain("text (executor)\nlegacy row written before the lane field existed");
    expect(text).not.toContain("exclude_lane=");
  });

  it("hands exclude_lane to the store for the page AND the count, and names it in header and details", async () => {
    const readOpts: unknown[] = [];
    const countOpts: unknown[] = [];
    const kept = CORPUS.filter((entry) => entry.lane !== "heartbeat");
    const tool = toolFor({
      getAgentLogs: vi.fn(async (_id: string, opts?: unknown) => {
        readOpts.push(opts);
        return kept;
      }),
      getAgentLogCount: vi.fn(async (_id: string, opts?: unknown) => {
        countOpts.push(opts);
        return kept.length;
      }),
    });

    const result = await tool.execute("call", { exclude_lane: "heartbeat" }, undefined, undefined, undefined);
    const text = textOf(result);

    expect(readOpts[0]).toMatchObject({ excludeLane: "heartbeat" });
    expect(countOpts[0]).toMatchObject({ excludeLane: "heartbeat" });
    expect(text).toContain("exclude_lane=heartbeat");
    expect(text).not.toContain("idle heartbeat tick");
    expect(text).toContain("the card's own work");
    expect(text).toContain("legacy row written before the lane field existed");
    expect(detailsOf(result)).toMatchObject({ excludeLane: "heartbeat" });
    // The count describes the population that was returned, so the pager cannot look broken.
    expect(text).toMatch(/2\/2 entries/);
  });

  it("keeps an unattributed row under the exclusion, so no lane filter empties a pre-attribution card", async () => {
    const legacyOnly = [row(undefined, "only row this card has")];
    const tool = toolFor({
      getAgentLogs: vi.fn(async () => legacyOnly),
      getAgentLogCount: vi.fn(async () => 1),
    });

    const result = await tool.execute("call", { exclude_lane: "heartbeat" }, undefined, undefined, undefined);

    expect(textOf(result)).toContain("only row this card has");
    expect(textOf(result)).toMatch(/1\/1 entries/);
  });
});
