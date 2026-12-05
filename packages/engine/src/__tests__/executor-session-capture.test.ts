/**
 * FNXC:StashSessionCapture 2026-08-19-04:37:
 * RUFU-122 Step 3 tests: the pure task-transcript builder
 * (buildTaskTranscriptEvents — agent-log.jsonl entries -> ordered Stash
 * memory events) and the restructured triggerTaskMemoryCapture (transcript +
 * terminal anchor in one captureMemory call, gated by the operator-fixed
 * executorSessionCapture* settings). The deterministic seam mirrors the
 * RUFU-068 capture tests: a partial @fusion/core mock with captureMemory as a
 * spy, so no network write is ever attempted.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { AgentLogEntry } from "@fusion/core";
import {
  buildTaskTranscriptEvents,
  triggerTaskMemoryCapture,
  TRANSCRIPT_CONTENT_MAX_CHARS,
} from "../executor/memory-capture.js";
import {
  MEMORY_CAPTURE_CURSOR_METADATA_KEY,
  readMemoryCaptureCursor,
  type TaskMemoryCaptureCursor,
} from "../executor/memory-capture-cursor.js";
import { TaskExecutorGraphFacades } from "../executor/task-executor-graph-facades.js";

const { mockCaptureMemory, mockHandleGraphFailureImpl } = vi.hoisted(() => ({
  mockCaptureMemory: vi.fn(),
  mockHandleGraphFailureImpl: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  captureMemory: mockCaptureMemory,
}));

vi.mock("../executor/impl-bindings.js", async () => {
  const { triggerTaskMemoryCapture } = await vi.importActual<typeof import("../executor/memory-capture.js")>("../executor/memory-capture.js");
  return {
    handleGraphFailureImpl: mockHandleGraphFailureImpl,
    triggerTaskMemoryCaptureImpl: triggerTaskMemoryCapture,
  };
});

/*
FNXC:StashSessionCapture 2026-09-19-22:20:
Graph facade tests retain the real facade and core module while replacing only the terminal-failure
implementation seam. Do not import the implementation barrel here: it owns runtime wiring that
re-enters the executor during facade initialization.
*/

const TASK = { id: "FN-99", title: "Ship feature", status: "done" } as any;

function entry(type: AgentLogEntry["type"], text: string, i: number): AgentLogEntry {
  return {
    timestamp: `2026-08-19T04:00:${String(i).padStart(2, "0")}.000Z`,
    taskId: "FN-99",
    text,
    type,
  };
}

