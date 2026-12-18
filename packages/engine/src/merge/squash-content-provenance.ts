/*
FNXC:MergeContentProvenance 2026-12-18-09:52:
RUFU-293 live repro: a merged squash repeated a 27-line `docs/run-audit.md` section verbatim at a
NON-ADJACENT location (squash `49e9ba83ea` had `### Approval-hold pair invariant (RUFU-297)` twice:
lines 129-155 and 156-182, both md5 `0f5e11ffc85ff0714373b636f752f020`; `fusion/rufu-293` and `main`
each carried it once). The second copy belongs to NEITHER parent — the merge invented it — and no
automated check reported it, so `auditSquashMerge`'s subject/file-overlap findings were blind to the
class. This module is the deterministic, read-only detector RUFU-741 adds: it compares the landed
range against both parents and names every added block whose provenance cannot be shown.

Invariants encoded here (each pinned by `__tests__/squash-content-provenance.test.ts`):
- `duplicated-base-content` is byte-exact and computable with NO branch ref: an added block that
  copies pre-existing base text to a new location (landed multiplicity > base multiplicity,
  base >= 1). A block byte-identical to an ADJACENT region is moved-context noise, not invention.
- A duplication the BRANCH itself already carries (branch blob occurrence count >= landed count)
  is provenanced and skipped — the squash inherited it, the merge did not invent it.
- A whitespace re-wrap is provenance (Design Decision #3): the rewrap proof runs BEFORE orphan
  counting, so a legitimately reflowed paragraph is never reported as invented content.
- `content-in-neither-parent` requires branch evidence (a source ref/range) and is therefore NOT
  evaluated on the branch-less CLI path (`scripts/audit-squash-merge.mjs`); that gap is deliberate
  and documented, not silently assumed covered.
- The detector never puts block text, diffs, or file contents into a report field that reaches
  run-audit metadata: the sha256 prefix plus line ranges are the forensic identity.

Disposition is refuse-never-repair (RUFU-741 Design Decision #1): the detector cannot tell which
copy is authoritative, and rewriting the landed commit would invalidate the approval evidence bound
to `reviewInputFingerprint`. It reports; the enforcement lanes decide.
*/
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_OUTPUT_MAX_BUFFER = 10 * 1024 * 1024;

/** Blob ceiling (512 KiB): either side larger is skipped and counted, never scanned. */
export const PROVENANCE_MAX_BLOB_BYTES = 512 * 1024;
/** Per-scan file cap: past it the report says `truncated` instead of silently reporting clean. */
export const PROVENANCE_MAX_SCANNED_FILES = 100;
/** Minimum added-group length: shorter runs are reflow noise, not blocks. */
export const PROVENANCE_MIN_BLOCK_LINES = 6;
/** Orphan-line threshold for `content-in-neither-parent`. */
export const PROVENANCE_MIN_ORPHAN_LINES = 5;
/** Findings cap per file so one pathological file cannot flood the report. */
export const PROVENANCE_MAX_FINDINGS_PER_FILE = 10;
/**
 * Window-search ceiling: an added group longer than this is only checked whole, so a huge
 * diff cannot turn the sub-window scan into a quadratic blow-up on production-sized files.
 */
const PROVENANCE_MAX_GROUP_LINES_FOR_WINDOW = 1000;
/**
 * Hard comparison budget for the sub-window scan. When exhausted the search stops and the
 * group falls back to whatever windows were already checked (the whole group is always checked
 * first, since the search descends from the longest window). An honest degradation bound, not
 * a silent clean: oversized blobs are skipped earlier and truncated scans are reported.
 */
const PROVENANCE_WINDOW_WORK_BUDGET = 50_000_000;

export type ContentProvenanceReason = "duplicated-base-content" | "content-in-neither-parent";

export interface ContentProvenanceFinding {
  file: string;
  reason: ContentProvenanceReason;
  /** 1-based line range of the added block in the landed (head) blob. */
  landedLineStart: number;
  landedLineEnd: number;
  /** 1-based line range of the FIRST base occurrence; 0/0 when the text exists in neither parent. */
  baseLineStart: number;
  baseLineEnd: number;
  blockLineCount: number;
  /** First 12 hex of the sha256 of the block text — the forensic identity, never the text. */
  blockHash: string;
}

