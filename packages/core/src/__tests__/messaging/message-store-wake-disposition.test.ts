import { describe, expect, it, vi } from "vitest";
import { MessageStore } from "../../stores/message-store.js";
import type { Message } from "../../types/messaging/messages.js";

/*
FNXC:MailboxWakeDisposition 2026-12-08-12:00:
RUFU-785: the durable wake reconciliation stamp and its input-keyed exclusion must work on the
legacy SQLite path exactly as on PostgreSQL — a write or filter that works on one backend only
is a blocking defect. The legacy `Database` handle is a removal stub in this tree, so the
established harness shape (prototype/fake-db stores, as in message-store-inbox-consumption.test
.ts and inbox-categories.test.ts) applies: a fake db captures the prepared SQL and parameters
and simulates the `json_set` write, proving the statement shape, the parameterisation (the
fingerprint is never string-interpolated), the no-`message:updated` constraint, and both
filter directions.
*/

interface CapturedCall {
  sql: string;
  params: unknown[];
}

interface FakeRow {
  id: string;
  fromId: string;
  fromType: string;
  toId: string;
  toType: string;
  content: string;
  type: string;
  read: number;
  archived: number | null;
  metadata: string | null;
  createdAt: string;
  updatedAt: string;
}

function row(overrides: Partial<FakeRow> & { id: string }): FakeRow {
  const now = "2026-12-08T10:00:00.000Z";
  return {
    fromId: "agent-a",
    fromType: "agent",
    toId: "agent-b",
    toType: "agent",
    content: "defer me",
    type: "agent-to-agent",
    read: 0,
    archived: 0,
    metadata: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createFakeDb(rows: FakeRow[]) {
  const byId = new Map(rows.map((entry) => [entry.id, entry]));
  const calls: CapturedCall[] = [];
  const bumpLastModified = vi.fn();
  const prepare = (sql: string) => ({
    get: (...params: unknown[]) => {
      calls.push({ sql, params });
      return byId.get(String(params[0]));
    },
    all: (...params: unknown[]) => {
      calls.push({ sql, params });
      return [];
    },
    run: (...params: unknown[]) => {
      calls.push({ sql, params });
      // Simulate `json_set(COALESCE(metadata, '{}'), '$.wakeDisposition', json(?))`: the
      // serialized stamp replaces the metadata key on the addressed row only.
      if (sql.includes("'$.wakeDisposition'")) {
        const target = byId.get(String(params[2]));
        if (target) {
          const metadata = target.metadata ? JSON.parse(target.metadata) : {};
          metadata.wakeDisposition = JSON.parse(String(params[0]));
          target.metadata = JSON.stringify(metadata);
          target.updatedAt = String(params[1]);
        }
      }
      return { changes: 1 };
    },
  });
  return { db: { prepare, bumpLastModified } as never, calls, byId, bumpLastModified };
}

describe("MessageStore wake disposition (legacy SQLite path)", () => {
  it("stamps the disposition with json_set, never emits message:updated, and returns the reloaded row", async () => {
    const target = row({ id: "msg-1" });
    const { db, calls, byId, bumpLastModified } = createFakeDb([target]);
    const store = new MessageStore(db);
    const updated: Message[] = [];
    store.on("message:updated", (message) => updated.push(message));

    const stamped = await store.recordWakeDisposition("msg-1", {
      outcome: "deferred-on-heartbeat",
      agentId: "agent-b",
      decisionInput: "on-heartbeat",
      mode: "on-heartbeat",
      at: "2026-12-08T10:00:00.000Z",
    });

    const update = calls.find((call) => call.sql.includes("UPDATE messages"));
    expect(update?.sql).toContain(`json_set(COALESCE(metadata, '{}'), '$.wakeDisposition', json(?))`);
    // The disposition is a bound parameter, never string-interpolated into the SQL.
    expect(update?.sql).not.toContain("on-heartbeat");
    expect(JSON.parse(String(update?.params[0]))).toMatchObject({
      outcome: "deferred-on-heartbeat",
      agentId: "agent-b",
      decisionInput: "on-heartbeat",
      mode: "on-heartbeat",
      at: "2026-12-08T10:00:00.000Z",
    });
    expect(update?.params[2]).toBe("msg-1");
    expect(bumpLastModified).toHaveBeenCalled();

    // The stamped row round-trips through the store's own read path.
    expect(stamped?.metadata?.wakeDisposition).toMatchObject({
      outcome: "deferred-on-heartbeat",
      agentId: "agent-b",
      decisionInput: "on-heartbeat",
    });
    expect(byId.get("msg-1")?.read).toBe(0);
    expect(byId.get("msg-1")?.archived).toBe(0);

    // A reconciliation stamp is not user-visible content: no dashboard-refresh broadcast.
    expect(updated).toEqual([]);
  });

  it("defaults the decision timestamp when the caller omits it", async () => {
    const { db, calls } = createFakeDb([row({ id: "msg-1" })]);
    const store = new MessageStore(db);

    await store.recordWakeDisposition("msg-1", {
      outcome: "deferred-ineligible-state",
      agentId: "agent-b",
      decisionInput: "immediate|ineligible",
      state: "paused",
    });

    const update = calls.find((call) => call.sql.includes("UPDATE messages"));
    const written = JSON.parse(String(update?.params[0])) as { at?: string; state?: string };
    expect(typeof written.at).toBe("string");
    expect(Number.isNaN(Date.parse(written.at!))).toBe(false);
    expect(written.state).toBe("paused");
  });

  it("returns null for a missing row without writing", async () => {
    const { db, calls } = createFakeDb([]);
    const store = new MessageStore(db);

    await expect(store.recordWakeDisposition("msg-missing", {
      outcome: "deferred-on-heartbeat",
      agentId: "agent-b",
      decisionInput: "on-heartbeat",
    })).resolves.toBeNull();
    expect(calls.some((call) => call.sql.includes("UPDATE messages"))).toBe(false);
  });

  it("excludes only mail decided under the recorded input, parameterised in both directions", async () => {
    const { db, calls } = createFakeDb([row({ id: "msg-1" })]);
    const store = new MessageStore(db);

    await store.getInbox("agent-b", "agent", { read: false, wakeDeferredInput: "on-heartbeat" });
    const withKey = calls.find((call) => call.sql.includes("SELECT * FROM messages"));
    expect(withKey?.sql).toContain(`COALESCE(json_extract(metadata, '$.wakeDisposition.decisionInput'), '') <> ?`);
    // The fingerprint is a bound parameter, never string-interpolated.
    expect(withKey?.sql).not.toContain("on-heartbeat");
    expect(withKey?.params).toContain("on-heartbeat");

    await store.getInbox("agent-b", "agent", { read: false });
    const withoutKey = calls.filter((call) => call.sql.includes("SELECT * FROM messages")).at(-1);
    // Omitted key means no exclusion at all: unread counts and category counts stay equivalent.
    expect(withoutKey?.sql).not.toContain("wakeDisposition");
  });
});