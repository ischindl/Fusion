import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyStreamedLongTermRetirement,
  planStreamedRetirement,
  scanLongTermMemoryFile,
} from "../long-term-stream-retirement.js";
import { archiveMemoryPreamble, planLongTermMemoryRollup } from "../long-term-consolidation.js";
import { countMemoryEntries, parseMemoryFile } from "../memory-budget.js";

/*
 * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
 * The bounded streaming retirement path. These tests own the properties the sweep depends on: the
 * scanner counts headings exactly where `parseMemoryFile` and the memory index count them, the split
 * rule is the offset-form mirror of the whole-file roll-up, the move travels as bytes with a
 * read-back proof per chunk, a refusal fails toward duplication and never loss, and a retry that finds
 * the region already cold RESUMES instead of duplicating it. Every fixture is a temp directory; the
 * only multi-megabyte case in the family lives in the sweep test file (the shipped-constant case).
 */

const tempDirs: string[] = [];

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-stream-retirement-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion", "memory"), { recursive: true });
  return root;
}

async function writeMemory(root: string, content: string): Promise<string> {
  const path = join(root, ".fusion", "memory", "MEMORY.md");
  await writeFile(path, content);
  return path;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** One distinct whole section, ~`bodyRepeats` words of unique prose. */
function section(i: number, bodyRepeats = 8): string {
  return `## Lesson ${i}\nDurable lesson ${i}: ${"prose ".repeat(bodyRepeats)}\n`;
}

function memoryFile(sectionCount: number, bodyRepeats = 8): string {
  const body = Array.from({ length: sectionCount }, (_, i) => section(i, bodyRepeats)).join("\n");
  return `# Project Memory\n\n${body}`;
}

const ARCHIVE_PREAMBLE = archiveMemoryPreamble("\n");

describe("scanLongTermMemoryFile: heading parity with parseMemoryFile", () => {
  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * A scanner that counts differently from the index makes `entryCount` disagree with what agents
   * actually see - the same drift memory-budget.test.ts pins for the whole-file counter. The corpus is
   * adversarial on purpose: indented headings, empty remainder markers, `###`/`#` lookalikes, a
   * `## ` line inside a fenced code block (parseMemoryFile has no fence awareness and counts it; the
   * scanner must too), CRLF, no trailing newline, heading-only and preamble-only files, and the
   * Unicode-whitespace remainder that only `trim` semantics recognize.
   */
  const CORPUS: Array<{ name: string; content: string }> = [
    { name: "indented heading counts", content: "# T\n\n   ## Indented\nbody\n" },
    { name: "empty remainder is content", content: "# T\n\n## \norphan\n##\nno space\n### Three\n#### Four\n" },
    { name: "fenced code block heading still counts (no fence awareness)", content: "# T\n\n```\n## Fenced heading\n```\n\n## Real\nbody\n" },
    { name: "CRLF file", content: "# T\r\n\r\n## A\r\nalpha\r\n## B\r\nbeta\r\n" },
    { name: "no trailing newline", content: "# T\n\n## A\nalpha\n## B\nbeta" },
    { name: "heading-only file", content: "## Only\nbody\n" },
    { name: "preamble-only file", content: "# T\n\nnothing headed here\n" },
    { name: "unicode whitespace remainder", content: "# T\n\n##\u00a0\nempty via nbsp\n##\u00a0Alpha\nreal\n" },
    { name: "mixed newlines keep the CRLF shape", content: "# T\r\n## A\nalpha\r\n## B\r\nbeta\n" },
    { name: "tabs and trailing space around the marker", content: "# T\n\n\t## Tabbed  \nbody\n" },
  ];

  it.each(CORPUS)("counts exactly the parseMemoryFile sections: $name", async ({ content }) => {
    const root = await makeTempRoot();
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, hotTargetBytes: 1024 * 1024, maxBytes: 8 * 1024 * 1024 });

    expect(scan.entryCount).toBe(parseMemoryFile(content).sections.length);
    expect(scan.entryCount).toBe(countMemoryEntries(content));
    expect(scan.bytes).toBe(Buffer.byteLength(content, "utf8"));
    // The heading offsets are line starts of exactly the parsed sections' heading lines.
    expect(scan.headingOffsets.length).toBe(scan.entryCount);
    for (const offset of scan.headingOffsets) {
      const newlineAt = content.indexOf("\n", offset);
      const line = newlineAt === -1 ? content.slice(offset) : content.slice(offset, newlineAt);
      expect(line.trim().startsWith("## ")).toBe(true);
      expect(line.trim().slice(3).trim()).not.toBe("");
    }
  });

  it("detects the newline shape and the digest deterministically", async () => {
    const root = await makeTempRoot();
    const lf = await writeMemory(root, memoryFile(4));
    const lfScan = await scanLongTermMemoryFile({ path: lf, hotTargetBytes: 1024, maxBytes: 8 * 1024 * 1024 });
    expect(lfScan.newline).toBe("\n");
    const again = await scanLongTermMemoryFile({ path: lf, hotTargetBytes: 1024, maxBytes: 8 * 1024 * 1024 });
    expect(again.digest).toBe(lfScan.digest);

    await rm(lf);
    const crlfPath = join(root, ".fusion", "memory", "MEMORY.md");
    const crlf = memoryFile(4).replace(/\n/g, "\r\n");
    await writeFile(crlfPath, crlf);
    const crlfScan = await scanLongTermMemoryFile({ path: crlfPath, hotTargetBytes: 1024, maxBytes: 8 * 1024 * 1024 });
    expect(crlfScan.newline).toBe("\r\n");
    expect(crlfScan.entryCount).toBe(4);
  });

  it("reports the first heading offset, the oldest section size, and -1/0 for heading-less files", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(3);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, hotTargetBytes: 1024, maxBytes: 8 * 1024 * 1024 });
    expect(scan.firstHeadingOffset).toBe(content.indexOf("## Lesson 0"));
    expect(scan.oldestSectionBytes).toBe(scan.headingOffsets[1]! - scan.headingOffsets[0]!);

    const preambleOnly = await writeMemory(root, "# T\n\nno headings\n");
    const bare = await scanLongTermMemoryFile({ path: preambleOnly, hotTargetBytes: 1024, maxBytes: 8 * 1024 * 1024 });
    expect(bare.firstHeadingOffset).toBe(-1);
    expect(bare.oldestSectionBytes).toBe(0);
  });
});

