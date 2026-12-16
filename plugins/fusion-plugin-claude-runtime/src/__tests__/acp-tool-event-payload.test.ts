/*
FNXC:MergeLaneEvidence 2026-12-16-11:05 (RUFU-1289):
The terminal tool callback must hand the logger a bounded payload even when the runtime sent no
rawOutput — a failed call whose only trace was the tool's display name cannot separate "ran git
status" from "failed git cherry-pick". These tests pin the bounded structured result the bridge now
builds, and the logger-side composition it feeds into.
*/
import { describe, expect, it } from "vitest";
import {
  buildTerminalToolResult,
  extractCommandIdentity,
  extractContentText,
  COMMAND_IDENTITY_MAX_CHARS,
  COMMAND_OUTPUT_EXCERPT_MAX_CHARS,
} from "../acp/tool-mapping.js";

describe("buildTerminalToolResult (RUFU-1289)", () => {
  it("passes rawOutput through unchanged when present", () => {
    const rawOutput = { stdout: "ok", exitCode: 0 };
    expect(buildTerminalToolResult(rawOutput, undefined, { command: "git status" })).toBe(rawOutput);
  });

  it("builds a bounded structured result from rawInput when rawOutput is absent", () => {
    const result = buildTerminalToolResult(undefined, undefined, { command: "git cherry-pick abc123" });
    expect(result).toEqual({ command: "git cherry-pick abc123" });
  });

  it("collects bounded text from content blocks (bare and wrapped shapes)", () => {
    const bare = buildTerminalToolResult(undefined, [{ type: "text", text: "fatal: bad revision" }], undefined);
    expect(bare).toEqual({ output: "fatal: bad revision" });
    const wrapped = buildTerminalToolResult(undefined, [{ type: "content", content: { type: "text", text: "exit 1" } }], { command: "false" });
    expect(wrapped).toEqual({ command: "false", output: "exit 1" });
  });

  it("returns undefined when the update carried nothing usable", () => {
    expect(buildTerminalToolResult(undefined, undefined, undefined)).toBeUndefined();
    expect(buildTerminalToolResult(undefined, [], {})).toBeUndefined();
    expect(buildTerminalToolResult(undefined, [{ type: "image", data: "x" }], undefined)).toBeUndefined();
  });

  it("bounds the command identity and the output excerpt after sanitization", () => {
    const longCommand = `git checkout ${"x".repeat(500)}`;
    const identity = extractCommandIdentity({ command: longCommand });
    expect(identity).toBeDefined();
    // boundString never exceeds the budget (the truncation marker replaces the tail, not adds to it).
    expect(identity!.length).toBeLessThanOrEqual(COMMAND_IDENTITY_MAX_CHARS);
    expect(identity!.startsWith("git checkout ")).toBe(true);

    const longText = "y".repeat(COMMAND_OUTPUT_EXCERPT_MAX_CHARS + 500);
    const excerpt = extractContentText([{ type: "text", text: longText }]);
    expect(excerpt).toBeDefined();
    expect(excerpt!.length).toBeLessThanOrEqual(COMMAND_OUTPUT_EXCERPT_MAX_CHARS);

    // Control sequences are stripped from both identity and excerpt.
    const dirty = extractCommandIdentity({ command: "echo \u001b[31mred\u001b[0m" });
    expect(dirty).not.toContain("\u001b");
  });

  it("treats an empty or non-string command as absent, never invented", () => {
    expect(extractCommandIdentity({ command: "   " })).toBeUndefined();
    expect(extractCommandIdentity({ command: 42 })).toBeUndefined();
    expect(extractCommandIdentity(undefined)).toBeUndefined();
    // `cmd` is the alternate shape the runtimes use.
    expect(extractCommandIdentity({ cmd: "pnpm install" })).toBe("pnpm install");
  });
});