/*
FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565):
Nothing in the toolchain answered the question `pnpm build`'s exit code is taken to answer:
"is the `dist` on disk the artifact this build produced?" On 2026-10-05 a deploy worktree printed
`skipped unchanged packages: @runfusion/fusion, @fusion/dashboard` over a `dist` whose mtime still
belonged to a build twelve hours old, and the CLI bundle carried zero occurrences of the markers that
existed only in the merged code — a restart from that artifact would have shipped the previous release
with every signal green. The build's own content hash could not see it (the hash was blind), so an
artifact check has to be built from the signals the hash does not supply: what the run decided, when
it started, and what bytes the artifact actually contains.

Three check classes, and their scoping IS the contract:

  artifact-truth — required outputs exist, are regular files, the artifact tree is not empty, and a
    recorded source hash is not the provably degenerate zero-file digest. Runs for every named or
    scope-selected package whatever the latest run decided.
  marker        — each caller-supplied string occurs somewhere in that package's scoped artifact
    files, for every package whose artifact exists, independent of the latest decision and of any
    baseline. Deliberately NOT nested inside freshness: the 2026-10-05 run's own verdict for the two
    shipped packages was `{ shouldBuild: false, reason: "unchanged" }`, so a marker check scoped to
    "packages a run built" verifies nothing in exactly the shape it exists to catch.
  freshness     — the package's emitted outputs are not older than its OWN baseline. With no baseline
    this class reports `unverified` and nothing else does, and `unverified` never masks a marker or
    artifact-truth failure.

Which caller runs which class is also a decision, not an accident. A build self-verifies `freshness`
plus the `marker` strings it was handed: the plan stage already refuses to SKIP a package whose
required outputs are absent, and a post-spawn existence check over every considered package would
turn a bundler that renames an output into a build failure — while `--prebuild client` builds three of
these packages outside this process entirely. The operator-facing command runs all three, because
there a human named the package and is asking whether its artifact is real at all.

One honest limit is recorded where it bites: `tsconfig.base.json` turns TypeScript on `incremental`
with a per-package `tsBuildInfoFile`, so a build of a package whose own sources did not move
legitimately rewrites ZERO files. Demanding that every required output postdate the run start would
refuse a healthy `tsc` no-op. So the freshness violation predicate is "the NEWEST required output
predates the baseline" (nothing this build wrote at all), an individually-stale output among fresh
ones is reported as detail rather than a violation, and an unexplained no-emit is `unverified` unless
an EARLIER build's own record proves the artifact predates the build that claims to have produced it.

Every seam is injected and synchronous: `scripts/dev-with-memory.mjs` calls this from inside its
synchronous `runApp()`, and a test must be able to drive mtimes without sleeping.
*/

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { DEFAULT_SLACK_MS } from "./dist-freshness.mjs";

/*
FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565):
The manifest lives beside the build cache under `.fusion/cache`, NOT under `fusionCacheDir()`
(`node_modules/.cache/fusion`, which is the test/skill-sync cache root and follows a different
lifetime). It is a build *record*, not an optimization: nothing may derive a skip from it, and deleting
it must cost only verification history. That is why `readBuildManifest` distinguishes an absent file
(`null`, "nothing has ever been recorded") from an unreadable one, and why the dev boot refuses nothing
while the manifest is absent. Its version is its OWN and must never move with `BUILD_CACHE_VERSION` or
`ARTIFACT_CACHE_VERSION`: those two drifted to the same number and were independently bumped, which is
how a poisoned cache came to look current to the thing that should have distrusted it.
*/
export const BUILD_MANIFEST_VERSION = 1;
export const BUILD_MANIFEST_FILE = "last-build.json";

