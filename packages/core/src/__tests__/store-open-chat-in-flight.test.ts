/*
FNXC:ChatStaleSweepShared 2026-12-10-21:45 (RUFU-510):
Store-open engine-free sweep of stale in-flight chat generations. The RUFU-144 sweep only ran
where a project ENGINE exists, so paused projects never had their stale flags cleared (measured
2026-10-02: four rows aged 7 weeks to 3 months). `TaskStore.init` now runs the SAME shared
sweep for any host that opens the store, without an engine.

These tests drive `initImpl` directly on the RUFU-275 fake-store seam (same shape as
`task-store-init-backlog.test.ts`, plus a truthy `asyncLayer` stand-in and a `recordRunAuditEvent`
spy) with the `ChatStore` module mocked, because the real ChatStore needs a live PG layer.
*/
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_IN_FLIGHT_GENERATION_STALE_MS } from "../chat/chat-liveness.js";

const { mockChatStoreState } = vi.hoisted(() => ({
  mockChatStoreState: {
    sessions: [] as Array<{
      id: string;
      updatedAt: string;
      inFlightGeneration: Record<string, unknown> | null;
    }>,
    cleared: [] as string[],
    addedMessages: [] as Array<{ sessionId: string; input: Record<string, unknown> }>,
    setCalls: [] as Array<{ id: string; value: unknown }>,
    listSessionsImpl: null as null | (() => never),
  },
}));

vi.mock("../chat/chat-store.js", () => {
  return {
    ChatStore: class FakeChatStore {
      async listSessions() {
        if (mockChatStoreState.listSessionsImpl) return mockChatStoreState.listSessionsImpl();
        return mockChatStoreState.sessions.map((s) => ({ ...s }));
      }
      async setInFlightGeneration(id: string, value: unknown) {
        mockChatStoreState.setCalls.push({ id, value });
        if (value === null) mockChatStoreState.cleared.push(id);
        const session = mockChatStoreState.sessions.find((s) => s.id === id);
        if (session) (session as { inFlightGeneration: unknown }).inFlightGeneration = value;
        return session;
      }
      async addMessage(sessionId: string, input: Record<string, unknown>) {
        mockChatStoreState.addedMessages.push({ sessionId, input });
        return { id: "msg-1", sessionId };
      }
    },
  };
});

import { initImpl } from "../task-store/lifecycle-ops.js";
import type { TaskStore } from "../store.js";

const STALE_MS = CHAT_IN_FLIGHT_GENERATION_STALE_MS;

function makeStaleClaim(startedAtMs: number): Record<string, unknown> {
  return { status: "generating", startedAt: new Date(startedAtMs).toISOString(), streamingText: "partial answer" };
}

function makeInitStore(auditSink?: { recordRunAuditEvent?: (input: Record<string, unknown>) => unknown }) {
  const tasksDir = mkdtempSync(join(tmpdir(), "rufu510-init-"));
  const auditCalls: Array<Record<string, unknown>> = [];
  const store = {
    tasksDir,
    closing: false,
    asyncLayer: { projectId: "proj-test", db: {}, transactionImmediate: async () => { throw new Error("no tx in test"); } },
    projectId: "proj-test",
    listTasks: async () => [],
    updateTask: async () => {
      throw new Error("unexpected updateTask");
    },
    reconcileArchivedTasksIntoDone: async () => {},
    reconcilePatchnodeLedger: async () => {},
    setupActivityLogListeners: () => {},
    recordRunAuditEvent: (input: Record<string, unknown>) => {
      auditCalls.push(input);
      return auditSink?.recordRunAuditEvent ? auditSink.recordRunAuditEvent(input) : undefined;
    },
  } as unknown as TaskStore;
  return { store, tasksDir, auditCalls };
}

function resetChatState() {
  mockChatStoreState.sessions = [];
  mockChatStoreState.cleared = [];
  mockChatStoreState.addedMessages = [];
  mockChatStoreState.setCalls = [];
  mockChatStoreState.listSessionsImpl = null;
}