describe("buildTaskTranscriptEvents (pure builder, RUFU-122)", () => {
  it("maps tool / tool_result / tool_error one-to-one with the settled content rules", () => {
    const events = buildTaskTranscriptEvents([
      entry("tool", "fn_task_list", 1),
      entry("tool_result", "3 tasks found", 2),
      entry("tool_error", "boom", 3),
    ]);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ event_type: "tool_use", content: "fn_task_list", tool_name: "fn_task_list" });
    expect(events[0].created_at).toBe("2026-08-19T04:00:01.000Z");
    expect(events[1]).toMatchObject({ event_type: "tool_result", content: "3 tasks found" });
    // The error marker is part of the stored content (operator requirement).
    expect(events[2]).toMatchObject({ event_type: "tool_error", content: "ERROR: boom" });
    expect(events[2].created_at).toBe("2026-08-19T04:00:03.000Z");
  });

  /*
  FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
  This case replaces the metadata assertion the builder used to carry
  (`{ taskId, status, line, project, project_name }` on EVERY event). Those five keys are the
  duplicate/dead set RUFU-1361 removes, and the entry POSITION they were derived from is no longer
  sent at all — so what this asserts instead is the thing that actually has to hold: nothing
  per-event goes out but the mapping itself, and `created_at` is the entry's own timestamp rather
  than anything computed at send time.
  */
  it("glues consecutive text deltas into ONE assistant_message (first-entry timestamp) and carries no per-event metadata", () => {
    const events = buildTaskTranscriptEvents([
      entry("text", "Hello ", 1),
      entry("text", "world", 2),
      entry("text", "!", 3),
      entry("tool", "fn_task_done", 4),
    ]);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ event_type: "assistant_message", content: "Hello world!" });
    // created_at comes from the RUN'S FIRST entry, not the last and not the clock.
    expect(events[0].created_at).toBe("2026-08-19T04:00:01.000Z");
    expect(events[1]).toMatchObject({ event_type: "tool_use", content: "fn_task_done" });
    expect(events.map((e) => e.metadata)).toEqual([undefined, undefined]);
  });

  it("keeps non-adjacent text runs as separate events", () => {
    const events = buildTaskTranscriptEvents([
      entry("text", "A", 1),
      entry("tool", "read", 2),
      entry("text", "B", 3),
      entry("text", "C", 4),
    ]);
    expect(events.map((e) => e.event_type)).toEqual(["assistant_message", "tool_use", "assistant_message"]);
    expect(events[2]).toMatchObject({ content: "BC" });
    expect(events[2].created_at).toBe("2026-08-19T04:00:03.000Z");
  });

  it("skips thinking entries and (by default) status entries", () => {
    const events = buildTaskTranscriptEvents([
      entry("thinking", "pondering", 1),
      entry("status", "Step 1 complete", 2),
      entry("text", "done", 3),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event_type: "assistant_message", content: "done" });
    // The entry's own timestamp is what survives; the skipped entries leave no trace but their
    // position is still consumed by the walker (asserted by the cursor cases below).
    expect(events[0].created_at).toBe("2026-08-19T04:00:03.000Z");
  });

  it("truncates event content to 4000 chars client-side", () => {
    const long = "x".repeat(TRANSCRIPT_CONTENT_MAX_CHARS + 500);
    const events = buildTaskTranscriptEvents([
      entry("text", long, 1),
      entry("tool_error", "y".repeat(TRANSCRIPT_CONTENT_MAX_CHARS + 100), 2),
    ]);
    expect(events[0].content).toHaveLength(TRANSCRIPT_CONTENT_MAX_CHARS);
    // tool_error truncation applies AFTER the "ERROR: " prefix is prepended.
    expect(events[1].content).toHaveLength(TRANSCRIPT_CONTENT_MAX_CHARS);
    expect(events[1].content.startsWith("ERROR: ")).toBe(true);
  });
});

