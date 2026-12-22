#!/usr/bin/env node

/*
FNXC:TestGateCoverage 2026-12-05-01:39 (RUFU-825):
Blocking, diff-scoped type check of CHANGED test files.

Every package tsconfig in this repository excludes its own test files, so the blocking `Typecheck`
PR check never compiled one of the 2 759 test files on main, and five deterministically red test
files proved it (RUFU-446, RUFU-813). This validator closes the hole inside the existing `Typecheck`
job of .github/workflows/pr-checks.yml by compiling only the test files a change touches.

Three existing patterns are borrowed rather than reinvented:
  - `detectComparisonBase` (scripts/test-changed.mjs) for the comparison base, extended with the
    `pull_request.base.sha` payload and a merge-base PROOF per candidate. A candidate that cannot
    answer `git merge-base HEAD <candidate>` is skipped: on a depth-1 checkout the sha is a
    boundary, not a base (RUFU-825's premise about the checkout that pinned it is stated in the
    FNXC block at the CI step).
  - `computeTouchedPaths` (scripts/census-log-coverage.mjs) for the diff read plus a
    `FUSION_CHANGED_TEST_TYPES_PATHS` override, so a test drives a deterministic set.
  - the per-package program with a distinct `tsBuildInfoFile` that
    packages/dashboard/tsconfig.test-check.json already uses (FNXC:RUFU-140).

Exit codes: 0 covered, or coverage-degraded outside CI; 1 base-unresolvable, a blocking diagnostic,
or a harness failure. A degraded run is loud and prints no plain pass, because a check that saw no
diff and reported success is the failure mode this card exists to remove.
*/

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** @type {number} Bounded echo of changed paths on one line, matching census-log-coverage's style. */
const ECHO_LIMIT = 20;

/** @type {number} Wall-clock bound for one package's compiler run; a hang is a harness failure. */
const DEFAULT_COMPILE_TIMEOUT_MS = 300_000;

/** @type {string} Generated per-package program; gitignored, and removed on every exit path. */
export const OVERLAY_CONFIG_FILE = ".tsconfig.test-check-changed.json";

/** @type {string} Distinct buildinfo so this program never clobbers a package's own three. */
export const OVERLAY_BUILDINFO_FILE = ".tsbuildinfo-test-check-changed";

/** @type {string} tsBuildInfoFile value written into an overlay (`${configDir}` is TS 5.5+ syntax). */
export const OVERLAY_BUILDINFO = "${configDir}/dist/" + OVERLAY_BUILDINFO_FILE;

export const VERDICT_COVERED = "covered";
export const VERDICT_COVERAGE_DEGRADED = "coverage-degraded";
export const VERDICT_BASE_UNRESOLVABLE = "base-unresolvable";

