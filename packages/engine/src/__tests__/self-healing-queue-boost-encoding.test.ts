import { describe, expect, it, vi } from "vitest";
import type { Task } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { createStore, type RecordingStore } from "./_self-healing-store-fake.js";

function task(id: string): Task {
  return {
    id,
    title: id,
    description: id,
    column: "todo",
    createdAt: "2026-12-21T08:21:16.783Z",
    updatedAt: "2026-12-21T08:21:16.783Z",
    columnMovedAt: "2026-12-21T08:21:16.783Z",
  } as Task;
}

function repairResult(overrides: Record<string, unknown> = {}) {
  return {
    unavailable: false,
    scannedCount: 1,
    repaired: [],
    staleScope: [],
    unrepairable: [],
    racedCount: 0,
    hasMore: false,
    ...overrides,
  };
}

function setup(result: ReturnType<typeof repairResult>) {
  const store = createStore([task("RUFU-1"), task("RUFU-2"), task("RUFU-3")]);
  vi.mocked(store.reconcileQueueBoostEncoding).mockResolvedValue(result);
  const history: Array<{ taskId: string; dedupeKey: string }> = [];
  const historyKeys = new Set<string>();
  Object.assign(store, {
    logEntryOnce: vi.fn(async (taskId: string, input: { dedupeKey: string }) => {
      if (historyKeys.has(input.dedupeKey)) return false;
      historyKeys.add(input.dedupeKey);
      history.push({ taskId, dedupeKey: input.dedupeKey });
      return true;
    }),
  });
  const messages: Array<{ input: Record<string, unknown>; key: string }> = [];
  const messageKeys = new Set<string>();
  const messageStore = {
    sendMessageOnce: vi.fn(async (input: Record<string, unknown>, key: string) => {
      if (messageKeys.has(key)) return { inserted: false };
      messageKeys.add(key);
      messages.push({ input, key });
      return { inserted: true };
    }),
  };
  const manager = new SelfHealingManager(store, { messageStore } as never);
  return { store, manager, history, messages };
}

describe("self-healing queue boost encoding recovery", () => {
  it("audits a repaired pass without History or Mailbox narration", async () => {
    const { store, manager, history, messages } = setup(repairResult({ repaired: ["RUFU-1"] }));

    const result = await manager.reconcileQueueBoostEncoding();

    expect(result?.repaired).toEqual(["RUFU-1"]);
    expect(store.recordRunAuditEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(store.recordRunAuditEvent).mock.calls[0]?.[0]).toMatchObject({
      mutationType: "task:reconcile-queue-boost-encoding",
      metadata: { source: "self-healing", repairedCount: 1 },
    });
    expect(history).toHaveLength(0);
    expect(messages).toHaveLength(0);
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("dedupes residual History, Mailbox, and audit rows inside one window", async () => {
    const { store, manager, history, messages } = setup(repairResult({
      scannedCount: 2,
      unrepairable: ["RUFU-2"],
      staleScope: ["RUFU-3"],
    }));

    await manager.reconcileQueueBoostEncoding();
    await manager.reconcileQueueBoostEncoding();

    expect(history).toHaveLength(2);
    expect(messages).toHaveLength(2);
    expect(store.recordRunAuditEvent).toHaveBeenCalledTimes(1);
    expect(history.map((entry) => entry.dedupeKey)).toEqual([
      expect.stringContaining("RUFU-2:unrepairable:"),
      expect.stringContaining("RUFU-3:stale-scope:"),
    ]);
    expect(messages.map((entry) => entry.key)).toEqual([
      expect.stringContaining("system:queue-boost-encoding:RUFU-2:unrepairable:"),
      expect.stringContaining("system:queue-boost-encoding:RUFU-3:stale-scope:"),
    ]);
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
  });

  it("is silent for a clean pass", async () => {
    const { store, manager, history, messages } = setup(repairResult({ scannedCount: 0 }));

    await manager.reconcileQueueBoostEncoding();

    expect(store.recordRunAuditEvent).not.toHaveBeenCalled();
    expect(history).toHaveLength(0);
    expect(messages).toHaveLength(0);
  });

  it.each(["absent", "throwing", "rejecting", "never-settling"] as const)(
    "keeps repair and notification outcomes with a %s audit sink",
    async (sink) => {
      const { store, manager, history, messages } = setup(repairResult({ unrepairable: ["RUFU-2"] }));
      if (sink === "absent") {
        Object.assign(store, { recordRunAuditEvent: undefined });
      } else if (sink === "throwing") {
        Object.assign(store, { recordRunAuditEvent: vi.fn(() => { throw new Error("audit down"); }) });
      } else if (sink === "rejecting") {
        Object.assign(store, { recordRunAuditEvent: vi.fn(() => Promise.reject(new Error("audit down"))) });
      } else {
        Object.assign(store, { recordRunAuditEvent: vi.fn(() => new Promise(() => {})) });
      }

      const result = await manager.reconcileQueueBoostEncoding();

      expect(result?.unrepairable).toEqual(["RUFU-2"]);
      expect(history).toHaveLength(1);
      expect(messages).toHaveLength(1);
      expect(store.updateTask).not.toHaveBeenCalled();
    },
    10_000,
  );
});
