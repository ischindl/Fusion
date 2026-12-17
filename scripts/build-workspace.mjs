#!/usr/bin/env node
/*
FNXC:WorkspaceBuild 2026-06-30-00:00:
Root builds may skip unchanged plugin workspaces to keep local and CI feedback fast, but only after required dist outputs exist and a content hash proves plugin package inputs match the last successful plugin build. Non-plugin packages still build every run so the root command preserves the pre-existing recursive build contract outside plugins.

FNXC:WorkspaceBuild 2026-07-15-03:20:
Root `pnpm build` was pegging CPU for ~2 minutes even when nothing changed: non-plugin packages always rebuilt, CLI packaging always staged desktop + 15 plugins + DTS, and tsc had no incremental cache. Extend the content-hash skip cache to ALL workspace packages (not just plugins), support `--force` / `--full`, and default CLI packaging to a fast local mode (full package on CI or FUSION_CLI_FULL_PACKAGE=1).
*/

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import fg from "fast-glob";
import YAML from "yaml";
import {
  computeContentHash,
  createRepoContentSnapshot,
  defaultGitRunner,
  readJsonCache,
  selectInputFiles,
} from "./lib/content-hash.mjs";
import { DEFAULT_SLACK_MS } from "./lib/dist-freshness.mjs";
import {
  buildVerificationTargets,
  formatVerificationLines,
  readBuildManifest,
  verifyBuildArtifacts,
  writeBuildManifest,
} from "./lib/build-artifact-guard.mjs";
/*
FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
The build planner's new `stamp-missing` reason consumes the SAME composer/parser family the tsup
banner and the launcher write and read, so the planner can never demand a stamp shape the build
never emits or the launcher never accepts.
*/
import { defaultReadHeadWindow, evaluateBundleStamp } from "./lib/build-source-stamp.mjs";

/*
FNXC:WorkspaceBuild 2026-07-15-03:20:
Bump cache version when the skip contract expands from plugins-only to all packages so stale plugin-only entries cannot incorrectly interact with the broader skip set. File name stays plugin-build-cache.json for path stability under .fusion/cache.

FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
Bumped 2 -> 3. Entries written while `git ls-files -s` was truncated by spawnSync's default
1 MB maxBuffer record the ZERO-FILE digest (package-build-v2 prefix alone = d337ddb8…) as a
legitimate per-package sourceHash, so `entry.sourceHash === sourceHash` certifies a stale dist
as current forever. Those rows are not repairable in place: nothing stored alongside them says
what the package's real content was, and a hash that could not change has no recoverable value.
Discarding the whole cache is therefore the only honest remedy, and the bump is what performs it,
because readPluginBuildCache compares cache.version against this constant and returns an empty
cache when it differs. Accepted cost: the first build per worktree rebuilds everything once.
Keeping the prefix `package-build-v${BUILD_CACHE_VERSION}` derived from the same constant is what
keeps emptyScanDigest() consistent with the entries this version writes.
*/
export const BUILD_CACHE_VERSION = 3;
export const BUILD_CACHE_FILE = "plugin-build-cache.json";
export const ROOT_BUILD_EXCLUDED_PACKAGES = new Set(["@fusion/desktop", "@fusion/mobile"]);

/*
FNXC:BuildArtifactTrust 2026-11-24-11:21 (RUFU-1174):
ONE answer to "does a root build own the production of this package's artifact", shared by the build
(`planWorkspaceBuild` below) and by the artifact verifier (`scripts/verify-build-output.mjs`). Before
this the verifier re-derived its own selection and got it wrong in both directions, so the documented
deploy invocation `verify:build-output --scope 'packages/*'` refused a healthy tree: `--scope` skipped
the `hasBuild` filter entirely and the default branch never consulted `ROOT_BUILD_EXCLUDED_PACKAGES`.
The guarantee being enforced is that a package NO build will ever emit can never be reported on, because
`requiredPluginOutputs` maps every `src` TypeScript file onto a `dist` JavaScript file and falls back
to `dist/index.js` when it derives nothing, so a package with no build script is handed a required output
nobody can ever write, and the verifier answers `artifact-truth` `missing-output` (or
`no-required-outputs`) about a tree whose health was never part of that decision. A second copy of the predicate at the verifier is how the two
consumers drift again.
*/
export function isBuildResponsiblePackage(pkg) {
  return pkg?.hasBuild !== false && !ROOT_BUILD_EXCLUDED_PACKAGES.has(pkg?.name);
}
export const PACKAGE_BUILD_GLOBAL_INPUT_PATHS = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "tsconfig.base.json",
  "plugins/tsconfig.base.json",
  "scripts/build-workspace.mjs",
  "scripts/lib/content-hash.mjs",
];
/** @deprecated Use PACKAGE_BUILD_GLOBAL_INPUT_PATHS — kept for existing tests. */
export const PLUGIN_BUILD_GLOBAL_INPUT_PATHS = PACKAGE_BUILD_GLOBAL_INPUT_PATHS;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

/**
 * Resolve the plugin build cache under .fusion/cache as a repo-local build
 * artifact. The cache is only an optimization: missing, unreadable, or stale
 * entries force a plugin build rather than allowing a skip.
 *
 * @param {string} rootDir
 * @returns {string}
 */
/**
 * When this package was last recorded as built, in epoch ms, or null when no build has recorded it.
 *
 * FNXC:BuildArtifactTrust 2026-11-21-19:38 (RUFU-565): one reader for "a build has already run since
 * then", used by the mtime skip rule. It is the build's own record, not a file's mtime, which is why it
 * can settle a question the artifact's mtime keeps re-opening.
 */
export function recordedBuildTimeMs(cache, packageName) {
  const builtAt = cache?.entries?.[packageName]?.builtAt;
  const ms = Date.parse(builtAt ?? "");
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Newest mtime among a package's declared outputs, or -1 when none can be read.
 *
 * FNXC:BuildArtifactTrust 2026-11-21-21:15 (RUFU-565): this is the only way the build can tell "I wrote
 * these bytes" from "I ran and rewrote nothing", which is the difference between a manifest entry that
 * means something and one that Convicts the next healthy build. Unreadable outputs count as -1: the
 * entry then keeps this run's start, the conservative direction, and artifact-truth reports the file.
 */
export function newestRequiredOutputMtime(rootDir, requiredOutputs = []) {
  let newest = -1;
  for (const output of requiredOutputs) {
    try {
      const st = statSync(path.resolve(rootDir, output));
      if (st.isFile() && st.mtimeMs > newest) newest = st.mtimeMs;
    } catch {
      // Absent or unreadable: nothing to learn from this one.
    }
  }
  return newest;
}

export function pluginBuildCachePath(rootDir) {
  return path.join(rootDir, ".fusion", "cache", BUILD_CACHE_FILE);
}

/**
 * Read the plugin build cache, normalizing invalid or older formats to an empty
 * cache so a format bump rebuilds plugins once and then records fresh hashes.
 *
 * @param {string} rootDir
 * @returns {{ version: number, entries: Record<string, { sourceHash?: string, builtAt?: string }> }}
 */
export function readPluginBuildCache(rootDir) {
  const cache = readJsonCache(pluginBuildCachePath(rootDir), null);
  if (!cache || cache.version !== BUILD_CACHE_VERSION || typeof cache.entries !== "object") {
    return { version: BUILD_CACHE_VERSION, entries: {} };
  }
  return cache;
}

/**
 * Best-effort write for the plugin build cache. A successful package build must
 * not become a failed root build just because the local optimization cache is
 * not writable.
 *
 * @param {string} rootDir
 * @param {{ version: number, entries: Record<string, { sourceHash?: string, builtAt?: string }> }} cache
 */
export function writePluginBuildCache(rootDir, cache) {
  try {
    const cachePath = pluginBuildCachePath(rootDir);
    mkdirSync(path.dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cache, null, 2));
  } catch {
    // Best-effort optimization cache; the next run will rebuild missing entries.
  }
}