/** Read-seam default: the file's text, or `null` when it cannot be read (absent or unreadable). */
function defaultReadFile(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/** Stat seam default: the whole stat, or `null` when the path cannot be measured. */
function defaultStat(absPath) {
  try {
    return statSync(absPath);
  } catch {
    return null;
  }
}

/**
 * Where the per-package build manifest lives.
 *
 * @param {string} rootDir
 * @returns {string}
 */
export function buildManifestPath(rootDir) {
  return path.join(rootDir, ".fusion", "cache", BUILD_MANIFEST_FILE);
}

/**
 * Read the build manifest.
 *
 * `null` means "nothing has been recorded in this tree" — the state a fresh checkout and a
 * never-built worktree share, and the state in which the dev boot must not refuse anything. A foreign
 * `version` reads as absent rather than as empty, so a future format can never be mistaken for an
 * empty record.
 *
 * @param {object} [options]
 * @param {string} [options.rootDir]
 * @param {(filePath: string) => string|null} [options.readFn]
 * @returns {{ version: number, entries: Record<string, object> }|null}
 */
export function readBuildManifest({ rootDir, readFn = defaultReadFile } = {}) {
  const raw = readFn(buildManifestPath(rootDir));
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.version !== BUILD_MANIFEST_VERSION) return null;
    if (!parsed.entries || typeof parsed.entries !== "object") {
      return { version: BUILD_MANIFEST_VERSION, entries: {} };
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Merge-on-write the manifest: only the packages named in `entries` change, and every other recorded
 * package keeps its own entry — and therefore its own older, still-correct baseline.
 *
 * Overwriting the whole file would silently re-baseline every skipped package to this run's start,
 * which turns a healthy no-op build into a wall of freshness violations and is the same "trust the
 * value that cannot change" failure this card removes on the cache side.
 *
 * Best-effort like the build cache: a manifest that cannot be written must not fail a build that
 * succeeded, and the next run simply has one less record.
 *
 * @param {object} options
 * @param {string} options.rootDir
 * @param {Record<string, object>} options.entries package name -> entry patch
 * @param {(p: string) => string|null} [options.readFn]
 * @param {(p: string, data: string) => void} [options.writeFn]
 * @param {(p: string) => void} [options.mkdirFn]
 * @param {() => Date} [options.now]
 * @returns {{ manifest: object, written: boolean }}
 */
export function writeBuildManifest({
  rootDir,
  entries,
  readFn = defaultReadFile,
  writeFn = (p, data) => writeFileSync(p, data),
  mkdirFn = (p) => mkdirSync(p, { recursive: true }),
  now = () => new Date(),
} = {}) {
  const existing = readBuildManifest({ rootDir, readFn });
  const priorEntries = existing?.entries ?? {};
  const mergedEntries = {};
  for (const key of Object.keys(priorEntries)) mergedEntries[key] = priorEntries[key];
  for (const key of Object.keys(entries ?? {})) {
    mergedEntries[key] = Object.assign({}, mergedEntries[key] ?? {}, entries[key]);
  }
  const manifest = { version: BUILD_MANIFEST_VERSION, updatedAt: now().toISOString(), entries: mergedEntries };
  try {
    const manifestPath = buildManifestPath(rootDir);
    mkdirFn(path.dirname(manifestPath));
    writeFn(manifestPath, JSON.stringify(manifest, null, 2));
    return { manifest, written: true };
  } catch {
    return { manifest, written: false };
  }
}

/**
 * The `dist` directories a package's artifact lives in, derived from its required outputs.
 *
 * @param {string} rootDir
 * @param {object} target
 * @returns {string[]} absolute dirs to walk, deduped
 */
/**
 * The package's own source roots, repo-relative like every other path in this module. Deliberately
 * the package's own directory and not its transitive `inputPaths`: a marker that lives only in a
 * dependency's sources is that dependency's contract, and crediting it here would let one package's
 * source text excuse another package's stale artifact.
 */
function sourceRoots(rootDir, target) {
  return target.dir ? [path.join(rootDir, target.dir)] : [];
}

function artifactRoots(rootDir, target) {
  const roots = [];
  const add = (dir) => {
    if (!roots.includes(dir)) roots.push(dir);
  };
  for (const output of target.requiredOutputs ?? []) {
    const abs = path.join(rootDir, output);
    const marker = `${path.sep}dist${path.sep}`;
    const cut = abs.indexOf(marker);
    if (cut !== -1) add(abs.slice(0, cut + path.sep.length + "dist".length));
    else add(path.dirname(abs));
  }
  if (roots.length === 0 && typeof target.dir === "string") add(path.join(rootDir, target.dir, "dist"));
  return roots;
}

/*
 * Bound the marker scan. A verification command that reads 400 MB of bundle to answer "does this
 * string occur" is one nobody runs twice. 8 MiB per file is far above any hand-written module in this
 * workspace, and a file past the cap is reported as a warning rather than silently skipped, so "the
 * marker could not be looked for everywhere" stays visible.
 */
const MARKER_FILE_BYTE_CAP = 8 * 1024 * 1024;
const MARKER_MAX_FILES = 4000;

/**
 * Collect regular files under `dir`, bounded in count and reported past the per-file size cap.
 *
 * @returns {{ files: string[], oversized: number }}
 */
function walkArtifactFiles(dirs, { statFn, listFn }) {
  const files = [];
  let oversized = 0;
  const seenDirs = new Set();
  const stack = [...dirs];
  while (stack.length > 0) {
    const current = stack.pop();
    if (seenDirs.has(current)) continue;
    seenDirs.add(current);
    let names;
    try {
      names = listFn(current);
    } catch {
      continue;
    }
    for (const name of names) {
      const abs = path.join(current, name);
      const st = statFn(abs);
      if (!st) continue;
      if (st.isDirectory()) {
        if (name === "node_modules" || name === ".git") continue;
        stack.push(abs);
        continue;
      }
      if (!st.isFile()) continue;
      if (st.size > MARKER_FILE_BYTE_CAP) oversized += 1;
      if (files.length < MARKER_MAX_FILES && !files.includes(abs)) files.push(abs);
    }
  }
  return { files, oversized };
}

/** Class `artifact-truth`: is there an artifact at all, and is its recorded identity meaningful? */
function checkArtifactTruth(ctx) {
  const { name, target, rootDir, statFn, statFor, listFn, degenerateHash } = ctx;
  const requiredOutputs = target.requiredOutputs ?? [];
  if (requiredOutputs.length === 0) {
    ctx.failures.push({ package: name, file: null, class: "artifact-truth", reason: "no-required-outputs", observed: "the package declares no build output this tool can name" });
    return 0;
  }
  let present = 0;
  for (const output of requiredOutputs) {
    const st = statFor(output);
    if (!st) {
      ctx.failures.push({ package: name, file: output, class: "artifact-truth", reason: "missing-output", observed: "absent" });
      continue;
    }
    if (!st.isFile()) {
      ctx.failures.push({ package: name, file: output, class: "artifact-truth", reason: "not-a-file", observed: st.isDirectory() ? "directory" : "not a regular file" });
      continue;
    }
    present += 1;
  }
  /*
   * An artifact tree that exists but holds nothing is a distinct failure from "outputs absent": it is
   * what a build leaves when its bundler died after creating the directory, and a caller reading only
   * the missing-output lines cannot tell the two apart.
   */
  if (present === 0) {
    for (const root of artifactRoots(rootDir, target)) {
      const st = statFn(root);
      if (!st || !st.isDirectory()) continue;
      let entries = [];
      try {
        entries = listFn(root);
      } catch {
        continue;
      }
      if (entries.length === 0) {
        ctx.failures.push({ package: name, file: path.relative(rootDir, root), class: "artifact-truth", reason: "empty-artifact-tree", observed: "0 entries" });
      }
      break;
    }
  }
  /*
   * The recorded hash is part of the artifact's identity. An entry holding the zero-file digest
   * certifies that a hash which could not change was trusted, so the artifact it vouches for is
   * unproven no matter what its bytes look like today. Two ways to learn that: compare against the
   * digest the caller could afford to compute, or read the stamp the build left when it already knew.
   * The boot path can only use the stamp — re-deriving the digest is a git scan on every start.
   */
  if (target.degenerateSourceHash === true || (degenerateHash && target.sourceHash === degenerateHash)) {
    ctx.failures.push({ package: name, file: null, class: "artifact-truth", reason: "degenerate-source-hash", observed: target.sourceHash ?? "stamped degenerate by the build that recorded it" });
  }
  return present;
}

/** Class `marker`: does the artifact actually contain what the current code must contain? */
function checkMarkers(ctx) {
  const { name, target, rootDir, markers, failures, warnings, unverified } = ctx;
  if (ctx.present === 0) return;
  const coverage = ctx.markerCoverage;
  const roots = artifactRoots(rootDir, target);
  const { files, oversized } = walkArtifactFiles(roots, ctx);
  ctx.scannedFiles += files.length;
  for (const marker of markers) {
    let found = false;
    for (const abs of files) {
      const body = ctx.readFileFn(abs);
      if (typeof body === "string" && body.includes(marker)) {
        found = true;
        break;
      }
    }
    if (found) {
      if (coverage) coverage[marker].artifactHits += 1;
      continue;
    }
    if (ctx.markerMode === "propagation") {
      // The build may only demand of an artifact what the package's own SOURCES already contain. A
      // run-wide marker string asserted against every package in scope would refuse a healthy build
      // the moment one package legitimately never mentioned that string - 27 false violations for a
      // workspace-wide `pnpm build --verify-marker X`. Absent from sources too means the check
      // measured nothing, which is reported as unverified rather than silently passed.
      const src = walkArtifactFiles(sourceRoots(rootDir, target), ctx);
      if (src.files.length === 0) {
        unverified.push({
          package: name,
          class: "marker",
          reason: "sources-unscanned",
          observed: `${JSON.stringify(marker)} absent from ${files.length} artifact file(s) and no package source could be scanned`,
        });
        continue;
      }
      let inSources = false;
      for (const abs of src.files) {
        const body = ctx.readFileFn(abs);
        if (typeof body === "string" && body.includes(marker)) {
          inSources = true;
          break;
        }
      }
      if (!inSources) {
        // This package never mentioned the string, in source or artifact, so it is not this package's
        // contract and there is nothing to say about it. What deserves saying is the aggregate: a
        // marker no package in scope ever mentions verified NOTHING, and that is reported once for the
        // run from `markerCoverage` instead of once per package here.
        continue;
      }
      if (coverage) coverage[marker].sourceHits += 1;
      failures.push({
        package: name,
        file: path.relative(rootDir, roots[0] ?? rootDir),
        class: "marker",
        reason: "marker-absent-from-artifact",
        observed: `${JSON.stringify(marker)} is in this package's sources and absent from all ${files.length} artifact file(s) - the artifact does not carry what the sources say`,
        detail: { artifactFiles: files.length, sourceFiles: src.files.length, oversizedFilesUnscanned: oversized },
      });
      continue;
    }
    failures.push({
      package: name,
      file: path.relative(rootDir, roots[0] ?? rootDir),
      class: "marker",
      reason: "marker-absent",
      observed: `${JSON.stringify(marker)} not found in ${files.length} artifact file(s)`,
      detail: { searchedFiles: files.length, oversizedFilesUnscanned: oversized },
    });
  }
  if (oversized > 0) {
    warnings.push({ package: name, class: "marker", reason: "oversized-files-unscanned", observed: `${oversized} file(s) past the ${Math.round(MARKER_FILE_BYTE_CAP / (1024 * 1024))} MiB scan cap were not read` });
  }
}

/**
 * Class `freshness`: did the run this baseline describes actually write anything here?
 *
 * FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565): the incremental-emit rule, and why an
 * unexplained no-emit is `unverified` rather than a violation. `tsconfig.base.json` sets `incremental`
 * with a per-package `tsBuildInfoFile`, so a build of a package whose own sources did not move
 * rewrites ZERO files: correct behavior, newest output older than the run start. The violation
 * predicate is therefore "the NEWEST required output predates the baseline" (this build wrote nothing
 * at all), and even then only where staleness can be PROVEN rather than merely looked at:
 *   - an explicit caller baseline (`--since`) is a requirement the operator stated, so it fails;
 *   - a recorded baseline with a genuinely EARLIER build's record ADOPTS down to that earlier value
 *     when the artifact satisfies it (the build that really emitted owns that claim);
 *   - a build that recorded `zeroEmit: true` never claimed to write these bytes, so the most it can be
 *     asked is where they came from: `unverified`, never a violation;
 *   - what is LEFT as a violation is a record that claims this build wrote the bytes while the artifact
 *     on disk is older than that claim — something replaced the artifact behind the build's back;
 *   - a recorded baseline with no earlier record reports `unverified`: the run cannot tell an
 *     incremental no-op from a broken emitter without the compiler's own state, and refusing there
 *     would make `pnpm build --force` over an unchanged tree fail a build that did the right thing.
 * A prior baseline only counts when it came from a DIFFERENT build: compared against its own record, a
 * package whose compiler rewrote nothing always looks guilty and the guard would refuse healthy work.
 */
function checkFreshness(ctx) {
  const { name, target, rootDir, statFor, failures, warnings, unverified, slackMs, priorBaselineMsByPackage } = ctx;
  const requiredOutputs = target.requiredOutputs ?? [];
  // The build's own self-verification asks freshness only about packages it rebuilt; a package it
  // deliberately skipped is not this run's question and must not answer with a line of its own.
  if (target.skipFreshness) return;
  const explicitBaseline = ctx.baselineMsByPackage?.[name];
  const baselineSource = explicitBaseline !== undefined ? "explicit" : typeof target.baselineMs === "number" ? "recorded" : null;
  if (baselineSource === null) {
    // No baseline is not a pass and not a refusal: it is this one class answering "unknown".
    unverified.push({ package: name, class: "freshness", reason: "no-baseline", observed: "no build record for this package" });
    return;
  }
  const baselineMs = explicitBaseline ?? target.baselineMs;
  let newestMs = null;
  let oldestMs = null;
  for (const output of requiredOutputs) {
    const st = statFor(output);
    if (!st) continue;
    if (newestMs === null || st.mtimeMs > newestMs) newestMs = st.mtimeMs;
    if (oldestMs === null || st.mtimeMs < oldestMs) oldestMs = st.mtimeMs;
  }
  if (newestMs === null) {
    // Nothing measurable: artifact-truth has already said whether that is a failure; here it is unknown.
    unverified.push({ package: name, class: "freshness", reason: "outputs-unmeasurable", observed: "no required output could be stat'ed" });
    return;
  }
  const staleBy = baselineMs - slackMs - newestMs;
  if (staleBy <= 0) {
    if (oldestMs !== null && baselineMs - slackMs - oldestMs > 0) {
      warnings.push({ package: name, class: "freshness", reason: "partially-stale-outputs", observed: `oldest output predates the baseline by ${Math.round(baselineMs - oldestMs)} ms` });
    }
    return;
  }
  const describe = (reason, observed, detail) => ({
    package: name,
    file: requiredOutputs[0] ?? null,
    class: "freshness",
    reason,
    observed,
    detail: Object.assign({ baselineMs, newestMs, baselineSource, decision: target.decision ?? null, reason: target.reason ?? null }, detail ?? {}),
  });
  const newestIso = new Date(newestMs).toISOString();
  if (baselineSource === "explicit") {
    failures.push(describe("older-than-requested-since", `newest output ${newestIso} predates the requested baseline ${new Date(baselineMs).toISOString()}`));
    return;
  }
  const candidate = priorBaselineMsByPackage?.[name];
  const prior = typeof candidate === "number" && Math.abs(candidate - baselineMs) > 1 ? candidate : undefined;
  if (prior === undefined) {
    unverified.push({ package: name, class: "freshness", reason: "nothing-emitted", observed: `newest output ${newestIso} predates this build's start and no earlier build is recorded` });
    return;
  }
  if (newestMs >= prior - slackMs) {
    warnings.push({ package: name, class: "freshness", reason: "adopted-prior-baseline", observed: `nothing emitted this run; verified against its prior baseline ${new Date(prior).toISOString()}` });
    return;
  }
  /*
   * A build that flagged `zeroEmit` never claimed to write these bytes, so it cannot be caught out of
   * writing them: what is left is provenance nobody can establish, which is unknown, not false. Without
   * this the record a no-emit build is FORCED to write (its own start, when no earlier claim checks out)
   * would convict the next healthy build — the exact false positive that fired against eight packages the
   * first time this guard ran against the real tree.
   */
  if (target.zeroEmit === true) {
    unverified.push({
      package: name,
      class: "freshness",
      reason: "no-emit-provenance-unknown",
      observed: `newest output ${newestIso} predates every recorded build; this run recorded that it wrote nothing`,
    });
    return;
  }
  failures.push(describe("older-than-recorded-build", `newest output ${newestIso} predates the build that recorded producing it (${new Date(prior).toISOString()})`, { priorBaselineMs: prior }));
}

/**
 * Verify that the artifacts on disk are what a build claims they are.
 *
 * @param {object} options
 * @param {string} options.rootDir repo root the paths in `targets` are relative to.
 * @param {object[]} options.targets `{ name, dir?, requiredOutputs, sourceHash?, decision?, reason?, baselineMs? }`.
 *        The CALLER decides which packages are in scope, because the scoping is the contract.
 * @param {"assert"|"propagation"} [options.markerMode] `assert` (default) treats every marker as an
 *        operator's own claim about the named packages, so absence is a violation. `propagation` is
 *        what a build may claim about its own scope: it only demands of an artifact what the package's
 *        sources already contain, and reports a marker found in neither as unverified.
 * @param {string[]} [options.markers] Caller-supplied strings, always checked for every target whose
 *        artifact exists — never scoped to "packages a run built".
 * @param {string[]} [options.classes] Which classes to run (default: all three). See the header note
 *        for why a build runs a narrower set than an operator command.
 * @param {Record<string, number>} [options.baselineMsByPackage] Explicit freshness baselines; an
 *        operator requirement (e.g. `--since`) that adoption never relaxes.
 * @param {Record<string, number>} [options.priorBaselineMsByPackage] Each package's baseline from an
 *        EARLIER build: what a recorded baseline may adopt down to when this build legitimately
 *        emitted nothing, and the proof that a stale artifact predates its own build.
 * @param {(absPath: string) => import("node:fs").Stats|null} [options.statFn]
 * @param {(absPath: string) => string|null} [options.readFileFn]
 * @param {(absDir: string) => string[]} [options.listFn]
 * @param {string|null} [options.degenerateHash] The zero-file selection digest. Injected rather than
 *        imported so this module stays a leaf with no path back to `build-workspace.mjs`.
 * @param {number} [options.slackMs]
 * @param {() => Date} [options.now]
 * @returns {{ ok: boolean, failures: object[], warnings: object[], unverified: object[], checkedFiles: number, scannedFiles: number, checkedPackages: number, markerCoverage: Record<string, { artifactHits: number, sourceHits: number }> }}
 */
export function verifyBuildArtifacts({
  rootDir,
  targets = [],
  markers = [],
  classes = ["artifact-truth", "marker", "freshness"],
  baselineMsByPackage = {},
  priorBaselineMsByPackage = {},
  statFn = defaultStat,
  readFileFn = defaultReadFile,
  listFn = (dir) => readdirSync(dir),
  degenerateHash = null,
  slackMs = DEFAULT_SLACK_MS,
  markerMode = "assert",
  now = () => new Date(),
} = {}) {
  const runs = new Set(classes);
  const failures = [];
  const warnings = [];
  const unverified = [];
  // Per marker: how many packages in scope carry it in their artifacts, and how many carry it in
  // their sources. `sourceHits + artifactHits === 0` is the answer to "did this marker check prove
  // anything at all", which no per-package report can answer.
  const markerCoverage = {};
  for (const marker of markers) markerCoverage[marker] = { artifactHits: 0, sourceHits: 0 };
  let checkedFiles = 0;
  let scannedFiles = 0;

  for (const target of targets) {
    const name = target.name ?? target.dir ?? "(unknown package)";
    const ctx = {
      name,
      target,
      rootDir,
      markers,
      failures,
      warnings,
      unverified,
      statFn,
      readFileFn,
      listFn,
      degenerateHash,
      slackMs,
      baselineMsByPackage,
      priorBaselineMsByPackage,
      statFor: (rel) => statFn(path.join(rootDir, rel)),
      present: 0,
      markerMode,
      markerCoverage,
      scannedFiles: 0,
    };
    if (runs.has("artifact-truth")) {
      ctx.present = checkArtifactTruth(ctx);
      checkedFiles += ctx.present;
    } else {
      // The marker class still needs to know whether an artifact exists to scan it at all.
      for (const output of target.requiredOutputs ?? []) {
        if (statFn(path.join(rootDir, output))) ctx.present += 1;
      }
    }
    if (runs.has("marker") && markers.length > 0) checkMarkers(ctx);
    if (runs.has("freshness")) checkFreshness(ctx);
    scannedFiles += ctx.scannedFiles;
  }

  if (markerMode === "propagation") {
    // Propagation stays silent per package about a marker that package never mentioned, which is
    // precisely why the aggregate has to speak up: a marker present in no artifact and no source in
    // scope verified NOTHING, and a green exit that said nothing about that would be the same
    // self-approving exit 0 this whole guard was added to retire.
    for (const [marker, coverage] of Object.entries(markerCoverage)) {
      if (coverage.artifactHits === 0 && coverage.sourceHits === 0) {
        warnings.push({
          package: "(every package in scope)",
          class: "marker",
          reason: "marker-inert",
          observed: `${JSON.stringify(marker)} appears in no artifact and no source here; this marker proved nothing`,
        });
      }
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    warnings,
    unverified,
    checkedFiles,
    scannedFiles,
    checkedPackages: targets.length,
    markerCoverage,
    classes: [...runs],
    checkedAt: now().toISOString(),
  };
}

/**
 * Merge workspace discovery, the build manifest, and the build cache into verification targets.
 *
 * One resolver for both consumers (the build's own post-run self-verify and the operator command) is
 * what stops them disagreeing about what a package's required outputs are or what its baseline is —
 * two definitions of "current" in one toolchain is the drift this card is about.
 *
 * Per-package freshness baseline order, implemented here and nowhere else:
 *   1. this package's own manifest `buildStartedAt` (the instant its last build began);
 *   2. its own cache `builtAt` MINUS the slack, because that stamp is taken after the emit, so the
 *      outputs it describes are legitimately a little older than it;
 *   3. nothing — the caller reports `unverified` for the freshness class and checks everything else.
 *
 * @param {object} options
 * @param {object[]} options.packages discovery-shaped `{ name, dir, requiredOutputs }` entries
 * @param {object|null} [options.manifest]
 * @param {{ entries?: Record<string, { sourceHash?: string, builtAt?: string }> }|null} [options.cache]
 * @param {(pkg: object) => boolean} [options.select] keep-filter; the caller owns the scoping
 * @param {Record<string, { decision?: string, reason?: string }>} [options.decisions] this run's verdicts
 * @param {string[]} [options.builtNames] names this run actually built. NOT read back out of the
 *        manifest: a skipped package's own entry says `built` about a run that is already over.
 * @param {boolean} [options.baselinesForBuiltOnly] withhold the baseline from every package this run
 *        did not build, and mark those targets `skipFreshness`. The build's own freshness question is
 *        "did THIS run emit anything", which only a package it built can answer; asking it of a
 *        package the run deliberately skipped produced one `UNVERIFIED` line per skipped package per
 *        healthy build - noise that buries the violation it is supposed to surround. A skipped
 *        package keeps its own baseline for a caller (the operator command, a deploy) that asks about
 *        it directly.
 * @param {number} [options.slackMs]
 * @returns {{ targets: object[], baselineMsByPackage: Record<string, number>, recorded: Set<string> }}
 */
export function buildVerificationTargets({
  packages = [],
  manifest = null,
  cache = null,
  select = null,
  decisions = {},
  builtNames = [],
  baselinesForBuiltOnly = false,
  slackMs = DEFAULT_SLACK_MS,
} = {}) {
  const built = new Set(builtNames);
  const targets = [];
  const baselineMsByPackage = {};
  const recorded = new Set();
  for (const pkg of packages) {
    if (select && !select(pkg)) continue;
    const entry = manifest?.entries?.[pkg.name] ?? null;
    const cacheEntry = cache?.entries?.[pkg.name] ?? null;
    if (entry) recorded.add(pkg.name);
    const runVerdict = decisions[pkg.name] ?? {};
    const target = {
      name: pkg.name,
      dir: pkg.dir,
      requiredOutputs: entry?.requiredOutputs ?? pkg.requiredOutputs ?? [],
      sourceHash: entry?.sourceHash ?? cacheEntry?.sourceHash ?? null,
      degenerateSourceHash: entry?.hashDegenerate === true,
      zeroEmit: entry?.zeroEmit === true,
      writeProven: entry?.writeProven ?? null,
      decision: runVerdict.decision ?? entry?.decision ?? null,
      reason: runVerdict.reason ?? entry?.reason ?? null,
    };
    if (baselinesForBuiltOnly && !built.has(pkg.name)) {
      // This run never built the package, so its artifact can only ever predate this run's start.
      // Reporting that per skipped package would make every healthy no-op build shout.
      targets.push({ ...target, skipFreshness: true });
      continue;
    }
    const recordedStartMs = Date.parse(entry?.buildStartedAt ?? "");
    if (Number.isFinite(recordedStartMs)) {
      target.baselineMs = recordedStartMs;
      baselineMsByPackage[pkg.name] = recordedStartMs;
    } else if (cacheEntry?.builtAt) {
      const builtMs = Date.parse(cacheEntry.builtAt);
      if (Number.isFinite(builtMs)) {
        target.baselineMs = builtMs - slackMs;
        baselineMsByPackage[pkg.name] = builtMs - slackMs;
      }
    }
    targets.push(target);
  }
  return { targets, baselineMsByPackage, recorded };
}

/**
 * ISO timestamps of each package's previous recorded build, for `priorBaselineMsByPackage`.
 *
 * @param {object|null} manifest
 * @returns {Record<string, number>}
 */
export function priorBaselinesFromManifest(manifest) {
  const out = {};
  for (const entry of Object.entries(manifest?.entries ?? {})) {
    const ms = Date.parse(entry[1]?.buildStartedAt ?? "");
    if (Number.isFinite(ms)) out[entry[0]] = ms;
  }
  return out;
}

/**
 * Build times from the plugin build cache, as a second witness for `priorBaselineMsByPackage`.
 *
 * @param {object|null} cache
 * @returns {Record<string, number>}
 */
export function priorBaselinesFromCache(cache) {
  const out = {};
  for (const entry of Object.entries(cache?.entries ?? {})) {
    const ms = Date.parse(entry[1]?.builtAt ?? "");
    if (Number.isFinite(ms)) out[entry[0]] = ms;
  }
  return out;
}

/*
 * The packages a dev boot actually loads compiled code for. `dist-freshness.mjs` documents why these
 * three: the running process resolves @fusion/core, @fusion/engine and @fusion/dashboard through
 * `dist/` (directly, via plugins, or via a dist-resolving sub-import), so a bogus artifact here is a
 * phantom-old-code boot, which is FN-6644/6647/6648's shape. Plugins keep their existing
 * warning-only freshness path; this refusal list is the boot-critical set.
 */
const DEV_BOOT_PACKAGES = [
  { name: "@fusion/core", dir: "packages/core" },
  { name: "@fusion/engine", dir: "packages/engine" },
  { name: "@fusion/dashboard", dir: "packages/dashboard" },
];

/**
 * Decide whether the dev boot may start, from the manifest plus the artifacts on disk.
 *
 * The disposition enum is fixed: `continue`, `warn`, `rebuild`, `refuse`. Only `artifact-truth` may
 * refuse, and never while no manifest exists — refusing a tree that has simply never been built would
 * turn a first checkout into a boot failure, a worse failure than the one being guarded. A
 * source-hash disagreement is a warning, not a refusal: `pnpm dev dashboard` defaults to the `client`
 * prebuild, which rebuilds these three packages outside `build-workspace` and therefore legitimately
 * leaves the recorded hash older than the artifact on disk.
 *
 * @param {object} [options]
 * @param {string} [options.rootDir]
 * @param {object|null} [options.manifest] pre-read manifest (defaults to reading it)
 * @param {Record<string, string>|null} [options.currentSourceHashes] name -> live content hash
 * @param {(absPath: string) => import("node:fs").Stats|null} [options.statFn]
 * @param {(absDir: string) => string[]} [options.listFn]
 * @param {string|null} [options.degenerateHash]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {{ disposition: "continue"|"warn"|"rebuild"|"refuse", failures: object[], warnings: object[], unverified: object[], packages: string[] }}
 */
export function evaluateDevBootArtifacts({
  rootDir,
  manifest,
  currentSourceHashes = null,
  statFn = defaultStat,
  listFn = (dir) => readdirSync(dir),
  degenerateHash = null,
  env = process.env,
} = {}) {
  const record = manifest === undefined ? readBuildManifest({ rootDir }) : manifest;
  if (!record) {
    // Nothing has ever been recorded as built here: no claim to check, so boot normally.
    return { disposition: "continue", failures: [], warnings: [], unverified: [], packages: [] };
  }
  const targets = [];
  for (const bootPackage of DEV_BOOT_PACKAGES) {
    const entry = record.entries?.[bootPackage.name];
    if (!entry) continue;
    targets.push({
      name: bootPackage.name,
      dir: bootPackage.dir,
      requiredOutputs: entry.requiredOutputs ?? [],
      sourceHash: entry.sourceHash ?? null,
      degenerateSourceHash: entry.hashDegenerate === true,
      decision: entry.decision ?? null,
      reason: entry.reason ?? null,
    });
  }
  if (targets.length === 0) {
    return { disposition: "continue", failures: [], warnings: [], unverified: [], packages: [] };
  }

  // Marker-free, and freshness is not asked at boot: `warnIfDistStale()` owns src-vs-dist mtime
  // warnings and a second mtime authority for the same half would disagree with it.
  const result = verifyBuildArtifacts({ rootDir, targets, classes: ["artifact-truth"], statFn, listFn, degenerateHash });
  const warnings = [...result.warnings];
  for (const target of targets) {
    const live = currentSourceHashes?.[target.name];
    if (typeof live !== "string" || typeof target.sourceHash !== "string" || live === target.sourceHash) continue;
    warnings.push({ package: target.name, class: "freshness", reason: "source-hash-disagrees", observed: "the built artifact was recorded against different sources than the tree now holds" });
  }
  const truthFailures = result.failures.filter((failure) => failure.class === "artifact-truth");
  /*
   * Only what is unambiguous refuses a boot: the file the process is about to load is absent, is not a
   * file, or its artifact tree holds nothing. A degenerate recorded hash stays a warning HERE because
   * it is reachable through an operator's own `FUSION_BUILD_ALLOW_POISONED_CACHE=1`, and the boot path
   * has no cheap way to re-derive the digest to tell a stamped entry from a live scan. The operator
   * command keeps the strict rule (it can afford the scan) and the build refuses the poisoned cache
   * outright, so the refusal is not lost - it just lives where the evidence is.
   */
  const BOOT_REFUSAL_REASONS = new Set(["missing-output", "not-a-file", "empty-artifact-tree"]);
  const refusing = truthFailures.filter((failure) => BOOT_REFUSAL_REASONS.has(failure.reason));
  for (const failure of truthFailures) {
    if (BOOT_REFUSAL_REASONS.has(failure.reason)) continue;
    warnings.push({ package: failure.package, class: "artifact-truth", reason: failure.reason, observed: failure.observed ?? "recorded artifact evidence is unusable" });
  }
  const rebuildRequested = env.FUSION_BUILD_VERIFY_REBUILD === "1";
  const checkSkipped = env.FUSION_SKIP_BUILD_ARTIFACT_CHECK === "1";
  const packages = targets.map((target) => target.name);
  if (refusing.length > 0) {
    if (checkSkipped) return { disposition: "warn", failures: refusing, warnings, unverified: result.unverified, packages };
    if (rebuildRequested) return { disposition: "rebuild", failures: refusing, warnings, unverified: result.unverified, packages };
    return { disposition: "refuse", failures: refusing, warnings, unverified: result.unverified, packages };
  }
  return { disposition: warnings.length > 0 ? "warn" : "continue", failures: [], warnings, unverified: result.unverified, packages };
}

/**
 * Operator-readable lines for a verification result. Every line names its class, so a deploy log says
 * WHY an artifact was rejected without a second command, and the remedy for a `marker` failure is not
 * the remedy for a `freshness` one.
 *
 * @param {{ failures: object[], warnings: object[], unverified: object[] }} result
 * @param {object} [options]
 * @param {string} [options.prefix]
 * @param {number} [options.maxLines] Cap the printed lines and aggregate the remainder. A refusal over
 *        a package's whole output list (277 files when a `dist/` is simply gone) otherwise buries the
 *        remedy under a screenful of identical reasons — the same failure shape as the no-op noise this
 *        guard used to print. 0 means uncapped.
 * @returns {string[]}
 */
export function formatVerificationLines(result, { prefix = "build-artifact-guard", maxLines = 0 } = {}) {
  const lines = [];
  let omitted = 0;
  const push = (line) => {
    if (maxLines > 0 && lines.length >= maxLines) omitted += 1;
    else lines.push(line);
  };
  for (const failure of result.failures ?? []) {
    push(`${prefix}: VIOLATION [${failure.class}] ${failure.package}${failure.file ? ` ${failure.file}` : ""} - ${failure.reason} (${failure.observed ?? "no detail"})`);
  }
  for (const warning of result.warnings ?? []) {
    push(`${prefix}: WARNING [${warning.class}] ${warning.package} - ${warning.reason} (${warning.observed ?? "no detail"})`);
  }
  for (const skip of result.unverified ?? []) {
    push(`${prefix}: UNVERIFIED [${skip.class}] ${skip.package} - ${skip.reason} (${skip.observed ?? "no detail"})`);
  }
  if (omitted > 0) {
    const byReason = {};
    for (const item of [...(result.failures ?? []), ...(result.warnings ?? []), ...(result.unverified ?? [])].slice(maxLines)) {
      byReason[item.reason] = (byReason[item.reason] ?? 0) + 1;
    }
    const tally = Object.entries(byReason).map(([reason, count]) => `${reason} x${count}`).join(", ");
    lines.push(`${prefix}: … ${omitted} further line(s) omitted to keep the remedy readable: ${tally}`);
  }
  return lines;
}

/** True when this module is the process entry point (the file-URL comparison that is Windows-correct). */
export function isMainModule(importMetaUrl, argv1) {
  if (!argv1) return false;
  return importMetaUrl === pathToFileURL(argv1).href;
}

/** `existsSync` re-exported so callers of this leaf do not import two modules. */
export const artifactExists = existsSync;
