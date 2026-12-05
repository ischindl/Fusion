/**
 * FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361):
 * Regression suite for AC3 (close a task's Stash session with `session_end`) and AC4 (the metadata
 * key set a capture sends), plus the AC2 rule those two must not disturb.
 *
 * The defect these cases answer: Fusion closed none of its Stash sessions. It sent
 * `task_completion` / `task_failure`, which Stash does not read as a close, so 732 of 732
 * `fusion-task-*` sessions were open on the founder instance — and every event carried five
 * metadata keys no reader consumed, while the two Stash DOES read (`cwd`, `client`) were absent,
 * which is why `sessions.cwd` was NULL on all 732.
 *
 * The shape these cases are built on is the same one RUFU-978 needed and for the same reason: the
 * durable position record is the thing under test, so the fake store persists `sourceMetadata` the
 * way the task row does (key-level merge, like `task-update.ts`) and each simulated engine process
 * is a fresh closure over that same row. `captureMemory` is spied at the @fusion/core seam, so no
 * request is ever attempted. No timers, no polling, no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentLogEntry } from "@fusion/core";
import { STASH_SESSION_END_EVENT_TYPE } from "@fusion/core";

const { mockCaptureMemory } = vi.hoisted(() => ({ mockCaptureMemory: vi.fn() }));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  captureMemory: mockCaptureMemory,
}));

import {
  triggerTaskMemoryCapture,
  triggerTaskMemorySessionClose,
} from "../executor/memory-capture.js";
import {
  MEMORY_CAPTURE_CURSOR_METADATA_KEY,
  readMemoryCaptureCursor,
  mergeMemoryCaptureCursor,
} from "../executor/memory-capture-cursor.js";

const TASK = { id: "FN-99", title: "Ship feature", status: null } as any;

function entry(type: AgentLogEntry["type"], text: string, i: number): AgentLogEntry {
  return {
    timestamp: `2026-12-05T10:0${Math.min(i, 9)}:00.000Z`,
    taskId: "FN-99",
    text,
    type,
  };
}

/** Alternating text/tool: no two text entries are adjacent, so N entries produce N events. */
const ALT6 = Array.from({ length: 6 }, (_, i) =>
  i % 2 === 0 ? entry("text", `say ${i + 1}`, i + 1) : entry("tool", `tool ${i + 1}`, i + 1),
);

/**
 * The durable row. `updateTask` merges the cursor at KEY level exactly as `task-update.ts` does,
 * so a test can tell "the position was advanced" from "the position record was replaced".
 */
function durableStore(opts: {
  log: AgentLogEntry[];
  sourceMetadata?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  result?: { ok: boolean; inserted: number; deduped: number };
}) {
  const row: { sourceMetadata?: Record<string, unknown> } = { sourceMetadata: opts.sourceMetadata };
  const updateTask = vi.fn(async (_id: string, updates: { sourceMetadataPatch?: Record<string, unknown> }) => {
    if (updates.sourceMetadataPatch) {
      row.sourceMetadata = { ...(row.sourceMetadata ?? {}), ...updates.sourceMetadataPatch };
    }
    return { id: TASK.id } as any;
  });
  const store: any = {
    getSettings: async () => ({ memoryEnabled: true, memoryBackendType: "stash", ...(opts.settings ?? {}) }),
    getSecretsStore: async () => ({
      revealSecret: async () => ({ key: "stash-api-key", plaintextValue: "k" }),
    }),
    getAgentLogs: async () => opts.log,
    getTask: async () => ({ id: TASK.id, title: TASK.title, status: null, sourceMetadata: row.sourceMetadata }),
    updateTask,
    getProjectId: () => "proj_1",
  };
  return {
    store,
    updateTask,
    raw: () => row.sourceMetadata?.[MEMORY_CAPTURE_CURSOR_METADATA_KEY],
    cursor: () => readMemoryCaptureCursor(row.sourceMetadata),
    seedStoredPass: (patch: Record<string, unknown>) => {
      row.sourceMetadata = { ...(row.sourceMetadata ?? {}), ...patch };
    },
  };
}

/** One engine process: `capturedMemoryTaskIds` is per-process, the durable row is not. */
const engineProcess = (store: any) => ({
  store,
  capturedMemoryTaskIds: new Set<string>(),
  rootDir: "/repos/proj-alpha",
});

const closeDeps = (store: any) => ({ store, rootDir: "/repos/proj-alpha" });

const uploaded = () =>
  mockCaptureMemory.mock.calls.map((call) => ({
    sessionId: call[2] as string,
    events: call[3] as any[],
    meta: call[4] as Record<string, unknown>,
  }));

