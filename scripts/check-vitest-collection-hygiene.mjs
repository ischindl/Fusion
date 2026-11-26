#!/usr/bin/env node
/*
FNXC:VitestCollectionScope 2026-11-21-03:40 (RUFU-618):
Vitest does not honor `.gitignore`, so without explicit excludes a repository-rooted collection
collects stale test copies from `.fusion/worktrees/**`, `.fusion/recovery/worktrees/**`,
`.worktrees/**`, `.tmp-fn-*`, and `.tmp-kb-*` — measured on main 2026-10-10: a symptom command
reported 23 failures that were all other cards' scratch copies while the real test passed. Agents
obeying the flaky-test ratchet would then quarantine tests for bugs that never existed.

This census is the static half of the collection-level invariant (the dynamic half is
scripts/__tests__/vitest-collection-excludes-fusion-tree.test.mjs). It enforces, read-only:
1. The shared constant source exists and carries the canonical scratch-tree globs.
2. Every `exclude:` property in EVERY vitest config in the repository (root, every package, every
   plugin) is governed by `withFusionTreeExcludes(...)` — either the wrapper call itself, or an
   object/array nested inside the wrapper's argument (the dashboard quality-shard map shape) —
   EXCEPT excludes under a `coverage:` container (coverage excludes filter report inputs, never
   test collection, and wrapping them would pollute collection semantics).
3. A config that wraps must import the helper.
4. Plugin configs are exempt from wrapping (their vitest roots are the plugin package, so a plugin
   run can never reach repository scratch trees) ONLY while none of them sets `test.root` or
   `test.dir`; a plugin that redirects its root could collect anywhere, so the exemption prints its
   premise and any root/dir property cancels it (the config then falls under rule 2).
Any new vitest config that bypasses the wrapper reddens this check where it previously produced
false reds on `main`.

FNXC:VitestCollectionScope 2026-11-24-04:25 (RUFU-618):
The census body is now `runCollectionHygieneCensus({ root })` instead of top-level side effects, so
scripts/__tests__/vitest-collection-hygiene.test.mjs can run the SAME decision code over temporary
fixture config trees. A guard whose only runnable form is "the whole real repository" cannot prove
it rejects a missing exclusion — the real tree only ever shows the defect while it exists. The CLI
keeps its previous exit contract: violations are always blocking (there is deliberately no lenient
mode to opt out of), and `--strict` is accepted as the explicit spelling of that default, matching
the other check-* validators' invocation shape.
*/
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { findPropertyOccurrences } from "./lib/vitest-config-parse.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONSTANTS_FILE = "packages/core/src/__test-utils__/vitest-collection-exclude.ts";
const WRAPPER = "withFusionTreeExcludes";
const REQUIRED_GLOBS = [
  "**/.fusion/**",
  "**/.fusion",
  "**/.worktrees/**",
  "**/.worktrees",
  "**/.tmp-fn-*/**",
  "**/.tmp-fn-*",
  "**/.tmp-kb-*/**",
  "**/.tmp-kb-*",
];
const SKIP_DIRS = new Set(["node_modules", ".git", ".fusion", ".worktrees", "dist", "coverage", ".gate-bundle", ".next", "build"]);

function collectConfigFiles(root, dir, out) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry) || entry.startsWith(".")) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectConfigFiles(root, full, out);
    else if (/^vitest[^/]*\.config\.[cm]?[jt]sx?$/.test(entry)) out.push(path.relative(root, full));
  }
  return out;
}

/**
 * Paths git reports as ignored (directories arrive with a trailing slash), relative to `root`.
 *
 * FNXC:VitestCollectionHygiene 2026-11-26-17:26 (RUFU-1232):
 * The census must describe the tree CI and a clean checkout actually contain. A generated, git-ignored
 * bundle tree is not that tree. Measured: `packages/desktop/deploy/` is ignored by `.gitignore:114` and
 * exists only in a checkout that built the desktop deploy artifacts, and its generated
 * `vitest.config.ts` carries `exclude: quarantinedDesktopTests` (a value identifier the static parser
 * cannot fold), so `pnpm test:gate` was RED on a developer machine and GREEN in CI and in a fresh worktree
 * (40 configs OK there vs 41 with 1 violation here). Same class as RUFU-618's phantom red: a verdict about
 * a path nothing real was ever tested in. Measured files are censused; an ignored file CANNOT be censused,
 * because tracked files are never ignored, so this filter can only ever remove a phantom - never hide a
 * config a build would ship.
 */
