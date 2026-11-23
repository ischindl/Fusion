/*
FNXC:FileScopeSharedReader 2026-11-23-11:48 (RUFU-960):
Structural ratchet for the merger's File Scope reader.

`extractFileScope` in `src/merge/merger-file-scope.ts` used to own its own `## File Scope` line rule,
and that rule disagreed with the store parser's: measured 2026-11-11T16:52Z on branch
`fusion/rufu-600` at tip `5fe30b779b`, a bullet annotated with a dash yielded zero patterns there while
the store seam yielded its path. RUFU-960 deleted the private rule and delegated to the shared core
harvest, the same function `store.parseFileScopeFromPrompt` returns.

Behavioral parity is pinned in `merger-diff-scope.test.ts`. This file guards the STRUCTURE, because a
re-added private rule can look right on the fixtures while drifting on some shape nobody typed into a
test, which is exactly how the drift repaired here was found: a review note on RUFU-494, not a failing
test. It asserts code constructs only, never comment text, per the standing rule that a test may never
assert that a comment exists.

This suite sits beside the behavior tests instead of inside `merger-diff-scope.test.ts` because that
file mocks `node:fs` and this ratchet must read the real source from disk.
*/
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const READER_SOURCE = resolve(import.meta.dirname, "../merge/merger-file-scope.ts");

/** Strip block and line comments the way `legacy-tombstones.test.ts` does, so an explanatory note is never read as a live reference. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const code = stripComments(readFileSync(READER_SOURCE, "utf8"));

/** The reader's own body, so a rule elsewhere in the module cannot satisfy or break these assertions. */
function readerBody(): string {
  const start = code.indexOf("export function extractFileScope(");
  expect(start, "extractFileScope must stay exported for merger.ts and its test importers").toBeGreaterThan(-1);
  const open = code.indexOf("{", start);
  const close = code.indexOf("\n}", open);
  expect(close).toBeGreaterThan(open);
  return code.slice(open + 1, close).trim();
}

describe("merger File Scope reader is a delegation, not a rule", () => {
  it("owns exactly one statement: the call into the shared core harvest", () => {
    expect(readerBody().replace(/\s+/g, " ")).toBe("return extractEffectiveWriteScopeFromPrompt(promptContent);");
  });

  it("keeps the exported name and signature its two production consumers and the re-export depend on", () => {
    expect(code).toMatch(/export function extractFileScope\(promptContent: string\): string\[\]/);
  });

  it("carries no File Scope bullet-line regex anywhere in the module", () => {
    // The rule deleted here was /^-\s+`?([^`\s]+)`?\s*(?:\(.*\))?\s*$/. A bullet-plus-backtick line
    // regex is the fingerprint of a second harvest, whatever syntax a future author picks.
    expect(code).not.toMatch(/\/\^-\s/);
    expect(code).not.toContain("[^`\\s]");
  });

  it("does not locate the section itself, which is the shared seam's job", () => {
    // A heading test must name the heading inside a pattern; the only legitimate "File Scope" text
    // left in this module is the operator-facing violation message.
    expect(code).not.toMatch(/\/[^/\n]*File\s+Scope/);
    expect(code).not.toMatch(/#{1,2}\\s\+?\s*File/);
  });
});
