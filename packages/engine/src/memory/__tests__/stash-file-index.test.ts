import { describe, expect, it } from "vitest";
import { parseMemoryFile } from "../memory-budget.js";
import {
  STASH_EVENT_CONTENT_CHAR_CAP,
  STASH_MEMORY_FILE_SESSION_PREFIX,
  STASH_SESSION_ID_MAX_LENGTH,
  buildMemoryFileIndexRows,
  countDistinctIndexSectionsByPath,
  countMemoryIndexRowsByPath,
  emptyStashFileIndexManifest,
  evaluateStashIndexParity,
  isMemoryFileIndexScope,
  isMemoryIndexRowCurrent,
  memoryIndexTierFor,
  planStashFileIndexPublish,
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
  const indexedAt = "2026-12-06T01:55:00.000Z";

  it("accepts a row whose own hash the manifest names as live", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: FILE_TEXT });
    const { entry, publish } = planStashFileIndexPublish({
      manifest: emptyStashFileIndexManifest(),
      rows,
      indexedAt,
    })!;
    expect(publish.length).toBe(rows.length);
    const manifest = withStashFileIndexEntry(emptyStashFileIndexManifest(), "MEMORY.md", entry);
    expect(rows.every((row) => isMemoryIndexRowCurrent(row, manifest))).toBe(true);
    expect(entry.sent.length).toBe(rows.length);
  });

  it("drops every row a curator collapse superseded, while an untouched section survives", () => {
    const before = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: FILE_TEXT });
    const first = planStashFileIndexPublish({
      manifest: emptyStashFileIndexManifest(),
      rows: before,
      indexedAt,
    })!;
    const manifest = withStashFileIndexEntry(emptyStashFileIndexManifest(), "MEMORY.md", first.entry);

    // The curator rewrites `## Second rule` and keeps `## First rule` byte-for-byte.
    const after = buildMemoryFileIndexRows({
      relPath: "MEMORY.md",
      content: FILE_TEXT.replace("Only line.", "Rewritten body."),
    });
    const second = planStashFileIndexPublish({ manifest, rows: after, indexedAt })!;
    expect(second.publish.map((row) => row.heading)).toEqual(["Second rule"]);
    const survivor = after.find((row) => row.heading === "First rule")!;
    expect(isMemoryIndexRowCurrent(survivor, manifest)).toBe(true);
    // Currency is always relative to the entry in force: the OLD entry was built from the OLD parse, so it
    // truthfully calls the old row live. The rewrite's entry is what retires it, and that entry is what the
    // read path installs - which is why `sent` survives the swap and the untouched section is not re-sent.
    const superseded = before.find((row) => row.heading === "Second rule")!;
    const replacement = after.find((row) => row.heading === "Second rule")!;
    const afterManifest = withStashFileIndexEntry(manifest, "MEMORY.md", second.entry);
    expect(isMemoryIndexRowCurrent(superseded, afterManifest)).toBe(false);
    expect(isMemoryIndexRowCurrent(replacement, afterManifest)).toBe(true);
    expect(isMemoryIndexRowCurrent(survivor, afterManifest)).toBe(true);
  });

  it("refuses a row whose file the manifest never heard of", () => {
    const [row] = buildMemoryFileIndexRows({ relPath: "2026-12-05.md", content: "## A\nx\n" });
    expect(isMemoryIndexRowCurrent(row, emptyStashFileIndexManifest())).toBe(false);
    expect(planStashFileIndexPublish({ manifest: emptyStashFileIndexManifest(), rows: [], indexedAt })).toBeUndefined();
  });

  it("sends nothing for a file whose sections were all accepted already", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "2026-12-05.md", content: "## A\nx\n## B\ny\n" });
    const first = planStashFileIndexPublish({
      manifest: emptyStashFileIndexManifest(),
      rows,
      indexedAt,
    })!;
    const manifest = withStashFileIndexEntry(emptyStashFileIndexManifest(), "2026-12-05.md", first.entry);
    const again = planStashFileIndexPublish({ manifest, rows, indexedAt })!;
    expect(again.publish).toEqual([]);
    // A daemon restart therefore costs zero requests for an unchanged file.
    expect(again.entry.sent).toEqual(first.entry.sent);
  });

  it("keeps the first coordinates when a file repeats identical section text", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "2026-12-05.md", content: "## Same\nx\n## Same\nx\n" });
    const { entry, publish } = planStashFileIndexPublish({
      manifest: emptyStashFileIndexManifest(),
      rows,
      indexedAt,
    })!;
    expect(rows.length).toBe(2);
    expect(publish.length).toBe(1);
    const [record] = Object.values(entry.live);
    expect(record.lineStart).toBe(1);
  });

  it("counts distinct live sections, the unit parity compares", () => {
    const rows = buildMemoryFileIndexRows({ relPath: "2026-12-05.md", content: "## Same\nx\n## Same\nx\n" });
    expect(countMemoryIndexRowsByPath(rows)["2026-12-05.md"]).toBe(2);
    expect(countDistinctIndexSectionsByPath(rows)["2026-12-05.md"]).toBe(1);
  });

  it("edits one file's entry without touching its siblings", () => {
    const rowsA = buildMemoryFileIndexRows({ relPath: "MEMORY.md", content: FILE_TEXT });
    const base = withStashFileIndexEntry(emptyStashFileIndexManifest(), "MEMORY.md", {
      fileSha256: rowsA[0].fileSha256,
      indexedAt,
      live: { "hash-a": { heading: "First rule", lineStart: 5, lineEnd: 8 } },
      sent: ["hash-a"],
    });
    const withSecond = withStashFileIndexEntry(base, "2026-12-05.md", {
      fileSha256: "b",
      indexedAt,
      live: {},
      sent: [],
    });
    expect(withSecond.files["MEMORY.md"]).toBe(base.files["MEMORY.md"]);
    expect(withoutStashFileIndexEntry(withSecond, "2026-12-05.md").files["MEMORY.md"]).toBe(
      base.files["MEMORY.md"],
    );
    expect(withSecond.files["MEMORY.md"].sent).toEqual(["hash-a"]);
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
