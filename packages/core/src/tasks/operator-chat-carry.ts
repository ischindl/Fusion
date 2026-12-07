/*
FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
Third durable carrier of a human closure authorization: the operator's own chat message.

Operator requirement (verbatim, 2026-11-24, RUFU-1144): "Mame ulohu ktora by umoznovala externe spracovanu
kartu dat do done z lubovolnej line? Teraz to bezne riesime cez soft delete ale tym padom nevidim v done ze
bolo spravene."

Operator requirement (verbatim, 2026-12-01T13:44Z, direct chat): "moja poziadavka bola aby si mal moznost ty
ako CEO uzatvarat ulohy mimo lane ... ak to tak nie je, tak to tak uprav."

Operator requirement (verbatim, 2026-12-01T15:33Z, direct chat): "naco je tam ten moj approve ked uz raz som
ta o to cez chat explicitne poziadal?"

That last sentence is the design change. Before it, the closure seam knew two carriers it could read back as
durable human rows — a card comment authored by a human and a redeemed approval request bound to the card —
so an instruction the operator gave in chat had nowhere to be pointed at and the seam refused. The refusal was
never about distrust of the operator; it was about the shape the code could read, and the shape it could not
read was the row the operator actually wrote.

Why a chat row is a legitimate carrier rather than a weaker one: `project.chat_messages` rows with
`role = 'user'` are written by transports a human drives (dashboard HTTP send, room send, CLI chat), and NO
agent tool can mint one. Measured 2026-12-01 on this checkout: the only engine-side writer of a chat message
is `SelfHealingManager`'s stale-generation recovery (`packages/engine/src/self-healing.ts`
`reconcile-stale-in-flight-chat-generations`) and it writes `role: "assistant"`, never `user`; the
machine-initiated re-sends (auto-retry, `restart-recovery`) are marked in metadata and are excluded here. The
board's own laundering hole (RUFU-1269: `fn task comment` accepting `--author user` from an agent shell) sits
on the COMMENT path, which is exactly why the comment carrier needs this second door and not the reverse.

What keeps this a per-card carry instead of a standing intent — the reason RUFU-1144 rejected chat claims the
first time, and the rejection stays true for every message that does not pass these five arms:
1. `role === "user"`, unmarked by any machine marker;
2. the message sits in a session bound to the agent that is acting, so one agent cannot quote another agent's
   conversation into a closure;
3. the message NAMES this card — the canonical id inside a boundary, or the numeric id tail proven unique on
   the live board — so one sentence can never authorize a card it did not name;
4. the same message carries a closure verb, so a question about a card ("pozi 1300, co si myslis") is not an
   instruction to close it;
5. the message is inside a bounded age window, so an old quote cannot be dug up later.
*/
import { and, count, isNull, like } from "drizzle-orm";
import * as schema from "../postgres/schema/index.js";
import { taskProjectScope, type AsyncDataLayer } from "../postgres/data-layer.js";
import * as asyncChatStore from "../async-stores/async-chat-store.js";

/**
 * How far back a chat instruction stays a carry. Seven days is deliberately generous (an operator may ask
 * once and the closer may run after a review cycle) and deliberately finite: an undated quote re-usable
 * forever is the standing intent RUFU-1144 refuses, and the age bound is what makes the "names the card"
 * arm honest instead of permanent.
 */
export const OPERATOR_CHAT_CARRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Closure verbs in the languages this board's operators actually write in, matched as lowercase stems
 * ("uzatv" covers uzavriet/uzatváranie/uzavřít; "clos" covers close/closed/closing). A message that names a
 * card without any of these asks about it rather than ordering it closed.
 *
 * FNXC:OutsideWorkflowClosureVerbVocabulary 2026-12-07-01:35 (measured on this board, not invented):
 * The list held perfective stems only, and matching ran over the RAW sentence, so an operator's own typed
 * order — `msg-248d8bda` (2026-12-07T01:28:15Z): "prejdi vsetky karty co tvrdia ze maju uz dodanu robotu v
 * todo a pozatvaraj ich aj ak je pravda co tvrdia" — carried no stem and died on the verb arm. Two separate
 * gaps sit behind that one row:
 * 1. ASPECT: `zatvor` is perfective. Slovak orders are frequently imperfective/pluralizated
 *    ("pozatváraj", "zatváraj", "zavierať"), whose stem is `zatvar`/`zavier`, and no substring of those
 *    contains `zatvor`.
 * 2. DIACRITICS: `toLowerCase()` does not fold, so "zatváraj" never even reaches an ascii stem.
 * Both are fixed here rather than at a call site, because this constant is the ONE vocabulary the naming
 * arm shares — a stem widened in a caller would be a second, drift-prone copy of the rule this file owns.
 *
 * Honest bound on what this buys: the verb arm is ONE of five, and each addition below only makes an
 * explicit order classifiable. A sentence that carries a verb but names no card still refuses on
 * `card-not-named` (arm 3), which is what keeps a class-level instruction like the measured one from
 * becoming the standing intent RUFU-1144 refuses. Known over-acceptance inherited from the substring match
 * and deliberately NOT changed in this pass: a negated instruction ("nezavri to, ešte nie") contains
 * `zavri` and passes this arm — the naming arm, the session-binding arm and the human-role arm are what
 * carry the weight, and a negation-aware arm would need its own measured corpus before it earns a place.
 */