export interface ContentProvenanceReport {
  findings: ContentProvenanceFinding[];
  scannedFileCount: number;
  skippedFileCount: number;
  /** True when the touched-path list exceeded PROVENANCE_MAX_SCANNED_FILES. */
  truncated: boolean;
}

export interface DetectUnprovenContentInput {
  rootDir: string;
  baseSha: string;
  headSha: string;
  /**
   * The source branch the squash claims to merge. When supplied, branch-owned duplications are
   * cleared and `content-in-neither-parent` is evaluated; without it only the byte-exact
   * `duplicated-base-content` rule can fire.
   */
  sourceBranchRef?: string;
}

interface AddedGroup {
  /** 1-based first line of the group in the head blob. */
  startLine: number;
  lines: string[];
}

interface DuplicatedWindow {
  /** The window's lines (the reported block text). */
  windowLines: string[];
  /** 0-based start index of the window in the head blob. */
  landedStartIndex: number;
  /** True when an identical occurrence sits immediately before or after the window. */
  adjacent: boolean;
}

/**
 * Scan the landed range `<baseSha>..<headSha>` for added content whose provenance cannot be
 * shown in either parent. Pure git-read + string work: no AI, no network, no timers.
 */
export async function detectUnprovenContent(
  input: DetectUnprovenContentInput,
): Promise<ContentProvenanceReport> {
  const findings: ContentProvenanceFinding[] = [];
  let scannedFileCount = 0;
  let skippedFileCount = 0;

  const numstatRaw = await git(input.rootDir, ["diff", "--numstat", input.baseSha, input.headSha]);
  const touched = parseNumstat(numstatRaw);

  let paths = touched.map((entry) => entry.path);
  let truncated = false;
  if (paths.length > PROVENANCE_MAX_SCANNED_FILES) {
    paths = paths.slice(0, PROVENANCE_MAX_SCANNED_FILES);
    truncated = true;
  }

  const binaryPaths = new Set(touched.filter((entry) => entry.binary).map((entry) => entry.path));

  for (const path of paths) {
    if (binaryPaths.has(path)) {
      skippedFileCount += 1;
      continue;
    }

    // Blob-size gate: either side oversized is skipped and counted, never scanned.
    const headSize = await blobSize(input.rootDir, input.headSha, path);
    const baseSize = await blobSize(input.rootDir, input.baseSha, path);
    if (headSize !== null && headSize > PROVENANCE_MAX_BLOB_BYTES) {
      skippedFileCount += 1;
      continue;
    }
    if (baseSize !== null && baseSize > PROVENANCE_MAX_BLOB_BYTES) {
      skippedFileCount += 1;
      continue;
    }

    let headText: string | null;
    let baseText: string | null;
    let diffText: string;
    try {
      headText = await git(input.rootDir, ["show", `${input.headSha}:${path}`]);
      baseText = await git(input.rootDir, ["show", `${input.baseSha}:${path}`]).catch(() => "");
      diffText = await git(input.rootDir, [
        "diff", "--no-color", "--unified=0", input.baseSha, input.headSha, "--", path,
      ]);
    } catch {
      // Non-UTF8/unreadable blob: skipped, never a crash.
      skippedFileCount += 1;
      continue;
    }
    scannedFileCount += 1;

    const headLines = splitBlobLines(headText);
    const baseLines = splitBlobLines(baseText);
    const groups = filterGroups(parseAddedGroups(diffText));
    if (groups.length === 0) continue;

    // Branch evidence, loaded once per file and only when a source ref is supplied.
    const branchEvidence = input.sourceBranchRef
      ? await loadBranchEvidence(input.rootDir, input.baseSha, input.sourceBranchRef, path)
      : null;

    let fileFindings = 0;
    for (const group of groups) {
      if (fileFindings >= PROVENANCE_MAX_FINDINGS_PER_FILE) break;

      const rule3 = evaluateDuplicatedBaseContent({
        group,
        headLines,
        baseLines,
        branchLines: branchEvidence?.branchLines ?? null,
      });
      // An adjacent duplicate is moved-context noise, never reported; the group still falls
      // through to the rule-4 rewrap proof, which clears it as base provenance.
      if (rule3 && !rule3.adjacent && fileFindings < PROVENANCE_MAX_FINDINGS_PER_FILE) {
        findings.push({
          file: path,
          reason: "duplicated-base-content",
          landedLineStart: rule3.landedStartIndex + 1,
          landedLineEnd: rule3.landedStartIndex + rule3.windowLines.length,
          baseLineStart: rule3.baseLineStartIndex + 1,
          baseLineEnd: rule3.baseLineStartIndex + rule3.windowLines.length,
          blockLineCount: rule3.windowLines.length,
          blockHash: blockHash(rule3.windowLines.join("\n")),
        });
        fileFindings += 1;
        continue;
      }

      // Rule 4 requires branch evidence; the branch-less CLI path cannot evaluate it (JSDoc above).
      if (!branchEvidence) continue;

      const orphanFinding = evaluateContentInNeitherParent({
        group,
        baseLines,
        branchAddedLines: branchEvidence.branchAddedLines,
        branchLines: branchEvidence.branchLines,
      });
      if (orphanFinding && fileFindings < PROVENANCE_MAX_FINDINGS_PER_FILE) {
        findings.push({
          file: path,
          reason: "content-in-neither-parent",
          landedLineStart: orphanFinding.startLine,
          landedLineEnd: orphanFinding.startLine + orphanFinding.lines.length - 1,
          baseLineStart: 0,
          baseLineEnd: 0,
          blockLineCount: orphanFinding.lines.length,
          blockHash: blockHash(orphanFinding.lines.join("\n")),
        });
        fileFindings += 1;
      }
    }
  }

  return { findings, scannedFileCount, skippedFileCount, truncated };
}

