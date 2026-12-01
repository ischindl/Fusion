import { describe, expect, it } from "vitest";
import {
  OPERATOR_CHAT_CARRY_MAX_AGE_MS,
  numericIdTail,
  proveOperatorChatCarry,
  type OperatorChatCarryMessage,
} from "../tasks/operator-chat-carry.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
The operator's instruction "moja poziadavka bola aby si mal moznost ty ako CEO uzatvarat ulohy mimo lane"
plus "naco je tam ten moj approve ked uz raz som ta o to cez chat explicitne poziadal" makes his chat message
a carrier for an outside-workflow closure. That door is only safe if it stays a PER-CARD carry, so the arms
that RUFU-1144 refused a chat claim over are exactly the arms asserted here, in both directions.

The fixtures are his real sentences, read out of `project.chat_messages` (msg-a9c46d5f,
2026-12-01T13:14:38.802Z, `ako CEO zavri 1300 - je hodoba mimom board`), because a predicate tuned on
invented phrasings would not have met the sentence it exists to honor: he wrote the bare tail, not the
canonical id.
*/

const NOW = Date.parse("2026-12-01T15:40:00.000Z");
const FRESH = "2026-12-01T13:14:38.802Z";
const CEO = "agent-ce645ede";

function message(over: Partial<OperatorChatCarryMessage> = {}): OperatorChatCarryMessage {
  return {
    id: "msg-a9c46d5f",
    sessionId: "chat-4b3a0d88",
    role: "user",
    content: "ako CEO zavri 1300 - je hodoba mimom board",
    metadata: { piParentLeafId: null },
    createdAt: FRESH,
    ...over,
  };
}

const base = { taskId: "RUFU-1300", closingAgentId: CEO, nowMs: NOW };

describe("proveOperatorChatCarry", () => {
  it("honours the sentence the operator actually wrote (bare numeric tail, proven unique)", () => {
    const verdict = proveOperatorChatCarry({ ...base, message: message(), session: { id: "chat-4b3a0d88", agentId: CEO }, liveTasksCarryingTail: 1 });
    expect(verdict).toMatchObject({ resolved: true, via: "operator-chat-message", namedBy: "unique-numeric-tail" });
  });

  it("refuses a tail that could describe more than one live card", () => {
    const ambiguous = proveOperatorChatCarry({ ...base, message: message(), session: { id: "s", agentId: CEO }, liveTasksCarryingTail: 2 });
    expect(ambiguous).toEqual({ resolved: false, code: "tail-ambiguous" });
    const uncounted = proveOperatorChatCarry({ ...base, message: message(), session: { id: "s", agentId: CEO } });
    expect(uncounted).toEqual({ resolved: false, code: "tail-unproven" });
  });

  it("accepts the canonical id without needing a tail count", () => {
    const verdict = proveOperatorChatCarry({ ...base, message: message({ content: "ako CEO zatvor RUFU-1300" }), session: { id: "s", agentId: CEO } });
    expect(verdict).toMatchObject({ resolved: true, namedBy: "canonical-id" });
  });

  it("never lets a longer id or a longer number satisfy the shorter one", () => {
    /* The same id-boundary rule the commit-attribution guard uses: RUFU-1001 must not match RUFU-10011. */
    expect(numericIdTail("RUFU-1300")).toBe("1300");
    const longerId = proveOperatorChatCarry({
      ...base,
      taskId: "RUFU-1001",
      message: message({ content: "zatvor RUFU-10011" }),
      session: { id: "s", agentId: CEO },
    });
    expect(longerId).toEqual({ resolved: false, code: "card-not-named" });
    const longerNumber = proveOperatorChatCarry({
      ...base,
      taskId: "RUFU-1300",
      message: message({ content: "zatvor 13001" }),
      session: { id: "s", agentId: CEO },
      liveTasksCarryingTail: 1,
    });
    expect(longerNumber).toEqual({ resolved: false, code: "card-not-named" });
  });

  it("refuses a standing intent that names no card", () => {
    /* His own earlier sentence: a policy statement, not an instruction about one card. */
    const verdict = proveOperatorChatCarry({
      ...base,
      message: message({ content: "moja poziadavka bola aby si mal moznost ty ako CEO uzatvarat ulohy mimo lane" }),
      session: { id: "s", agentId: CEO },
      liveTasksCarryingTail: 1,
    });
    expect(verdict).toEqual({ resolved: false, code: "card-not-named" });
  });

  it("refuses a message that names the card but only asks about it", () => {
    const verdict = proveOperatorChatCarry({
      ...base,
      message: message({ content: "pozi RUFU-1300, co si myslis?" }),
      session: { id: "s", agentId: CEO },
    });
    expect(verdict).toEqual({ resolved: false, code: "card-not-named" });
  });

  it("refuses any send the machine authored", () => {
    const session = { id: "s", agentId: CEO };
    for (const metadata of [
      { autoRetry: true },
      { reason: "restart-recovery" },
      { senderAgentId: "agent-other" },
      { recoveredFromStaleGeneration: true },
    ]) {
      expect(proveOperatorChatCarry({ ...base, message: message({ metadata }), session, liveTasksCarryingTail: 1 }))
        .toEqual({ resolved: false, code: "machine-authored-send" });
    }
    expect(proveOperatorChatCarry({ ...base, message: message({ role: "assistant" }), session, liveTasksCarryingTail: 1 }))
      .toEqual({ resolved: false, code: "role-not-user" });
  });

  it("refuses an instruction the human addressed to a different agent", () => {
    expect(proveOperatorChatCarry({ ...base, message: message(), session: { id: "s", agentId: "agent-planner" }, liveTasksCarryingTail: 1 }))
      .toEqual({ resolved: false, code: "session-agent-mismatch" });
  });

  it("ages the carry out so an old quote cannot be dug up", () => {
    const stale = new Date(NOW - OPERATOR_CHAT_CARRY_MAX_AGE_MS - 1000).toISOString();
    expect(proveOperatorChatCarry({ ...base, message: message({ createdAt: stale }), session: { id: "s", agentId: CEO }, liveTasksCarryingTail: 1 }))
      .toEqual({ resolved: false, code: "message-too-old" });
    const insideWindow = new Date(NOW - OPERATOR_CHAT_CARRY_MAX_AGE_MS + 60_000).toISOString();
    expect(proveOperatorChatCarry({ ...base, message: message({ createdAt: insideWindow }), session: { id: "s", agentId: CEO }, liveTasksCarryingTail: 1 }))
      .toMatchObject({ resolved: true });
    expect(proveOperatorChatCarry({ ...base, message: message({ createdAt: new Date(NOW + 5 * 60_000).toISOString() }), session: { id: "s", agentId: CEO }, liveTasksCarryingTail: 1 }))
      .toEqual({ resolved: false, code: "message-too-old" });
  });

  it("refuses an absent row rather than guessing it", () => {
    expect(proveOperatorChatCarry({ ...base, message: null, session: { id: "s", agentId: CEO } }))
      .toEqual({ resolved: false, code: "message-not-found" });
    expect(proveOperatorChatCarry({ ...base, message: message(), session: null, liveTasksCarryingTail: 1 }))
      .toEqual({ resolved: false, code: "session-not-found" });
  });
});
