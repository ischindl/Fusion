import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMemoryIndex,
  buildMemoryHeadingIndex,
  fitMemoryHeadingIndex,
  fitMemoryIndexFromRoot,
  MAX_INDEX_BYTES,
} from "../agents/agent-memory-index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

async function setupRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fn-memory-index-"));
  tempDirs.push(dir);
  return dir;
}

describe("buildMemoryHeadingIndex", () => {
  // FNXC:ChatContextBudget 2026-08-20-11:56: bounded heading index for the chat
  // context budget — oversized memory files must be advertised by structure, not
  // inlined in full (user requirement: chat on 64K-context models).
  it("lists headings without body content", () => {
    const content = "# Project Memory\n\n## Architecture\n\nBody A body A body A\n\n## Conventions\n\nBody B body B\n";
    const result = buildMemoryHeadingIndex({
      sectionHeader: "## Project Memory Index (use fn_memory_search / fn_memory_get to read)",
      displayPath: ".fusion/memory/MEMORY.md",
      content,
      maxBytes: 2000,
    });
    expect(result).toContain("## Project Memory Index (use fn_memory_search / fn_memory_get to read)");
    expect(result).toContain(".fusion/memory/MEMORY.md");
    expect(result).toContain('"Architecture"');
    expect(result).toContain('"Conventions"');
    expect(result).not.toContain("Body A");
    expect(result).not.toContain("Body B");
  });

  /*
   * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822): REWRITTEN, not deleted. The old
   * expectation pinned the silent cut: a bare ellipsis tail with no count of the headings that
   * were dropped, inside a budget the output overshot by the marker's bytes (the old pin allowed
   * 504 for a 500 budget). Upstream GEDA-1076 filed exactly that silence. The new truth: the cut
   * names itself (kept vs total heading counts, the named byte budget, the retrieval path), the
   * removed set's identity is stated, and the output fits the declared budget exactly.
   */
  it("announces kept vs total headings and fits the budget when the heading list exceeds maxBytes", () => {
    const headings = Array.from({ length: 200 }, (_, i) => `## Heading ${String(i).padStart(3, "0")}`).join("\n\nBody text here for padding and size.\n\n");
    const result = buildMemoryHeadingIndex({
      sectionHeader: "## Index",
      displayPath: ".fusion/memory/MEMORY.md",
      content: headings,
      maxBytes: 500,
    });
    // The output fits the declared budget exactly; the notice is reserved inside it, never cut.
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(500);
    // The cut marker still sits at the cut point, but it is no longer the whole signal.
    expect(result).toContain("\u2026");
    // The announcement: kept vs total counts, the named budget, the removed set's identity, and
    // the retrieval path - all four required figures, read off the same fit that produced the text.
    expect(result).toContain("_Memory index: kept");
    expect(result).toMatch(/kept (\d+) of 200 headings within the 500-byte budget/);
    expect(result).toContain("the newest");
    expect(result).toContain("are NOT listed");
    expect(result).toContain("fn_memory_search");
    expect(result).toContain("fn_memory_get");
    // Front-keep is unchanged: the newest heading is the one that is gone.
    expect(result).not.toContain('"Heading 199"');
    // The fit result and the rendered notice agree by construction (same pure function).
    const fit = fitMemoryHeadingIndex({
      sectionHeader: "## Index",
      displayPath: ".fusion/memory/MEMORY.md",
      content: headings,
      maxBytes: 500,
    });
    expect(fit.budgetHit).toBe(true);
    expect(fit.sections[0]!.totalHeadings).toBe(200);
    expect(fit.sections[0]!.keptHeadings).toBe(fit.sections[0]!.totalHeadings - fit.sections[0]!.omittedHeadings);
    expect(fit.text).toBe(result);
    const match = result.match(/kept (\d+) of 200/);
    expect(Number(match?.[1])).toBe(fit.sections[0]!.keptHeadings);
  });

  /*
   * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822): within budget, no notice may ever
   * fire and the output is byte-identical to the pre-announcement shape.
   */
  it("emits no notice when the heading list fits the budget", () => {
    const content = "## Alpha\n\nbody\n\n## Beta\n\nbody\n";
    const result = buildMemoryHeadingIndex({
      sectionHeader: "## Index",
      displayPath: ".fusion/memory/MEMORY.md",
      content,
      maxBytes: 2000,
    });
    expect(result).not.toContain("_Memory index");
    expect(result).not.toContain("\u2026");
    expect(result).toBe('## Index\n- .fusion/memory/MEMORY.md\n  - "Alpha"\n  - "Beta"\n');
  });

  it("falls back to a search pointer when the content has no headings", () => {
    const result = buildMemoryHeadingIndex({
      sectionHeader: "## Index",
      displayPath: ".fusion/memory/MEMORY.md",
      content: "plain text without any markdown headings",
      maxBytes: 500,
    });
    expect(result).toContain("no headings; use fn_memory_search / fn_memory_get to read");
  });

  it("honors a maxBytes override above the default index budget", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "memory"), { recursive: true });
    const headings = Array.from({ length: 60 }, (_, i) => `## Section ${i}`).join("\n\n");
    await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), `# Memory\n\n${headings}`);

    const defaultBudget = await buildMemoryIndex({ rootDir: root, agentId: "agent-x" });
    expect(Buffer.byteLength(defaultBudget, "utf8")).toBeLessThanOrEqual(MAX_INDEX_BYTES);

    const largerBudget = await buildMemoryIndex({ rootDir: root, agentId: "agent-x", maxBytes: 4000 });
    expect(largerBudget).toContain('"Section 59"');
  });
});

