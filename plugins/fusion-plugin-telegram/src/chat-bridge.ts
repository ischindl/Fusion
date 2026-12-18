/*
FNXC:TelegramChatBridge 2026-12-18-17:28:
Operator decision (2026-12-18, after the e2e probe exposed the routing gap): free-text inbound in an
allowed chat must get a model answer back, "ako keby chat" — the bridge is a chat surface, not only a
notification sink. Before this change every unmatched inbound message was dropped by contract
(`not-an-answer` for channel text, `no-correlation` for a reply to a notification), silently: the
operator's own two probe messages were ingested, offset-advanced, and then vanished with no log line
and no artifact, which is what made "tu vidis?" unanswerable from the bridge side.

Design rules this file encodes:
- Question correlation keeps precedence: a reply that matches an open question stays a steering-comment
  resume (RUFU-782's task-correlated answer). Only UNMATCHED text reaches the chat path.
- The allowlist gate in `processUpdate` runs before this module is consulted, so a stranger chat still
  cannot reach the model.
- One fresh AI session per turn with the recent history injected (the WhatsApp plugin's pattern): no
  long-lived session object per chat, so nothing leaks across turns or across plugin reloads. The
  per-chat turn ring is bounded by `maxHistoryTurns` and lives only in process memory.
- Every turn logs ids and counts only — never the operator text, never the model reply: the plugin log
  is a file on a shared host and the run-audit stored-text rules apply in spirit here too.
- A missing AI factory (engine not registered) or a failed turn logs a warn/error with the update id and
  returns `skipped`; it never throws into the poll loop, because a chat hiccup must not burn the inbound
  failure budget or stop polling.
*/
import type { PluginContext } from "@fusion/plugin-sdk";
import type { TelegramClient, TelegramLogger } from "./bot-api.js";

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

export interface ChatBridgeArgs {
  ctx: PluginContext;
  client: Pick<TelegramClient, "sendMessage">;
  logger: TelegramLogger;
  /** Operator-overridable system prompt (same settings key the WhatsApp template uses). */
  systemPrompt?: string;
  /**
  FNXC:TelegramChatBridge 2026-12-18-17:28:
  Provider/model for the chat turn. Without them the engine's session factory falls back to a
  built-in model this host cannot reach (measured: "no complete provider/model resolved … built-in
  fallback google/gemini-3.1-pro-preview" then an empty assistant message, surfaced as ai-empty),
  so the bridge would answer nothing while looking alive. Both settings are optional; absent keeps
  the factory's own resolution.
  */
  provider?: string;
  model?: string;
  /**
  FNXC:TelegramChatBridge 2026-12-18-17:28:
  The chat is a chat WITH THE PROJECT'S CEO: when a resolver is wired and the turn names a project,
  the turn's system prompt is that agent's soul so replies speak in the CEO's voice. Absent or null
  keeps the configured/built-in prompt.
  */
  personaFor?: ((projectId: string) => Promise<{ name: string; title: string | null; soul: string } | null>) | null;
  /** Ring bound for the per-chat history injected into each turn's prompt. */
  maxHistoryTurns?: number;
}

export interface ChatBridgeResult {
  status: "replied" | "skipped";
  reason?: string;
}

const DEFAULT_SYSTEM_PROMPT =
  "You are the Fusion board assistant replying inside a Telegram chat. Answer concisely in the operator's language. " +
  "You have read-only access to the Fusion board; never invent card ids or statuses you did not read.";

const TELEGRAM_TEXT_LIMIT = 4000;

function extractAssistantText(content: unknown): string | null {
  if (typeof content === "string" && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const parts = content
      .map((part) =>
        part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .filter(Boolean);
    if (parts.length > 0) return parts.join("\n").trim();
  }
  return null;
}

export interface ChatBridgeHandleInput {
  chatId: number | string;
  threadId: number | null;
  text: string;
  updateId: number;
  /** FNXC:TelegramChatBridge: the project whose CEO owns this chat turn; null when unresolvable. */
  projectId?: string | null;
}

export function createChatBridge(args: ChatBridgeArgs): {
  handleInboundText(input: ChatBridgeHandleInput): Promise<ChatBridgeResult>;
} {
  const { ctx, client, logger } = args;
  const maxHistoryTurns = args.maxHistoryTurns ?? 12;
  const history = new Map<string, ChatTurn[]>();

  return {
    async handleInboundText(input): Promise<ChatBridgeResult> {
      const key = String(input.chatId);
      if (!ctx.createAiSession) {
        logger.warn(`[telegram] chat turn update=${input.updateId} skipped: ai-unavailable`);
        return { status: "skipped", reason: "ai-unavailable" };
      }
      const turns = history.get(key) ?? [];
      const persona =
        input.projectId && args.personaFor
          ? await args.personaFor(input.projectId).catch(() => null)
          : null;
      const systemPrompt = persona
        ? `You are ${persona.name}${persona.title ? ` (${persona.title})` : ""}, the agent answering this Telegram chat for project ${input.projectId}. Speak in first person as them.\n\n${persona.soul.slice(0, 6000)}\n\nChat rules: answer concisely in the operator's language; you have read-only board access; never invent card ids or statuses you did not read.`
        : (args.systemPrompt ?? DEFAULT_SYSTEM_PROMPT);
      try {
        const sessionResult = await ctx.createAiSession({
          cwd: ctx.taskStore.getRootDir(),
          systemPrompt,
          tools: "readonly",
          ...(args.provider ? { defaultProvider: args.provider } : {}),
          ...(args.model ? { defaultModelId: args.model } : {}),
        });
        try {
          const promptLines = [
            "Continue this Telegram chat with the Fusion board assistant.",
            ...turns.map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`),
            `User: ${input.text}`,
            "Assistant:",
          ];
          await sessionResult.session.prompt(promptLines.join("\n"));
          const messages = sessionResult.session.state.messages as Array<{ role?: string; content?: unknown }>;
          const latest = [...messages].reverse().find((message) => message.role === "assistant");
          const reply = extractAssistantText(latest?.content);
          if (!reply) {
            logger.warn(`[telegram] chat turn update=${input.updateId} skipped: ai-empty`);
            return { status: "skipped", reason: "ai-empty" };
          }
          await client.sendMessage({
            chatId: input.chatId,
            text: reply.slice(0, TELEGRAM_TEXT_LIMIT),
            ...(input.threadId !== null ? { messageThreadId: input.threadId } : {}),
          });
          turns.push({ role: "user", text: input.text }, { role: "assistant", text: reply });
          while (turns.length > maxHistoryTurns) turns.shift();
          history.set(key, turns);
          logger.info(`[telegram] chat turn update=${input.updateId} chat=${key} replyChars=${reply.length}`);
          return { status: "replied" };
        } finally {
          try {
            (sessionResult.session as unknown as { dispose?: () => void }).dispose?.();
          } catch {
            /* best-effort: a disposable session that throws must not swallow the reply */
          }
        }
      } catch (error) {
        logger.error(`[telegram] chat turn update=${input.updateId} failed: ${(error as Error)?.message ?? String(error)}`);
        return { status: "skipped", reason: "ai-failed" };
      }
    },
  };
}