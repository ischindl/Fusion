import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LONG_TERM_MEMORY_AUDIT_EVENTS,
  consolidateLongTermMemoryContent,
  discoverLongTermMemoryTargets,
  longTermMemoryOverBudgetSignature,
  MEMORY_SNAPSHOT_RETENTION_FLOOR_MS,
  resetSnapshotRetentionFloorForTests,
  runLongTermMemoryMaintenance,
  type LongTermMemoryAuditEmit,
  type LongTermMemoryBackupReceipt,
} from "../long-term-consolidation.js";
import { MEMORY_LONG_TERM_HOT_TARGET_BYTES, MEMORY_LONG_TERM_WRITE_CEILING_BYTES, clampMemoryKeepingNewest } from "../memory-budget.js";
/*
FNXC:MemoryRenderTruth 2026-12-17-23:20 (RUFU-822): the render-truth inputs are imported from the
SAME modules the production pass consumes, so these pins assert the audit row against the shipped
render functions rather than a re-derivation.
*/
import { fitMemoryHeadingIndex, fitMemoryIndexFromRoot, sanitizeAgentMemoryId } from "../../agents/agent-memory-index.js";
import { MAX_MEMORY_LENGTH } from "../../agents/memory-limits.js";
import { PROJECT_MEMORY_INDEX_BUDGET_BYTES } from "../long-term-consolidation.js";
import { buildLongTermMemoryNoticeId, notifyLongTermMemoryNonConvergence } from "../long-term-memory-notice.js";

/**
 * RUFU-279: the durable `MEMORY.md` files had no maintenance path at all. These tests own the two
 * properties that make a maintenance path safe to run by default on every engine start: it must be a
 * pure function of the bytes (no model, no judgment) and it must never lose or overwrite content.
 */

const tempDirs: string[] = [];

async function makeTempProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-memory-consolidation-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion", "memory"), { recursive: true });
  return root;
}

async function writeProjectMemory(root: string, content: string): Promise<string> {
  const path = join(root, ".fusion", "memory", "MEMORY.md");
  await writeFile(path, content);
  return path;
}

async function writeAgentMemory(root: string, agentId: string, content: string): Promise<string> {
  const dir = join(root, ".fusion", "agent-memory", agentId);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "MEMORY.md");
  await writeFile(path, content);
  return path;
}

/** A body large enough to breach a small injected budget, with `duplicates` repeated sections. */
function memoryContent(entries: number, opts?: { duplicateOf?: number }): string {
  const lines = ["# Project Memory", ""];
  for (let i = 0; i < entries; i++) {
    lines.push(`## Entry ${i}`, `Body ${i} — a durable lesson about ${"padding ".repeat(6)}.`, "");
  }
  if (opts?.duplicateOf) {
    for (let i = 0; i < opts.duplicateOf; i++) {
      // Re-appended restatements: same heading, same body, cosmetically different whitespace/case.
      lines.push(`## ENTRY ${i} `, `Body ${i} — a durable lesson about ${"padding ".repeat(6)}.`, "");
    }
  }
  return `${lines.join("\n")}\n`;
}

/*
FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
The cold tier is addressed by the injected clock, so every test that proves an archive exists pins the
same date the sweep was given, instead of reading today's date from the host. Tests that prove an
archive does NOT exist list the directory instead, because they leave the clock unpinned.
*/
const ARCHIVE_FILE = "ARCHIVE-2026-09-30.md";
const CLOCK_2026_09_30 = () => Date.UTC(2026, 8, 30);

/**
 * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
 * One section bigger than any budget maintenance is allowed to apply. It is the shape the roll-up can
 * report and cannot retire, and so the only way left to reach a genuine no-change plan: it keeps the
 * "this pass produced no snapshot" precondition reachable after the all-unique dead end was removed.
 */
function unshrinkableMemory(): string {
  return `# Project Memory\n\n## The one enormous note\n${"u".repeat(400)}\n`;
}

/** Every cold-tier filename present in one memory directory, whatever date the sweep stamped it with. */
async function archivePathsIn(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && /^ARCHIVE-\d{4}-\d{2}-\d{2}\.md$/.test(entry.name))
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