/**
 * Rule 3 — `duplicated-base-content` (the RUFU-293 shape).
 *
 * Byte-exact and computable with no branch ref: find the LONGEST contiguous window of the added
 * group that occurs in the base blob (>= 1 occurrence) and MORE times in the landed blob. A
 * window byte-identical to an ADJACENT region is moved-context noise and suppresses the finding
 * entirely (shorter sub-windows of an adjacent duplicate are noise too, never separately
 * reported). When a branch ref is supplied and the branch blob already carries at least
 * `landedCount` occurrences, the branch owns the duplication: provenanced, skipped.
 */
function evaluateDuplicatedBaseContent(args: {
  group: AddedGroup;
  headLines: string[];
  baseLines: string[];
  branchLines: string[] | null;
}): DuplicatedWindow & { baseLineStartIndex: number } | null {
  const { group, headLines, baseLines, branchLines } = args;
  const windowCeiling = Math.min(group.lines.length, PROVENANCE_MAX_GROUP_LINES_FOR_WINDOW);
  const workBudget = { remaining: PROVENANCE_WINDOW_WORK_BUDGET };

  for (let length = windowCeiling; length >= PROVENANCE_MIN_BLOCK_LINES; length -= 1) {
    for (let start = 0; start + length <= group.lines.length; start += 1) {
      const windowLines = group.lines.slice(start, start + length);

      if (workBudget.remaining <= 0) return null;
      workBudget.remaining -= headLines.length * length;

      const basePositions = findAllOccurrences(baseLines, windowLines);
      if (basePositions.length === 0) continue;
      const baseCount = countNonOverlapping(basePositions, length);

      const landedPositions = findAllOccurrences(headLines, windowLines);
      workBudget.remaining -= headLines.length * length;
      const landedCount = countNonOverlapping(landedPositions, length);
      if (landedCount <= baseCount) continue;

      // Longest duplicated window found. Report the group's OWN position, and let adjacency
      // at that position decide: adjacent -> moved-context noise, never reported.
      const landedStartIndex = group.startLine - 1 + start;
      const adjacent = isAdjacent(headLines, landedStartIndex, length, windowLines);

      // Branch ownership: the branch blob already carries the duplication -> provenanced.
      if (branchLines) {
        workBudget.remaining -= branchLines.length * length;
        const branchCount = countNonOverlapping(findAllOccurrences(branchLines, windowLines), length);
        if (branchCount >= landedCount) return null;
      }

      return {
        windowLines,
        landedStartIndex,
        adjacent,
        baseLineStartIndex: basePositions[0]!,
      };
    }
  }
  return null;
}

