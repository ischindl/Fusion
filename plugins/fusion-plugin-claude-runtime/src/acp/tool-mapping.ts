/* Vendored ACP client from fusion-plugin-acp-runtime — see ./VENDORED.md (FNXC:ClaudeAcp 2026-07-11-16:00). */
// Pure helpers mapping ACP `ToolCall` metadata into the display name + args
// shape Fusion's `onToolStart`/`onToolEnd` callbacks expect.
//
// ACP's `kind` is agent-defined, optional, and partial (U4). These helpers must
// never throw on missing/odd input — a missing title falls back to a label
// derived from `kind`, and a missing/non-object `rawInput` normalizes to `{}`.

import type { ToolKind } from "@agentclientprotocol/sdk";
/*
FNXC:MergeLaneEvidence 2026-12-16-11:05 (RUFU-1289):
The sanitize helpers bound the terminal-callback payload helpers below (see their doc comments).
*/
import { boundString, stripControlSequences } from "./sanitize.js";

/** Human-readable labels for each ACP `ToolKind`. */
const KIND_LABELS: Record<ToolKind, string> = {
  read: "Read",
  edit: "Edit",
  delete: "Delete",
  move: "Move",
  search: "Search",
  execute: "Execute",
  think: "Think",
  fetch: "Fetch",
  switch_mode: "Switch Mode",
  other: "Tool",
};

/**
 * Resolve a display name for a tool call. Prefers the agent-supplied `title`;
 * falls back to a label derived from `kind`; final fallback is `"tool"`.
 */
export function toolDisplayName(toolCall: { title?: string | null; kind?: ToolKind | null }): string {
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  if (title) return title;
  const kind = toolCall.kind;
  if (kind && kind in KIND_LABELS) return KIND_LABELS[kind];
  return "tool";
}

/**
 * Normalize a tool call's `rawInput` to a plain object. Returns `{}` when the
 * input is undefined, null, or any non-object (arrays included) so downstream
 * code can always treat args as a record.
 */
export function normalizeToolArgs(rawInput: unknown): Record<string, unknown> {
  if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return {};
  }
  return rawInput as Record<string, unknown>;
}

/*
FNXC:MergeLaneEvidence 2026-12-16-11:05 (RUFU-1289):
Terminal-callback helpers give the bridge a bounded way to hand a failed call's identity (command +
bounded output excerpt) to the session logger even when the runtime sent no rawOutput. The command
identity is extracted from the tool call's own rawInput and bounded AFTER sanitization; a path or
full command text never persists beyond this budget.
*/

/** Character budget for the command identity a terminal callback forwards (applied after sanitization). */
export const COMMAND_IDENTITY_MAX_CHARS = 200;
/** Character budget for the bounded output excerpt a terminal callback forwards. */
export const COMMAND_OUTPUT_EXCERPT_MAX_CHARS = 4_000;

/**
 * Extract a bounded command identity from a tool call's rawInput. Returns undefined when absent —
 * the logger boundary then records an explicit "no command identity" marker instead of inventing one.
 */
export function extractCommandIdentity(rawInput: unknown): string | undefined {
  const args = normalizeToolArgs(rawInput);
  const command = args.command ?? args.cmd;
  if (typeof command !== "string") return undefined;
  const sanitized = boundString(stripControlSequences(command), COMMAND_IDENTITY_MAX_CHARS);
  return sanitized.trim() === "" ? undefined : sanitized;
}

/**
 * Collect bounded text from a content collection, for terminal payloads that carry no rawOutput.
 * Handles both the bare ContentBlock shape (`{ type: "text", text }`) and the ACP ToolCallContent
 * wrapper (`{ type: "content", content: ContentBlock }`).
 */
export function extractContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "content" && rec.content && typeof rec.content === "object") {
      const inner = rec.content as Record<string, unknown>;
      if (inner.type === "text" && typeof inner.text === "string" && inner.text !== "") parts.push(inner.text);
    } else if (rec.type === "text" && typeof rec.text === "string" && rec.text !== "") {
      parts.push(rec.text);
    }
  }
  if (parts.length === 0) return undefined;
  return boundString(stripControlSequences(parts.join("\n")), COMMAND_OUTPUT_EXCERPT_MAX_CHARS);
}

/**
 * Build the terminal tool payload handed to the session logger's onToolEnd. When rawOutput exists it
 * passes through unchanged; otherwise a bounded structured result is built from what the update
 * actually carried (command identity from rawInput + a bounded output excerpt). Returns undefined
 * when the update carried nothing usable — the writer boundary then records explicit absence markers.
 */
export function buildTerminalToolResult(rawOutput: unknown, content: unknown, rawInput: unknown): unknown {
  if (rawOutput !== undefined && rawOutput !== null) return rawOutput;
  const command = extractCommandIdentity(rawInput);
  const output = extractContentText(content);
  if (command === undefined && output === undefined) return undefined;
  return {
    ...(command !== undefined ? { command } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}