export const OPERATOR_CHAT_CLOSURE_VERB_STEMS = ["clos", "finalize", "finish", "zavri", "zatvor", "uzavri", "uzatv", "zatvar", "zavier"] as const;

/*
FNXC:OutsideWorkflowClosure 2026-12-01-17:58 (RUFU-1270):
`questionAnswer` joined this list from a measured row, not from theory. `msg-f04672c8` (this session,
2026-12-01T17:58:04.405Z) carries `metadata.questionAnswer.questionMessageId` and its body is the transport's
composition: the question echo plus the option label the human clicked — one label read
`Napíšem „zavri RUFU-1300“ (canonical id)`. That row passes the naming arm (canonical id inside a boundary)
and the verb arm (`zavri`) on words AN AGENT WROTE. Accepting it would mean the closure instruction is
minted by the agent's own option label and ratified by a menu click, which is the laundering this seam
exists to refuse; the human chose a route, he did not type an order.

The exclusion is at the metadata arm, not a content heuristic: a real typed sentence stays valid whether or
not it quotes the same words, and the carrier a menu-click SHOULD use already exists and is per-card by
construction — a human comment or a redeemed approval request, both bound to the task row in the database.
*/
const MACHINE_SEND_MARKERS = ["autoRetry", "systemInitiated", "recoveredFromStaleGeneration", "senderAgentId"] as const;

/**
 * `metadata.questionAnswer` is the ONE key that is a LINK, not an origin, so it gets its own arm.
 *
 * FNXC:OutsideWorkflowClosure 2026-12-07-08:20 (measured on this board, msg-960323cb):
 * `withQuestionAnswerLink` stamps that key on EVERY user send made while a question card is pending — see
 * `packages/dashboard/src/chat.ts` (`resolveOutgoingQuestionAnswerLink` feeding `addMessage(role: "user")`).
 * Two different rows therefore share it:
 * 1. The card's own submit, whose body the CLIENT composes: question echo + option label
 *    (`packages/dashboard/app/utils/parseQuestionToolCall.ts`, `formatQuestionAnswer`). An option label is
 *    AGENT-authored text, which is the laundering RUFU-1270 exists to refuse.
 * 2. A sentence the operator typed into the composer while my question card happened to be open
 *    (`msg-960323cb`, 2026-12-07T08:05:14Z: `ak je pravda ze su hotove, tak zavri RUFU-653 RUFU-1169
 *    RUFU-1336 RUFU-1385`). Raw human text, no echo — and it died on `machine-authored-send`, refusing the
 *    operator's own typed order for the shape of the widget that was on his screen.
 * The arm therefore reads the writer's own signature: the composed card answer carries the echo prefix, a
 * hand-typed sentence does not. The other four markers stay blanket refusals — those ARE origin stamps.
 */
const QUESTION_ANSWER_METADATA_KEY = "questionAnswer";

/**
 * The prefix `formatQuestionAnswer` glues in front of every composed answer. Cross-package literal, so it is
 * pinned from the writer's side by `packages/dashboard/app/__tests__/question-answer-echo-prefix.test.ts`:
 * a card submit whose shape this arm refuses must never be re-describable by an editor in the client.
 */
export const QUESTION_ANSWER_ECHO_PREFIX = "> Q: ";

export type OperatorChatCarryRefusal =
  | "chat-store-unavailable"
  | "message-not-found"
  | "session-not-found"
  | "role-not-user"
  | "machine-authored-send"
  | "session-agent-mismatch"
  | "closing-agent-unproven"
  | "message-too-old"
  | "card-not-named"
  | "tail-unproven"
  | "tail-ambiguous";

export type OperatorChatCarryVerdict =
  | { resolved: true; via: "operator-chat-message"; sessionId: string; messageId: string; namedBy: "canonical-id" | "unique-numeric-tail" }
  | { resolved: false; code: OperatorChatCarryRefusal };