describe("triggerTaskMemoryCapture (RUFU-122 transcript + anchor)", () => {
  beforeEach(() => {
    mockCaptureMemory.mockReset();
    mockCaptureMemory.mockResolvedValue({ ok: true, inserted: 1, deduped: 0 });
  });

  function runTrigger(
    settings: Record<string, unknown>,
    entries: AgentLogEntry[],
    task: any = TASK,
    storeExtras: Record<string, unknown> = {},
    anchorKind: "completion" | "failure" = "completion",
  ) {
    return triggerTaskMemoryCapture(
      {
        store: {
          getSettings: async () => ({ memoryEnabled: true, memoryBackendType: "stash", ...settings }),
          getSecretsStore: async () => ({
            revealSecret: async () => ({ key: "stash-api-key", plaintextValue: "k" }),
          }),
          getAgentLogs: async () => entries,
          ...storeExtras,
        } as any,
        capturedMemoryTaskIds: new Set<string>(),
        rootDir: "/home/schindler/git/proj-alpha",
      },
      task,
      anchorKind,
    );
  }

  // Alternating text/tool so no two text entries are adjacent — each text is its
  // own run, so 10 entries produce exactly 10 transcript events (lines 1..10).
  const TEN = Array.from({ length: 10 }, (_, i) =>
    i % 2 === 0 ? entry("text", `say ${i + 1}`, i + 1) : entry("tool", `tool ${i + 1}`, i + 1),
  );

  it("uploads the transcript in front of a task_completion anchor in one call", async () => {
    await runTrigger({}, TEN, TASK);
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    const [, , sessionId, events, meta] = mockCaptureMemory.mock.calls[0];
    expect(sessionId).toBe("fusion-task-FN-99");
    expect(meta).toMatchObject({ taskId: "FN-99" });
    expect(events).toHaveLength(11); // 10 transcript + 1 anchor
    expect(events.slice(0, 10).every((e) => ["assistant_message", "tool_use"].includes(e.event_type))).toBe(true);
    // The anchor is LAST.
    expect(events[10]).toMatchObject({ event_type: "task_completion", content: "Ship feature" });
    /*
    FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361): nothing per-event rides along any
    more — not on the ten transcript events, not on the anchor. `meta` below is the capture-level
    context (folder + project resolution), which is where project identity still travels.
    */
    expect(events.map((e) => e.metadata)).toEqual(new Array(11).fill(undefined));
    expect(meta).toMatchObject({ projectRoot: "/home/schindler/git/proj-alpha" });
  });

  it("emits a task_failure anchor for a failed task", async () => {
    // The anchor kind is the SEAM's identity (terminal-failure seam), not a
    // task.status read — the engine never writes status "done" onto the row.
    await runTrigger({}, [entry("text", "x", 1)], { ...TASK, status: "failed" }, {}, "failure");
    const events = mockCaptureMemory.mock.calls[0][3];
    expect(events[events.length - 1]).toMatchObject({
      event_type: "task_failure",
      content: "Ship feature",
    });
  });

  it("no log: getAgentLogs -> [] captures exactly the anchor, warns, never throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(runTrigger({}, [])).resolves.toBeUndefined();
    const events = mockCaptureMemory.mock.calls[0][3];
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe("task_completion");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("executorSessionCaptureEnabled: false -> anchor only, no transcript (and no log read)", async () => {
    const getAgentLogs = vi.fn(async () => TEN);
    await runTrigger({ executorSessionCaptureEnabled: false }, TEN, TASK, { getAgentLogs });
    const events = mockCaptureMemory.mock.calls[0][3];
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe("task_completion");
    expect(getAgentLogs).not.toHaveBeenCalled();
  });

  it("executorSessionCaptureIncludeStatus: true -> status events present in log order", async () => {
    const entries = [
      entry("text", "work", 1),
      entry("status", "Step 1 done", 2),
      entry("tool", "read", 3),
      entry("status", "Step 2 done", 4),
    ];
    await runTrigger({ executorSessionCaptureIncludeStatus: true }, entries);
    const events = mockCaptureMemory.mock.calls[0][3];
    expect(events.map((e) => e.event_type)).toEqual([
      "assistant_message",
      "status",
      "tool_use",
      "status",
      "task_completion",
    ]);
    const statusEvents = events.filter((e) => e.event_type === "status");
    expect(statusEvents.map((e) => e.content)).toEqual(["Step 1 done", "Step 2 done"]);
  });

  it("max-events cap keeps the MOST RECENT N transcript events (tail) + anchor", async () => {
    await runTrigger({ executorSessionCaptureMaxEvents: 5 }, TEN);
    const events = mockCaptureMemory.mock.calls[0][3];
    expect(events).toHaveLength(6); // 5 transcript (tail) + 1 anchor
    // The tail is entries 6..10, identified by the timestamp each one was written with.
    expect(events.slice(0, 5).map((e) => e.created_at)).toEqual([
      "2026-08-19T04:00:06.000Z",
      "2026-08-19T04:00:07.000Z",
      "2026-08-19T04:00:08.000Z",
      "2026-08-19T04:00:09.000Z",
      "2026-08-19T04:00:10.000Z",
    ]);
    expect(events[5].event_type).toBe("task_completion");
  });

  it("shared gate: capture fires at most once across the complete + terminal-failure seams", async () => {
    // The completion seam (signalTaskComplete) and the terminal-failure seam
    // (run-implementation finally → signalTaskTerminalFailed) share ONE
    // capturedMemoryTaskIds Set — the spec's at-most-once guarantee across
    // seams lives here, in the trigger, not in either caller.
    const capturedMemoryTaskIds = new Set<string>();
    const store = {
      getSettings: async () => ({ memoryEnabled: true, memoryBackendType: "stash" }),
      getSecretsStore: async () => ({ revealSecret: async () => ({ key: "stash-api-key", plaintextValue: "k" }) }),
      getAgentLogs: async () => [entry("text", "working...", 1)],
    } as any;
    const deps = { store, capturedMemoryTaskIds, rootDir: "/home/schindler/git/proj-alpha" };

    // Completion seam fires first (anchor kind "completion")...
    await triggerTaskMemoryCapture(deps, TASK, "completion");
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);

    // ...then the terminal-failure seam fires on the same task — the shared
    // gate must suppress the second capture.
    await triggerTaskMemoryCapture(deps, { ...TASK, status: "failed" }, "failure");
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    const first = mockCaptureMemory.mock.calls[0][3];
    expect(first[first.length - 1].event_type).toBe("task_completion");

    // Reverse order: a failure captured first is not re-captured on completion.
    mockCaptureMemory.mockClear();
    const reverseDeps = { store, capturedMemoryTaskIds: new Set<string>(), rootDir: "/home/schindler/git/proj-alpha" };
    await triggerTaskMemoryCapture(reverseDeps, { ...TASK, status: "failed" }, "failure");
    await triggerTaskMemoryCapture(reverseDeps, TASK, "completion");
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    const second = mockCaptureMemory.mock.calls[0][3];
    expect(second[second.length - 1].event_type).toBe("task_failure");
  });

  it("does nothing when memory is disabled", async () => {
    await triggerTaskMemoryCapture(
      {
        store: { getSettings: async () => ({ memoryEnabled: false }) } as any,
        capturedMemoryTaskIds: new Set<string>(),
        rootDir: "/proj",
      },
      TASK,
    );
    expect(mockCaptureMemory).not.toHaveBeenCalled();
  });

  it("does nothing for a non-stash backend (no capture, no secret read)", async () => {
    const getSecretsStore = vi.fn(async () => ({
      revealSecret: async () => ({ key: "stash-api-key", plaintextValue: "k" }),
    }));
    await runTrigger({}, TEN, TASK, {
      getSettings: async () => ({ memoryEnabled: true, memoryBackendType: "qmd" }),
      getSecretsStore,
    });
    expect(mockCaptureMemory).not.toHaveBeenCalled();
    expect(getSecretsStore).not.toHaveBeenCalled();
  });
});