function collectAudit(): { rows: Array<{ event: string; target: string; metadata: Record<string, unknown> }>; emit: LongTermMemoryAuditEmit } {
  const rows: Array<{ event: string; target: string; metadata: Record<string, unknown> }> = [];
  return {
    rows,
    emit: async (event, payload) => {
      rows.push({ event, target: payload.target, metadata: payload.metadata });
    },
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("consolidateLongTermMemoryContent", () => {
  it("returns the input unchanged when nothing is an exact duplicate", () => {
    const content = "# T\n\n## A\nalpha\n\n## B\nbeta\n";
    const plan = consolidateLongTermMemoryContent(content);

    expect(plan.content).toBe(content);
    expect(plan.changed).toBe(false);
    expect(plan.duplicateSectionsCollapsed).toBe(0);
    expect(plan.conflictsRetained).toBe(0);
    expect(plan.entriesBefore).toBe(2);
  });

  it("collapses an exact duplicate to the first occurrence, whitespace and case aside", () => {
    const content = "# T\n\n## Rule\nbody text\n\n##  rule \nbody text  \n\n## Other\nkept\n";
    const plan = consolidateLongTermMemoryContent(content);

    expect(plan.duplicateSectionsCollapsed).toBe(1);
    expect(plan.entriesBefore).toBe(3);
    expect(plan.entriesAfter).toBe(2);
    expect(plan.content).toContain("## Rule");
    expect(plan.content).not.toContain("##  rule ");
    expect(plan.content).toContain("## Other");
    // Untouched sections keep their raw bytes, so the only change is the dropped duplicate.
    expect(plan.content).toContain("body text\n\n## Other");
  });

  it("counts a same-heading different-body pair as a conflict and keeps both", () => {
    const content = "# T\n\n## Rule\nfirst stance\n\n## Rule\nsecond stance\n";
    const plan = consolidateLongTermMemoryContent(content);

    expect(plan.duplicateSectionsCollapsed).toBe(0);
    expect(plan.conflictsRetained).toBe(2);
    expect(plan.content).toContain("first stance");
    expect(plan.content).toContain("second stance");
    expect(plan.entriesAfter).toBe(2);
  });

  it("is idempotent and deterministic", () => {
    const first = consolidateLongTermMemoryContent(memoryContent(8, { duplicateOf: 4 }));
    const second = consolidateLongTermMemoryContent(first.content);

    expect(first.duplicateSectionsCollapsed).toBe(4);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
    expect(consolidateLongTermMemoryContent(memoryContent(8, { duplicateOf: 4 })).content).toBe(first.content);
  });

  it("survives a CRLF file without normalizing line endings", () => {
    const crlf = "# T\r\n## A\r\nalpha\r\n## A\r\nalpha\r\n";
    const plan = consolidateLongTermMemoryContent(crlf);

    expect(plan.duplicateSectionsCollapsed).toBe(1);
    expect(plan.content).toBe("# T\r\n## A\r\nalpha\r\n");
    // No stray LF: a rewrite must not silently re-endline the file for every reader and git diff.
    expect(plan.content.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("collapses a 306-entry file down while keeping every distinct body verbatim", () => {
    // The real-world shape from the defect: hundreds of entries, a meaningful share of them re-appends.
    const content = memoryContent(306, { duplicateOf: 60 });
    const before = consolidateLongTermMemoryContent(content);

    expect(before.entriesBefore).toBe(366);
    expect(before.duplicateSectionsCollapsed).toBe(60);
    expect(before.entriesAfter).toBe(306);
    for (let i = 0; i < 306; i++) {
      expect(before.content).toContain(`Body ${i} — a durable lesson about`);
    }
    expect(before.content).not.toContain("## ENTRY 59");
  });
});

describe("discoverLongTermMemoryTargets", () => {
  it("finds the project file and every agent file, ignoring other content", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, "# Project Memory\n");
    await writeAgentMemory(root, "agent-b", "# B\n\n## x\ny\n");
    await writeAgentMemory(root, "agent-a", "# A\n");
    await mkdir(join(root, ".fusion", "agent-memory", "agent-c"), { recursive: true });
    await writeFile(join(root, ".fusion", "agent-memory", "agent-c", "dreams.md"), "# not memory\n");

    const targets = discoverLongTermMemoryTargets(root);
    expect(targets.map((t) => t.scope).sort()).toEqual(["agent", "agent", "project"]);
    expect(targets.filter((t) => t.scope === "agent").map((t) => t.agentId)).toEqual(["agent-a", "agent-b"]);
    expect(targets.find((t) => t.scope === "project")?.path).toBe(join(root, ".fusion", "memory", "MEMORY.md"));
  });

  it("returns nothing when no memory tree exists yet", async () => {
    const root = await mkdtemp(join(tmpdir(), "fusion-memory-empty-"));
    tempDirs.push(root);
    expect(discoverLongTermMemoryTargets(root)).toEqual([]);
  });
});

describe("runLongTermMemoryMaintenance", () => {
  it("leaves a within-budget file byte-identical and emits no audit row", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(3, { duplicateOf: 1 }));
    const before = await readFile(path, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 100_000,
      audit: audit.emit,
      createBackup: async () => ({ scope: "all" }),
    });

    expect(result).toMatchObject({ scanned: 1, withinBudget: 1, overBudget: 0, rewritten: 0, failures: 0 });
    expect(await readFile(path, "utf8")).toBe(before);
    expect(audit.rows).toEqual([]);
  });

  /*
   * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
   * RUFU-279's version of this test ended with `entryCountAfter: 6` and every body still in the hot
   * file. At `budgetBytes: 200` the collapsed six sections still exceed the 150-byte hot target, so the
   * roll-up now ALSO retires the oldest of them. The duplicate-collapse assertions are unchanged; the
   * loss-free assertion is strengthened from "all bodies are in MEMORY.md" to "every body is in the hot
   * file or in the cold tier, and the hot file actually fits".
   */
  it("reports a breach, backs up first, then collapses exact duplicates", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const before = memoryContent(6, { duplicateOf: 3 });
    const audit = collectAudit();
    const createBackup = vi.fn(async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt);

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      now: () => Date.UTC(2026, 8, 30),
      createBackup,
    });

    expect(result.overBudget).toBe(1);
    expect(result.duplicateSectionsCollapsed).toBe(3);
    expect(result.rewritten).toBe(1);
    // Backup ordering is the loss-free guarantee: the backup must have been taken for this sweep.
    expect(createBackup).toHaveBeenCalledTimes(1);

    const after = await readFile(path, "utf8");
    expect(Buffer.byteLength(after, "utf8")).toBeLessThan(Buffer.byteLength(before, "utf8"));
    expect(Buffer.byteLength(after, "utf8")).toBeLessThanOrEqual(150);

    const archivePath = join(root, ".fusion", "memory", ARCHIVE_FILE);
    const archive = await readFile(archivePath, "utf8");
    for (let i = 0; i < 6; i++) {
      expect(after.includes(`Body ${i} —`) || archive.includes(`Body ${i} —`)).toBe(true);
    }
    // The newest note is what stays hot; the retirement takes the oldest first.
    expect(after).toContain("Body 5 —");
    expect(archive).toContain("Body 0 —");

    expect(audit.rows.map((row) => row.event)).toEqual([
      LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget,
      LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated,
    ]);
    expect(audit.rows[0].metadata).toMatchObject({ scope: "project", budgetBytes: 200, entryCount: 9 });
    expect(audit.rows[1].metadata).toMatchObject({
      scope: "project",
      entryCountBefore: 9,
      duplicateSectionsCollapsed: 3,
      rolledUpSections: result.rolledUpSections,
      // The point of the roll-up: the hot file is now inside the bound, so the row stops claiming a
      // standing breach instead of implying the breach is unresolved.
      stillOverBudget: false,
    });
    const entryCountAfter = Number(audit.rows[1].metadata.entryCountAfter);
    expect(entryCountAfter).toBeGreaterThan(0);
    expect(entryCountAfter).toBeLessThan(9);

    /*
     * FNXC:MemoryBudget 2026-11-20-13:52 (RUFU-665, carried Delta 1 from RUFU-774):
     * The other half of the distinct-signal pair asserted on the ceiling-skip test. A file the sweep DID
     * open and could not fix by collapsing anything announces that a second remedy exists; an above-ceiling
     * file that was never parsed claims neither. Without this half, "both false" would be ambiguous again.
     */
    expect(audit.rows[0].metadata).toMatchObject({
      tooLarge: false,
      collapseCanConverge: false,
      retirementCanConverge: true,
    });
  });

  /*
   * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
   * SYMPTOM ACCEPTANCE for "long-term memory keeps reaching the budget limit and the sweep cannot fix
   * it". RUFU-279's version of this test was named "reports an all-unique breach without backing up or
   * touching the file" and asserted `rewritten: 0`, an untouched file, and no backup call — it encoded
   * the dead end as the intended contract (the production file was 594,273 B over 306 distinct entries,
   * so the collapse legally removed nothing and the sweep could only re-announce the breach forever).
   * That assertion is the defect, so it is replaced rather than softened: the same input now backs up,
   * archives the oldest whole sections, and lands the hot file inside the bound.
   */
  it("converges an all-unique breach: backs up, archives the oldest sections, and lands under the bound", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6));
    const before = memoryContent(6);
    const audit = collectAudit();
    const createBackup = vi.fn(async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt);

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      now: CLOCK_2026_09_30,
      createBackup,
    });

    expect(result).toMatchObject({
      overBudget: 1,
      duplicateSectionsCollapsed: 0,
      conflictsRetained: 0,
      rewritten: 1,
      failures: 0,
    });
    expect(result.rolledUpSections).toBeGreaterThan(0);
    expect(result.rolledUpBytes).toBeGreaterThan(0);

    // With a rewrite pending, the backup is a precondition, so it must have run.
    expect(createBackup).toHaveBeenCalledTimes(1);

    const after = await readFile(path, "utf8");
    expect(after).not.toBe(before);
    expect(Buffer.byteLength(after, "utf8")).toBeLessThanOrEqual(150);

    // Loss-free across both tiers: nothing the author wrote disappeared.
    const archive = await readFile(join(root, ".fusion", "memory", ARCHIVE_FILE), "utf8");
    for (let i = 0; i < 6; i++) {
      expect(after.includes(`Body ${i} —`) || archive.includes(`Body ${i} —`)).toBe(true);
    }

    expect(audit.rows.map((row) => row.event)).toEqual([
      LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget,
      LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated,
    ]);
    // The two booleans the operator needs to route the finding: duplicates cannot fix this file, only
    // retirement can. That distinction is the whole difference between the two production shapes.
    expect(audit.rows[0].metadata).toMatchObject({
      duplicatesFound: false,
      conflictsFound: false,
      tooLarge: false,
      collapseCanConverge: false,
      retirementCanConverge: true,
    });
    expect(audit.rows[1].metadata).toMatchObject({
      duplicateSectionsCollapsed: 0,
      rolledUpSections: result.rolledUpSections,
      stillOverBudget: false,
    });
  });

  it("re-running a converged hot file writes nothing and emits no finding", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6));
    await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: async () => {},
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }),
    });
    const converged = await readFile(path, "utf8");

    const audit = collectAudit();
    const createBackup = vi.fn(async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt);
    const second = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      now: CLOCK_2026_09_30,
      createBackup,
    });

    expect(second).toMatchObject({ withinBudget: 1, overBudget: 0, rewritten: 0, rolledUpSections: 0, failures: 0 });
    expect(await readFile(path, "utf8")).toBe(converged);
    // Convergence is terminal while the file stays small: no finding, no snapshot, no churn.
    expect(audit.rows).toEqual([]);
    expect(createBackup).not.toHaveBeenCalled();
  });

  it("appends only newly-moved sections to a same-day archive instead of duplicating them", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6));
    const runOnce = () =>
      runLongTermMemoryMaintenance({
        rootDir: root,
        budgetBytes: 200,
        audit: async () => {},
        now: CLOCK_2026_09_30,
        createBackup: async () => ({ scope: "all" }),
      });

    await runOnce();
    const archivePath = join(root, ".fusion", "memory", ARCHIVE_FILE);
    const firstArchive = await readFile(archivePath, "utf8");

    // The author keeps writing, so the hot file breaches again and the sweep retires more sections.
    await writeFile(path, `${await readFile(path, "utf8")}${memoryContent(8).replace(/^# Project Memory\n\n/, "")}`, "utf8");
    await runOnce();
    const secondArchive = await readFile(archivePath, "utf8");

    // The already-cold bytes were preserved, not rewritten, and the new arrivals appear exactly once.
    expect(secondArchive.startsWith(firstArchive)).toBe(true);
    const headings = secondArchive.split("\n").filter((line) => line.startsWith("## ")).length;
    const uniqueHeadings = new Set(secondArchive.split("\n").filter((line) => line.startsWith("## "))).size;
    expect(headings).toBe(uniqueHeadings);
  });

  /*
   * FNXC:MemoryBudget 2026-11-20-12:50 (RUFU-665):
   * The maintenance-level shape of the same defect: append-only memory reuses headings ("## Tick notes"
   * every tick), so a sweep whose archive identity is the heading alone would drop the second body from
   * the append while the hot shrink still removed it — content gone from the working set with a post-verify
   * that reports the heading as present, and a sweep that re-plans the same section forever.
   */
  /*
   * FNXC:MemoryBudget 2026-11-20-12:50 (RUFU-665):
   * The whole claim of the roll-up in one assertion set: after a sweep, every section body the author had
   * written is still on disk exactly once, in one of the two files. Anything else is a rewrite or a
   * deletion wearing the word "maintenance", and this is the only place the claim can be checked — the
   * planner proves its own arithmetic, which is not the same as bytes surviving.
   */
  it("keeps every author body exactly once across the hot file and the cold tier", async () => {
    const root = await makeTempProject();
    const content = memoryContent(10);
    const path = await writeProjectMemory(root, content);
    const bodies = content
      .split("\n")
      .filter((line) => line.startsWith("Body "))
      .map((line) => line.trim());
    expect(bodies.length).toBe(10);

    await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 400,
      audit: async () => {},
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }),
    });

    const hot = await readFile(path, "utf8");
    const archive = await readFile(join(root, ".fusion", "memory", ARCHIVE_FILE), "utf8");
    const combined = `${hot}\n${archive}`;

    for (const body of bodies) {
      const occurrences = combined.split(body).length - 1;
      expect(occurrences, `author body present ${occurrences} times instead of exactly once: ${body.slice(0, 40)}`).toBe(1);
    }
    // What left the injected file is exactly what the cold tier now holds.
    for (const body of bodies) {
      if (hot.includes(body)) continue;
      expect(archive, `retired from the hot file and absent from the cold tier: ${body.slice(0, 40)}`).toContain(body);
    }
  });

  it("retires two same-heading sections with different bodies and keeps both verbatim", async () => {
    const root = await makeTempProject();
    const first = `- first tick: the lockfile drifted in the plugin workspace ${"x".repeat(300)}`;
    const second = `- second tick: the gate failed on the hash, not the lint ${"y".repeat(300)}`;
    const filler = Array.from({ length: 6 }, (_, i) => `## Filler ${i}\n- ${"f".repeat(300)}`).join("\n\n");
    await writeProjectMemory(root, `# Project Memory\n\n## Tick notes\n${first}\n\n## Tick notes\n${second}\n\n${filler}\n`);

    const run = () =>
      runLongTermMemoryMaintenance({
        rootDir: root,
        budgetBytes: 2_000,
        audit: async () => {},
        now: CLOCK_2026_09_30,
        createBackup: async () => ({ scope: "all" }),
      });

    const result = await run();
    expect(result.rolledUpSections).toBeGreaterThan(0);

    const hot = await readFile(join(root, ".fusion", "memory", "MEMORY.md"), "utf8");
    const archive = await readFile(join(root, ".fusion", "memory", ARCHIVE_FILE), "utf8");
    const cold = hot + archive;

    // Both bodies survive somewhere, and the file that holds them holds them exactly once each.
    expect(cold).toContain("first tick: the lockfile drifted");
    expect(cold).toContain("second tick: the gate failed on the hash");
    expect(archive.split("first tick: the lockfile drifted").length - 1).toBeLessThanOrEqual(1);
    expect(archive.split("second tick: the gate failed").length - 1).toBeLessThanOrEqual(1);

    // A re-run on a file that has converged is silent: nothing appended, nothing rewritten.
    const archiveBefore = archive;
    const again = await run();
    expect(again.rewritten).toBe(0);
    expect(await readFile(join(root, ".fusion", "memory", ARCHIVE_FILE), "utf8")).toBe(archiveBefore);
  });

  /*
   * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
   * The ordering claim this card turns on: the cold tier is written BEFORE the hot file shrinks, so the
   * only failure mode the move can have is a section that briefly exists in two places. Here the archive
   * volume is unwritable, and the author's bytes must stay exactly where they were. Had the hot shrink
   * run first, this test would be measuring deleted content.
   */
  it("leaves the hot file untouched when the cold-tier write fails, because only duplication is acceptable", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6));
    const before = await readFile(path, "utf8");
    const audit = collectAudit();
    const memoryDir = join(root, ".fusion", "memory");
    // Readable so the pre-write existence probe still answers, but nothing may be created in it.
    await chmod(memoryDir, 0o500);
    try {
      const result = await runLongTermMemoryMaintenance({
        rootDir: root,
        budgetBytes: 200,
        audit: audit.emit,
        now: CLOCK_2026_09_30,
        createBackup: async () => ({ scope: "all" }),
      });

      // Author content stays exactly where it was: the refused move never reached the hot file.
      expect(await readFile(path, "utf8")).toBe(before);
      expect(result.rewritten).toBe(0);
      expect(result.rolledUpSections).toBe(0);
      expect(result.failures).toBe(1);
      expect(audit.rows.some((row) => row.metadata.stage === "write")).toBe(true);
      expect(audit.rows.some((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated)).toBe(false);
    } finally {
      // Restore writability so the temp-tree cleanup can unlink the directory.
      await chmod(memoryDir, 0o700);
    }
  });

  it("never treats a cold-tier archive as a maintenance target", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6));
    const archivePath = join(root, ".fusion", "memory", ARCHIVE_FILE);
    // A cold file bigger than the budget: maintenance must not re-plan it, or the ceiling just moved.
    await writeFile(archivePath, memoryContent(40), "utf8");
    const archiveBefore = await readFile(archivePath, "utf8");

    const targets = discoverLongTermMemoryTargets(root);
    expect(targets.map((target) => target.path)).not.toContain(archivePath);

    await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: async () => {},
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }),
    });

    expect(await readFile(archivePath, "utf8")).toBe(archiveBefore);
  });

  /*
   * FNXC:MemoryBudget 2026-09-30-01:29 (RUFU-279), amended 2026-11-20-13:35 (RUFU-665):
   * Maintenance must never INVENT a compaction — a summary pass would mean deleting durable memory, which
   * RUFU-279 rules out — and it must not spend a backup snapshot when there is no rewrite to protect.
   * RUFU-279 also asserted the second half of that sentence as "an all-unique breach therefore rewrites
   * nothing at all"; the file that produced it (594,273 B over 306 distinct entries) is now converged by
   * retiring whole oldest sections verbatim, and that superseded claim is recorded on the test that owns
   * it. What did NOT change is this one: with no backup, nothing is written anywhere.
   */

  it("never writes when the backup fails, and records the stage", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const before = await readFile(path, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      createBackup: async () => {
        throw new Error("disk full");
      },
    });

    expect(await readFile(path, "utf8")).toBe(before);
    expect(result.rewritten).toBe(0);
    expect(result.failures).toBe(1);
    // No backup, and so no rewrite and no cold-tier append either: the archive is gated on the same
    // backup precondition the hot write is, so a refused rewrite leaves nothing behind.
    expect(await archivePathsIn(join(root, ".fusion", "memory"))).toEqual([]);
    const failed = audit.rows.find((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.failed);
    expect(failed?.metadata).toMatchObject({ stage: "backup" });
    expect(audit.rows.some((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated)).toBe(false);
  });

  it("leaves a target uncovered by the backup scope untouched", async () => {
    const root = await makeTempProject();
    const projectPath = await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const agentPath = await writeAgentMemory(root, "agent-1", memoryContent(6, { duplicateOf: 3 }));
    const agentBefore = await readFile(agentPath, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      createBackup: async () => ({ scope: "project" }),
    });

    expect(await readFile(agentPath, "utf8")).toBe(agentBefore);
    expect(await readFile(projectPath, "utf8")).not.toBe(agentBefore);
    expect(result.rewritten).toBe(1);
    // An uncovered target gets NO cold-tier file: the archive is part of the same rewrite, so a
    // scope-limited backup cannot leak retired sections out of the scope it does not cover.
    expect(await archivePathsIn(join(root, ".fusion", "agent-memory", "agent-1"))).toEqual([]);
    const scopeFailure = audit.rows.find((row) => row.metadata.stage === "backup-scope");
    expect(scopeFailure?.metadata).toMatchObject({ scope: "agent", agentId: "agent-1", backupScope: "project" });
  });

  it("aborts a rewrite when the file changed after the plan was built", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const audit = collectAudit();
    const concurrentAppend = "\n## Someone else\nwritten during the sweep\n";

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      // The backup call is the window in which a concurrent append can land; prove the re-read wins.
      createBackup: async () => {
        await writeFile(path, memoryContent(6, { duplicateOf: 3 }) + concurrentAppend);
        return { scope: "all" };
      },
    });

    const after = await readFile(path, "utf8");
    expect(result.rewritten).toBe(0);
    expect(result.failures).toBe(1);
    // The concurrent author's bytes survive untouched; the collapse waits for the next sweep.
    expect(after).toContain(concurrentAppend.trim());
    // An archive whose hot sections were refused would duplicate author text into a second file, so the
    // same re-read proof gates the cold tier too.
    expect(await archivePathsIn(join(root, ".fusion", "memory"))).toEqual([]);
    expect(audit.rows.some((row) => row.metadata.stage === "concurrent-write")).toBe(true);
  });

  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * The former test at this location - "reports a file above the cost bound without parsing it" -
   * asserted the ELIGIBILITY skip: a file above `maxBytes` was never parsed, never retired, and grew
   * forever while the row claimed the breach. That contract is deliberately removed: the bound now
   * selects the WORK path. What replaces it is the convergence invariant: above the bound the bounded
   * streaming scan runs, retires at most the bound's worth of whole sections per pass into the cold
   * tier, and continues across passes until the file descends. The `too-large` row survives ONLY as a
   * measured no-work claim (no whole section fits the bound), and it carries the measurement
   * (entryCount, oldestSectionBytes) that makes the claim arithmetically checkable.
   */
  it("stream-retires a file above the cost bound and converges across passes", async () => {
    const root = await makeTempProject();
    // ~3 KB of whole sections, far above the injected 400 B per-pass bound.
    const content = memoryContent(30);
    const path = await writeProjectMemory(root, content);
    const before = await readFile(path, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      hotTargetBytes: 200,
      maxBytes: 400,
      audit: audit.emit,
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });

    expect(result.overBudget).toBe(1);
    expect(result.streamedTargets).toBe(1);
    expect(result.skippedTooLarge).toBe(0);
    expect(result.rewritten).toBe(1);
    // A streamed retirement is never a collapse: the counts stay at zero because the path does not
    // evaluate duplicates at all.
    expect(result.duplicateSectionsCollapsed).toBe(0);
    expect(result.conflictsRetained).toBe(0);
    expect(result.failures).toBe(0);
    expect(result.bytesToHotTarget).toBeGreaterThan(0);

    const after = await readFile(path, "utf8");
    expect(Buffer.byteLength(after, "utf8")).toBeLessThan(Buffer.byteLength(before, "utf8"));
    // Nothing is lost: every body lives in the hot file or in the cold tier, never nowhere.
    const archives = await archivePathsIn(join(root, ".fusion", "memory"));
    expect(archives).toEqual([join(root, ".fusion", "memory", ARCHIVE_FILE)]);
    const archive = await readFile(archives[0]!, "utf8");
    let lost = 0;
    for (let i = 0; i < 30; i++) {
      if (!after.includes(`Body ${i} —`) && !archive.includes(`Body ${i} —`)) lost += 1;
    }
    expect(lost).toBe(0);
    // The retired regions are whole sections, verbatim.
    expect(archive).toContain("## Entry 0\n");

    // The finding announces a REAL convergent path, not the old both-false ceiling skip.
    const finding = audit.rows.find((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget);
    expect(finding?.metadata).toMatchObject({
      tooLarge: false,
      retirementMode: "streamed",
      retirementCanConverge: true,
      collapseEvaluated: false,
      entryCount: 30,
    });
    const consolidated = audit.rows.find((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated);
    expect(consolidated?.metadata).toMatchObject({
      retirementMode: "streamed",
      stillOverBudget: true,
      scope: "project",
    });
    // The streamed row's closed key set: no collapse counts (never evaluated), mode named.
    expect(Object.keys(consolidated!.metadata).sort()).toEqual(
      [
        "scope",
        "bytesBefore",
        "bytesAfter",
        "budgetBytes",
        "hotTargetBytes",
        "entryCountBefore",
        "entryCountAfter",
        "rolledUpSections",
        "rolledUpBytes",
        "stillOverBudget",
        "retirementMode",
      ].sort(),
    );

    // The continuation: a second pass retires more at the same bound, and the archive grows.
    const firstSize = (await stat(path)).size;
    const firstArchiveSize = (await stat(archives[0]!)).size;
    const audit2 = collectAudit();
    const result2 = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      hotTargetBytes: 200,
      maxBytes: 400,
      audit: audit2.emit,
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });
    expect(result2.rewritten).toBe(1);
    expect((await stat(path)).size).toBeLessThan(firstSize);
    expect((await stat(archives[0]!)).size).toBeGreaterThan(firstArchiveSize);
    // The region retired in pass one is NOT re-retired in pass two (the hot file's head moved on).
    const archive2 = await readFile(archives[0]!, "utf8");
    expect(archive2).toContain("## Entry 0\n");
  });

  it("reports a measured too-large only when no whole section fits the per-pass bound", async () => {
    const root = await makeTempProject();
    // Two sections, the oldest alone above the 100 B bound: the scan proves the refusal.
    const content = `# Project Memory\n\n## The enormous one\n${"u".repeat(500)}\n\n## Small\nok\n`;
    const path = await writeProjectMemory(root, content);
    const before = await readFile(path, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      hotTargetBytes: 50,
      maxBytes: 100,
      audit: audit.emit,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });

    expect(result.overBudget).toBe(1);
    expect(result.skippedTooLarge).toBe(1);
    expect(result.streamedTargets).toBe(0);
    expect(result.rewritten).toBe(0);
    // A measured no-work claim is not a maintenance failure.
    expect(result.failures).toBe(0);
    expect(await readFile(path, "utf8")).toBe(before);
    expect(await archivePathsIn(join(root, ".fusion", "memory"))).toEqual([]);

    const failed = audit.rows.find((row) => row.metadata.stage === "too-large");
    expect(failed?.event).toBe(LONG_TERM_MEMORY_AUDIT_EVENTS.failed);
    // The row carries the MEASUREMENT that proves the refusal, so a reader can re-derive it.
    expect(failed?.metadata).toMatchObject({
      stage: "too-large",
      entryCount: 2,
      retirementMode: "streamed",
    });
    expect(Number(failed?.metadata.oldestSectionBytes)).toBeGreaterThan(100);

    const finding = audit.rows.find((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget);
    expect(finding?.metadata).toMatchObject({
      tooLarge: true,
      retirementMode: "streamed",
      // The real entry count - the file WAS parsed. The old shape claimed 0 because it never opened.
      entryCount: 2,
      collapseEvaluated: false,
    });
    // Both convergence booleans false beside a MEASURED tooLarge now means "parsed, and no whole
    // section fits the bound" - a different claim from the retired "never opened the file".
    expect(finding?.metadata.collapseCanConverge).toBe(false);
    expect(finding?.metadata.retirementCanConverge).toBe(false);
  });

  it("reports a heading-less file above the bound as measured no-work with zero entries", async () => {
    const root = await makeTempProject();
    const content = `# Project Memory\n\n${"bullet ".repeat(200)}\n`;
    const path = await writeProjectMemory(root, content);
    const before = await readFile(path, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      hotTargetBytes: 50,
      maxBytes: 100,
      audit: audit.emit,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });

    expect(result.skippedTooLarge).toBe(1);
    expect(result.rewritten).toBe(0);
    expect(result.failures).toBe(0);
    expect(await readFile(path, "utf8")).toBe(before);

    const failed = audit.rows.find((row) => row.metadata.stage === "too-large");
    expect(failed?.metadata).toMatchObject({ entryCount: 0, oldestSectionBytes: 0, retirementMode: "streamed" });
    const finding = audit.rows.find((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget);
    expect(finding?.metadata).toMatchObject({ tooLarge: true, entryCount: 0, retirementMode: "streamed" });
  });

  it("refuses a streamed target whose backup receipt does not cover its scope, creating no cold tier", async () => {
    const root = await makeTempProject();
    const agentPath = await writeAgentMemory(root, "agent-1", memoryContent(30));
    const agentBefore = await readFile(agentPath, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      hotTargetBytes: 200,
      maxBytes: 400,
      audit: audit.emit,
      createBackup: async () => ({ scope: "project" }) satisfies LongTermMemoryBackupReceipt,
    });

    expect(result.rewritten).toBe(0);
    expect(result.failures).toBe(1);
    expect(await readFile(agentPath, "utf8")).toBe(agentBefore);
    // An uncovered streamed target gets NO cold-tier file, exactly as an uncovered whole-file target.
    expect(await archivePathsIn(join(root, ".fusion", "agent-memory", "agent-1"))).toEqual([]);
    const scopeFailure = audit.rows.find((row) => row.metadata.stage === "backup-scope");
    expect(scopeFailure?.metadata).toMatchObject({
      scope: "agent",
      agentId: "agent-1",
      backupScope: "project",
      retirementMode: "streamed",
    });
  });

  it("refuses a streamed rewrite when the file changed after the scan, keeping the author's bytes", async () => {
    const root = await makeTempProject();
    const content = memoryContent(30);
    const path = await writeProjectMemory(root, content);
    const audit = collectAudit();
    const concurrentAppend = "\n## Someone else\nwritten during the sweep\n";

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      hotTargetBytes: 200,
      maxBytes: 400,
      audit: audit.emit,
      // The backup call is the window in which a concurrent append can land; prove the re-verify wins.
      createBackup: async () => {
        await writeFile(path, content + concurrentAppend);
        return { scope: "all" } satisfies LongTermMemoryBackupReceipt;
      },
    });

    const after = await readFile(path, "utf8");
    expect(result.rewritten).toBe(0);
    expect(result.failures).toBe(1);
    // The concurrent author's bytes survive untouched; the retirement waits for the next sweep.
    expect(after).toContain(concurrentAppend.trim());
    // A refused streamed retirement must not duplicate author text into a second file either.
    expect(await archivePathsIn(join(root, ".fusion", "memory"))).toEqual([]);
    expect(audit.rows.some((row) => row.metadata.stage === "concurrent-write" && row.metadata.retirementMode === "streamed")).toBe(true);
  });

  it("stream-retires every scope of a multi-agent sweep independently", async () => {
    const root = await makeTempProject();
    const projectPath = await writeProjectMemory(root, memoryContent(30));
    const agent1Path = await writeAgentMemory(root, "agent-1", memoryContent(30));
    const agent2Path = await writeAgentMemory(root, "agent-2", memoryContent(30));
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      hotTargetBytes: 200,
      maxBytes: 400,
      audit: audit.emit,
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });

    expect(result.streamedTargets).toBe(3);
    expect(result.rewritten).toBe(3);
    expect(result.failures).toBe(0);
    // Each target's cold tier lands beside its own hot file, never in another scope's directory.
    expect((await archivePathsIn(join(root, ".fusion", "memory"))).length).toBe(1);
    expect((await archivePathsIn(join(root, ".fusion", "agent-memory", "agent-1"))).length).toBe(1);
    expect((await archivePathsIn(join(root, ".fusion", "agent-memory", "agent-2"))).length).toBe(1);
    const fullSize = Buffer.byteLength(memoryContent(30), "utf8");
    for (const p of [projectPath, agent1Path, agent2Path]) {
      expect(Buffer.byteLength(await readFile(p, "utf8"), "utf8")).toBeLessThan(fullSize);
    }
  });

  it("converges the shipped-constant case: an ~8.9 MB file descends under the default budget", async () => {
    /*
     * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
     * The ONE multi-megabyte case in this family: no injected bound anywhere, the shipped constants
     * (32 KiB budget, 32 KiB hot target, 8 MiB per-pass bound), and a fixture above the ceiling that
     * the production defect measured growing forever. The passes must walk it down: the first pass is
     * STREAMED (above the bound, retiring at most the bound's worth), and once the file descends under
     * the bound the ordinary whole-file path finishes the job. Convergence is asserted against the
     * shipped budget, not an injected one.
     */
    const root = await makeTempProject();
    const sectionCount = 48000;
    const parts: string[] = ["# Project Memory", ""];
    for (let i = 0; i < sectionCount; i++) {
      parts.push(`## Lesson ${i}`, `Durable lesson ${i}: ${"prose ".repeat(25)}`, "");
    }
    const content = `${parts.join("\n")}\n`;
    const path = await writeProjectMemory(root, content);
    const startBytes = Buffer.byteLength(content, "utf8");
    expect(startBytes).toBeGreaterThan(8 * 1024 * 1024); // the fixture is genuinely above the bound

    const audit = collectAudit();
    let passes = 0;
    let last: Awaited<ReturnType<typeof runLongTermMemoryMaintenance>> | null = null;
    for (; passes < 6; passes++) {
      last = await runLongTermMemoryMaintenance({
        rootDir: root,
        audit: audit.emit,
        now: CLOCK_2026_09_30,
        createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
      });
      const size = (await stat(path)).size;
      if (size <= 32 * 1024) break;
    }

    const size = (await stat(path)).size;
    expect(size).toBeLessThanOrEqual(32 * 1024);
    expect(passes).toBeLessThan(6);
    // The descent completed without failures, and the first pass was the streamed path.
    expect(last).not.toBeNull();
    expect(last!.failures).toBe(0);
    const firstConsolidated = audit.rows.find((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated);
    expect(firstConsolidated?.metadata).toMatchObject({ retirementMode: "streamed" });
    // No measured no-work claim ever fired: the default path always found movable sections.
    expect(audit.rows.some((row) => row.metadata.stage === "too-large")).toBe(false);
    // Nothing was lost: the hot file keeps the newest sections and the cold tier holds the rest.
    const archives = await archivePathsIn(join(root, ".fusion", "memory"));
    expect(archives.length).toBeGreaterThan(0);
    const archive = await readFile(archives[0]!, "utf8");
    const hot = await readFile(path, "utf8");
    expect(hot).toContain(`## Lesson ${sectionCount - 1}`);
    expect(archive).toContain("## Lesson 0\n");
    let lost = 0;
    for (let i = 0; i < sectionCount; i += 997) {
      if (!hot.includes(`Durable lesson ${i}:`) && !archive.includes(`Durable lesson ${i}:`)) lost += 1;
    }
    expect(lost).toBe(0);
  });  it("keeps a within-budget file untouched even when it holds duplicates", async () => {
    const root = await makeTempProject();
    const path = await writeAgentMemory(root, "agent-1", "## A\nalpha\n\n## A\nalpha\n");
    const before = await readFile(path, "utf8");
    const audit = collectAudit();

    await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 10_000,
      audit: audit.emit,
      createBackup: async () => ({ scope: "all" }),
    });

    expect(await readFile(path, "utf8")).toBe(before);
    expect(audit.rows).toEqual([]);
  });

  it("rate-limits identical breach findings while still reporting growth", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const audit = collectAudit();
    const state = new Map<string, number>();
    let nowValue = 1_000_000;
    const run = () =>
      runLongTermMemoryMaintenance({
        rootDir: root,
        budgetBytes: 200,
        audit: audit.emit,
        overBudgetAuditState: state,
        now: () => nowValue,
        // Nothing may be rewritten: keep the file stable so the finding signature is the variable.
        createBackup: async () => {
          throw new Error("no backup: keep the file as-is");
        },
      });

    await run();
    expect(audit.rows.filter((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget)).toHaveLength(1);

    // Same state, inside the cooldown: the finding is suppressed rather than re-emitted.
    nowValue += 60_000;
    const suppressed = await run();
    expect(suppressed.suppressedFindings).toBe(1);
    expect(audit.rows.filter((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget)).toHaveLength(1);

    // Cooldown expiry re-reports the standing breach.
    nowValue += 6 * 60 * 60 * 1000;
    await run();
    expect(audit.rows.filter((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget)).toHaveLength(2);

    // Genuine growth crosses a budget multiple, which is a new signature and reports immediately.
    await writeProjectMemory(root, memoryContent(40, { duplicateOf: 3 }));
    nowValue += 1_000;
    await run();
    expect(audit.rows.filter((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget)).toHaveLength(3);
  });

  it("treats the audit sink as non-load-bearing", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const before = await readFile(path, "utf8");

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: async () => {
        throw new Error("audit sink offline");
      },
      createBackup: async () => ({ scope: "all" }),
    });

    expect(result.rewritten).toBe(1);
    expect(await readFile(path, "utf8")).not.toBe(before);
  });

  it("reports a per-target read failure without aborting the sweep", async () => {
    const root = await makeTempProject();
    const goodPath = await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    await writeAgentMemory(root, "agent-1", memoryContent(6, { duplicateOf: 3 }));
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      // One target is unreadable (a directory where a file is expected): the other must still land.
      targets: [
        { scope: "project", path: goodPath },
        { scope: "agent", agentId: "agent-broken", path: join(root, ".fusion", "memory") },
      ],
      createBackup: async () => ({ scope: "all" }),
    });

    expect(result.rewritten).toBe(1);
    expect(result.failures).toBe(1);
    expect(audit.rows.some((row) => row.metadata.stage === "read" && row.metadata.agentId === "agent-broken")).toBe(true);
  });
});

