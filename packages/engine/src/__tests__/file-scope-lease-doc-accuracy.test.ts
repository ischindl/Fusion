import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/*
FNXC:FileScopeLeaseHonesty 2026-12-10-16:49:
RUFU-832 shipped a correct behavior change (a review-lane card releases its file-scope lease) but documented
its safety property with a merge-door guard identifier that has never existed in this tree: zero definitions,
zero call sites, and the single grep hit was the claiming sentence in `docs/architecture.md` itself. The
sentence promised that a landing would be REFUSED when an overlapping peer still held unmerged commits. No
shipped gate has ever done that. The real map: `enforceAiMergeSquashGates` re-proves the LANDING card's own
declared File Scope at squash time (`FileScopeViolationError`), `detectMergeOverlap` compares against
already-landed commits and resolves overlap by side preference inside the inert legacy `aiMergeTask` body,
and the only serialization against an unmerged peer was the dispatch-time lease family. RUFU-1147 rewrote the
passage; this guard is the missing scan so the false claim cannot be written back.

It runs BOTH directions, modeled on `worktree-doc-accuracy.test.ts`:
1. a re-introduction scan (the phantom identifier may live in exactly one shipped file: this one, as the scan
   constant), and
2. a rot scan (every guard symbol the corrected passage names must resolve to a real declaration, the anchor
   phrase must survive in the passage, and the removed claim's phrasing must not return).

Why the markdown scan carries NO file allowlist: after the correction nothing in shipped prose names the
identifier — including this card's own FNXC notes, which describe the defect without reproducing it. The
precedent needed an allowlist only because a separate history doc must keep naming its dead symbols; this
card has no such doc, so an allowlist would be pure over-clearing. The corrected prose and the architecture
note therefore must stay at zero markdown hits, and this test fails if any of them starts spelling it.

Why this sits in the non-blocking `engine-default` tier and not the `engine-core` allow-list: it is a
doc-accuracy guard over repository text, not merge-gate material; tests never graduate into the gate by
default (AGENTS.md gate admission). It is not added to `packages/engine/vitest.config.ts`.

Assertion boundary (the precedent's scope note, respected): it asserts observable text and symbol surface
only — no test here asserts that an `FNXC:` comment exists, and NOTHING here reads
`packages/engine/src/scheduler.ts`: the scheduler half of the correction is a source comment, proven by diff
review and the delivered text recorded in RUFU-1147's `docs` task document, never by a `toContain` on comment
prose. Doc prose is in scope because a doc claim about code IS the observable surface of a
documentation-accuracy defect, and it is checked against the code construct it describes.
*/

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

/** The phantom merge-door identifier RUFU-832's delivery cited. This constant is its only allowed home. */
const PHANTOM_GUARD = "assertNoUnmergedScopeOverlap";

/** The doc whose `#### Review-lane lease release (RUFU-832)` passage was corrected. */
const ARCHITECTURE_DOC = "docs/architecture.md";

/** The corrected passage's residual-risk anchor, verbatim. */
const ANCHOR_PHRASE = "resolved by side preference, never by refusal";

/** Phrasing of the removed false claim (recorded at Step 1 of RUFU-1147); none may return. */
const REMOVED_CLAIM_PHRASINGS = [
  "What actually protects the base branch at that point is the merge door",
  "refuses to land a branch whose concrete scope overlaps a peer with unmerged commits",
];

/**
 * Guard symbols the corrected passage names, each with the repo-relative file that must carry its EXPORT
 * declaration. The list is explicit and hand-declared: this test deliberately does NOT scan every
 * backticked token in the section, because that section independently names barrel-pattern constructs that
 * do not exist on this tree (a separate pre-existing defect with its own owner).
 */
const EXPORTED_GUARD_SYMBOLS: ReadonlyArray<{ symbol: string; file: string }> = [
  { symbol: "enforceAiMergeSquashGates", file: "packages/engine/src/merge/merger-ai-squash-gates.ts" },
  { symbol: "enforceSquashFileScopeInvariant", file: "packages/engine/src/merge/merger-file-scope.ts" },
  { symbol: "FileScopeViolationError", file: "packages/engine/src/merge/merger-file-scope.ts" },
  { symbol: "detectMergeOverlap", file: "packages/engine/src/merge/merger-overlap-guard.ts" },
  { symbol: "getRecentMainTouchedFiles", file: "packages/engine/src/merge/merger-overlap-guard.ts" },
  { symbol: "restoreBranchWinsFiles", file: "packages/engine/src/merge/merger-overlap-guard.ts" },
  { symbol: "classifyFileScopeLease", file: "packages/engine/src/scheduler.ts" },
  { symbol: "blockOuterDispatchWhenFileScopeLeaseHeld", file: "packages/engine/src/executor/file-scope-lease-dispatch-gate.ts" },
  { symbol: "synchronizeOverlapWaitBeforeExecution", file: "packages/engine/src/executor/overlap-resume-gate.ts" },
];

/**
 * Guard constructs the passage names that are DECLARED but not exported: `preferBranchOnOverlapFiles` is a
 * local `const` inside the inert `aiMergeTask` body. The honest assertion for a non-exported symbol is its
 * declared code construct, not an export.
 */
const DECLARED_GUARD_CONSTRUCTS: ReadonlyArray<{ symbol: string; file: string; declaration: RegExp }> = [
  {
    symbol: "preferBranchOnOverlapFiles",
    file: "packages/engine/src/merger.ts",
    declaration: /const preferBranchOnOverlapFiles\b/,
  },
];

