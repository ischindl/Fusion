import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TASK_ID_TOKEN_PROSE_SOURCE, TASK_ID_TOKEN_SOURCE } from "../execution/branch-conflicts.js";
import { TASK_ID_TOKEN_PROSE_SOURCE as CORE_PROSE, TASK_ID_TOKEN_SOURCE as CORE_TOKEN } from "@fusion/core";

/*
FNXC:TaskIdGrammar 2026-11-18-05:58 (RUFU-730):
RUFU-352 built this grammar in the engine; RUFU-730 moved the definition into `@fusion/core` because core
may not import the engine, and three core parsers were still `FN-\d+`-only as a result. This file is the
ratchet that keeps the move from silently reversing into a fork: the engine must RE-EXPORT core's values
(by identity, not by an equal snapshot) and core must never reach back up into the engine for them.
*/
// Resolved against the repository root, not this test's directory: these are `@fusion/core` sources.
const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const CORE_FILES_FORBIDDEN_FROM_ENGINE = [
  "packages/core/src/tasks/task-id-token.ts",
  "packages/core/src/merge/no-op-completion-marker.ts",
  "packages/core/src/duplicates/explicit-duplicate-marker.ts",
  "packages/core/src/task-store/errors.ts",
  "packages/core/src/tasks/task-title-id-drift.ts",
];

describe("task-id grammar has exactly one dictionary", () => {
  it("the engine re-exports core's token rather than restating it", () => {
    // `toBe` is identity over primitive strings: a re-declared literal with the same text would still
    // pass, which is why the source scans below exist. Together they make a fork impossible.
    expect(TASK_ID_TOKEN_SOURCE).toBe(CORE_TOKEN);
    expect(TASK_ID_TOKEN_PROSE_SOURCE).toBe(CORE_PROSE);
  });

  it("branch-conflicts.ts declares no grammar literal of its own", () => {
    const source = readFileSync(fileURLToPath(new URL("../execution/branch-conflicts.ts", import.meta.url)), "utf8");
    // A re-introduced `[A-Z][A-Z0-9]*-\d+` in this file is the second source of truth this card removes.
    expect(source).not.toMatch(/\[A-Z\]\[A-Z0-9\]\*-/);
    expect(source).toMatch(/from "@fusion\/core"/);
  });

  it.each(CORE_FILES_FORBIDDEN_FROM_ENGINE)("%s never imports the engine", async (relative) => {
    const source = readFileSync(join(REPO_ROOT, relative), "utf8");
    // `@fusion/core` may not import `@fusion/engine` (circularity + statically-analyzable import rule),
    // which is the whole reason the dictionary lives in core and the engine re-exports it.
    expect(source).not.toMatch(/@fusion\/engine/);
  });

  it("the anchored composition agrees with task-id-integrity's canonical grammar", () => {
    // `task-id-integrity.ts` owns a capture-group pattern its detection code indexes into, so it stays a
    // separate literal. The shared token must still decide the same set of ids, or minting and parsing
    // disagree about which strings name a card. The table below states that pattern's MEASURED verdicts
    // rather than copying its source, because a second grammar literal is what this card forbids.
    const expected: Array<[string, boolean]> = [
      ["FN-1", true],
      ["RUFU-517", true],
      ["SANE4-42", true],
      ["x", false],
      ["A1-2-3", false],
    ];
    const anchored = new RegExp(`^${TASK_ID_TOKEN_SOURCE}$`, "i");
    for (const [id, verdict] of expected) {
      expect([id, anchored.test(id)]).toEqual([id, verdict]);
    }
    expect(anchored.test("fn-1")).toBe(true);
  });
});