/*
 * FNXC:MemorySnapshotRetention 2026-11-05-10:28 (RUFU-441):
 * RUFU-279 shipped only the create half of the create-then-cleanup pairing. The maintenance pass
 * snapshotted `.fusion/memory` + `.fusion/agent-memory` whenever a rewrite was pending and nothing on
 * that path ever evicted: `cleanupOldBackups()` was reachable only from `runMemoryBackupCommand`, whose
 * automatic schedule `memoryBackupEnabled: false` (the default) never creates. The maintenance pass has no
 * cadence gate of its own — it rides the maintenance tick, whose shipped default is
 * `maintenanceIntervalMs: 300_000` — so that is up to 288 full copies of both memory trees a day that
 * never disappear, and `memoryBackupRetention` reached the manager constructor unread.
 * These cases own the three properties of
 * the fix: the directory is bounded through the REAL `MemoryBackupManager` against the REAL backup dir (a
 * mock-call assertion cannot prove a disk effect), eviction is entered once per pass rather than once per
 * rewritten target, and a directory that needs no eviction keeps every entry — including names the
 * listing regex rejects and a plain file wearing a valid snapshot name.
 *
 * Every case here runs against a `mkdtemp` project root: the backup directory is resolved relative to
 * that root, so no case can reach the repo's own `.fusion/backups/memory` and delete real snapshots.
 */