/*
FNXC:TestGateCoverage 2026-12-05-02:40 (RUFU-825) — the PROVEN profile table.

A package enters the covered set only with its own empirical proof, never on the strength of another
package's green run: programs differ per package in `types`, `paths` aliases, `jsx`,
`moduleResolution`, and in whether a cross-package import drags another package's SOURCE into the
program (every `@fusion/core` consumer does, because core's package `types` map points at `./src/*.ts`).
An unproven profile would put that package's harness errors on someone else's pull request, which is
a worse outcome than the hole this card closes. So the table is authored from measurements and every
`proof` sentence names the command, the file(s), the exit code, the duration, and any base option
that had to be overridden. The evidence is re-derived on demand by running
`FUSION_CHANGED_TEST_TYPES_PATHS="<three real test files in that package>" pnpm check:changed-test-types -- --json`
against a checkout of the package — the same override a test drives — and reading the reported exit
code, duration, and any diagnostic.

Two exclusions are structural rather than failures, and each is published as a named gap:
  - `@fusion/desktop` and `@fusion/mobile` are excluded from `pnpm typecheck` itself (the root script
    filters them out), so a check that compiled them would be introducing a NEW blocking program the
    project has decided not to run.
  - a package whose tsconfig excludes nothing test-shaped is already inside the blocking program and
    must not be compiled twice. That is decided by reading each tsconfig at run time, so a package
    that later adds an exclusion is discovered automatically and shows up as not-yet-covered.
`FUSION_CHANGED_TEST_TYPES_PATHS` overrides the change set with a comma-separated list (the same
seam `FUSION_CENSUS_TOUCHED_PATHS` uses), and is how every profile's `proof` sentence below was
measured and how it is re-derived: point it at real test files in the package and run the script.
Production never sets it. `FUSION_CHANGED_TEST_TYPES_PROFILES` replaces the TABLE itself with a JSON
file, which is how the throwaway fixture package in the test suite gets a profile — a synthetic
package cannot resolve `vitest/globals`, and weakening a real profile to suit a test would remove the
checking that real one exists to do.
*/
export const PROFILES_TABLE = [
  {
    id: "plugin-roadmap",
    dir: "plugins/fusion-plugin-roadmap",
    name: "@fusion/plugin-roadmap",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-roadmap/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: `src/__tests__/roadmap-suggestions.test.ts` compiled clean in 15.8 s beside one "
      + "pre-existing red, `src/dashboard/__tests__/useRoadmaps.test.ts` TS2349, recorded for RUFU-446. This package "
      + "reached the table only because the structural partition named it: it was missing from the hand-typed list, "
      + "which is exactly the drift the partition is there to catch.",
  },
  {
    id: "engine",
    dir: "packages/engine",
    name: "@fusion/engine",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["packages/engine/src"],
    compilerOptions: null,
    proof:
      "measured 2026-12-05: two engine test files (`src/__tests__/merge-gate-single-authority.test.ts` and "
      + "`src/__tests__/plan-replan-ownership.test.ts`) compiled in 29.5 s with exit 0 and zero diagnostics. No "
      + "override: engine's own config already resolves the cross-package imports its tests make. The RUFU-813 "
      + "symptom file `planning-continuation-renamed-lane-dispatch.test.ts` is green here because RUFU-813's "
      + "unexported-symbol red has since been repaired; the red-file behaviour is proven by a planted probe instead.",
  },
  {
    id: "core",
    dir: "packages/core",
    name: "@fusion/core",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["packages/core/src"],
    compilerOptions: { rootDir: "../../" },
    proof:
      "measured 2026-12-05: `src/__test-utils__/__tests__/core-dist.test.ts` and one more core test file compiled "
      + "in 13.1 s with exit 0 and zero diagnostics. `rootDir` is measured, not guessed: without it every file "
      + "`@fusion/core`'s own types-to-source resolution drags into the program reported TS6059 against a `src`-scoped root.",
  },
  {
    id: "cli",
    dir: "packages/cli",
    name: "@runfusion/fusion",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["packages/cli/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: `src/__tests__/knowledge-graph-bundle-shape.test.ts` compiled in 15.1 s. Without the "
      + "overrides two sampled files produced 474 TS6059 lines (a `src` rootDir cannot cover the cross-package "
      + "source the tests import) plus TS2835 on every extensionless relative import, which the Node16 module mode "
      + "rejects while vitest resolves them happily. With them the only residual is the pre-existing red "
      + "`src/__tests__/agent-browser-lifecycle.test.ts` TS7016 (it imports an untyped `.mjs`), recorded for RUFU-446.",
  },
  {
    id: "dashboard-src",
    dir: "packages/dashboard",
    name: "@fusion/dashboard",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["packages/dashboard/src", "packages/dashboard/scripts"],
    compilerOptions: { rootDir: "../../" },
    proof:
      "measured 2026-12-05: `src/__tests__/activity-log-route.test.ts` plus one more src/scripts test compiled in "
      + "35.4 s, the only residual being the pre-existing `scripts/__tests__/run-quality-tests.test.ts` TS7016 "
      + "(untyped `.mjs` import, recorded for RUFU-446). This half is the headline hole: `tsconfig.json`'s exclude "
      + "hides both src test trees from every blocking invocation while `allowJs` keeps them out of the app program too.",
  },
  {
    id: "dashboard-app",
    dir: "packages/dashboard",
    name: "@fusion/dashboard",
    baseConfig: "tsconfig.test-check.json",
    pathPrefixes: ["packages/dashboard/app"],
    compilerOptions: null,
    proof:
      "measured 2026-12-05: `app/__tests__/AgentMentionPopup.css.test.ts` plus one more app test compiled in 41.5 s. "
      + "The base is the FNXC:RUFU-140 test-including program (repo-root rootDir, bundler resolution, JSX, its own "
      + "tsBuildInfoFile) reused unchanged, so this check and the existing Dashboard test-file step cannot disagree "
      + "about what an app test means.",
  },
  {
    id: "i18n",
    dir: "packages/i18n",
    name: "@fusion/i18n",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["packages/i18n/src"],
    compilerOptions: { rootDir: "../../" },
    proof:
      "measured 2026-12-05: `src/__tests__/board-rejection-catalog.test.ts` plus one more compiled in 15.0 s; the "
      + "residual pre-existing red is `src/__tests__/i18n-extract-churn-guard.test.ts` (TS2531 and TS7016 on an "
      + "untyped `.mjs`), recorded for RUFU-446.",
  },
  {
    id: "plugin-sdk",
    dir: "packages/plugin-sdk",
    name: "@fusion/plugin-sdk",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["packages/plugin-sdk/src"],
    compilerOptions: { rootDir: "../../" },
    proof:
      "measured 2026-12-05: `src/__tests__/index.test.ts` compiled clean in 16.0 s (exit 0, zero diagnostics). "
      + "Without `rootDir` the same file emitted 467 TS6059 lines.",
  },
  {
    id: "plugin-cli-printing-press",
    dir: "plugins/fusion-plugin-cli-printing-press",
    name: "@fusion/plugin-cli-printing-press",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-cli-printing-press/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: `src/__tests__/TestRunnerPanel.test.tsx` compiled in 1.1 s (a small program). Residual "
      + "pre-existing reds are `src/__tests__/credentials.test.ts` (TS2339/TS7053) and the shared helper "
      + "`src/__tests__/exec-mock.ts` (TS7053), recorded for RUFU-446.",
  },
  {
    id: "plugin-dependency-graph",
    dir: "plugins/fusion-plugin-dependency-graph",
    name: "@fusion/plugin-dependency-graph",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-dependency-graph/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: `src/__tests__/GraphToolbar.test.tsx` compiled clean in 15.5 s alongside files whose "
      + "reds are pre-existing: `DependencyGraph.highlighting.test.tsx` (TS2339/TS2345/TS2352) and "
      + "`edges.test.tsx` (TS2345), recorded for RUFU-446.",
  },
  {
    id: "plugin-even-realities-glasses",
    dir: "plugins/fusion-plugin-even-realities-glasses",
    name: "@fusion/plugin-even-realities-glasses",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-even-realities-glasses/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: `src/__tests__/agent-action-routes.test.ts` plus one more compiled clean in 15.4 s "
      + "(exit 0, zero diagnostics).",
  },
  {
    id: "plugin-linear-import",
    dir: "plugins/fusion-plugin-linear-import",
    name: "@fusion/plugin-linear-import",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-linear-import/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: `src/__tests__/LinearImportView.test.tsx` compiled clean in 1.1 s. The residual "
      + "pre-existing red is `src/__tests__/view-layout.test.tsx` TS2493, recorded for RUFU-446.",
  },
  {
    id: "plugin-quality",
    dir: "plugins/fusion-plugin-quality",
    name: "@fusion/plugin-quality",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-quality/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: `src/__tests__/dashboard-view-verification-videos.test.tsx` compiled clean in 15.1 s "
      + "beside one pre-existing red, `async-quality-store.pg.test.ts` TS2322, recorded for RUFU-446. This is the "
      + "package that proved the overlay is mandatory: a plain `extends` of its config died of TS6059 (its base "
      + "declares composite/references, which a file-list program cannot mix) and of TS6306.",
  },
  {
    id: "plugin-reports",
    dir: "plugins/fusion-plugin-reports",
    name: "@fusion/plugin-reports",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-reports/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof: "measured 2026-12-05: `src/__tests__/approval.test.ts` plus one more compiled clean in 0.6 s (exit 0, zero diagnostics).",
  },
  {
    id: "plugin-telegram",
    dir: "plugins/fusion-plugin-telegram",
    name: "@fusion/plugin-telegram",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-telegram/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: `src/__tests__/bot-api.test.ts` compiled clean in 16.1 s beside pre-existing reds "
      + "`inbound.test.ts` (TS2322/TS2352), `answer-handler.test.ts` (TS2353) and `topics.test.ts` "
      + "(TS2339/TS7006), recorded for RUFU-446.",
  },
  {
    id: "plugin-todos",
    dir: "plugins/fusion-plugin-todos",
    name: "@fusion/plugin-todos",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-todos/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof:
      "measured 2026-12-05: its only test file, `src/todo-routes.test.ts`, compiled in 14.9 s and reported one "
      + "pre-existing red (TS2339 on `resolveProjectTaskStore`), recorded for RUFU-446. The profile still ships: the "
      + "overlay compiles that file and says so honestly, and any NEW test file in this package is checked from the "
      + "day it is added -- excluding the package because its one test file is red would keep it unchecked forever.",
  },
  {
    id: "plugin-whatsapp-chat",
    dir: "plugins/fusion-plugin-whatsapp-chat",
    name: "@fusion/plugin-whatsapp-chat",
    baseConfig: "tsconfig.json",
    pathPrefixes: ["plugins/fusion-plugin-whatsapp-chat/src"],
    compilerOptions: { rootDir: "../../", moduleResolution: "bundler", module: "ESNext" },
    proof: "measured 2026-12-05: `src/__tests__/auth-state.test.ts` plus one more compiled clean in 15.0 s (exit 0, zero diagnostics).",
  },
];

/*
Structural exclusions, named rather than silently dropped. The reason is a claim about the PROJECT's
choice, which is why it needs no compile measurement; a measured refusal belongs in the table's own
`notCovered` list with its command and diagnostic.
*/
export const STRUCTURAL_NOT_COVERED = [
  {
    dir: "packages/desktop",
    name: "@fusion/desktop",
    reason: "excluded from `pnpm typecheck` itself (the root script filters --filter=!@fusion/desktop), so there is no blocking program here to be missing test files from",
  },
  {
    dir: "packages/mobile",
    name: "@fusion/mobile",
    reason: "excluded from `pnpm typecheck` itself (the root script filters --filter=!@fusion/mobile), so there is no blocking program here to be missing test files from",
  },
];

/** A package dir that excludes test files but has no entry here is published as a named gap. */
export const NOT_PROVEN_REASON =
  "test files are excluded from the blocking program, but this package has no proven overlay profile yet";

// ---------------------------------------------------------------------------
// Comparison base (Pattern 1)
// ---------------------------------------------------------------------------

function makeGitRunner(cwd) {
  return function runGit(args) {
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    if (result.status !== 0) return null;
    return String(result.stdout ?? "").trim();
  };
}

function readJson(absPath) {
  try {
    return JSON.parse(readFileSync(absPath, "utf8"));
  } catch {
    return null;
  }
}

/** Repo root, honouring the same override the existing git-touching scripts honour. */
export function resolveRepoRoot(env = process.env) {
  const override = String(env.FUSION_PROJECT_DIR ?? "").trim();
  if (override) return path.resolve(override);
  const probed = makeGitRunner(process.cwd())(["rev-parse", "--show-toplevel"]);
  return probed || process.cwd();
}

/**
 * Candidate comparison bases, in precedence order.
 *
 * `pull_request.base.sha` is only trusted inside a `pull_request` event: a payload left on disk from
 * another event would otherwise define the diff. Being a candidate rather than a guarantee is the
 * point — a sha that no longer shares history with HEAD must not silently become the base.
 */
export function baseCandidates(env = process.env, readEvent = readJson) {
  const candidates = [];
  const push = (value) => {
    const text = String(value ?? "").trim();
    if (text && !candidates.includes(text)) candidates.push(text);
  };

  push(env.FUSION_CHANGED_TEST_TYPES_BASE);

  if (String(env.GITHUB_EVENT_NAME ?? "").trim() === "pull_request") {
    /*
    The reader is always consulted under a pull_request event, even with no path set, so a test can
    inject the payload source itself; the default reader answers null for an empty path.
    */
    push(readEvent(String(env.GITHUB_EVENT_PATH ?? "").trim())?.pull_request?.base?.sha);
  }

  const baseRef = String(env.GITHUB_BASE_REF ?? "").trim();
  if (baseRef) {
    /*
    Local first, same rule as the fallback block below: a name is not freshness, and a stale
    `origin/<base>` still answers `git merge-base`. In a CI checkout the local name simply does not
    exist, so the probe falls through to the remote ref on its own.
    */
    push(baseRef);
    push(`origin/${baseRef}`);
  }

  /*
  A LOCAL trunk name is tried before a remote-named one, and the order is not cosmetic: a diverged
  `origin/*` ref still answers `git merge-base`, so the proof above cannot tell a trunk that carries
  this work from one that never received it. Measured on this repo's own host: local `main` holds 1556
  commits that `origin/main` does not (publishing here is explicit configuration since RUFU-366 deleted
  the silent `"origin"` default), so merge-base against `origin/main` lands on `eb7eef49d5` (2026-10-26)
  and reports 5647 changed files -- other cards' work counted as this change set -- where local `main`
  reported 6. Same
  invariant as RUFU-413's integration-base fix: a claim may only be measured against a ref this
  checkout actually lands into, with the remote as the fallback for a clone that has no local trunk,
  which is what a CI checkout is.
  */
  push(env.FUSION_CHANGED_TEST_TYPES_BASE_BRANCH);
  push("main");
  push("master");
  push("origin/main");
  push("origin/master");
  return candidates;
}

/**
 * First candidate that can PROVE a merge base with HEAD.
 *
 * The proof is what makes this more than a name lookup: `git merge-base` answers a real commit for a
 * reachable base and fails on a shallow boundary, on a missing ref, and on unrelated history. The
 * caller keeps the candidate name (a ref or sha NAME, never a tip) so a refusal can say which ref it
 * measured against — the RUFU-396 `baseBranch` precedent.
 */
export function resolveComparisonBase(candidates, runGit) {
  for (const candidate of candidates) {
    const baseSha = runGit(["merge-base", "HEAD", candidate]);
    if (baseSha) return { candidate, baseSha };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Changed test files (Pattern 2)
// ---------------------------------------------------------------------------

/**
 * Is this repo-relative path TypeScript test CODE that can be compiled?
 * `*.test.ts(x)` plus any `.ts(x)` under a `__tests__` directory: the second half is what engine,
 * cli and the plugins keep in the directories their tsconfig `exclude` list names (a pattern over
 * that tree, not a file the program reads). Markdown/JSON fixtures are excluded by extension, and a
 * `.tsx` test only matters to packages that compile JSX — the profile decides what is usable there.
 */
export function isTestCodePath(relPath) {
  const normalized = String(relPath || "").replaceAll("\\", "/");
  if (!/\.tsx?$/.test(normalized)) return false;
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (/\.test\.tsx?$/.test(basename)) return true;
  return /(^|\/)__tests__\//.test(normalized);
}

/** Inverse of git's quoted porcelain path printing: octal escapes are BYTES, then UTF-8. */
export function decodeQuotedPorcelainPath(inner) {
  const bytes = [];
  let text = "";
  const flush = () => {
    if (bytes.length > 0) {
      text += Buffer.from(bytes).toString("utf8");
      bytes.length = 0;
    }
  };
  for (let i = 0; i < inner.length; i += 1) {
    const escaped = /^\\([0-7]{3})/.exec(inner.slice(i));
    if (escaped) {
      bytes.push(Number.parseInt(escaped[1], 8));
      i += 3;
      continue;
    }
    if (inner[i] === "\\" && inner[i + 1] === "\\") {
      flush();
      text += "\\\\";
      i += 1;
      continue;
    }
    flush();
    text += inner[i];
  }
  flush();
  return text;
}

/** Parse `git status --porcelain` into paths that exist right now. */
export function workingTreePaths(statusOutput) {
  const paths = [];
  for (const rawLine of String(statusOutput ?? "").split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) continue;
    const indexStatus = line[0] ?? " ";
    const worktreeStatus = line[1] ?? " ";
    let body = line.slice(3);
    const renameMark = body.indexOf(" -> ");
    if (renameMark >= 0) body = body.slice(renameMark + 4);
    /*
    git quotes a path containing control or non-ASCII characters as `"..."` with C-style octal escapes
    of the raw UTF-8 BYTES (core.quotePath is on by default). Two mistakes are possible here and both
    lose the file silently: leaving the quotes makes a path that exists on no disk, and decoding each
    octal triple to a CHARACTER instead of to a BYTE turns a two-byte `é` into two mojibake characters
    that name a different file. So the escapes are decoded as bytes and then UTF-8 decoded, which is
    the exact inverse of what porcelain printed. The backslash-to-slash conversion therefore applies
    only to an UNQUOTED path, where a backslash is a Windows separator rather than an escape byte.
    */
    if (body.startsWith('"') && body.endsWith('"')) {
      body = decodeQuotedPorcelainPath(body.slice(1, -1));
      if (indexStatus === "D" || worktreeStatus === "D") continue;
      paths.push(body.trim());
      continue;
    }
    if (indexStatus === "D" || worktreeStatus === "D") continue;
    paths.push(body.trim().replaceAll("\\", "/"));
  }
  return paths;
}

/** Three-way merge of the committed diff and the working tree, keeping existing test code. */
export function collectChangedTestPaths({ diffPaths, workingTree, exists, override }) {
  const requested = [];
  const overridden = String(override ?? "").trim().length > 0;
  if (overridden) {
    for (const part of String(override).split(/[,\n]/)) {
      const candidate = part.trim().replaceAll("\\", "/");
      if (candidate) requested.push(candidate);
    }
  } else {
    requested.push(...diffPaths, ...workingTree);
  }

  const seen = new Set();
  const paths = [];
  for (const relPath of requested) {
    if (seen.has(relPath) || !isTestCodePath(relPath) || !exists(relPath)) continue;
    seen.add(relPath);
    paths.push(relPath);
  }
  return { paths, overridden };
}

/**
 * The three verdicts, derived from what was actually proved.
 *
 * A diff read that FAILED is blindness, not an empty change set: the run saw no files, so it may not
 * report `covered` even when a merge base resolved. Under a required-base run it is refused under the
 * same verdict, because the operator-facing remedy is identical (give the checkout history); the
 * `diffFailed` field on the JSON record says which shape happened.
 */
export function computeVerdict({ baseResolved, requireBase, diffFailed = false }) {
  if (baseResolved && !diffFailed) return VERDICT_COVERED;
  return requireBase ? VERDICT_BASE_UNRESOLVABLE : VERDICT_COVERAGE_DEGRADED;
}

/**
 * Resolve the changed test files and the verdict that governs them.
 *
 * `diffFailed` matters as much as `baseResolved`: a diff read that fails yields an empty change set,
 * and reporting `covered` over that would be a check that passes because it looked at nothing.
 */
export function resolveChangedTestFiles(env = process.env, repoRoot = resolveRepoRoot(env), runGit = null) {
  const git = runGit ?? makeGitRunner(repoRoot);
  const requireBase = ["1", "true", "yes"].includes(String(env.FUSION_CHANGED_TEST_TYPES_REQUIRE_BASE ?? "").toLowerCase());
  /*
  The candidate list is kept, not just the winner: a refusal has to say WHICH bases it probed, because
  "no candidate proved a merge base" is unactionable without them (the card's remedy requirement, and the
  RUFU-396 `baseBranch` precedent that a claim must name the ref it measured against).
  */
  const candidates = baseCandidates(env, (p) => readJson(path.resolve(repoRoot, p)));
  const base = resolveComparisonBase(candidates, git);

  let diffPaths = [];
  let diffFailed = false;
  if (base) {
    const diff = git(["diff", "--name-only", "--no-renames", `${base.baseSha}..HEAD`]);
    if (diff === null) diffFailed = true;
    else diffPaths = diff.split("\n").map((line) => line.trim().replaceAll("\\", "/")).filter(Boolean);
  }

  const status = git(["status", "--porcelain", "--untracked-files=all"]);
  const workingTree = status === null ? [] : workingTreePaths(status);

  const { paths, overridden } = collectChangedTestPaths({
    diffPaths,
    workingTree,
    exists: (relPath) => existsSync(path.resolve(repoRoot, relPath)),
    override: env.FUSION_CHANGED_TEST_TYPES_PATHS,
  });

  return {
    repoRoot,
    requireBase,
    baseRequired: requireBase,
    baseResolved: Boolean(base),
    /*
    `resolved` keeps the candidate NAME and the resolved sha together: "which ref did you measure
    against" is the question a refusal has to answer (the RUFU-396 `baseBranch` precedent), and a
    caller that only wants one field reads `base`/`baseSha`.
    */
    resolved: base ? { candidate: base.candidate, baseSha: base.baseSha } : null,
    base: base?.candidate ?? null,
    baseSha: base?.baseSha ?? null,
    candidatesTried: candidates,
    diffFailed,
    verdict: computeVerdict({ baseResolved: Boolean(base), requireBase, diffFailed }),
    changedTestPaths: paths,
    overridden,
  };
}

// ---------------------------------------------------------------------------
// Coverage: who is inside the check, who is a named gap (spec item 2, 6, 8)
// ---------------------------------------------------------------------------

/**
 * Which exclude patterns in this tsconfig hide test code?
 *
 * Read at run time rather than hardcoded so a package that later adds an exclusion is discovered
 * automatically, and a package that excludes nothing test-shaped is never compiled twice — it is
 * already inside the blocking program. Stripping comments mirrors what the existing route and
 * pg-name checkers do; JSON5-ish comments are the only non-JSON thing a tsconfig carries here.
 */
export function deriveTestFileExclusions(tsconfig) {
  const parsed = readJsonString(String(tsconfig ?? ""));
  /*
 * null is a third state and it is load-bearing: an empty array means "this package excludes no test
 * code, so the blocking program already sees its tests", while reading an UNPARSEABLE config as that
 * empty array would publish a package as covered when the checker knows nothing about it -- a silent
 * false claim of coverage, the exact failure this card exists to remove.
*/
  if (!parsed || typeof parsed !== "object") return null;
  /*
  An `exclude` that is present but not an array is a config this checker cannot read, so it answers
  null (unknown) rather than [] -- and [] is the value that publishes a package as ALREADY COVERED by
  the blocking program. Guessing there would turn a malformed tsconfig into a false coverage claim.
  */
  if (parsed.exclude !== undefined && !Array.isArray(parsed.exclude)) return null;
  if (!Array.isArray(parsed.exclude)) return [];
  return parsed.exclude
    .filter((entry) => typeof entry === "string" && /\.tsx?$|\*\*\/\*\.tsx?|__tests__/.test(entry))
    .map((entry) => String(entry));
}

function readJsonString(text) {
  /*
  A string-aware scanner, not a regex. An exclusion list legitimately contains a glob whose second
  character is a star, and the naive block-comment strip matched that opener inside the string and ate
  everything up to the closer in the NEXT glob pattern, corrupting the JSON.
  packages/plugin-sdk/tsconfig.json hit exactly that and was then published as an unparseable tsconfig,
  which is a false claim about a package that excludes test code on purpose. Comments are dropped only
  where they are not inside a string literal, and a string that never closes is left alone so the
  JSON.parse below reports it.
  */
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*" + "/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    out += ch;
  }
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

/** Test-code files on disk under `dir`, as repo-relative paths (bounded walk, no node_modules). */
export function listTestCodeFiles(repoRoot, relDir) {
  const found = [];
  const stack = [relDir];
  while (stack.length > 0) {
    const rel = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(path.join(repoRoot, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) stack.push(childRel);
      else if (isTestCodePath(childRel)) found.push(childRel);
    }
  }
  return found.sort();
}

/**
 * Every workspace package directory: anything under `packages/` or `plugins/` with a package.json.
 *
 * A `tsconfig.json` is deliberately NOT part of the requirement. Requiring it would make the
 * hole-detection depend on the very artifact whose absence is the hole: a package with test code and no
 * tsconfig has no typecheck program at all, and filtering it out would hide exactly the files nobody
 * compiles. Such a package is named as a gap by the partition instead.
 */
export function discoverPackageDirs(repoRoot) {
  const dirs = [];
  for (const group of ["packages", "plugins"]) {
    let entries = [];
    try {
      entries = readdirSync(path.join(repoRoot, group), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rel = `${group}/${entry.name}`;
      if (!existsSync(path.join(repoRoot, rel, "package.json"))) continue;
      dirs.push(rel);
    }
  }
  return dirs.sort();
}

export function resolveProfiles(env = process.env) {
  const override = String(env.FUSION_CHANGED_TEST_TYPES_PROFILES ?? "").trim();
  if (override) {
    const parsed = readJson(path.resolve(override));
    if (Array.isArray(parsed)) return parsed;
  }
  return PROFILES_TABLE;
}

function profileId(profile) {
  return profile.id ? `${profile.dir}#${profile.id}` : profile.dir;
}

/**
 * Split every test-excluding package into covered / not-covered, from the same derivation the
 * card's premise used: a package is in the hole iff its tsconfig excludes test-shaped paths AND test
 * code sits on disk there. A package that is derived into the hole but has no profile is a gap that
 * MUST be visible, because the plan's own risk table says a profile added for one package looks like
 * it covers its neighbours and does not.
 */
export function partitionCoverage({ repoRoot, profiles = resolveProfiles(), packageDirs = discoverPackageDirs(repoRoot), structural = STRUCTURAL_NOT_COVERED }) {
  const byDir = new Map();
  for (const profile of profiles) {
    if (!byDir.has(profile.dir)) byDir.set(profile.dir, []);
    byDir.get(profile.dir).push(profile);
  }
  const structuralByDir = new Map(structural.map((entry) => [entry.dir, entry]));
  /*
  The iteration set is every package on disk PLUS anything the table or the structural list names, not
  just the table. That ordering is the point: a package that derives into the hole but has no profile
  must surface as a named gap, because a profile added for one package looks like it covers its
  neighbours and does not. Iterating the table instead would make an unproven package invisible, which
  is the failure this partition exists to prevent.
  */
  const iteratedDirs = [...new Set([...packageDirs, ...byDir.keys(), ...structuralByDir.keys()])].sort();

  const covered = [];
  const notCovered = [];
  const alreadyInside = [];

  for (const dir of iteratedDirs) {
    const absConfig = path.join(repoRoot, dir, "tsconfig.json");
    if (!existsSync(absConfig)) {
      /*
      A directory with test code and no tsconfig.json is the loudest gap there is: no typecheck program
      of ANY shape includes those files, so nothing checks them today. It is named even without a
      profile, because the alternative is silence over exactly the files nobody compiles. A directory
      with no test code stays unmentioned -- there is nothing to claim about it.
      */
      const testsWithoutConfig = existsSync(path.join(repoRoot, dir)) ? listTestCodeFiles(repoRoot, dir) : [];
      if (structuralByDir.has(dir) || testsWithoutConfig.length > 0) {
        const structuralEntry = structuralByDir.get(dir);
        notCovered.push({
          dir,
          name: structuralEntry?.name ?? byDir.get(dir)?.[0]?.name ?? dir,
          reason: structuralEntry?.reason ?? "no tsconfig.json exists, so no typecheck program includes its test code",
          testFileCount: testsWithoutConfig.length,
        });
      }
      continue;
    }
    const exclusions = deriveTestFileExclusions(readFileSync(absConfig, "utf8"));
    const testFiles = listTestCodeFiles(repoRoot, dir);
    if (testFiles.length === 0) continue;
    if (exclusions === null) {
      /*
       * An unreadable tsconfig is a gap this checker can claim nothing about, and it is the one state
       * that must never collapse into "already covered". Named loudly, never a green verdict.
      */
      notCovered.push({
        dir,
        name: byDir.get(dir)?.[0]?.name ?? dir,
        reason: "tsconfig.json could not be parsed, so its exclusions are unknown",
        testFileCount: testFiles.length,
      });
      continue;
    }
    if (exclusions.length === 0) {
      alreadyInside.push({ dir, name: byDir.get(dir)?.[0]?.name ?? dir, testFileCount: testFiles.length });
      continue;
    }
    if (structuralByDir.has(dir)) {
      notCovered.push({ ...structuralByDir.get(dir), exclusions, testFileCount: testFiles.length });
      continue;
    }
    if (!byDir.has(dir)) {
      notCovered.push({ dir, name: dir, reason: NOT_PROVEN_REASON, exclusions, testFileCount: testFiles.length });
      continue;
    }
    for (const profile of byDir.get(dir)) {
      covered.push({
        id: profileId(profile),
        dir: profile.dir,
        name: profile.name,
        baseConfig: profile.baseConfig,
        pathPrefixes: profile.pathPrefixes ?? [`${profile.dir}/`],
        types: profile.types ?? [],
        /*
        Carried through, not dropped. An overlay option a profile earned by measurement (rootDir, a
        moduleResolution the runtime needs) is the difference between a harness failure and a clean
        compile, and a partition step that rebuilt the profile without it silently lost the fix.
        */
        compilerOptions: profile.compilerOptions ?? null,
        exclusions,
        proof: profile.proof ?? "",
        testFileCount: testFiles.filter((relPath) => profile.pathPrefixes?.some((prefix) => relPath.startsWith(prefix)) ?? true).length,
      });
    }
  }

  return { covered, notCovered, alreadyInside };
}

/**
 * Route changed test files into the three things a reader can act on.
 *
 * `groups` is what this check compiles. `alreadyCovered` names files whose package excludes nothing
 * test-shaped, so the blocking program the job already ran sees them -- reporting those as a gap would
 * be a false sentence about a package that is checked today, and compiling them again would be a second
 * opinion about the same bytes. `uncovered` is the real gap: the package hides test code and has no
 * proven profile, or a project-level decision excludes it, so nobody type-checks it.
 */
export function routeChangedFiles(changedTestPaths, coverage) {
  const groups = new Map();
  const uncovered = [];
  const alreadyCovered = [];
  const insideDirs = (coverage.alreadyInside ?? []).map((entry) => `${entry.dir}/`);
  for (const relPath of changedTestPaths) {
    const owner = coverage.covered.find((profile) => profile.pathPrefixes.some((prefix) => relPath.startsWith(prefix)));
    if (owner) {
      if (!groups.has(owner.id)) groups.set(owner.id, { profile: owner, files: [] });
      groups.get(owner.id).files.push(relPath);
      continue;
    }
    if (insideDirs.some((prefix) => relPath.startsWith(prefix))) {
      alreadyCovered.push(relPath);
      continue;
    }
    uncovered.push(relPath);
  }
  return { groups: [...groups.values()], uncovered, alreadyCovered };
}

// ---------------------------------------------------------------------------
// The compiler run (Pattern 3: per-package program, distinct buildinfo)
// ---------------------------------------------------------------------------

/**
 * Build the overlay program for one package.
 *
 * `include: []` and `exclude: []` are load-bearing: the base config's include would pull the whole
 * package back in (re-introducing every pre-existing red) and its exclude would drop the very files
 * this run exists to compile. `declaration: false` is required, not cosmetic — with the base config's
 * `declaration: true` the checker runs declaration-portability naming (TS2742) over unemitted test
 * files, which is the 110-spurious-errors story packages/dashboard/tsconfig.test-check.json records.
 */
export function buildOverlayConfig({ profile, changedTestPaths, repoRoot, buildinfo = OVERLAY_BUILDINFO }) {
  const packageDir = path.join(repoRoot, profile.dir);
  const files = changedTestPaths
    .map((relPath) => path.relative(packageDir, path.join(repoRoot, relPath)).replaceAll("\\", "/"))
    .sort();
  const compilerOptions = {
    noEmit: true,
    declaration: false,
    declarationMap: false,
    tsBuildInfoFile: buildinfo,
    /*
    A profile may carry the base options the measurement showed this package's test files need, and
    every one of them must be named in that profile's `proof`. This is not an invention: the repo's
    existing test-including program sets the same options for the same reasons — `rootDir` at the repo
    root because `@fusion/core`'s package `types` map drags its SOURCE into the program (otherwise
    TS6059, measured 474 times over the two sampled test files of packages/cli), and `moduleResolution:
    "bundler"` + `module: "ESNext"` because these files are bundled by vite/vitest at run time, so under
    the plugin base config's Node16 resolution every extensionless relative import in a plugin test
    reports TS2835 while nothing at run time is broken. See
    packages/dashboard/tsconfig.test-check.json (FNXC:RUFU-140), the pattern this copies.
    */
    ...(profile.compilerOptions ?? {}),
  };
  /*
  `types` is inherited from the package's own config unless a profile declares it after measurement.
  Overwriting it unconditionally would be a per-package guess: plugins/fusion-plugin-linear-import
  declares ["node", "react"] while its neighbours declare ["node", "vitest/globals"] or nothing, and a
  wrong list silently removes the JSX or test-globals types that program needs. A profile that DOES
  declare types was measured to need them, and says so in its `proof`.
  */
  if (Array.isArray(profile.types) && profile.types.length > 0) compilerOptions.types = profile.types;
  return {
    extends: `./${profile.baseConfig ?? "tsconfig.json"}`,
    include: [],
    exclude: [],
    files,
    compilerOptions,
  };
}

/*
Closed sets of TS codes that describe THIS program rather than the code under test: a missing program
(TS18002/TS18003), a bad `extends` target (TS5083/TS6053), an unresolvable `types` entry (TS2688), an
option the base config made illegal (TS5023/TS5070), and the emit-phase rootDir complaint (TS6059)
that only appears if a future overlay ever stops being noEmit. Each is a bug in this card, so it must
fail LOUDLY and never be laundered into "context".
*/
export const HARNESS_DIAGNOSTIC_CODES = new Set([
  "TS18002",
  "TS18003",
  "TS5083",
  "TS6053",
  "TS2688",
  "TS5023",
  "TS5070",
  "TS6059",
  "TS6305",
  "TS6306",
]);

/** Parse tsc's diagnostic lines, tolerating the `project - message` build format. */
export function parseTscDiagnostics(output) {
  const diagnostics = [];
  const lineRe = /^(?<file>[^\s(][^(]*)\((?<line>\d+),(?<column>\d+)\):\s+error\s+(?<code>TS\d+):\s+(?<message>.*)$/;
  for (const rawLine of String(output ?? "").split("\n")) {
    const match = lineRe.exec(rawLine.trim());
    if (!match?.groups) continue;
    diagnostics.push({
      file: match.groups.file.trim().replaceAll("\\", "/"),
      line: Number(match.groups.line),
      column: Number(match.groups.column),
      code: match.groups.code,
      message: match.groups.message.trim(),
    });
  }
  return diagnostics;
}

/*
FNXC:ChangedTestPathIdentity 2026-12-22-13:13 (RUFU-1383):
Diagnostics are printed relative to the package compile cwd, while the change set is repo-relative.
Normalize both sides before comparing them: a basename or string suffix is not file identity and can
credit an untouched harness file to an unrelated change.
*/
export function normalizeDiagnosticPath(diagnosticFile, { repoRoot, packageDir } = {}) {
  const raw = String(diagnosticFile ?? "").replaceAll("\\", "/");
  if (!raw) return raw;
  const root = path.resolve(repoRoot ?? process.cwd());
  const packageRoot = path.resolve(packageDir ?? root);
  let absolute;
  if (path.isAbsolute(raw)) absolute = path.resolve(raw);
  else if (/^(packages|plugins)\//.test(raw)) absolute = path.resolve(root, raw);
  else absolute = path.resolve(packageRoot, raw);
  return path.relative(root, absolute).replaceAll("\\", "/") || ".";
}

/**
 * blocking = a diagnostic in a file this change touched; context = a diagnostic elsewhere, reported
 * and never failed on. Context separation is what keeps RUFU-446's and RUFU-813's known-red files
 * from turning unrelated pull requests red, while a diagnostic naming a file you edited always
 * blocks. Everything not attributable to a file is a harness failure and blocks too: a check that
 * cannot run must not report success.
 */
export function classifyDiagnostics({
  diagnostics,
  changedFilePaths,
  repoRoot = process.cwd(),
  packageDir = repoRoot,
  exitCode,
  spawnFailed,
}) {
  const blocking = [];
  const context = [];
  const harness = [];
  const changedPaths = new Set(
    (changedFilePaths ?? []).map((file) => normalizeDiagnosticPath(file, { repoRoot, packageDir: repoRoot })),
  );

  if (spawnFailed) {
    harness.push({ code: "SPAWN_FAILED", message: "the compiler could not be started" });
  }
  for (const diagnostic of diagnostics) {
    const rawFile = String(diagnostic.file ?? "").replaceAll("\\", "/");
    const normalized = {
      ...diagnostic,
      file: normalizeDiagnosticPath(diagnostic.file, { repoRoot, packageDir }),
    };
    const unattributable = !rawFile || rawFile === "." || rawFile === "./" || normalized.file === ".";
    if (unattributable || HARNESS_DIAGNOSTIC_CODES.has(diagnostic.code)) harness.push(normalized);
    else if (changedPaths.has(normalized.file)) blocking.push(normalized);
    else context.push(normalized);
  }

  if (!spawnFailed && diagnostics.length === 0 && exitCode !== 0) {
    harness.push({ code: "UNPARSED_FAILURE", message: `compiler exited ${exitCode} with no parseable diagnostic` });
  }
  if (!spawnFailed && diagnostics.length > 0 && exitCode !== 0 && exitCode !== 1 && exitCode !== 2) {
    harness.push({ code: "UNEXPECTED_EXIT", message: `compiler exited ${exitCode} while reporting diagnostics` });
  }

  return { blocking, context, harness };
}

function resolveTsc(repoRoot) {
  const candidates = [
    path.join(repoRoot, "node_modules", "typescript", "bin", "tsc"),
    path.join(repoRoot, "node_modules", ".pnpm", "node_modules", "typescript", "bin", "tsc"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** Write the overlay, run one package's program, remove the artifacts. */
export function compileProfilePackage({ repoRoot, profile, files, tscPath, timeoutMs = Number(process.env.FUSION_CHANGED_TEST_TYPES_TIMEOUT_MS || DEFAULT_COMPILE_TIMEOUT_MS) }) {
  const packageDir = path.join(repoRoot, profile.dir);
  const overlayPath = path.join(packageDir, OVERLAY_CONFIG_FILE);
  const buildinfoPath = path.join(packageDir, "dist", OVERLAY_BUILDINFO_FILE);
  const config = buildOverlayConfig({ profile, changedTestPaths: files, repoRoot });

  const cleanup = () => {
    rmSync(overlayPath, { force: true });
    rmSync(buildinfoPath, { force: true });
  };

  if (!tscPath) {
    cleanup();
    return { profile, profileId: profile.id, skipped: "typescript-not-found", compiledFiles: 0, blocking: [], context: [], harness: [{ code: "TSC_NOT_FOUND", message: "no node_modules/typescript/bin/tsc in the checkout" }] };
  }

  try {
    const startedAt = Date.now();
    /*
    Every package base config carries `incremental: true`, so this program writes a buildinfo too.
    Its directory is build output and may be absent in a fresh checkout, and TS5033 ("Cannot write
    file ... enclosing directory does not exist") would otherwise read as a harness failure of this
    check rather than as a missing folder. Created here, and the buildinfo itself is removed on every
    exit path so the run leaves no state for the next one to inherit.
    */
    mkdirSync(path.join(packageDir, "dist"), { recursive: true });
    writeFileSync(overlayPath, `${JSON.stringify(config, null, 2)}\n`);
    const result = spawnSync(process.execPath, [tscPath, "-p", OVERLAY_CONFIG_FILE], {
      cwd: packageDir,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const diagnostics = parseTscDiagnostics(output);
    const { blocking, context, harness } = classifyDiagnostics({
      diagnostics,
      changedFilePaths: files,
      repoRoot,
      packageDir,
      exitCode: result.status,
      spawnFailed: Boolean(result.error) || result.status === null,
    });
    if (result.error?.code === "ETIMEDOUT") harness.push({ code: "COMPILE_TIMEOUT", message: `compiler exceeded ${timeoutMs}ms` });
    return {
      profile,
      compiledFiles: files.length,
      blocking,
      context,
      harness,
      exitCode: result.status,
      /*
      Wall clock per package, surfaced in the JSON record: the plan's risk table asks how expensive
      the step is, and a step that pays for itself must be able to say what it costs.
      */
      seconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      output,
    };
  } finally {
    cleanup();
  }
}

/** Sweep mode lives in the test suite and the documented recipe, not in this script: one shipped
 * code path (the `FUSION_CHANGED_TEST_TYPES_PATHS` override) is how every profile's `proof` sentence
 * was measured and how it is re-derived, so there is no second, untested surface to keep honest. */

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function emit(quiet, message) {
  if (!quiet) console.error(message);
}

export function buildReport(env = process.env) {
  const repoRoot = resolveRepoRoot(env);
  const resolved = resolveChangedTestFiles(env, repoRoot);
  const profiles = resolveProfiles(env);
  const coverage = partitionCoverage({ repoRoot, profiles });
  const routed = routeChangedFiles(resolved.changedTestPaths, coverage);
  return { repoRoot, resolved, profiles, coverage, routed };
}

/*
FNXC:ChangedTestRefusalOrigin 2026-12-22-13:17 (RUFU-1383):
A refusal must identify the package directory, public profile id, base config, and generated overlay
so the author can find the exact compile that judged the diagnostic. The JSON rows carry the same fields.
*/
function compileOrigin(profile) {
  const dir = profile?.dir ?? "";
  const id = profile?.id ?? dir;
  /* partitionCoverage keys a profile as `<dir>#<id>`; the public profile id is the part after #. */
  const profileId = id.startsWith(`${dir}#`) ? id.slice(dir.length + 1) : id;
  return {
    dir,
    profile: profileId,
    baseConfig: profile ? `${dir}/${profile.baseConfig ?? "tsconfig.json"}` : "",
    overlayConfig: profile ? OVERLAY_CONFIG_FILE : "",
  };
}

function withCompileOrigin(run, row) {
  return { ...row, ...compileOrigin(run.profile) };
}

function formatCompileOrigin(row) {
  return [
    row.dir,
    row.profile ? `profile ${row.profile}` : "",
    row.baseConfig ? `extending ${row.baseConfig}` : "",
    row.overlayConfig ? `via ${row.overlayConfig}` : "",
  ].filter(Boolean).join(" ");
}

function main() {
  const env = process.env;
  const asJson = process.argv.includes("--json");
  const quiet = Boolean(env.CI) && !asJson;
  const report = buildReport(env);
  const { repoRoot, resolved, coverage, routed } = report;

  const tscPath = resolveTsc(repoRoot);
  const compileResults = [];
  if (resolved.verdict !== VERDICT_BASE_UNRESOLVABLE && routed.groups.length > 0) {
    for (const group of routed.groups) {
      compileResults.push(compileProfilePackage({ repoRoot, profile: group.profile, files: group.files, tscPath }));
    }
  }

  const blocking = compileResults.flatMap((run) => run.blocking.map((d) => withCompileOrigin(run, d)));
  const harness = compileResults.flatMap((run) => run.harness.map((h) => withCompileOrigin(run, h)));
  const context = compileResults.flatMap((run) => run.context.map((d) => withCompileOrigin(run, d)));
  const compiledFileCount = compileResults.reduce((sum, run) => sum + (run.compiledFiles ?? 0), 0);
  const skippedPackages = coverage.notCovered.filter((gap) =>
    resolved.changedTestPaths.some((relPath) => relPath.startsWith(`${gap.dir}/`)),
  );

  const exitCode = resolved.verdict === VERDICT_BASE_UNRESOLVABLE || blocking.length > 0 || harness.length > 0 ? 1 : 0;

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          verdict: resolved.verdict,
          base: resolved.base,
          baseResolved: resolved.baseResolved,
          baseRequired: resolved.baseRequired,
          candidatesTried: resolved.candidatesTried,
          diffFailed: resolved.diffFailed,
          changedTestFiles: resolved.changedTestPaths,
          compiledFileCount,
          compiledPackages: compileResults.map((run) => ({
            ...compileOrigin(run.profile),
            files: run.compiledFiles ?? 0,
            seconds: run.seconds ?? null,
          })),
          compiledSeconds: Number(compileResults.reduce((sum, run) => sum + (run.seconds ?? 0), 0).toFixed(1)),
          skippedPackages,
          uncoveredChangedTestFiles: routed.uncovered,
          alreadyCoveredChangedTestFiles: routed.alreadyCovered,
          blocking,
          harness,
          context: context.slice(0, ECHO_LIMIT),
          contextCount: context.length,
          exitCode,
        },
        null,
        2,
      ),
    );
    process.exitCode = exitCode;
    return;
  }

  const summary =
    `changedTestFiles=${resolved.changedTestPaths.length} ` +
    `compiled=${compiledFileCount} ` +
    `packages=${compileResults.length} ` +
    `compileSeconds=${Number(compileResults.reduce((sum, run) => sum + (run.seconds ?? 0), 0).toFixed(1))} ` +
    `blocking=${blocking.length} context=${context.length} harness=${harness.length} ` +
    `skippedPackages=${skippedPackages.length} verdict=${resolved.verdict}`;

  if (blocking.length > 0) {
    console.error(`::error title=Fusion changed test-file typecheck failed::${blocking.length} blocking diagnostic(s) in changed test files`);
    for (const diagnostic of blocking.slice(0, ECHO_LIMIT)) {
      console.error(`  ${formatCompileOrigin(diagnostic)} ${diagnostic.file}(${diagnostic.line},${diagnostic.column}): ${diagnostic.code} ${diagnostic.message}`);
    }
  }
  if (harness.length > 0) {
    console.error(`::error title=changed-test-types harness failure::the check itself failed (${harness.length}); see the step output`);
    for (const failure of harness.slice(0, ECHO_LIMIT)) {
      console.error(`  ${formatCompileOrigin(failure)} ${failure.code}: ${failure.message}`);
    }
  }
  if (resolved.verdict === VERDICT_BASE_UNRESOLVABLE) {
    const tried = (resolved.candidatesTried ?? []).slice(0, 8).join(", ") || "(no candidate names were available)";
    console.error(
      `::error title=changed-test-types comparison base unresolvable::verdict=${VERDICT_BASE_UNRESOLVABLE}: ` +
        (resolved.diffFailed
          ? `a comparison base resolved (${resolved.base}) but the diff read failed, so no change set could be read`
          : `none of the candidates tried (${tried}) proved a merge base with HEAD, so no diff could be read and the check cannot claim coverage`) +
        ". Give the Typecheck job's checkout fetch-depth: 0 (RUFU-825) or set FUSION_CHANGED_TEST_TYPES_BASE. A degraded run that prints a plain pass is the failure mode this check exists to remove.",
    );
  }
  if (context.length > 0) {
    console.log(`::warning title=changed-test-types context diagnostics::${context.length} diagnostic(s) outside the change set; reported for visibility only and did not fail this run`);
    for (const diagnostic of context.slice(0, ECHO_LIMIT)) {
      console.log(`  ${formatCompileOrigin(diagnostic)} ${diagnostic.file}(${diagnostic.line},${diagnostic.column}): ${diagnostic.code} ${diagnostic.message}`);
    }
  }
  if (routed.uncovered.length > 0) {
    const uncoveredDirs = [...new Set(routed.uncovered.map((relPath) => relPath.split("/").slice(0, 2).join("/")))];
    const gapReasons = coverage.notCovered
      .filter((entry) => uncoveredDirs.includes(entry.dir))
      .map((entry) => `${entry.dir}: ${entry.reason}`);
    emit(quiet, `::warning title=changed test files outside coverage::${routed.uncovered.length} changed test file(s) sit in packages this check does not compile: ${uncoveredDirs.slice(0, ECHO_LIMIT).join(", ")}`);
    for (const reason of gapReasons.slice(0, ECHO_LIMIT)) {
      emit(quiet, `  ${reason}`);
    }
  }
  if (routed.alreadyCovered.length > 0) {
    emit(quiet, `changed-test-types: ${routed.alreadyCovered.length} changed test file(s) need no extra program -- their packages already include test code in the blocking typecheck`);
  }
  if (resolved.diffFailed) {
    emit(quiet, "::warning title=changed-test-types diff read failed::the diff could not be read, so the working tree alone was checked; this run is coverage-degraded, not covered");
  }

  console.log(summary);
  process.exitCode = exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
