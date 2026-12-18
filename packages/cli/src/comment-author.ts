import { taskCommentAuthorType, OPERATOR_COMMENT_AUTHOR } from "@fusion/core";
import { isAgentShellSession } from "./move-caller.js";

/*
FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
A comment an agent wrote through this CLI used to land on the card under the OPERATOR's name: bin.ts built
the author from `process.env.USER`, i.e. from the OS account of whoever owns the machine, and RUFU-693
stored two agent comments as `schindler` while only an agent session was live - one of them made the engine
write "User comment invalidated spec approval" and re-triage the card on a sentence no human typed.

The single authority for "who may claim a human identity" is this resolver. It classifies the process FIRST
(reusing the operator-vs-agent predicate `move-caller.ts` documents, RUFU-406) and only then picks the
author:
- operator terminal: today's contract byte-for-byte (comment: explicit, else USER, else LOGNAME, else
  "user"; steer: explicit, else "user"). Never refused.
- agent session: the explicit author must resolve to a NON-human class under the repo's existing
  `taskCommentAuthorType` vocabulary (agent, agent-*, system). An absent, blank, or human-named author is
  refused with COMMENT_AUTHOR_UNPROVEN - never a second author classifier.

RESIDUAL LIMIT, stated not papered over (same shape as move-caller.ts's own contract): a shell that carries
neither pi's markers nor FUSION_AGENT_SESSION reads as an operator terminal. That is under-attribution,
never over-attribution of human authority. This is attribution, not authentication: an agent that hand-rolls
`USER=x fn task comment ...` forges the author string exactly as `callerKind` forgery works today, and that
is out of scope for this card.
*/

/** The fixed refusal code. One exported constant - never a duplicated literal in a producer or matcher. */
export const COMMENT_AUTHOR_UNPROVEN = "COMMENT_AUTHOR_UNPROVEN";

/**
 * The engine-side agent-session marker. `buildInjectedRuntimeEnv` and the graph-node env builders inject
 * it as `"1"` into every task-scoped agent shell, so the CLI classifies its own shell without depending on
 * pi's markers (a non-pi runtime still reads as an agent session). It is deliberately NOT in the daemon's
 * own process env: the daemon's board writes must stay operator-class (the invariant move-caller.ts
 * records). The shared truth is the literal plus one test on each side pinning the name.
 */
export const FUSION_AGENT_SESSION_MARKER = "FUSION_AGENT_SESSION";

export type CommentAuthorResolution =
  | { ok: true; author: string; callerKind: "operator-cli" | "agent-cli" }
  | { ok: false; code: typeof COMMENT_AUTHOR_UNPROVEN; callerKind: "agent-cli" };

export type CommentAuthorKind = "comment" | "steer";

/**
 * Resolve who a comment/steer write may be authored as. `env` is injectable so the classification is
 * asserted without touching real process state.
 */
export function resolveCommentAuthor(input: {
  kind: CommentAuthorKind;
  explicit?: string;
  env: NodeJS.ProcessEnv;
}): CommentAuthorResolution {
  if (!isAgentShellSession(input.env)) {
    /*
    FNXC:CliOperatorIdentity 2026-12-17-18:36 (RUFU-1105):
    The operator arm no longer consults USER/LOGNAME for the DEFAULT author. An OS account name is not an
    identity assertion: with $USER=schindler the stored author could never satisfy the planner's operator
    predicate (the canonical identity is OPERATOR_COMMENT_AUTHOR from core), so every terminal comment was
    silently excluded from the mandatory ## User Comments section while the command still reported success.
    The default is now the canonical operator identity for BOTH kinds. An explicit --author is still honored
    verbatim (it records attribution, which describeOperatorCommentAuthor labels honestly). The agent arm,
    the refusal vocabulary, and the session classification below are RUFU-920's merged contract and stay
    byte-identical.
    */
    const author = input.explicit || OPERATOR_COMMENT_AUTHOR;
    return { ok: true, author, callerKind: "operator-cli" };
  }

  // Agent arm: accept the explicit author only when the repo's existing vocabulary says it is not human.
  // `taskCommentAuthorType("")`/undefined resolve to "user", so absent and blank are refused by construction.
  const explicit = input.explicit?.trim();
  if (explicit && taskCommentAuthorType(explicit) !== "user") {
    return { ok: true, author: explicit, callerKind: "agent-cli" };
  }
  return { ok: false, code: COMMENT_AUTHOR_UNPROVEN, callerKind: "agent-cli" };
}