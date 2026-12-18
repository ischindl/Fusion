import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryAppendTool } from "../agent-tools.js";
import {
  MEMORY_LONG_TERM_BYTE_BUDGET,
  MEMORY_LONG_TERM_HOT_TARGET_BYTES,
  MEMORY_LONG_TERM_WRITE_CEILING_BYTES,
} from "../memory/memory-budget.js";

/**
 * RUFU-279: `fn_memory_append` used to answer every write with the same number-free sentence, so a
 * long-term memory file could reach 594,273 bytes / 306 entries without a single author being told the
 * cost of their own write. The confirmation text is now the operator-visible budget surface.
 *
 * RUFU-965: reporting turned out not to be a bound. A lane's `MEMORY.md` measured 19,037,757 B against
 * the 32,768 B budget this file's first case pins, because nothing between the tool and the disk ever
 * refused — and the separate 50,000-character injection clamp then dropped ~98 % of that file out of
 * every wake prompt. So the same seam now ALSO refuses, past a ceiling, and re-files the refused note
 * loss-free. This file owns both halves of that boundary so a later edit cannot quietly move the line.
 */

const tempDirs: string[] = [];

async function tempProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-append-budget-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion"), { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * A fixed run clock, so "the previous calendar day" is a literal in these tests rather than a rolling
 * assertion that breaks at midnight UTC. The landing spot MUST NOT be the run-day file: the dreams pass
 * replaces that file with a processed stub (`memory-dreams.ts:158` project, `:221` agent), which would
 * erase the note this change exists to preserve.
 */
const RUN_CLOCK = () => new Date("2026-11-23T09:00:00.000Z");
const RUN_DAY = "2026-11-23";
const LANDING_DAY = "2026-11-22";

async function append(
  root: string,
  params: { scope?: "project" | "agent"; layer: "long-term" | "daily"; content: string },
  options?: { agentMemory?: { agentId: string; agentName?: string; memory?: string; declaredPromptAgentId?: string | null }; now?: () => Date },
): Promise<string> {
  const tool = createMemoryAppendTool(root, undefined, { now: RUN_CLOCK, ...options });
  const result = await tool.execute("call-1", params as never);
  return (result.content[0] as { text: string }).text;
}

async function appendResult(
  root: string,
  params: { scope?: "project" | "agent"; layer: "long-term" | "daily"; content: string },
  options?: { agentMemory?: { agentId: string; agentName?: string; memory?: string; declaredPromptAgentId?: string | null }; now?: () => Date },
) {
  const tool = createMemoryAppendTool(root, undefined, { now: RUN_CLOCK, ...options });
  return tool.execute("call-1", params as never);
}