/**
 * Rule 4 — `content-in-neither-parent`.
 *
 * The rewrap proof (Design Decision #3) runs FIRST: if the whitespace-collapsed group text occurs
 * inside the whitespace-collapsed text of either parent blob (or of the branch's own added-line
 * text), the group is a re-wrap of provenanced prose and is skipped. Only then are orphan lines
 * counted — trimmed lines appearing in neither parent blob nor the branch's added lines, ignoring
 * blank lines and lines with fewer than 3 alphanumeric characters. Reported at
 * PROVENANCE_MIN_ORPHAN_LINES or more. Requires branch evidence; never fires on the branch-less
 * CLI path.
 */
function evaluateContentInNeitherParent(args: {
  group: AddedGroup;
  baseLines: string[];
  branchAddedLines: string[];
  branchLines: string[] | null;
}): { startLine: number; lines: string[] } | null {
  const { group, baseLines, branchAddedLines, branchLines } = args;

  // Rule 4 reports the prose block, not its leading blank separator: trim leading blanks so a
  // fabricated paragraph appended after a blank line is counted by its content lines.
  let blockLines = group.lines;
  let blockStartLine = group.startLine;
  while (blockLines.length > 0 && blockLines[0]!.trim() === "") {
    blockLines = blockLines.slice(1);
    blockStartLine += 1;
  }
  if (blockLines.length === 0) return null;

  const collapsedGroup = collapseWhitespace(blockLines.join("\n"));
  const rewrapSources = [
    collapseWhitespace(baseLines.join("\n")),
    branchLines ? collapseWhitespace(branchLines.join("\n")) : "",
    collapseWhitespace(branchAddedLines.join("\n")),
  ];
  if (rewrapSources.some((source) => source.length > 0 && source.includes(collapsedGroup))) {
    return null;
  }

  const baseLineSet = new Set(baseLines.map((line) => line.trim()).filter(Boolean));
  const branchAddedSet = new Set(branchAddedLines.map((line) => line.trim()).filter(Boolean));

  let orphanCount = 0;
  for (const line of blockLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const alphanumeric = (trimmed.match(/[\p{L}\p{N}]/gu) ?? []).length;
    if (alphanumeric < 3) continue;
    if (baseLineSet.has(trimmed)) continue;
    if (branchAddedSet.has(trimmed)) continue;
    orphanCount += 1;
  }

  if (orphanCount < PROVENANCE_MIN_ORPHAN_LINES) return null;
  return { startLine: blockStartLine, lines: blockLines };
}

interface BranchEvidence {
  branchLines: string[] | null;
  branchAddedLines: string[];
}

async function loadBranchEvidence(
  rootDir: string,
  baseSha: string,
  sourceBranchRef: string,
  path: string,
): Promise<BranchEvidence> {
  let branchLines: string[] | null = null;
  try {
    const branchText = await git(rootDir, ["show", `${sourceBranchRef}:${path}`]);
    branchLines = splitBlobLines(branchText);
  } catch {
    branchLines = null;
  }

  let branchAddedLines: string[] = [];
  try {
    const mergeBase = await git(rootDir, ["merge-base", baseSha, sourceBranchRef]);
    if (mergeBase) {
      const logPatch = await git(rootDir, [
        "log", "--no-color", "-p", `${mergeBase}..${sourceBranchRef}`, "--", path,
      ]);
      branchAddedLines = parseAddedLines(logPatch);
    }
  } catch {
    branchAddedLines = [];
  }
  return { branchLines, branchAddedLines };
}

function parseNumstat(raw: string): Array<{ path: string; binary: boolean }> {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed.split("\n").map((line) => {
    const parts = line.split("\t");
    return { path: parts[2] ?? "", binary: parts[0] === "-" };
  }).filter((entry) => entry.path.length > 0);
}

/**
 * Parse contiguous runs of `+` lines from a `--unified=0` diff. Each hunk header re-anchors the
 * new-file line counter; a `-` line closes the current run without advancing it.
 */