describe("runLongTermMemoryMaintenance snapshot retention", () => {
  const MEMORY_BACKUP_REL = join(".fusion", "backups", "memory");
  /** The name pattern `MemoryBackupManager.listBackups()` recognizes. */
  const SNAPSHOT_NAME = /^memory-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?$/;

  /** Seed the backup directory with snapshots whose names the listing regex accepts. */
  async function seedSnapshots(root: string, names: string[]): Promise<string> {
    const dir = join(root, MEMORY_BACKUP_REL);
    for (const name of names) {
      await mkdir(join(dir, name, "project"), { recursive: true });
      await writeFile(join(dir, name, "project", "MEMORY.md"), `seeded copy of ${name}\n`);
    }
    return dir;
  }

  it("evicts the snapshot directory down to memoryBackupRetention through the real manager", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const seeded = [
      "memory-2026-09-01-000000",
      "memory-2026-09-02-000000",
      "memory-2026-09-03-000000",
      "memory-2026-09-04-000000",
      "memory-2026-09-05-000000",
      "memory-2026-09-06-000000",
    ];
    const dir = await seedSnapshots(root, seeded);

    // No injected seam: retention must reach the real manager and the real backup directory.
    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      settings: { memoryBackupRetention: 3 },
      audit: collectAudit().emit,
    });

    expect(result.rewritten).toBe(1);
    const survivors = await readdir(dir);
    const recognized = survivors.filter((name) => SNAPSHOT_NAME.test(name));
    expect(recognized.length).toBeLessThanOrEqual(3);
    // Newest wins: the two most recent seeded copies and this pass's own snapshot remain.
    expect(survivors.filter((name) => seeded.includes(name))).toEqual([
      "memory-2026-09-05-000000",
      "memory-2026-09-06-000000",
    ]);
    const fresh = recognized.filter((name) => !seeded.includes(name));
    expect(fresh).toHaveLength(1);
    for (const name of ["memory-2026-09-01-000000", "memory-2026-09-02-000000", "memory-2026-09-03-000000", "memory-2026-09-04-000000"]) {
      expect(survivors).not.toContain(name);
    }
  });

  /*
   * FNXC:MemorySnapshotRetention 2026-11-05-10:28 (RUFU-441):
   * `memoryBackupRetention` has no server-side range check on the settings write path (the route validates
   * `autoBackupRetention` through `validateBackupRetention`, the memory key is unchecked), and this pass
   * now reads it for eviction. A stored value below 1 would therefore delete the snapshot that authorized
   * this very rewrite — the "no backup, no write" guarantee broken one step after being honored. The floor
   * keeps the copy this pass produced, and only that one.
   */
  it("never evicts the snapshot that authorized this pass, even at a retention below one", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const seeded = ["memory-2026-09-01-000000", "memory-2026-09-02-000000", "memory-2026-09-03-000000"];
    const dir = await seedSnapshots(root, seeded);

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      settings: { memoryBackupRetention: 0 },
      audit: collectAudit().emit,
    });

    expect(result.rewritten).toBe(1);
    const survivors = (await readdir(dir)).filter((name) => SNAPSHOT_NAME.test(name));
    expect(survivors).toHaveLength(1);
    expect(seeded).not.toContain(survivors[0]);
  });

  it("deletes nothing when the snapshot directory is already within retention", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    // Two recognized snapshots + this pass's own = exactly retention, so nothing may be evicted. The
    // rest guards the other direction: a fix must not "bound" the directory by deleting anything.
    const dir = await seedSnapshots(root, ["memory-2026-09-01-000000", "memory-2026-09-02-000000"]);
    await mkdir(join(dir, "notes"), { recursive: true });
    await writeFile(join(dir, "notes", "keep.txt"), "not a snapshot\n");
    await writeFile(join(dir, "README.txt"), "not a snapshot\n");
    await writeFile(join(dir, "memory-2026-08-31-235959"), "a file wearing a valid snapshot name\n");

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      settings: { memoryBackupRetention: 3 },
      audit: collectAudit().emit,
    });

    expect(result.rewritten).toBe(1);
    const survivors = await readdir(dir);
    expect(survivors).toContain("memory-2026-09-01-000000");
    expect(survivors).toContain("memory-2026-09-02-000000");
    expect(survivors).toContain("memory-2026-08-31-235959");
    expect(survivors).toContain("notes");
    expect(survivors).toContain("README.txt");
  });

  it("enters the snapshot and the eviction seam once per pass, not once per rewritten target", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    await writeAgentMemory(root, "agent-1", memoryContent(6, { duplicateOf: 3 }));
    const createBackup = vi.fn(async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt);
    const cleanupOldBackups = vi.fn(async () => 0);

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: collectAudit().emit,
      createBackup,
      cleanupOldBackups,
    });

    expect(result.rewritten).toBe(2);
    expect(createBackup).toHaveBeenCalledTimes(1);
    // One snapshot spans the whole tree, so one eviction pass bounds it; per-target eviction would
    // burn retention slots per file and multiply a destructive scan over the same directory.
    expect(cleanupOldBackups).toHaveBeenCalledTimes(1);
  });

  /*
   * FNXC:MemorySnapshotRetention 2026-11-05-10:28 (RUFU-441):
   * Eviction is a disk-hygiene step bolted onto a job whose real product is a rewritten memory file, so
   * the failure direction must stay one-way. `MemoryBackupManager.cleanupOldBackups()` swallows its own
   * listing and per-directory `rm` errors, which means production can only ever under-evict quietly — the
   * invariant "eviction cannot fail the pass" is therefore observable ONLY at the engine seam, which is
   * why this case injects a rejecting seam instead of trying to make `rm` fail.
   */
  it("completes and still reports the consolidation when eviction rejects", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const before = await readFile(path, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
      cleanupOldBackups: async () => {
        throw new Error("backup volume is read-only");
      },
    });

    // The rewrite is the pass's actual product: it stands, and it is not counted as a failure.
    expect(result).toMatchObject({ overBudget: 1, duplicateSectionsCollapsed: 3, rewritten: 1, failures: 0 });
    const after = await readFile(path, "utf8");
    expect(after).not.toBe(before);
    expect(Buffer.byteLength(after, "utf8")).toBeLessThan(Buffer.byteLength(before, "utf8"));
    // FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665): the survivors assertion spans both tiers now.
    const archive = await readFile(join(root, ".fusion", "memory", ARCHIVE_FILE), "utf8");
    for (let i = 0; i < 6; i++) {
      expect(after.includes(`Body ${i} —`) || archive.includes(`Body ${i} —`)).toBe(true);
    }

    // No forged failure counterpart, and the documented metadata key set is exactly what it was before
    // this card plus the four keys the roll-up and the hot target added — a snapshot eviction still
    // grows no audit surface of its own.
    expect(audit.rows.map((row) => row.event)).toEqual([
      LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget,
      LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated,
    ]);
    expect(Object.keys(audit.rows[1].metadata).sort()).toEqual(
      [
        "scope",
        "bytesBefore",
        "bytesAfter",
        "budgetBytes",
        "hotTargetBytes",
        "entryCountBefore",
        "entryCountAfter",
        "duplicateSectionsCollapsed",
        "conflictsRetained",
        "rolledUpSections",
        "rolledUpBytes",
        "stillOverBudget",
        // FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163): which path produced the row. The whole-file
        // path reads "whole-file"; the streamed path emits "streamed" rows WITHOUT the two collapse
        // counts (never evaluated there), so the mode key is what keeps the two shapes distinguishable.
        "retirementMode",
      ].sort(),
    );
    expect(audit.rows[1].metadata).toMatchObject({
      scope: "project",
      entryCountBefore: 9,
      duplicateSectionsCollapsed: 3,
      stillOverBudget: false,
    });
    expect(Number(audit.rows[1].metadata.entryCountAfter)).toBeLessThan(9);
  });

  /*
   * FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
   * This case asserted RUFU-441's rule that a pass which took no snapshot never evicts. That rule is what
   * this change removes: a project whose long-term files sit within budget takes no snapshot, so under the
   * old rule it also stopped reclaiming anything, and its directory froze — measured at 31 snapshots against
   * a configured retention of 14, oldest survivor dated the day eviction last ran. The data-safety half of
   * the old assertion is kept and hardened: the pass must still not touch the memory file, and the NEWEST
   * snapshot must survive a retention read of `0`, because `keep` floors at 1 precisely so no configuration
   * can delete a project's only copy.
   */
  it("sweeps the snapshot directory on a pass that took no snapshot and keeps the newest copy at retention zero", async () => {
    /*
     * FNXC:MemorySnapshotRetention 2026-11-05-10:28 (RUFU-441):
     * Retention 0 makes any eviction maximally destructive, so an untouched directory is proof the scan
     * never ran rather than proof it deleted nothing. This pass acquires no snapshot and therefore owns
     * no eviction — retention bounds the copies a pass produced, it is not a background janitor for
     * history.
     *
     * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
     * RUFU-441 reached the no-snapshot state with an all-unique breach, because a collapse was then the
     * only legal change and there was nothing to collapse. RUFU-665 removed that dead end: an all-unique
     * breach now plans a roll-up and so DOES acquire a snapshot. The subject here is the eviction gate,
     * not the planner, so the case keeps its precondition honestly by holding a file no rule in this
     * module may shrink — one section bigger than the whole budget. Maintenance reports it and rewrites
     * nothing, which is still a pass that produced no copy to bound.
     */
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, unshrinkableMemory());
    const before = await readFile(path, "utf8");
    const dir = join(root, MEMORY_BACKUP_REL);
    await seedSnapshots(root, ["memory-2026-09-01-000000", "memory-2026-09-02-000000"]);
    const cleanupOldBackups = vi.fn(async () => 0);

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      settings: { memoryBackupRetention: 0 },
      audit: collectAudit().emit,
      cleanupOldBackups,
    });

    expect(result).toMatchObject({ overBudget: 1, rewritten: 0, failures: 0 });
    expect(await readFile(path, "utf8")).toBe(before);
    // No `createBackup` was injected, so this pass ran against the real manager. An injected
    // `cleanupOldBackups` WITHOUT `createBackup` is still not a seam — the injection owns both halves
    // (RUFU-441's property, deliberately unchanged by this case).
    expect(cleanupOldBackups).not.toHaveBeenCalled();
    expect(result.snapshotsPruned).toBe(1);
    // The newest snapshot is the project's only remaining copy, so it is the one thing kept.
    expect((await readdir(dir)).sort()).toEqual(["memory-2026-09-02-000000"]);
  });

  /*
   * FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
   * Asserted that a refused snapshot suppresses the sweep, reasoning that the scan would delete the history
   * a failed backup leaves the operator depending on. The scan cannot do that: retention keeps the newest
   * `max(1, retention)` entries, so when a fresh snapshot failed the newest copy — the only one there is —
   * is not collectable. The suppression's real cost was the opposite: a persistent backup failure is the
   * fastest-growing case (the rewrites stay pending and every retry pays a full copy before it fails) and it
   * left the directory un-swept for its entire duration. The sweep now runs; the refusal is still reported.
   */
  it("sweeps even when the snapshot itself was refused, and still reports the refusal", async () => {
    // The refusal still reports a `backup` failure per pending target. The sweep that follows cannot collect
    // the newest snapshot, so what a failed backup leaves the operator depending on is exactly what stays.
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const before = await readFile(path, "utf8");
    const audit = collectAudit();
    const cleanupOldBackups = vi.fn(async () => 0);

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      createBackup: async () => {
        throw new Error("disk full");
      },
      cleanupOldBackups,
    });

    expect(result).toMatchObject({ rewritten: 0, failures: 1 });
    expect(await readFile(path, "utf8")).toBe(before);
    expect(cleanupOldBackups).toHaveBeenCalledTimes(1);
    expect(result.snapshotsPruned).toBe(0);
    expect(audit.rows.some((row) => row.metadata.stage === "backup")).toBe(true);
    expect(audit.rows.some((row) => row.metadata.stage === "concurrent-write")).toBe(false);
  });
});

