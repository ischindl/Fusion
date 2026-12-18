/*
FNXC:TelegramChatBridge 2026-12-18-17:28:
Behavioral coverage for the chat fallback. The contract these pins:
- unmatched allowed-chat free text reaches the model and the reply goes back to the same chat/thread;
- question correlation keeps precedence (a matched reply never hits the chat path);
- a missing/failed AI never throws into the poll loop and logs ids only (no operator text, no reply text);
- without a chat bridge the pre-chat contract survives (ignored + reason), so existing callers are unchanged.
*/
import { describe, expect, it } from "vitest";
import { createChatBridge } from "../chat-bridge.js";
import { processUpdate } from "../inbound.js";

interface Recorded {
  prompts: string[];
  sent: Array<{ chatId: number | string; text: string; messageThreadId?: number }>;
  logs: Array<{ level: string; message: string }>;
  options: Array<Record<string, unknown>>;
}

function makeFakeCtx(assistantText: string | null, record: Recorded, fail = false) {
  return {
    taskStore: { getRootDir: () => "/tmp/fusion-root" },
    createAiSession: async (options: Record<string, unknown>) => {
      record.options.push(options);
      return {
      session: {
        prompt: async (text: string) => {
          record.prompts.push(text);
          if (fail) throw new Error("model down");
        },
        state: {
          messages: assistantText === null ? [{ role: "user", content: "x" }] : [{ role: "assistant", content: assistantText }],
        },
        dispose: () => undefined,
      },
    };
    },
  } as never;
}

function makeRecord(): Recorded {
  return { prompts: [], sent: [], logs: [], options: [] };
}

function makeLogger(record: Recorded) {
  return {
    info: (message: string) => record.logs.push({ level: "info", message }),
    warn: (message: string) => record.logs.push({ level: "warn", message }),
    error: (message: string) => record.logs.push({ level: "error", message }),
    debug: (message: string) => record.logs.push({ level: "debug", message }),
  };
}

function makeClient(record: Recorded) {
  return {
    sendMessage: async (args: { chatId: number | string; text: string; messageThreadId?: number }) => {
      record.sent.push(args);
      return { messageId: record.sent.length };
    },
  };
}

describe("chat bridge", () => {
  it("forwards the configured provider/model pair to the session factory", async () => {
    const record = makeRecord();
    const bridge = createChatBridge({
      ctx: makeFakeCtx("ok", record),
      client: makeClient(record) as never,
      logger: makeLogger(record),
      provider: "dsai1",
      model: "deepseek-v4",
    });
    await bridge.handleInboundText({ chatId: 1, threadId: null, text: "q", updateId: 6 });
    expect(record.options[0]).toMatchObject({ defaultProvider: "dsai1", defaultModelId: "deepseek-v4" });
  });

  it("omits provider/model when unset so the engine keeps its own resolution", async () => {
    const record = makeRecord();
    const bridge = createChatBridge({
      ctx: makeFakeCtx("ok", record),
      client: makeClient(record) as never,
      logger: makeLogger(record),
    });
    await bridge.handleInboundText({ chatId: 1, threadId: null, text: "q", updateId: 7 });
    expect(record.options[0]).not.toHaveProperty("defaultProvider");
    expect(record.options[0]).not.toHaveProperty("defaultModelId");
  });

  it("speaks in the project CEO's voice when a persona resolver is wired", async () => {
    const record = makeRecord();
    const bridge = createChatBridge({
      ctx: makeFakeCtx("ok", record),
      client: makeClient(record) as never,
      logger: makeLogger(record),
      personaFor: async (projectId) =>
        projectId === "proj_1" ? { name: "CEO", title: "Chief Executive Officer", soul: "# Soul: CEO marker-soul" } : null,
    });
    await bridge.handleInboundText({ chatId: 1, threadId: null, text: "q", updateId: 8, projectId: "proj_1" });
    expect(String(record.options[0].systemPrompt)).toContain("marker-soul");
    expect(String(record.options[0].systemPrompt)).toContain("first person");
  });

  it("falls back to the built-in prompt when the project has no CEO persona", async () => {
    const record = makeRecord();
    const bridge = createChatBridge({
      ctx: makeFakeCtx("ok", record),
      client: makeClient(record) as never,
      logger: makeLogger(record),
      personaFor: async () => null,
    });
    await bridge.handleInboundText({ chatId: 1, threadId: null, text: "q", updateId: 9, projectId: "proj_x" });
    expect(String(record.options[0].systemPrompt)).not.toContain("first person");
  });

  it("answers an unmatched free-text turn and sends the model reply to the chat/thread", async () => {
    const record = makeRecord();
    const bridge = createChatBridge({
      ctx: makeFakeCtx("stav: board OK", record),
      client: makeClient(record) as never,
      logger: makeLogger(record),
    });
    const result = await bridge.handleInboundText({ chatId: 5863254695, threadId: 7, text: "Aky mame stav", updateId: 960757902 });
    expect(result.status).toBe("replied");
    expect(record.sent).toEqual([{ chatId: 5863254695, text: "stav: board OK", messageThreadId: 7 }]);
    expect(record.prompts[0]).toContain("User: Aky mame stav");
    expect(record.logs.map((l) => l.message).join("\n")).toContain("chat turn update=960757902");
    // ids and counts only: never the operator text or the model reply in a log line
    expect(record.logs.some((l) => l.message.includes("Aky mame stav") || l.message.includes("stav: board OK"))).toBe(false);
  });

  it("injects previous turns into the next prompt (chat continuity within the process)", async () => {
    const record = makeRecord();
    const bridge = createChatBridge({
      ctx: makeFakeCtx("first", record),
      client: makeClient(record) as never,
      logger: makeLogger(record),
    });
    await bridge.handleInboundText({ chatId: 1, threadId: null, text: "q1", updateId: 1 });
    await bridge.handleInboundText({ chatId: 1, threadId: null, text: "q2", updateId: 2 });
    expect(record.prompts[1]).toContain("User: q1");
    expect(record.prompts[1]).toContain("Assistant: first");
    expect(record.prompts[1]).toContain("User: q2");
  });

  it("skips with a named reason when the engine registered no session factory", async () => {
    const record = makeRecord();
    const bridge = createChatBridge({
      ctx: { taskStore: { getRootDir: () => "/tmp" } } as never,
      client: makeClient(record) as never,
      logger: makeLogger(record),
    });
    const result = await bridge.handleInboundText({ chatId: 1, threadId: null, text: "q", updateId: 3 });
    expect(result).toEqual({ status: "skipped", reason: "ai-unavailable" });
    expect(record.sent).toEqual([]);
  });

  it("skips an empty model reply and a failed turn without throwing", async () => {
    const record = makeRecord();
    const empty = createChatBridge({
      ctx: makeFakeCtx(null, record),
      client: makeClient(record) as never,
      logger: makeLogger(record),
    });
    expect(await empty.handleInboundText({ chatId: 1, threadId: null, text: "q", updateId: 4 })).toEqual({ status: "skipped", reason: "ai-empty" });

    const failing = makeRecord();
    const boom = createChatBridge({
      ctx: makeFakeCtx("x", failing, true),
      client: makeClient(failing) as never,
      logger: makeLogger(failing),
    });
    expect(await boom.handleInboundText({ chatId: 1, threadId: null, text: "q", updateId: 5 })).toEqual({ status: "skipped", reason: "ai-failed" });
    expect(failing.sent).toEqual([]);
  });
});