/**
 * Parse pnpm-workspace.yaml and return workspace package globs.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function readWorkspacePackagePatterns(rootDir) {
  const workspacePath = path.join(rootDir, "pnpm-workspace.yaml");
  const parsed = YAML.parse(readFileSync(workspacePath, "utf8"));
  return Array.isArray(parsed?.packages) ? parsed.packages.filter((entry) => typeof entry === "string") : [];
}

/**
 * Discover workspace package manifests from pnpm workspace patterns instead of
 * hard-coding the current plugin list.
 *
 * @param {string} rootDir
 * @param {string[]} [patterns]
 * @returns {{ name: string, dir: string, manifest: object, hasBuild: boolean, isPlugin: boolean, requiredOutputs: string[], inputPaths: string[] }[]}
 */
export function discoverWorkspacePackages(rootDir, patterns = readWorkspacePackagePatterns(rootDir)) {
  const manifestPatterns = patterns.map((pattern) => `${pattern.replace(/\/$/, "")}/package.json`);
  const manifestPaths = fg.sync(manifestPatterns, {
    cwd: rootDir,
    onlyFiles: true,
    unique: true,
    dot: false,
    ignore: ["**/node_modules/**"],
  }).sort((a, b) => a.localeCompare(b));

  const packages = [];
  for (const manifestPath of manifestPaths) {
    const manifest = JSON.parse(readFileSync(path.join(rootDir, manifestPath), "utf8"));
    if (typeof manifest.name !== "string" || !manifest.name) continue;
    const dir = path.dirname(manifestPath).replaceAll(path.sep, "/");
    packages.push({
      name: manifest.name,
      dir,
      manifest,
      hasBuild: typeof manifest.scripts?.build === "string",
      isPlugin: isPluginPackageDir(dir),
      requiredOutputs: requiredPluginOutputs(rootDir, dir, manifest),
      inputPaths: [dir],
    });
  }

  const packagesByName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  for (const pkg of packages) {
    // FNXC:WorkspaceBuild 2026-07-15-03:20: Hash inputs for every package (plugins and non-plugins) so core/engine/dashboard/cli can skip when unchanged.
    pkg.inputPaths = collectPackageHashInputPaths(pkg, packagesByName);
  }

  return packages;
}

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

function declaredDependencyNames(manifest) {
  return DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest?.[field] ?? {}));
}

/**
 * Resolve a package's content-hash input directories. Include local workspace
 * dependency directories and root build config/tooling files as invalidators so
 * skipping cannot hide a compile break against changed shared package types,
 * TypeScript settings, pnpm resolution, or build wrapper behavior.
 *
 * FNXC:WorkspaceBuild 2026-06-30-00:00:
 * Plugin skip decisions must include declared local workspace dependencies and
 * root build config/tooling in the content hash, not just the plugin package
 * directory, because root pnpm builds previously recompiled plugins after shared
 * package API/type changes and root TypeScript/build-tooling changes.
 *
 * FNXC:WorkspaceBuild 2026-07-15-03:20:
 * Same contract now applies to non-plugin packages so unchanged core/engine/
 * dashboard/cli skip the multi-minute full rebuild.
 *
 * @param {object} pkg
 * @param {Map<string, object>} packagesByName
 * @returns {string[]}
 */
export function collectPackageHashInputPaths(pkg, packagesByName) {
  const inputPaths = new Set([...PACKAGE_BUILD_GLOBAL_INPUT_PATHS, pkg.dir]);
  const seen = new Set();
  const visit = (current) => {
    if (seen.has(current.name)) return;
    seen.add(current.name);
    for (const dependencyName of declaredDependencyNames(current.manifest)) {
      const dependency = packagesByName.get(dependencyName);
      if (!dependency) continue;
      inputPaths.add(dependency.dir);
      visit(dependency);
    }
  };
  visit(pkg);
  return [...inputPaths].sort((a, b) => a.localeCompare(b));
}

/** @deprecated Use collectPackageHashInputPaths */
export function collectPluginHashInputPaths(pkg, packagesByName) {
  return collectPackageHashInputPaths(pkg, packagesByName);
}

/**
 * Plugin workspaces live under plugins/ (including plugins/examples/). This
 * directory classification keeps future plugin packages covered by the skip
 * cache without requiring a code edit for each new package name.
 *
 * @param {string} dir
 * @returns {boolean}
 */
export function isPluginPackageDir(dir) {
  return dir === "plugins" || dir.startsWith("plugins/");
}

function distPathFromExportValue(value) {
  if (typeof value !== "string") return null;
  if (value.startsWith("./dist/")) return value.slice(2);
  if (!value.startsWith("./src/")) return null;
  const withoutPrefix = value.slice("./src/".length);
  if (/\.d\.[cm]?ts$/.test(withoutPrefix)) return null;
  if (!/\.[cm]?[tj]sx?$/.test(withoutPrefix)) return null;
  return path.posix.join("dist", withoutPrefix.replace(/\.[cm]?[tj]sx?$/, ".js"));
}

function collectDistExports(exportsField, outputPaths = new Set()) {
  if (typeof exportsField === "string") {
    const output = distPathFromExportValue(exportsField);
    if (output) outputPaths.add(output);
    return outputPaths;
  }
  if (!exportsField || typeof exportsField !== "object") return outputPaths;
  for (const value of Object.values(exportsField)) {
    if (typeof value === "string") {
      const output = distPathFromExportValue(value);
      if (output) outputPaths.add(output);
    } else {
      collectDistExports(value, outputPaths);
    }
  }
  return outputPaths;
}

function collectDistEntrypoints(manifest, outputPaths = new Set()) {
  for (const key of ["main", "module", "types"] ) {
    const output = distPathFromExportValue(manifest[key]);
    if (output) outputPaths.add(output);
  }
  if (typeof manifest.bin === "string") {
    const output = distPathFromExportValue(manifest.bin);
    if (output) outputPaths.add(output);
  } else if (manifest.bin && typeof manifest.bin === "object") {
    for (const value of Object.values(manifest.bin)) {
      const output = distPathFromExportValue(value);
      if (output) outputPaths.add(output);
    }
  }
  return outputPaths;
}

/**
 * Infer the required plugin build outputs. Exported dist paths are required as
 * declared, and source entrypoints are mapped to their dist JS counterparts so
 * packages that export source during development still cannot be skipped when
 * their tsc output is absent.
 *
 * @param {string} rootDir
 * @param {string} dir
 * @param {object} manifest
 * @returns {string[]}
 */
