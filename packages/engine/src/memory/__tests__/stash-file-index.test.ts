import { describe, expect, it } from "vitest";
import { parseMemoryFile } from "../memory-budget.js";
import {
  STASH_EVENT_CONTENT_CHAR_CAP,
  STASH_MEMORY_FILE_SESSION_PREFIX,
  STASH_SESSION_ID_MAX_LENGTH,
  buildMemoryFileIndexRows,
  countMemoryIndexRowsByPath,
  emptyStashFileIndexManifest,
  evaluateStashIndexParity,
  isMemoryFileIndexScope,
  isMemoryIndexRowCurrent,
  memoryIndexTierFor,
  stashMemoryFileSessionId,
  withStashFileIndexEntry,
  withoutStashFileIndexEntry,
} from "../stash-file-index.js";

/*
FNXC:StashFileIndex 2026-12-06-00:23:
These cases pin the three rules the operator's invariant depends on, all of them without a server: rows cut
on the curator's own boundaries, per-file identity that survives the 64-character label cap, and read-time
currency standing in for a delete lever Stash does not have.
*/

const FILE_TEXT = [
  "# Project Memory",
  "",
  "Preamble note.",
  "",
  "## First rule",
  "Body line one.",
  "Body line two.",
  "",
  "## Second rule",
  "Only line.",
].join("\n");

function expectLineWindow(text: string, start: number, end: number, expected: string): void {
  const lines = text.split("\n");
  expect(lines.slice(start - 1, end).join("\n")).toBe(expected);
}

describe("stashMemoryFileSessionId", () => {
  it("is deterministic and carries the per-file prefix", () => {
    const a = stashMemoryFileSessionId("Fusion-c5a69b9f0d", "MEMORY.md");
    const b = stashMemoryFileSessionId("Fusion-c5a69b9f0d", "MEMORY.md");
    expect(a).toBe(b);
    expect(a.startsWith(`${STASH_MEMORY_FILE_SESSION_PREFIX}:`)).toBe(true);
    expect(a).toContain("Fusion-c5a69b9f0d");
  });

  it("keeps two same-basename files in different sessions after the length budget", () => {
    // Same basename, different directories: the readable part collides, the hash must not.
    const deep = stashMemoryFileIndex("deep/nested/area/one/MEMORY.md");
    const other = stashMemoryFileIndex("deep/nested/area/two/MEMORY.md");
    expect(deep.label).not.toBe(other.label);
    expect(deep.label.length).toBeLessThanOrEqual(STASH_SESSION_ID_MAX_LENGTH);
  });

  it("never exceeds the 64-character session budget for an absurd path", () => {
    const absurd = `a/${"x".repeat(200)}/b/MEMORY.md`;
    expect(stashMemoryFileSessionId("Project-aaaaaaaaaa", absurd).length).toBeLessThanOrEqual(
      STASH_SESSION_ID_MAX_LENGTH,
    );
  });

  it("separates projects by discriminator, not by path", () => {
    expect(stashMemoryFileSessionId("ProjA-1111111111", "MEMORY.md")).not.toBe(
      stashMemoryFileSessionId("ProjB-2222222222", "MEMORY.md"),
    );
  });
});

function stashMemoryFileIndex(relPath: string): { label: string; relPath: string } {
  return { relPath, label: stashMemoryFileSessionId("Fusion-c5a69b9f0d", relPath) };
}