/** The projection of `project.chat_messages` this classifier may read. */
export interface OperatorChatCarryMessage {
  id: string;
  sessionId: string;
  role: string;
  content: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

/**
 * `liveTasksCarryingTail` is only consulted when the message carries no canonical id. It must be the count of
 * LIVE (not soft-deleted) tasks whose id ends with `-${tail}`; anything other than exactly one, and not that
 * one being the card named by the caller, refuses. Absence of the number is not a pass — a tail arm without a
 * measured count is a guess about what "1300" meant.
 */
export interface OperatorChatCarryProofInput {
  taskId: string;
  /**
   * The agent the closure is being carried by. `null` means a human principal is acting (a CLI close), for
   * whom the session-binding arm does not apply; `undefined` means nobody proved who the human addressed,
   * which refuses rather than falls through.
   */
  closingAgentId: string | null;
  nowMs: number;
  maxAgeMs?: number;
  message?: OperatorChatCarryMessage | null;
  session?: { id: string; agentId: string } | null;
  liveTasksCarryingTail?: number;
}

/** Canonical id inside an id boundary: `RUFU-1001` must never match inside `RUFU-10011`. */
function namesCanonicalId(content: string, taskId: string): boolean {
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![0-9A-Za-z-])`).test(content);
}

/** The numeric tail of a task id (`RUFU-1300` → `1300`), or null for an id without one. */
export function numericIdTail(taskId: string): string | null {
  const match = /(\d+)$/.exec(taskId);
  return match ? match[1] : null;
}

/** A bounded occurrence of the bare tail digits: not part of a longer number, not an id's own suffix. */
function namesNumericTail(content: string, tail: string): boolean {
  const escaped = tail.replace(/\D/g, "");
  if (!escaped) return false;
  return new RegExp(`(?<![0-9A-Za-z-])${escaped}(?![0-9])`).test(content);
}

function carriesClosureVerb(content: string): boolean {
  /*
  FNXC:OutsideWorkflowClosureVerbVocabulary 2026-12-07-01:35: fold Latin diacritics before the substring
  test so one ascii stem serves both spellings an operator may type ("zatváraj" and "pozatvaraj"). NFD
  decomposition + combining-mark strip is the fold that does not need a locale table; stems themselves stay
  ascii, so every entry in the vocabulary remains readable as written.
  */
  const folded = content.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  return OPERATOR_CHAT_CLOSURE_VERB_STEMS.some((stem) => folded.includes(stem));
}

/** True when metadata proves the send was authored by the machine rather than by a human hand. */
function isMachineSend(message: { metadata?: Record<string, unknown> | null; content: string }): boolean {
  const metadata = message.metadata;
  if (!metadata) return false;
  for (const marker of MACHINE_SEND_MARKERS) {
    if (metadata[marker]) return true;
  }
  /*
  FNXC:OutsideWorkflowClosure 2026-12-07-08:20: the question-answer LINK refuses only the composed body.
  A hand-typed send that merely answers a pending question keeps its authority (see the marker block above).
  */
  if (metadata[QUESTION_ANSWER_METADATA_KEY] && message.content.includes(QUESTION_ANSWER_ECHO_PREFIX)) return true;
  // A reason-carrying user send is a system-originated continuation (restart-recovery, auto-retry):
  // `chat-question-link.ts` names `userMessageMetadata.reason` as exactly this class.
  return typeof metadata.reason === "string" && metadata.reason.trim().length > 0;
}

/**
 * Pure classifier — no store, no clock of its own, closed refusal vocabulary. Everything a caller must trust
 * about a chat carry is decided here so the shape is testable without a database.
 */
export function proveOperatorChatCarry(input: OperatorChatCarryProofInput): OperatorChatCarryVerdict {
  const { message, session, taskId, closingAgentId } = input;
  if (closingAgentId === undefined) return { resolved: false, code: "closing-agent-unproven" };
  if (!message) return { resolved: false, code: "message-not-found" };
  if (message.role !== "user") return { resolved: false, code: "role-not-user" };
  if (isMachineSend(message)) return { resolved: false, code: "machine-authored-send" };
  if (!session) return { resolved: false, code: "session-not-found" };
  /*
  FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
  The session's bound agent must be the acting agent. Without this arm any agent that learns a message id
  could spend a human sentence addressed to a different agent.
  */
  if (closingAgentId !== null && session.agentId !== closingAgentId) return { resolved: false, code: "session-agent-mismatch" };
  const createdAtMs = Date.parse(message.createdAt);
  const maxAgeMs = input.maxAgeMs ?? OPERATOR_CHAT_CARRY_MAX_AGE_MS;
  if (!Number.isFinite(createdAtMs) || input.nowMs - createdAtMs > maxAgeMs || createdAtMs > input.nowMs) {
    return { resolved: false, code: "message-too-old" };
  }
  if (!carriesClosureVerb(message.content)) return { resolved: false, code: "card-not-named" };
  if (namesCanonicalId(message.content, taskId)) {
    return { resolved: true, via: "operator-chat-message", sessionId: message.sessionId, messageId: message.id, namedBy: "canonical-id" };
  }
  const tail = numericIdTail(taskId);
  if (!tail || !namesNumericTail(message.content, tail)) {
    /* No naming token at all: the sentence was about something else, or was a standing intent. */
    return { resolved: false, code: "card-not-named" };
  }
  if (input.liveTasksCarryingTail === undefined) {
    /* The tail is named but nothing counted what else could answer to it. Unproven is not proven unique. */
    return { resolved: false, code: "tail-unproven" };
  }
  if (input.liveTasksCarryingTail !== 1) return { resolved: false, code: "tail-ambiguous" };
  return { resolved: true, via: "operator-chat-message", sessionId: message.sessionId, messageId: message.id, namedBy: "unique-numeric-tail" };
}

/*
FNXC:OutsideWorkflowClosure 2026-12-01-17:48 (RUFU-1270):
The LIKE pattern lives here, alone, because shipping it inline made the tail arm DEAD and every test stayed
GREEN. `LIKE '-1300'` carries no wildcard, so it is an equality test on a task whose id IS `-1300` and it
never matches `RUFU-1300`; the count answered 0, `liveTasksCarryingTail !== 1` held, and the arm refused the
very population it exists to carry — the operator's real sentence ("ako CEO zavri 1300") was rejected as
`tail-ambiguous` by a query that had counted nothing.

Every classifier test passed because each one INJECTED `liveTasksCarryingTail: 1` — the number the query was
supposed to produce. A seam that accepts a fact as an argument cannot fail on the code that computes that
fact; this helper is the part that is worth pinning.

Digits only, so no `LIKE` metacharacter (`%`, `_`) can enter from a tail: an id tail is `\d+` by construction
(`numericIdTail`), and a tail with no digits has nothing to be ambiguous about and gets no pattern.
*/
export function liveTaskTailLikePattern(tail: string): string | null {
  const digits = tail.replace(/\D/g, "");
  return digits ? `%-${digits}` : null;
}

/** Live (not soft-deleted) tasks whose id ends with `-${tail}` — the ambiguity the tail arm must disprove. */
async function countLiveTasksCarryingTail(asyncLayer: AsyncDataLayer, tail: string): Promise<number> {
  const pattern = liveTaskTailLikePattern(tail);
  /* No pattern is not "no matches": returning 0 here would read as "proved not unique" only by accident.
     The arm refuses on any count other than 1, and 0 refuses, so the fail-closed direction is the safe one. */
  if (!pattern) return 0;
  const rows = await asyncLayer.db
    .select({ count: count() })
    .from(schema.project.tasks)
    .where(and(
      like(schema.project.tasks.id, pattern),
      taskProjectScope(asyncLayer),
      isNull(schema.project.tasks.deletedAt),
    ));
  return rows[0]?.count ?? 0;
}

/*
FNXC:OutsideWorkflowClosure 2026-12-02-00:26:
Classifies a chat row the caller already fetched, so the lazy tail-count arm and the five classifier arms
live in ONE function for every reader. That body was inline in `readOperatorChatCarry` while exactly one
caller existed; a discovery pass that re-wrote the count is how RUFU-1270's dead `LIKE '-1300'` predicate
would be reproduced, and the reason it stayed green then was that every test injected the count.
*/
async function classifyFetchedCarry(
  asyncLayer: AsyncDataLayer,
  args: {
    message: { id: string; sessionId: string; role: string; content: string; metadata?: Record<string, unknown> | null; createdAt: string };
    session: { id: string; agentId: string } | null | undefined;
    taskId: string;
    closingAgentId: string | null;
    nowMs: number;
  },
): Promise<OperatorChatCarryVerdict> {
  const { message, session, taskId, closingAgentId, nowMs } = args;
  let liveTasksCarryingTail: number | undefined;
  if (message.role === "user" && !isMachineSend(message) && !namesCanonicalId(message.content, taskId)) {
    const tail = numericIdTail(taskId);
    if (tail && namesNumericTail(message.content, tail)) {
      liveTasksCarryingTail = await countLiveTasksCarryingTail(asyncLayer, tail);
    }
  }
  return proveOperatorChatCarry({
    taskId,
    closingAgentId,
    nowMs,
    message: {
      id: message.id,
      sessionId: message.sessionId,
      role: message.role,
      content: message.content,
      metadata: message.metadata ?? null,
      createdAt: message.createdAt,
    },
    session: session ? { id: session.id, agentId: session.agentId } : null,
    liveTasksCarryingTail,
  });
}

/**
 * How far a discovery pass reaches: the three most recently active sessions bound to the acting agent and the
 * twelve most recent human turns inside each. Bounds, not heuristics — an unbounded scan of an operator's
 * whole transcript history is a search for a quote, and RUFU-1144 refuses a standing intent.
 */
export const OPERATOR_CHAT_CARRY_SCAN_SESSIONS = 3;
export const OPERATOR_CHAT_CARRY_SCAN_TURNS = 12;

/** A discovery verdict: the classifier's own verdict for the newest qualifying row, or that no row qualified. */
export type OperatorChatCarryDiscovery =
  | OperatorChatCarryVerdict
  | { resolved: false; code: "chat-store-unavailable" | "no-qualifying-message" };

/**
 * Answers "did the operator order THIS card closed, in a conversation with THIS agent?" without being handed a
 * message id — which is what a permission gate that runs BEFORE the closure tool must ask, because the tool
 * has not run yet and no caller has named a row.
 *
 * Selection, never authority: every candidate is classified by the same `proveOperatorChatCarry` arms
 * `readOperatorChatCarry` applies, and the session list is already filtered to sessions bound to this agent,
 * so a discovery pass can point at the door but cannot widen it. Candidates are ordered newest-first across
 * the scanned sessions and the first resolved row wins; nothing qualifies, nothing is found.
 */
export async function findOperatorChatCarryForAgent(
  asyncLayer: AsyncDataLayer | undefined | null,
  args: { taskId: string; agentId: string; nowMs?: number },
): Promise<OperatorChatCarryDiscovery> {
  if (!asyncLayer) return { resolved: false, code: "chat-store-unavailable" };
  const nowMs = args.nowMs ?? Date.now();
  const projectId = asyncLayer.projectId ?? undefined;
  const sessions = (await asyncChatStore.listChatSessions(asyncLayer.db, {
    projectId,
    agentId: args.agentId,
  })).slice(0, OPERATOR_CHAT_CARRY_SCAN_SESSIONS);
  const candidates: Array<{
    message: { id: string; sessionId: string; role: string; content: string; metadata?: Record<string, unknown> | null; createdAt: string };
    session: { id: string; agentId: string };
  }> = [];
  for (const session of sessions) {
    // Fetch a wider page than the turn bound: `role` is not a SQL filter here, so the human turns are the
    // subset, and a session that is mostly assistant turns must still reach twelve of the operator's.
    const messages = await asyncChatStore.getChatMessages(asyncLayer.db, session.id, { limit: OPERATOR_CHAT_CARRY_SCAN_TURNS * 4, order: "desc" }, projectId);
    for (const message of messages.filter((entry) => entry.role === "user").slice(0, OPERATOR_CHAT_CARRY_SCAN_TURNS)) {
      candidates.push({ message, session });
    }
  }
  candidates.sort((a, b) => Date.parse(b.message.createdAt) - Date.parse(a.message.createdAt));
  for (const candidate of candidates) {
    const verdict = await classifyFetchedCarry(asyncLayer, {
      message: candidate.message,
      session: candidate.session,
      taskId: args.taskId,
      closingAgentId: args.agentId,
      nowMs,
    });
    if (verdict.resolved) return verdict;
  }
  return { resolved: false, code: "no-qualifying-message" };
}

/**
 * Reads the carrier out of the durable rows and classifies it. A store without an async layer cannot carry a
 * chat instruction at all and says so with its own code rather than pretending the message did not exist.
 */
export async function readOperatorChatCarry(
  asyncLayer: AsyncDataLayer | undefined | null,
  args: { messageId: string; taskId: string; closingAgentId: string | null; nowMs?: number },
): Promise<OperatorChatCarryVerdict> {
  if (!asyncLayer) return { resolved: false, code: "chat-store-unavailable" };
  const nowMs = args.nowMs ?? Date.now();
  const message = await asyncChatStore.getChatMessage(asyncLayer.db, args.messageId, asyncLayer.projectId ?? undefined);
  if (!message) return { resolved: false, code: "message-not-found" };
  const session = await asyncChatStore.getChatSession(asyncLayer.db, message.sessionId);
  return classifyFetchedCarry(asyncLayer, {
    message,
    session,
    taskId: args.taskId,
    closingAgentId: args.closingAgentId,
    nowMs,
  });
}