function listIgnoredRelativePaths(root) {
  try {
    const stdout = execFileSync(
      "git",
      ["-C", root, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout.split("\n").filter((line) => line.length > 0);
  } catch {
    return []; // not a git tree (fixture runs): census everything, as before
  }
}

function isIgnoredByGit(ignoredPrefixes, rel) {
  return ignoredPrefixes.some((prefix) => prefix.endsWith("/")
    ? rel.startsWith(prefix)
    : rel === prefix);
}

/**
 * Run every census rule over a tree. `root` defaults to the repository, but a fixture root is legal
 * and is what makes the guard's rejection path observable (see the FNXC note above).
 */
export function runCollectionHygieneCensus({ root = repoRoot } = {}) {
  const violations = [];
  const notes = [];

  // Rule 1 — shared constant source.
  if (!existsSync(path.join(root, CONSTANTS_FILE))) {
    violations.push(`${CONSTANTS_FILE}: shared exclusion constant is missing (RUFU-618 single source of truth)`);
  } else {
    const constantsSrc = readFileSync(path.join(root, CONSTANTS_FILE), "utf8");
    for (const glob of REQUIRED_GLOBS) {
      if (!constantsSrc.includes(`"${glob}"`)) {
        violations.push(`${CONSTANTS_FILE}: canonical glob "${glob}" is missing from FUSION_TEST_EXCLUDE_GLOBS`);
      }
    }
  }

  // Rules 2-4 — every vitest config in the tree.
  // Git-ignored paths are dropped before the census: an ignored generated bundle tree is invisible to CI and
  // to a clean checkout, so censusing it manufactures a local-only red (see the FNXC note above).
  const ignoredPrefixes = listIgnoredRelativePaths(root);
  let ignoredSkipped = 0;
  const configs = collectConfigFiles(root, root, []).filter((rel) => {
    if (!isIgnoredByGit(ignoredPrefixes, rel)) return true;
    ignoredSkipped += 1;
    return false;
  }).sort();
  let pluginExempt = 0;
  for (const rel of configs) {
    const src = readFileSync(path.join(root, rel), "utf8");
    const isPlugin = rel.startsWith(path.join("plugins", ""));
    const excludes = findPropertyOccurrences(src, "exclude");
    const rootProps = findPropertyOccurrences(src, "root").filter((p) => p.nearestTestOrCoverage === "test");
    const dirProps = findPropertyOccurrences(src, "dir").filter((p) => p.nearestTestOrCoverage === "test");

    if (isPlugin) {
      if (rootProps.length === 0 && dirProps.length === 0) {
        pluginExempt += 1;
        continue; // exempt: plugin-scoped vitest root cannot reach repository scratch trees
      }
      // Exemption premise cancelled: report the plugin as a violation rather than silently
      // requiring the wrapper the plugin ecosystem has never carried — a plugin redirecting its
      // vitest root is the case the exemption was conditioned against, so it needs a human decision.
      violations.push(
        `${rel}: plugin config sets test.root/test.dir (${[...rootProps, ...dirProps].length} props), voiding the RUFU-618 plugin exemption — a plugin run with a redirected root can collect repository scratch trees; root it back at the plugin package or compose its excludes with ${WRAPPER}(...)`,
      );
      continue;
    }

    const wrappedImports = /from\s+"[^"]*vitest-collection-exclude(\.ts)?"/.test(src);
    for (const occ of excludes) {
      if (occ.nearestTestOrCoverage === "coverage") continue; // coverage excludes filter reports, not collection
      const governed =
        (occ.form === "call" && occ.callee === WRAPPER) || occ.enclosingCall === WRAPPER;
      if (!governed) {
        violations.push(
          `${rel}: exclude (in ${occ.nearestTestOrCoverage ?? "top-level"} scope, value ${occ.form}${occ.callee ? ` ${occ.callee}()` : ""}) does not compose ${WRAPPER}(...) — repository scratch trees (.fusion/, .worktrees/, .tmp-* runs) would be collected`,
        );
      }
    }
    const anyWrapped = excludes.some((occ) => (occ.form === "call" && occ.callee === WRAPPER) || occ.enclosingCall === WRAPPER);
    if (anyWrapped && !wrappedImports) {
      violations.push(`${rel}: composes ${WRAPPER} without importing it from the shared constant module`);
    }
  }

  if (pluginExempt > 0) {
    notes.push(
      `${pluginExempt} plugin config(s) exempt from wrapping: their vitest root is the plugin package itself (no test.root/test.dir), so a plugin run can never collect repository scratch trees under .fusion/, .worktrees/, or .tmp-* trees.`,
    );
  }

  return { violations, notes, configCount: configs.length, pluginExempt, ignoredSkipped, configs };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  let root = repoRoot;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: node scripts/check-vitest-collection-hygiene.mjs [--root <dir>] [--strict]\n" +
          "  --root     census this tree instead of the repository (fixture runs; the test suite uses it)\n" +
          "  --strict   explicit spelling of the default: violations exit non-zero (no lenient mode exists)\n",
      );
      process.exit(0);
    } else if (arg === "--root") {
      i += 1;
      if (!argv[i]) {
        process.stderr.write("--root requires a directory argument\n");
        process.exit(2);
      }
      root = path.resolve(argv[i]);
    } else if (arg === "--strict") {
      // Accepted: the census has no report-only mode, so strict is already the behaviour below.
      continue;
    } else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      process.exit(2);
    }
  }

  const { violations, notes, configCount, pluginExempt, ignoredSkipped } = runCollectionHygieneCensus({ root });
  for (const note of notes) console.log(`note: ${note}`);
  if (violations.length > 0) {
    console.error(`vitest collection hygiene: ${violations.length} violation(s) across ${configCount} configs`);
    for (const v of violations) console.error(`  - ${v}`);
    console.error(`Fix: compose every test-level exclude as ${WRAPPER}([...]) from ${CONSTANTS_FILE} (RUFU-618).`);
    process.exit(1);
  }
  console.log(`vitest collection hygiene OK: ${configCount} configs census, every collection-scope exclude governed by ${WRAPPER}; ${pluginExempt} plugin configs exempt (plugin-scoped roots)${ignoredSkipped ? `; ${ignoredSkipped} git-ignored config(s) not censused` : ""}`);
}