describe("buildMemoryIndex", () => {
  it("includes both agent and project sections when both files exist", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "agent-memory", "agent-1"), { recursive: true });
    await mkdir(join(root, ".fusion", "memory"), { recursive: true });
    await writeFile(join(root, ".fusion", "agent-memory", "agent-1", "MEMORY.md"), "## Habits\n\nAlways test first\n");
    await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), "## Conventions\n\nUse pnpm\n");

    const result = await buildMemoryIndex({ rootDir: root, agentId: "agent-1" });
    expect(result).toContain("## Agent Memory Index");
    expect(result).toContain(".fusion/agent-memory/agent-1/MEMORY.md");
    expect(result).toContain("\"Habits\" — Always test first");
    expect(result).toContain("## Project Memory Index");
    expect(result).toContain("\"Conventions\" — Use pnpm");
  });

  it("includes only agent section when project memory is missing", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "agent-memory", "agent-1"), { recursive: true });
    await writeFile(join(root, ".fusion", "agent-memory", "agent-1", "MEMORY.md"), "## Preferences\n\nCompact output\n");

    const result = await buildMemoryIndex({ rootDir: root, agentId: "agent-1" });
    expect(result).toContain("## Agent Memory Index");
    expect(result).not.toContain("## Project Memory Index");
  });

  it("returns empty string when files are missing", async () => {
    const root = await setupRoot();
    const result = await buildMemoryIndex({ rootDir: root, agentId: "agent-1" });
    expect(result).toBe("");
  });

  /*
   * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822): REWRITTEN, not deleted. The old pin
   * asserted the bare-ellipsis tail (`result.endsWith("\u2026")`), which is exactly the silent cut
   * GEDA-1076 reported. The output now ends with the self-announcing notice, still fits the
   * 800-byte index budget exactly, and the fit result behind it carries the same counts.
   */
  it("announces the omission instead of ending in a bare ellipsis when oversized", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "agent-memory", "agent-1"), { recursive: true });
    await writeFile(
      join(root, ".fusion", "agent-memory", "agent-1", "MEMORY.md"),
      Array.from({ length: 200 }, (_, i) => `## Heading ${i}\n\nSummary ${i}\n`).join("\n"),
    );

    const result = await buildMemoryIndex({ rootDir: root, agentId: "agent-1" });
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(MAX_INDEX_BYTES);
    expect(result.endsWith("\u2026")).toBe(false);
    expect(result).toContain("_Memory index: kept");
    expect(result).toContain("within the 800-byte budget");
    expect(result).toContain("fn_memory_search");

    const fit = await fitMemoryIndexFromRoot({ rootDir: root, agentId: "agent-1" });
    expect(fit.budgetHit).toBe(true);
    expect(fit.sections).toHaveLength(1);
    expect(fit.sections[0]!.displayPath).toBe(".fusion/agent-memory/agent-1/MEMORY.md");
    expect(fit.sections[0]!.totalHeadings).toBe(200);
    expect(fit.sections[0]!.keptHeadings).toBeLessThan(200);
    const match = result.match(/kept (\d+) of (\d+) headings/);
    expect(Number(match?.[1])).toBe(fit.sections[0]!.keptHeadings);
    expect(Number(match?.[2])).toBe(fit.sections[0]!.totalHeadings);
  });

  /*
   * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822): a missing project file with a
   * present agent file still announces per-scope counts (one section offered, one counted).
   */
  it("announces per-scope counts when only the agent file exists and is oversized", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "agent-memory", "agent-1"), { recursive: true });
    await writeFile(
      join(root, ".fusion", "agent-memory", "agent-1", "MEMORY.md"),
      Array.from({ length: 100 }, (_, i) => `## Agent Heading ${i}\n\nSummary ${i}\n`).join("\n"),
    );

    const fit = await fitMemoryIndexFromRoot({ rootDir: root, agentId: "agent-1" });
    expect(fit.budgetHit).toBe(true);
    expect(fit.sections).toHaveLength(1);
    expect(fit.sections[0]!.sectionHeader).toContain("Agent Memory Index");
    expect(fit.sections[0]!.omittedHeadings).toBe(100 - fit.sections[0]!.keptHeadings);
    expect(fit.text).toContain("_Memory index: kept");
  });

  /*
   * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822): the combined-index hazard the spec
   * names - the shipped renderer clamps the JOINED agent+project block against ONE 800-byte
   * budget, so one file's whole heading list can vanish. A per-file measurement cannot see that;
   * the fit result must: per-section omissions plus the dropped-section count naming the file.
   */
  it("announces per-section omissions and the vanished heading list when both files overflow the combined budget", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "agent-memory", "agent-1"), { recursive: true });
    await mkdir(join(root, ".fusion", "memory"), { recursive: true });
    const big = (prefix: string) =>
      Array.from({ length: 60 }, (_, i) => `## ${prefix} Heading ${i}\n\nSummary line for ${prefix} ${i}\n`).join("\n");
    await writeFile(join(root, ".fusion", "agent-memory", "agent-1", "MEMORY.md"), big("Agent"));
    await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), big("Project"));

    const fit = await fitMemoryIndexFromRoot({ rootDir: root, agentId: "agent-1" });
    expect(fit.budgetHit).toBe(true);
    expect(fit.sections).toHaveLength(2);
    // The agent section is offered first and eats the budget; the project section's whole list vanishes.
    expect(fit.sections[0]!.sectionHeader).toContain("Agent Memory Index");
    expect(fit.sections[1]!.sectionHeader).toContain("Project Memory Index");
    expect(fit.sections[1]!.droppedEntirely).toBe(true);
    expect(fit.droppedSectionCount).toBe(1);
    // The notice names the file whose list vanished (a path already visible in the render).
    expect(fit.text).toContain(".fusion/memory/MEMORY.md");
    expect(fit.text).toContain("was removed entirely");
    // And it still fits the one combined budget.
    expect(Buffer.byteLength(fit.text, "utf8")).toBeLessThanOrEqual(MAX_INDEX_BYTES);
  });

  /*
   * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822): a cut must never split a code point
   * or emit a replacement character, in either renderer.
   */
  it("never cuts multi-byte content mid-code-point", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "agent-memory", "agent-1"), { recursive: true });
    await writeFile(
      join(root, ".fusion", "agent-memory", "agent-1", "MEMORY.md"),
      Array.from({ length: 120 }, (_, i) => `## 学習セクション ${i}\n\n日本語の要約の本文 ${i}\n`).join("\n"),
    );

    const result = await buildMemoryIndex({ rootDir: root, agentId: "agent-1" });
    expect(result).not.toContain("\uFFFD");
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(MAX_INDEX_BYTES);
    expect(result).toContain("_Memory index: kept");

    const headingResult = buildMemoryHeadingIndex({
      sectionHeader: "## Index",
      displayPath: ".fusion/memory/MEMORY.md",
      content: Array.from({ length: 120 }, (_, i) => `## 見出し ${i}\n\n本文の要約 ${i}\n`).join("\n"),
      maxBytes: 300,
    });
    expect(headingResult).not.toContain("\uFFFD");
    expect(Buffer.byteLength(headingResult, "utf8")).toBeLessThanOrEqual(300);
  });

  /*
   * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822): heading-less content in the combined
   * index still gets its honest shape (fixed lines only, nothing to omit), and a heading-less
   * single section keeps the search-pointer fallback unclamped as before.
   */
  it("keeps the search pointer for heading-less content", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "agent-memory", "agent-1"), { recursive: true });
    await writeFile(join(root, ".fusion", "agent-memory", "agent-1", "MEMORY.md"), "plain text, no headings at all\n");

    const fit = await fitMemoryIndexFromRoot({ rootDir: root, agentId: "agent-1" });
    expect(fit.budgetHit).toBe(false);
    expect(fit.sections[0]!.totalHeadings).toBe(0);
    expect(fit.text).not.toContain("_Memory index");

    const pointer = buildMemoryHeadingIndex({
      sectionHeader: "## Index",
      displayPath: ".fusion/memory/MEMORY.md",
      content: "plain text without any markdown headings",
      maxBytes: 500,
    });
    expect(pointer).toContain("no headings; use fn_memory_search / fn_memory_get to read");
    expect(pointer).not.toContain("_Memory index");
  });

  it("keeps heading without descriptor when body is missing", async () => {
    const root = await setupRoot();
    await mkdir(join(root, ".fusion", "agent-memory", "agent-1"), { recursive: true });
    await writeFile(join(root, ".fusion", "agent-memory", "agent-1", "MEMORY.md"), "## Empty Heading\n\n## Next\n\nline\n");

    const result = await buildMemoryIndex({ rootDir: root, agentId: "agent-1" });
    expect(result).toContain('  - "Empty Heading"');
  });
});
