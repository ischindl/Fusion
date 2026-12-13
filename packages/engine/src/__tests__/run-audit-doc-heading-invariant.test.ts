import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
FNXC:RunAuditDocStructureGuard 2026-12-13-02:53:
docs/run-audit.md doubles as the catalogue source of truth for run-audit-catalogue.test.ts.
A rejected auto-merge squash once carried "### Approval-hold pair invariant" twice, byte-identical,
produced by the automated merge conflict resolver rather than by any human author; the sibling
catalogue test could not see it because documentedEventNames() collects rows into a Set (a doubled
row collapses silently) and nothing inspected headings at all. This guard is the cheap consumer-side
backstop that keeps main clean.

Design rules encoded here (each is a requirement, not a style choice):
- Uniqueness is asserted per STRUCTURAL UNIT (normalized heading text at ATX levels 1-3, and each
  catalogue-table row's event name), never per event-name string occurrence: "task:empty-land-
  contradiction-detected" legitimately appears twice today (table row + prose in its own section),
  so single-occurrence string assertions would be red on a clean document.
- Levels 4-6 are deliberately ungarded: a repeated deep sub-heading is a legitimate documentation
  pattern and guarding it would produce false positives.
- Fenced code blocks are skipped: the document carries balanced ```sql fence pairs today, and the
  day someone quotes a heading or a row inside a fence, the guard must ignore it and stay green.
  This is the one deliberate divergence from the sibling test, which has no fence handling.
- Parsed counts must clear fixed floors so an unread path, an empty file, or a parser that matches
  nothing cannot pass vacuously. The floors stay constants far below the measured baseline and never
  chase the document's growth.
- This guard stays OUT of the engine-core merge gate: gate admission requires measured evidence of
  value, neither sibling doc test is in the gate, and this file runs in the normal package lane
  (collected by the engine-default include glob with zero config change).
*/

const RUN_AUDIT_DOC_PATH = fileURLToPath(new URL("../../../../docs/run-audit.md", import.meta.url));

// Positive-control floors: constants far below the measured baseline (126 structural headings and
// 56 catalogue rows at authoring time), so the guard cannot pass vacuously on an empty or
// unread document, and the floors never drift with document growth.
const MIN_PARSED_HEADINGS = 10;
const MIN_PARSED_CATALOGUE_ROWS = 10;

/** Structural heading: ATX level 1-3 at line start, text normalized (trim + collapse whitespace runs). */
const HEADING_PATTERN = /^(#{1,3})\s+(.*)$/;
/** Catalogue row: the sibling test's own row regex, reused verbatim so the two readers cannot disagree. */
const CATALOGUE_ROW_PATTERN = /^\| `([a-z]+:[^`]+)` \|/;
/** Fence toggle: ``` or ~~~ at line start (up to CommonMark's 3-space indent). */
const FENCE_PATTERN = /^ {0,3}(?:```|~~~)/;

export interface DuplicateHeadingFinding {
  heading: string;
  firstLine: number;
  /** 1-based lines of every repeat occurrence, in document order. */
  repeatLines: number[];
}

export interface DuplicateRowFinding {
  event: string;
  firstLine: number;
  /** 1-based lines of every repeat occurrence, in document order. */
  repeatLines: number[];
}

export interface RunAuditDocScan {
  duplicateHeadings: DuplicateHeadingFinding[];
  duplicateCatalogueRows: DuplicateRowFinding[];
  /** Count of structural headings actually parsed (outside fenced blocks). */
  parsedHeadingCount: number;
  /** Count of event-shaped catalogue rows actually parsed (outside fenced blocks). */
  parsedCatalogueRowCount: number;
}

function normalizeHeadingText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Pure structural scan of the run-audit document. Reads nothing from disk: every fixture in this
 * file exercises the exact code path the shipped-document assertions use.
 */
export function scanRunAuditDoc(doc: string): RunAuditDocScan {
  const lines = doc.split("\n");
  const headingOccurrences = new Map<string, number[]>();
  const rowOccurrences = new Map<string, number[]>();
  let inFence = false;
  let parsedHeadingCount = 0;
  let parsedCatalogueRowCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_PATTERN.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading = HEADING_PATTERN.exec(line.trim());
    if (heading) {
      const text = normalizeHeadingText(heading[2]);
      parsedHeadingCount++;
      const occurrences = headingOccurrences.get(text);
      if (occurrences) occurrences.push(i + 1);
      else headingOccurrences.set(text, [i + 1]);
      continue;
    }

    const row = CATALOGUE_ROW_PATTERN.exec(line.trim());
    if (row) {
      parsedCatalogueRowCount++;
      const occurrences = rowOccurrences.get(row[1]);
      if (occurrences) occurrences.push(i + 1);
      else rowOccurrences.set(row[1], [i + 1]);
    }
  }

  const duplicateHeadings: DuplicateHeadingFinding[] = [];
  for (const [heading, occurrences] of headingOccurrences) {
    if (occurrences.length > 1) {
      duplicateHeadings.push({ heading, firstLine: occurrences[0], repeatLines: occurrences.slice(1) });
    }
  }
  const duplicateCatalogueRows: DuplicateRowFinding[] = [];
  for (const [event, occurrences] of rowOccurrences) {
    if (occurrences.length > 1) {
      duplicateCatalogueRows.push({ event, firstLine: occurrences[0], repeatLines: occurrences.slice(1) });
    }
  }

  return { duplicateHeadings, duplicateCatalogueRows, parsedHeadingCount, parsedCatalogueRowCount };
}

function describeHeadingFindings(findings: DuplicateHeadingFinding[]): string {
  return findings
    .map(
      (f) =>
        `duplicate section heading "${f.heading}" (first at line ${f.firstLine}; repeats at lines ${f.repeatLines.join(", ")})`,
    )
    .join("; ");
}

function describeRowFindings(findings: DuplicateRowFinding[]): string {
  return findings
    .map(
      (f) =>
        `duplicate catalogue row for \`${f.event}\` (first at line ${f.firstLine}; repeats at lines ${f.repeatLines.join(", ")})`,
    )
    .join("; ");
}

describe("docs/run-audit.md structural uniqueness guard (RUFU-1036)", () => {
  it("ships a document with no duplicated structural heading or catalogue row", () => {
    const doc = readFileSync(RUN_AUDIT_DOC_PATH, "utf8");
    const scan = scanRunAuditDoc(doc);

    expect(scan.duplicateHeadings, describeHeadingFindings(scan.duplicateHeadings)).toEqual([]);
    expect(scan.duplicateCatalogueRows, describeRowFindings(scan.duplicateCatalogueRows)).toEqual([]);

    // Positive controls: the floors below the measured baseline make a vacuous pass impossible -
    // an unread path, an empty file, or a parser that silently matches nothing fails here.
    expect(scan.parsedHeadingCount).toBeGreaterThanOrEqual(MIN_PARSED_HEADINGS);
    expect(scan.parsedCatalogueRowCount).toBeGreaterThanOrEqual(MIN_PARSED_CATALOGUE_ROWS);
  });

  it("refuses a whole-document doubling: every structural heading is reported with its second line", () => {
    // The automated counterpart of the manufactured section: the shipped document concatenated with
    // itself is the doubled-section shape with no copied prose to decay. Sound only because the
    // document's fence markers are balanced (measured even at authoring time); if a run ever shows
    // an unbalanced count, report it instead of "fixing" this fixture.
    const doc = readFileSync(RUN_AUDIT_DOC_PATH, "utf8");
    const docLineCount = doc.split("\n").length;
    const scan = scanRunAuditDoc(doc + "\n" + doc);

    // Expected heading set, collected by the same scanner on the single copy.
    const single = scanRunAuditDoc(doc);
    expect(single.duplicateHeadings, describeHeadingFindings(single.duplicateHeadings)).toEqual([]);

    // Every structural heading in the document is now duplicated; assert the finding SET and the
    // reported repeat lines, never a hardcoded finding count.
    const doubledHeadingLines = collectHeadingOccurrences(doc);
    const expectedHeadings = new Set(doubledHeadingLines.keys());
    const reportedHeadings = new Set(scan.duplicateHeadings.map((f) => f.heading));
    expect(reportedHeadings).toEqual(expectedHeadings);
    for (const finding of scan.duplicateHeadings) {
      const first = doubledHeadingLines.get(finding.heading);
      expect(first, `heading "${finding.heading}" first line`).toBeDefined();
      // The second copy starts at line docLineCount + 1 of the concatenation, so every occurrence
      // repeats at exactly firstLine + docLineCount.
      expect(finding.firstLine).toBe(first![0]);
      expect(finding.repeatLines).toEqual([first![0] + docLineCount]);
    }

    // Same for catalogue rows: every event-shaped row is duplicated exactly once.
    const doubledRowLines = collectRowOccurrences(doc);
    const expectedRows = new Set(doubledRowLines.keys());
    const reportedRows = new Set(scan.duplicateCatalogueRows.map((f) => f.event));
    expect(reportedRows).toEqual(expectedRows);
    for (const finding of scan.duplicateCatalogueRows) {
      expect(finding.firstLine).toBe(doubledRowLines.get(finding.event)![0]);
      expect(finding.repeatLines).toEqual([doubledRowLines.get(finding.event)![0] + docLineCount]);
    }
  });

  it("reports the same heading twice as exactly one finding with both correct lines", () => {
    const scan = scanRunAuditDoc("# Title\n\n### Emit-seam policy\n\nbody\n\n### Emit-seam policy\n\nmore body\n");
    expect(scan.duplicateHeadings).toEqual([{ heading: "Emit-seam policy", firstLine: 3, repeatLines: [7] }]);
  });

  it("does not report near-miss headings (the real Emit-seam policy vs Core emit-seam policy pair)", () => {
    // Modelled on the measured real pair in docs/run-audit.md: distinct headings that share words.
    const scan = scanRunAuditDoc("### Emit-seam policy\n\ntext\n\n### Core emit-seam policy\n\nmore text\n");
    expect(scan.duplicateHeadings).toEqual([]);
    expect(scan.parsedHeadingCount).toBe(2);
  });

  it("normalizes whitespace inside a heading but not across different text", () => {
    // Same heading text with different internal spacing is one heading; uniqueness is on normalized text.
    const scan = scanRunAuditDoc("###   Emit-seam    policy\n\ntext\n\n### Emit-seam policy\n");
    expect(scan.duplicateHeadings).toEqual([{ heading: "Emit-seam policy", firstLine: 1, repeatLines: [5] }]);
  });

  it("reports the same catalogue row twice as exactly one finding naming both lines", () => {
    const scan = scanRunAuditDoc(
      "| Event | What it records |\n| --- | --- |\n| `task:foo-bar` | first |\n\n| `task:foo-bar` | again |\n",
    );
    expect(scan.duplicateCatalogueRows).toEqual([
      { event: "task:foo-bar", firstLine: 3, repeatLines: [5] },
    ]);
  });

  it("does not report two different catalogue events", () => {
    const scan = scanRunAuditDoc("| `task:alpha` | one |\n| `task:beta` | two |\n");
    expect(scan.duplicateCatalogueRows).toEqual([]);
    expect(scan.parsedCatalogueRowCount).toBe(2);
  });

  it("excludes tables whose first column carries no colon (the Event | Metadata table shape)", () => {
    // The | Event | Metadata | table in docs/run-audit.md carries rows without a colon in the first
    // column; the reused regex naturally excludes them, so they can never masquerade as duplicates.
    const scan = scanRunAuditDoc(
      "| Event | Metadata |\n| --- | --- |\n| review-remediation-appended | x |\n| review-remediation-appended | x |\n",
    );
    expect(scan.duplicateCatalogueRows).toEqual([]);
    expect(scan.parsedCatalogueRowCount).toBe(0);
  });

  it("ignores headings and rows inside fenced blocks, and counts the fence skip as real behavior", () => {
    const doc = [
      "### Real heading", // 1: outside the fence, counted
      "",
      "```markdown", // 2: fence open
      "### Quoted heading", // 3: inside fence, ignored
      "### Quoted heading", // 4: inside fence, ignored
      "| `task:quoted` | inside fence |", // 5: inside fence, ignored
      "```", // 6: fence close
      "",
      "| `task:real` | outside fence |", // 8: outside, counted
      "",
      "~~~", // 9: tilde fence open
      "### Tilde heading", // 10: inside fence, ignored
      "~~~", // 11: tilde fence close
      "",
    ].join("\n");
    const scan = scanRunAuditDoc(doc);
    // Zero findings proves the fence skip is load-bearing, and the lowered parsed counts prove the
    // skipped lines were really not parsed (not merely tolerated duplicates).
    expect(scan.duplicateHeadings).toEqual([]);
    expect(scan.duplicateCatalogueRows).toEqual([]);
    expect(scan.parsedHeadingCount).toBe(1);
    expect(scan.parsedCatalogueRowCount).toBe(1);
  });

  it("reports zero findings and zero parsed counts for an empty string (the vacuity the floors catch)", () => {
    const scan = scanRunAuditDoc("");
    expect(scan.duplicateHeadings).toEqual([]);
    expect(scan.duplicateCatalogueRows).toEqual([]);
    expect(scan.parsedHeadingCount).toBe(0);
    expect(scan.parsedCatalogueRowCount).toBe(0);
  });

  it("reports zero findings and zero parsed headings for prose without headings", () => {
    const scan = scanRunAuditDoc("Just a paragraph with no structure at all.\n\nAnother paragraph.\n");
    expect(scan.duplicateHeadings).toEqual([]);
    expect(scan.parsedHeadingCount).toBe(0);
  });
});

/** Collect every outside-fence heading occurrence (normalized text -> 1-based lines) for fixture expectations. */
function collectHeadingOccurrences(doc: string): Map<string, number[]> {
  const lines = doc.split("\n");
  const occurrences = new Map<string, number[]>();
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE_PATTERN.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = HEADING_PATTERN.exec(lines[i].trim());
    if (heading) {
      const text = normalizeHeadingText(heading[2]);
      const list = occurrences.get(text);
      if (list) list.push(i + 1);
      else occurrences.set(text, [i + 1]);
    }
  }
  return occurrences;
}

/** Collect every outside-fence catalogue-row occurrence (event -> 1-based lines) for fixture expectations. */
function collectRowOccurrences(doc: string): Map<string, number[]> {
  const lines = doc.split("\n");
  const occurrences = new Map<string, number[]>();
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE_PATTERN.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const row = CATALOGUE_ROW_PATTERN.exec(lines[i].trim());
    if (row) {
      const list = occurrences.get(row[1]);
      if (list) list.push(i + 1);
      else occurrences.set(row[1], [i + 1]);
    }
  }
  return occurrences;
}