/**
 * RUFU-215 — a cursor over the card's agent log names ONE row set, and a heartbeat row is never
 * consumed into a position built on that cursor.
 *
 * The two shapes this pins are the only two safe ones, and they are different:
 *
 * 1. A COUNT-BASED cursor (the session advisor feed, the executor failure detector) may not be widened.
 *    `cursor` is a count of rows in one specific row set; widening the set — or excluding on the read but
 *    not on the count — advances the cursor past rows that were never shown and skips the rows that sat
 *    behind them. The safe change is to NAME the set on both halves (`excludeLane` on the count AND the
 *    page), which is what these tests measure.
 *
 * 2. An INDEX-BASED durable position (the RUFU-978 memory-capture cursor) may not be renumbered. There the
 *    exclusion sits INSIDE the walk, so a heartbeat row is consumed-and-not-emitted exactly like a
 *    `thinking` row and every index keeps naming the same entry.
 *
 * 3. A LIVE INGEST seam may not accept the row at all: once a heartbeat row reaches the advisor runtime its
 *    own feed has grown and no later filter can un-consume it.
 */
import { describe, expect, it, vi } from "vitest";
import type { AgentLogEntry, Task, TaskStore } from "@fusion/core";

import { ProjectEngine } from "../project-engine.js";
import { buildTaskTranscriptEvents, triggerTaskMemoryCapture } from "../executor/memory-capture.js";
import { readMemoryCaptureCursor } from "../executor/memory-capture-cursor.js";

/*
FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
The durable-position case below drives the real capture seam, so `captureMemory` is the one replaced
export — a partial mock over the real core module, the same shape `executor-session-capture.test.ts`
uses, so no network write is ever attempted and every other core export stays real for the
`ProjectEngine` cases above.
*/
const { mockCaptureMemory } = vi.hoisted(() => ({ mockCaptureMemory: vi.fn() }));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  captureMemory: mockCaptureMemory,
}));

const TASK_ID = "RUFU-215";

function entry(overrides: Partial<AgentLogEntry> & { type: AgentLogEntry["type"] }): AgentLogEntry {
  return {
    taskId: TASK_ID,
    text: "row",
    timestamp: "2026-12-05T10:00:00.000Z",
    ...overrides,
  };
}

function makeEngine(): ProjectEngine {
  type EngineConfig = ConstructorParameters<typeof ProjectEngine>[0];
  return new ProjectEngine(
    {
      projectId: "rufu-215",
      workingDirectory: "/tmp/rufu-215",
      isolationMode: "in-process",
      maxConcurrent: 1,
      maxWorktrees: 1,
    } as unknown as EngineConfig,
    { on: vi.fn(), off: vi.fn() } as unknown as ConstructorParameters<typeof ProjectEngine>[1],
    { skipNotifier: true },
  );
}

describe("session advisor live ingest seam", () => {
  function managerWithAdvisor() {
    const manager = makeEngine();
    const onExecutorLogDelta = vi.fn(async () => {});
    (manager as unknown as { sessionAdvisor: { onExecutorLogDelta: typeof onExecutorLogDelta } }).sessionAdvisor = {
      onExecutorLogDelta,
    };
    return { manager, onExecutorLogDelta };
  }

  it("does not wake the advisor for a delta that contains only heartbeat rows", () => {
    const { manager, onExecutorLogDelta } = managerWithAdvisor();

    manager.notifySessionAdvisorLogDelta(TASK_ID, [
      { type: "text", text: "poll", agent: "executor", lane: "heartbeat" },
      { type: "tool", text: "fn_task_show", agent: "executor", lane: "heartbeat" },
    ]);

    expect(onExecutorLogDelta).not.toHaveBeenCalled();
  });

  it("hands the advisor only the card's own rows when a poll interleaves into the same flush", () => {
    const { manager, onExecutorLogDelta } = managerWithAdvisor();
    const executorRow = { type: "text", text: "implementing", agent: "executor", lane: "executor" as const };
    const pollRow = { type: "text", text: "poll", agent: "executor", lane: "heartbeat" as const };

    manager.notifySessionAdvisorLogDelta(TASK_ID, [pollRow, executorRow]);

    expect(onExecutorLogDelta).toHaveBeenCalledWith(TASK_ID, [executorRow]);
  });

  it("still feeds a row that carries no lane at all (clause 3, pre-attribution writers)", () => {
    const { manager, onExecutorLogDelta } = managerWithAdvisor();
    const legacyRow = { type: "text", text: "implementing", agent: "executor" };

    manager.notifySessionAdvisorLogDelta(TASK_ID, [legacyRow]);

    expect(onExecutorLogDelta).toHaveBeenCalledWith(TASK_ID, [legacyRow]);
  });
});

