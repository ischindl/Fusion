/*
FNXC:ChatStaleSweepShared 2026-12-10-21:45 (RUFU-144 + RUFU-510):
Behavior matrix for the SHARED stale in-flight sweep body, ported from the engine suite
(self-healing-stale-in-flight-chat-generations.test.ts) which stays the parity ratchet for the
engine delegate. These tests pin what the module itself owns: the age decision, the clear-first
ordering, evidence-vs-plain materialization, the unknown-age never-clear rule, and the
degradation contract (listSessions throw returns zero; addMessage throw keeps the clear;
onMaterialized failures are swallowed). The module emits NO run-audit row - audit attribution is
caller-owned, so no audit sink exists in these fixtures at all.
*/
import { describe, expect, it, vi } from "vitest";
import type { ChatInFlightGenerationState, ChatSession } from "../chat/chat-types.js";
import {
  sweepStaleInFlightChatGenerations,
  type StaleInFlightChatStoreLike,
} from "../chat/reconcile-stale-in-flight-generations.js";
import { CHAT_IN_FLIGHT_GENERATION_STALE_MS } from "../chat/chat-liveness.js";

function inFlight(overrides: Partial<ChatInFlightGenerationState> = {}): ChatInFlightGenerationState {
  return {
    status: "generating",
    streamingText: "partial answer",
    streamingThinking: "still thinking",
    toolCalls: [],
    replayFromEventId: 0,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function session(id: string, inFlightGeneration: ChatInFlightGenerationState | null, updatedAt = minutesAgo(5)): ChatSession {
  return {
    id,
    projectScope: "default",
    title: `session ${id}`,
    messages: [],
    updatedAt,
    inFlightGeneration,
  } as unknown as ChatSession;
}

function chatStoreFor(sessions: ChatSession[]): StaleInFlightChatStoreLike & {
  listSessions: ReturnType<typeof vi.fn>;
  setInFlightGeneration: ReturnType<typeof vi.fn>;
  addMessage: ReturnType<typeof vi.fn>;
} {
  const byId = new Map(sessions.map((entry) => [entry.id, entry]));
  return {
    listSessions: vi.fn(async () => [...byId.values()]),
    setInFlightGeneration: vi.fn(async (id: string, snapshot: ChatInFlightGenerationState | null) => {
      const current = byId.get(id);
      if (current) current.inFlightGeneration = snapshot;
    }),
    addMessage: vi.fn(async () => ({ id: "msg-recovered" })),
  };
}

describe("RUFU-510: shared stale in-flight chat generation sweep", () => {
  it("clears a flag whose startedAt is older than the floor and reports ids/counts only", async () => {
    const stale = session("chat-stale", inFlight({ startedAt: minutesAgo(45) }));
    const chatStore = chatStoreFor([stale]);

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.clearedSessionIds).toEqual(["chat-stale"]);
    expect(result.candidateCount).toBe(1);
    expect(result.materializedCount).toBe(1); // default fixture carries streamed text (evidence)
    expect(result.unknownAgeSkippedCount).toBe(0);
    expect(chatStore.setInFlightGeneration).toHaveBeenCalledTimes(1);
    expect(chatStore.setInFlightGeneration).toHaveBeenCalledWith("chat-stale", null);
  });

  it("leaves a fresh flag (startedAt within the floor) untouched", async () => {
    // The vllm-rocm shape: genuinely live, correctly flagged, must survive.
    const fresh = session("chat-fresh", inFlight({ startedAt: minutesAgo(1) }));
    const chatStore = chatStoreFor([fresh]);

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.clearedSessionIds).toEqual([]);
    expect(result.candidateCount).toBe(1);
    expect(chatStore.setInFlightGeneration).not.toHaveBeenCalled();
    expect(chatStore.addMessage).not.toHaveBeenCalled();
  });

  it("NEVER clears a row whose age cannot be proven (both timestamps unparseable)", async () => {
    const unknownAge = session("chat-unknown", inFlight({ startedAt: "not-a-date" }), "not-a-date");
    const chatStore = chatStoreFor([unknownAge]);

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.clearedSessionIds).toEqual([]);
    expect(result.candidateCount).toBe(1);
    expect(result.unknownAgeSkippedCount).toBe(1);
    expect(chatStore.setInFlightGeneration).not.toHaveBeenCalled();
  });

  it("uses session updated_at as the staleness reference for legacy rows without startedAt", async () => {
    const legacyStale = session("chat-legacy-stale", inFlight({ startedAt: undefined }), minutesAgo(120));
    const legacyFresh = session("chat-legacy-fresh", inFlight({ startedAt: undefined }), minutesAgo(2));
    const chatStore = chatStoreFor([legacyStale, legacyFresh]);

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.clearedSessionIds).toEqual(["chat-legacy-stale"]);
    expect(chatStore.setInFlightGeneration).toHaveBeenCalledTimes(1);
  });

  it("prefers startedAt over updated_at when both are parseable", async () => {
    // updated_at is stale but the generation is fresh: startedAt must win (live re-attach).
    const live = session("chat-live", inFlight({ startedAt: minutesAgo(5) }), minutesAgo(600));
    const chatStore = chatStoreFor([live]);

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.clearedSessionIds).toEqual([]);
    expect(chatStore.setInFlightGeneration).not.toHaveBeenCalled();
  });

  it("materializes an interrupted assistant row only from completed tool calls and streamed evidence", async () => {
    const stale = session("chat-restart", inFlight({
      startedAt: minutesAgo(120),
      streamingText: "Rozdělaná práce",
      streamingThinking: "Plánoval jsem dalsi krok",
      toolCalls: [
        { toolName: "bash", args: { cmd: "ls" }, isError: false, result: "files", status: "completed" },
        { toolName: "bash", args: { cmd: "make" }, isError: false, status: "running" },
      ],
    }));
    const chatStore = chatStoreFor([stale]);

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.materializedCount).toBe(1);
    expect(chatStore.addMessage).toHaveBeenCalledTimes(1);
    expect(chatStore.addMessage.mock.calls[0]?.[1]).toMatchObject({
      role: "assistant",
      content: "Rozdělaná práce",
      thinkingOutput: "Plánoval jsem dalsi krok",
      metadata: {
        interrupted: true,
        recoveredFromStaleGeneration: true,
        // Only COMPLETED tool calls carry over; running ones have no result.
        toolCalls: [{ toolName: "bash", args: { cmd: "ls" }, isError: false, result: "files" }],
      },
    });
  });

  it("clears a stale checkpoint without work evidence as a plain clear (materializedCount 0)", async () => {
    const stale = session("chat-quiet", inFlight({
      startedAt: minutesAgo(120),
      streamingText: "   ",
      streamingThinking: "",
      toolCalls: [],
    }));
    const chatStore = chatStoreFor([stale]);

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.clearedSessionIds).toEqual(["chat-quiet"]);
    expect(result.materializedCount).toBe(0);
    expect(chatStore.addMessage).not.toHaveBeenCalled();
  });

  it("keeps the clear when the interrupted row cannot be persisted (no throw, degraded count)", async () => {
    const stale = session("chat-persist-fail", inFlight({ startedAt: minutesAgo(120), streamingText: "rozdelano" }));
    const chatStore = chatStoreFor([stale]);
    chatStore.addMessage.mockRejectedValue(new Error("simulated write failure"));
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = await sweepStaleInFlightChatGenerations({ chatStore, log });

    expect(chatStore.setInFlightGeneration).toHaveBeenCalledWith("chat-persist-fail", null);
    expect(result.clearedSessionIds).toEqual(["chat-persist-fail"]);
    expect(result.materializedCount).toBe(0);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("keeps sweeping past a per-row clear failure and reports only successful clears", async () => {
    const failing = session("chat-fail", inFlight({ startedAt: minutesAgo(120) }));
    const ok = session("chat-ok", inFlight({ startedAt: minutesAgo(120) }));
    const chatStore = chatStoreFor([failing, ok]);
    chatStore.setInFlightGeneration.mockImplementation(async (id: string) => {
      if (id === "chat-fail") throw new Error("simulated store failure");
    });

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.clearedSessionIds).toEqual(["chat-ok"]);
  });

  it("returns the zero result without throwing when listSessions fails", async () => {
    const chatStore = chatStoreFor([]);
    chatStore.listSessions.mockRejectedValue(new Error("simulated store failure"));
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = await sweepStaleInFlightChatGenerations({ chatStore, log });

    expect(result).toEqual({ candidateCount: 0, clearedSessionIds: [], materializedCount: 0, unknownAgeSkippedCount: 0 });
    expect(chatStore.setInFlightGeneration).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("fires onMaterialized exactly once per materialization and swallows its failures", async () => {
    const a = session("chat-a", inFlight({ startedAt: minutesAgo(60), streamingText: "prvy" }));
    const b = session("chat-b", inFlight({ startedAt: minutesAgo(60), streamingText: "druhy" }));
    const chatStore = chatStoreFor([a, b]);
    const onMaterialized = vi.fn(async () => {
      throw new Error("handler failure");
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = await sweepStaleInFlightChatGenerations({ chatStore, onMaterialized, log });

    expect(result.materializedCount).toBe(2);
    expect(onMaterialized).toHaveBeenCalledTimes(2);
    expect(onMaterialized.mock.calls.map((call) => call[0])).toEqual(["chat-a", "chat-b"]);
    // Handler failures are warned, never propagated.
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("ignores sessions with no in-flight flag or a non-generating status", async () => {
    const cleared = session("chat-cleared", null);
    const none = session("chat-none", undefined);
    const chatStore = chatStoreFor([cleared, none]);

    const result = await sweepStaleInFlightChatGenerations({ chatStore });

    expect(result.candidateCount).toBe(0);
    expect(chatStore.setInFlightGeneration).not.toHaveBeenCalled();
  });

  it("never calls the setter with a non-null snapshot (no flag resurrection)", async () => {
    const stale = session("chat-converge", inFlight({ startedAt: minutesAgo(90) }));
    const chatStore = chatStoreFor([stale]);

    await sweepStaleInFlightChatGenerations({ chatStore });
    // Second pass on the cleaned store: zero candidates, nothing re-raised.
    const second = await sweepStaleInFlightChatGenerations({ chatStore });

    for (const call of chatStore.setInFlightGeneration.mock.calls) {
      expect(call[1]).toBeNull();
    }
    expect(second.candidateCount).toBe(0);
    expect(second.clearedSessionIds).toEqual([]);
  });

  it("is drivable by an explicit nowMs override (floor boundary is clock-injectable)", async () => {
    const stale = session("chat-boundary", inFlight({ startedAt: new Date(1_000_000).toISOString() }));
    const chatStore = chatStoreFor([stale]);

    // Exactly at the floor: kept (the engine body uses `<=` against the floor).
    const atFloor = await sweepStaleInFlightChatGenerations({
      chatStore,
      nowMs: 1_000_000 + CHAT_IN_FLIGHT_GENERATION_STALE_MS,
    });
    expect(atFloor.clearedSessionIds).toEqual([]);

    // One ms past the floor: cleared.
    const pastFloor = await sweepStaleInFlightChatGenerations({
      chatStore,
      nowMs: 1_000_000 + CHAT_IN_FLIGHT_GENERATION_STALE_MS + 1,
    });
    expect(pastFloor.clearedSessionIds).toEqual(["chat-boundary"]);
  });

  it("degrades silently when no logger is provided", async () => {
    const stale = session("chat-no-log", inFlight({ startedAt: minutesAgo(120) }));
    const chatStore = chatStoreFor([stale]);

    await expect(sweepStaleInFlightChatGenerations({ chatStore })).resolves.toMatchObject({
      clearedSessionIds: ["chat-no-log"],
    });
  });
});