/** Padding that pushes a long-term file past the code-owned 32 KiB budget. */
function overBudgetMemory(entryCount = 400): string {
  const lines = ["# Project Memory", ""];
  for (let i = 0; i < entryCount; i++) {
    lines.push(`## Entry ${i}`, `Note ${i}: ${"a durable convention that must survive ".repeat(4)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Distinct sections totalling well past the write ceiling, none oversized on its own. */
function overCeilingMemory(): string {
  return overBudgetMemory(700);
}

/** Over budget but strictly under the ceiling — the band RUFU-279's report owns and RUFU-965 keeps open. */
function overBudgetUnderCeilingMemory(): string {
  return overBudgetMemory(215);
}

/** One `## ` section bigger than the convergence target, which maintenance cannot retire. */
function oversizedSection(): string {
  return `## One huge note\n${"u".repeat(MEMORY_LONG_TERM_HOT_TARGET_BYTES + 1)}`;
}

describe("fn_memory_append long-term reporting", () => {
  it("reports the measured file against the code-owned budget", async () => {
    const root = await tempProject();

    const text = await append(root, { layer: "long-term", content: "## Rule\nkeep the merge gate thin" });

    expect(text).toMatch(/^Appended to long-term memory \(\d+ B appended; /);
    expect(text).toContain("of 32 KB budget");
    // The scaffold ships four `## ` sections, so one appended note reads as five entries.
    expect(text).toContain("5 entries");
    expect(text).not.toContain("Over budget");
    expect(text).not.toContain("maintenance");
  });

  it("counts appended UTF-8 bytes rather than characters", async () => {
    const root = await tempProject();
    /*
    FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307):
    This case used `Ünïcödé … ✓ — …` to prove the counter reports bytes. RUFU-307 made `fn_memory_append`
    refuse code points outside the operator-visible allowlist, so that fixture text is now rejected before
    the append. The subject here is byte-vs-character accounting, not which alphabet carries it, so the
    multibyte payload is restated in allowed Slovak diacritics — still 2 bytes per letter, so the
    `bytes > characters` assertion keeps proving exactly what it always proved.
    */
    const content = "## Diakritika\nčíslicové zadanie áčäďéíĺľňóôŕšťúýž multi-byte copy";

    const text = await append(root, { layer: "long-term", content });

    // The append writes `\n${content.trim()}\n`, so the honest number is that string's byte length.
    const expected = Buffer.byteLength(`\n${content.trim()}\n`, "utf8");
    expect(expected).toBeGreaterThan(content.length);
    expect(text).toContain(`${expected} B appended`);
  });

  /*
   * FNXC:MemoryBudget 2026-11-23-10:27 (RUFU-965):
   * This case used to seed a 400-entry (~71 KB) corpus and assert the write SUCCEEDED over budget. RUFU-965
   * moved that shape across a new line — 71 KB is past the 49,152 B write ceiling, so it is now a refused
   * write — so the corpus is shrunk to sit strictly between the budget and the ceiling, which is the band
   * the card requires to keep succeeding. Every other assertion is intact: the case still proves the
   * accepted-band wording, including both remedy clauses, rather than being weakened to prove less. The
   * refused side of the same boundary is the case immediately below, so the file holds both halves.
   */
  it("names the overshoot and both halves of the remedy once the file is over budget but under the ceiling", async () => {
    const root = await tempProject();
    const memoryPath = join(root, ".fusion", "memory", "MEMORY.md");
    await mkdir(join(root, ".fusion", "memory"), { recursive: true });
    await writeFile(memoryPath, overBudgetUnderCeilingMemory());

    const text = await append(root, { layer: "long-term", content: "## One more rule\nstill appending" });

    expect(text).toContain("Over budget by");
    expect(text).toContain("of 32 KB budget");
    expect(text).toContain("216 entries");
    expect(text).toContain("back up the file and collapse exactly duplicated entries");
    expect(text).toContain("will not shorten or drop entries you wrote");
    // The append still succeeded inside the accepted band: the ceiling is a line, not a second refusal.
    expect(await readFile(memoryPath, "utf8")).toContain("## One more rule");
  });

  it("refuses an agent-scope long-term append past the ceiling and keeps the note in the previous day's file", async () => {
    const root = await tempProject();
    const memoryPath = join(root, ".fusion", "agent-memory", "agent-t", "MEMORY.md");
    await mkdir(join(root, ".fusion", "agent-memory", "agent-t"), { recursive: true });
    const before = overCeilingMemory();
    await writeFile(memoryPath, before);
    const landingPath = join(root, ".fusion", "agent-memory", "agent-t", `${LANDING_DAY}.md`);

    const note = "## Lesson after the overrun\nthe note the ceiling must not lose";
    const result = await appendResult(
      root,
      { scope: "agent", layer: "long-term", content: note },
      { agentMemory: { agentId: "agent-t", agentName: "Tester", memory: "", declaredPromptAgentId: "agent-t" } },
    );

    const text = (result.content[0] as { text: string }).text;
    // (1) the refusal names the ceiling, the measured state, and all three operator remedies.
    expect(text).toContain("Refused agent long-term memory append");
    expect(text).toContain("48 KB");
    expect(text).toContain("consolidate");
    expect(text).toContain("split");
    expect(text).toContain("archive");
    // (2) the budgeted file is byte-identical to the snapshot.
    expect(await readFile(memoryPath, "utf8")).toBe(before);
    // (3) the refused markdown is readable back from the destination the result names.
    expect(text).toContain(landingPath);
    const landed = await readFile(landingPath, "utf8");
    expect(landed).toContain(note);
    expect(landed).toContain(RUN_DAY);
    expect(landed).toContain("file-over-ceiling");
    // (4) the destination is neither the long-term file nor the run-day file the dreams pass stubs.
    expect(landingPath).not.toBe(memoryPath);
    expect(landingPath).not.toBe(join(root, ".fusion", "agent-memory", "agent-t", `${RUN_DAY}.md`));
    expect(result.details).toMatchObject({
      code: "MEMORY_LONG_TERM_WRITE_CEILING",
      refusal: "file-over-ceiling",
      destinationPath: landingPath,
    });
    expect(result.isError).toBe(true);
  });

  it("refuses a project-scope long-term append past the ceiling without touching MEMORY.md", async () => {
    const root = await tempProject();
    const memoryPath = join(root, ".fusion", "memory", "MEMORY.md");
    await mkdir(join(root, ".fusion", "memory"), { recursive: true });
    const before = overCeilingMemory();
    await writeFile(memoryPath, before);
    const landingPath = join(root, ".fusion", "memory", `${LANDING_DAY}.md`);

    const note = "## Project lesson\nthis note must survive the refusal verbatim";
    const result = await appendResult(root, { layer: "long-term", content: note });

    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Refused project long-term memory append");
    expect(text).toContain(landingPath);
    expect(await readFile(memoryPath, "utf8")).toBe(before);
    expect(await readFile(landingPath, "utf8")).toContain(note);
    // The budgeted file is never the landing spot, so a refusal cannot grow what it refuses.
    expect(await readFile(memoryPath, "utf8")).not.toContain(note);
  });

  it("refuses one section bigger than the convergence target even from a nearly empty file", async () => {
    const root = await tempProject();
    const memoryPath = join(root, ".fusion", "agent-memory", "agent-t", "MEMORY.md");
    await mkdir(join(root, ".fusion", "agent-memory", "agent-t"), { recursive: true });
    const before = "# Agent Memory\n\n## Small note\nfine\n";
    await writeFile(memoryPath, before);
    const landingPath = join(root, ".fusion", "agent-memory", "agent-t", `${LANDING_DAY}.md`);

    const note = oversizedSection();
    const result = await appendResult(
      root,
      { scope: "agent", layer: "long-term", content: note },
      { agentMemory: { agentId: "agent-t", agentName: "Tester", memory: "", declaredPromptAgentId: "agent-t" } },
    );

    const text = (result.content[0] as { text: string }).text;
    expect(result.details).toMatchObject({
      code: "MEMORY_LONG_TERM_WRITE_CEILING",
      refusal: "single-entry-over-convergence-target",
    });
    // WHY this refusal exists: `planLongTermMemoryRollup` refuses to retire a section that big, because
    // retiring it would leave an empty hot file, so accepting one write converts a convergent file into a
    // permanently over-budget one. The sentence says that rather than quoting a file size.
    expect(text).toContain("larger than the 24 KB convergence target");
    expect(text).toContain("without emptying the file");
    expect(await readFile(memoryPath, "utf8")).toBe(before);
    expect(await readFile(landingPath, "utf8")).toContain("single-entry-over-convergence-target");
    expect(await readFile(landingPath, "utf8")).toContain("split");
  });

  it("never budget-checks the daily layer, even when the long-term file is past the ceiling", async () => {
    const root = await tempProject();
    const memoryPath = join(root, ".fusion", "memory", "MEMORY.md");
    await mkdir(join(root, ".fusion", "memory"), { recursive: true });
    const before = overCeilingMemory();
    await writeFile(memoryPath, before);

    // Byte-for-byte the original daily sentence: the budget is a long-term policy and RUFU-279 never
    // touched this wording, so a guard that also measured the daily lane would change it here.
    expect(await append(root, { layer: "daily", content: "## Loop\nfix the flake" }))
      .toBe("Appended to daily memory.");
    expect(await readFile(memoryPath, "utf8")).toBe(before);
  });

  it("measures with a stat, so an accepted append creates no landing file at all", async () => {
    // The guard reads `stat().size` — a read-only syscall — so accepting a write must leave no trace
    // beyond the append itself. A landing file appearing on an accepted write would mean the guard had
    // written before it decided.
    const root = await tempProject();
    const text = await append(root, { scope: "agent", layer: "long-term", content: "## Note\nsmall" },
      { agentMemory: { agentId: "agent-t", agentName: "Tester", memory: "", declaredPromptAgentId: "agent-t" } });
    expect(text).toContain("Appended to agent long-term memory");
    expect(existsSync(join(root, ".fusion", "agent-memory", "agent-t", `${LANDING_DAY}.md`))).toBe(false);
  });

  it("reports an agent-scope long-term write against the same budget", async () => {
    const root = await tempProject();
    const memoryPath = join(root, ".fusion", "agent-memory", "agent-t", "MEMORY.md");

    const text = await append(
      root,
      { scope: "agent", layer: "long-term", content: "## Pitfall\ncommit at step boundaries" },
      { agentMemory: { agentId: "agent-t", agentName: "Tester", memory: "", declaredPromptAgentId: "agent-t" } },
    );

    expect(text).toMatch(/^Appended to agent long-term memory \(\d+ B appended; /);
    expect(text).toContain("of 32 KB budget");
    /*
    FNXC:AgentMemoryIdentity 2026-12-18-12:06 (RUFU-1178):
    The confirmation now names the resolved target file as a trailing clause, so the author sees where
    bytes landed. The anchored budget regex above keeps its exactness; this assertion pins the new
    trailing shape.
    */
    expect(text).toContain("Target: .fusion/agent-memory/agent-t/MEMORY.md");
    expect(await readFile(memoryPath, "utf8")).toContain("## Pitfall");
  });

  it("keeps the ceiling between the budget and the injection clamp it is supposed to stay under", async () => {
    // Arithmetic the refusal sentence relies on: the accepted band is non-empty, and an accepted file is
    // small enough to be injected whole (see memory-write-ceiling.test.ts for the byte/char proof).
    expect(MEMORY_LONG_TERM_BYTE_BUDGET).toBeLessThan(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
    const corpus = overBudgetUnderCeilingMemory();
    expect(Buffer.byteLength(corpus, "utf8")).toBeGreaterThan(MEMORY_LONG_TERM_BYTE_BUDGET);
    expect(Buffer.byteLength(corpus, "utf8")).toBeLessThan(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
    expect(Buffer.byteLength(overCeilingMemory(), "utf8")).toBeGreaterThan(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
  });
});

describe("fn_memory_append daily reporting", () => {
  /*
   * FNXC:MemoryBudget 2026-09-29-23:56 (RUFU-279): the budget is a long-term policy, so the daily lane's
   * confirmation is byte-for-byte the sentence it has always been. A test that pins the untouched wording
   * is what keeps a later "consistency" pass from silently editorializing a message nobody asked about.
   */
  it("keeps the project daily sentence unchanged", async () => {
    const root = await tempProject();
    expect(await append(root, { layer: "daily", content: "## Loop\nfix the flake" })).toBe("Appended to daily memory.");
  });

  it("keeps the agent daily sentence and names its target file", async () => {
    const root = await tempProject();
    /*
    FNXC:AgentMemoryIdentity 2026-12-18-12:08 (RUFU-1178):
    This test used to pin the agent daily confirmation byte-for-byte at "Appended to agent daily
    memory." RUFU-1178 changed the shape: the confirmation now carries a trailing `Target: <path>`
    clause naming the resolved file, so the exact equality moved to the new full string. The budget
    sentence itself is untouched; only the target clause was added.
    */
    const text = await append(
      root,
      { scope: "agent", layer: "daily", content: "## Loop\nfix the flake" },
      { agentMemory: { agentId: "agent-t", agentName: "Tester", memory: "", declaredPromptAgentId: "agent-t" } },
    );
    const today = new Date().toISOString().slice(0, 10);
    expect(text).toBe(`Appended to agent daily memory. Target: .fusion/agent-memory/agent-t/${today}.md`);
  });
});

/*
FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178):
The fail-closed identity seam. A session may only append to the memory its own prompt inlined; an
undeclared declaration or a declaration that differs from the write target is refused BEFORE
syncAgentMemoryFile and before either appendFile, naming both agent ids and both memory file paths.
The assertions are bytes-on-disk state (target file untouched, foreign agent directory never created),
not only the returned text.
*/
describe("fn_memory_append agent-scope identity refusal", () => {
  it("refuses an undeclared prompt identity and creates no agent tree", async () => {
    const root = await tempProject();

    const result = await appendResult(
      root,
      { scope: "agent", layer: "long-term", content: "## Note\nshould not land" },
      { agentMemory: { agentId: "agent-t", agentName: "Tester", memory: "" } },
    );

    const text = (result.content[0] as { text: string }).text;
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ code: "MEMORY_IDENTITY_MISMATCH", declaredPromptAgentId: null, targetAgentId: "agent-t" });
    expect(text).toContain("agent memory write refused");
    expect(text).toContain("agent-t");
    expect(text).toContain(".fusion/agent-memory/agent-t/MEMORY.md");
    expect(text).toContain("No bytes were written");
    // Zero bytes on disk: the refused write seeds no tree at all.
    expect(existsSync(join(root, ".fusion", "agent-memory"))).toBe(false);
  });

  it("refuses a mismatched prompt identity naming both ids and both paths, writing nothing", async () => {
    const root = await tempProject();

    const result = await appendResult(
      root,
      { scope: "agent", layer: "long-term", content: "## Note\nshould not land" },
      { agentMemory: { agentId: "agent-t", agentName: "Tester", memory: "", declaredPromptAgentId: "agent-x" } },
    );

    const text = (result.content[0] as { text: string }).text;
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ code: "MEMORY_IDENTITY_MISMATCH", declaredPromptAgentId: "agent-x", targetAgentId: "agent-t" });
    // Both identities and both memory file paths are named in the refusal.
    expect(text).toContain("agent-x");
    expect(text).toContain("agent-t");
    expect(text).toContain(".fusion/agent-memory/agent-x/MEMORY.md");
    expect(text).toContain(".fusion/agent-memory/agent-t/MEMORY.md");
    expect(text).toContain("No bytes were written");
    // Neither the target's nor the declared agent's tree is created by a refused write.
    expect(existsSync(join(root, ".fusion", "agent-memory"))).toBe(false);
  });

  it("keeps the step-lane refusal sentence verbatim when no agent memory seam exists", async () => {
    const root = await tempProject();

    const result = await appendResult(
      root,
      { scope: "agent", layer: "long-term", content: "## Note\nno seam" },
      {},
    );

    const text = (result.content[0] as { text: string }).text;
    expect(text).toBe("ERROR: agent memory is not available in this session");
    expect(existsSync(join(root, ".fusion", "agent-memory"))).toBe(false);
  });
});
