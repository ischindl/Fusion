/**
 * FNXC:MergeContentProvenance 2026-12-18-09:20 (RUFU-741):
 * The RUFU-293 repro: a merged squash repeated a 27-line `docs/run-audit.md` section verbatim at a
 * non-adjacent location; neither parent owned the second copy, and no automated check reported it.
 * These fixtures pin the detector contract: the duplication shape is found with exact file + line
 * ranges, and the false-positive classes (union resolution, section move, reflow, binary, empty
 * diff, branch-owned duplication, adjacent moved-context noise) stay clean.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectUnprovenContent,
  PROVENANCE_MAX_SCANNED_FILES,
} from "../merge/squash-content-provenance.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

function git(repo: string, command: string): string {
  return execSync(command, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function write(repo: string, relativePath: string, content: string): void {
  writeFileSync(join(repo, relativePath), content, "utf-8");
}

const SECTION_LINES = [
  "## Section Alpha",
  "alpha line one",
  "alpha line two",
  "alpha line three",
  "alpha line four",
  "alpha line five",
  "alpha line six",
  "alpha line seven",
];

const SECTION = SECTION_LINES.join("\n");

const BASE_DOC = [
  "# Title",
  "intro text",
  "",
  SECTION,
  "",
  "## Footer",
  "trailing text",
  "",
].join("\n");

describeIfGit("detectUnprovenContent", () => {
  const repos: string[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  function setupRepo(baseDocContent: string): string {
    const repo = mkdtempSync(join(tmpdir(), "fusion-squash-provenance-"));
    repos.push(repo);
    git(repo, "git init -b main");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "Test User"');
    write(repo, "doc.md", baseDocContent);
    git(repo, "git add -A && git commit -m 'init: base doc'");
    return repo;
  }

  function commitOnMain(repo: string, message: string): string {
    git(repo, "git checkout -q main");
    git(repo, "git add -A");
    git(repo, `git commit -q -m ${JSON.stringify(message)}`);
    return git(repo, "git rev-parse HEAD");
  }

  it("reports the RUFU-293 duplication shape with exact file and line ranges", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    // Branch adds an unrelated section (provenanced content of its own).
    git(repo, "git checkout -qb feature/unrelated");
    write(repo, "branch-note.md", "branch section\nbranch line one\nbranch line two\n");
    git(repo, "git add -A && git commit -qm 'feat: branch note'");
    const branchSha = git(repo, "git rev-parse HEAD");

    // The fabricated squash on main repeats the base section verbatim at a
    // NON-ADJACENT location (the footer separates the two copies) - the exact
    // RUFU-293 shape: one hunk, lines 15-23, group = blank line + 8 section lines.
    git(repo, "git checkout -q main");
    write(repo, "doc.md", `${BASE_DOC}\n${SECTION}\n`);
    const headSha = commitOnMain(repo, "feat: fabricated squash with duplicated section");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha });

    expect(report.findings).toHaveLength(1);
    const finding = report.findings[0]!;
    expect(finding).toMatchObject({
      file: "doc.md",
      reason: "duplicated-base-content",
      blockLineCount: 9,
      // The added group is the blank line + heading + 7 section lines (lines 15-23).
      landedLineStart: 15,
      landedLineEnd: 23,
      // The base's single occurrence occupies lines 3-11 (blank line + heading + 7 lines).
      baseLineStart: 3,
      baseLineEnd: 11,
    });
    // blockHash is the forensic identity: sha256 of the block text, first 12 hex.
    const blockText = ["", ...SECTION_LINES].join("\n");
    const expectedHash = createHash("sha256").update(blockText, "utf-8").digest("hex").slice(0, 12);
    expect(finding.blockHash).toBe(expectedHash);
    expect(report.truncated).toBe(false);
    expect(report.skippedFileCount).toBe(0);

    // The branch does not own the duplication (its blob carries the section once),
    // so supplying the branch ref must NOT suppress the finding.
    const withBranch = await detectUnprovenContent({ rootDir: repo, baseSha, headSha, sourceBranchRef: "feature/unrelated" });
    expect(withBranch.findings).toHaveLength(1);
    expect(branchSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("reports one finding per extra occurrence beyond the base count", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -q main");
    // The section's multiplicity rises from 1 (base) to 3 (landed): two extra
    // copies inserted at unambiguous spots. Exactly two findings - one per extra
    // occurrence - each naming an 8-line block.
    write(repo, "doc.md", [
      "# Title",
      "intro text",
      ...SECTION_LINES,
      "",
      ...SECTION_LINES,
      "",
      "## Footer",
      "trailing text",
      ...SECTION_LINES,
      "",
    ].join("\n") + "\n");
    const headSha = commitOnMain(repo, "feat: squash with two extra copies");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha });

    expect(report.findings).toHaveLength(2);
    expect(report.findings.every((finding) => finding.reason === "duplicated-base-content")).toBe(true);
    expect(report.findings.every((finding) => finding.blockLineCount === SECTION_LINES.length)).toBe(true);
    // Distinct landed ranges, in file order.
    const starts = report.findings.map((finding) => finding.landedLineStart).sort((a, b) => a - b);
    expect(starts[1]!).toBeGreaterThan(starts[0]!);
  });

  it("stays clean for a legitimate union resolution (branch adds a brand-new section)", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -qb feature/union");
    write(repo, "doc.md", `${BASE_DOC}\n## Branch Section\nbranch line one\nbranch line two\nbranch line three\nbranch line four\nbranch line five\nbranch line six\n`);
    git(repo, "git add -A && git commit -qm 'feat: branch adds new section'");
    git(repo, "git branch -f provenance-branch feature/union");

    git(repo, "git checkout -q main");
    write(repo, "doc.md", `${BASE_DOC}\n## Branch Section\nbranch line one\nbranch line two\nbranch line three\nbranch line four\nbranch line five\nbranch line six\n`);
    const headSha = commitOnMain(repo, "feat: union resolution");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha, sourceBranchRef: "provenance-branch" });
    expect(report.findings).toEqual([]);
  });

  it("stays clean for a legitimate section move (relocated, occurrence count unchanged)", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -q main");
    // Section relocated below the footer: deleted from its old spot, re-added elsewhere.
    write(repo, "doc.md", [
      "# Title",
      "intro text",
      "",
      "## Footer",
      "trailing text",
      "",
      SECTION,
      "",
    ].join("\n") + "\n");
    const headSha = commitOnMain(repo, "feat: section moved");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha });
    expect(report.findings).toEqual([]);
  });

  it("stays clean for reflowed prose even with a branch ref (rewrap proof, Design Decision #3)", async () => {
    // A twelve-line prose section: the reflowed replacement is a 6-line group, so
    // it clears the minimum-block-lines floor and only the rewrap proof can save it
    // from the orphan-line count (which would otherwise be 6 >= 5).
    const proseLines = Array.from({ length: 12 }, (_, index) => `prose sentence number ${index + 1}`);
    const proseSection = ["## Prose Section", ...proseLines].join("\n");
    const reflowed = [
      "## Prose Section",
      "prose sentence number 1 prose sentence number 2",
      "prose sentence number 3 prose sentence number 4",
      "prose sentence number 5 prose sentence number 6",
      "prose sentence number 7 prose sentence number 8",
      "prose sentence number 9 prose sentence number 10",
      "prose sentence number 11 prose sentence number 12",
    ].join("\n");

    const repo = mkdtempSync(join(tmpdir(), "fusion-squash-provenance-"));
    repos.push(repo);
    git(repo, "git init -b main");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "Test User"');
    write(repo, "doc.md", `# Title\n\n${proseSection}\n\n## Footer\ntrailing text\n`);
    git(repo, "git add -A && git commit -qm 'init: prose base'");
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -qb feature/reflow");
    write(repo, "doc.md", `# Title\n\n${proseSection}\n\n## Footer\ntrailing text\n`);
    // The branch keeps the base content verbatim; the commit is empty by construction, so it
    // needs --allow-empty or the fixture setup itself fails before the detector is reached.
    git(repo, "git add -A && git commit -qm 'chore: keep base' --allow-empty");
    git(repo, "git branch -f provenance-branch feature/reflow");

    git(repo, "git checkout -q main");
    // Same prose, re-wrapped: the paragraph lines are re-broken, not invented.
    write(repo, "doc.md", `# Title\n\n${reflowed}\n\n## Footer\ntrailing text\n`);
    const headSha = commitOnMain(repo, "feat: reflow paragraph");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha, sourceBranchRef: "provenance-branch" });
    expect(report.findings).toEqual([]);
  });

  it("stays clean for a branch-owned duplication (branch blob already carries it)", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    // The branch itself duplicates the section - the squash inherits it.
    git(repo, "git checkout -qb feature/branch-owned");
    write(repo, "doc.md", `${BASE_DOC}\n## Footer2\nmore text\n\n${SECTION}\n`);
    git(repo, "git add -A && git commit -qm 'feat: branch duplicates section'");
    git(repo, "git branch -f provenance-branch feature/branch-owned");

    git(repo, "git checkout -q main");
    write(repo, "doc.md", `${BASE_DOC}\n## Footer2\nmore text\n\n${SECTION}\n`);
    const headSha = commitOnMain(repo, "feat: squash with branch-owned duplication");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha, sourceBranchRef: "provenance-branch" });
    expect(report.findings).toEqual([]);

    // Without the branch ref the ownership cannot be proven, and rule 3 still
    // fires - honest reporting, the branch evidence is what clears it.
    const withoutRef = await detectUnprovenContent({ rootDir: repo, baseSha, headSha });
    expect(withoutRef.findings).toHaveLength(1);
  });

  it("does not report a duplicated block byte-identical to an ADJACENT region (moved-context noise)", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -q main");
    // Copy lands immediately adjacent to the original (no separating content) -
    // real merge conflict resolutions legitimately re-emit adjacent context;
    // that is moved-context noise, not invention.
    write(repo, "doc.md", [
      "# Title",
      "intro text",
      "",
      ...SECTION_LINES,
      ...SECTION_LINES,
      "",
      "## Footer",
      "trailing text",
      "",
    ].join("\n") + "\n");
    const headSha = commitOnMain(repo, "feat: adjacent duplicate");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha });
    expect(report.findings).toEqual([]);
  });

  it("reports content-in-neither-parent when branch evidence is available and lines are orphaned", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -qb feature/unrelated2");
    write(repo, "branch-note.md", "branch section\nbranch line one\nbranch line two\n");
    git(repo, "git add -A && git commit -qm 'feat: branch note'");
    git(repo, "git branch -f provenance-branch feature/unrelated2");

    git(repo, "git checkout -q main");
    // A fabricated paragraph the merge invented: not in the base blob, not in
    // the branch's added lines, >= 5 orphan lines.
    write(repo, "doc.md", `${BASE_DOC}\ninvented prose line one\ninvented prose line two\ninvented prose line three\ninvented prose line four\ninvented prose line five\ninvented prose line six\n`);
    const headSha = commitOnMain(repo, "feat: invented paragraph");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha, sourceBranchRef: "provenance-branch" });
    const orphanFinding = report.findings.find((finding) => finding.reason === "content-in-neither-parent");
    expect(orphanFinding).toBeDefined();
    expect(orphanFinding!.file).toBe("doc.md");
    // No base provenance exists for this class, so both base line numbers are 0.
    expect(orphanFinding!.baseLineStart).toBe(0);
    expect(orphanFinding!.baseLineEnd).toBe(0);
    expect(orphanFinding!.blockLineCount).toBe(6);
  });

  it("skips binary files without throwing and reports no finding for them", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -q main");
    writeFileSync(join(repo, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff, 0xfe]));
    write(repo, "doc.md", `${BASE_DOC}\n${SECTION}\n`);
    git(repo, "git add -A");
    git(repo, "git commit -qm 'feat: binary plus duplicate'");
    const headSha = git(repo, "git rev-parse HEAD");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha });
    // The binary file is skipped (counted), the duplicated doc.md still reports.
    expect(report.skippedFileCount).toBe(1);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.file).toBe("doc.md");
  });

  it("reports clean for an empty landed diff", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");
    // An empty commit produces an empty diff range against the base.
    const emptySha = git(repo, "git commit -q --allow-empty -m 'chore: empty' && git rev-parse HEAD");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha: emptySha });
    expect(report.findings).toEqual([]);
    expect(report.scannedFileCount).toBe(0);
    expect(report.truncated).toBe(false);
  });

  it("reports truncation honestly instead of silently clean past the scan cap", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -q main");
    // More touched files than the scan cap: the report must say truncated.
    mkdirSync(join(repo, "bulk"), { recursive: true });
    for (let index = 0; index < PROVENANCE_MAX_SCANNED_FILES + 5; index += 1) {
      write(repo, `bulk/file-${String(index).padStart(3, "0")}.txt`, `file ${index} line one\nfile ${index} line two\nfile ${index} line three\n`);
    }
    git(repo, "git add -A");
    git(repo, "git commit -qm 'feat: bulk change'");
    const headSha = git(repo, "git rev-parse HEAD");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha });
    expect(report.truncated).toBe(true);
    expect(report.scannedFileCount).toBe(PROVENANCE_MAX_SCANNED_FILES);
  });

  it("skips oversized blobs and counts them as skipped", async () => {
    const repo = setupRepo(BASE_DOC);
    const baseSha = git(repo, "git rev-parse HEAD");

    git(repo, "git checkout -q main");
    // A text file larger than the 512 KiB blob ceiling.
    const bigLine = "x".repeat(1024);
    write(repo, "big.txt", `${bigLine}\n`.repeat(600));
    git(repo, "git add -A");
    git(repo, "git commit -qm 'feat: oversized blob'");
    const headSha = git(repo, "git rev-parse HEAD");

    const report = await detectUnprovenContent({ rootDir: repo, baseSha, headSha });
    expect(report.skippedFileCount).toBe(1);
    expect(report.findings).toEqual([]);
  });
});