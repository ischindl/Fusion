/**
 * RUFU-215 — the heartbeat liveness invariant, proven along the whole row's life.
 *
 * The invariant: a row written by a heartbeat tick is VISIBLE, is ATTRIBUTED, and credits NO task lane.
 *
 * Each of those three is a separate failure mode with its own history in this repo, so each gets its own
 * assertion here rather than one composite expectation that could pass on two of three:
 *
 *  - MUTED would be the wrong fix: heartbeat writes are how an operator sees that a bound agent polled at
 *    all, and the row is also the evidence for its own tool calls. So the row must survive to disk.
 *  - UNATTRIBUTED is today's defect: a heartbeat bound to a card appends into that card's `agent-log.jsonl`
 *    with `agent` set from the durable agent's ROLE, so every "was this card's lane active?" question
 *    (stall badges, silence clocks, run-window counts) is answered with the heartbeat's own liveness.
 *  - DERIVED-FROM-ROLE is the trap that would re-create the defect while appearing to fix it: a heartbeat's
 *    durable agent can be resolved with a task-lane role, so `heartbeat` may only come from the call site.
 *
 * The pipeline is real, not mocked: `AgentLogger` → `appendAgentLogBatch` → `appendAgentLogEntriesSync` →
 * `readAgentLogEntries` over a temp directory, because an in-memory fake would not prove the lane survives
 * JSON serialization into the file that the stall clock reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLogEntry, TaskStore } from "@fusion/core";
import {
  appendAgentLogEntriesSync,
  readAgentLogEntries,
} from "../../../core/src/agents/agent-log-file-store.js";
import { AgentLogger } from "../agents/agent-logger.js";

vi.mock("../logger.js", () => ({
  createLogger: () => ({ log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const TASK_ID = "RUFU-215";

describe("heartbeat lane attribution along the row's whole life", () => {
  let taskDir: string;

  beforeEach(() => {
    taskDir = mkdtempSync(join(tmpdir(), "fusion-rufu215-liveness-"));
  });

  afterEach(() => {
    rmSync(taskDir, { recursive: true, force: true });
  });

  /** A store port backed by the production JSONL writer/reader, carrying `lane` through the batch seam. */
  function fileBackedStore(): TaskStore {
    return {
      appendAgentLogBatch: async (entries: Array<Partial<AgentLogEntry> & { taskId: string }>) => {
        appendAgentLogEntriesSync(taskDir, entries.map((entry) => ({
          ...entry,
          timestamp: entry.timestamp ?? new Date().toISOString(),
        })) as Parameters<typeof appendAgentLogEntriesSync>[1]);
      },
    } as unknown as TaskStore;
  }

  function loggerWith(options: ConstructorParameters<typeof AgentLogger>[0]) {
    return new AgentLogger({ store: fileBackedStore(), taskId: TASK_ID, flushSizeBytes: 1, ...options });
  }

  function readBack(options?: Parameters<typeof readAgentLogEntries>[1]) {
    return readAgentLogEntries(taskDir, options);
  }

  it("stamps a heartbeat write as heartbeat even when the durable agent carries a task-lane ROLE", async () => {
    // The shape production actually has: `agent: agent.role as AgentRole` on a heartbeat whose durable
    // agent row says `merger`. The lane must come from the call site, so the row says heartbeat+merger.
    const logger = loggerWith({ agent: "merger", lane: "heartbeat" });
    logger.onText("heartbeat poll reasoning");
    await logger.flush();

    const rows = readBack();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.agent).toBe("merger");
    expect(rows[0]?.lane).toBe("heartbeat");
  });

  it("still writes the heartbeat row into the bound card's log — attribution is not muting", async () => {
    const heartbeatLogger = loggerWith({ agent: "merger", lane: "heartbeat" });
    heartbeatLogger.onText("poll");
    await heartbeatLogger.flush();
    const executorLogger = loggerWith({ agent: "executor", lane: "executor" });
    executorLogger.onText("real work");
    await executorLogger.flush();

    const everything = readBack();
    expect(everything.map((row) => row.text)).toEqual(["poll", "real work"]);

    const taskLaneOnly = readBack({ excludeLane: "heartbeat" });
    expect(taskLaneOnly.map((row) => row.text)).toEqual(["real work"]);
  });

  it("derives the lane from the role ONLY for the four board lanes, never for heartbeat", async () => {
    // Omitting `lane` is the legacy construction site. An executor session keeps its attribution; a
    // generic `custom` writer stays unattributed so every pre-attribution role-matching reader still
    // sees it (clause 3 of the crediting predicate).
    const executor = loggerWith({ agent: "executor" });
    executor.onText("executor row");
    await executor.flush();
    const custom = loggerWith({ agent: "custom" });
    custom.onText("custom row");
    await custom.flush();

    const rows = readBack();
    expect(rows.map((row) => row.lane)).toEqual(["executor", undefined]);
  });

  it("writes no lane at all when a construction site declares itself deliberately unattributed", async () => {
    const logger = loggerWith({ agent: "executor", lane: null });
    logger.onText("a write that must not claim a lane");
    await logger.flush();

    expect(readBack()[0]?.lane).toBeUndefined();
  });
});