/*
FNXC:StashSessionClose 2026-12-05-17:55 (RUFU-1361):
Stash's dedup identity for a stored event is `session_id + event_type + created_at + md5(content)`.
Every case here uploads into one session, so the session id is constant and the three remaining
columns are what a duplicate would have to repeat. Asserting on this tuple rather than on an event
count is what makes "we stopped re-uploading" a measured claim: a count stays green while a
re-pushed event carries a fresh `created_at`, which is precisely the failure AC2 forbids.
*/
const uniqueIdentities = (events: any[]): string[] =>
  [...new Set(events.map((e) => `${e.event_type}|${e.created_at ?? ""}|${e.content}`))];

const storedCursorAt = (
  entries: number,
  anchorKind: "completion" | "failure" | null,
  sessionEnd = false,
): Record<string, unknown> => ({
  [MEMORY_CAPTURE_CURSOR_METADATA_KEY]: {
    entries,
    anchorKind,
    sessionEnd,
    at: "2026-12-05T10:00:00.000Z",
  },
});

beforeEach(() => {
  mockCaptureMemory.mockReset();
  mockCaptureMemory.mockResolvedValue({ ok: true, inserted: 1, deduped: 0 });
});

describe("AC3: a completed workflow closes the task's Stash session", () => {
  it("sends session_end as the last event of the fusion-task session", async () => {
    // The transcript and anchor were already stored by the completion seam, so this pass owes
    // exactly one thing: the close Stash reads.
    const s = durableStore({ log: ALT6, sourceMetadata: storedCursorAt(6, "completion") });

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);

    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    const [call] = uploaded();
    expect(call.sessionId).toBe("fusion-task-FN-99");
    expect(call.events).toHaveLength(1);
    expect(call.events[0]).toMatchObject({ event_type: "session_end" });
    expect(call.events[0].content).toBe("session_end: fusion-task-FN-99");
    // The event type is the core constant, which is Stash's CLOSE_EVENT_TYPE — one spelling.
    expect(STASH_SESSION_END_EVENT_TYPE).toBe("session_end");
    expect(s.cursor()).toMatchObject({ entries: 6, anchorKind: "completion", sessionEnd: true });
  });

  it("sends the transcript tail in front of the close, and nothing already stored", async () => {
    // The honest shape: the execute node's capture stored 2 entries, then review remediation
    // appended more. The close pass ships what is past the position, then closes.
    const log = [...ALT6];
    const s = durableStore({ log, sourceMetadata: storedCursorAt(2, "completion") });

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);

    const [call] = uploaded();
    /*
    FNXC:StashSessionClose 2026-12-05-17:55 (RUFU-1361):
    The order is read off the FIXTURE, not off the implementation: ALT6 alternates text/tool
    starting with text, so the four entries past the stored position (2,3,4,5) map to
    assistant_message/tool_use/assistant_message/tool_use, and the close is the ONE event appended
    after them. `session_end` is last because it is the statement that the session is finished —
    an event after it would be content offered to a closed session.
    */
    expect(call.events.map((e) => e.event_type)).toEqual([
      "assistant_message",
      "tool_use",
      "assistant_message",
      "tool_use",
      "session_end",
    ]);
    // AC2: every transcript event keeps its own entry time. `created_at` is a dedup identity
    // column on the Stash side; a send-time here would mint a fresh identity per copy.
    expect(call.events.slice(0, 4).map((e) => e.created_at)).toEqual(
      log.slice(2).map((e) => e.timestamp),
    );
    // AC1 within one batch: no event identity is offered twice.
    expect(uniqueIdentities(call.events)).toHaveLength(5);
    expect(s.cursor()).toMatchObject({ entries: 6, sessionEnd: true });
  });

  it("carries no terminal anchor: the close is not a second task_completion", async () => {
    const s = durableStore({ log: ALT6 });

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);

    const [call] = uploaded();
    expect(call.events.map((e) => e.event_type)).not.toContain("task_completion");
    expect(call.events.map((e) => e.event_type)).not.toContain("task_failure");
    expect(call.events[call.events.length - 1].event_type).toBe("session_end");
    // An anchor this pass never sent stays unclaimed on the position record.
    expect(s.cursor().anchorKind).toBeNull();
  });

  it("idempotent across restarts: a second close pass uploads nothing", async () => {
    const s = durableStore({ log: ALT6 });

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);
    // A completed run in a later process, or a graph re-entry that completes again for the same
    // card: the durable flag, not a process-local mark, is what suppresses the duplicate.
    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);
    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);

    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    expect(s.cursor().sessionEnd).toBe(true);
  });

  it("a close the backend did not confirm is re-offered, never recorded as stored", async () => {
    // ok:false must not spend the close: a session left open forever is the defect this card
    // removes, so an unconfirmed close has to stay owed.
    const s = durableStore({ log: ALT6, result: { ok: false, inserted: 0, deduped: 0 } });
    mockCaptureMemory.mockResolvedValue({ ok: false, inserted: 0, deduped: 0 });

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);
    expect(s.cursor().sessionEnd).toBe(false);

    mockCaptureMemory.mockResolvedValue({ ok: true, inserted: 1, deduped: 0 });
    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);
    expect(mockCaptureMemory).toHaveBeenCalledTimes(2);
    expect(s.cursor().sessionEnd).toBe(true);
  });

  it("an unreadable stored cursor re-offers the close instead of trusting a foreign value", async () => {
    // `sessionEnd: "yes"` is not a boolean: honouring it would leave the session open with no
    // retry, which is the unrecoverable direction of this pair.
    const s = durableStore({
      log: ALT6,
      sourceMetadata: {
        [MEMORY_CAPTURE_CURSOR_METADATA_KEY]: { entries: 6, anchorKind: "completion", sessionEnd: "yes" },
      },
    });

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);

    expect(mockCaptureMemory).toHaveBeenCalledTimes(1);
    expect(s.cursor()).toMatchObject({ entries: 6, sessionEnd: true });
  });

  it("memory disabled and a non-Stash backend close nothing and write nothing", async () => {
    const disabled = durableStore({ log: ALT6, settings: { memoryEnabled: false } });
    await expect(triggerTaskMemorySessionClose(closeDeps(disabled.store), TASK)).resolves.toBeUndefined();
    expect(mockCaptureMemory).not.toHaveBeenCalled();
    expect(disabled.updateTask).not.toHaveBeenCalled();

    const qmd = durableStore({ log: ALT6, settings: { memoryBackendType: "qmd" } });
    await expect(triggerTaskMemorySessionClose(closeDeps(qmd.store), TASK)).resolves.toBeUndefined();
    expect(mockCaptureMemory).not.toHaveBeenCalled();
    expect(qmd.updateTask).not.toHaveBeenCalled();
  });

  it("a throwing store cannot break the close seam", async () => {
    const store = {
      getSettings: async () => {
        throw new Error("store down");
      },
    } as any;
    await expect(triggerTaskMemorySessionClose(closeDeps(store), TASK)).resolves.toBeUndefined();
    expect(mockCaptureMemory).not.toHaveBeenCalled();
  });
});