/*
FNXC:StashSessionCapture 2026-08-19-06:55:
(RUFU-122 Step 4) Facade-level coverage for the GRAPH terminal-failure capture
seam (spec Step 4): the handleGraphFailure facade re-reads the task after
handleGraphFailureImpl resolves and, when the fresh row is terminally failed,
fires the same shared trigger the completion and in-run-failure seams use.
handleGraphFailureImpl is stubbed (its parking behavior is tested elsewhere);
the real triggerTaskMemoryCapture runs against the captureMemory spy so the
assertions are on the actual captured events, not on the seam call itself.
*/
describe("handleGraphFailure facade terminal-failure seam (RUFU-122)", () => {
  // Concrete host for the abstract facade chain; only the one abstract method
  // (getActiveWorktreePaths) needs a body — the capture paths never touch it.
  class TestGraphFacades extends TaskExecutorGraphFacades {
    protected getActiveWorktreePaths(_taskId: string): string[] { return []; }
    handleGraphFailureForTest(task: any, result: any) { return this.handleGraphFailure(task, result); }
  }

  function makeFacade(store: any): { facade: TestGraphFacades; capturedMemoryTaskIds: Set<string> } {
    const facade = new TestGraphFacades() as any;
    facade.store = store;
    facade.rootDir = "/home/schindler/git/proj-alpha";
    return { facade, capturedMemoryTaskIds: facade.capturedMemoryTaskIds };
  }

  const captureStoreExtras = {
    getSettings: async () => ({ memoryEnabled: true, memoryBackendType: "stash" }),
    getSecretsStore: async () => ({
      revealSecret: async () => ({ key: "stash-api-key", plaintextValue: "k" }),
    }),
    getAgentLogs: async () => [entry("text", "working...", 1)],
  };

  beforeEach(() => {
    mockHandleGraphFailureImpl.mockReset();
    mockHandleGraphFailureImpl.mockResolvedValue(undefined);
    mockCaptureMemory.mockReset();
    mockCaptureMemory.mockResolvedValue({ ok: true, inserted: 1, deduped: 0 });
  });

  it("fires the shared capture exactly once for a fresh failed task; a later completion seam is suppressed", async () => {
    const FAILED = { ...TASK, status: "failed" };
    const store = { getTask: async () => FAILED, ...captureStoreExtras } as any;
    const { facade, capturedMemoryTaskIds } = makeFacade(store);

    const result = await facade.handleGraphFailureForTest(FAILED, undefined);
    expect(result).toBeUndefined();
    expect(mockHandleGraphFailureImpl).toHaveBeenCalledTimes(1);
    // The facade fires the trigger fire-and-forget (never blocks the graph-failure
    // outcome), so the captureMemory write lands a few microtasks later — wait for it.
    await vi.waitFor(() => expect(mockCaptureMemory).toHaveBeenCalledTimes(1));
    expect(mockCaptureMemory.mock.calls[0][2]).toBe("fusion-task-FN-99");
    const events = mockCaptureMemory.mock.calls[0][3];
    expect(events[events.length - 1]).toMatchObject({
      event_type: "task_failure",
      content: "Ship feature",
    });

    // The completion seam fires for the same task id on the SAME gate set the
    // facade's deps bag read from the host — the shared gate suppresses it.
    await triggerTaskMemoryCapture(
      { store, capturedMemoryTaskIds, rootDir: "/home/schindler/git/proj-alpha" },
      TASK,
      "completion",
    );
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
  });

  it("does not fire capture when the fresh task is not terminally failed", async () => {
    const PAUSED = { ...TASK, status: "paused" };
    const store = { getTask: async () => PAUSED, ...captureStoreExtras } as any;
    const { facade } = makeFacade(store);

    await facade.handleGraphFailureForTest(PAUSED, undefined);
    expect(mockHandleGraphFailureImpl).toHaveBeenCalledTimes(1);
    expect(mockCaptureMemory).not.toHaveBeenCalled();
  });

  it("never alters the graph-failure outcome when the capture read throws", async () => {
    const FAILED = { ...TASK, status: "failed" };
    const store = {
      getTask: async () => { throw new Error("store down"); },
      ...captureStoreExtras,
    } as any;
    const { facade } = makeFacade(store);
    mockHandleGraphFailureImpl.mockResolvedValue("impl-sentinel");

    const result = await facade.handleGraphFailureForTest(FAILED, undefined);
    expect(result).toBe("impl-sentinel");
    expect(mockCaptureMemory).not.toHaveBeenCalled();
  });
});