function read(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

/** Walk a tree for scannable files, skipping installed/built output like the precedent does. */
function collectFiles(dir: string, extensions: string[], out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectFiles(full, extensions, out);
      continue;
    }
    if (extensions.some((ext) => entry.endsWith(ext))) out.push(full);
  }
}

/**
 * Mirror of the precedent's comment stripper (kept local rather than imported from another test file).
 * Explanatory notes may recount a deleted symbol; executable code may not reference it.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

/** Every markdown file under one repo-relative directory, as repo-relative paths. */
function collectMarkdown(dir: string): string[] {
  const out: string[] = [];
  collectFiles(join(REPO_ROOT, dir), [".md"], out);
  return out.map((file) => relative(REPO_ROOT, file).split(sep).join("/"));
}

/** Every code-carrying file under one repo-relative root, as repo-relative paths. */
function collectCode(dir: string): string[] {
  const out: string[] = [];
  collectFiles(join(REPO_ROOT, dir), [".ts", ".tsx", ".mjs", ".cjs", ".js"], out);
  return out.map((file) => relative(REPO_ROOT, file).split(sep).join("/"));
}

/** Markdown files under one repo-relative directory whose text contains `needle`. */
function markdownHits(dir: string, needle: string): string[] {
  return collectMarkdown(dir).filter((rel) => read(rel).includes(needle)).sort();
}

/**
 * Code-carrying files under one repo-relative root whose comment-stripped text contains `needle`.
 * EXEMPTION: exactly this guard's own file, by resolved path — a scan has to name its subject, and the
 * alternative (exempting a whole directory) is what let the original defect survive. No other exemption.
 */
const SELF = fileURLToPath(import.meta.url);

function codeHits(root: string, needle: string): string[] {
  return collectCode(root)
    .filter((rel) => resolve(join(REPO_ROOT, rel)) !== SELF)
    .filter((rel) => stripComments(read(rel)).includes(needle))
    .sort();
}

/**
 * Slice the corrected `#### ` passage out by heading, up to the next heading of any level. The precedent's
 * `/^## /m` slice would swallow the following sections; this one stops at `## `, `### ` or `#### `.
 */
function markdownSection(markdown: string, heading: string): string {
  const start = markdown.indexOf(heading);
  if (start === -1) return "";
  const rest = markdown.slice(start + heading.length);
  const next = rest.search(/^#{2,4} /m);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("file-scope lease doc accuracy (RUFU-1147)", () => {
  describe("re-introduction scan (no allowlist; a hit anywhere but this file fails)", () => {
    it("the phantom guard identifier appears in no markdown file under docs/", () => {
      expect(markdownHits("docs", PHANTOM_GUARD)).toEqual([]);
    });

    it("the phantom guard identifier appears in no markdown file under .changeset/", () => {
      expect(markdownHits(".changeset", PHANTOM_GUARD)).toEqual([]);
    });

    it("the phantom guard identifier appears in no comment-stripped code file under packages/, scripts/, plugins/", () => {
      for (const root of ["packages", "scripts", "plugins"]) {
        expect(codeHits(root, PHANTOM_GUARD), `phantom identifier found in code under ${root}/`).toEqual([]);
      }
    });

    it("the scanned corpus is non-empty in both directions (no false all-clear over an empty walk)", () => {
      // Non-vacuity: if the walk collects nothing, an empty result above proves nothing.
      const markdownCount =
        collectMarkdown("docs").length + collectMarkdown(".changeset").length;
      expect(markdownCount).toBeGreaterThan(0);
      const codeCount =
        collectCode("packages").length + collectCode("scripts").length + collectCode("plugins").length;
      expect(codeCount).toBeGreaterThan(0);
    });
  });

  describe("rot scan over the declared symbol list only", () => {
    const section = markdownSection(read(ARCHITECTURE_DOC), "#### Review-lane lease release (RUFU-832)");

    it("the corrected passage exists in docs/architecture.md", () => {
      expect(section.length, "heading '#### Review-lane lease release (RUFU-832)' not found").toBeGreaterThan(0);
    });

    it.each(EXPORTED_GUARD_SYMBOLS)(
      "$symbol resolves to a real export declaration in $file",
      ({ symbol, file }) => {
        const source = read(file);
        const exported = new RegExp(
          `export (?:async )?(?:function|class|const|interface|type) ${symbol}\\b`,
        );
        expect(exported.test(source), `${symbol} is not exported by ${file}`).toBe(true);
      },
    );

    it.each(DECLARED_GUARD_CONSTRUCTS)(
      "$symbol is declared as a code construct in $file",
      ({ symbol, file, declaration }) => {
        expect(declaration.test(read(file)), `${symbol} declaration not found in ${file}`).toBe(true);
      },
    );

    it("the corrected passage names every declared guard symbol", () => {
      const missing = [...EXPORTED_GUARD_SYMBOLS, ...DECLARED_GUARD_CONSTRUCTS]
        .map(({ symbol }) => symbol)
        .filter((symbol) => !section.includes(symbol));
      expect(missing, `symbols named by the guard list but absent from the passage: ${missing.join(", ")}`).toEqual([]);
    });

    it("the corrected passage carries the residual-risk anchor phrase verbatim", () => {
      expect(section, `anchor phrase '${ANCHOR_PHRASE}' missing from the corrected passage`).toContain(ANCHOR_PHRASE);
    });

    it("docs/architecture.md carries none of the removed claim's phrasing", () => {
      const text = read(ARCHITECTURE_DOC);
      for (const phrasing of REMOVED_CLAIM_PHRASINGS) {
        expect(text, `removed claim phrasing returned: '${phrasing}'`).not.toContain(phrasing);
      }
    });
  });
});