describe("processUpdate chat fallback", () => {
  const baseArgs = {
    allowedChatIds: new Set(["5863254695"]),
    questions: null,
    projectsForMessage: async () => [] as string[],
    answers: { onReply: async () => ({ notice: "" }), onCallback: async () => ({ notice: "" }) },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    client: { answerCallbackQuery: async () => undefined, editMessageReplyMarkup: async () => undefined },
  };

  function messageUpdate(text: string, replyTo?: number) {
    return {
      update_id: 960757902,
      message: { chat: { id: 5863254695 }, text, ...(replyTo !== undefined ? { reply_to_message_id: replyTo } : {}) },
    };
  }

  it("routes unmatched free text to the chat bridge with the resolved project", async () => {
    const seen: Array<{ text: string; updateId: number; projectId?: string | null }> = [];
    const outcome = await processUpdate({
      ...baseArgs,
      projectsForMessage: async () => ["proj_hub"],
      update: messageUpdate("Aky mame stav") as never,
      chat: {
        handleInboundText: async (input) => {
          seen.push({ text: input.text, updateId: input.updateId, projectId: input.projectId });
          return { status: "replied" };
        },
      },
    });
    expect(outcome.kind).toBe("chat");
    expect(seen).toEqual([{ text: "Aky mame stav", updateId: 960757902, projectId: "proj_hub" }]);
  });

  it("routes an unmatched reply (no open question) to the chat bridge too", async () => {
    const outcome = await processUpdate({
      ...baseArgs,
      update: messageUpdate("Dostal som", 123) as never,
      chat: { handleInboundText: async () => ({ status: "replied" }) },
    });
    expect(outcome.kind).toBe("chat");
  });

  it("keeps question correlation ahead of the chat bridge", async () => {
    let chatCalled = false;
    const outcome = await processUpdate({
      ...baseArgs,
      projectsForMessage: async () => ["proj_1"],
      questions: { findOpenByMessage: async () => ({ questionId: "q-1" }) },
      update: messageUpdate("hotovo", 123) as never,
      chat: {
        handleInboundText: async () => {
          chatCalled = true;
          return { status: "replied" };
        },
      },
    });
    expect(outcome.kind).toBe("reply");
    expect(outcome.questionId).toBe("q-1");
    expect(chatCalled).toBe(false);
  });

  it("keeps the pre-chat contract when no chat bridge is wired", async () => {
    const outcome = await processUpdate({ ...baseArgs, update: messageUpdate("Aky mame stav") as never });
    expect(outcome).toEqual({ kind: "ignored", reason: "not-an-answer" });
  });
});