describe("planStreamedRetirement: the split rule", () => {
  it("is a pure function of its inputs: re-planning identical bytes is byte-deterministic", async () => {
    const root = await makeTempRoot();
    const path = await writeMemory(root, memoryFile(12));
    const first = await scanLongTermMemoryFile({ path, hotTargetBytes: 300, maxBytes: 500 });
    const second = await scanLongTermMemoryFile({ path, hotTargetBytes: 300, maxBytes: 500 });
    expect(first.plan).toEqual(second.plan);
    expect(first.digest).toBe(second.digest);
    // And the pure planner agrees with the scan-derived plan.
    expect(planStreamedRetirement({ bytes: first.bytes, headingOffsets: first.headingOffsets, hotTargetBytes: 300, maxBytes: 500 })).toEqual(first.plan);
  });

  it("retireBytes equals retireTo - retireFrom, retireTo is a heading offset, and the newest section stays hot", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(12);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, hotTargetBytes: 300, maxBytes: 400 });
    const plan = scan.plan;
    expect(plan.noWorkReason).toBeNull();
    expect(plan.retireBytes).toBe(plan.retireTo - plan.retireFrom);
    expect(scan.headingOffsets).toContain(plan.retireTo);
    expect(plan.retireBytes).toBeLessThanOrEqual(400);
    // The planned hot file keeps the preamble and the newest section verbatim.
    const hot = content.slice(0, plan.retireFrom) + content.slice(plan.retireTo);
    expect(hot).toContain("## Lesson 11");
    expect(hot.startsWith("# Project Memory")).toBe(true);
  });

  it("mirrors planLongTermMemoryRollup: the same split the whole-file planner picks", async () => {
    // Parity holds whenever the per-pass bound does not cap the split (the cap is tested separately).
    const content = memoryFile(20, 4);
    const targetBytes = 350;
    const rollup = planLongTermMemoryRollup({ content, targetBytes });
    expect(rollup.changed).toBe(true);
    const root = await makeTempRoot();
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, hotTargetBytes: targetBytes, maxBytes: 1024 * 1024 });
    expect(scan.plan.sectionsRetired).toBe(rollup.rolledUpSections);
    // The streamed hot length is the roll-up's rendered hot length: same accounting, offset form.
    const plannedHot = scan.bytes - scan.plan.retireBytes;
    expect(plannedHot).toBe(Buffer.byteLength(rollup.content, "utf8"));
    expect(scan.plan.converged).toBe(rollup.converged);
  });

  it("reports within-target as converged no-work, not as a refusal", async () => {
    const root = await makeTempRoot();
    const path = await writeMemory(root, memoryFile(3, 2));
    const scan = await scanLongTermMemoryFile({ path, hotTargetBytes: 1024 * 1024, maxBytes: 8 * 1024 * 1024 });
    expect(scan.plan.noWorkReason).toBe("within-target");
    expect(scan.plan.converged).toBe(true);
    expect(scan.plan.retireBytes).toBe(0);
  });

  it("reports preamble-only and single-section files as fewer-than-two-movable-units", async () => {
    const root = await makeTempRoot();
    const preambleOnly = await writeMemory(root, "# T\n\na bullet under no heading that is long enough to breach the target ".repeat(3));
    const bare = await scanLongTermMemoryFile({ path: preambleOnly, hotTargetBytes: 32, maxBytes: 8 * 1024 * 1024 });
    expect(bare.plan.noWorkReason).toBe("fewer-than-two-movable-units");
    expect(bare.plan.converged).toBe(false);

    const single = await writeMemory(root, `## Only\n${"u".repeat(200)}\n`);
    const one = await scanLongTermMemoryFile({ path: single, hotTargetBytes: 32, maxBytes: 8 * 1024 * 1024 });
    expect(one.plan.noWorkReason).toBe("fewer-than-two-movable-units");
    expect(one.entryCount).toBe(1);
    expect(one.oldestSectionBytes).toBe(one.bytes - one.firstHeadingOffset);
  });

  it("reports an un-movable oldest section as oldest-section-exceeds-pass-bound", async () => {
    const root = await makeTempRoot();
    const content = `# T\n\n## The enormous one\n${"u".repeat(500)}\n\n## Small\nok\n`;
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, hotTargetBytes: 32, maxBytes: 100 });
    expect(scan.plan.noWorkReason).toBe("oldest-section-exceeds-pass-bound");
    expect(scan.plan.converged).toBe(false);
    expect(scan.oldestSectionBytes).toBeGreaterThan(100);
  });

  it("caps the retire region at the per-pass bound, snapped back to a whole-section boundary", async () => {
    const root = await makeTempRoot();
    // Sections of ~120 B each; the bound of 250 B admits exactly two, never a split section.
    const content = memoryFile(10, 4);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, hotTargetBytes: 64, maxBytes: 250 });
    const plan = scan.plan;
    expect(plan.noWorkReason).toBeNull();
    expect(plan.retireBytes).toBeLessThanOrEqual(250);
    expect(scan.headingOffsets).toContain(plan.retireTo);
    expect(plan.sectionsRetired).toBe(scan.headingOffsets.filter((offset) => offset < plan.retireTo).length);
  });

  it("never splits a CRLF pair: the region edges are line starts in CRLF files", async () => {
    const root = await makeTempRoot();
    const crlf = memoryFile(8, 4).replace(/\n/g, "\r\n");
    const path = await writeMemory(root, crlf);
    const scan = await scanLongTermMemoryFile({ path, hotTargetBytes: 200, maxBytes: 400 });
    const plan = scan.plan;
    // A line start in a CRLF file is never the second half of a \r\n pair: the byte before retireTo
    // is the \n that ended the previous line, and the retired region ends on that same \n.
    const bytes = Buffer.from(crlf, "utf8");
    expect(bytes[plan.retireTo] === 0x23).toBe(true); // '#' of the next heading
    expect(bytes[plan.retireTo - 1] === 0x0a).toBe(true); // the \n that closed the previous line
    expect(bytes[plan.retireTo - 2] === 0x0d).toBe(true); // its \r: the pair stays together
  });
});