/*
FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104):
This ratchet exists because RUFU-730's pin did not catch the defect it now prevents. That file read
`branch-conflicts.ts` plus core's own files — a list, not a scan — so two engine sites that READ COMMITS
kept a private `FN-\d+` grammar and stayed green while silently attributing nothing on every board whose
`settings.taskPrefix` is not `FN`. A pin that names its own files cannot discover an unnamed file; this
one sweeps production sources instead.

Three shape decisions carry the design:

1. The scan STRIPS COMMENTS BEFORE MATCHING. A comment that documents a narrow grammar is not a site that
   USES one, and three engine files (`self-healing.ts`, `healing/self-healing-constants.ts`,
   `merge/merger-orphan-rehome.ts`) carry exactly that documentation. Counting them would force allowlist
   entries for prose, and an entry the live scan never hits is the failure mode in point 3.
2. The roots stop at `packages/{engine,dashboard,cli}/src`. `core/src/ai/ai-summarize.ts`,
   `core/src/tasks/file-scope-classification.ts` and `dashboard/app/utils/taskTitleDerivation.ts` hold
   production `FN`-only readings that are assistant-prose/title or path-shape HEURISTICS rather than
   commit attribution; folding them in would need reasoned entries for work that is not this invariant.
   They are follow-ups, not drive-by exemptions.
3. The allowlist is a RECORD OF THE LIVE MEASUREMENT, not a remembered list. Both directions are asserted
   against the SAME detector call this test makes, so a fix can never leave a stale exemption behind (an
   entry nothing hits fails) and an exemption can never hide a real hit (an unlisted hit fails). Seeding
   from a remembered list is what would make one direction false on the day it ships.
*/

const FN_GRAMMAR_LITERALE_RE = /(?:\[Ff\]\[Nn\]|[Ff][Nn])-\s*(?:\\d|\[)/;

const PRODUCTION_SCAN_ROOTS = ["packages/engine/src", "packages/dashboard/src", "packages/cli/src"];

/*
Reasoned exemptions, seeded from the executor's live comment-stripped census of the delivered tree and
asserted below to equal that census exactly. Every entry names the authority it protects and the test that
pins it. A file whose only `FN` digit-class text sits in a comment is NOT here, because after stripping,
the detector reports nothing for it and an unused entry fails this file.
*/
const ALLOWED_FN_ONLY_GRAMMAR_SITES: Record<string, string> = {
  "packages/engine/src/execution/branch-conflicts.ts":
    "deriveTaskIdFromFusionBranch feeds a git branch deletion; deliberately narrow by RUFU-352's destructive-lane ruling, pinned by task-id-grammar-destructive-narrow.test.ts",
  "packages/engine/src/worktree/worktree-acquisition.ts":
    "isForeignTaskPinnedBranch reclaims a pinned checkout and may remove a worktree; destructive-lane, pinned by worktree-acquisition-pinned.test.ts",
  "packages/engine/src/healing/self-healing-path-utils.ts":
    "extractTaskIdFromTempMergeDir / isTaskNotFoundError select the 10-minute reap floor and a scratch-tree removal; destructive-lane, reviewed and kept narrow by RUFU-730",
  "packages/dashboard/src/github-tracking.ts":
    "Masks dashboard task URLs into prose for GitHub issue bodies - a URL shape, not commit attribution; generalizing it is outside this invariant",
};

function collectProductionSources(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectProductionSources(full, out);
      continue;
    }
    // A colocated test may keep pre-fix literals as fixtures; it is not production source.
    if (entry.endsWith(".test.ts") || entry.endsWith(".test.tsx")) continue;
    if (entry.endsWith(".ts") || entry.endsWith(".tsx")) out.push(full);
  }
}

/**
 * Strips block and line comments the way `legacy-tombstones.test.ts` does, with one deliberate change:
 * each removed comment keeps its own NEWLINES. The precedent substitutes a single space, which is fine
 * for its whole-file `includes` check but collapses a multi-line block comment into one line, so stripped
 * line i stops corresponding to raw line i. This ratchet reports `file:line`, and measured on this tree
 * the non-line-preserving form misattributed hits (it reported a bare `}` as a violation and filed
 * site 2's real regex line as comment-only). Line alignment is what makes the CODE/COMMENT census that
 * seeds the allowlist above trustworthy at all.
 */
function stripCommentsPreservingLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

/** One live scan; the allowlist equality and the violation list both read this same result. */
function scanForHardcodedFnGrammars(): Array<{ relative: string; line: number; text: string }> {
  const files: string[] = [];
  for (const root of PRODUCTION_SCAN_ROOTS) collectProductionSources(join(REPO_ROOT, root), files);
  const hits: Array<{ relative: string; line: number; text: string }> = [];
  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const codeLines = stripCommentsPreservingLines(raw).split("\n");
    const rawLines = raw.split("\n");
    for (let i = 0; i < codeLines.length; i++) {
      if (FN_GRAMMAR_LITERALE_RE.test(codeLines[i])) {
        // `relative`, not `slice(REPO_ROOT.length + 1)`: REPO_ROOT carries a trailing separator, so a
        // fixed-length slice drops one character of every reported path (measured: `ackages/engine/...`).
        hits.push({ relative: relative(REPO_ROOT, file), line: i + 1, text: (rawLines[i] ?? "").trim() });
      }
    }
  }
  return hits;
}

