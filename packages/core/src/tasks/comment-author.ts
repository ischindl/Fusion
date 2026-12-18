/*
FNXC:CommentPlannerContext 2026-12-17-18:36 (RUFU-1105):
The planner's mandatory `## User Comments` section used to be built by comparing each comment's stored
author against the literal "user" at every reader (triage prompt, spec-approval fingerprint, post-comment
re-triage, delivery-confirmation filters). Each transport wrote its own author string - the CLI wrote the
shell's $USER, the dashboard wrote "user" - so an operator's terminal comment could never satisfy a
magic-string equality and was silently excluded from the one prompt section the planner MUST address.

This module is the single strict predicate for "is this comment an operator instruction":
- `OPERATOR_COMMENT_AUTHOR` is the canonical operator identity every write surface stores by default.
- `isOperatorCommentAuthor` trims and compares to that constant. `undefined`, `""`, whitespace-only,
  "agent", "system", and any display name are NOT operator class.
- `describeOperatorCommentAuthor` labels a row's class (`operator` | `agent` | `attribution`) for CLI
  listing output.

TWO deliberate boundaries, both encoded by NOT being built on them:
1. RUFU-920's write-side session authentication (`packages/cli/src/comment-author.ts` resolver) owns
   "who may claim a human identity in this shell". That classification runs BEFORE a write; this
   predicate runs AFTER, on every reader. No session/process detection belongs here.
2. `taskCommentAuthorType` (`tasks/task-comment-delivery.ts`) is the LOOSER fail-open inbox-ROUTING
   vocabulary: it maps ""/"cli"/"operator"/unknown authors to "user" so an operator's own steering
   never loses its wake. That is the opposite direction - this predicate maps them to non-operator -
   so this module is its sibling, never a wrapper over it.

Documented exceptions that keep their own literal and are NOT unified here: the closure-authorization
check in `task-store/closure-ops.ts` (deliberately looser, security-sensitive), `taskCommentAuthorType`
itself, and `task-store/reset-lifecycle.ts` (document/revision authorship, not comments).
*/

/** The canonical author string an operator-authenticated surface stores for an operator comment. */
export const OPERATOR_COMMENT_AUTHOR = "user";

/**
 * The fixed short class labels used for listing output.
 * - `operator`: the row satisfies `isOperatorCommentAuthor` and reaches the planner's mandatory section.
 * - `agent`: the row names an agent or system identity (agent, agent-*, system) and never reaches it.
 * - `attribution`: anything else (a display name, blank, undefined) - recorded as third-party
 *   attribution, not as the operator's own instruction.
 */
export type OperatorCommentAuthorClass = "operator" | "agent" | "attribution";

/**
 * True only for a string that trims to exactly the canonical operator author. Whitespace-padded
 * `" user "` counts; `undefined`, `""`, `"agent"`, `"system"`, and display names do not.
 */
export function isOperatorCommentAuthor(author: unknown): boolean {
  return typeof author === "string" && author.trim() === OPERATOR_COMMENT_AUTHOR;
}

/**
 * Classify an author string for display: `operator` for the canonical identity, `agent` for agent or
 * system identities (the vocabulary RUFU-920's agent arm accepts), `attribution` for everything else
 * including blank, undefined, and non-string values.
 */
export function describeOperatorCommentAuthor(author: unknown): OperatorCommentAuthorClass {
  if (isOperatorCommentAuthor(author)) return "operator";
  if (typeof author === "string") {
    const normalized = author.trim().toLowerCase();
    if (normalized.startsWith("agent") || normalized === "system") return "agent";
  }
  return "attribution";
}