describe("longTermMemoryOverBudgetSignature", () => {
  it("buckets bytes by budget multiples and distinguishes scope and agent", () => {
    const base = { bytes: 40_000, entryCount: 20, budgetBytes: 32_768, duplicatesFound: true, conflictsFound: false, tooLarge: false };
    const project = longTermMemoryOverBudgetSignature({ ...base, scope: "project" });
    const agent = longTermMemoryOverBudgetSignature({ ...base, scope: "agent", agentId: "agent-a" });

    expect(project).not.toBe(agent);
    expect(longTermMemoryOverBudgetSignature({ ...base, scope: "agent", agentId: "agent-b" })).not.toBe(agent);
    expect(longTermMemoryOverBudgetSignature({ ...base, scope: "project", bytes: 70_000 })).not.toBe(project);
    expect(longTermMemoryOverBudgetSignature({ ...base, scope: "project", conflictsFound: true })).not.toBe(project);
    // Steady state (same bucket) must collapse to the same key, or the cooldown can never fire.
    expect(longTermMemoryOverBudgetSignature({ ...base, scope: "project", bytes: 36_000 })).toBe(project);
  });

  it("carries no durable memory content", () => {
    const signature = longTermMemoryOverBudgetSignature({
      scope: "agent",
      agentId: "agent-a",
      bytes: 1000,
      entryCount: 3,
      budgetBytes: 512,
      duplicatesFound: false,
      conflictsFound: false,
      tooLarge: false,
    });
    // Ids, bucketed counts, and fixed flags only — never a path, heading, or entry text.
    expect(signature).toMatch(/^[a-z-]+:[a-zA-Z0-9._-]+:b\d+:e\d+:(nodup|dup):(noconf|conf):(toolarge|parseable)$/);
  });
});

