/**
 * RUFU-1346: the window `fn_memory_get` publishes is the window it serves, and a clamp says so.
 *
 * The measured defect: the tool's own parameter description promised `default: 120, max: 400` while the
 * agent-memory read path clamped to 200 and defaulted to 40, and an above-cap ask was served a silent
 * excerpt - a truncated read indistinguishable from a complete one. This suite drives the REAL tool
 * surface (`createMemoryGetTool(...).execute(...)`, never a unit call on the clamp) and parses the
 * published numbers out of the exported `memoryGetParams` schema, so a test that hardcoded 400 could
 * not restate the drift instead of catching it.
 *
 * Invariant asserted across every enumerated surface: the served window equals the number the
 * published description carries, and the answer announces the cut exactly when the rule bound.
 * Negative controls (short file, window past EOF, at-cap ask, omitted count, refused read) keep the
 * announcement honest: silence there means the rule did not bind.
 *
 * FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryBackendError, registerMemoryBackend } from "@fusion/core";
import { createMemoryGetTool, memoryGetParams } from "../agent-tools.js";

const AGENT_ID = "agent-published-window";
const SETTINGS = { memoryBackendType: "file" } as const;
const LONG_FILE_LINES = 450;
const ARCHIVE_NAME = "ARCHIVE-2026-11-15.md";

let rootDir = "";

/** The numbers the tool PUBLISHES in its own parameter description - the contract under test. */
function publishedWindow(): { defaultLines: number; maxLines: number } {
  const description = String(
    (memoryGetParams.properties as Record<string, { description?: string }>).lineCount.description,
  );
  const match = description.match(/default: (\d+), max: (\d+)/);
  if (!match) throw new Error(`memoryGetParams lineCount description does not publish numbers: ${description}`);
  return { defaultLines: Number(match[1]), maxLines: Number(match[2]) };
}

function numberedFile(lines: number): string {
  // Joined WITHOUT a trailing newline so `content.split("\n").length` counts exactly `lines`.
  return Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n");
}

function useTempRoot(): string {
  rootDir = mkdtempSync(join(tmpdir(), "rufu-1346-window-"));
  return rootDir;
}

function writeAgentFile(name: string, content: string): string {
  const dir = join(rootDir, ".fusion", "agent-memory", AGENT_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content, "utf-8");
  return `.fusion/agent-memory/${AGENT_ID}/${name}`;
}

function writeProjectFile(name: string, content: string): string {
  const dir = join(rootDir, ".fusion", "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content, "utf-8");
  return `.fusion/memory/${name}`;
}

async function get(params: { path: string; startLine?: number; lineCount?: number }, agentBound = true, settings: { memoryBackendType: string } = SETTINGS) {
  const tool = createMemoryGetTool(rootDir, settings, agentBound
    ? { agentMemory: { agentId: AGENT_ID, agentName: "Published Window" } }
    : undefined);
  const result = (await tool.execute("call-1", params)) as {
    content: Array<{ text: string }>;
    details?: Record<string, unknown>;
  };
  return {
    text: result.content[0].text,
    details: (result.details ?? {}) as Record<string, unknown>,
  };
}

/** Lines actually served, from the structured window geometry (endLine - startLine + 1, min 0). */
function servedLines(details: Record<string, unknown>): number {
  const start = Number(details.startLine);
  const end = Number(details.endLine);
  return Math.max(0, end - start + 1);
}

afterEach(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("published window equals enforced window on the agent lane", () => {
  it("an omitted lineCount serves exactly the published default, with no clamp notice", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(LONG_FILE_LINES));
    const { defaultLines } = publishedWindow();

    const { text, details } = await get({ path });

    expect(servedLines(details)).toBe(defaultLines);
    expect(text).not.toContain("[window clamped");
  });

  it("an above-cap ask serves exactly the published maximum AND the answer names the cut", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(LONG_FILE_LINES));
    const { maxLines } = publishedWindow();

    const { text, details } = await get({ path, startLine: 1, lineCount: 500 });

    expect(servedLines(details)).toBe(maxLines);
    expect(text).toContain(`[window clamped to ${maxLines} lines]`);
    expect(text).toContain("asked for 500");
    // The structured detail fields carry the same truth the text states.
    expect(details.windowClamped).toBe(true);
    expect(details.requestedLines).toBe(500);
    expect(details.effectiveLines).toBe(maxLines);
  });

  it("the cold-tier ARCHIVE file follows the same invariant", async () => {
    useTempRoot();
    const path = writeAgentFile(ARCHIVE_NAME, numberedFile(LONG_FILE_LINES));
    const { defaultLines, maxLines } = publishedWindow();

    const defaulted = await get({ path });
    expect(servedLines(defaulted.details)).toBe(defaultLines);
    expect(defaulted.text).not.toContain("[window clamped");

    const clamped = await get({ path, startLine: 1, lineCount: 1_000 });
    expect(servedLines(clamped.details)).toBe(maxLines);
    expect(clamped.text).toContain("[window clamped");
  });
});

