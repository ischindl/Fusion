import type { MoveTaskOptions, TaskCommentOrigin } from "@fusion/core";

/**
 * FNXC:CompleteColumnGateEvidence 2026-10-11-19:35 (RUFU-406):
 * How the CLI transport classifies WHO is holding the keyboard for a board move, so the refusal row
 * can tell an agent's shell from a human terminal. Measured 2026-09-29: RUFU-389 was carried into the
 * terminal lane by an agent's `fn task move` while its only gate row was `plan-review / APPROVE` — zero
 * `code-review` rows — and the durable record read `moveSource:"user"`, which is the INTENT contract
 * (`fn task move` is a board action, so it is honest) but says nothing about the principal. This is the
 * provenance half of that gap; it never gates, because a card with no gate evidence is refused for an
 * operator and an agent alike.
 *
 * THE MARKER IS UPSTREAM-DOCUMENTED, NOT INVENTED. Pi (the runtime that hosts every Fusion agent
 * session) injects `PI_SESSION_ID` / `PI_SESSION_FILE` into its LLM-callable `bash` tool and deletes
 * them from the inherited environment first, so a nested or spoofed value cannot survive a spawn; its
 * own docs state they are NOT injected into a human's `!` / `!!` shell escape
 * (`@earendil-works/pi-coding-agent` `docs/environment-variables.md`, `core/tools/bash.js`). Presence
 * therefore means "this process was spawned by a coding agent's shell tool".
 *
 * THE LIMITS ARE PART OF THE CONTRACT, stated rather than papered over:
 * - Only the principal is labelled, never the verdict — see above.
 * - A shell that strips the variables reads as `operator-cli` for MOVE provenance only: the move
 *   refusal is identical either way, so stripping buys nothing there. It is NOT safe for the doors
 *   that consume the same markers as an authority input (the comment origin and the close-outside
 *   transport refusal): those fail closed - resolveCliCommentOrigin stamps `unknown` without a
 *   positive interactive-terminal proof - so stripping the markers no longer yields operator-class
 *   anywhere.
 * - A runtime that does not export these variables (a non-Pi executor CLI) reads as `operator-cli`
 *   today; that is under-attribution, never over-attribution of human authority.
 * - The value is an id (the session id), never prose, and it is NOT a Fusion `agentId`: no marker in a
 *   shell environment carries one. An operator resolves the owner through the `sessionFile` persisted
 *   on the task/agent row, which this id matches.
 */

/** Session-identity markers exported by the hosting coding-agent shell (see header). */
const SESSION_ID_MARKERS = ["PI_SESSION_ID", "PI_SESSION_FILE"] as const;

/*
FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
The agent-shell CLASS predicate now also reads the engine-injected marker `FUSION_AGENT_SESSION` (value
"1"), so a non-pi task session (graph-node CLI shells) is classified as an agent shell too. The marker
proves the CLASS only: `SESSION_ID_MARKERS` stays a pi-only list and `moveCallerPrincipal.sessionId` is
never invented from `FUSION_AGENT_SESSION` - a principal id of "1" in a RUFU-406 row would be a fabrication.
The daemon's own process env deliberately does NOT carry the marker, keeping daemon board writes operator-class.
*/
const AGENT_SHELL_MARKERS = [...SESSION_ID_MARKERS, "FUSION_AGENT_SESSION"] as const;

/**
 * True when the environment marks this process as spawned inside an agent shell: any pi session marker or
 * the engine-injected `FUSION_AGENT_SESSION`, after trimming (a blank value proves nothing). Single class
 * predicate for the CLI - `comment-author.ts` imports this rather than growing a second one.
 */
export function isAgentShellSession(env: Record<string, string | undefined>): boolean {
  return AGENT_SHELL_MARKERS.some((marker) => !!env[marker]?.trim());
}

