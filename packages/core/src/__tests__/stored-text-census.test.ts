/*
FNXC:StoredTextCharset 2026-12-15-14:35 (RUFU-1098):
Contract tests for the report-only census. The offenders live in the checked-in fixture tree as
`\uXXXX` escape text (the spec forbids reproducing an offending character in a tracked file), so the
injected readers decode those escapes into real code points at read time — the census itself sees
real text and never touches `.fusion/`. The hash-before/after assertion proves the census mutates
nothing: the fixture bytes are identical after a run.
*/

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

import {
  censusStoredText,
  CENSUS_MAX_REPORTED_FINDINGS,
  type StoredTextCensusReaders,
} from "../text-integrity/stored-text-census.js";

const FIXTURE_DIR = join(__dirname, "fixtures", "stored-text-nonlatin");

/** Decode `\uXXXX` escape text into real code points, the fixture tree's deliberate-contamination encoding. */
function decodeEscapes(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function fixtureReaders(): StoredTextCensusReaders {
  return {
    readFile: async (path) => {
      // Map census-built paths onto the flat checked-in fixture files.
      if (path.includes(join(".fusion", "tasks"))) {
        const afterTasks = path.split(join(".fusion", "tasks"))[1] ?? "";
        const id = afterTasks.split(/[\\/]/).filter(Boolean)[0] ?? "";
        try {
          return readFileSync(join(FIXTURE_DIR, `task-${id}.json`), "utf-8");
        } catch {
          return null;
        }
      }
      if (path.includes(join(".fusion", "agent-memory"))) {
        try {
          return decodeEscapes(readFileSync(join(FIXTURE_DIR, "agent-MEMORY.md"), "utf-8"));
        } catch {
          return null;
        }
      }
      if (path.includes(join(".fusion", "memory"))) {
        if (path.includes("ARCHIVE")) return null; // the archive fixture is a read miss, counted not thrown
        try {
          return decodeEscapes(readFileSync(join(FIXTURE_DIR, "memory-MEMORY.md"), "utf-8"));
        } catch {
          return null;
        }
      }
      return null;
    },
    listDir: async (path) => {
      if (path.includes(join(".fusion", "tasks"))) return ["RUFU-FIX1", "RUFU-FIX2"];
      if (path.includes(join(".fusion", "agent-memory"))) return ["agent-fix"];
      if (path.includes(join(".fusion", "memory"))) return ["MEMORY.md", "ARCHIVE-2026-01-01.md"];
      return [];
    },
  };
}

function hashFixtureTree(): string {
  const hash = createHash("sha256");
  for (const name of readdirSync(FIXTURE_DIR).sort()) {
    hash.update(name);
    hash.update(readFileSync(join(FIXTURE_DIR, name)));
  }
  return hash.digest("hex");
}

describe("censusStoredText (report-only census)", () => {
  it("returns the census-shaped aggregate over the fixture tree", async () => {
    const before = hashFixtureTree();
    const result = await censusStoredText({ rootDir: "/virtual/root" }, fixtureReaders());
    const after = hashFixtureTree();

    expect(after).toBe(before); // the census mutates nothing
    expect(result.scanned).toBe(4); // 2 mirrors + MEMORY.md + agent MEMORY.md (ARCHIVE miss counts as unreadable)
    expect(result.cardsWithFindings).toBe(1); // only RUFU-FIX1
    expect(result.byField.comment).toBe(1);
    expect(result.byField.steering).toBe(2); // the RUFU-294 fixture carries TWO offending code points (U+4F9D + U+7136)
    expect(result.byField.memory).toBeGreaterThanOrEqual(2); // project + agent memory fixtures
    expect(result.distinctCodePoints).toBeGreaterThanOrEqual(3); // U+4F9D, U+7136, U+5B50
    expect(result.findings.every((f) => /^U\+[0-9A-F]{4}$/.test(f.codePoint))).toBe(true);
    expect(result.findings.some((f) => f.id === "RUFU-FIX1" && f.codePoint === "U+4F9D")).toBe(true);
    expect(result.findings.some((f) => f.id === "RUFU-FIX1" && f.field === "steering" && f.codePoint === "U+7136")).toBe(true);
    // No offending character ever leaves the module as a raw glyph.
    expect(JSON.stringify(result)).not.toMatch(/[\u4E00-\u9FFF\u0400-\u04FF]/);
  });

  it("an empty tree yields zeros", async () => {
    const emptyReaders: StoredTextCensusReaders = {
      readFile: async () => null,
      listDir: async () => [],
    };
    const result = await censusStoredText({ rootDir: "/virtual/empty" }, emptyReaders);
    expect(result.scanned).toBe(0);
    expect(result.cardsWithFindings).toBe(0);
    expect(result.distinctCodePoints).toBe(0);
    expect(result.findings).toHaveLength(0);
    expect(result.byField).toEqual({});
  });

  it("allowlisted i18n content yields zero findings for that source", async () => {
    const result = await censusStoredText(
      {
        rootDir: "/virtual/root",
        allowlist: [
          { pattern: "MEMORY.md", reason: "Fixture: translated template mirror carries native-language content by design" },
        ],
      },
      fixtureReaders(),
    );
    expect(result.byField.memory ?? 0).toBe(0);
    // The card findings are untouched by the memory-file allowlist entry.
    expect(result.cardsWithFindings).toBe(1);
  });

  it("tasksOnly and memoryOnly scope the scan", async () => {
    const tasksOnly = await censusStoredText({ rootDir: "/virtual/root", tasksOnly: true }, fixtureReaders());
    expect(tasksOnly.byField.memory ?? 0).toBe(0);
    expect(tasksOnly.scanned).toBe(2);

    const memoryOnly = await censusStoredText({ rootDir: "/virtual/root", memoryOnly: true }, fixtureReaders());
    expect(memoryOnly.cardsWithFindings).toBe(0); // memory files are not cards
    expect(memoryOnly.scanned).toBe(2); // MEMORY.md + agent MEMORY.md (the ARCHIVE name is a read miss, counted in unreadable)
    expect(memoryOnly.unreadable).toBe(1);
  });

  it("the report cap bounds the list, never the aggregate counts", async () => {
    const result = await censusStoredText({ rootDir: "/virtual/root", maxFindings: 2 }, fixtureReaders());
    expect(result.findings.length).toBeLessThanOrEqual(2);
    expect(result.truncated).toBe(true);
    // Aggregate counts stay complete even when the list is capped.
    expect(result.distinctCodePoints).toBeGreaterThanOrEqual(3);
    expect(CENSUS_MAX_REPORTED_FINDINGS).toBe(500);
  });
});