describe("no production source hardcodes an FN-only task-id grammar (RUFU-1104)", () => {
  const scannedFiles: string[] = [];
  for (const root of PRODUCTION_SCAN_ROOTS) collectProductionSources(join(REPO_ROOT, root), scannedFiles);
  const hits = scanForHardcodedFnGrammars();
  const hitFiles = new Set(hits.map((hit) => hit.relative));

  it("scans a non-trivial production source set (guards against a silently empty sweep)", () => {
    /*
    FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104):
    MEASURED 1204 production files on the delivered tree (engine+dashboard+cli src, tests excluded).
    The floor is 1000 rather than the legacy-tombstones precedent's 200 because a scan that quietly lost
    two of its three roots would still clear 200 and report a clean product while reading almost nothing.
    A vacuous sweep is the failure this whole ratchet exists to avoid — RUFU-730's named-file pin was
    vacuous against exactly the two files that were broken.
    */
    expect(scannedFiles.length).toBeGreaterThan(1000);
  });

  it("every live hit is allowlisted", () => {
    const violations = hits
      .filter((hit) => !(hit.relative in ALLOWED_FN_ONLY_GRAMMAR_SITES))
      .map((hit) => `${hit.relative}:${hit.line}  ${hit.text}`);
    expect(`${violations.length} violation(s) over ${scannedFiles.length} scanned files: ${violations.join(" | ")}`).
      toBe(`0 violation(s) over ${scannedFiles.length} scanned files: `);
  });

  it("every allowlist entry is still hit by the live scan (no stale exemption)", () => {
    // A file generalized by a later task must have its entry deleted, or the exemption silently
    // pre-authorizes the next hardcoded grammar written in that file.
    const unused = Object.keys(ALLOWED_FN_ONLY_GRAMMAR_SITES).filter((relative) => !hitFiles.has(relative));
    expect(`${unused.length} unused exemption(s) over ${scannedFiles.length} scanned files: ${unused.join(" | ")}`).
      toBe(`0 unused exemption(s) over ${scannedFiles.length} scanned files: `);
  });

  it("both generalized commit-reading sites compose the dictionary through core's leaf", () => {
    for (const relative of [
      "packages/engine/src/merge/merger-owned-landed.ts",
      "packages/engine/src/executor/reconcile-steps-from-git-history.ts",
    ]) {
      const source = readFileSync(join(REPO_ROOT, relative), "utf8");
      expect(source).toContain("TASK_ID_TOKEN_SOURCE");
      // The leaf, never the barrel: the barrel is measured (branch-attribution.ts:3-17) to turn a
      // merge-gate test red by dragging core's module initialisation into the merge lane's graph.
      expect(source).toMatch(/from "@fusion\/core\/task-id-token"/);
      expect(relative in ALLOWED_FN_ONLY_GRAMMAR_SITES).toBe(false);
    }
  });

  /*
  Proves the detector is neither vacuous nor over-eager. The two pre-fix production literals are quoted
  here as fixtures — a test file is outside the scan, so a fixed site's own history can be named without
  re-tripping the ratchet.
  */
  it.each([
    { text: 'const subjectTokenMatch = subject.match(/\\((FN-[^)]+)\\)/i);', expectHit: true, why: "site 1's pre-fix literal" },
    { text: 'const stepCommitRegex = /^(?:feat|chore|fix)\\([Ff][Nn]-\\d+\\)(?:!)?:\\s*complete\\s+step\\s+(\\d+)/i;', expectHit: true, why: "site 2's pre-fix literal, char-class spelling" },
    { text: "const re = /fn-\\d+/i;", expectHit: true, why: "lower-case spelling" },
    { text: "const re = /FN-[0-9]/i;", expectHit: true, why: "bracket digit class" },
    { text: "const example = 'feat(FN-1234): complete Step 2';", expectHit: false, why: "a prompt/example literal: a digit is not a digit CLASS" },
    { text: "// see feat(FN-2978): complete Step N", expectHit: false, why: "prose naming one commit is not a grammar" },
    { text: 'import { TASK_ID_TOKEN_SOURCE } from "@fusion/core/task-id-token";', expectHit: false, why: "composing the dictionary is the desired shape" },
  ])("detector $expectHit $why", ({ text, expectHit }) => {
    expect(FN_GRAMMAR_LITERALE_RE.test(text)).toBe(expectHit);
  });
});