/*
FNXC:CommentOrigin 2026-12-20-17:11 (RUFU-1269):
The CLI origin is a transport fact, not an author assertion. It uses the same shell predicate as the
author resolver, so a pi or engine agent shell is always agent-shell; no request body or --author
value can choose the origin.

FNXC:CommentOrigin 2026-12-20-19:50 (RUFU-1269 remediation, code-review P0):
The origin FAILS CLOSED. The absence of the session markers proves nothing about who holds the
keyboard - they are plain environment variables the calling shell strips - so an unmarked shell is
operator-terminal ONLY with a positive, non-environment proof of an interactive human terminal: a
real TTY on both standard streams (process.stdin/process.stdout.isTTY, injectable for tests).
Anything else stamps "unknown", which the closure gate refuses with
`authorization-origin-unauthenticated`. Residual limit, stated like RUFU-406 states its own: a shell
that strips the markers AND allocates a pseudo-terminal reads as operator-terminal; the origin is
then visible on the record, the audit row and the card, and the board (board-http) remains the
authenticated surface.
*/
export type CliTerminalProof = { stdinIsTTY?: boolean; stdoutIsTTY?: boolean };

export function resolveCliCommentOrigin(
  env: Record<string, string | undefined> = process.env,
  terminal: CliTerminalProof = { stdinIsTTY: process.stdin.isTTY, stdoutIsTTY: process.stdout.isTTY },
): TaskCommentOrigin {
  if (isAgentShellSession(env)) return "agent-shell";
  return terminal.stdinIsTTY && terminal.stdoutIsTTY ? "operator-terminal" : "unknown";
}

export type MoveCallerClassification = {
  moveCallerSurface: NonNullable<MoveTaskOptions["moveCallerSurface"]>;
  moveCallerPrincipal?: { sessionId?: string };
};

/**
 * Classify a CLI board move from the process environment. `env` is injectable so the classification is
 * asserted without touching real process state; an empty environment is the human-terminal case.
 */
export function classifyCliMoveCaller(
  env: Record<string, string | undefined> = process.env,
): MoveCallerClassification {
  // The surface class comes from the widened predicate (pi markers OR the engine marker, RUFU-920);
  // the principal stays pi-only, so the engine marker proves the class and never a session id.
  if (!isAgentShellSession(env)) return { moveCallerSurface: "operator-cli" };
  for (const marker of SESSION_ID_MARKERS) {
    const value = env[marker]?.trim();
    if (!value) continue;
    // `PI_SESSION_FILE` is an absolute path; only the session id (its basename without extension) is
    // durable-record safe — run-audit metadata carries ids, never paths. A path with no usable stem still
    // proves the CLASS (the variable exists), so the surface is not downgraded; the principal just carries
    // no id rather than a fabricated one.
    const sessionId = marker === "PI_SESSION_FILE" ? basenameSessionId(value) : value;
    return { moveCallerSurface: "agent-cli", moveCallerPrincipal: sessionId ? { sessionId } : {} };
  }
  // Agent shell proved by the engine marker alone: class is agent-cli, principal carries no session id.
  return { moveCallerSurface: "agent-cli" };
}

/** `…/2026-10-10T21-54-06-556Z_01a127cf-….jsonl` → `2026-10-10T21-54-06-556Z_01a127cf-…`. */
function basenameSessionId(sessionFile: string): string | undefined {
  const base = sessionFile.split(/[\\/]/).pop();
  if (!base) return undefined;
  return base.replace(/\.jsonl$/i, "") || undefined;
}

/** Move options every `fn task move`-class CLI write carries: the intent contract plus provenance. */
export function cliMoveCallerOptions(
  env: Record<string, string | undefined> = process.env,
): Pick<MoveTaskOptions, "moveCallerSurface" | "moveCallerPrincipal"> {
  const { moveCallerSurface, moveCallerPrincipal } = classifyCliMoveCaller(env);
  return moveCallerPrincipal ? { moveCallerSurface, moveCallerPrincipal } : { moveCallerSurface };
}