function parseAddedGroups(diffText: string): AddedGroup[] {
  const groups: AddedGroup[] = [];
  let current: AddedGroup | null = null;
  let newLine = 0;

  for (const rawLine of diffText.split("\n")) {
    const hunkHeader = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunkHeader) {
      if (current) {
        groups.push(current);
        current = null;
      }
      newLine = Number.parseInt(hunkHeader[1]!, 10);
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      if (!current) current = { startLine: newLine, lines: [] };
      current.lines.push(rawLine.slice(1));
      newLine += 1;
      continue;
    }
    if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
      if (current) {
        groups.push(current);
        current = null;
      }
    }
  }
  if (current) groups.push(current);
  return groups;
}

/**
 * Drop trailing blank lines (a hunk's trailing blank belongs to the following context, not the
 * block), then skip groups shorter than PROVENANCE_MIN_BLOCK_LINES or made entirely of
 * blank/`}`-only lines (structural noise).
 */
function filterGroups(groups: AddedGroup[]): AddedGroup[] {
  const filtered: AddedGroup[] = [];
  for (const group of groups) {
    const lines = [...group.lines];
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
      lines.pop();
    }
    if (lines.length < PROVENANCE_MIN_BLOCK_LINES) continue;
    const meaningful = lines.filter((line) => {
      const trimmed = line.trim();
      return trimmed !== "" && trimmed !== "}";
    });
    if (meaningful.length === 0) continue;
    filtered.push({ startLine: group.startLine, lines });
  }
  return filtered;
}

/** All starting indices where `needle` occurs in `lines` (overlapping scan). */
function findAllOccurrences(lines: string[], needle: string[]): number[] {
  const positions: number[] = [];
  if (needle.length === 0 || needle.length > lines.length) return positions;
  for (let index = 0; index + needle.length <= lines.length; index += 1) {
    let match = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (lines[index + offset] !== needle[offset]) {
        match = false;
        break;
      }
    }
    if (match) positions.push(index);
  }
  return positions;
}

/** Greedy non-overlapping count from an overlapping position list. */
function countNonOverlapping(positions: number[], needleLength: number): number {
  let count = 0;
  let lastEnd = -1;
  for (const position of positions) {
    if (position >= lastEnd) {
      count += 1;
      lastEnd = position + needleLength;
    }
 }
  return count;
}

/**
 * An occurrence is "adjacent" when an identical copy sits immediately before or immediately
 * after it — real merge conflict resolutions legitimately re-emit adjacent context, which is
 * moved-context noise, not invention.
 */
function isAdjacent(
  lines: string[],
  startIndex: number,
  length: number,
  needle: string[],
): boolean {
  const before = startIndex - length;
  if (before >= 0 && linesEqual(lines, before, needle)) return true;
  const after = startIndex + length;
  if (after + length <= lines.length && linesEqual(lines, after, needle)) return true;
  return false;
}

function linesEqual(lines: string[], startIndex: number, needle: string[]): boolean {
  for (let offset = 0; offset < needle.length; offset += 1) {
    if (lines[startIndex + offset] !== needle[offset]) return false;
  }
  return true;
}

function splitBlobLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  // A trailing newline produces a phantom empty final element; drop it so line arithmetic
  // matches git's own line numbering.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function parseAddedLines(patchText: string): string[] {
  const added: string[] = [];
  for (const rawLine of patchText.split("\n")) {
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      added.push(rawLine.slice(1));
    }
  }
  return added;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function blockHash(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex").slice(0, 12);
}

async function blobSize(rootDir: string, rev: string, path: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("git", ["cat-file", "-s", `${rev}:${path}`], {
      cwd: rootDir,
      encoding: "utf-8",
      maxBuffer: 1024 * 1024,
    });
    const size = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(size) ? size : null;
  } catch {
    // Path absent in this rev (new file / deleted file): zero, not a skip.
    return 0;
  }
}

async function git(rootDir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: rootDir,
    encoding: "utf-8",
    maxBuffer: GIT_OUTPUT_MAX_BUFFER,
  });
  return stdout;
}