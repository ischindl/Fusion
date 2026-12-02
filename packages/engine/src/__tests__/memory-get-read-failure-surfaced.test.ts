/**
 * RUFU-927: `fn_memory_get` may not answer `0 total lines` about a read that failed.
 *
 * The measured failure: the tool printed `(${result.totalLines} total lines)` for a window the core seam
 * had already REFUSED, so a permission failure on a file that exists answered exactly what an empty memory
 * file answers with. The caller's next sentence was "there is nothing there", which is the opposite of the
 * truth and indistinguishable from it.
 *
 * Three states must stay three states, and each is pinned here from the tool surface a caller reads:
 *  - attempted-and-failed  -> an explicit refusal naming the cause;
 *  - genuinely empty file  -> the zero-line window, which is now the only thing that number can mean;
 *  - refused-by-contract   -> the `readonly` empty window, byte-identical (its contract is landed and this
 *    card does not touch it), and an unreachable remote likewise (pinned in core's own suite).
 *
 * FNXC:MemoryReadTruth 2026-11-24-09:35 (RUFU-927).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryBackendError, registerMemoryBackend } from "@fusion/core";
import { createMemoryGetTool } from "../agent-tools.js";

let rootDir = "";

const FAILING_BACKEND = "rufu-927-read-failed";

function useTempRoot(empty = false): string {
  rootDir = mkdtempSync(join(tmpdir(), "rufu-927-get-"));
  const dir = join(rootDir, ".fusion", "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "MEMORY.md"),
    empty ? "" : "## Rule\n\nA read of this file that failed must not claim the file is empty.\n",
    "utf-8",
  );
  return rootDir;
}

/** A backend that ATTEMPTED the read and failed, reporting it the way a real EACCES/EISDIR failure does. */
function registerReadFailedBackend(): void {
  try {
    registerMemoryBackend({
      type: FAILING_BACKEND,
      capabilities: { readable: true, writable: false, supportsAtomicWrite: false, hasConflictResolution: false, persistent: true },
      read: async () => ({ content: "", exists: true }),
      exists: async () => true,
      search: async () => [],
      get: async () => {
        throw new MemoryBackendError(
          "READ_FAILED",
          "Failed to read memory path '.fusion/memory/MEMORY.md': EACCES: permission denied",
          FAILING_BACKEND,
        );
      },
    });
  } catch {
    /* the registry is process-global; a prior registration is the same witness */
  }
}

async function readMemory(backendType: string, path = ".fusion/memory/MEMORY.md") {
  const tool = createMemoryGetTool(rootDir, { memoryBackendType: backendType } as never);
  const result = await tool.execute("call-1", { path, startLine: 1 });
  return {
    text: (result as { content: Array<{ text: string }> }).content[0].text,
    details: ((result as { details?: Record<string, unknown> }).details ?? {}) as Record<string, unknown>,
  };
}

afterEach(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("fn_memory_get distinguishes a failed read from an empty file", () => {
  it("refuses in words and never recycles the empty-file line count", async () => {
    useTempRoot();
    registerReadFailedBackend();

    const { text, details } = await readMemory(FAILING_BACKEND);

    expect(details.readFailed).toBe(true);
    expect(details.code).toBe("READ_FAILED");
    expect(text).toContain("FAILED");
    // The measured lie, stated as a negative: the empty-file sentence is not what a failure says.
    expect(text).not.toContain("0 total lines");
    expect(text).toMatch(/not an empty file/);
    // The cause travels, so the caller does not have to guess between permissions and a vanished file.
    expect(text).toContain("EACCES");
  });

  it("leaves a genuinely empty file an ordinary window, not a refusal", async () => {
    useTempRoot(true);

    const { text, details } = await readMemory("file");

    // The line count here is the file's own measurement (an empty file splits to one empty line); the
    // point of this card is only that the number is MEASURED. A refusal is no longer available to it.
    expect(text).not.toContain("FAILED");
    expect(details.readFailed).toBeUndefined();
    expect(text).toContain("total lines, file)");
  });

  it("keeps the readonly contract an empty window rather than a refusal", async () => {
    useTempRoot();

    const { text } = await readMemory("readonly");

    expect(text).not.toContain("FAILED");
    expect(text).toContain("0 total lines");
  });

  it("keeps a genuinely absent canonical path an empty window, not a refusal", async () => {
    useTempRoot();

    // A dated daily note that was never written: the empty window is the honest answer, and the
    // path restriction (below) is a different fact from a missing file.
    const { text } = await readMemory("file", ".fusion/memory/2020-01-01.md");

    expect(text).not.toContain("FAILED");
    expect(text).toContain("0 total lines");
  });

  it("says so when the path is outside the canonical memory set, instead of answering empty", async () => {
    rootDir = mkdtempSync(join(tmpdir(), "rufu-927-scope-"));
    mkdirSync(join(rootDir, ".fusion", "memory"), { recursive: true });

    // The layered-path restriction is PRESERVED by this card - what changes is that it is now stated.
    // Before, asking for a path the store will never serve returned the same bytes an empty note does.
    const { text, details } = await readMemory("file", ".fusion/memory/SECRETS.md");

    expect(details.readFailed).toBe(true);
    expect(details.code).toBe("UNSUPPORTED");
    expect(text).toContain("outside allowed files");
  });
});