/*
FNXC:MemoryCaptureCursor 2026-11-24-18:15 (RUFU-978):
Regression suite for the durable per-task capture cursor.

The axis these cases exist on is the PROCESS boundary. Every capture test above runs in one
process with one `capturedMemoryTaskIds` Set, which is precisely the shape that could never
observe the defect: the in-memory Set hides the duplicate, and a restart is what empties it. So
each case here builds a store that persists the cursor the way the task row does - a closure
holding `sourceMetadata`, `getTask` handing it back, and `updateTask` applying a KEY-LEVEL merge
like `packages/core/src/task-store/task-update.ts` does - and each simulated engine restart is a
FRESH Set over that same durable row.

Both directions of the contract are asserted, because one alone passes on a trivial
implementation: a cursor that only ever skips proves restart-resistance by LOSING the tail, while
a cursor that only ever re-sends proves continuation by DUPLICATING the head. No timers, no
network, no polling - the fake store is synchronous in-memory state.
*/
describe("durable capture cursor across restarts (RUFU-978)", () => {
  const md5 = (value: string) => createHash("md5").update(value).digest("hex");
  /** The stored identity AC1 counts: (session_id, event_type, created_at, md5(content)). */
  const identityOf = (sessionId: string, event: any): string =>
    [sessionId, event.event_type, event.created_at ?? "", md5(String(event.content ?? ""))].join("|");

  // Alternating text/tool so no two text entries glue: 10 entries produce 10 events, all with
  // distinct content, so a re-upload is a duplicate IDENTITY and not merely a second call.
  const ALT10 = Array.from({ length: 10 }, (_, i) =>
    i % 2 === 0 ? entry("text", `say ${i + 1}`, i + 1) : entry("tool", `tool ${i + 1}`, i + 1),
  );

  function durableStore(opts: {
    log: AgentLogEntry[];
    sourceMetadata?: Record<string, unknown>;
    settings?: Record<string, unknown>;
  }) {
    const row: { sourceMetadata?: Record<string, unknown> } = { sourceMetadata: opts.sourceMetadata };
    const updateTask = vi.fn(async (_id: string, updates: { sourceMetadataPatch?: Record<string, unknown> | null }) => {
      // Mirrors task-update.ts: a patch merges at KEY level and never replaces the object, so an
      // unrelated provenance key on the row survives every cursor write.
      if (updates.sourceMetadataPatch === null) row.sourceMetadata = undefined;
      else if (updates.sourceMetadataPatch !== undefined) {
        row.sourceMetadata = { ...(row.sourceMetadata ?? {}), ...updates.sourceMetadataPatch };
      }
      return { id: TASK.id, sourceMetadata: row.sourceMetadata } as any;
    });
    const store: any = {
      getSettings: async () => ({ memoryEnabled: true, memoryBackendType: "stash", ...(opts.settings ?? {}) }),
      getSecretsStore: async () => ({
        revealSecret: async () => ({ key: "stash-api-key", plaintextValue: "k" }),
      }),
      getAgentLogs: async () => opts.log,
      getTask: async () => ({ id: TASK.id, title: TASK.title, status: "done", sourceMetadata: row.sourceMetadata }),
      updateTask,
    };
    return {
      store,
      updateTask,
      /** The raw stored value, for asserting what was WRITTEN, not what a reader infers. */
      raw: () => row.sourceMetadata?.[MEMORY_CAPTURE_CURSOR_METADATA_KEY],
      /** The normalized read: the position the next capture in a new process would see. */
      cursor: () => readMemoryCaptureCursor(row.sourceMetadata),
      /** Seeds an unrelated provenance key so a wholesale write would be visible. */
      seedForeignKey: () => {
        row.sourceMetadata = { ...(row.sourceMetadata ?? {}), duplicateOfTaskIds: ["RUFU-000"] };
      },
      foreignKeySurvived: () => row.sourceMetadata?.duplicateOfTaskIds,
    };
  }

  /** One simulated engine process: a fresh in-memory Set over the same durable row. */
  const engineProcess = (store: any) => ({
    store,
    capturedMemoryTaskIds: new Set<string>(),
    rootDir: "/home/schindler/git/proj-alpha",
  });

  const cursorAt = (
    positions: number,
    anchorKind: "completion" | "failure" | null,
  ): Record<string, unknown> => ({
    [MEMORY_CAPTURE_CURSOR_METADATA_KEY]: { entries: positions, anchorKind, at: "2026-11-24T18:15:00.000Z" },
  });

  const uploadedEvents = () => mockCaptureMemory.mock.calls.map((call) => call[3] as any[]);

  beforeEach(() => {
    mockCaptureMemory.mockReset();
    mockCaptureMemory.mockResolvedValue({ ok: true, inserted: 1, deduped: 0 });
  });

  it("AC1 and the symptom repro: three restarts over an unchanged log leave exactly one copy of every identity", async () => {
    // The exact reproduction from the card: round 1 captures, rounds 2 and 3 are what a process
    // restart looks like (fresh Set, same row, same unchanged log). On the pre-fix code every
    // round re-uploaded the whole transcript plus a second and third terminal anchor.
    const s = durableStore({ log: ALT10 });

    for (let round = 0; round < 3; round += 1) {
      await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");
    }

    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    const identities = uploadedEvents()
      .flat()
      .map((event) => identityOf("fusion-task-FN-99", event));
    expect(identities).toHaveLength(11); // 10 transcript + 1 anchor, uploaded once in total
    expect(new Set(identities).size).toBe(identities.length);
    expect(s.cursor()).toMatchObject({ entries: 10, anchorKind: "completion" });
  });

  it("AC3 second direction: a capture after new log lines sends only what is past the cursor", async () => {
    const log: AgentLogEntry[] = [entry("tool", "a", 1), entry("tool", "b", 2), entry("tool", "c", 3)];
    const s = durableStore({ log });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);

    // The shape the in-memory mark used to swallow: lines 4 and 5 exist now, and they are the
    // only transcript content that may go out.
    log.push(entry("tool", "d", 4), entry("tool", "e", 5));
    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    expect(mockCaptureMemory).toHaveBeenCalledTimes(2);
    const events = uploadedEvents()[1];
    expect(events).toHaveLength(3); // 2 new transcript events + the anchor
    // Which entries they are is answered by their own event times, not by a sent line number.
    expect(events.slice(0, 2).map((e) => e.created_at)).toEqual([
      "2026-08-19T04:00:04.000Z",
      "2026-08-19T04:00:05.000Z",
    ]);
    expect(events[0].content).toBe("d");
    expect(events[1].content).toBe("e");
    expect(events[2].event_type).toBe("task_completion");
    expect(s.cursor()).toMatchObject({ entries: 5, anchorKind: "completion" });
  });

  it("AC2 no rewind: a log shorter than the cursor sends nothing and does not lower the position", async () => {
    // pruneAgentLogFiles rewrites agent-log.jsonl, so entry indices are not a durable identity and
    // the array is not monotonic in length. Rewinding here would re-upload the surviving tail.
    const s = durableStore({
      log: [entry("tool", "a", 1), entry("tool", "b", 2), entry("tool", "c", 3)],
      sourceMetadata: cursorAt(6, "completion"),
    });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    expect(mockCaptureMemory).not.toHaveBeenCalled();
    expect(s.updateTask).not.toHaveBeenCalled();
    expect(s.cursor()).toMatchObject({ entries: 6, anchorKind: "completion" });
  });

  it("a stale in-scope row cannot undo the position the live row reports", async () => {
    // signalTaskComplete fires after the row is cleared but hands over the EARLIER object, which
    // carries no cursor at all. The merge takes the higher position, so the stale half is inert.
    const s = durableStore({
      log: [entry("tool", "a", 1), entry("tool", "b", 2), entry("tool", "c", 3)],
      sourceMetadata: cursorAt(2, null),
    });

    await triggerTaskMemoryCapture(
      engineProcess(s.store),
      { id: TASK.id, title: TASK.title, status: "done" },
      "completion",
    );

    const events = uploadedEvents()[0];
    expect(events).toHaveLength(2); // only line 3 plus the anchor
    expect(events[0]).toMatchObject({ event_type: "tool_use", content: "c" });
    expect(s.cursor()).toMatchObject({ entries: 3, anchorKind: "completion" });
  });

  it("partial upload honesty: only the confirmed leading prefix advances, and no anchor is recorded", async () => {
    // MemoryCaptureResult.ok === false means a leading prefix of 100-event chunks landed and the
    // loop stopped. The anchor is the final event of the final chunk, so it is NOT proven stored.
    mockCaptureMemory.mockResolvedValue({ ok: false, inserted: 1, deduped: 0 });
    const s = durableStore({ log: [entry("tool", "a", 1), entry("tool", "b", 2), entry("tool", "c", 3)] });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    expect(s.cursor()).toMatchObject({ entries: 1, anchorKind: null });
    expect(s.raw()).toMatchObject({ anchorKind: null });
  });

  it("event-boundary exactness: a glued text run moves the cursor to the whole run, never to 1", async () => {
    // Three text entries are ONE assistant_message. A cursor of 1 would leave entries 2-3 in a
    // half-sent run that no later capture could reconstruct (created_at comes from entry 1).
    const s = durableStore({ log: [entry("text", "Hello ", 1), entry("text", "world", 2), entry("text", "!", 3)] });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");
    expect(s.cursor().entries).toBe(3);

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
  });

  it("gates that upload nothing write nothing: memory disabled and a non-Stash backend never touch the row", async () => {
    const disabled = durableStore({ log: ALT10, settings: { memoryEnabled: false } });
    await expect(triggerTaskMemoryCapture(engineProcess(disabled.store), TASK, "completion")).resolves.toBeUndefined();
    expect(mockCaptureMemory).not.toHaveBeenCalled();
    expect(disabled.updateTask).not.toHaveBeenCalled();

    const qmd = durableStore({ log: ALT10, settings: { memoryBackendType: "qmd" } });
    await expect(triggerTaskMemoryCapture(engineProcess(qmd.store), TASK, "completion")).resolves.toBeUndefined();
    expect(mockCaptureMemory).not.toHaveBeenCalled();
    expect(qmd.updateTask).not.toHaveBeenCalled();
  });

  it("the cursor rides a key-level patch and leaves the other sourceMetadata keys alone", async () => {
    // A wholesale sourceMetadata write would orphan duplicateOfTaskIds, which task-update.ts
    // merges key-by-key precisely to prevent. This is the assertion that would catch one.
    const s = durableStore({ log: [entry("tool", "a", 1)] });
    s.seedForeignKey();

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    expect(s.cursor()).toMatchObject({ entries: 1, anchorKind: "completion" });
    expect(s.foreignKeySurvived()).toEqual(["RUFU-000"]);
    expect(s.updateTask.mock.calls[0][1]).toEqual({
      sourceMetadataPatch: { [MEMORY_CAPTURE_CURSOR_METADATA_KEY]: expect.objectContaining({ entries: 1 }) },
    });
  });

  it("a degraded store with no getTask and no updateTask still captures once and never throws", async () => {
    // Every pre-existing capture mock in the suite is this three-method shape; the cursor must be
    // optional calls so those stores keep working exactly as before.
    const store = {
      getSettings: async () => ({ memoryEnabled: true, memoryBackendType: "stash" }),
      getSecretsStore: async () => ({ revealSecret: async () => ({ key: "stash-api-key", plaintextValue: "k" }) }),
      getAgentLogs: async () => [entry("tool", "a", 1)],
    } as any;

    await expect(triggerTaskMemoryCapture(engineProcess(store), TASK, "completion")).resolves.toBeUndefined();
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    expect(store.updateTask).toBeUndefined();
  });

  it("a throwing getTask degrades the position read and still uploads", async () => {
    const s = durableStore({ log: [entry("tool", "a", 1)] });
    s.store.getTask = async () => {
      throw new Error("store down");
    };

    await expect(triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion")).resolves.toBeUndefined();
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    expect(s.cursor()).toMatchObject({ entries: 1, anchorKind: "completion" });
  });

  it("tail cap plus cursor: the dropped prefix counts as covered, so the position reaches the end", async () => {
    const s = durableStore({ log: ALT10, settings: { executorSessionCaptureMaxEvents: 5 } });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    const events = uploadedEvents()[0];
    expect(events).toHaveLength(6); // 5 kept transcript events + anchor
    expect(events.slice(0, 5).map((e) => e.created_at)).toEqual([
      "2026-08-19T04:00:06.000Z",
      "2026-08-19T04:00:07.000Z",
      "2026-08-19T04:00:08.000Z",
      "2026-08-19T04:00:09.000Z",
      "2026-08-19T04:00:10.000Z",
    ]);
    // Lines 1..5 were deliberately not sent, but they are past-the-cursor content the operator's
    // cap retired; the position covers them so no later capture re-offers them.
    expect(s.cursor().entries).toBe(10);
  });

  it("executorSessionCaptureEnabled false moves no transcript position but still records the anchor", async () => {
    const s = durableStore({ log: ALT10, settings: { executorSessionCaptureEnabled: false } });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");
    expect(uploadedEvents()[0]).toHaveLength(1);
    expect(s.cursor()).toMatchObject({ entries: 0, anchorKind: "completion" });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");
    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
  });

  it("executorSessionCaptureIncludeStatus true lets status entries participate in the covered walk", async () => {
    const s = durableStore({
      log: [entry("text", "work", 1), entry("status", "Step 1 done", 2), entry("tool", "read", 3)],
      settings: { executorSessionCaptureIncludeStatus: true },
    });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    expect(uploadedEvents()[0].map((e) => e.event_type)).toEqual([
      "assistant_message",
      "status",
      "tool_use",
      "task_completion",
    ]);
    expect(s.cursor().entries).toBe(3);
  });

  it("a malformed stored cursor degrades to a first capture instead of being trusted", async () => {
    // A position of "10" (a string) or an unknown anchor kind can only come from a foreign or
    // hand-edited row. Trusting either would skip real content, so both read as "nothing stored".
    const s = durableStore({
      log: ALT10,
      sourceMetadata: {
        [MEMORY_CAPTURE_CURSOR_METADATA_KEY]: { entries: "10", anchorKind: "bogus", at: 12345 },
      },
    });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    expect(uploadedEvents()[0]).toHaveLength(11); // whole transcript + anchor, position read as 0
    expect(s.cursor()).toMatchObject({ entries: 10, anchorKind: "completion" });
    expect(s.raw()).toMatchObject({ entries: 10, anchorKind: "completion" });
    expect(typeof (s.raw() as any).at).toBe("string");
  });
});