describe("session advisor poll cursor", () => {
  type FeedFn = (store: TaskStore, task: Task) => Promise<void>;

  function feed(engine: ProjectEngine): FeedFn {
    return (engine as unknown as { feedSessionAdvisorFromAgentLogs: FeedFn })
      .feedSessionAdvisorFromAgentLogs.bind(engine);
  }

  function storeWith(rows: AgentLogEntry[]) {
    const calls: Array<{ method: string; options?: Record<string, unknown> }> = [];
    const kept = (options?: Record<string, unknown>) => {
      const excludeLane = options?.excludeLane;
      return excludeLane === undefined ? rows : rows.filter((row) => row.lane !== excludeLane);
    };
    const store = {
      getAgentLogCount: vi.fn(async (_id: string, options?: Record<string, unknown>) => {
        calls.push({ method: "count", options });
        return kept(options).length;
      }),
      getAgentLogs: vi.fn(async (_id: string, options?: Record<string, unknown>) => {
        calls.push({ method: "read", options });
        const list = kept(options);
        const limit = typeof options?.limit === "number" ? options.limit : list.length;
        return list.slice(Math.max(0, list.length - limit));
      }),
    } as unknown as TaskStore;
    return { store, calls };
  }

  function runFeed(rows: AgentLogEntry[]) {
    const engine = makeEngine();
    const onExecutorLogDelta = vi.fn(async () => {});
    (engine as unknown as { sessionAdvisor: { ensureTask: (task: Task) => Promise<void>; onExecutorLogDelta: typeof onExecutorLogDelta } }).sessionAdvisor = {
      // The feed registers the task with the advisor's own runtime before it reads the log.
      ensureTask: vi.fn(async () => {}),
      onExecutorLogDelta,
    };
    const { store, calls } = storeWith(rows);
    const task = { id: TASK_ID, title: TASK_ID, description: TASK_ID, column: "in-progress" } as unknown as Task;
    const run = feed(engine);
    return { run, store, task, calls, onExecutorLogDelta };
  }

  it("seeds the cursor and counts the delta over the heartbeat-excluded row set", async () => {
    const rows = [
      entry({ type: "text", text: "a", lane: "executor" }),
      entry({ type: "text", text: "poll-1", lane: "heartbeat" }),
      entry({ type: "text", text: "poll-2", lane: "heartbeat" }),
      entry({ type: "text", text: "b", lane: "executor" }),
    ];
    const { run, store, task, calls } = runFeed(rows);

    // First observation seeds without replaying history.
    await run(store, task);
    expect(calls.filter((call) => call.method === "count")).toHaveLength(1);
    expect(calls.every((call) => call.options?.excludeLane === "heartbeat")).toBe(true);

    // Two new rows arrive: one poll, one executor row. The excluded count is unchanged (2), so the
    // advisor is not woken by the poll. Before the exclusion the count read 4 and the delta page was
    // fed two rows the advisor had never seen a cursor for.
    rows.push(entry({ type: "text", text: "poll-3", lane: "heartbeat" }));
    calls.length = 0;
    await run(store, task);
    expect(calls.filter((call) => call.method === "read")).toHaveLength(0);

    // Now the card's own lane writes: exactly one new row, one row fed.
    rows.push(entry({ type: "text", text: "c", lane: "executor" }));
    calls.length = 0;
    await run(store, task);
    const read = calls.find((call) => call.method === "read");
    expect(read?.options?.limit).toBe(1);
    expect(read?.options?.excludeLane).toBe("heartbeat");
  });

  it("never widens the page to recover rows the exclusion dropped", async () => {
    // 300 heartbeat rows against 3 executor rows: the page must stay `limit = delta`, because a widened
    // page re-reads rows the cursor already passed and re-feeds them.
    const rows = [
      entry({ type: "text", text: "e1", lane: "executor" }),
      entry({ type: "text", text: "e2", lane: "executor" }),
      entry({ type: "text", text: "e3", lane: "executor" }),
      ...Array.from({ length: 300 }, (_, index) => entry({
        type: "text",
        text: `poll-${index}`,
        lane: "heartbeat",
        timestamp: new Date(Date.parse("2026-12-05T10:00:00.000Z") + index).toISOString(),
      })),
    ];
    const { run, store, task, calls } = runFeed(rows);

    await run(store, task); // seed at the excluded count (3)
    rows.push(entry({ type: "text", text: "e4", lane: "executor" }));
    calls.length = 0;
    await run(store, task);

    const read = calls.find((call) => call.method === "read");
    expect(read?.options?.limit).toBe(1);
    expect(read?.options?.excludeLane).toBe("heartbeat");
  });
});