/*
FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
AC4, stated as what the seam hands the backend. The per-event dead set was
`{ taskId, status, line, project, project_name }` on every transcript event AND on the anchor, and
the Stash sink then appended `task_id` (the same id, second spelling), a duplicate `session_id`, and
`project`/`project_name` a second time. Stash reads only `cwd`, `client`, `source`, `keywords`; the
session folder carries the project and the session id carries the task. What is asserted here is
therefore an empty per-event key set — the wire-level keys (`cwd`, `client`, `discriminator`) are
the sink's own contract and are covered in packages/core/src/memory/__tests__/memory-backend-stash.test.ts.
*/
describe("AC4: a capture sends no per-event metadata", () => {
  it("neither transcript events nor the terminal anchor carry metadata", async () => {
    const s = durableStore({ log: ALT6 });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    const [call] = uploaded();
    expect(call.events.length).toBeGreaterThan(1);
    expect(call.events.map((e) => e.metadata)).toEqual(new Array(call.events.length).fill(undefined));
    // Project identity still travels where folder resolution reads it.
    expect(call.meta).toMatchObject({ projectId: "proj_1", projectRoot: "/repos/proj-alpha" });
  });

  it("the close event carries no metadata either", async () => {
    const s = durableStore({ log: ALT6, sourceMetadata: storedCursorAt(6, "completion") });

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);

    expect(uploaded()[0].events[0].metadata).toBeUndefined();
  });
});

