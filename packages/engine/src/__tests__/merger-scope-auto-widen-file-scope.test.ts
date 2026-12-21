/*
FNXC:FileScopeSharedReader 2026-12-21-06:31 (RUFU-1459):
RUFU-1459 regression suite for the merge-lane writer appendAutoWidenedScopeToPrompt. The writer
used to hold two private rules over the `## File Scope` declaration — an H2-only heading matcher
with no fenced-block or Original-Description masking, and a whole-section backtick scan as the
"already declared" set. Both are gone; the writer delegates to core's locateFileScopeSection and
extractFileScopeTokens, the same pair every other writer and reader uses. Every scenario drives the
REAL exported writer through a temp-dir task directory and asserts the shared reader's own output
(extractFileScopeTokens) on the durable bytes, because "present in the string" is exactly what the
pre-fix writer failed at: a bullet written into a fenced or quoted fake heading is present but
undeclared, and merger.ts's re-parse then strips the card's own work at Layer 3.
*/
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyOriginalDescription, extractFileScopeTokens, type TaskStore } from "@fusion/core";
import { appendAutoWidenedScopeToPrompt, ScopeAutoWidenPersistError } from "../merge/merger-scope-auto-widen.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A task directory holding `document` as PROMPT.md, plus the store double the writer picks from. */
function seedTaskDir(document: string, taskId: string): { taskDir: string; promptPath: string; store: Pick<TaskStore, "getTaskDir"> } {
  const fusionDir = makeTempDir("rufu-1459-");
  const taskDir = join(fusionDir, "tasks", taskId);
  mkdirSync(taskDir, { recursive: true });
  const promptPath = join(taskDir, "PROMPT.md");
  writeFileSync(promptPath, document, "utf-8");
  return { taskDir, promptPath, store: { getTaskDir: () => taskDir } as Pick<TaskStore, "getTaskDir"> };
}

const WELL_FORMED = [
  "# Task: RUFU-1459 - T",
  "",
  "## Original Description",
  "",
  "<!-- fusion-original-description:start -->",
  "Fix it.",
  "<!-- fusion-original-description:end -->",
  "",
  "## File Scope",
  "",
  "- `src/a.ts`",
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "Do it.",
  "",
].join("\n");

/*
The pre-change writer's exact durable bytes for WELL_FORMED + files ["src/b.ts"]. The migration
must keep well-formed documents byte-identical: same insertion shape, same splice, same blank-line
boundaries. If this string ever needs to change, the change is a durable-byte difference and must
be an explicit, reviewed decision — not a side effect of the reader migration.
*/
const WELL_FORMED_EXPECTED_DURABLE = [
  "# Task: RUFU-1459 - T",
  "",
  "## Original Description",
  "",
  "<!-- fusion-original-description:start -->",
  "Fix it.",
  "<!-- fusion-original-description:end -->",
  "",
  "## File Scope",
  "",
  "- `src/a.ts`",
  "- `src/b.ts` <!-- scopeAutoWiden RUFU-1459-T -->",
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "Do it.",
  "",
].join("\n");

describe("appendAutoWidenedScopeToPrompt byte-compatibility (RUFU-1459)", () => {
  it("produces byte-identical durable bytes for a well-formed generated spec", async () => {
    const h = seedTaskDir(WELL_FORMED, "RUFU-1459-T");
    const added = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-T", files: ["src/b.ts"] });
    expect(added).toEqual(["src/b.ts"]);
    expect(readFileSync(h.promptPath, "utf-8")).toBe(WELL_FORMED_EXPECTED_DURABLE);
  });
});

