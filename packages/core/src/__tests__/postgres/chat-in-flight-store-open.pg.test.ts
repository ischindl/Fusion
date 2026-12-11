/*
FNXC:ChatStaleSweepShared 2026-12-10-21:45 (RUFU-510):
Store-open engine-free sweep against the REAL project.chat_sessions table. Pre-fix behavior:
store open performed no chat sweep at all, so a flagged row in a paused project survived
untouched and no audit row was written - that is the assertion that was red before this card.
This file proves, over a real PG database and a real TaskStore.init:
  (a) an over-floor flagged row's flag becomes null, an `interrupted` assistant row carrying
      `recoveredFromStaleGeneration: true` is persisted (payload preserved), and one
      `chat:stale-in-flight-generation-cleared` row records ids/counts only;
  (b) a young flagged row (the genuinely-live `vllm-rocm` shape) survives BOTH opens;
  (c) a cleared row converges: re-opening finds zero candidates and re-raises nothing.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { TaskStore } from "../../store.js";
import { createSharedPgTaskStoreTestHarness, pgDescribe, type SharedPgTaskStoreHarness } from "../../__test-utils__/pg-test-harness.js";
import { createChatSession } from "../../async-stores/async-chat-store.js";
import type { ChatSession } from "../../chat/chat-types.js";
import { CHAT_IN_FLIGHT_GENERATION_STALE_MS } from "../../chat/chat-liveness.js";

const FLOOR = CHAT_IN_FLIGHT_GENERATION_STALE_MS;

interface AuditRow {
  agent_id: string;
  run_id: string;
  mutation_type: string;
  target: string;
  metadata: Record<string, unknown> | null;
}

function makeSession(id: string, updatedAt: string, inFlightGeneration: unknown): ChatSession {
  return {
    id,
    agentId: "agent-chat-in-flight",
    title: id,
    status: "active",
    projectId: null,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    memoryFocus: null,
    createdAt: updatedAt,
    updatedAt,
    pinnedAt: null,
    cliSessionFile: null,
    inFlightGeneration,
    cliExecutorAdapterId: null,
    tags: [],
  } satisfies ChatSession;
}

pgDescribe("store-open sweeps stale in-flight chat generations (RUFU-510)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "rufu510_chat_open" });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /** A store I open myself on the harness layer - the test exercises TaskStore.init, not a harness side effect. */
  function openableStore(): TaskStore {
    return new TaskStore(h.rootDir(), undefined, { asyncLayer: h.layer() });
  }

  async function auditRows(mutationType: string): Promise<AuditRow[]> {
    return (await h.adminSql()`
      SELECT agent_id, run_id, mutation_type, target, metadata
      FROM project.run_audit_events
      WHERE mutation_type = ${mutationType}
      ORDER BY timestamp, id
    `) as unknown as AuditRow[];
  }

  async function chatSessions(): Promise<Array<{ id: string; in_flight_generation: unknown }>> {
    return (await h.adminSql()`
      SELECT id, in_flight_generation FROM project.chat_sessions ORDER BY id
    `) as unknown as Array<{ id: string; in_flight_generation: unknown }>;
  }

  it("sweeps an over-floor row at store open with no engine: clears, materializes, audits ids/counts only", async () => {
    const now = Date.now();
    const stale = makeSession("chat-stale-510", new Date(now).toISOString(), {
      status: "generating",
      startedAt: new Date(now - FLOOR - 45 * 60_000).toISOString(),
      streamingText: "partial answer before the restart",
      streamingThinking: "",
      toolCalls: [],
    });
    await createChatSession(h.layer().db, stale);

    const opened = openableStore();
    await opened.init();
    // The audit row is buffered one level below the seam (RUFU-453); drain before reading.
    await opened.flushRunAuditSink();

    // (a) flag cleared
    const sessions = await chatSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.in_flight_generation).toBeNull();

    // interrupted assistant row persisted with the payload preserved
    const messages = (await h.adminSql()`
      SELECT role, content, metadata FROM project.chat_messages WHERE session_id = ${"chat-stale-510"} ORDER BY created_at
    `) as unknown as Array<{ role: string; content: string; metadata: Record<string, unknown> | null }>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.role).toBe("assistant");
    expect(messages[0]!.content).toBe("partial answer before the restart");
    expect(messages[0]!.metadata?.recoveredFromStaleGeneration).toBe(true);
    expect(messages[0]!.metadata?.interrupted).toBe(true);

    // one cleared audit row, ids/counts only, payload text never in metadata
    const cleared = await auditRows("chat:stale-in-flight-generation-cleared");
    expect(cleared).toHaveLength(1);
    expect(cleared[0]!.agent_id).toBe("task-store");
    expect(cleared[0]!.run_id).toBe("chat-in-flight-generation-reconcile");
    expect(cleared[0]!.target).toBe("chat-sessions");
    const metadata = cleared[0]!.metadata ?? {};
    expect(metadata.count).toBe(1);
    expect(metadata.sessionIds).toEqual(["chat-stale-510"]);
    expect(metadata.materializedCount).toBe(1);
    expect(metadata.outcome).toBe("cleared");
    expect(JSON.stringify(metadata)).not.toContain("partial answer");
  });

  it("a young flagged row (the genuinely-live shape) survives both opens", async () => {
    const now = Date.now();
    await createChatSession(h.layer().db, makeSession("chat-live-510", new Date(now).toISOString(), {
      status: "generating",
      startedAt: new Date(now - 60_000).toISOString(),
      streamingText: "still streaming",
    }));

    const opened = openableStore();
    await opened.init();
    await opened.flushRunAuditSink();

    const sessions = await chatSessions();
    expect(sessions[0]!.in_flight_generation).not.toBeNull();
    expect((sessions[0]!.in_flight_generation as { streamingText?: string }).streamingText).toBe("still streaming");
    // A young candidate exists but none is stale: no cleared row was ever emitted.
    expect(await auditRows("chat:stale-in-flight-generation-cleared")).toHaveLength(0);
  });

  it("a cleared row converges: re-opening finds zero candidates and re-raises nothing", async () => {
    const now = Date.now();
    await createChatSession(h.layer().db, makeSession("chat-converge-510", new Date(now).toISOString(), {
      status: "generating",
      startedAt: new Date(now - 2 * FLOOR).toISOString(),
      streamingText: "old partial",
    }));

    const opened = openableStore();
    await opened.init();
    await opened.flushRunAuditSink();
    const firstCleared = await auditRows("chat:stale-in-flight-generation-cleared");
    expect(firstCleared).toHaveLength(1);

    const reopened = openableStore();
    await reopened.init();
    await reopened.flushRunAuditSink();
    // The second open sees no candidates: no second cleared row and no new no-action for it.
    expect(await auditRows("chat:stale-in-flight-generation-cleared")).toHaveLength(1);
    // And no sweep path re-raises a generating flag: the flag stays null.
    const sessions = await chatSessions();
    expect(sessions[0]!.in_flight_generation).toBeNull();
  });
});