describe("the close does not disturb the transcript seam's own guarantees", () => {
  it("the completion seam still sends its anchor, and the position is shared", async () => {
    const s = durableStore({ log: ALT6 });

    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");
    /*
    FNXC:StashSessionClose 2026-12-05-17:55 (RUFU-1361):
    The completion seam's batch is the whole tail plus its own anchor and NOTHING else: the close
    belongs to the completed graph disposition, not to the hand-off to review, because remediation
    keeps appending to this transcript after the anchor. ALT6 yields six transcript events, so the
    anchor is the SEVENTH event and the last one — the position the pre-RUFU-1361 index assumed
    (5) predates the anchor ever being here and is exactly the kind of off-by-one that lets a
    dropped anchor pass unnoticed.
    */
    expect(uploaded()[0].events.map((e) => e.event_type)).toEqual([
      "assistant_message",
      "tool_use",
      "assistant_message",
      "tool_use",
      "assistant_message",
      "tool_use",
      "task_completion",
    ]);
    expect(uploaded()[0].events[6].event_type).toBe("task_completion");
    expect(uploaded()[0].events.map((e) => e.event_type)).not.toContain(STASH_SESSION_END_EVENT_TYPE);
    expect(s.cursor()).toMatchObject({ entries: 6, anchorKind: "completion", sessionEnd: false });

    // The close pass reads the position the completion seam wrote — it does not restart the log.
    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);
    expect(mockCaptureMemory).toHaveBeenCalledTimes(2);
    expect(uploaded()[1].events).toHaveLength(1);
    expect(uploaded()[1].events[0].event_type).toBe("session_end");
    expect(s.cursor()).toMatchObject({ entries: 6, anchorKind: "completion", sessionEnd: true });

    /*
    AC1 across BOTH passes, which is the shape that made the founder instance 5,06x: eight events
    left for this session in total and eight DISTINCT Stash identities. The tuple is Stash's own
    dedup key minus the session id, which is fixed here — `event_type + created_at + content`. The
    anchor and the close carry no `created_at` (the server stamps it, there being no original event
    time), so `?? ""` keeps them comparable rather than silently dropping them from the set.
    */
    const sent = uploaded().flatMap((call) => call.events);
    expect(sent).toHaveLength(8);
    expect(uniqueIdentities(sent)).toHaveLength(8);
  });

  it("the completion seam's in-flight gate cannot suppress a close", async () => {
    // The close runs AFTER the completion seam in the same process, and that seam always fills
    // capturedMemoryTaskIds. If the close consulted the same Set it would be refused on every
    // healthy run, which is the shape this case exists to keep impossible.
    const s = durableStore({ log: ALT6 });
    const shared = engineProcess(s.store);

    await triggerTaskMemoryCapture(shared, TASK, "completion");
    expect(shared.capturedMemoryTaskIds.has("FN-99")).toBe(true);

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);
    expect(mockCaptureMemory).toHaveBeenCalledTimes(2);
  });

  it("a completed close never lowers the position the transcript pass reached", async () => {
    const s = durableStore({ log: ALT6 });
    await triggerTaskMemoryCapture(engineProcess(s.store), TASK, "completion");

    await triggerTaskMemorySessionClose(closeDeps(s.store), TASK);

    expect(s.cursor().entries).toBe(6);
  });
});

describe("cursor reconciliation of the stored-close claim", () => {
  it("merge takes the close claim on an otherwise tied position", () => {
    const base = { entries: 4, anchorKind: "completion" as const, at: "2026-12-05T10:00:00.000Z" };
    const without = { ...base, sessionEnd: false };
    const withClose = { ...base, sessionEnd: true };

    expect(mergeMemoryCaptureCursor(without, withClose).sessionEnd).toBe(true);
    expect(mergeMemoryCaptureCursor(withClose, without).sessionEnd).toBe(true);
    // The higher position still wins outright: a newer position outranks the tie-break.
    expect(
      mergeMemoryCaptureCursor({ ...without, entries: 9 }, withClose).entries,
    ).toBe(9);
  });

  it("an absent sessionEnd on a legacy row reads as false", () => {
    // Rows written before RUFU-1361 carry no `sessionEnd` key at all. Reading that as true would
    // mean no existing session is ever closed after this deploys.
    expect(readMemoryCaptureCursor({ [MEMORY_CAPTURE_CURSOR_METADATA_KEY]: { entries: 3 } })).toMatchObject({
      entries: 3,
      sessionEnd: false,
    });
  });
});

/*
FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361):
Structural guard for WHERE the close is wired. Driving `executeWorkflowGraph` to a real
`completed` disposition needs the whole executor graph harness, and the invariant at stake is
placement, not behavior: closing at the completion anchor (the wrong seam) would close a session
whose transcript was still growing, because `signalTaskComplete` fires when the execute node hands
the card to review and remediation keeps appending. So this reads the call site's branch directly —
a code-construct guard, not a text-of-a-comment assertion.
*/
describe("the close is wired at the completed disposition only", () => {
  const source = readFileSync(
    resolve(__dirname, "../executor/execute-workflow-graph.ts"),
    "utf8",
  );
  const completedBranchStart = source.indexOf('} else if (result.disposition === "completed") {');
  const finallyStart = source.indexOf("    } finally {", completedBranchStart);

  it("the completed branch closes the session", () => {
    expect(completedBranchStart).toBeGreaterThan(-1);
    const completedBranch = source.slice(completedBranchStart, finallyStart);
    expect(completedBranch).toContain("triggerTaskMemorySessionClose(");
  });

  it("the failed branch and the graph-failure route do not", () => {
    const failedBranch = source.slice(
      source.indexOf('      if (result.disposition === "failed") {'),
      completedBranchStart,
    );
    expect(failedBranch).toContain("handleGraphFailure");
    expect(failedBranch).not.toContain("triggerTaskMemorySessionClose(");
  });
});