describe("appendAutoWidenedScopeToPrompt (RUFU-1459 Symptom Case A: annotation dedupe)", () => {
  const ANNOTATED = [
    "# Task: T",
    "",
    "## File Scope",
    "",
    "- `src/a.ts` - see `src/b.ts`",
    "",
    "## Steps",
    "",
    "1. Go.",
    "",
  ].join("\n");

  it("appends the annotation's second path instead of skipping it as already declared", async () => {
    const h = seedTaskDir(ANNOTATED, "RUFU-1459-A1");
    const added = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-A1", files: ["src/b.ts"] });
    expect(added).toEqual(["src/b.ts"]);

    const durable = readFileSync(h.promptPath, "utf-8");
    // The operator's annotated bullet survives verbatim (no laundering).
    expect(durable).toContain("- `src/a.ts` - see `src/b.ts`");
    // The widened path lands as a real leading-candidate bullet inside the section.
    expect(durable).toContain("- `src/b.ts` <!-- scopeAutoWiden RUFU-1459-A1 -->");

    // The shared oracle — exactly what merger.ts's re-parse reads.
    const tokens = extractFileScopeTokens(durable);
    expect(tokens).toContain("src/a.ts");
    expect(tokens).toContain("src/b.ts");
    expect(tokens.filter((token) => token === "src/b.ts")).toHaveLength(1);
  });

  it("still treats a genuinely leading-declared path as declared and leaves the bytes unchanged", async () => {
    const h = seedTaskDir(ANNOTATED, "RUFU-1459-A2");
    const added = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-A2", files: ["src/a.ts"] });
    expect(added).toEqual([]);
    expect(readFileSync(h.promptPath, "utf-8")).toBe(ANNOTATED);
  });
});

describe("appendAutoWidenedScopeToPrompt (RUFU-1459 Symptom Case B: fenced fake heading)", () => {
  it("throws ScopeAutoWidenPersistError and leaves the bytes unchanged when the only heading is fenced", async () => {
    const fencedOnly = [
      "# Task: T",
      "",
      "```markdown",
      "## File Scope",
      "",
      "- `src/quoted.ts`",
      "```",
      "",
      "## Steps",
      "",
      "1. Go.",
      "",
    ].join("\n");
    const h = seedTaskDir(fencedOnly, "RUFU-1459-B1");

    await expect(
      appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-B1", files: ["src/b.ts"] }),
    ).rejects.toThrow(ScopeAutoWidenPersistError);
    expect(readFileSync(h.promptPath, "utf-8")).toBe(fencedOnly);
  });

  it("keeps the insertion inside the real section across a fenced block carrying a fake heading", async () => {
    const fencedInside = [
      "# Task: T",
      "",
      "## File Scope",
      "",
      "- `src/a.ts`",
      "",
      "```text",
      "## File Scope",
      "- `src/fenced.ts`",
      "```",
      "",
      "## Steps",
      "",
      "1. Go.",
      "",
    ].join("\n");
    const h = seedTaskDir(fencedInside, "RUFU-1459-B2");
    const added = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-B2", files: ["src/b.ts"] });
    expect(added).toEqual(["src/b.ts"]);

    const durable = readFileSync(h.promptPath, "utf-8");
    // The bullet sits after the fence, before the real successor heading — inside the real section.
    const bulletIdx = durable.indexOf("- `src/b.ts` <!-- scopeAutoWiden RUFU-1459-B2 -->");
    expect(bulletIdx).toBeGreaterThan(durable.indexOf("```"));
    expect(bulletIdx).toBeLessThan(durable.indexOf("## Steps"));

    const tokens = extractFileScopeTokens(durable);
    expect(tokens).toContain("src/a.ts");
    expect(tokens).toContain("src/b.ts");
    // A backticked token inside a fenced block declares nothing.
    expect(tokens).not.toContain("src/fenced.ts");
  });
});