describe("buildMemoryFileIndexRows", () => {
  it("cuts one row per `## ` section, with 1-based inclusive line coordinates", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: FILE_TEXT });
    const headings = rows.map((row) => row.heading);
    expect(headings).toEqual(["", "First rule", "Second rule"]);

    const preamble = rows[0];
    expect(preamble.lineStart).toBe(1);
    expect(preamble.lineEnd).toBe(4);
    expectLineWindow(FILE_TEXT, preamble.lineStart, preamble.lineEnd, preamble.content);

    const first = rows[1];
    expect(first.lineStart).toBe(5);
    expect(first.lineEnd).toBe(8);
    expectLineWindow(FILE_TEXT, first.lineStart, first.lineEnd, "## First rule\nBody line one.\nBody line two.\n");

    const second = rows[2];
    expect(second.lineStart).toBe(9);
    expect(second.lineEnd).toBe(10);
    expectLineWindow(FILE_TEXT, second.lineStart, second.lineEnd, "## Second rule\nOnly line.");
  });

  it("skips an all-blank preamble so the row count tracks the curator's section count", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "2026-12-05.md", content: "\n## A\nx\n" });
    expect(rows.map((row) => row.heading)).toEqual(["A"]);
  });

  it("agrees with parseMemoryFile, the parser the curator rewrites files with", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: FILE_TEXT });
    const parts = parseMemoryFile(FILE_TEXT);
    const preambleRows = parts.preamble.join("\n").trim() ? 1 : 0;
    expect(rows.length).toBe(parts.sections.length + preambleRows);
    expect(rows.map((row) => row.heading).slice(preambleRows)).toEqual(parts.sections.map((s) => s.heading));
    // Boundaries are the parser's own: every section's byte content round-trips.
    const sectionTexts = parts.sections.map((s) => s.text);
    const rowTexts = rows.filter((row) => row.heading !== "").map((row) => row.content);
    expect(rowTexts).toEqual(sectionTexts);
  });

  it("marks the archive tier cold and everything else hot", () => {
    expect(memoryIndexTierFor("ARCHIVE-2026-12-01.md")).toBe("cold");
    expect(memoryIndexTierFor("nested/ARCHIVE-2026-12-01.md")).toBe("cold");
    expect(memoryIndexTierFor("MEMORY.md")).toBe("hot");
    const rows = buildMemoryFileIndexRows({ relPath: "ARCHIVE-2026-12-01.md", content: "## Old\nx\n" });
    expect(rows[0].tier).toBe("cold");
  });

  it("flags a section past the Stash content cap instead of truncating it", () => {
    const big = `## Huge\n${"y".repeat(STASH_EVENT_CONTENT_CHAR_CAP + 10)}\n`;
    const [row] = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: big });
    expect(row.exceedsContentCap).toBe(true);
    expect(row.content.length).toBeGreaterThan(STASH_EVENT_CONTENT_CHAR_CAP);
  });

  it("stamps every row with the whole-file hash it came from", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: FILE_TEXT });
    const fileSha = rows[0].fileSha256;
    expect(rows.every((row) => row.fileSha256 === fileSha)).toBe(true);
    expect(new Set(rows.map((row) => row.contentSha256)).size).toBe(rows.length);
  });
});

describe("read-time currency", () => {
  it("accepts a row only while the manifest names its file generation", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: FILE_TEXT });
    const indexed = withStashFileIndexEntry(emptyStashFileIndexManifest(), "MEMORY.md", {
      sha256: rows[0].fileSha256,
      rowCount: rows.length,
      indexedAt: "2026-12-06T00:23:00.000Z",
    });
    expect(rows.every((row) => isMemoryIndexRowCurrent(row, indexed))).toBe(true);

    // The curator collapses a duplicate: the file bytes move, so every previously indexed row is stale.
    const rewritten = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: "## First rule\nx\n" });
    expect(rewritten[0].fileSha256).not.toBe(rows[0].fileSha256);
    expect(isMemoryIndexRowCurrent(rows[0], indexed)).toBe(true);
    expect(isMemoryIndexRowCurrent(rewritten[0], indexed)).toBe(false);
  });

  it("refuses a row whose file the manifest never heard of", () => {
    const [row] = buildMemoryFileIndexRows({ relPath: "2026-12-05.md", content: "## A\nx\n" });
    expect(isMemoryIndexRowCurrent(row, emptyStashFileIndexManifest())).toBe(false);
  });

  it("edits one file's entry without touching its siblings", () => {
    const base = withStashFileIndexEntry(emptyStashFileIndexManifest(), "MEMORY.md", {
      sha256: "a",
      rowCount: 3,
      indexedAt: "2026-12-06T00:23:00.000Z",
    });
    const withSecond = withStashFileIndexEntry(base, "2026-12-05.md", {
      sha256: "b",
      rowCount: 1,
      indexedAt: "2026-12-06T00:23:00.000Z",
    });
    expect(withSecond.files["MEMORY.md"]).toBe(base.files["MEMORY.md"]);
    expect(withoutStashFileIndexEntry(withSecond, "2026-12-05.md").files["MEMORY.md"]).toBe(
      base.files["MEMORY.md"],
    );
    expect(withSecond.files["2026-12-05.md"].rowCount).toBe(1);
  });
});

