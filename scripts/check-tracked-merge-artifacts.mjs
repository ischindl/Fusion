#!/usr/bin/env node
// Runtime: plain Node (node scripts/check-tracked-merge-artifacts.mjs), the invocation contract
// for every gate validator. Imported by scripts/__tests__/check-tracked-merge-artifacts.test.mjs,
// so it must stay importable without executing main().
/*
FNXC:RepoHygiene 2026-12-11-17:34 (RUFU-1002):
Merge leftovers must never be tracked. Measured vector: ea1072339c "fix(sync): post-merge
integration repairs" committed two stale `.orig` copies of a live dashboard component and its
test (TaskContextMenu.tsx.orig, 30,885 bytes; TaskContextMenu.test.tsx.orig, 23,203 bytes),
both diverged from their live counterparts (215 and 315 diff lines) and later removed by
0017a0738d and 700c638660. The three merger staging sites run bare `git add -A`
(packages/engine/src/merger.ts), so a sync or conflict-resolution session can commit whatever
such staging left behind; `.gitignore` now refuses `*.orig` and `*.rej`, but an ignore rule
does not un-track a path that is already in the index, and `filterStagedGitignoredPaths`
deliberately skips tracked files. This validator is the index-side half of the same guard: any
tracked path ending in `.orig` or `.rej` (case-insensitive) hard-fails the blocking static gate
with the `git rm <path>` remedy printed.

Why a tracked leftover is a gate problem, not just litter: this repository decides gates from
token censuses over tracked files (RUFU-546's `is*ColumnRole(` call-count gate is the live
instance), so a hit inside a dead diverged copy is counted together with hits in live code.
There is deliberately no allowlist marker: a tracked `.orig`/`.rej` has no legitimate use, and
an escape hatch that is never exercised is untested surface.

Enumeration is the whole tracked file set from the repository root (`git ls-files -z`, NUL-safe
and quotePath-off, same shape as check-nonlatin-tracked-text.mjs) because a leftover can land
anywhere. The git read fails closed: a failing `git ls-files` produces a distinct first line and
a non-zero exit, never a silent pass and never a stack trace.
*/
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// End-anchored and case-insensitive: `Scratch.orig.ts` is a live name and must pass, while
// `Foo.tsx.orig`, `Foo.patch.rej` and `Foo.ORIG` are leftovers and must not.
const MERGE_ARTIFACT_PATTERN = /\.(orig|rej)$/i;

/**
 * Pure scanner: return every repo-relative path that is a merge leftover.
 *
 * @param {string[]} paths
 * @returns {string[]}
 */
export function scanTrackedPaths(paths) {
  return paths.filter((path) => MERGE_ARTIFACT_PATTERN.test(path));
}

/**
 * NUL-safe tracked-file enumeration from the repository root (worktree-safe, quotePath off).
 *
 * @returns {string[]}
 */
export function listTrackedPaths() {
  const result = spawnSync("git", ["-c", "core.quotePath=false", "ls-files", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || "git ls-files failed");
  }
  return result.stdout.split("\0").filter(Boolean);
}

/**
 * Format the failure message: one line per offending path plus the remedy.
 *
 * @param {string[]} violations
 * @returns {string}
 */
export function formatViolations(violations) {
  const lines = violations.map((path) => `  ${path}`);
  return [
    "[check-tracked-merge-artifacts] tracked merge leftover(s) found:",
    ...lines,
    "A tracked .orig/.rej file is a stale merge copy: token censuses over tracked files count",
    "its hits together with live code. Remove it with `git rm <path>` (never --cached while",
    "the bytes are still on disk: *.orig/*.rej are now ignored, so a cached-only removal would",
    "leave the dead copy invisible on disk).",
  ].join("\n");
}

/**
 * Validator entry point. Returns the process exit code.
 *
 * @param {{ listPaths?: () => string[] }} [options]
 * @returns {number}
 */
export function main({ listPaths = listTrackedPaths } = {}) {
  let paths;
  try {
    paths = listPaths();
  } catch (error) {
    // Fail closed: a git read that cannot answer is a refusal, not a clean pass.
    console.error(
      `[check-tracked-merge-artifacts] cannot enumerate tracked files: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  const violations = scanTrackedPaths(paths);
  if (violations.length === 0) {
    console.log("[check-tracked-merge-artifacts] ok: no tracked .orig/.rej merge leftovers");
    return 0;
  }
  console.error(formatViolations(violations));
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}