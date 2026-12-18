/**
 * FNXC:TaskLogAppendProof 2026-12-17-15:50 (RUFU-817):
 * Hostile-seam unit suite for the log-append proof. The store here is a duck-typed double (the same
 * pattern `task-store-init-backlog.test.ts` uses for `initImpl`): `logEntryImpl` is exercised through a
 * fake TaskStore whose `withTaskLock` just runs the body, while the two side-table seams it rides are
 * mocked - `appendTaskLogEntries` resolves as a no-op and the hydration seam answers a merged view
 * WITHOUT the written entry. That is exactly the shape a lost write presents, and the contract under test
 * is the one FUSI-200 was filed on: a log append the persisted state cannot prove must REJECT with the
 * named not-persisted wording and must leave every success-side effect (mirror write, cache copy,
 * `task:updated`) unrun.
 *
 * FNXC:PostCommitReadHonesty 2026-12-18-05:40 (RUFU-1005):
 * The mocked seam is now the TOLERANT hydration (`hydrateTaskLogEntriesTolerant`), because the append's
 * History read runs after the INSERT committed and may no longer decide the append's outcome by throwing.
 * RUFU-817's contract keeps its exact meaning with one honest carve-out, and both halves are pinned here:
 * a read that SUCCEEDS and DISPROVES the append still rejects with the not-persisted wording (the
 * original three cases, re-pointed at the tolerant shape), while a read that FAILED proves nothing either
 * way - the append's INSERT resolved, so the degradation rides the returned Task and the command exits 0
 * (the fourth case). Re-pointing the mocks is the honest resolution: the old assertions encoded the
 * strict seam's throw-over-a-committed-write, which RUFU-1005 deliberately removed.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Task, TaskLogEntry } from "../types.js";
import type { TaskStore } from "../store.js";

const mocks = vi.hoisted(() => ({
  appendTaskLogEntries: vi.fn(),
  hydrateTaskLogEntriesTolerant: vi.fn(),
  readTaskRow: vi.fn(),
  resolveArchivedLanes: vi.fn(),
  recordRunAuditEventWithinTransaction: vi.fn(),
}));

vi.mock("../task-store/task-log-entries.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../task-store/task-log-entries.js")>()),
  appendTaskLogEntries: mocks.appendTaskLogEntries,
  hydrateTaskLogEntriesTolerant: mocks.hydrateTaskLogEntriesTolerant,
}));

vi.mock("../task-store/async/async-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../task-store/async/async-persistence.js")>()),
  readTaskRow: mocks.readTaskRow,
}));

vi.mock("../project-lane-vocabulary.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../project-lane-vocabulary.js")>()),
  resolveArchivedLanes: mocks.resolveArchivedLanes,
}));

vi.mock("../postgres/data-layer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../postgres/data-layer.js")>()),
  recordRunAuditEventWithinTransaction: mocks.recordRunAuditEventWithinTransaction,
}));

import { logEntryImpl, taskLogEntryProvesAppend } from "../task-store/audit-ops.js";
import { readTaskLogReadDegradation } from "../task-store/task-log-entries.js";

/** A live, non-sentinel row: the logEntry refusals must not fire for it. */
const LIVE_ROW = { id: "RUFU-817", column: "in-progress", deletedAt: null, log: [] };

function makeFakeStore() {
  const mirrorWrites: string[] = [];
  const emitted: unknown[] = [];
  const emittedLifecycle: unknown[] = [];
  const store = {
    asyncLayer: { db: { fake: true }, projectId: "unit-proj" },
    withTaskLock: async (_id: string, fn: () => Promise<unknown>) => fn(),
    pgRowToTaskRow: (row: unknown) => row,
    rowToTask: (row: Record<string, unknown>) => ({ id: String(row.id), log: [] }) as Task,
    writeTaskJsonFile: async (path: string) => {
      mirrorWrites.push(path);
    },
    taskDir: (id: string) => `/fake/tasks/${id}`,
    isWatching: false,
    taskCache: new Map<string, Task>(),
    emit: (_event: string, payload: unknown) => {
      emitted.push(payload);
    },
    emitTaskLifecycleEventSafely: (_event: string, payloads: unknown[]) => {
      emittedLifecycle.push(...payloads);
    },
    recordRunAuditEvent: vi.fn(async () => {}),
  };
  return { store: store as unknown as TaskStore, mirrorWrites, emitted, emittedLifecycle, recordRunAuditEvent: store.recordRunAuditEvent };
}