/*
FNXC:MemoryBudget 2026-11-23 (RUFU-965):
RUFU-665 computed `collapseCanConverge` / `retirementCanConverge` and sent the both-false verdict only
into the `memory:long-term-over-budget` run-audit row, which no board surface reads. These cases own the
handoff: the same verdict, collected once per finding on the maintenance RESULT, so a caller can reach an
operator. The classification is measured through the real pass rather than declared, because "no remedy
converges this file" is a fact about a file - a fixture that asserted its own verdict would test the
notice and nothing else.
*/
describe("runLongTermMemoryMaintenance non-convergent findings (RUFU-965)", () => {
  /** A body distinctive enough that its absence proves no author text rode along on a finding. */
  const SECRET = "NEVER-COPY-THIS-MEMORY-BODY-4f2b8e";

  function distinctBody(i: number): string {
    return `${SECRET} ${i} ${"a durable convention that must survive ".repeat(3)}`;
  }

  /** Every section distinct, so the duplicate collapse removes nothing. */
  function distinctMemory(count: number): string {
    const lines = ["# Project Memory", ""];
    for (let i = 0; i < count; i++) lines.push(`## Convention ${i}`, distinctBody(i), "");
    return `${lines.join("\n")}\n`;
  }

  /**
   * One section past the convergence target AND past the budget. A within-budget file emits no finding
   * at all, so the exhausted population is a subset of the over-budget population.
   */
  function singleOversizedSection(): string {
    return `# Project Memory\n\n## The only note\n${"u".repeat(MEMORY_LONG_TERM_HOT_TARGET_BYTES + 12_000)}\n`;
  }

  /** A file with no `## ` sections: retirement has nothing to select from this file. */
  function preambleOnlyMemory(): string {
    return `# Project Memory\n\n${distinctBody(0)}\n\n${"- a bullet under no heading\n".repeat(1_200)}\n`;
  }

  /**
   * Over budget WITH its duplicates and inside budget without them - the only shape that makes
   * `collapseCanConverge` true, which is what the "do not page a human" case needs.
   */
  function duplicateDrivenMemory(): string {
    const lines = ["# Project Memory", ""];
    for (let i = 0; i < 120; i++) {
      lines.push(`## Convention ${i}`, distinctBody(i), "");
      lines.push(`## Convention ${i}`, distinctBody(i), "");
    }
    return `${lines.join("\n")}\n`;
  }

  async function runProjectPass(root: string, options: Record<string, unknown> = {}) {
    const audit = collectAudit();
    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      audit: audit.emit,
      // The two booleans come from the PLAN, before any write, so classification is measurable without a
      // working backup manager - and a rewrite the backup guard refused keeps the same classification,
      // which is itself the recorded premise. Nothing is rewritten here, which keeps every
      // "the file is untouched" assertion honest.
      createBackup: async () => { throw new Error("backup intentionally unavailable in this test"); },
      ...options,
    } as never);
    return { result, audit };
  }

  function overBudgetRow(audit: ReturnType<typeof collectAudit>) {
    return audit.rows.find((row) => row.event === "memory:long-term-over-budget");
  }

  it("counts a file whose newest section alone exceeds the convergence target", async () => {
    const root = await makeTempProject();
    const path = await writeProjectMemory(root, singleOversizedSection());

    const { result, audit } = await runProjectPass(root);

    expect(result.nonConvergentFindings).toHaveLength(1);
    expect(result.nonConvergentFindings[0]).toMatchObject({
      scope: "project",
      path,
      tooLarge: false,
      entryCount: 1,
    });
    // The trigger pair is false on the audit row too - measured, not assumed from the fixture's shape.
    expect(overBudgetRow(audit)?.metadata).toMatchObject({
      collapseCanConverge: false,
      retirementCanConverge: false,
    });
  });

  it("counts a file with no `## ` sections at all", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, preambleOnlyMemory());

    const { result } = await runProjectPass(root);

    expect(result.nonConvergentFindings).toHaveLength(1);
    expect(result.nonConvergentFindings[0]).toMatchObject({ entryCount: 0, tooLarge: false });
  });

  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * The former shape of this case - "counts a file the pass refused to even open" - asserted the
   * eligibility skip: `tooLarge: true` beside `entryCount: 0`, claiming the sweep never opened the
   * file. RUFU-1163 removes that contract: above the bound the file IS scanned, and the classification
   * is a MEASUREMENT. A file with movable whole sections is classified convergent-streamed (no human
   * finding, real entry count), and the measured no-work shape is owned by the dedicated cases in the
   * `runLongTermMemoryMaintenance` suite above.
   */
  it("classifies a file above the bound by its measured convergence, not by an unopened refusal", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, distinctMemory(200));

    // `maxBytes` is injectable precisely so this shape is testable without a multi-megabyte fixture;
    // `hotTargetBytes` is injected alongside so the scan's split rule has a reachable target.
    const { result, audit } = await runProjectPass(root, { maxBytes: 1_024, hotTargetBytes: 512 });

    // The scan proved a legal whole-section split: a convergent streamed path, not a human finding.
    expect(result.nonConvergentFindings).toEqual([]);
    expect(result.streamedTargets).toBe(1);
    const finding = overBudgetRow(audit);
    expect(finding?.metadata).toMatchObject({
      tooLarge: false,
      retirementMode: "streamed",
      retirementCanConverge: true,
      collapseEvaluated: false,
      // The REAL entry count: the file was parsed. The old shape claimed 0 because it never opened.
      entryCount: 200,
    });
  });

  it("leaves out a file the duplicate collapse alone can fix", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, duplicateDrivenMemory());

    const { result, audit } = await runProjectPass(root);

    expect(result.overBudget).toBeGreaterThan(0);
    expect(overBudgetRow(audit)?.metadata).toMatchObject({ collapseCanConverge: true });
    expect(result.nonConvergentFindings).toEqual([]);
  });

  it("leaves out a file the cold tier can still converge, even with every section distinct", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, distinctMemory(200));

    const { result, audit } = await runProjectPass(root);

    expect(result.overBudget).toBeGreaterThan(0);
    // Distinct sections make the collapse useless, but RUFU-665's retirement still reaches this
    // population, so paging a human over it would be a false alarm. This assertion protects that silence.
    expect(overBudgetRow(audit)?.metadata).toMatchObject({
      collapseCanConverge: false,
      retirementCanConverge: true,
    });
    expect(result.nonConvergentFindings).toEqual([]);
  });

  it("emits no finding and no row for a within-budget file", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(3, { duplicateOf: 1 }));

    const { result, audit } = await runProjectPass(root, { budgetBytes: 100_000 });

    expect(result.withinBudget).toBe(1);
    expect(result.nonConvergentFindings).toEqual([]);
    expect(audit.rows).toEqual([]);
  });

  it("collects the list even when the audit cooldown suppressed the row", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, singleOversizedSection());
    const state = new Map<string, number>();
    const clock = { t: 0 };
    const runOnce = () => runProjectPass(root, {
      overBudgetAuditState: state,
      now: () => clock.t,
      cooldownMs: 6 * 60 * 60 * 1000,
    });

    const first = await runOnce();
    clock.t = 60_000;
    const second = await runOnce();

    // The cooldown did its job on the ROW...
    expect(first.result.findingsEmitted).toBe(1);
    expect(second.result.findingsEmitted).toBe(0);
    expect(second.result.suppressedFindings).toBe(1);
    // ...and the operator population did NOT go empty with it. That is the placement this step pins: a
    // list collected after the early-return would be empty for exactly the longest-stuck files.
    expect(second.result.nonConvergentFindings).toHaveLength(1);
    expect(second.result.nonConvergentFindings[0].path).toBe(first.result.nonConvergentFindings[0].path);
  });

  it("carries ids, counts and the path - never a heading, an entry body, or error text", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, preambleOnlyMemory());

    const { result } = await runProjectPass(root);

    expect(result.nonConvergentFindings).toHaveLength(1);
    const serialized = JSON.stringify(result.nonConvergentFindings);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("a bullet under no heading");
    expect(serialized).not.toContain("Convention");
    expect(serialized).not.toContain("backup intentionally unavailable");
    // A closed shape: an extra field would let the next consumer reach for content it must not quote.
    expect(Object.keys(result.nonConvergentFindings[0]).sort()).toEqual([
      "budgetBytes", "bytes", "entryCount", "path", "scope", "tooLarge",
    ]);
  });

  it("reports the agent scope with its agentId and the project scope without one", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, singleOversizedSection());
    await writeAgentMemory(root, "agent-9", singleOversizedSection());

    const { result } = await runProjectPass(root);

    expect(result.nonConvergentFindings).toHaveLength(2);
    const byScope = new Map(result.nonConvergentFindings.map((finding) => [finding.scope, finding]));
    expect(byScope.get("project")).not.toHaveProperty("agentId");
    expect(byScope.get("agent")).toMatchObject({ agentId: "agent-9" });
  });
});

/*
 * FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
 * RUFU-441 entered eviction only after a snapshot SUCCEEDED, so the sweep that found nothing to rewrite
 * returned above it and a project stopped reclaiming snapshots at exactly the moment it stopped rewriting
 * them. Measured on one production project: 31 snapshots against `memoryBackupRetention: 14`, whose oldest
 * survivor was dated the day its eviction last ran, with 0.50 GB of abandoned staging trees beside it.
 * The invariant these cases own: a snapshot producer evicts on EVERY sweep it runs, the pass that grew the
 * directory still evicts inside that pass, RUFU-441's injected-seam property is unbroken, and the walk is
 * rate-limited rather than free on a 5-minute maintenance tick.
 */