describe("published window equals enforced window on the project lane", () => {
  it("an omitted lineCount serves the published default on a canonical project path", async () => {
    useTempRoot();
    const path = writeProjectFile("MEMORY.md", numberedFile(LONG_FILE_LINES));
    const { defaultLines } = publishedWindow();

    const { text, details } = await get({ path }, false);

    expect(servedLines(details)).toBe(defaultLines);
    expect(text).not.toContain("[window clamped");
  });

  it("an above-cap ask is clamped and announced on a canonical project path", async () => {
    useTempRoot();
    const path = writeProjectFile("MEMORY.md", numberedFile(LONG_FILE_LINES));
    const { maxLines } = publishedWindow();

    const { text, details } = await get({ path, startLine: 1, lineCount: 500 }, false);

    expect(servedLines(details)).toBe(maxLines);
    expect(text).toContain(`[window clamped to ${maxLines} lines]`);
    expect(details.windowClamped).toBe(true);
  });
});

describe("negative controls keep the clamp announcement honest", () => {
  it("a below-cap ask serves its count with no notice", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(LONG_FILE_LINES));

    const { text, details } = await get({ path, startLine: 1, lineCount: 50 });

    expect(servedLines(details)).toBe(50);
    expect(text).not.toContain("[window clamped");
    expect(details.windowClamped).toBeUndefined();
  });

  it("an exactly-at-cap ask serves the cap with no notice", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(LONG_FILE_LINES));
    const { maxLines } = publishedWindow();

    const { text, details } = await get({ path, startLine: 1, lineCount: maxLines });

    expect(servedLines(details)).toBe(maxLines);
    expect(text).not.toContain("[window clamped");
    expect(details.windowClamped).toBeUndefined();
  });

  it("a file shorter than the window is EOF, not a clamp: it serves what exists silently", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(10));

    const { text, details } = await get({ path, startLine: 1, lineCount: 500 });

    expect(servedLines(details)).toBe(10);
    expect(text).not.toContain("[window clamped");
    expect(text).not.toContain("FAILED");
  });

  it("a startLine past EOF serves nothing and stays silent", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(10));

    const { text } = await get({ path, startLine: 999, lineCount: 50 });

    expect(text).not.toContain("[window clamped");
    expect(text).not.toContain("FAILED");
  });

  it("a refused read carries the RUFU-927 refusal sentence and no clamp line", async () => {
    useTempRoot();
    registerMemoryBackend({
      type: "rufu-1346-failing",
      capabilities: { readable: true, writable: false, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
      read: async () => ({ content: "", exists: true }),
      exists: async () => true,
      search: async () => [],
      get: async () => {
        throw new MemoryBackendError("READ_FAILED", "Failed to read memory path: EACCES: permission denied", "rufu-1346-failing");
      },
    });
    const path = writeProjectFile("MEMORY.md", numberedFile(LONG_FILE_LINES));

    const { text } = await get({ path, startLine: 1, lineCount: 500 }, false, { memoryBackendType: "rufu-1346-failing" });

    expect(text).toContain("FAILED");
    expect(text).toMatch(/not an empty file/);
    expect(text).not.toContain("[window clamped");
  });
});

describe("raised and defaulted asks are announced or reported, never silent-empty", () => {
  it("a zero ask serves one line WITH the announcement (the raise is never silent)", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(LONG_FILE_LINES));

    const { text, details } = await get({ path, startLine: 1, lineCount: 0 });

    expect(servedLines(details)).toBe(1);
    expect(text).toContain("[window clamped to 1 lines]");
    expect(text).toContain("asked for 0");
  });

  it("a negative ask serves one line WITH the announcement", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(LONG_FILE_LINES));

    const { text, details } = await get({ path, startLine: 1, lineCount: -5 });

    expect(servedLines(details)).toBe(1);
    expect(text).toContain("[window clamped to 1 lines]");
    expect(text).toContain("asked for -5");
  });

  it("an unusable ask (NaN) serves the published default reported as defaulted, never the silent empty window", async () => {
    useTempRoot();
    const path = writeAgentFile("MEMORY.md", numberedFile(LONG_FILE_LINES));
    const { defaultLines } = publishedWindow();

    const { text, details } = await get({ path, startLine: 1, lineCount: NaN });

    // The pre-fix `Math.floor(NaN)` arithmetic produced an empty window; the rule now falls back to
    // the published default, and serving the default is not a clamp, so no announcement is owed.
    expect(servedLines(details)).toBe(defaultLines);
    expect(text).not.toContain("[window clamped");
    expect(details.windowClamped).toBeUndefined();
  });
});