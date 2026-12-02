import { describe, expect, it, vi } from "vitest";
import type { AsyncDataLayer } from "../postgres/data-layer.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-02-00:26:
`findOperatorChatCarryForAgent` is what lets a permission gate ask "did a human already order THIS card closed?"
before the closure tool has run and any caller has named a message id — the step RUFU-1270 left out, so the gate
filed an approval for an instruction the operator had just typed ("naco je tam ten moj approve ked uz raz som ta
o to cez chat explicitne poziadal?").

Two contracts, asserted separately, because RUFU-1270's own post-mortem is the reason: its `LIKE '-1300'`
predicate was DEAD and every test stayed green because each one INJECTED the number the query was supposed to
produce. So the selection below is asserted as SELECTION — which sessions are asked for, which turns are read,
in what order, and what is refused — while the five classification arms stay owned by the pure classifier's own
suite (`closure-operator-chat-carry.test.ts`) and are never re-decided here.

The drizzle reads inside `listChatSessions`/`getChatMessages` are pinned by the chat-store pg suites
(`chat-store-pagination.pg.test.ts`); stubbing that seam here buys a fast test of the composition instead of a
second opinion about the queries.
*/

const chatStoreReader = vi.hoisted(() => ({
  listChatSessions: vi.fn(),
  getChatMessages: vi.fn(),
}));
vi.mock("../async-stores/async-chat-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../async-stores/async-chat-store.js")>()),
  listChatSessions: chatStoreReader.listChatSessions,
  getChatMessages: chatStoreReader.getChatMessages,
}));

const { findOperatorChatCarryForAgent, OPERATOR_CHAT_CARRY_SCAN_SESSIONS, OPERATOR_CHAT_CARRY_SCAN_TURNS } = await import("../tasks/operator-chat-carry.js");

const CEO = "agent-ce645ede";
const NOW = Date.parse("2026-12-02T00:00:00.000Z");
const FRESH = "2026-12-01T23:50:00.000Z";
const OLDER = "2026-12-01T22:00:00.000Z";

function layer(): AsyncDataLayer {
  // A tail arm needs a counted population; a canonical-id sentence never reaches this, so the chain that IS
  // reached in those cases is the one under test, not a stub pretending to be a database.
  return {
    db: {
      select: () => ({
        from: () => ({
          where: async () => [{ count: 1 }],
        }),
      }),
    },
    projectId: "proj_9326d74a133b421a",
  } as unknown as AsyncDataLayer;
}

function turn(id: string, over: Partial<{ role: string; content: string; createdAt: string; metadata: Record<string, unknown> | null }> = {}) {
  return {
    id,
    sessionId: "chat-direct",
    role: "user",
    content: "ako CEO zavri RUFU-1300 - je to hotove mimo board",
    metadata: null,
    createdAt: FRESH,
    ...over,
  };
}

function sessions(...ids: string[]) {
  return ids.map((id) => ({ id, agentId: CEO }));
}

const listSessions = chatStoreReader.listChatSessions;
const listMessages = chatStoreReader.getChatMessages;

function reset() {
  listSessions.mockReset();
  listMessages.mockReset();
  listSessions.mockResolvedValue(sessions("chat-direct"));
  listMessages.mockResolvedValue([]);
}

describe("findOperatorChatCarryForAgent", () => {
  it("selects only conversations bound to the acting agent, in this project", async () => {
    reset();
    listMessages.mockResolvedValue([turn("msg-1")]);

    const verdict = await findOperatorChatCarryForAgent(layer(), { taskId: "RUFU-1300", agentId: CEO, nowMs: NOW });

    expect(verdict).toMatchObject({ resolved: true, via: "operator-chat-message", messageId: "msg-1", namedBy: "canonical-id" });
    expect(listSessions).toHaveBeenCalledWith(expect.anything(), { projectId: "proj_9326d74a133b421a", agentId: CEO });
  });

  it("answers no when nothing in the agent's conversations ordered this card", async () => {
    reset();
    // An assistant turn, a human sentence about a different card, and a machine send: none is an order.
    listMessages.mockResolvedValue([
      turn("msg-assistant", { role: "assistant" }),
      turn("msg-other-card", { content: "zavri RUFU-777" }),
      turn("msg-retry", { metadata: { autoRetry: true } }),
    ]);

    const verdict = await findOperatorChatCarryForAgent(layer(), { taskId: "RUFU-1300", agentId: CEO, nowMs: NOW });

    expect(verdict).toEqual({ resolved: false, code: "no-qualifying-message" });
  });

  it("takes the newest qualifying turn across the scanned sessions, not the first one listed", async () => {
    reset();
    listSessions.mockResolvedValue(sessions("chat-old", "chat-new"));
    listMessages.mockImplementation(async (_db: unknown, sessionId: string) => (
      sessionId === "chat-old"
        ? [turn("msg-old", { sessionId: "chat-old", createdAt: OLDER })]
        : [turn("msg-new", { sessionId: "chat-new", createdAt: FRESH })]
    ));

    const verdict = await findOperatorChatCarryForAgent(layer(), { taskId: "RUFU-1300", agentId: CEO, nowMs: NOW });

    expect(verdict).toMatchObject({ resolved: true, messageId: "msg-new" });
  });

  it("bounds the scan — a search for a quote is the standing intent RUFU-1144 refuses", async () => {
    reset();
    listSessions.mockResolvedValue(sessions(...Array.from({ length: 12 }, (_, index) => `chat-${index}`)));

    await findOperatorChatCarryForAgent(layer(), { taskId: "RUFU-1300", agentId: CEO, nowMs: NOW });

    expect(listMessages).toHaveBeenCalledTimes(OPERATOR_CHAT_CARRY_SCAN_SESSIONS);
    for (const call of listMessages.mock.calls) {
      expect(call[2]).toMatchObject({ order: "desc" });
      expect(call[2].limit).toBeGreaterThanOrEqual(OPERATOR_CHAT_CARRY_SCAN_TURNS);
    }
  });

  it("never lets a conversation bound to another agent carry the instruction", async () => {
    reset();
    // A store that returned a foreign session must still be refused by the classifier, not trusted by selection.
    listSessions.mockResolvedValue([{ id: "chat-other-agent", agentId: "agent-somebody-else" }]);
    listMessages.mockResolvedValue([turn("msg-foreign", { sessionId: "chat-other-agent" })]);

    const verdict = await findOperatorChatCarryForAgent(layer(), { taskId: "RUFU-1300", agentId: CEO, nowMs: NOW });

    expect(verdict).toEqual({ resolved: false, code: "no-qualifying-message" });
  });

  it("says the chat store is unavailable rather than that no instruction exists", async () => {
    const verdict = await findOperatorChatCarryForAgent(null, { taskId: "RUFU-1300", agentId: CEO, nowMs: NOW });

    expect(verdict).toEqual({ resolved: false, code: "chat-store-unavailable" });
  });
});