describe("isMemoryFileIndexScope", () => {
  it("indexes visible markdown at any depth", () => {
    expect(isMemoryFileIndexScope("MEMORY.md")).toBe(true);
    expect(isMemoryFileIndexScope("2026-12-05.md")).toBe(true);
    expect(isMemoryFileIndexScope("ARCHIVE-2026-12-01.md")).toBe(true);
    expect(isMemoryFileIndexScope("nested/2026-12-05.md")).toBe(true);
  });

  it("excludes the hidden backup copies the live index measurably excludes", () => {
    // Measured 2026-12-06T01:2xZ: qmd indexes 147 files, the directory holds 152, and the five absent
    // ones are exactly the `.bak-MEMORY-*.md` copies — one of them carrying 569 stale sections.
    expect(isMemoryFileIndexScope(".bak-MEMORY-2026-11-10T00-33-01-669Z-RUFU-512.md")).toBe(false);
    expect(isMemoryFileIndexScope(".scratch/notes.md")).toBe(false);
  });

  it("excludes non-markdown so the index manifest itself never becomes an index row", () => {
    expect(isMemoryFileIndexScope("stash-index-manifest.json")).toBe(false);
    expect(isMemoryFileIndexScope("notes.txt")).toBe(false);
    expect(isMemoryFileIndexScope("")).toBe(false);
  });
});

describe("evaluateStashIndexParity", () => {
  it("reports match when every file's row count agrees", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: FILE_TEXT });
    const built = countMemoryIndexRowsByPath(rows);
    expect(evaluateStashIndexParity({ diskRowsByPath: built, indexRowsByPath: built }).status).toBe("match");
  });

  it("names a file the index never received", () => {
    const parity = evaluateStashIndexParity({
      diskRowsByPath: { "MEMORY.md": 3, "2026-12-05.md": 2 },
      indexRowsByPath: { "MEMORY.md": 3 },
    });
    expect(parity.status).toBe("drift");
    expect(parity.missingFromIndex).toEqual(["2026-12-05.md"]);
  });

  it("names a row set whose file is gone from disk", () => {
    const parity = evaluateStashIndexParity({
      diskRowsByPath: { "MEMORY.md": 3 },
      indexRowsByPath: { "MEMORY.md": 3, "2026-11-01.md": 1 },
    });
    expect(parity.status).toBe("drift");
    expect(parity.extraInIndex).toEqual(["2026-11-01.md"]);
  });

  it("names a count disagreement with both numbers", () => {
    const parity = evaluateStashIndexParity({
      diskRowsByPath: { "MEMORY.md": 4 },
      indexRowsByPath: { "MEMORY.md": 3 },
    });
    expect(parity.status).toBe("drift");
    expect(parity.mismatched).toEqual([{ sourcePath: "MEMORY.md", diskCount: 4, indexCount: 3 }]);
  });

  it("counts every file it looked at, including the agreeing ones", () => {
    const parity = evaluateStashIndexParity({
      diskRowsByPath: { "MEMORY.md": 1, "2026-12-01.md": 1 },
      indexRowsByPath: { "MEMORY.md": 1 },
    });
    expect(parity.filesChecked).toBe(2);
  });
});
