#!/usr/bin/env node
// Runtime: node:test + node:assert/strict, runs under `pnpm test:scripts`. No vitest, no PostgreSQL.
/*
FNXC:RepoHygiene 2026-12-11-17:34 (RUFU-1002):
Suite for scripts/check-tracked-merge-artifacts.mjs. The guard's value is exactly inverse to its
visibility: with zero violations it prints one `ok` line, so the tests must prove it was ever red
(a tracked .orig, .rej, or uppercase .ORIG), that it fails closed on an unreadable git read, that
the match is end-anchored (live names like origin-helper.ts and Scratch.orig.ts pass), and that
the real repository is clean today - which is what makes a re-added leftover red.

Deliberately NOT asserted here: the verify-fast.test.mjs PRETEST_CHECKS/STATIC_STEP_IDS mirror.
This validator is gate-chain-only (following the check-inert-sync-lane-conversions precedent), so
that mirror stays byte-identical and belongs to validators that are in pretest.
*/
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import {
  scanTrackedPaths,
  listTrackedPaths,
  formatViolations,
  main,
} from "../check-tracked-merge-artifacts.mjs";
import { readStaticGateChecks } from "../run-static-gate-checks.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("scanTrackedPaths refuses a tracked .orig", () => {
  assert.deepEqual(
    scanTrackedPaths([
      "packages/dashboard/app/components/TaskContextMenu.tsx.orig",
      "packages/dashboard/app/components/TaskContextMenu.tsx",
    ]),
    ["packages/dashboard/app/components/TaskContextMenu.tsx.orig"],
  );
});

test("scanTrackedPaths refuses a tracked .rej", () => {
  assert.deepEqual(
    scanTrackedPaths(["docs/plan.md.rej", "docs/plan.md"]),
    ["docs/plan.md.rej"],
  );
});

test("scanTrackedPaths refuses an uppercase .ORIG", () => {
  assert.deepEqual(
    scanTrackedPaths(["packages/dashboard/app/STALE.ORIG", "packages/dashboard/app/live.tsx"]),
    ["packages/dashboard/app/STALE.ORIG"],
  );
});

test("scanTrackedPaths passes live extensions and end-anchor false-positive controls", () => {
  assert.deepEqual(
    scanTrackedPaths([
      "packages/dashboard/app/components/TaskContextMenu.tsx",
      "packages/core/src/index.ts",
      "scripts/check-tracked-merge-artifacts.mjs",
      // False-positive controls: the suffix is END-anchored, so a name that merely CONTAINS
      // the leftover token is live code and must pass.
      "packages/core/src/origin-helper.ts",
      "packages/dashboard/app/orig-notes.md",
      "packages/dashboard/app/Scratch.orig.ts",
    ]),
    [],
  );
});

test("formatViolations names every offending path and the git rm remedy", () => {
  const message = formatViolations([
    "packages/dashboard/app/components/TaskContextMenu.tsx.orig",
    "docs/plan.md.rej",
  ]);
  assert.match(message, /TaskContextMenu\.tsx\.orig/);
  assert.match(message, /docs\/plan\.md\.rej/);
  assert.match(message, /git rm <path>/);
});

test("main returns 1 for an injected violation list", () => {
  const code = main({ listPaths: () => ["packages/dashboard/app/Stale.tsx.orig"] });
  assert.equal(code, 1);
});

test("main returns 0 for a clean injected list", () => {
  const code = main({ listPaths: () => ["packages/dashboard/app/components/TaskContextMenu.tsx"] });
  assert.equal(code, 0);
});

test("main fails closed when the injected list provider throws", () => {
  const code = main({
    listPaths: () => {
      throw new Error("git ls-files failed");
    },
  });
  assert.equal(code, 1);
});

test("the real repository tracks no merge leftover", () => {
  const violations = scanTrackedPaths(listTrackedPaths());
  assert.deepEqual(
    violations,
    [],
    `tracked .orig/.rej merge leftovers found: ${violations.join(", ")}. Remove with git rm <path>.`,
  );
});

test("the blocking gate chain contains the validator exactly once and last", () => {
  const checks = readStaticGateChecks();
  const entry = "scripts/check-tracked-merge-artifacts.mjs";
  assert.equal(
    checks.filter((check) => check === entry).length,
    1,
    "scripts/check-tracked-merge-artifacts.mjs must appear exactly once in the blocking chain",
  );
  assert.equal(
    checks[checks.length - 1],
    entry,
    "scripts/check-tracked-merge-artifacts.mjs must be the LAST member of the contiguous blocking prefix",
  );
});

test("the gate inventory mirror matches the manifest tail", () => {
  const mirrorSource = readFileSync(
    resolve(repoRoot, "scripts/__tests__/run-static-gate-checks.test.mjs"),
    "utf8",
  );
  assert.match(
    mirrorSource,
    /check\("tracked-merge-artifacts"\)/,
    "run-static-gate-checks.test.mjs must mirror the validator as check(\"tracked-merge-artifacts\")",
  );
});

/*
FNXC:RepoHygiene 2026-12-11-17:34 (RUFU-1002):
Docs lockstep, copied from the check-bearer-token-sink.test.mjs precedent: a gate-only member
still owes a documentation row in docs/testing.md, so the suite fails when the paragraph is
removed. Asserted on the file content, never on comment prose inside source.
*/
test("docs/testing.md documents the validator", () => {
  const testingDoc = readFileSync(resolve(repoRoot, "docs/testing.md"), "utf8");
  assert.match(
    testingDoc,
    /scripts\/check-tracked-merge-artifacts\.mjs/,
    "docs/testing.md must document the guard",
  );
});