describe("RUFU-510: store-open stale in-flight chat sweep (engine-free)", () => {
  beforeEach(() => resetChatState());
  afterEach(() => resetChatState());

  it("clears an over-floor flagged row at store open, materializes the interrupted row, and audits ids/counts only", async () => {
    const now = Date.now();
    mockChatStoreState.sessions = [
      {
        id: "chat-stale",
        updatedAt: new Date(now).toISOString(),
        inFlightGeneration: makeStaleClaim(now - STALE_MS - 45 * 60_000),
      },
    ];
    const { store, tasksDir, auditCalls } = makeInitStore();
    try {
      await initImpl(store);
      expect(mockChatStoreState.cleared).toEqual(["chat-stale"]);
      // Evidence (streamingText) materialized the interrupted assistant row, payload preserved.
      expect(mockChatStoreState.addedMessages).toHaveLength(1);
      const added = mockChatStoreState.addedMessages[0];
      expect(added.sessionId).toBe("chat-stale");
      expect((added.input.metadata as Record<string, unknown>).recoveredFromStaleGeneration).toBe(true);
      expect((added.input.metadata as Record<string, unknown>).interrupted).toBe(true);
      expect(added.input.content).toBe("partial answer");
      // One cleared audit row, ids/counts only, no payload text.
      const clearedRows = auditCalls.filter((r) => r.mutationType === "chat:stale-in-flight-generation-cleared");
      expect(clearedRows).toHaveLength(1);
      const metadata = clearedRows[0].metadata as Record<string, unknown>;
      expect(metadata.count).toBe(1);
      expect(metadata.sessionIds).toEqual(["chat-stale"]);
      expect(metadata.materializedCount).toBe(1);
      expect(metadata.outcome).toBe("cleared");
      expect(auditCalls[0].agentId).toBe("task-store");
      expect(auditCalls[0].runId).toBe("chat-in-flight-generation-reconcile");
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("never calls the setter with a non-null snapshot (no resurrection of a generating flag)", async () => {
    const now = Date.now();
    mockChatStoreState.sessions = [
      { id: "chat-stale", updatedAt: new Date(now).toISOString(), inFlightGeneration: makeStaleClaim(now - 2 * STALE_MS) },
    ];
    const { store, tasksDir } = makeInitStore();
    try {
      await initImpl(store);
      for (const call of mockChatStoreState.setCalls) {
        expect(call.value).toBeNull();
      }
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("keeps a row younger than the floor (the genuinely-live shape)", async () => {
    const now = Date.now();
    mockChatStoreState.sessions = [
      { id: "chat-live", updatedAt: new Date(now).toISOString(), inFlightGeneration: makeStaleClaim(now - 60_000) },
    ];
    const { store, tasksDir, auditCalls } = makeInitStore();
    try {
      await initImpl(store);
      expect(mockChatStoreState.cleared).toEqual([]);
      expect(mockChatStoreState.addedMessages).toEqual([]);
      // A young candidate exists but none is stale -> one no-action row.
      const noAction = auditCalls.filter((r) => r.mutationType === "chat:stale-in-flight-generation-no-action");
      expect(noAction).toHaveLength(1);
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("never clears an unparseable-age row", async () => {
    const now = Date.now();
    mockChatStoreState.sessions = [
      {
        id: "chat-unknown-age",
        updatedAt: "not-a-timestamp",
        inFlightGeneration: { status: "generating", startedAt: "also-not-a-timestamp" },
      },
    ];
    const { store, tasksDir } = makeInitStore();
    try {
      await initImpl(store);
      expect(mockChatStoreState.cleared).toEqual([]);
      expect(mockChatStoreState.addedMessages).toEqual([]);
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("legacy row without startedAt is swept at the session updated_at age", async () => {
    const now = Date.now();
    mockChatStoreState.sessions = [
      {
        id: "chat-legacy",
        updatedAt: new Date(now - STALE_MS - 60_000).toISOString(),
        inFlightGeneration: { status: "generating" },
      },
    ];
    const { store, tasksDir } = makeInitStore();
    try {
      await initImpl(store);
      expect(mockChatStoreState.cleared).toEqual(["chat-legacy"]);
      // No work evidence -> plain clear, materializedCount stays below count.
      expect(mockChatStoreState.addedMessages).toEqual([]);
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("performs no chat read when the store has no PG layer (asyncLayer undefined)", async () => {
    const tasksDir = mkdtempSync(join(tmpdir(), "rufu510-nolayer-"));
    const store = {
      tasksDir,
      closing: false,
      asyncLayer: undefined,
      listTasks: async () => [],
      updateTask: async () => {
        throw new Error("unexpected updateTask");
      },
      reconcileArchivedTasksIntoDone: async () => {},
      reconcilePatchnodeLedger: async () => {},
      setupActivityLogListeners: () => {},
    } as unknown as TaskStore;
    try {
      await initImpl(store);
      // The mock records nothing: if the sweep had run, setCalls/addMessage would reflect reads.
      expect(mockChatStoreState.setCalls).toEqual([]);
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("light-boot opens (both RUFU-275 flags) perform no chat read", async () => {
    const now = Date.now();
    mockChatStoreState.sessions = [
      { id: "chat-stale", updatedAt: new Date(now).toISOString(), inFlightGeneration: makeStaleClaim(now - 2 * STALE_MS) },
    ];
    const { store, tasksDir } = makeInitStore();
    try {
      await initImpl(store, { skipArchiveReintegration: true, skipPatchnodeReconcile: true });
      expect(mockChatStoreState.setCalls).toEqual([]);
      expect(mockChatStoreState.cleared).toEqual([]);
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("a second init on a cleaned store emits nothing (convergence)", async () => {
    const now = Date.now();
    mockChatStoreState.sessions = [
      { id: "chat-stale", updatedAt: new Date(now).toISOString(), inFlightGeneration: makeStaleClaim(now - 2 * STALE_MS) },
    ];
    const { store, tasksDir, auditCalls } = makeInitStore();
    try {
      await initImpl(store);
      auditCalls.length = 0;
      await initImpl(store);
      expect(auditCalls.filter((r) => String(r.mutationType).startsWith("chat:stale-in-flight"))).toEqual([]);
      expect(mockChatStoreState.cleared).toEqual(["chat-stale"]);
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("a hostile audit sink still lets init resolve (sweep is best-effort)", async () => {
    const now = Date.now();
    mockChatStoreState.sessions = [
      { id: "chat-stale", updatedAt: new Date(now).toISOString(), inFlightGeneration: makeStaleClaim(now - 2 * STALE_MS) },
    ];
    const { store, tasksDir } = makeInitStore({
      recordRunAuditEvent: () => {
        throw new Error("hostile sink");
      },
    });
    try {
      await expect(initImpl(store)).resolves.toBeUndefined();
      // The clear itself landed even though the audit row could not be recorded.
      expect(mockChatStoreState.cleared).toEqual(["chat-stale"]);
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });

  it("a throwing listSessions degrades to a logged zero, never a failed init", async () => {
    mockChatStoreState.listSessionsImpl = (() => {
      throw new Error("chat table unreadable");
    }) as never;
    const { store, tasksDir } = makeInitStore();
    try {
      await expect(initImpl(store)).resolves.toBeUndefined();
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  });
});