describe("logEntryImpl append proof (RUFU-817)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.appendTaskLogEntries.mockResolvedValue({ appendedCount: 1, trimmedCount: 0 });
    mocks.readTaskRow.mockResolvedValue({ ...LIVE_ROW });
    mocks.resolveArchivedLanes.mockResolvedValue(new Set(["archived"]));
  });

  it("rejects with the not-persisted wording when the hydrated view lacks the written entry", async () => {
    const fake = makeFakeStore();
    // The append "resolved" and the read SUCCEEDED, but the merged view cannot confirm it - the
    // lost-write shape. A disproven append still rejects (RUFU-817 keeps its meaning).
    mocks.hydrateTaskLogEntriesTolerant.mockResolvedValue({
      entries: [
        { timestamp: "2026-01-01T00:00:00.000Z", action: "Task created" },
      ],
      degradation: null,
    });

    await expect(logEntryImpl(fake.store, "RUFU-817", "an important note")).rejects.toThrow(/did not land/);

    // No success-side effect ran for an unproven append.
    expect(fake.mirrorWrites).toHaveLength(0);
    expect(fake.emitted).toHaveLength(0);
    expect(fake.emittedLifecycle).toHaveLength(0);
  });

  it("resolves and mirrors when the hydrated view proves the entry", async () => {
    const fake = makeFakeStore();
    // Capture the entry the append received and echo it back through hydration - the landed shape.
    mocks.appendTaskLogEntries.mockImplementation(async (input: { entries: TaskLogEntry[] }) => {
      mocks.hydrateTaskLogEntriesTolerant.mockResolvedValue({ entries: [...input.entries], degradation: null });
      return { appendedCount: 1, trimmedCount: 0 };
    });

    const task = await logEntryImpl(fake.store, "RUFU-817", "an important note");
    expect(task.log?.map((entry) => entry.action)).toContain("an important note");
    expect(fake.mirrorWrites).toHaveLength(1);
    expect(fake.emittedLifecycle).toHaveLength(1);
    expect(readTaskLogReadDegradation(task)).toBeNull();
  });

  /*
  FNXC:PostCommitReadHonesty 2026-12-18-05:40 (RUFU-1005):
  The carve-out RUFU-817's contract makes: a FAILED read proves nothing either way. The append's INSERT
  resolved, so the committed write is not laundered into a failure — the degradation rides the returned
  Task for the caller to name as a separate fact, and every success-side effect still runs.
  */
  it("degrades with a named classification instead of rejecting when the History read itself fails", async () => {
    const fake = makeFakeStore();
    mocks.hydrateTaskLogEntriesTolerant.mockResolvedValue({
      entries: [],
      degradation: { class: "relation-absent", sqlState: "42P01", table: "task_log_entries" },
    });

    const task = await logEntryImpl(fake.store, "RUFU-817", "an important note");
    expect(readTaskLogReadDegradation(task)?.class).toBe("relation-absent");
    expect(readTaskLogReadDegradation(task)?.sqlState).toBe("42P01");
    // The append committed, so the success-side effects still run — and no not-persisted row is written.
    expect(fake.mirrorWrites).toHaveLength(1);
    expect(fake.emittedLifecycle).toHaveLength(1);
    expect(fake.recordRunAuditEvent).not.toHaveBeenCalled();
  });

  /*
  FNXC:PostCommitReadHonesty 2026-12-18-07:00 (RUFU-1005):
  The boundary the degradation never crosses: only the post-commit SELECT degrades. A failing log
  INSERT still reaches its caller loud and un-degraded - a command whose write failed must never be
  able to report success.
  */
  it("keeps a failing log INSERT observable: the append rejection reaches the caller, un-degraded", async () => {
    const fake = makeFakeStore();
    mocks.appendTaskLogEntries.mockRejectedValue(new Error("insert exploded"));
    mocks.hydrateTaskLogEntriesTolerant.mockResolvedValue({ entries: [], degradation: null });

    await expect(logEntryImpl(fake.store, "RUFU-817", "an important note")).rejects.toThrow("insert exploded");
    // No success-side effect ran for a failed write.
    expect(fake.mirrorWrites).toHaveLength(0);
    expect(fake.emittedLifecycle).toHaveLength(0);
    expect(fake.recordRunAuditEvent).not.toHaveBeenCalled();
  });

  /*
  FNXC:TaskLogAppendProof 2026-12-17-17:00 (RUFU-817):
  Telemetry must not change the outcome. The bounded seam (FN-9177) absorbs absent, throwing,
  rejecting, and hanging sinks; the not-persisted throw and its wording are byte-identical in every
  case, and the one audit row it carries is ids/counts/fixed outcomes only - never entry text.
  */
  it("keeps the throw identical when the audit sink throws, and records one bounded row", async () => {
    const fake = makeFakeStore();
    mocks.hydrateTaskLogEntriesTolerant.mockResolvedValue({ entries: [], degradation: null });
    fake.recordRunAuditEvent.mockImplementation(() => { throw new Error("sink exploded"); });

    await expect(logEntryImpl(fake.store, "RUFU-817", "an important note"))
      .rejects.toThrow(/did not land/);

    expect(fake.recordRunAuditEvent).toHaveBeenCalledTimes(1);
    const event = fake.recordRunAuditEvent.mock.calls[0]![0] as Record<string, unknown>;
    expect(event.mutationType).toBe("task:log-append-not-persisted");
    expect(event.taskId).toBe("RUFU-817");
    expect(event.target).toBe("RUFU-817");
    expect(event.metadata).toEqual({ taskId: "RUFU-817", outcome: "not-persisted", hadRunContext: false });
    // Entry text never enters the row.
    expect(JSON.stringify(event)).not.toContain("an important note");
  });

  it("keeps the throw identical when the audit sink hangs", async () => {
    const fake = makeFakeStore();
    mocks.hydrateTaskLogEntriesTolerant.mockResolvedValue({ entries: [], degradation: null });
    fake.recordRunAuditEvent.mockImplementation(() => new Promise(() => {}));

    // A hanging sink is absorbed by the bounded seam (fire-and-forget); the rejection is unaffected.
    await expect(logEntryImpl(fake.store, "RUFU-817", "an important note"))
      .rejects.toThrow(/did not land/);
    expect(fake.recordRunAuditEvent).toHaveBeenCalledTimes(1);
  });
});