export function requiredPluginOutputs(rootDir, dir, manifest) {
  const outputs = collectDistEntrypoints(manifest, collectDistExports(manifest.exports));
  const buildScript = typeof manifest.scripts?.build === "string" ? manifest.scripts.build : "";
  /*
  FNXC:WorkspaceBuild 2026-07-15-03:50:
  Bundlers (tsup/esbuild without tsc) emit entry bundles only — never per-source dist mirrors.
  Mapping src/** → dist/** for @runfusion/fusion made every warm build report missing-output and
  force a full CLI rebuild. Only tsc-style packages require per-file dist outputs.
  */
  const isBundledPackage =
    /\b(tsup|esbuild)\b/.test(buildScript) && !/\btsc\b/.test(buildScript);

  if (!isBundledPackage) {
    const sourceFiles = fg.sync(["src/**/*.{ts,tsx,mts,cts}"], {
      cwd: path.join(rootDir, dir),
      onlyFiles: true,
      unique: true,
      ignore: [
        "**/*.d.ts",
        "**/*.test.*",
        "**/__tests__/**",
        "**/__test-utils__/**",
        "**/node_modules/**",
        "**/dist/**",
      ],
    });
    for (const sourceFile of sourceFiles) {
      outputs.add(sourceFile.replace(/^src\//, "dist/").replace(/\.[cm]?[tj]sx?$/, ".js"));
    }
  }
  if (buildScript.includes("copy-css")) {
    const cssFiles = fg.sync(["src/**/*.css"], {
      cwd: path.join(rootDir, dir),
      onlyFiles: true,
      unique: true,
      ignore: ["**/node_modules/**", "**/dist/**"],
    });
    for (const cssFile of cssFiles) {
      outputs.add(cssFile.replace(/^src\//, "dist/"));
    }
  }
  /*
  FNXC:WorkspaceBuild 2026-07-15-03:20:
  Dashboard client is produced by Vite into dist/client (from app/), not by mapping package src to dist.
  Require the client index so a warm tsc-only dist cannot skip a missing UI build.
  */
  if (/\bvite\b/.test(buildScript)) {
    outputs.add("dist/client/index.html");
  }
  if (manifest.name === "@runfusion/fusion") {
    outputs.add("dist/bin.js");
    outputs.add("dist/extension.js");
  }
  /*
  FNXC:SchemaAssetPairing 2026-11-17-16:23 (RUFU-548):
  Core's build now stages its migration SQL (bare `tsc` never copied `.sql`, which is how a
  built `@fusion/core` could declare a SCHEMA_BASELINE_VERSION its dist assets could not
  honor). Registering the baseline asset as a required output closes the warm-skip hole: a
  dist whose JavaScript predates staging (or whose migrations were deleted) still presents
  every tsc-mapped `.js` and a matching source hash, so without this line the skip cache
  would call a migration-less dist fresh and never run the new staging step.
  `0000_initial.sql` is the baseline filename, not a ceiling version — it never changes as
  migrations land, keeping the guard value-agnostic like the validator.
  */
  if (manifest.name === "@fusion/core") {
    outputs.add("dist/postgres/migrations/0000_initial.sql");
  }
  if (outputs.size === 0) outputs.add("dist/index.js");
  return [...outputs].sort((a, b) => a.localeCompare(b)).map((output) => path.posix.join(dir, output));
}

/** Alias — required outputs apply to every workspace package, not only plugins. */
export const requiredPackageOutputs = requiredPluginOutputs;

/**
 * Compute a package input hash using the shared git-backed content hash.
 * Returns null when git is unavailable; callers must build rather than skip in
 * that case.
 *
 * @param {object} pkg
 * @param {string} rootDir
 * @param {object} [options]
 * @param {(args: string[], cwd: string) => string|null} [options.gitFn]
 * @param {ReturnType<typeof createRepoContentSnapshot>} [options.snapshot]
 * @returns {string|null}
 */
export function computePackageSourceHash(pkg, rootDir, { gitFn = defaultGitRunner, snapshot } = {}) {
  const probe = gitFn(["rev-parse", "--is-inside-work-tree"], rootDir);
  if (probe !== "true") return null;
  return computeContentHash({
    rootDir,
    inputPaths: pkg.inputPaths?.length ? pkg.inputPaths : [pkg.dir],
    versionPrefix: `package-build-v${BUILD_CACHE_VERSION}`,
    gitFn,
    snapshot,
  });
}

/** @deprecated Use computePackageSourceHash */
export function computePluginSourceHash(pkg, rootDir, options) {
  return computePackageSourceHash(pkg, rootDir, options);
}

/**
 * The files the shared content hash selects from THIS PACKAGE'S OWN directory.
 *
 * Narrower than the hash input set on purpose (which also folds in root globals
 * and transitive workspace dependencies). Two decisions consume one selection so
 * they cannot disagree about what "this package's own inputs" means: the proof
 * that a package's content is knowable at all, and the mtime cross-check that
 * contradicts a hash-derived skip.
 *
 * `scanFailed: true` means the answer is unknown, never "no inputs"; callers must
 * not treat that shape as an empty package.
 *
 * @param {object} pkg
 * @param {string} rootDir
 * @param {object} [options]
 * @param {(args: string[], cwd: string) => string|null} [options.gitFn]
 * @param {ReturnType<typeof createRepoContentSnapshot>} [options.snapshot]
 * @returns {{ scanFailed: boolean, files: string[] }}
 */
export function packageOwnInputFiles(pkg, rootDir, { gitFn = defaultGitRunner, snapshot } = {}) {
  const { scanFailed, files } = selectInputFiles({ rootDir, inputPaths: [pkg.dir], gitFn, snapshot });
  return { scanFailed, files };
}

/**
 * The escape-hatch env var for the mtime cross-check, read at the decision seam in
 * `main()`. CI sets it on the two workflows that restore `dist` from `actions/cache`:
 * there an archive's mtimes describe the transport, so the check would measure the cache
 * action instead of the source. See `.github/workflows/pr-checks.yml`.
 */
export const SKIP_MTIME_CHECK_ENV = "FUSION_BUILD_SKIP_MTIME_CHECK";

/** Default stat seam: mtimeMs of a path, or null when it cannot be measured. */
function defaultStatMtimeMs(absPath) {
  try {
    return statSync(absPath).mtimeMs;
  } catch {
    return null;
  }
}

/*
 * Shares one mtime memo across a run so N packages over overlapping input sets pay one
 * stat() per path instead of N. `statMemo` is owned by the caller (planWorkspaceBuild
 * creates exactly one per plan pass); an omitted memo still works, it just does not share.
 */
function memoizedStat(statFn, statMemo) {
  if (!statMemo) return statFn;
  return (absPath) => {
    if (statMemo.has(absPath)) return statMemo.get(absPath);
    const ms = statFn(absPath);
    statMemo.set(absPath, ms);
    return ms;
  };
}

/**
 * Own-directory inputs that provably POSTDATE this package's oldest required output.
 *
 * Newest own input versus OLDEST required output: a single emitted file older than a
 * source file is enough to prove the artifact cannot contain that source. `dist-freshness.mjs`
 * uses newest-src versus newest-DIST for its warning, which cannot prove that, and this
 * function is not a second warning authority — it decides a skip and nothing else.
 *
 * An output whose mtime cannot be measured is a violation, not a pass: a check that
 * defaults to "skip" on unreadable evidence is the shape that shipped the stale dist.
 * Returns at most one entry — the first proven violation — because one is sufficient
 * to decide and the caller must not pay for a full walk of a large dist.
 *
 * This package's own required outputs are removed from the input side. A package that
 * TRACKS its dist (a committed plugin build output, an installed-package layout) would
 * otherwise compare one emitted file against the oldest emitted file, and any spread
 * wider than the slack between two outputs of the same build reads as a stale artifact
 * forever — a permanent false rebuild. Inputs and outputs must be disjoint sets before
 * one is compared against the other.
 *
 * @param {object} pkg
 * @param {string} rootDir
 * @param {{ scanFailed: boolean, files: string[] }} own  Selection from packageOwnInputFiles.
 * @param {object} [options]
 * @param {(absPath: string) => number|null} [options.statFn]
 * @param {number} [options.slackMs]
 * @returns {string[]} Violating own-input paths (empty when the skip may stand).
 */
export function staleInputsAgainstOutputs(pkg, rootDir, own, { statFn = defaultStatMtimeMs, slackMs = DEFAULT_SLACK_MS, builtSinceMs = null } = {}) {
  if (own.scanFailed || own.files.length === 0) return [];
  const outputPaths = new Set(pkg.requiredOutputs);
  /*
  FNXC:BuildArtifactTrust 2026-11-21-19:38 (RUFU-565):
  An input older than a recorded build cannot prove that build left a stale output: the build already
  ran against exactly these bytes, and what it wrote is all there is to have. Without that cut-off this
  rule never converges — measured, not predicted: `touch`ing a package's sources (mtimes move, content
  does not) put `@fusion/core` into `stale-output` on three consecutive runs, because `tsc --incremental`
  rewrote zero files, so the output mtime never caught up with a source mtime that nothing was going to
  change. One extra rebuild per touch is the documented price of the mtime signal; an extra rebuild per
  build forever is a broken cache, and a cache that never goes green is a cache people delete.
  */
  const coveredByRecordedBuild = (ms) => builtSinceMs !== null && ms <= builtSinceMs + slackMs;
  let oldestOutputMs = Infinity;
  let oldestOutput = null;
  for (const output of pkg.requiredOutputs) {
    const ms = statFn(path.join(rootDir, output));
    if (ms === null || !Number.isFinite(ms)) {
      return [`${pkg.requiredOutputs[0]} (mtime unmeasurable)`];
    }
    if (ms < oldestOutputMs) {
      oldestOutputMs = ms;
      oldestOutput = output;
    }
  }
  if (oldestOutput === null) return [];
  for (const input of own.files) {
    if (outputPaths.has(input)) continue;
    const ms = statFn(path.join(rootDir, input));
    if (ms === null) continue; // Vanished or unreadable input: the content hash already covers it.
    if (coveredByRecordedBuild(ms)) continue;
    if (ms - oldestOutputMs > slackMs) return [input];
  }
  return [];
}

/**
 * Explain whether a package must be built. A skip requires every required
 * output to exist plus a matching successful-build source hash.
 *
 * @param {object} pkg
 * @param {object} options
 * @param {string} options.rootDir
 * @param {{ entries?: Record<string, { sourceHash?: string }> }} options.cache
 * @param {(p: string) => boolean} [options.existsFn]
 * @param {(args: string[], cwd: string) => string|null} [options.gitFn]
 * @param {ReturnType<typeof createRepoContentSnapshot>} [options.snapshot]
 * @param {boolean} [options.force]
 * @param {(absPath: string) => number|null} [options.statFn]  mtime seam for the stale-output cross-check.
 * @param {Map<string, number|null>} [options.statMemo]  One shared mtime memo per run.
 * @param {boolean} [options.skipMtimeCheck]  Opt out of the mtime cross-check only (FUSION_BUILD_SKIP_MTIME_CHECK).
 * @param {(absPath: string, maxBytes: number) => string|null} [options.readStampHeadWindow]  Stamp head-read seam (RUFU-1184).
 * @returns {{ shouldBuild: boolean, reason: string, sourceHash: string|null, missingOutputs: string[], staleOutputs?: string[] }}
 */
export function evaluatePackageBuild(pkg, { rootDir, cache, existsFn = existsSync, gitFn = defaultGitRunner, snapshot, force = false, statFn = defaultStatMtimeMs, statMemo, skipMtimeCheck = false, readStampHeadWindow = defaultReadHeadWindow } = {}) {
  const measuredStat = memoizedStat(statFn, statMemo);
  const missingOutputs = pkg.requiredOutputs.filter((output) => !existsFn(path.join(rootDir, output)));
  const sourceHash = computePackageSourceHash(pkg, rootDir, { gitFn, snapshot });
  if (force) return { shouldBuild: true, reason: "force", sourceHash, missingOutputs };
  if (missingOutputs.length > 0) return { shouldBuild: true, reason: "missing-output", sourceHash, missingOutputs };
  /*
  FNXC:WorkspaceBuildCache 2026-10-15-20:46 (RUFU-565):
  Both null sources build, but they are named apart because the operator action differs:
  'no-git-hash' is expected outside a checkout (mtime/always-build is the design), while
  'git-scan-failed' means the cache could not be trusted INSIDE a work tree — that is the
  RUFU-565 shape, and a run that rebuilds everything for that reason is behaving correctly
  but needs the underlying git scan fixed. Naming it keeps a green rebuild from hiding it.
  */
  if (sourceHash === null) {
    const reason = snapshot?.scanFailed ? "git-scan-failed" : "no-git-hash";
    return { shouldBuild: true, reason, sourceHash, missingOutputs };
  }
  /*
  FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
  A hash that CANNOT change is not evidence of unchanged content, it is evidence that nothing
  was read. `computeContentHash` digests the version prefix and then one group per selected
  file, so a selection of zero files digests to exactly emptyScanDigest(rootDir) and every
  package in that state shares one value regardless of its sources — the 2026-10-05 incident
  digest, d337ddb8…. This is `unproven-content`, named apart from `git-scan-failed` (the
  repo-wide scan was unreadable) and `no-git-hash` (not a checkout at all): here the scan
  SUCCEEDED and reported nothing for this package, which no run-level detector sees.

  Keyed on the resulting digest, not on `pkg.inputPaths.length`, because a zero-match selection
  (a renamed or deleted package dir) arrives with a non-empty input-path list and an empty
  selection; only the digest sees that. The same check is repeated against the package's own
  selection below so a package that selects nothing inside its own directory but still digests
  root globals is likewise unknown.
  */
  const degenerateDigest = emptyScanDigest(rootDir);
  if (sourceHash === degenerateDigest) {
    return { shouldBuild: true, reason: "unproven-content", sourceHash, missingOutputs };
  }
  const entry = cache?.entries?.[pkg.name];
  if (!entry?.sourceHash) return { shouldBuild: true, reason: "no-cache", sourceHash, missingOutputs };
  /*
  FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
  The per-package poison rule: a cached entry equal to the zero-file digest is NEVER a match,
  decided at the decision site rather than only by run-level `detectPoisonedSkipHash`, whose
  `>= 2 skipped packages` arity cannot see one blinded package (measured: one package, reason
  'unchanged', detector silent). Kept as a term of the match expression instead of a separate
  early return so no future reordering can make a blinded entry matchable again; the verdict
  stays `changed-inputs`, which is what a cache claim contradicted by real content means.
  */
  if (entry.sourceHash !== sourceHash || entry.sourceHash === degenerateDigest) {
    return { shouldBuild: true, reason: "changed-inputs", sourceHash, missingOutputs };
  }
  /*
  FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
  Same unknown, second shape: the package selects no files inside its OWN directory even though
  the wide hash input set (root globals + transitive workspace deps) digests to something real.
  Such a package's identity comes only from files that are not its own, so 'unchanged' would be
  a claim about its dependencies. Reached only by a package that would otherwise skip, so the
  cost is one pure-JS filter over an already-shared snapshot per would-be-skip, never a rebuild
  path and never an extra git spawn when a snapshot is shared (the root build always shares one).
  */
  const own = packageOwnInputFiles(pkg, rootDir, { gitFn, snapshot });
  if (!own.scanFailed && own.files.length === 0) {
    return { shouldBuild: true, reason: "unproven-content", sourceHash, missingOutputs };
  }
  /*
  FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
  The hash-independent second signal. A content hash answers "has this package's content moved
  since the build that recorded it"; it cannot answer "is the artifact on disk actually that
  build", because a blinded hash and a genuine no-op hash are the same kind of value. So before
  returning `unchanged`, compare mtimes: if any of THIS PACKAGE'S OWN inputs is newer than the
  OLDEST required output, the output provably predates an input and cannot contain it.

  Deliberately different from computeDistStaleness (dist-freshness.mjs), which compares the
  newest src against the NEWEST dist to emit a human WARNING. Deciding a skip needs the oldest
  output: one emitted file older than a source is enough to prove the artifact is stale.

  Scoped to the package's own directory, not the wide hash selection, on purpose. Over the wide
  set, any mtime-only touch of pnpm-lock.yaml, a root tsconfig, or an unrelated dependency would
  turn into a full-workspace rebuild — the ~2 minute cost this cache exists to absorb. The
  incident shape (merged edits inside the package's own sources) is caught by the narrow set, and
  a changed dependency still rebuilds through the content hash above, not through this check.

  Honest limitation: mtime cannot distinguish "content changed and the hash was blind" from
  "content identical, mtimes rewritten by a checkout, a branch switch back, or a touch". The rule
  converts an unbounded class of wrong artifacts into one extra rebuild per such event. A repo-age
  heuristic was the rejected alternative: unverifiable at decision time and silently self-disabling.
  */
  const staleOutputs = skipMtimeCheck
    ? []
    : staleInputsAgainstOutputs(pkg, rootDir, own, { statFn: measuredStat, builtSinceMs: recordedBuildTimeMs(cache, pkg.name) });
  if (staleOutputs.length > 0) {
    return { shouldBuild: true, reason: "stale-output", sourceHash, missingOutputs, staleOutputs };
  }
  /*
  FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
  A matching content hash proves the SOURCES have not moved since the build that recorded them;
  it cannot prove that recorded build wrote a source-identity stamp into the bundle. The CLI is the
  one package whose launcher re-proves that stamp against the live HEAD at every entry, so a CLI
  output set with no stamp would make the launcher's remedy sentence ("run pnpm build") lie on
  exactly the tree the card was filed for: fast mode may skip @runfusion/fusion, the un-stamped
  bundle stays un-stamped, and the drift notice never fires because there is nothing to compare.
  `stamp-missing` is therefore a STRICTER skip decision, never an opt-in: it applies only to the
  CLI package, only to its real required `.js` outputs, and only on the would-be-skip path. A
  stamp with `sourceCommit=null` (a git-less build host) is a recorded fact and stays a skip (D4);
  every non-CLI package's decision is byte-identical to before.
  */
  if (pkg.name === "@runfusion/fusion") {
    const unstamped = pkg.requiredOutputs
      .filter((output) => output.endsWith(".js"))
      .find((output) => evaluateBundleStamp({ absPath: path.join(rootDir, output), readHeadWindow: readStampHeadWindow }).missing);
    if (unstamped) {
      return { shouldBuild: true, reason: "stamp-missing", sourceHash, missingOutputs };
    }
  }
  return { shouldBuild: false, reason: "unchanged", sourceHash, missingOutputs };
}

/** @deprecated Use evaluatePackageBuild */
export function evaluatePluginBuild(pkg, options) {
  return evaluatePackageBuild(pkg, options);
}

/**
 * Digest a package-build hash would produce from a scan that saw zero files.
 *
 * Exported because the poison detector below compares against it, and a test can pin that
 * the value is stable per BUILD_CACHE_VERSION rather than recomputed ad hoc.
 *
 * @param {string} [rootDir]
 * @returns {string}
 */
export function emptyScanDigest(rootDir = repoRoot) {
  return computeContentHash({
    rootDir,
    inputPaths: [],
    versionPrefix: `package-build-v${BUILD_CACHE_VERSION}`,
    snapshot: {
      trackedByPath: new Map(),
      dirtyPaths: new Set(),
      untrackedPaths: new Set(),
      scanFailed: false,
    },
  });
}

/*
FNXC:WorkspaceBuildCache 2026-10-15-20:46 (RUFU-565):
Distinct packages have distinct input sets, so a REAL content hash is never shared between two of
them. One hash shared by every skipped package, equal to the digest of a zero-file scan, is the
signature of the RUFU-565 poisoning: `git ls-files -s` failed (past maxBuffer, git unavailable,
a repo grown past the cap) and every package hashed nothing. The cache then reports a three-day-old
dist as current on a green exit 0, which is how a stale artifact reached production twice.

Returns the shared digest, or null when the evidence is ordinary.

@param {object[]} skippedPackages @param {{ sourceHash?: string|null }[]}
@param {{ rootDir?: string }} [options]
@returns {string|null}
*/
export function detectPoisonedSkipHash(skippedPackages, { rootDir = repoRoot } = {}) {
  if ((skippedPackages?.length ?? 0) < 2) return null;
  const hashes = new Set(skippedPackages.map((pkg) => pkg.sourceHash).filter(Boolean));
  if (hashes.size !== 1) return null;
  const [shared] = [...hashes];
  return shared === emptyScanDigest(rootDir) ? shared : null;
}

/**
 * Plan the root build. Every buildable workspace package (plugins and non-plugins)
 * is planned only when the content-hash cache says inputs changed or required
 * outputs/cache entries are missing. Desktop/mobile stay excluded.
 *
 * @param {object} options
 * @param {string} [options.rootDir]
 * @param {object[]} [options.packages]
 * @param {ReturnType<typeof readPluginBuildCache>} [options.cache]
 * @param {(p: string) => boolean} [options.existsFn]
 * @param {(args: string[], cwd: string) => string|null} [options.gitFn]
 * @param {ReturnType<typeof createRepoContentSnapshot>} [options.snapshot]
 * @param {boolean} [options.force]
 * @param {(absPath: string) => number|null} [options.statFn]
 * @param {boolean} [options.skipMtimeCheck]
 * @returns {{ plannedPackages: object[], skippedPackages: object[], skippedPlugins: object[], excludedPackages: object[], packageEvaluations: Map<string, object>, pluginEvaluations: Map<string, object> }}
 */
export function planWorkspaceBuild({ rootDir = repoRoot, packages = discoverWorkspacePackages(rootDir), cache = readPluginBuildCache(rootDir), existsFn = existsSync, gitFn = defaultGitRunner, snapshot, force = false, statFn = defaultStatMtimeMs, skipMtimeCheck = false } = {}) {
  const plannedPackages = [];
  const skippedPackages = [];
  const excludedPackages = [];
  const packageEvaluations = new Map();
  /*
  FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
  One mtime memo per plan pass. Only packages that would otherwise skip reach the stat walk, so
  a run that rebuilds everything pays nothing extra and a fully warm run stats each path once.
  */
  const statMemo = new Map();

  for (const pkg of packages) {
    /*
    FNXC:BuildArtifactTrust 2026-11-24-11:21 (RUFU-1174):
    The two decisions this loop already made (`!hasBuild` continue, then the exclusion set) are now the
    one exported predicate, so the verifier's selection and this plan cannot disagree about build
    responsibility. `excludedPackages` reporting is unchanged: only a package that DOES declare a build
    script and is deliberately excluded lands there - a package with no build script was never a build
    candidate and stays unreported, exactly as before.
    */
    if (!isBuildResponsiblePackage(pkg)) {
      if (pkg.hasBuild) excludedPackages.push(pkg);
      continue;
    }
    const evaluation = evaluatePackageBuild(pkg, { rootDir, cache, existsFn, gitFn, snapshot, force, statFn, statMemo, skipMtimeCheck });
    packageEvaluations.set(pkg.name, evaluation);
    if (evaluation.shouldBuild) {
      plannedPackages.push({ ...pkg, buildReason: evaluation.reason, sourceHash: evaluation.sourceHash });
    } else {
      skippedPackages.push({ ...pkg, buildReason: evaluation.reason, sourceHash: evaluation.sourceHash });
    }
  }

  // Back-compat: callers/tests that only inspect skippedPlugins keep working.
  const skippedPlugins = skippedPackages.filter((pkg) => pkg.isPlugin);
  return {
    plannedPackages,
    skippedPackages,
    skippedPlugins,
    excludedPackages,
    packageEvaluations,
    pluginEvaluations: packageEvaluations,
  };
}

/**
 * Build all planned packages through pnpm filters so each package's existing
 * build script and workspace dependency behavior remain intact.
 *
 * @param {object[]} plannedPackages
 * @param {string} rootDir
 * @param {(command: string, args: string[], options: object) => { status: number|null }} [spawnFn]
 * @returns {{ status: number, packageNames: string[] }}
 */
export function runPlannedBuilds(plannedPackages, rootDir, spawnFn = spawnSync, { fullPackage = false, env = process.env } = {}) {
  if (plannedPackages.length === 0) return { status: 0, packageNames: [] };
  const packageNames = plannedPackages.map((pkg) => pkg.name);
  const args = [...packageNames.flatMap((name) => ["--filter", name]), "build"];
  /*
   * FNXC:WorkspaceBuild 2026-07-02-15:10:
   * On Windows `pnpm` resolves to a `.cmd` shim; Node refuses to spawn .cmd/.bat without a
   * shell (ENOENT / EINVAL since CVE-2024-27980). Without shell:true the root build failed
   * with `spawn pnpm ENOENT` on Windows. The args are workspace filters + package names
   * (no spaces or shell metacharacters), so shell quoting is safe.
   *
   * FNXC:WorkspaceBuild 2026-07-15-03:20:
   * Propagate FUSION_CLI_FULL_PACKAGE so @runfusion/fusion tsup stages desktop + bundled
   * plugins + DTS only when root build was invoked with --full (or CI already set the env).
   * Day-to-day local builds skip that multi-minute packaging tail.
   */
  const childEnv = {
    ...env,
    ...(fullPackage ? { FUSION_CLI_FULL_PACKAGE: "1" } : {}),
  };
  const result = spawnFn("pnpm", args, {
    cwd: rootDir,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: childEnv,
  });
  return { status: result.status ?? 1, packageNames };
}

/**
 * Record hashes for packages that built successfully (plugins and non-plugins).
 *
 * @param {object[]} builtPackages
 * @param {object} options
 * @param {string} options.rootDir
 * @param {ReturnType<typeof readPluginBuildCache>} options.cache
 * @param {(args: string[], cwd: string) => string|null} [options.gitFn]
 */
export function recordSuccessfulPackageBuilds(builtPackages, { rootDir, cache, gitFn = defaultGitRunner } = {}) {
  const nextCache = { version: BUILD_CACHE_VERSION, entries: { ...(cache?.entries ?? {}) } };
  let changed = false;
  const snapshot = createRepoContentSnapshot({ rootDir, gitFn });
  for (const pkg of builtPackages) {
    const sourceHash = computePackageSourceHash(pkg, rootDir, { gitFn, snapshot });
    if (sourceHash === null) continue;
    /*
    FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
    A zero-file digest must never be PERSISTED, only refused. Recording it is what made the
    2026-10-05 incident permanent rather than one bad build: the `--force` rebuild fixed the
    artifact while the cache kept the shared blind value for whatever came next. The evaluator
    refuses to skip on this value; withholding it here means the value also never becomes a
    future entry, so a scan that goes blind again degrades to rebuild-everything instead of
    rebuilding the trust of a stale dist.
    */
    if (sourceHash === emptyScanDigest(rootDir)) continue;
    nextCache.entries[pkg.name] = { sourceHash, builtAt: new Date().toISOString() };
    changed = true;
  }
  if (changed) writePluginBuildCache(rootDir, nextCache);
}

/** @deprecated Use recordSuccessfulPackageBuilds */
export function recordSuccessfulPluginBuilds(builtPackages, options) {
  return recordSuccessfulPackageBuilds(builtPackages, options);
}

function formatPlanLine(pkg) {
  return `${pkg.name} (${pkg.buildReason})`;
}

/*
 * FNXC:WorkspaceBuild 2026-07-10-15:40:
 * FN-7779 stale-plugin-dist: `--plugins-only` narrows the plan to plugin
 * packages so the fast `pnpm dev dashboard` prebuild can incrementally rebuild
 * ONLY changed plugins (reusing the content-hash skip cache) without also
 * rebuilding every non-plugin workspace package. Plugins load their built
 * dist/ at runtime, so a never-rebuilt plugin dist silently runs phantom-old
 * code — exactly the Grok "messages aren't sending" wrong-CLI-flags failure.
 *
 * FNXC:WorkspaceBuild 2026-07-15-03:20:
 * `--force` rebuilds every package ignoring the skip cache. `--full` sets
 * FUSION_CLI_FULL_PACKAGE for the CLI packaging path (desktop + plugins + DTS).
 */
/**
 * FNXC:WorkspaceBuild 2026-07-15-03:25 / 2026-07-15-09:05:
 * Mirror packages/cli wantsFullCliPackage so build-workspace and tsup agree on when
 * full CLI packaging runs. CLI enables full via FUSION_CLI_FULL_PACKAGE, CI=true, or prepack;
 * root also enables via --full. Explicit FUSION_CLI_FULL_PACKAGE=0/false opts out.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ fullFlag?: boolean }} [options]
 * @returns {boolean}
 */
export function wantsFullCliPackage(env = process.env, { fullFlag = false } = {}) {
  const explicit = env.FUSION_CLI_FULL_PACKAGE;
  if (explicit === "0" || explicit === "false") return false;
  if (explicit === "1" || explicit === "true") return true;
  if (fullFlag) return true;
  if (env.CI === "true" || env.CI === "1") return true;
  if (env.npm_lifecycle_event === "prepack") return true;
  return false;
}

/**
 * FNXC:WorkspaceBuild 2026-07-15-08:15:
 * Greptile P1: a warm fast build caches CLI after emitting only bin.js/extension.js.
 * Full packaging modes must still run tsup so desktop/plugins/DTS stage. Force-include
 * @runfusion/fusion whenever full packaging is active, even if content-hash says skip.
 *
 * FNXC:WorkspaceBuild 2026-07-15-09:05:
 * fullPackage must include env-driven modes (CI / FUSION_CLI_FULL_PACKAGE), not only --full.
 */
export function ensureFullPackageCliPlanned(plannedPackages, skippedPackages, { fullPackage = false } = {}) {
  if (!fullPackage) {
    return { plannedPackages, skippedPackages };
  }
  const cliName = "@runfusion/fusion";
  if (plannedPackages.some((pkg) => pkg.name === cliName)) {
    return { plannedPackages, skippedPackages };
  }
  const skippedCli = (skippedPackages ?? []).find((pkg) => pkg.name === cliName);
  if (!skippedCli) {
    return { plannedPackages, skippedPackages };
  }
  return {
    plannedPackages: [
      ...plannedPackages,
      { ...skippedCli, buildReason: "full-package", sourceHash: skippedCli.sourceHash },
    ],
    skippedPackages: (skippedPackages ?? []).filter((pkg) => pkg.name !== cliName),
  };
}

export function main({
  rootDir = repoRoot,
  spawnFn = spawnSync,
  gitFn = defaultGitRunner,
  pluginsOnly = false,
  force = false,
  fullPackage = false,
  env = process.env,
  verifyMarkers = [],
  nowFn = () => new Date(),
} = {}) {
  /*
  FNXC:WorkspaceBuild 2026-07-15-09:05:
  Align with CLI tsup wantsFullCliPackage: --full OR CI OR FUSION_CLI_FULL_PACKAGE (unless explicitly 0).
  */
  const effectiveFullPackage = wantsFullCliPackage(env, { fullFlag: fullPackage });
  /*
  FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565):
  Captured BEFORE anything can spawn a build, because it is the baseline every emitted output of this
  run must postdate. A value taken after `runPlannedBuilds` would be a baseline no output could ever
  satisfy, and the guard would answer `unverified` for exactly the packages it exists to check.
  */
  const buildStartedAt = nowFn();
  /*
  FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
  The single documented opt-out for the mtime cross-check, read here at the real decision seam
  and threaded into every evaluation. It exists for exactly one shape: a CI job that restores
  `dist` (and this cache file) from actions/cache onto a fresh checkout, where mtimes describe
  the archive transport rather than the source and an mtime-derived skip rejection would
  measure actions/cache instead of the tree. Those two workflows set it by name; every other
  build host leaves it unset.
  */
  const skipMtimeCheck = env[SKIP_MTIME_CHECK_ENV] === "1";
  const cache = force ? { version: BUILD_CACHE_VERSION, entries: {} } : readPluginBuildCache(rootDir);
  const snapshot = createRepoContentSnapshot({ rootDir, gitFn });
  const plan = planWorkspaceBuild({ rootDir, cache, gitFn, snapshot, force, skipMtimeCheck });
  let plannedPackages = pluginsOnly ? plan.plannedPackages.filter((pkg) => pkg.isPlugin) : plan.plannedPackages;
  let skippedPackages = plan.skippedPackages ?? plan.skippedPlugins;
  if (!pluginsOnly) {
    ({ plannedPackages, skippedPackages } = ensureFullPackageCliPlanned(plannedPackages, skippedPackages, {
      fullPackage: effectiveFullPackage,
    }));
  }
  const plannedNames = plannedPackages.map(formatPlanLine);
  const skippedNames = skippedPackages.map((pkg) => pkg.name);

  const scope = pluginsOnly ? "changed plugins" : "planned builds";
  console.log(`[build-workspace] ${scope}: ${plannedNames.join(", ") || "(none)"}`);
  if (skippedNames.length > 0) {
    console.log(`[build-workspace] skipped unchanged packages: ${skippedNames.join(", ")}`);
  }
  /*
  FNXC:WorkspaceBuildCache 2026-10-15-20:46 (RUFU-565):
  Two failure classes that both used to leave this script printing a green exit 0 over an artifact
  nobody rebuilt. They are reported apart because they need different operator actions.
  - scanFailed: the git scan was unreadable, so nothing was hashed. Every package is planned
    (reason 'git-scan-failed') — slow but correct, so the run is not failed; only the silence is fixed.
  - poisoned skip evidence: the scan worked but each skip rests on the zero-file digest, so the
    cached 'unchanged' verdicts are false and dist will not be rebuilt. That is not a slower build,
    it is a wrong artifact, so the run refuses to claim success. FUSION_BUILD_ALLOW_POISONED_CACHE=1
    is the escape hatch for a workspace that legitimately has ≥2 zero-file packages colliding here.
  */
  if (snapshot?.scanFailed) {
    process.stderr.write(
      "[build-workspace] WARNING: git content scan failed (git ls-files / git status unusable); " +
        "content-hash caching is disabled for this run and every package is rebuilding.\n",
    );
  }
  const poisonedSkipHash = detectPoisonedSkipHash(skippedPackages, { rootDir });
  if (poisonedSkipHash && env.FUSION_BUILD_ALLOW_POISONED_CACHE !== "1") {
    process.stderr.write(
      `[build-workspace] FAILED: skip cache is poisoned — all ${skippedNames.length} skipped packages share sourceHash ${poisonedSkipHash.slice(0, 12)}, ` +
        `the digest of a scan that read zero files, so 'unchanged' cannot be trusted and dist may be stale. ` +
        "Rebuild once with --force (or delete .fusion/cache/plugin-build-cache.json) and check git access in this checkout.\n",
    );
    return 1;
  }
  if (effectiveFullPackage) {
    console.log("[build-workspace] full CLI packaging enabled (CI / FUSION_CLI_FULL_PACKAGE / --full)");
  }

  const result = runPlannedBuilds(plannedPackages, rootDir, spawnFn, { fullPackage: effectiveFullPackage, env });
  if (result.status !== 0) {
    process.stderr.write(`[build-workspace] FAILED packages: ${result.packageNames.join(", ") || "(none)"}\n`);
    return result.status;
  }

  // When force used empty cache for planning, still merge into on-disk cache.
  const persistCache = force ? readPluginBuildCache(rootDir) : cache;
  recordSuccessfulPackageBuilds(plannedPackages, { rootDir, cache: persistCache, gitFn });

  /*
  FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565):
  Record what this run actually built, then verify it. The record is merge-on-write on purpose: a run
  that skipped a package must leave that package's OWN older baseline in place, because re-stamping it
  with this run's start would make a healthy no-op build look like a build that emitted nothing. It is
  also the only durable answer to "did we rebuild it", which on 2026-10-05 could not be asked at all
  after the fact.
  */
  const builtAt = nowFn();
  const priorManifest = readBuildManifest({ rootDir });
  if (plannedPackages.length > 0) {
    const entries = {};
    const degenerateDigest = emptyScanDigest(rootDir);
    const zeroEmit = [];
    for (const pkg of plannedPackages) {
      /*
      FNXC:BuildArtifactTrust 2026-11-21-21:15 (RUFU-565):
      `buildStartedAt` means "the last build that PROVABLY WROTE these bytes", not "the last build that
      ran". `tsc --incremental` rewrites zero files when a package's own sources did not move, so a
      rebuild of an unchanged package legitimately leaves its outputs older than this run. Stamping this
      run's start over that artifact makes the next build report `older-than-recorded-build` for a tree
      that is fine, and it repeats forever — measured on the real tree the first time this ran: eight
      packages (engine, plugin-sdk, six plugins) failed a healthy build that way. So a build records one
      of three honest things about an output it did not write:
        - the earlier build's baseline, when that record is consistent with the bytes (newest output is
          not older than the build that claims them) — that build owns the claim;
        - otherwise this run's start plus `writeProven: "unknown"`, because the previous claim is itself
          provably false (no build writes bytes older than itself) and the record must not pretend.
      A recorded build that claims it wrote bytes OLDER than itself and did not flag a zero-emit stays a
      violation — that is the shape where something replaced the artifact behind the build's back.
      */
      const newestOutputMs = newestRequiredOutputMtime(rootDir, pkg.requiredOutputs);
      const priorBaseline = priorManifest?.entries?.[pkg.name]?.buildStartedAt ?? null;
      const priorBaselineMs = Date.parse(priorBaseline ?? "");
      const wroteThisRun = newestOutputMs >= buildStartedAt.getTime() - DEFAULT_SLACK_MS;
      let entryBaseline = buildStartedAt.toISOString();
      let writeProven = wroteThisRun ? "this-build" : "unknown";
      if (!wroteThisRun && Number.isFinite(priorBaselineMs) && newestOutputMs >= priorBaselineMs - DEFAULT_SLACK_MS) {
        entryBaseline = priorBaseline;
        writeProven = "prior-build";
      }
      if (!wroteThisRun && writeProven === "prior-build") zeroEmit.push(pkg.name);
      entries[pkg.name] = {
        buildStartedAt: entryBaseline,
        finishedAt: builtAt.toISOString(),
        decision: "built",
        reason: pkg.buildReason ?? null,
        zeroEmit: !wroteThisRun,
        writeProven,
        sourceHash: pkg.sourceHash ?? null,
        /*
         * Stamp the degeneracy instead of making every reader re-derive it. The digest is a git scan,
         * and the boot path cannot afford one per start; the build already computed it here, so the
         * fact travels with the entry it describes.
         */
        hashDegenerate: typeof pkg.sourceHash === "string" && pkg.sourceHash === degenerateDigest,
        requiredOutputs: pkg.requiredOutputs ?? [],
      };
    }
    const writeResult = writeBuildManifest({ rootDir, entries, now: nowFn });
    if (!writeResult.written) {
      process.stderr.write("[build-workspace] WARNING: could not write .fusion/cache/last-build.json; the next boot cannot check what this build emitted.\n");
    }
    if (zeroEmit.length > 0) {
      // One line, not one per package: an incremental no-emit is normal, and per-package noise is what
      // made the guard's earlier output unreadable at scale.
      process.stdout.write(`[build-workspace] ${zeroEmit.length} package(s) rebuilt without writing any output (tsc incremental no-op); their recorded build baseline stays with the build that wrote them.
`);
    }
  }

  /*
  FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565):
  Self-verification, with two different scopings because they answer two different questions, and the
  narrower scoping is the defect that shipped:
    - freshness is about THIS run, so it is judged over the packages this run considered using their
      own recorded baselines (this run's start for anything it built; merge-on-write keeps a skipped
      package on its older one, so a healthy no-op run reports zero freshness violations);
    - `--verify-marker` is about the ARTIFACT, so it runs over every package in this run's scope, built
      or skipped. Scoping the marker to "packages a run rebuilt" would verify nothing in exactly the
      shape that reached production, where both shipped packages' verdict was `unchanged`.
  A violation exits non-zero: a build that cannot prove its own output has not earned an exit 0.
  */
  const manifest = readBuildManifest({ rootDir }) ?? priorManifest;
  const verifyCache = force ? readPluginBuildCache(rootDir) : cache;
  const considered = plannedPackages.concat(skippedPackages);
  const decisions = {};
  for (const pkg of plannedPackages) decisions[pkg.name] = { decision: "built", reason: pkg.buildReason };
  const planned = buildVerificationTargets({
    packages: considered,
    manifest,
    cache: verifyCache,
    decisions,
    builtNames: plannedPackages.map((pkg) => pkg.name),
    baselinesForBuiltOnly: true,
  });
  if (planned.targets.length > 0 || verifyMarkers.length > 0) {
    // Read BEFORE this run wrote, so a prior baseline is another build's record, not this one's.
    const priorBaselineMsByPackage = {};
    for (const entry of Object.entries(priorManifest?.entries ?? {})) {
      const ms = Date.parse(entry[1]?.buildStartedAt ?? "");
      if (Number.isFinite(ms)) priorBaselineMsByPackage[entry[0]] = ms;
    }
    const verdict = verifyBuildArtifacts({
      rootDir,
      targets: planned.targets,
      markers: verifyMarkers,
      classes: ["marker", "freshness"],
      // A build may only demand of an artifact what its own sources already contain. Asserted
      // workspace-wide instead, one `--verify-marker` token that exists only in @fusion/core's sources
      // refused a healthy build over 27 packages that never mentioned that string.
      markerMode: "propagation",
      priorBaselineMsByPackage,
      degenerateHash: emptyScanDigest(rootDir),
      now: nowFn,
    });
    for (const line of formatVerificationLines(verdict, { prefix: "build-workspace", maxLines: 40 })) {
      if (line.includes(": VIOLATION ")) process.stderr.write(line + "\n");
      else process.stdout.write(line + "\n");
    }
    if (!verdict.ok) {
      process.stderr.write(
        "[build-workspace] FAILED: the build exited 0 but its artifacts failed " + verdict.failures.length + " check(s); " +
          "the dist on disk is not proven to be what this run built. Rebuild with --force and read the class names above.\n",
      );
      return 1;
    }
    /*
    FNXC:BuildArtifactTrust 2026-11-21-19:10 (RUFU-565):
    An explicitly requested marker that matched nothing anywhere is refused here, at the build's own
    decision site, even though the guard classifies it as a warning: the guard's job is to report what
    it measured, and "inert" is a measurement, not a violation. The build's job is to decide whether
    it earned an exit 0, and a run that was ASKED to prove a token and proved nothing has not. A
    renamed or typo'd marker would otherwise sail through looking like a verified build.
    */
    const inert = (verdict.warnings ?? []).filter((warning) => warning.reason === "marker-inert");
    if (inert.length > 0) {
      process.stderr.write(
        "[build-workspace] FAILED: " + inert.length + " --verify-marker string(s) appear in no artifact and no source in this scope. " +
          "Nothing was verified; check the marker against the code it was supposed to come from.\n",
      );
      return 1;
    }
    if (verifyMarkers.length > 0) {
      process.stdout.write(
        "[build-workspace] verified " + verifyMarkers.length + " marker(s) across " + verdict.checkedPackages + " package(s) (" + verdict.scannedFiles + " artifact file(s) read)\n",
      );
    }
  }
  return 0;
}

/*
 * FNXC:WorkspaceBuild 2026-07-02-15:10:
 * Cross-platform "run as main" guard. The old `import.meta.url === \`file://${process.argv[1]}\``
 * check NEVER matched on Windows: import.meta.url is `file:///C:/…/build-workspace.mjs`
 * (triple slash, forward slashes) while process.argv[1] is `C:\…\build-workspace.mjs`
 * (backslashes, no scheme). So `pnpm build` at the repo root silently no-opped on Windows
 * (exit 0, no output, no dist) — packaging then shipped empty/stale dist. Compare against the
 * file URL of argv[1] so the guard is correct on Windows, macOS, and Linux.
 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const pluginsOnly = args.includes("--plugins-only");
  const force = args.includes("--force");
  const fullPackage = args.includes("--full");
  /*
  FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565):
  `--verify-marker <string>` (repeatable; `--verify-marker=X` also accepted) asks the finished run to
  prove the marker string is actually present in the artifact of every package in its scope, whatever
  that package's decision was. A deploy procedure that has to remember to run a second command is a
  deploy procedure that will not, so the check hangs off the build the deploy already runs.
  */
  const verifyMarkers = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith("--verify-marker=")) verifyMarkers.push(arg.slice("--verify-marker=".length));
    else if (arg === "--verify-marker" && index + 1 < args.length) verifyMarkers.push(args[index += 1]);
  }
  process.exit(main({ pluginsOnly, force, fullPackage, verifyMarkers }));
}
