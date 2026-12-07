import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  OPERATOR_CHAT_CARRY_MAX_AGE_MS,
  liveTaskTailLikePattern,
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

  /*
  FNXC:OutsideWorkflowClosureVerbVocabulary 2026-12-07-01:35:
  The two fixtures are read out of `project.chat_messages`, not invented. `msg-248d8bda`
  (2026-12-07T01:28:15Z) is the operator's live order `…a pozatvaraj ich aj ak je pravda co tvrdia`: the
  imperfective plural stem `zatvar` is what the vocabulary lacked, so the sentence carried no stem at all.
  The diacritic twin is the same order typed with `á` — `toLowerCase()` alone never reaches an ascii stem.
  Each case pairs the verb with the canonical id so the assertion can only be satisfied by the verb arm: the
  naming arm, the session arm and the human-role arm stay unchanged and still refuse on their own.
  */
  it("accepts an imperfective closure order, with or without diacritics", () => {
    for (const content of [
      "prejdi vsetky karty co tvrdia ze maju uz dodanu robotu v todo a pozatvaraj ich RUFU-1300",
      "prejdi vsetky karty co tvrdia ze maju už dodanú robotu v todo a pozatváraj ich RUFU-1300",
      "zavierať to už RUFU-1300",
    ]) {
      const verdict = proveOperatorChatCarry({ ...base, message: message({ content }), session: { id: "s", agentId: CEO } });
      expect(verdict, content).toMatchObject({ resolved: true, namedBy: "canonical-id" });
    }
  });

  it("still refuses a sentence that carries a closure verb but names no card", () => {
    /* The measured order verbatim: verb now satisfied, naming arm still the one that refuses. */
    const verdict = proveOperatorChatCarry({
      ...base,
      message: message({ content: "prejdi vsetky karty co tvrdia ze maju uz dodanu robotu v todo a pozatvaraj ich aj ak je pravda co tvrdia" }),
      session: { id: "s", agentId: CEO },
      liveTasksCarryingTail: 1,
    });
    expect(verdict).toEqual({ resolved: false, code: "card-not-named" });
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


/*
FNXC:OutsideWorkflowClosure 2026-12-01-17:48 (RUFU-1270):
The count query, not the classifier, is what this block pins. Shipped code asked
`LIKE '-1300'` — a pattern with no wildcard is an equality test on an id that IS `-1300`, so it matched no
`RUFU-1300` row, the count came back 0, and the bare-tail arm refused the operator's own sentence
(`ako CEO zavri 1300`, msg-a9c46d5f) as `tail-ambiguous` while every classifier test stayed green on an
injected `liveTasksCarryingTail: 1`. A seam handed a fact as an argument cannot fail on the code meant to
produce that fact, so the pin reaches the pattern itself and the call site that must use it.

PostgreSQL would be the honest place to prove LIKE semantics, and it was attempted here: the pg lane for
this file skips in this sandbox (the local test server on 127.0.0.1:55599 refuses the credential this
session holds, and chasing its generated password is exactly the containment RUFU-1142 exists for). What
ships is therefore the strongest claim available WITHOUT a database, and it is a claim about the pattern,
not about the engine's matching.
*/
describe("liveTaskTailLikePattern — the count that decides the bare-tail arm", () => {
  it("is a wildcard pattern, because an id-anchored equality can never match a prefixed task id", () => {
    expect(liveTaskTailLikePattern("1300")).toBe("%-1300");
    expect((liveTaskTailLikePattern("1300") ?? "").startsWith("%")).toBe(true);
  });

  it("carries no LIKE metacharacter, so a tail can never widen its own ambiguity count", () => {
    // `%` and `_` are wildcards in LIKE; a tail that smuggles one could match unrelated ids.
    expect(liveTaskTailLikePattern("13_00%")).toBe("%-1300");
    expect(liveTaskTailLikePattern("1300; drop")).toBe("%-1300");
  });

  it("refuses to build a pattern for a tail with no digits", () => {
    expect(liveTaskTailLikePattern("abc")).toBeNull();
    expect(liveTaskTailLikePattern("")).toBeNull();
  });

  it("is the only way the count query may name the task id column", () => {
    /*
    Code-construct guard, not a prose assertion: the defect was a literal built at the call site, and a
    future edit that re-inlines `-${tail}` restores a dead arm that no test can see.
    */
    const src = readFileSync(new URL("../tasks/operator-chat-carry.ts", import.meta.url), "utf-8");
    const countFn = src.slice(src.indexOf("async function countLiveTasksCarryingTail"));
    expect(countFn.slice(0, 1200)).toContain("liveTaskTailLikePattern(tail)");
    expect(countFn.slice(0, 1200)).not.toMatch(/like\(schema\.project\.tasks\.id,\s*`-/);
    expect(countFn.slice(0, 1200)).toContain("like(schema.project.tasks.id, pattern)");
  });
});

/*
FNXC:OutsideWorkflowClosure 2026-12-01-17:58 (RUFU-1270):
The answer row of an ask-question card is NOT a closure instruction, even when its body quotes one. Measured
row msg-f04672c8 (2026-12-01T17:58:04.405Z, `metadata.questionAnswer.questionMessageId = msg-5fda6c41`): the
transport composes the body as question echo + clicked option label, and one of MY labels read
`Napíšem „zavri RUFU-1300“ (canonical id)` — canonical id inside a boundary plus the `zavri` stem, i.e. an
agent-authored sentence that a menu click would have ratified into a terminal-lane crossing.
*/
describe("question-answer rows carry no closure instruction", () => {
  const session = { id: "chat-4b3a0d88", agentId: CEO };

  it("refuses the measured answer row shape, whose words came from an agent-authored option label", () => {
    const answerRow = message({
      content: '> Q: Allow je nastavené a živé. Ako chceš dokončiť RUFU-1300? Napíšem „zavri RUFU-1300“ (canonical id)',
      metadata: { piParentLeafId: "3ab77183", questionAnswer: { questionMessageId: "msg-5fda6c41" } },
    });
    expect(proveOperatorChatCarry({ ...base, message: answerRow, session, liveTasksCarryingTail: 1 }))
      .toEqual({ resolved: false, code: "machine-authored-send" });
  });

  it("still accepts the same sentence typed by hand, without the marker", () => {
    const typed = message({ content: "zavri RUFU-1300", metadata: null });
    const verdict = proveOperatorChatCarry({ ...base, message: typed, session, liveTasksCarryingTail: 1 });
    expect(verdict.resolved).toBe(true);
  });

  /*
  FNXC:OutsideWorkflowClosure 2026-12-07-08:20 (measured row msg-960323cb, 2026-12-07T08:05:14Z):
  The operator typed a real closure order into the composer while my question card was open, so the transport
  stamped the question-answer LINK on his own sentence and the arm refused it as machine-authored. This case
  is the differential half of the fix: the SAME marker, a body with no composed echo, is the human's own
  words and must carry. The refusal above stays green for the card-composed body.
  */
  it("accepts a hand-typed order that only carries the question-answer link", () => {
    const typedWhilePending = message({
      content: "ak je pravda ze su hotove, tak zavri RUFU-1300",
      metadata: { piParentLeafId: "3ab77183", questionAnswer: { questionMessageId: "msg-5fda6c41" } },
    });
    const verdict = proveOperatorChatCarry({ ...base, message: typedWhilePending, session, liveTasksCarryingTail: 1 });
    expect(verdict).toMatchObject({ resolved: true, via: "operator-chat-message", namedBy: "canonical-id" });
  });

  it("still refuses the card-composed body even when the answer text alone would satisfy every arm", () => {
    const composed = message({
      content: `> Q: Ako mam zavriet RUFU-1300? zavri RUFU-1300`,
      metadata: { questionAnswer: { questionMessageId: "msg-5fda6c41" } },
    });
    expect(proveOperatorChatCarry({ ...base, message: composed, session, liveTasksCarryingTail: 1 }))
      .toEqual({ resolved: false, code: "machine-authored-send" });
  });
});