describe("runLongTermMemoryMaintenance snapshot retention without a snapshot", () => {
  const MEMORY_BACKUP_REL = join(".fusion", "backups", "memory");
  const SNAPSHOT_NAME = /^memory-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?$/;
  const SEEDED = [
    "memory-2026-09-01-000000",
    "memory-2026-09-02-000000",
    "memory-2026-09-03-000000",
    "memory-2026-09-04-000000",
    "memory-2026-09-05-000000",
    "memory-2026-09-06-000000",
  ];

  async function seedSnapshots(root: string, names: string[]): Promise<string> {
    const dir = join(root, MEMORY_BACKUP_REL);
    for (const name of names) {
      await mkdir(join(dir, name, "project"), { recursive: true });
      await writeFile(join(dir, name, "project", "MEMORY.md"), `seeded copy of ${name}\n`);
    }
    return dir;
  }

  /** Recognized snapshots only, in a stable order. */
  async function recognized(dir: string): Promise<string[]> {
    return (await readdir(dir)).filter((name) => SNAPSHOT_NAME.test(name)).sort();
  }

  it("evicts an over-retention directory on a sweep that rewrote nothing", async () => {
    const root = await makeTempProject();
    // Within the default budget: the pending list is empty, which is the arm that used to return early.
    await writeProjectMemory(root, memoryContent(2));
    const dir = await seedSnapshots(root, SEEDED);
    resetSnapshotRetentionFloorForTests();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      settings: { memoryBackupRetention: 3 },
      audit: collectAudit().emit,
    });

    expect(result.rewritten).toBe(0);
    expect(result.snapshotsPruned).toBe(3);
    expect(await recognized(dir)).toEqual([
      "memory-2026-09-04-000000",
      "memory-2026-09-05-000000",
      "memory-2026-09-06-000000",
    ]);
  });

  it("reports the removals it made through the result, so a sweep that never ran is distinguishable", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(2));
    await seedSnapshots(root, SEEDED);
    resetSnapshotRetentionFloorForTests();

    const first = await runLongTermMemoryMaintenance({
      rootDir: root,
      settings: { memoryBackupRetention: 3 },
      audit: collectAudit().emit,
    });
    // Second call inside the floor: the directory is already bounded, so the count says "nothing removed".
    const second = await runLongTermMemoryMaintenance({
      rootDir: root,
      settings: { memoryBackupRetention: 3 },
      audit: collectAudit().emit,
    });

    expect(first.snapshotsPruned).toBe(3);
    expect(second.snapshotsPruned).toBe(0);
  });

  it("holds the floor on the no-snapshot arm and re-runs once the floor passes", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(1));
    const dir = await seedSnapshots(root, SEEDED);
    resetSnapshotRetentionFloorForTests();

    let clock = 1_700_000_000_000;
    const settings = { memoryBackupRetention: 5 };
    const call = () => runLongTermMemoryMaintenance({
      rootDir: root,
      settings,
      now: () => clock,
      audit: collectAudit().emit,
    });

    await call();
    expect(await recognized(dir)).toHaveLength(5);

    // The directory grows again, and a sweep inside the floor must NOT walk it — this is the observable
    // half of the rate limit: an unbounded sweep would already have brought it back to 5.
    await seedSnapshots(root, ["memory-2026-09-07-000000"]);
    clock += 60_000;
    await call();
    expect(await recognized(dir)).toHaveLength(6);

    clock += MEMORY_SNAPSHOT_RETENTION_FLOOR_MS;
    await call();
    expect(await recognized(dir)).toHaveLength(5);
  });

  it("keeps RUFU-441's property: an injected createBackup with no companion evicts nothing and writes nothing", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    const dir = await seedSnapshots(root, SEEDED);
    resetSnapshotRetentionFloorForTests();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      settings: { memoryBackupRetention: 2 },
      createBackup: async () => ({ scope: "all" as const }),
      audit: collectAudit().emit,
    });

    expect(result.rewritten).toBe(1);
    expect(result.snapshotsPruned).toBe(0);
    // No eviction AND no real snapshot constructed behind the injected seam.
    expect(await readdir(dir)).toHaveLength(SEEDED.length);
  });

  it("counts an injected companion's removals and survives one that rejects", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    resetSnapshotRetentionFloorForTests();
    const warnings: string[] = [];

    const counted = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      createBackup: async () => ({ scope: "all" as const }),
      cleanupOldBackups: async () => 4,
      audit: collectAudit().emit,
      log: { warn: (message: string) => warnings.push(message) } as never,
    });
    expect(counted.rewritten).toBe(1);
    expect(counted.snapshotsPruned).toBe(4);

    const explodedRoot = await makeTempProject();
    await writeProjectMemory(explodedRoot, memoryContent(6, { duplicateOf: 3 }));
    resetSnapshotRetentionFloorForTests();
    const exploded = await runLongTermMemoryMaintenance({
      rootDir: explodedRoot,
      budgetBytes: 200,
      createBackup: async () => ({ scope: "all" as const }),
      cleanupOldBackups: async () => {
        throw new Error("backup directory unreadable");
      },
      audit: collectAudit().emit,
      log: { warn: (message: string) => warnings.push(message) } as never,
    });

    // Losing the eviction is a disk cost; failing a consolidation that already wrote its files is data loss.
    expect(exploded.rewritten).toBe(1);
    expect(exploded.failures).toBe(0);
    expect(exploded.snapshotsPruned).toBe(0);
    expect(warnings.some((line) => line.includes("snapshot retention sweep failed"))).toBe(true);
  });

  it("sweeps even when the snapshot itself failed (the widening over RUFU-441)", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, memoryContent(6, { duplicateOf: 3 }));
    resetSnapshotRetentionFloorForTests();
    const cleanup = vi.fn(async () => 0);

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      createBackup: async () => {
        throw new Error("disk full");
      },
      cleanupOldBackups: cleanup,
      audit: collectAudit().emit,
    });

    expect(result.rewritten).toBe(0);
    expect(result.failures).toBeGreaterThan(0);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

/*
FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
AC1/AC2 against the REAL manager (no injected createBackup). The pre-fix pass copied both whole memory
trees on every rewriting sweep and judged coverage by which subdirectories EXISTED, so a snapshot with
one agent file read as covering every target. These tests are the increment the injected-seam tests
above cannot make: they prove the pass creates exactly one targeted snapshot holding exactly the
rewritten file, that a second pass for already-covered targets creates no second directory, and that a
pass with nothing pending creates no directory at all.
*/
describe("RUFU-1162 per-file coverage on the real manager path", () => {
  const backupDirOf = (root: string): string => join(root, ".fusion", "backups", "memory");

  /** Every entry in the backup root, staging debris included: a leaked `.tmp` fails the count. */
  async function backupRootEntries(root: string): Promise<string[]> {
    try {
      return (await readdir(backupDirOf(root))).sort();
    } catch {
      return [];
    }
  }

  it("rewrites an uncovered target after taking a TARGETED snapshot holding exactly that file", async () => {
    const root = await makeTempProject();
    // The project file is within budget; only the agent target breaches, so only it is pending.
    await writeProjectMemory(root, "# T\n\n## A\nsmall durable note\n");
    const agentPath = await writeAgentMemory(root, "agent-1", memoryContent(6, { duplicateOf: 3 }));
    resetSnapshotRetentionFloorForTests();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 30),
    });

    expect(result.rewritten).toBe(1);
    expect(result.createdSnapshot).toBe(true);
    expect(result.snapshotCoveredFiles).toEqual([]);

    const entries = await backupRootEntries(root);
    // Exactly one entry: no `.tmp` debris left behind, and no second directory.
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^memory-\d{4}-\d{2}-\d{2}-\d{6}$/);
    const snapDir = join(backupDirOf(root), entries[0]);
    // The snapshot holds exactly the rewritten file: the pre-fix manager always produced `project/`,
    // and a sibling agent directory would be a whole-tree copy in disguise.
    expect(existsSync(join(snapDir, "project"))).toBe(false);
    expect(await readdir(snapDir)).toEqual(["agents"]);
    expect(await readdir(join(snapDir, "agents"))).toEqual(["agent-1"]);
    const snapBytes = await readFile(join(snapDir, "agents", "agent-1", "MEMORY.md"), "utf8");
    expect(snapBytes).toBe(memoryContent(6, { duplicateOf: 3 }));
    // The rewrite landed: the hot file shrank under the bound.
    expect((await readFile(agentPath, "utf8")).length).toBeLessThan(memoryContent(6, { duplicateOf: 3 }).length);
  });

  it("creates NO second snapshot when a second pass rewrites files an existing snapshot already covers byte-identically", async () => {
    const root = await makeTempProject();
    const original = memoryContent(6, { duplicateOf: 3 });
    const agentPath = await writeAgentMemory(root, "agent-1", original);
    resetSnapshotRetentionFloorForTests();

    // Pass 1: uncovered -> targeted snapshot with the original bytes, then the rewrite.
    const first = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 30),
    });
    expect(first.createdSnapshot).toBe(true);
    const entriesAfterFirst = await backupRootEntries(root);
    expect(entriesAfterFirst).toHaveLength(1);

    // Restore the original bytes: the file breaches again, but the existing snapshot covers it exactly.
    await writeFile(agentPath, original);
    resetSnapshotRetentionFloorForTests();

    const second = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 31),
    });
    // AC1: already covered -> create nothing; AC2: the coverage proof named the file.
    expect(second.createdSnapshot).toBe(false);
    expect(second.snapshotCoveredFiles).toEqual([join("agents", "agent-1", "MEMORY.md")]);
    expect(second.rewritten).toBe(1);
    expect(await backupRootEntries(root)).toEqual(entriesAfterFirst);
  });

  it("creates no snapshot directory at all when the pass rewrites nothing (AC1 no-pending arm, real manager)", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, "# T\n\n## A\nsmall durable note\n");
    resetSnapshotRetentionFloorForTests();

    const first = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 30),
    });
    expect(first.rewritten).toBe(0);
    expect(first.createdSnapshot).toBe(false);
    expect(await backupRootEntries(root)).toEqual([]);

    // A second pass stays silent too: no directory appears from retention or the census arm.
    const second = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 31),
    });
    expect(second.createdSnapshot).toBe(false);
    expect(await backupRootEntries(root)).toEqual([]);
  });
});