describe("appendAutoWidenedScopeToPrompt (RUFU-1459 Symptom Case C: marker-bounded quoted heading)", () => {
  it("writes into the REAL section and leaves the quoted copy byte-identical", async () => {
    // The RUFU-519 composition shape: the operator description quotes a whole older generation,
    // including its own `## File Scope` heading, and applyOriginalDescription marks the region.
    const quotedDescription = [
      "## Original Description",
      "",
      "Fix the lockfile drift.",
      "",
      "The earlier generation declared this scope:",
      "",
      "## File Scope",
      "",
      "- `src/quoted.ts`",
      "",
    ].join("\n");
    const base = [
      "# Task: T",
      "",
      "## What This Delivers",
      "",
      "Publish one generation.",
      "",
      "## File Scope",
      "",
      "- `src/a.ts`",
      "",
      "## Steps",
      "",
      "### Step 0: Preflight",
      "Do it.",
      "",
    ].join("\n");
    const composed = applyOriginalDescription(base, quotedDescription);
    const h = seedTaskDir(composed, "RUFU-1459-C");

    const added = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-C", files: ["src/b.ts"] });
    expect(added).toEqual(["src/b.ts"]);

    const durable = readFileSync(h.promptPath, "utf-8");
    const quotedHeadingIdx = durable.indexOf("## File Scope");
    const realHeadingIdx = durable.lastIndexOf("## File Scope");
    expect(realHeadingIdx).toBeGreaterThan(quotedHeadingIdx);

    // The insertion lands in the REAL section, never in the quoted copy.
    const bulletIdx = durable.indexOf("- `src/b.ts` <!-- scopeAutoWiden RUFU-1459-C -->");
    expect(bulletIdx).toBeGreaterThan(realHeadingIdx);
    expect(bulletIdx).toBeLessThan(durable.indexOf("## Steps"));
    expect(durable.slice(quotedHeadingIdx, realHeadingIdx)).not.toContain("scopeAutoWiden");

    // The quoted copy is byte-identical to the composed document.
    expect(durable).toContain(composed.slice(composed.indexOf("## File Scope"), composed.indexOf("## What This Delivers")));

    const tokens = extractFileScopeTokens(durable);
    expect(tokens).toContain("src/a.ts");
    expect(tokens).toContain("src/b.ts");
    expect(tokens).not.toContain("src/quoted.ts");
  });
});

describe("appendAutoWidenedScopeToPrompt (RUFU-1459 placement and idempotence)", () => {
  it("writes the new bullet as the section's last line when only a one-hash heading follows", async () => {
    const oneHashClose = [
      "# Task: T",
      "",
      "## File Scope",
      "",
      "- `src/a.ts`",
      "",
      "# Appendix",
      "",
      "trailing content stays at the file tail",
      "",
    ].join("\n");
    const h = seedTaskDir(oneHashClose, "RUFU-1459-P");
    const added = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-P", files: ["src/b.ts"] });
    expect(added).toEqual(["src/b.ts"]);

    const durable = readFileSync(h.promptPath, "utf-8");
    const bulletIdx = durable.indexOf("- `src/b.ts` <!-- scopeAutoWiden RUFU-1459-P -->");
    const appendixIdx = durable.indexOf("# Appendix");
    expect(bulletIdx).toBeGreaterThan(-1);
    expect(bulletIdx).toBeLessThan(appendixIdx);
    // The last non-empty line of the section body is the new bullet — never the file tail.
    const sectionBody = durable.slice(0, appendixIdx);
    expect(sectionBody.trimEnd().split("\n").pop()).toBe("- `src/b.ts` <!-- scopeAutoWiden RUFU-1459-P -->");
    expect(durable.trimEnd().endsWith("trailing content stays at the file tail")).toBe(true);
    expect(extractFileScopeTokens(durable)).toContain("src/b.ts");
  });

  it("is idempotent: a second call with an already-appended marker line returns [] and changes nothing", async () => {
    const h = seedTaskDir(WELL_FORMED, "RUFU-1459-I");
    const first = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-I", files: ["src/b.ts"] });
    expect(first).toEqual(["src/b.ts"]);
    const durableOnce = readFileSync(h.promptPath, "utf-8");

    const second = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-I", files: ["src/b.ts"] });
    expect(second).toEqual([]);
    expect(readFileSync(h.promptPath, "utf-8")).toBe(durableOnce);
  });

  it("reader-consistency: after a multi-file append every appended path is declared", async () => {
    const h = seedTaskDir(WELL_FORMED, "RUFU-1459-R");
    const added = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-R", files: ["src/b.ts", "src/c.ts"] });
    expect(added).toEqual(["src/b.ts", "src/c.ts"]);

    const durable = readFileSync(h.promptPath, "utf-8");
    const tokens = extractFileScopeTokens(durable);
    for (const file of added) {
      expect(tokens, `declared set must contain ${file}`).toContain(file);
    }
  });

  it("returns [] without touching the file when the file list is empty", async () => {
    const h = seedTaskDir(WELL_FORMED, "RUFU-1459-E");
    const added = await appendAutoWidenedScopeToPrompt({ store: h.store, taskId: "RUFU-1459-E", files: [] });
    expect(added).toEqual([]);
    expect(readFileSync(h.promptPath, "utf-8")).toBe(WELL_FORMED);
  });
});