describe("applyStreamedLongTermRetirement", () => {
  const SMALL_CHUNK = 32;

  it("retires the planned region verbatim with a read-back proof per chunk, then shrinks the hot file", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(10, 4);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: SMALL_CHUNK, hotTargetBytes: 200, maxBytes: 300 });
    expect(scan.plan.retireBytes).toBeGreaterThan(SMALL_CHUNK); // multi-chunk region

    let chunksVerified = 0;
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: SMALL_CHUNK,
      onChunkVerified: (count) => {
        chunksVerified = count;
      },
    });

    expect(result.outcome).toBe("retired");
    // Behavioral proof that more than one verify cycle ran: the last callback is the chunk count.
    expect(chunksVerified).toBe(Math.ceil(scan.plan.retireBytes / SMALL_CHUNK));
    expect(chunksVerified).toBeGreaterThan(1);

    const hot = await readFile(path, "utf8");
    const expectedHot = content.slice(0, scan.plan.retireFrom) + content.slice(scan.plan.retireTo);
    expect(hot).toBe(expectedHot);
    expect(Buffer.byteLength(hot, "utf8")).toBe(scan.plan.retireFrom + (scan.bytes - scan.plan.retireTo));

    const archive = await readFile(archivePath, "utf8");
    expect(archive.startsWith(ARCHIVE_PREAMBLE)).toBe(true);
    const region = content.slice(scan.plan.retireFrom, scan.plan.retireTo);
    expect(archive).toContain(region);
    // Every retired section is present verbatim; nothing from the kept tail leaked into the archive.
    for (let i = 0; i < scan.plan.sectionsRetired; i += 1) {
      expect(archive).toContain(`## Lesson ${i}\n`);
    }
    expect(archive).not.toContain("## Lesson 9");
    expect(result.appendedToArchive).toBe(true);
    expect(result.resumedFromPriorAppend).toBe(false);
    expect(result.retiredBytes).toBe(scan.plan.retireBytes);
    expect(result.sectionsRetired).toBe(scan.plan.sectionsRetired);
  });

  it("keeps CRLF pairs intact across the archive/hot edge and matches the hot newline shape", async () => {
    const root = await makeTempRoot();
    const crlf = memoryFile(8, 4).replace(/\n/g, "\r\n");
    const path = await writeMemory(root, crlf);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 64, hotTargetBytes: 200, maxBytes: 400 });
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 64,
    });
    expect(result.outcome).toBe("retired");

    const archiveBytes = await readFile(archivePath);
    const archive = archiveBytes.toString("utf8");
    // The archive is CRLF-headed like its hot sibling, and no lone LF or orphan CR appears.
    expect(archive.startsWith(archiveMemoryPreamble("\r\n"))).toBe(true);
    expect(archive.replace(/\r\n/g, "")).not.toContain("\n");
    expect(archive).toContain("## Lesson 0\r\n");
    // The hot file starts cleanly: its first byte is the preamble's '#', never a leftover CR.
    const hot = await readFile(path, "utf8");
    expect(hot.startsWith("# Project Memory\r\n")).toBe(true);
    expect(hot).toContain("## Lesson 7\r\n");
  });

  it("handles a file without a trailing newline", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(6, 3).replace(/\n$/, "");
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
    });
    expect(result.outcome).toBe("retired");
    const hot = await readFile(path, "utf8");
    expect(hot.startsWith("# Project Memory")).toBe(true);
    expect(hot).toContain("## Lesson 5");
  });

  it("resumes from a prior append instead of duplicating the region (retry idempotence)", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(8, 4);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    // Simulate a prior pass that appended the region and then failed before the shrink.
    const region = content.slice(scan.plan.retireFrom, scan.plan.retireTo);
    await writeFile(archivePath, `${ARCHIVE_PREAMBLE}${region}`);
    const archiveBefore = await stat(archivePath);

    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
    });
    expect(result.outcome).toBe("retired");
    expect(result.resumedFromPriorAppend).toBe(true);
    expect(result.appendedToArchive).toBe(false);
    // The archive grew by nothing: the second pass did not re-append the bound's worth of bytes.
    const archiveAfter = await stat(archivePath);
    expect(archiveAfter.size).toBe(archiveBefore.size);
    const archive = await readFile(archivePath, "utf8");
    expect(archive.split(region).length - 1).toBe(1);
    // The hot file still shrank: the refused shrink resumed, it did not restart.
    const hot = await readFile(path, "utf8");
    expect(hot).toBe(content.slice(0, scan.plan.retireFrom) + content.slice(scan.plan.retireTo));
  });

  it("appends at EOF of an existing same-day archive without touching its prior bytes", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(6, 3);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    const prior = "## Prior cold note\nwritten by an earlier pass\n";
    await writeFile(archivePath, prior);

    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
    });
    expect(result.outcome).toBe("retired");
    const archive = await readFile(archivePath, "utf8");
    expect(archive.startsWith(prior)).toBe(true);
    expect(archive).toContain(content.slice(scan.plan.retireFrom, scan.plan.retireTo));
    // Growth is exact: prior bytes + region, nothing else.
    const expectedGrowth = Buffer.byteLength(prior, "utf8") + scan.plan.retireBytes;
    expect((await stat(archivePath)).size).toBe(expectedGrowth);
  });

  it("adds exactly one separator when an existing archive lacks a trailing newline", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(6, 3);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    await writeFile(archivePath, "## Hand-edited tail"); // no trailing newline

    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
    });
    expect(result.outcome).toBe("retired");
    const archive = await readFile(archivePath, "utf8");
    expect(archive.startsWith("## Hand-edited tail\n")).toBe(true);
    expect(archive).toContain(content.slice(scan.plan.retireFrom, scan.plan.retireTo));
    const expectedGrowth = Buffer.byteLength("## Hand-edited tail", "utf8") + 1 + scan.plan.retireBytes;
    expect((await stat(archivePath)).size).toBe(expectedGrowth);
  });

  it("refuses with stage verify and leaves the hot file untouched when the cold read-back is corrupted", async () => {
    if (process.platform === "win32") return; // the symlink-to-/dev/null probe is POSIX-only
    const root = await makeTempRoot();
    const content = memoryFile(6, 3);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    // An archive that swallows every write: reads come back empty, so the per-chunk read-back proof
    // must refuse before the hot file is touched.
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    await symlink("/dev/null", archivePath);

    const before = await readFile(path, "utf8");
    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
    });
    expect(result.outcome).toBe("refused");
    expect(result.stage).toBe("verify");
    expect(await readFile(path, "utf8")).toBe(before);
    // No temp debris left behind.
    const leftovers = (await readdir(join(root, ".fusion", "memory"))).filter((name) => name.startsWith(".memory-shrink-"));
    expect(leftovers).toEqual([]);
  });

  it("refuses with stage write when the cold tier cannot be opened for append", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(6, 3);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    await writeFile(archivePath, "## Prior\n");
    await chmod(archivePath, 0o444);

    const before = await readFile(path, "utf8");
    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
    });
    expect(result.outcome).toBe("refused");
    expect(result.stage).toBe("write");
    // Duplication, not loss: the hot file is byte-identical after the refusal.
    expect(await readFile(path, "utf8")).toBe(before);
    await chmod(archivePath, 0o644);
  });

  it("refuses with stage read when the archive directory is missing", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(6, 3);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    const before = await readFile(path, "utf8");
    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath: join(root, ".fusion", "memory", "missing-dir", "ARCHIVE-2026-12-14.md"),
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
    });
    expect(result.outcome).toBe("refused");
    expect(result.stage).toBe("read");
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("refuses with stage concurrent-write when the hot file changed after the scan, and creates no cold tier", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(6, 3);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    // A concurrent author lands after the scan: their bytes win, before the cold tier exists.
    await writeFile(path, content + "\n## Someone else\nwritten after the scan\n");
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");

    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
    });
    expect(result.outcome).toBe("refused");
    expect(result.stage).toBe("concurrent-write");
    const after = await readFile(path, "utf8");
    expect(after).toContain("## Someone else");
    await expect(readdir(join(root, ".fusion", "memory"))).resolves.toEqual(["MEMORY.md"]);
  });

  it("refuses with stage concurrent-write when the file moves between the cold append and the rename", async () => {
    const root = await makeTempRoot();
    const content = memoryFile(8, 4);
    const path = await writeMemory(root, content);
    const scan = await scanLongTermMemoryFile({ path, chunkBytes: 48, hotTargetBytes: 200, maxBytes: 300 });
    const archivePath = join(root, ".fusion", "memory", "ARCHIVE-2026-12-14.md");
    // Simulate the window: the append succeeded, then the author's bytes landed before the rename.
    const region = content.slice(scan.plan.retireFrom, scan.plan.retireTo);
    await writeFile(archivePath, `${ARCHIVE_PREAMBLE}${region}`);
    const authored = content + "\n## Late append\n";
    let injected = false;
    const result = await applyStreamedLongTermRetirement({
      path,
      scan,
      archivePath,
      archivePreamble: archiveMemoryPreamble(scan.newline),
      chunkBytes: 48,
      // Land the author's bytes exactly in the window the pre-rename re-stat guards.
      beforeRename: async () => {
        injected = true;
        await writeFile(path, authored);
      },
    });
    expect(injected).toBe(true);
    expect(result.outcome).toBe("refused");
    expect(result.stage).toBe("concurrent-write");
    expect(await readFile(path, "utf8")).toBe(authored);
    const leftovers = (await readdir(join(root, ".fusion", "memory"))).filter((name) => name.startsWith(".memory-shrink-"));
    expect(leftovers).toEqual([]);
  });
});

describe("the streaming module never holds the file (structural guard)", () => {
  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * The bound this module exists to honor is MEMORY, not time: no whole-file `readFile` of the target
   * and no `parseMemoryFile` on its content anywhere in the module. Asserted as a code construct (an
   * allowed guard class), because a regression to a whole-file read would pass every behavioral test
   * above while re-creating the 19 MB-in-memory failure.
   */
  it("imports no readFile and never parses target content with parseMemoryFile", async () => {
    const { readFile: readSource } = await import("node:fs/promises");
    const source = await readSource(new URL("../long-term-stream-retirement.ts", import.meta.url), "utf8");
    // Call syntax, not prose: the module's docstrings NAME parseMemoryFile/readFile as what it must
    // never call; a code-construct guard must not flag the documentation of its own contract.
    expect(source).not.toMatch(/\breadFile\s*\(/);
    expect(source).not.toMatch(/\bparseMemoryFile\s*\(/);
    // The module reads through positioned handles only.
    expect(source).toContain('open(path, "r")');
  });
});