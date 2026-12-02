/**
 * RUFU-927: `fn_memory_search` may not vouch for a project lane that never answered.
 *
 * The measured failure this removes: the operator's card saw 15 rows out of a limit of 15 — a full,
 * confident page — while the project's qmd index had refused with `Collection not found` and every one of
 * those rows came from the agent's own tree. The tool's next sentence was the closed empty-reason
 * vocabulary, which only ever describes MATCHING, so a dead index read as "this project remembers
 * nothing" and the agent stopped looking.
 *
 * These cases drive the production tool over a temp-dir fixture with `memoryBackendType: "qmd"`. Under
 * Vitest the qmd lane's own test-environment guard reports the index as never-queried — a REAL refusal
 * through the REAL backend and the REAL file fallback, with no subprocess and no invented seam. The
 * `memoryBackendType: "file"` case is the counter-witness: a lane that answered stays byte-identical.
 *
 * FNXC:MemoryIndexTruth 2026-11-24-08:05 (RUFU-927).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemorySearchTool } from "../agent-tools.js";

let rootDir = "";

const PROJECT_RULE_SENTENCE = "Durable project rule: verify the qmd collection binding before serving rows.";

function useTempRoot(): string {
  rootDir = mkdtempSync(join(tmpdir(), "rufu-927-tool-"));
  const dir = join(rootDir, ".fusion", "memory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "MEMORY.md"), `## Binding rule\n\n${PROJECT_RULE_SENTENCE}\n`, "utf-8");
  return rootDir;
}

interface ToolDetails {
  results?: Array<{ path: string; snippet: string }>;
  emptyReason?: string;
  projectLane?: { status?: string; code?: string; collectionName?: string; memoryDir?: string };
}

async function searchWith(query: string, backendType: "qmd" | "file") {
  const tool = createMemorySearchTool(rootDir, { memoryBackendType: backendType } as never);
  const result = await tool.execute("call-1", { query, limit: 5 });
  return {
    text: (result as { content: Array<{ text: string }> }).content[0].text,
    details: ((result as { details?: ToolDetails }).details ?? {}) as ToolDetails,
  };
}

afterEach(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("fn_memory_search reports a refused project lane instead of hiding it", () => {
  it("names the dead index on a NON-empty page, which is the shape that burned the operator", async () => {
    useTempRoot();

    const { text, details } = await searchWith("qmd collection binding", "qmd");

    // The file fallback still answers, so rows arrive - and the refusal must ride with them.
    expect(details.results?.length).toBeGreaterThan(0);
    expect(details.projectLane?.status).toBe("degraded");
    expect(details.projectLane?.code).toBe("index-unverified");
    // The sentence sits at the HEAD of the payload: an agent skimming the top must meet it before it
    // starts quoting rows as project memory.
    expect(text.split("\n")[0]).toMatch(/Project memory index .* was not queried/);
  });

  it("keeps the empty-reason code AND adds the lane verdict when nothing matched either way", async () => {
    useTempRoot();

    const { text, details } = await searchWith("zebra unicorn plutonium", "qmd");

    expect(details.results ?? []).toEqual([]);
    // RUFU-1012's three-code vocabulary is untouched and still branchable.
    expect(details.emptyReason).toBe("no-token-match");
    expect(text).toContain("NONE (no-token-match)");
    // The refusal is a SECOND, orthogonal statement - not a rewrite of the matching claim.
    expect(details.projectLane?.code).toBe("index-unverified");
    expect(text).toMatch(/Project memory index .* was not queried/);
  });

  it("leaves a lane that answered byte-identical, with no verdict field invented", async () => {
    useTempRoot();

    const { text, details } = await searchWith("qmd collection binding", "file");

    expect(details.results?.length).toBeGreaterThan(0);
    // No verdict object is fabricated for a lane that answered - the field is absent, not null.
    expect(details.projectLane).toBeUndefined();
    expect("projectLane" in (details as object)).toBe(false);
    expect(text).toContain(PROJECT_RULE_SENTENCE);
    expect(text).not.toMatch(/Project memory index/);
  });

  it("the matching vocabulary stays closed at exactly its three codes", async () => {
    // This card adds an ORTHOGONAL axis. A fourth empty-reason code would make the lie reachable again
    // the moment any row arrived, so the closed set is pinned from the surface that consumes it.
    useTempRoot();

    const noWords = await searchWith("!! ??", "file");
    expect(noWords.details.emptyReason).toBe("no-query-terms");

    const empty = await searchWith("zebra unicorn plutonium", "file");
    expect(empty.details.emptyReason).toBe("no-token-match");

    const codes = new Set(
      [
        (await searchWith("!! ??", "file")).details.emptyReason,
        (await searchWith("zebra unicorn plutonium", "file")).details.emptyReason,
      ],
    );
    expect([...codes].sort()).toEqual(["no-query-terms", "no-token-match"]);
  });
});