describe("taskLogEntryProvesAppend", () => {
  const written: TaskLogEntry = {
    timestamp: "2026-12-17T15:00:00.000Z",
    action: "a note",
    outcome: "done",
  };

  it("proves a present entry", () => {
    expect(taskLogEntryProvesAppend([written], written)).toBe(true);
  });

  it("refuses an absent entry", () => {
    expect(taskLogEntryProvesAppend([], written)).toBe(false);
    expect(taskLogEntryProvesAppend([{ timestamp: "2026-12-17T15:00:00.000Z", action: "other" }], written)).toBe(false);
  });

  it("refuses a non-array hydrated view (malformed-row contract proves nothing)", () => {
    expect(taskLogEntryProvesAppend(undefined, written)).toBe(false);
    expect(taskLogEntryProvesAppend(null, written)).toBe(false);
    expect(taskLogEntryProvesAppend({ not: "an array" } as unknown as TaskLogEntry[], written)).toBe(false);
  });

  it("refuses an identical action under an older timestamp (an earlier note is not this append)", () => {
    expect(taskLogEntryProvesAppend(
      [{ timestamp: "2026-12-17T14:00:00.000Z", action: "a note" }],
      written,
    )).toBe(false);
  });

  it("proves the append even when the stored outcome was truncated (outcome is never matched)", () => {
    // appendTaskLogEntries truncates the outcome, so the persisted entry can carry a different outcome
    // than the writer minted while the append still landed - timestamp + action is the whole identity.
    expect(taskLogEntryProvesAppend(
      [{ timestamp: "2026-12-17T15:00:00.000Z", action: "a note", outcome: "do" }],
      written,
    )).toBe(true);
  });
});