/*
FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
The 48 KiB write ceiling ended in an operator-visible sentence only when the file was ALSO non-convergent.
These tests own the missing route: the condition is derived from `evaluateLongTermMemoryWrite()` (never a
restated byte comparison), it is suppressed when this pass rewrites the file or already announced it as
non-convergent, and it reaches the operator through the EXISTING one-shot Mailbox seam with its own
idempotency lane. The locked `nonConvergentFindings[0]` key-set assertions above are untouched: the new
shape is never pushed into that array.
*/
describe("RUFU-1162 write-ceiling findings (AC9)", () => {
  /** A preamble-only file: retirement can never reach it, so it is the non-convergent shape. */
  function preambleOnlyMemory(targetBytes: number): string {
    const lines = ["# Project Memory", ""];
    while (Buffer.byteLength(lines.join("\n"), "utf8") < targetBytes) {
      lines.push("- a bullet that is not under any heading");
    }
    return `${lines.join("\n")}\n`;
  }

  /** A duplicate-rich file above the ceiling that the default-budget collapse alone converges. */
  function ceilingButConvergentMemory(): string {
    const body = `Body \u2014 a durable lesson about ${"padding ".repeat(6)}.`;
    const lines = ["# Project Memory", ""];
    for (let i = 0; i < 300; i++) lines.push(`## Entry ${i}`, body, "");
    for (let i = 0; i < 300; i++) lines.push(`## ENTRY ${i} `, body, "");
    return `${lines.join("\n")}\n`;
  }

  it("names a write-ceiling finding for a file at the ceiling that is within the working budget", async () => {
    const root = await makeTempProject();
    const header = "# T\n\n";
    const content = header + "a".repeat(MEMORY_LONG_TERM_WRITE_CEILING_BYTES - Buffer.byteLength(header, "utf8"));
    const path = await writeProjectMemory(root, content);
    resetSnapshotRetentionFloorForTests();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      // Above the ceiling: the file is within the working budget, so collapse/roll-up/curation all no-op.
      budgetBytes: MEMORY_LONG_TERM_WRITE_CEILING_BYTES + 10_000,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 30),
    });

    expect(result.withinBudget).toBe(1);
    expect(result.rewritten).toBe(0);
    expect(result.overBudget).toBe(0);
    // The RUFU-965 route stays empty: this file is convergent, so the old notice never spoke of it.
    expect(result.nonConvergentFindings).toEqual([]);
    expect(result.writeCeilingFindings).toHaveLength(1);
    const finding = result.writeCeilingFindings[0];
    expect(finding.kind).toBe("write-ceiling");
    expect(finding.refusal).toBe("file-over-ceiling");
    expect(finding.scope).toBe("project");
    expect(finding.path).toBe(path);
    expect(finding.bytes).toBe(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
    expect(finding.ceilingBytes).toBe(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
    expect(finding.headroomBytes).toBe(0);
    // The pass rewrote nothing: the file is byte-identical.
    expect(await readFile(path, "utf8")).toBe(content);
  });

  it("suppresses the finding when the pass already announced the file as non-convergent", async () => {
    const root = await makeTempProject();
    // Above the ceiling AND non-convergent under the default budget: the RUFU-965 notice is that file's route.
    await writeProjectMemory(root, preambleOnlyMemory(MEMORY_LONG_TERM_WRITE_CEILING_BYTES + 1_000));
    resetSnapshotRetentionFloorForTests();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 30),
      createBackup: async () => { throw new Error("backup intentionally unavailable in this test"); },
    });

    expect(result.nonConvergentFindings).toHaveLength(1);
    expect(result.writeCeilingFindings).toEqual([]);
  });

  it("suppresses the finding when this pass rewrites the file back under the ceiling", async () => {
    const root = await makeTempProject();
    await writeProjectMemory(root, ceilingButConvergentMemory());
    resetSnapshotRetentionFloorForTests();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 30),
      createBackup: async () => ({ scope: "all" }),
    });

    // The rewrite resolves the condition in the same pass, so no standing finding is reported.
    expect(result.rewritten).toBe(1);
    expect(result.writeCeilingFindings).toEqual([]);
  });

  it("routes the finding through the existing one-shot Mailbox seam with its own idempotency lane", async () => {
    const root = await makeTempProject();
    const header = "# T\n\n";
    await writeProjectMemory(root, header + "a".repeat(MEMORY_LONG_TERM_WRITE_CEILING_BYTES - Buffer.byteLength(header, "utf8")));
    resetSnapshotRetentionFloorForTests();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: MEMORY_LONG_TERM_WRITE_CEILING_BYTES + 10_000,
      audit: collectAudit().emit,
      now: () => Date.UTC(2026, 8, 30),
    });
    expect(result.writeCeilingFindings).toHaveLength(1);

    const sent: Array<{ key: string; content: string }> = [];
    const messageStore = {
      sendMessageOnce: async (input: { content: string }, key: string) => {
        sent.push({ key, content: input.content });
        return { inserted: sent.length > 1 ? false : true };
      },
    };
    const NOW = Date.UTC(2026, 8, 30, 12, 0);

    // First pass delivers; a second pass in the same window collapses on the SAME idempotency key.
    const first = await notifyLongTermMemoryNonConvergence({ messageStore, findings: result.writeCeilingFindings, now: () => NOW });
    const second = await notifyLongTermMemoryNonConvergence({ messageStore, findings: result.writeCeilingFindings, now: () => NOW + 60_000 });
    expect(first.notified).toBe(1);
    expect(second.suppressed).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1].key).toBe(sent[0].key);
    expect(sent[0].key).toContain(":write-ceiling:");
    // The body says what the intake requires: unwritable durable layer, the daily-layer destination,
    // and the two named remedies - and it never tells the operator to raise the ceiling.
    expect(sent[0].content).toContain("unwritable for appends");
    expect(sent[0].content).toContain("daily file");
    expect(sent[0].content).toContain("Do NOT raise the ceiling");

    // The two findings never share an idempotency lane for the same owner and window.
    const nonConvergent = {
      scope: "project" as const,
      path: ".fusion/memory/MEMORY.md",
      bytes: 40_000,
      budgetBytes: 32_768,
      entryCount: 3,
      tooLarge: false,
    };
    const ceiling = {
      kind: "write-ceiling" as const,
      scope: "project" as const,
      path: ".fusion/memory/MEMORY.md",
      bytes: 49_152,
      budgetBytes: 32_768,
      ceilingBytes: 49_152,
      headroomBytes: 0,
      refusal: "file-over-ceiling" as const,
    };
    expect(buildLongTermMemoryNoticeId(nonConvergent, NOW)).not.toBe(buildLongTermMemoryNoticeId(ceiling, NOW));
  });
});

/*
FNXC:MemoryRenderTruth 2026-12-17-23:20 (RUFU-822):
The over-budget row now reports what the agent ACTUALLY receives, not only what is on disk: the
render-truth keys are computed through the SAME pure functions the shipped renders consume, so the
row and the agent-visible notice quote the same numbers by construction. These pins own the key
contract per scope, the identity guard on the combined block, the absent-count rule on the
streamed/too-large arms, and the disk-input ratchet.
*/
describe("over-budget render truth (RUFU-822)", () => {
  /** Many small distinct sections, newest written last; over the 32 KiB budget and over MAX_MEMORY_LENGTH. */
  function oversizedSectionedMemory(sectionCount: number): string {
    const lines = ["# Agent Memory", ""];
    for (let i = 0; i < sectionCount; i += 1) {
      lines.push(`## Lesson ${String(i).padStart(3, "0")}`, `Durable detail ${i}: ${"padding ".repeat(30)}`, "");
    }
    return `${lines.join("\n")}\n`;
  }

  it("agent rows carry the inline clamp counts measured from disk bytes plus the combined-index block", async () => {
    const root = await makeTempProject();
    const content = oversizedSectionedMemory(220);
    await writeAgentMemory(root, "agent-822", content);
    const audit = collectAudit();

    // Computed BEFORE the pass runs: the fit reads disk, and the pass rewrites the file afterwards.
    const expectedFit = await fitMemoryIndexFromRoot({ rootDir: root, agentId: "agent-822" });

    await runLongTermMemoryMaintenance({
      rootDir: root,
      audit: audit.emit,
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });

    const row = audit.rows.find((entry) => entry.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget);
    expect(row).toBeDefined();

    // The inline surface: the SAME clamp the render uses, over the SAME disk bytes (the ratchet:
    // a future revision that derives this input from a render path must announce its loss too).
    const expectedClamp = clampMemoryKeepingNewest(content.trim(), MAX_MEMORY_LENGTH);
    expect(expectedClamp.omittedChars).toBeGreaterThan(0); // the fixture genuinely omits
    expect(row!.metadata).toMatchObject({
      scope: "agent",
      renderSurface: "agent-inline",
      clampBudgetChars: MAX_MEMORY_LENGTH,
      injectedChars: expectedClamp.totalChars - expectedClamp.omittedChars,
      totalChars: expectedClamp.totalChars,
      omittedChars: expectedClamp.omittedChars,
      totalSections: expectedClamp.totalSections,
      omittedSections: expectedClamp.omittedSections,
    });

    // The combined-index block: the SAME fit `buildMemoryIndex` ships, over the same rootDir/agentId.
    const totalHeadings = expectedFit.sections.reduce((sum, section) => sum + section.totalHeadings, 0);
    const keptHeadings = expectedFit.sections.reduce((sum, section) => sum + section.keptHeadings, 0);
    expect(row!.metadata).toMatchObject({
      combinedIndexBudgetBytes: expectedFit.budgetBytes,
      combinedIndexTotalHeadings: totalHeadings,
      combinedIndexKeptHeadings: keptHeadings,
      combinedIndexOmittedHeadings: totalHeadings - keptHeadings,
      combinedIndexDroppedSectionCount: expectedFit.droppedSectionCount,
    });
  });

  it("project rows carry the single-section fit at the named budget, no combined keys, and the ownership enum", async () => {
    const root = await makeTempProject();
    // 40 sections: the heading lines alone overflow the named 512-byte floor, so the fit omits.
    const content = memoryContent(40);
    await writeProjectMemory(root, content);
    const audit = collectAudit();

    await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });

    const row = audit.rows.find((entry) => entry.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget);
    expect(row).toBeDefined();

    const expectedFit = fitMemoryHeadingIndex({
      sectionHeader: "## Project Memory Index (use fn_memory_search / fn_memory_get to read)",
      displayPath: ".fusion/memory/MEMORY.md",
      content: content.trim(),
      maxBytes: PROJECT_MEMORY_INDEX_BUDGET_BYTES,
    });
    expect(expectedFit.sections[0]!.omittedHeadings).toBeGreaterThan(0); // the fixture genuinely omits
    expect(row!.metadata).toMatchObject({
      scope: "project",
      renderSurface: "project-section-index",
      sectionIndexBudgetBytes: PROJECT_MEMORY_INDEX_BUDGET_BYTES,
      totalHeadings: expectedFit.sections[0]!.totalHeadings,
      omittedHeadings: expectedFit.sections[0]!.omittedHeadings,
      combinedIndexOwnership: "agent-rows",
    });
    // NO combined keys on a project row: the joined index is a per-consuming-agent render.
    const combinedKeys = Object.keys(row!.metadata).filter(
      (key) => key.startsWith("combinedIndex") && key !== "combinedIndexOwnership",
    );
    expect(combinedKeys).toEqual([]);
  });

  it("the too-large arm carries no render keys: an absent count means not measured", async () => {
    const root = await makeTempProject();
    // Two sections, the oldest alone above the 100 B bound: the scan proves the refusal.
    const content = `# Project Memory\n\n## The enormous one\n${"u".repeat(500)}\n\n## Small\nok\n`;
    await writeProjectMemory(root, content);
    const audit = collectAudit();

    await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      hotTargetBytes: 50,
      maxBytes: 100,
      audit: audit.emit,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });

    const finding = audit.rows.find((row) => row.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget);
    expect(finding).toBeDefined();
    expect(finding!.metadata.tooLarge).toBe(true);
    // The file was never parsed into render truth: the whole render-truth key set is absent.
    expect(finding!.metadata.renderSurface).toBeUndefined();
    expect(finding!.metadata.omittedChars).toBeUndefined();
    expect(finding!.metadata.combinedIndexOwnership).toBeUndefined();
  });

  it("an agentId that sanitizes away from the target's own path carries no combined keys", async () => {
    const root = await makeTempProject();
    // A directory name that sanitizeAgentMemoryId rewrites: the combined render reads a DIFFERENT
    // path than this target, so the row must not report counts for a render it did not reproduce.
    const content = oversizedSectionedMemory(120);
    await writeAgentMemory(root, "agent test", content);
    const audit = collectAudit();

    await runLongTermMemoryMaintenance({
      rootDir: root,
      audit: audit.emit,
      now: CLOCK_2026_09_30,
      createBackup: async () => ({ scope: "all" }) satisfies LongTermMemoryBackupReceipt,
    });

    const row = audit.rows.find((entry) => entry.event === LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget);
    expect(row).toBeDefined();
    expect(row!.metadata.scope).toBe("agent");
    // The inline surface is per-file and stays; the combined block is withheld.
    expect(row!.metadata.renderSurface).toBe("agent-inline");
    expect(row!.metadata.combinedIndexBudgetBytes).toBeUndefined();
    expect(row!.metadata.combinedIndexTotalHeadings).toBeUndefined();
    expect(row!.metadata.combinedIndexOmittedHeadings).toBeUndefined();
    expect(row!.metadata.combinedIndexDroppedSectionCount).toBeUndefined();
    // The guard itself is the sanitization identity, pinned explicitly.
    expect(sanitizeAgentMemoryId("agent test")).not.toBe("agent test");
  });
});