/*
FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361) — RUFU-215 port note:
These cases were written against the builder's pre-RUFU-1361 shape (`entries, taskId, status, project`)
which stamped `{ taskId, status, line, project, project_name }` onto EVERY event and used `metadata.line`
as the visible proof that a skipped row left the positions intact. RUFU-1361 deleted those five keys, so
`buildTaskTranscriptEvents` now takes the entries alone and an event carries only its mapping plus
`created_at` (Stash's own dedup identity column). The lane rule these cases pin is untouched; what changed
is where the position evidence lives: `created_at` here names WHICH entry produced an event, and the
position the durable cursor is written in is asserted over the real capture seam by the case below.
*/
describe("memory-capture transcript walk", () => {
  it("uploads no heartbeat row, not even one that carries the executor's streamed text", () => {
    const events = buildTaskTranscriptEvents([
      entry({ type: "text", text: "doing the work", lane: "executor" }),
      entry({ type: "text", text: "poll reasoning", lane: "heartbeat" }),
      entry({ type: "tool", text: "bash", lane: "heartbeat" }),
    ]);

    expect(events.map((event) => event.content)).toEqual(["doing the work"]);
  });

  it("does not glue a heartbeat text delta onto an executor run (each run stays its own message)", () => {
    const events = buildTaskTranscriptEvents([
      entry({ type: "text", text: "alpha", lane: "executor", timestamp: "2026-12-05T10:00:01.000Z" }),
      entry({ type: "text", text: "poll", lane: "heartbeat", timestamp: "2026-12-05T10:00:02.000Z" }),
      entry({ type: "text", text: "beta", lane: "executor", timestamp: "2026-12-05T10:00:03.000Z" }),
    ]);

    // The run breaks at the poll row: two messages, and neither carries the poll's text.
    expect(events.map((event) => event.content)).toEqual(["alpha", "beta"]);
    // Each message still names its OWN entry's time — the poll row is consumed, not folded in.
    expect(events.map((event) => event.created_at)).toEqual([
      "2026-12-05T10:00:01.000Z",
      "2026-12-05T10:00:03.000Z",
    ]);
  });

  it("still uploads every unattributed legacy row (clause 3, byte-identical legacy transcript)", () => {
    const events = buildTaskTranscriptEvents([
      entry({ type: "text", text: "alpha", timestamp: "2026-12-05T10:00:01.000Z" }),
      entry({ type: "text", text: "beta", timestamp: "2026-12-05T10:00:02.000Z" }),
      entry({ type: "tool", text: "bash", timestamp: "2026-12-05T10:00:03.000Z" }),
    ]);

    expect(events.map((event) => event.content)).toEqual(["alphabeta", "bash"]);
    // The glued run keeps the FIRST entry's identity and the tool row its own — the pre-attribution
    // transcript is byte-identical to what the same entries produced before lanes existed.
    expect(events.map((event) => event.created_at)).toEqual([
      "2026-12-05T10:00:01.000Z",
      "2026-12-05T10:00:03.000Z",
    ]);
    expect(events.map((event) => event.metadata)).toEqual([undefined, undefined]);
  });

  /*
  FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
  The POSITION half of the claim, over the real capture seam. A heartbeat row is excluded INSIDE the
  walk — consumed and not emitted, exactly like a `thinking` row — never by filtering the fetched array
  first, so the durable position the cursor is written in still counts every row the read returned.
  Filtering the array would renumber those positions, which is the RUFU-978 duplicate-upload bug rebuilt
  from the other side. 5 rows in ⇒ position 5 out while only the card's own 3 rows are uploaded: that
  pair is what a pre-walk filter breaks, and no assertion over the pure builder alone can see it.
  */
  it("consumes a heartbeat row without renumbering the durable capture position", async () => {
    mockCaptureMemory.mockReset();
    mockCaptureMemory.mockResolvedValue({ ok: true, inserted: 1, deduped: 0 });
    const log: AgentLogEntry[] = [
      entry({ type: "tool", text: "a", lane: "executor" }),
      entry({ type: "tool", text: "poll", lane: "heartbeat" }),
      entry({ type: "text", text: "work", lane: "executor" }),
      entry({ type: "tool", text: "poll 2", lane: "heartbeat" }),
      entry({ type: "tool", text: "b", lane: "executor" }),
    ];
    const row: { sourceMetadata?: Record<string, unknown> } = {};
    const store = {
      getSettings: async () => ({ memoryEnabled: true, memoryBackendType: "stash" }),
      getSecretsStore: async () => ({ revealSecret: async () => ({ key: "stash-api-key", plaintextValue: "k" }) }),
      getAgentLogs: async () => log,
      getTask: async () => ({ id: TASK_ID, title: "RUFU 215", status: "done", sourceMetadata: row.sourceMetadata }),
      updateTask: async (_id: string, updates: { sourceMetadataPatch?: Record<string, unknown> | null }) => {
        if (updates.sourceMetadataPatch) {
          row.sourceMetadata = { ...(row.sourceMetadata ?? {}), ...updates.sourceMetadataPatch };
        }
        return { id: TASK_ID, sourceMetadata: row.sourceMetadata };
      },
    } as unknown as TaskStore;
    const task = { id: TASK_ID, title: "RUFU 215", status: "done" } as Task;

    await triggerTaskMemoryCapture(
      { store, capturedMemoryTaskIds: new Set<string>(), rootDir: "/tmp/rufu-215" },
      task,
      "completion",
    );

    const events = mockCaptureMemory.mock.calls[0]![3] as Array<Record<string, unknown>>;
    // 3 transcript events + the terminal anchor, and no poll text among them.
    expect(events.map((event) => event.content)).toEqual(["a", "work", "b", "RUFU 215"]);
    expect(readMemoryCaptureCursor(row.sourceMetadata)).toMatchObject({ entries: 5, anchorKind: "completion" });
  });
});
