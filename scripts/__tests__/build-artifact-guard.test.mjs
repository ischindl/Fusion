/*
FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565):
These tests exist because the incident they guard against passed every check that existed. On
2026-10-05 `pnpm build` exited 0 over a stale artifact, printing
`skipped unchanged packages: @runfusion/fusion, @fusion/dashboard`; `packages/cli/dist/bin.js` carried
the previous deploy's mtime and zero occurrences of `PULL_REQUEST_READINESS_VERSION` /
`MERGE_REVIEW_POLICY_VERSION`. A green exit 0 shipped a `dist` twelve hours older than the merge.

The scoping rules ARE the contract here, so most of what follows asserts WHERE a class runs as much as
what it reports: a check scoped to "packages a run rebuilt" verifies nothing in exactly the shape that
reached production, and a check that defaults to passing when its baseline is unknown turns every
unknown into a false green. Each false-positive shape that would have broken a healthy command is
pinned in the direction that keeps the command usable, with the incident named beside it.

All mtimes are driven through injected seams or `utimesSync`; nothing sleeps.
*/

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BUILD_MANIFEST_VERSION,
  buildManifestPath,
  buildVerificationTargets,
  evaluateDevBootArtifacts,
  formatVerificationLines,
  readBuildManifest,
  verifyBuildArtifacts,
  writeBuildManifest,
} from "../lib/build-artifact-guard.mjs";
import { DEFAULT_SLACK_MS } from "../lib/dist-freshness.mjs";
import { BUILD_CACHE_VERSION, computePackageSourceHash, discoverWorkspacePackages, main as buildMain, readPluginBuildCache, writePluginBuildCache } from "../build-workspace.mjs";
import { main as verifyMain } from "../verify-build-output.mjs";

const HOUR_MS = 3_600_000;

/* ------------------------------------------------------------------ injected-seam harness ---*/

/**
 * A whole in-memory filesystem: `{ files: { abs-relative-path: {mtimeMs, body, isDirectory} } }`.
 * Injecting stat/read/list is what lets a test state "this artifact is twelve hours old" without
 * waiting twelve hours, and "this baseline is in the future" without skewing a clock.
 */
function memFs(files, rootDir = "/root") {
  const statByPath = new Map();
  const entriesByDir = new Map();
  const absOf = (rel) => `${rootDir}/${rel}`;
  for (const [rel, spec] of Object.entries(files)) {
    const abs = absOf(rel);
    if (spec === null || spec === undefined) continue;
    const body = typeof spec === "string" ? spec : spec.body ?? "";
    statByPath.set(abs, {
      isFile: () => !(spec && spec.isDirectory),
      isDirectory: () => Boolean(spec && spec.isDirectory),
      mtimeMs: (spec && spec.mtimeMs) ?? 1_700_000_000_000,
      size: Buffer.byteLength(body),
    });
    // A declared directory must answer `listFn` with its real (possibly empty) contents, or "the
    // artifact tree exists and holds nothing" is indistinguishable from "the tree is not there".
    if (spec && spec.isDirectory && !entriesByDir.has(abs)) entriesByDir.set(abs, []);
  }
  for (const rel of Object.keys(files)) {
    const parts = rel.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      const dir = absOf(parts.slice(0, depth).join("/"));
      if (!entriesByDir.has(dir)) entriesByDir.set(dir, []);
      const child = parts[depth];
      if (!entriesByDir.get(dir).includes(child)) entriesByDir.get(dir).push(child);
    }
  }
  // A directory a walker can list is a directory it can also stat: every real filesystem answers both,
  // and a fixture that answers only one makes a source-tree walk report "nothing to scan".
  for (const dir of entriesByDir.keys()) {
    if (!statByPath.has(dir)) {
      statByPath.set(dir, { isFile: () => false, isDirectory: () => true, mtimeMs: 1_700_000_000_000, size: 0 });
    }
  }
  return {
    statFn: (abs) => statByPath.get(abs) ?? null,
    readFn: (abs) => {
      for (const [rel, spec] of Object.entries(files)) {
        if (absOf(rel) === abs) return typeof spec === "string" ? spec : spec?.body ?? null;
      }
      return null;
    },
    listFn: (abs) => {
      const names = entriesByDir.get(abs);
      if (!names) throw new Error("not a directory");
      return names;
    },
  };
}

const BASE_MS = 1_700_000_000_000;
const target = (overrides) => ({
  name: "@fusion/demo",
  dir: "packages/demo",
  requiredOutputs: ["packages/demo/dist/index.js"],
  ...overrides,
});

/* ------------------------------------------------------------ class: artifact-truth --------*/

test("artifact-truth reports each distinct way an artifact is not there", () => {
  const fs = memFs({
    "packages/demo/dist/missing.js": null,
    "packages/demo/dist/is-a-dir": { body: "", isDirectory: true },
  });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    readFileFn: fs.readFn,
    targets: [target({ requiredOutputs: ["packages/demo/dist/missing.js", "packages/demo/dist/is-a-dir"] })],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.failures.map((failure) => [failure.class, failure.file, failure.reason]),
    [
      ["artifact-truth", "packages/demo/dist/missing.js", "missing-output"],
      ["artifact-truth", "packages/demo/dist/is-a-dir", "not-a-file"],
    ],
    "one line per defect, each naming its class and file",
  );
});

test("artifact-truth names an empty artifact tree as its own defect, apart from absent outputs", () => {
  const fs = memFs({ "packages/demo/dist": { body: "", isDirectory: true } });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    targets: [target({ requiredOutputs: ["packages/demo/dist/index.js"] })],
  });
  assert.deepEqual(
    result.failures.map((failure) => failure.reason),
    ["missing-output", "empty-artifact-tree"],
    "a directory that exists and holds nothing says so, instead of hiding behind missing-output",
  );
});

test("artifact-truth runs for every selected package whatever the last run decided", () => {
  const fs = memFs({});
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    targets: [target({ decision: "skipped", reason: "unchanged", requiredOutputs: ["packages/demo/dist/index.js"] })],
  });
  assert.equal(result.failures.filter((failure) => failure.class === "artifact-truth").length, 1);
});

test("artifact-truth refuses an artifact whose recorded hash provably could not change", () => {
  const fs = memFs({ "packages/demo/dist/index.js": "export const a = 1;\n" });
  const healthy = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    degenerateHash: "sha256-degenerate",
    targets: [target({ sourceHash: "sha256-real" })],
  });
  assert.equal(healthy.ok, true);

  const blinded = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    degenerateHash: "sha256-degenerate",
    targets: [target({ sourceHash: "sha256-degenerate" })],
  });
  assert.deepEqual(blinded.failures.map((failure) => failure.reason), ["degenerate-source-hash"]);
});

test("a degenerate hash the build stamped is read without re-deriving the digest",
  () => {
    /*
     * The digest is a whole-tree git scan, so a boot path that had to recompute it to learn the fact
     * would simply not learn it (and a boot that scanned on every start is a boot people skip). The
     * build already knew at record time, so it stamps the entry and every later reader pays nothing.
     */
    const fs = memFs({ "packages/demo/dist/index.js": "export const a = 1;\n" });
    const targetFromRecord = buildVerificationTargets({
      packages: [{ name: "@fusion/demo", dir: "packages/demo" }],
      manifest: {
        entries: {
          "@fusion/demo": {
            requiredOutputs: ["packages/demo/dist/index.js"],
            sourceHash: "sha256-whatever-the-scan-returned",
            hashDegenerate: true,
          },
        },
      },
    }).targets[0];
    assert.equal(targetFromRecord.degenerateSourceHash, true);

    const stamped = verifyBuildArtifacts({
      rootDir: "/root",
      statFn: fs.statFn,
      listFn: fs.listFn,
      degenerateHash: null,
      targets: [target({ degenerateSourceHash: true })],
    });
    assert.deepEqual(stamped.failures.map((failure) => failure.reason), ["degenerate-source-hash"]);

    const clean = buildVerificationTargets({
      packages: [{ name: "@fusion/demo", dir: "packages/demo" }],
      manifest: { entries: { "@fusion/demo": { requiredOutputs: ["packages/demo/dist/index.js"], sourceHash: "sha256-real" } } },
    }).targets[0];
    assert.notEqual(clean.degenerateSourceHash, true, "an unstamped entry from an older manifest stays clean");
  });

/* ------------------------------------------------------------ class: marker -----------------*/

test("marker fails a fixture whose latest decision is `unchanged`, and passes once the marker is present", () => {
  /*
   * This is the 2026-10-05 fixture. The verdict for both shipped packages was
   * `{ shouldBuild: false, reason: "unchanged" }`, so ANY rule that only looks at packages a run
   * rebuilt reports nothing at all here. The marker check must therefore run on the skipped artifact.
   */
  const stale = memFs({ "packages/demo/dist/index.js": { body: "export const previousRelease = 1;\n", mtimeMs: BASE_MS - 12 * HOUR_MS } });
  const unchanged = { decision: "skipped", reason: "unchanged" };
  const failing = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: stale.statFn,
    listFn: stale.listFn,
    readFileFn: stale.readFn,
    markers: ["PULL_REQUEST_READINESS_VERSION"],
    classes: ["marker"],
    targets: [target(unchanged)],
  });
  assert.equal(failing.ok, false, "an artifact that cannot contain the current code is refused even when the run skipped it");
  assert.deepEqual(failing.failures.map((failure) => failure.class), ["marker"]);

  const current = memFs({ "packages/demo/dist/index.js": { body: "export const PULL_REQUEST_READINESS_VERSION = 7;\n", mtimeMs: BASE_MS - 12 * HOUR_MS } });
  const passing = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: current.statFn,
    listFn: current.listFn,
    readFileFn: current.readFn,
    markers: ["PULL_REQUEST_READINESS_VERSION"],
    classes: ["marker"],
    targets: [target(unchanged)],
  });
  assert.equal(passing.ok, true, "the same fixture with the marker present passes");
});

test("marker is not nested inside freshness and survives an unknown baseline", () => {
  const fs = memFs({ "packages/demo/dist/index.js": "export const a = 1;\n" });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    readFileFn: fs.readFn,
    markers: ["NOT_IN_THE_ARTIFACT"],
    targets: [target()],
  });
  assert.deepEqual(
    result.unverified.map((entry) => [entry.class, entry.reason]),
    [["freshness", "no-baseline"]],
    "the freshness class answers `unknown`",
  );
  assert.equal(result.ok, false, "an unknown baseline does not mask a marker failure");
});

test("marker reports each requested string, and a package with no artifact is reported once", () => {
  const fs = memFs({ "packages/demo/dist/index.js": "export const ONE = 1;\n" });
  const withArtifact = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    readFileFn: fs.readFn,
    markers: ["ONE", "TWO"],
    classes: ["marker"],
    targets: [target()],
  });
  assert.deepEqual(withArtifact.failures.map((failure) => failure.reason), ["marker-absent"], "only the marker that is genuinely absent fails");
  assert.match(withArtifact.failures[0].observed, /"TWO"/);

  const noArtifact = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: memFs({}).statFn,
    listFn: memFs({}).listFn,
    readFileFn: memFs({}).readFn,
    markers: ["ANY"],
    targets: [target()],
  });
  assert.deepEqual(
    noArtifact.failures.map((failure) => failure.class),
    ["artifact-truth"],
    "an absent artifact is one failure, not a marker failure piled on top of it",
  );
});

test("propagation mode demands of an artifact only what that package's own sources already contain", () => {
  /*
   * The build self-check cannot assert a string is in a package whose sources it never builds.
   * Asked in `assert` mode across a workspace, one deploy token living in @fusion/core refused a
   * healthy build over every other package. Propagation asks the narrower question that is still the
   * incident: the sources say this token exists, so the artifact must carry it.
   */
  const fixture = {
    "packages/demo/src/index.ts": "export const PULL_REQUEST_READINESS_VERSION = 7;\n",
    "packages/demo/dist/index.js": "export const previousRelease = 1;\n",
  };
  const layers = () => { const fs = memFs(fixture); return { statFn: fs.statFn, listFn: fs.listFn, readFileFn: fs.readFn }; };

  const stale = verifyBuildArtifacts({
    rootDir: "/root",
    ...layers(),
    markers: ["PULL_REQUEST_READINESS_VERSION"],
    classes: ["marker"],
    markerMode: "propagation",
    targets: [target()],
  });
  assert.deepEqual(stale.failures.map((failure) => failure.reason), ["marker-absent-from-artifact"]);

  const foreign = verifyBuildArtifacts({
    rootDir: "/root",
    ...layers(),
    markers: ["A_TOKEN_NO_SOURCE_IN_THIS_PACKAGE_MENTIONS"],
    classes: ["marker"],
    markerMode: "propagation",
    targets: [target()],
  });
  assert.equal(foreign.ok, true, "a token this package's sources never mention disproves nothing");
  assert.deepEqual(
    foreign.warnings.map((warning) => warning.reason),
    ["marker-inert"],
    "but a marker that proved nothing anywhere in scope is said out loud, not passed in silence",
  );
  assert.deepEqual(foreign.markerCoverage["A_TOKEN_NO_SOURCE_IN_THIS_PACKAGE_MENTIONS"], { artifactHits: 0, sourceHits: 0 });
  assert.deepEqual(stale.markerCoverage.PULL_REQUEST_READINESS_VERSION, { artifactHits: 0, sourceHits: 1 }, "the violation says where the token was found");

  const asserted = verifyBuildArtifacts({
    rootDir: "/root",
    ...layers(),
    markers: ["A_TOKEN_NO_SOURCE_IN_THIS_PACKAGE_MENTIONS"],
    classes: ["marker"],
    targets: [target()],
  });
  assert.equal(asserted.ok, false, "the operator's own --marker claim stays a violation: they named this package");
});

/* ------------------------------------------------------------ class: freshness --------------*/

test("freshness fails a built package whose output predates a baseline the operator stated", () => {
  const fs = memFs({ "packages/demo/dist/index.js": { body: "a", mtimeMs: BASE_MS } });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    baselineMsByPackage: { "@fusion/demo": BASE_MS + HOUR_MS },
    classes: ["freshness"],
    targets: [target({ decision: "built", reason: "changed-inputs" })],
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures[0].class, "freshness");
  assert.equal(result.failures[0].reason, "older-than-requested-since");
});

test("freshness fails a built package whose output predates the build that recorded producing it", () => {
  const fs = memFs({ "packages/demo/dist/index.js": { body: "a", mtimeMs: BASE_MS - 3 * HOUR_MS } });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    classes: ["freshness"],
    targets: [target({ decision: "built", baselineMs: BASE_MS })],
    priorBaselineMsByPackage: { "@fusion/demo": BASE_MS - 2 * HOUR_MS },
  });
  assert.equal(result.failures[0].reason, "older-than-recorded-build");
  assert.match(result.failures[0].observed, /predates the build that recorded producing it/);
});

test("freshness tolerates an incremental compiler that legitimately rewrote zero files", () => {
  /*
   * `tsconfig.base.json` sets `incremental` with a per-package `tsBuildInfoFile`, so a rebuild of a
   * package whose own sources did not move writes no `.js` at all. Refusing that would fail
   * `pnpm build --force` over an unchanged tree — the exact command the incident recovery uses.
   */
  const fs = memFs({ "packages/demo/dist/index.js": { body: "a", mtimeMs: BASE_MS - 10 * HOUR_MS } });
  const withPrior = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    classes: ["freshness"],
    targets: [target({ decision: "built", baselineMs: BASE_MS })],
    priorBaselineMsByPackage: { "@fusion/demo": BASE_MS - 11 * HOUR_MS },
  });
  assert.equal(withPrior.ok, true);
  assert.deepEqual(withPrior.warnings.map((warning) => warning.reason), ["adopted-prior-baseline"]);

  const noPrior = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    classes: ["freshness"],
    targets: [target({ decision: "built", baselineMs: BASE_MS })],
  });
  assert.equal(noPrior.ok, true, "an unprovable no-emit is `unverified`, never a refusal");
  assert.deepEqual(noPrior.unverified.map((entry) => entry.reason), ["nothing-emitted"]);
});

test("freshness never compares an artifact against its own run's record and calls that evidence", () => {
  // The caller's baseline and the "prior" one being the same timestamp is the SAME build, so there
  // is no second witness and the honest answer is `unverified`.
  const fs = memFs({ "packages/demo/dist/index.js": { body: "a", mtimeMs: BASE_MS - HOUR_MS } });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    classes: ["freshness"],
    targets: [target({ decision: "built", baselineMs: BASE_MS })],
    priorBaselineMsByPackage: { "@fusion/demo": BASE_MS },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.unverified.map((entry) => entry.reason), ["nothing-emitted"]);
});

test("freshness reports a future-dated baseline as unknown, not as a violation", () => {
  /*
   * A restored manifest or a clock that moved forward leaves `buildStartedAt` ahead of every output.
   * Nothing about the artifact is disproven by that, so it must not refuse a healthy build; the
   * injected clock is what lets a test state the skew without living through it.
   */
  const fs = memFs({ "packages/demo/dist/index.js": { body: "a", mtimeMs: BASE_MS } });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    classes: ["freshness"],
    targets: [target({ decision: "built", baselineMs: BASE_MS + 24 * HOUR_MS })],
    now: () => new Date(BASE_MS),
  });
  assert.equal(result.ok, true);
  assert.equal(result.unverified.length, 1);
});

test("freshness flags only the package that is actually stale when two disagree", () => {
  const fs = memFs({
    "packages/fresh/dist/index.js": { body: "a", mtimeMs: BASE_MS + 60_000 },
    "packages/stale/dist/index.js": { body: "a", mtimeMs: BASE_MS - HOUR_MS },
  });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    classes: ["freshness"],
    baselineMsByPackage: { "@fusion/fresh": BASE_MS, "@fusion/stale": BASE_MS },
    targets: [
      { name: "@fusion/fresh", dir: "packages/fresh", requiredOutputs: ["packages/fresh/dist/index.js"] },
      { name: "@fusion/stale", dir: "packages/stale", requiredOutputs: ["packages/stale/dist/index.js"] },
    ],
  });
  assert.deepEqual(result.failures.map((failure) => failure.package), ["@fusion/stale"]);
});

test("freshness warns rather than refuses when a package emitted some files and not others", () => {
  const fs = memFs({
    "packages/demo/dist/index.js": { body: "a", mtimeMs: BASE_MS + 60_000 },
    "packages/demo/dist/0000_initial.sql": { body: "a", mtimeMs: BASE_MS - HOUR_MS },
  });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    classes: ["freshness"],
    baselineMsByPackage: { "@fusion/demo": BASE_MS },
    targets: [target({ requiredOutputs: ["packages/demo/dist/index.js", "packages/demo/dist/0000_initial.sql"] })],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings.map((warning) => warning.reason), ["partially-stale-outputs"]);
});

/* ------------------------------------------------------------ manifest ----------------------*/

function diskWorkspace() {
  const root = mkdtempSync(path.join(tmpdir(), "rufu-565-artifact-"));
  return root;
}

test("manifest merge-on-write keeps a skipped package's own older baseline", () => {
  const root = diskWorkspace();
  try {
    writeBuildManifest({
      rootDir: root,
      entries: {
        "@fusion/skipped": { buildStartedAt: new Date(BASE_MS - HOUR_MS).toISOString(), decision: "built", requiredOutputs: ["packages/skipped/dist/index.js"] },
      },
      now: () => new Date(BASE_MS - HOUR_MS),
    });
    const { manifest, written } = writeBuildManifest({
      rootDir: root,
      entries: { "@fusion/built": { buildStartedAt: new Date(BASE_MS).toISOString(), decision: "built", requiredOutputs: ["packages/built/dist/index.js"] } },
      now: () => new Date(BASE_MS),
    });
    assert.equal(written, true);
    assert.equal(manifest.entries["@fusion/skipped"].buildStartedAt, new Date(BASE_MS - HOUR_MS).toISOString(), "the untouched entry keeps the baseline that describes ITS build");
    assert.equal(manifest.entries["@fusion/built"].buildStartedAt, new Date(BASE_MS).toISOString());
    assert.equal(readBuildManifest({ rootDir: root }).version, BUILD_MANIFEST_VERSION);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("manifest reads as absent when it is missing, corrupt, or written by another format", () => {
  const root = diskWorkspace();
  try {
    assert.equal(readBuildManifest({ rootDir: root }), null, "nothing has ever been recorded here");
    mkdirSync(path.dirname(buildManifestPath(root)), { recursive: true });
    writeFileSync(buildManifestPath(root), "{ this is not json");
    assert.equal(readBuildManifest({ rootDir: root }), null);
    writeFileSync(buildManifestPath(root), JSON.stringify({ version: BUILD_MANIFEST_VERSION + 1, entries: {} }));
    assert.equal(readBuildManifest({ rootDir: root }), null, "a foreign version is not an empty record");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the manifest version is its own and does not travel with the cache versions", () => {
  assert.equal(BUILD_MANIFEST_VERSION, 1);
});

/* ------------------------------------------------------------ baseline resolution -----------*/

test("baseline resolution prefers the manifest run, then the cache built-at minus slack, then nothing", () => {
  const packages = [
    { name: "@from/manifest", dir: "packages/a", requiredOutputs: ["a/dist/i.js"] },
    { name: "@from/cache", dir: "packages/b", requiredOutputs: ["b/dist/i.js"] },
    { name: "@from/nothing", dir: "packages/c", requiredOutputs: ["c/dist/i.js"] },
  ];
  const manifest = { version: 1, entries: { "@from/manifest": { buildStartedAt: new Date(BASE_MS).toISOString(), requiredOutputs: ["a/dist/i.js"] } } };
  const cache = { entries: { "@from/cache": { builtAt: new Date(BASE_MS + 30_000).toISOString() } } };
  const resolved = buildVerificationTargets({ packages, manifest, cache });
  assert.equal(resolved.targets[0].baselineMs, BASE_MS);
  assert.equal(resolved.targets[1].baselineMs, BASE_MS + 30_000 - DEFAULT_SLACK_MS, "the cache stamp is taken after the emit, so it is discounted by the slack");
  assert.equal(resolved.targets[2].baselineMs, undefined);

  const builtOnly = buildVerificationTargets({
    packages,
    manifest,
    cache,
    decisions: { "@from/manifest": { decision: "built" } },
    builtNames: ["@from/manifest"],
    baselinesForBuiltOnly: true,
  });
  assert.equal(builtOnly.targets[0].baselineMs, BASE_MS);
  assert.equal(builtOnly.targets[1].baselineMs, undefined, "a package this run did not build is not judged against a record it did not write");
});

test("baseline resolution does not read `built` out of a manifest entry left by a finished run", () => {
  const packages = [{ name: "@fusion/demo", dir: "packages/demo", requiredOutputs: ["packages/demo/dist/index.js"] }];
  const manifest = { version: 1, entries: { "@fusion/demo": { decision: "built", buildStartedAt: new Date(BASE_MS).toISOString() } } };
  const resolved = buildVerificationTargets({
    packages,
    manifest,
    decisions: {},
    builtNames: [],
    baselinesForBuiltOnly: true,
  });
  assert.equal(resolved.targets[0].decision, "built", "the recorded word is still reported as history");
  assert.equal(resolved.targets[0].baselineMs, undefined, "but it does not make this run the author of that build");
});

/* ------------------------------------------------------------ dev boot ----------------------*/

function withBootManifest(body) {
  const root = diskWorkspace();
  mkdirSync(path.dirname(buildManifestPath(root)), { recursive: true });
  writeFileSync(buildManifestPath(root), JSON.stringify(body));
  return root;
}

const BOOT_ENTRY = { decision: "built", buildStartedAt: new Date(BASE_MS).toISOString(), requiredOutputs: ["packages/core/dist/index.js"] };

test("dev boot boots when nothing has ever been recorded as built", () => {
  const root = diskWorkspace();
  try {
    assert.equal(evaluateDevBootArtifacts({ rootDir: root, statFn: () => null }).disposition, "continue");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dev boot refuses a recorded artifact that is not there, and honors its two escape hatches", () => {
  const root = withBootManifest({ version: BUILD_MANIFEST_VERSION, entries: { "@fusion/core": BOOT_ENTRY } });
  try {
    const fs = memFs({}, root);
    const base = { rootDir: root, statFn: fs.statFn, listFn: fs.listFn, readFileFn: fs.readFn };
    assert.equal(evaluateDevBootArtifacts({ ...base, env: {} }).disposition, "refuse");
    assert.equal(evaluateDevBootArtifacts({ ...base, env: { FUSION_SKIP_BUILD_ARTIFACT_CHECK: "1" } }).disposition, "warn");
    assert.equal(evaluateDevBootArtifacts({ ...base, env: { FUSION_BUILD_VERIFY_REBUILD: "1" } }).disposition, "rebuild");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dev boot warns but boots when only the recorded source hash disagrees", () => {
  /*
   * `pnpm dev dashboard` defaults to the `client` prebuild, which rebuilds core/engine/dashboard
   * OUTSIDE build-workspace. Its manifest entry is therefore legitimately older than the artifact on
   * disk, and refusing that would break the default dev command for a signal that means nothing.
   */
  const root = withBootManifest({ version: BUILD_MANIFEST_VERSION, entries: { "@fusion/core": { ...BOOT_ENTRY, sourceHash: "sha256-old" } } });
  try {
    const fs = memFs({ "packages/core/dist/index.js": "export const core = 1;\n" }, root);
    const verdict = evaluateDevBootArtifacts({
      rootDir: root,
      currentSourceHashes: { "@fusion/core": "sha256-new" },
      statFn: fs.statFn,
      listFn: fs.listFn,
      readFileFn: fs.readFn,
      env: {},
    });
    assert.equal(verdict.disposition, "warn");
    assert.deepEqual(verdict.warnings.map((warning) => warning.reason), ["source-hash-disagrees"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dev boot boots a healthy recorded artifact with nothing to say", () => {
  const root = withBootManifest({ version: BUILD_MANIFEST_VERSION, entries: { "@fusion/core": BOOT_ENTRY } });
  try {
    const fs = memFs({ "packages/core/dist/index.js": "export const core = 1;\n" }, root);
    const verdict = evaluateDevBootArtifacts({ rootDir: root, statFn: fs.statFn, listFn: fs.listFn, readFileFn: fs.readFn, env: {} });
    assert.equal(verdict.disposition, "continue");
    assert.deepEqual(verdict.warnings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every line the guard prints names the class that produced it", () => {
  const fs = memFs({ "packages/demo/dist/index.js": "export const a = 1;\n" });
  const result = verifyBuildArtifacts({
    rootDir: "/root",
    statFn: fs.statFn,
    listFn: fs.listFn,
    readFileFn: fs.readFn,
    markers: ["NOPE"],
    targets: [target()],
  });
  const lines = formatVerificationLines(result, { prefix: "guard" });
  assert.ok(lines.length >= 2);
  for (const line of lines) {
    assert.match(line, /^guard: (VIOLATION|WARNING|UNVERIFIED) \[(marker|freshness|artifact-truth)\] /);
  }
});

test("a refusal over a whole artifact tree stays readable instead of becoming a wall", () => {
  /*
   * Measured on the real tree: with one package's `dist/` moved away, the guard had 277 violations to
   * print and the operator's remedy — `pnpm build` — was below a screenful of identical reasons. A
   * message nobody reads is the same failure as a check nobody runs, so the print is capped and the
   * remainder is tallied rather than dropped: the COUNT still has to reach the operator.
   */
  const many = {
    failures: Array.from({ length: 277 }, (_unused, index) => ({
      package: "@fusion/dashboard",
      file: `packages/dashboard/dist/module-${index}.js`,
      class: "artifact-truth",
      reason: "missing-output",
      observed: "absent",
    })),
    warnings: [],
    unverified: [],
  };
  const uncapped = formatVerificationLines(many, { prefix: "guard" });
  assert.equal(uncapped.length, 277, "the default stays exhaustive for a log that wants everything");

  const capped = formatVerificationLines(many, { prefix: "guard", maxLines: 10 });
  assert.equal(capped.length, 11, "ten lines plus one tally line");
  assert.match(capped.at(-1), /267 further line\(s\) omitted/);
  assert.match(capped.at(-1), /missing-output x267/, "the tally keeps the count honest");
});

/* ------------------------------------------------------------ callable CLI ------------------*/

function captureStreams() {
  const out = [];
  const err = [];
  const stdout = { write: (text) => out.push(String(text)) };
  const stderr = { write: (text) => err.push(String(text)) };
  return { out, err, stdout, stderr };
}

test("verify-build-output: exits 1 on a violation, 0 when clean, 2 on an unusable invocation", () => {
  const root = diskWorkspace();
  try {
    mkdirSync(path.join(root, "packages/demo/dist"), { recursive: true });
    writeFileSync(path.join(root, "packages/demo/package.json"), JSON.stringify({ name: "@fusion/demo", version: "1.0.0", main: "./dist/index.js", scripts: { build: "tsc" } }));
    writeFileSync(path.join(root, "packages/demo/dist/index.js"), "export const demo = 1;\n");
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");

    const clean = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo"], clean), 0, "an artifact that exists and is named passes");

    const violated = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo", "--marker", "NOT_PRESENT"], violated), 1);
    assert.ok(violated.err.some((line) => line.includes("VIOLATION [marker]")), "violations reach stderr with their class");
    assert.ok(!violated.out.some((line) => line.includes("VIOLATION")), "stdout stays free of the rejection text");

    const usage = captureStreams();
    assert.equal(verifyMain(["--package"], usage), 2);
    assert.ok(usage.err.some((line) => line.includes("error:")), "an unusable invocation says what is wrong");
    assert.ok(usage.err.some((line) => line.includes("help:")), "and points at the help");

    const unknownName = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@no/such"], unknownName), 2, "a name that matches no package is usage error, not an empty pass");

    const json = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo", "--marker", "NOT_PRESENT", "--json"], json), 1);
    const payload = JSON.parse(json.out.join(""));
    assert.equal(payload.ok, false);
    assert.equal(payload.failures[0].class, "marker");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify-build-output: --since relaxes the freshness class only, never marker or artifact-truth", () => {
  const root = diskWorkspace();
  try {
    mkdirSync(path.join(root, "packages/demo/dist"), { recursive: true });
    writeFileSync(path.join(root, "packages/demo/package.json"), JSON.stringify({ name: "@fusion/demo", version: "1.0.0", main: "./dist/index.js", scripts: { build: "tsc" } }));
    writeFileSync(path.join(root, "packages/demo/dist/index.js"), "export const demo = 1;\n");
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    const futureEpoch = Math.floor((Date.now() + 2 * HOUR_MS) / 1000);

    const fresh = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo", "--since", String(futureEpoch)], fresh), 1);
    assert.ok(fresh.err.some((line) => line.includes("VIOLATION [freshness]")), "a baseline the artifact cannot satisfy fails the freshness class");

    const withMarker = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo", "--since", String(futureEpoch), "--marker", "demo"], withMarker), 1);
    assert.ok(
      withMarker.err.some((line) => line.includes("VIOLATION [freshness]")) && !withMarker.err.some((line) => line.includes("VIOLATION [marker]")),
      "the marker passed while freshness still failed: the relaxation reached one class only",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify-build-output: --strict turns 'could not verify' into a refusal, and only that", () => {
  /*
   * `unverified` exists so the tool can be honest without being tyrannical: a package nobody ever
   * built has no baseline, and a caller asking "is this artifact self-evidently broken" should not
   * stop for that. A caller that refuses to ship what it cannot account for has to say so, and that
   * decision belongs to the caller, not to the checker.
   */
  const root = diskWorkspace();
  try {
    mkdirSync(path.join(root, "packages/demo/dist"), { recursive: true });
    writeFileSync(path.join(root, "packages/demo/package.json"), JSON.stringify({ name: "@fusion/demo", version: "1.0.0", main: "./dist/index.js", scripts: { build: "tsc" } }));
    writeFileSync(path.join(root, "packages/demo/dist/index.js"), "export const demo = 1;\n");
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");

    const lenient = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo"], lenient), 0, "no baseline and no violation is a pass by default");
    assert.ok(lenient.out.some((line) => line.includes("unverified=1")), "and the gap is still counted on the summary line");

    const strict = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo", "--strict"], strict), 1, "--strict refuses to ship what it could not verify");
    assert.ok(strict.out.some((line) => line.includes("--strict")), "and says which rule cost it the exit code");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify-build-output: an unknown baseline reports unverified freshness and still fails on the other classes", () => {
  const root = diskWorkspace();
  try {
    mkdirSync(path.join(root, "packages/demo/dist"), { recursive: true });
    writeFileSync(path.join(root, "packages/demo/package.json"), JSON.stringify({ name: "@fusion/demo", version: "1.0.0", main: "./dist/index.js", scripts: { build: "tsc" } }));
    writeFileSync(path.join(root, "packages/demo/dist/index.js"), "export const demo = 1;\n");
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");

    const streams = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo", "--marker", "MISSING"], streams), 1);
    assert.ok(streams.out.some((line) => line.includes("UNVERIFIED [freshness]")), "no baseline is stated as unknown, not as a pass");
    assert.ok(streams.err.some((line) => line.includes("VIOLATION [marker]")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ build self-verification -------*/

/*
 * A throwaway workspace in the shape `build-workspace.mjs` expects, small enough that a whole
 * `main()` run costs one stubbed spawn. Reused rather than imported from build-workspace.test.mjs
 * because that file's fixture carries the RUFU-548 migration-asset shape this file does not need.
 */
function createBuildWorkspace() {
  const root = mkdtempSync(path.join(tmpdir(), "rufu-565-build-"));
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "workspace-root", private: true }, null, 2));
  writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  mkdirSync(path.join(root, "packages/demo/src"), { recursive: true });
  writeFileSync(path.join(root, "packages/demo/package.json"), JSON.stringify({ name: "@fusion/demo", version: "1.0.0", main: "./dist/index.js", scripts: { build: "tsc" } }, null, 2));
  writeFileSync(path.join(root, "packages/demo/src/index.ts"), "export const demo = 1;\n");
  mkdirSync(path.join(root, "packages/demo/dist"), { recursive: true });
  writeFileSync(path.join(root, "packages/demo/dist/index.js"), "export const demo = 1;\n");
  /*
   * Two fixture properties the incident's shape depends on, both copied from the real repository:
   * - `dist/` and `.fusion/` are IGNORED, so rewriting an artifact never changes the package's live
   *   source hash. A fixture that tracked `dist` would go cold the moment a test wrote a stale
   *   artifact into it, and the run would rebuild instead of skipping - silently testing nothing.
   * - a real git index exists, so the live source hash is NON-degenerate. With nothing tracked the
   *   selection is provably empty and a spec-verified run refuses to skip on it whatever the cache
   *   claims, which is the Step-2 rule, not the shape under test here.
   */
  writeFileSync(path.join(root, ".gitignore"), "dist/\n.fusion/\n");
  spawnSync("git", ["init"], { cwd: root, stdio: "ignore" });
  spawnSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
  /*
   * Pin every mtime to a fixed past instant. A fresh temp tree has an artifact as new as its sources,
   * and the plan stage's own-directory mtime rule (RUFU-565's `stale-output`) would then rebuild the
   * package for a reason unrelated to what any of these tests are asserting. With sources pinned
   * behind the seeded artifact, a warm cache skips for the reason under test and nothing else.
   */
  const pinned = new Date(Date.now() - 2 * HOUR_MS);
  for (const rel of ["packages/demo/src/index.ts", "packages/demo/package.json", "packages/demo/dist/index.js"]) {
    utimesSync(path.join(root, rel), pinned, pinned);
  }
  return root;
}

const DEMO_PACKAGE = { name: "@fusion/demo", dir: "packages/demo", requiredOutputs: ["packages/demo/dist/index.js"] };

/** The live hash for the fixture package: the value that makes its cache entry warm. */
function liveHash(root) {
  const discovered = discoverWorkspacePackages(root).find((pkg) => pkg.name === "@fusion/demo");
  return computePackageSourceHash(discovered, root);
}

function runBuild(options) {
  const out = [];
  const stdout = { write: (text) => out.push(String(text)) };
  const stderr = { write: (text) => out.push(String(text)) };
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  const originalLog = console.log;
  const originalError = console.error;
  process.stdout.write = stdout.write;
  process.stderr.write = stderr.write;
  console.log = (...args) => out.push(args.join(" "));
  console.error = (...args) => out.push(args.join(" "));
  try {
    return { status: buildMain(options), log: out };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
    console.log = originalLog;
    console.error = originalError;
  }
}

function seedCacheAndManifest(root, { sourceHash, buildStartedMs, markerBody }) {
  mkdirSync(path.join(root, ".fusion", "cache"), { recursive: true });
  writeFileSync(
    path.join(root, ".fusion", "cache", "plugin-build-cache.json"),
    JSON.stringify({ version: 3, entries: { "@fusion/demo": { sourceHash, builtAt: new Date(buildStartedMs).toISOString() } } }, null, 2),
  );
  writeFileSync(path.join(root, "packages/demo/dist/index.js"), markerBody);
  utimesSync(path.join(root, "packages/demo/dist/index.js"), new Date(buildStartedMs), new Date(buildStartedMs));
}

/** A build stub that does what a real build does: write the package's declared output. */
function emittingSpawn(root) {
  return () => {
    const out = path.join(root, "packages/demo/dist/index.js");
    writeFileSync(out, "export const demo = 1;\n");
    const now = new Date();
    utimesSync(out, now, now);
    return { status: 0 };
  };
}

test("the incident shape: sources carry a token the skipped artifact does not, and the build refuses", () => {
  /*
   * The 2026-10-05 shape, made executable. The merged source says `PULL_REQUEST_READINESS_VERSION`
   * exists; the dist on disk is from before that merge; the run rebuilds NOTHING, so every rule scoped
   * to "packages this run built" is silent and the command still has to refuse. Refusing because the
   * package's OWN sources contain the token is what lets one workspace-wide marker string coexist
   * with 30 packages that never mention it.
   */
  const root = createBuildWorkspace();
  try {
    const src = path.join(root, "packages/demo/src/index.ts");
    writeFileSync(src, "export const PULL_REQUEST_READINESS_VERSION = 7;\n");
    const mergedAt = new Date(Date.now() - 2 * HOUR_MS);
    // A checkout leaves merged bytes and an old mtime; a new mtime here would trigger the plan stage's
    // own mtime rule and test that instead of the artifact.
    utimesSync(src, mergedAt, mergedAt);
    seedCacheAndManifest(root, { sourceHash: liveHash(root), buildStartedMs: Date.now() - HOUR_MS, markerBody: "export const previousRelease = 1;\n" });

    const run = runBuild({
      rootDir: root,
      spawnFn: () => ({ status: 0 }),
      env: {},
      verifyMarkers: ["PULL_REQUEST_READINESS_VERSION"],
    });
    assert.ok(run.log.some((line) => line.includes("skipped unchanged packages: @fusion/demo")), "the run genuinely planned zero packages");
    assert.equal(run.status, 1, "a zero-package run whose artifact lacks what its sources contain is refused");
    assert.ok(
      run.log.some((line) => line.includes("VIOLATION [marker]") && line.includes("marker-absent-from-artifact")),
      `expected a propagation violation, saw: ${run.log.filter((line) => line.includes("marker")).join(" | ")}`,
    );

    writeFileSync(path.join(root, "packages/demo/dist/index.js"), "export const PULL_REQUEST_READINESS_VERSION = 7;\n");
    const repaired = runBuild({
      rootDir: root,
      spawnFn: () => ({ status: 0 }),
      env: {},
      verifyMarkers: ["PULL_REQUEST_READINESS_VERSION"],
    });
    assert.equal(repaired.status, 0, "the same run with the marker present is green");
    assert.equal(readPluginBuildCache(root).entries["@fusion/demo"].sourceHash, liveHash(root), "and it did not touch the cache entry it skipped on");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a requested marker that exists nowhere in scope is refused rather than waved through", () => {
  /*
   * The mirror image of the false-positive problem: propagation must not become a check that can be
   * satisfied by matching nothing. A typo'd or renamed token would otherwise produce zero violations
   * AND zero evidence, which is the self-approving exit 0 this guard exists to retire.
   */
  const root = createBuildWorkspace();
  try {
    seedCacheAndManifest(root, { sourceHash: liveHash(root), buildStartedMs: Date.now() - HOUR_MS, markerBody: "export const demo = 1;\n" });
    const run = runBuild({ rootDir: root, spawnFn: () => ({ status: 0 }), env: {}, verifyMarkers: ["A_TOKEN_NOT_IN_THIS_REPOSITORY"] });
    assert.equal(run.status, 1, "an inert marker costs the run its exit 0");
    assert.ok(run.log.some((line) => line.includes("marker-inert")) || run.log.join(" ").includes("Nothing was verified"), `expected an inert-marker report, saw: ${run.log.join(" | ")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a healthy no-op run reports zero freshness violations and keeps every record it skipped on", () => {
  /*
   * The false-positive family that would have made this guard unusable: a skipped package keeps its
   * own older baseline through merge-on-write, a package whose own sources are unchanged is never
   * judged against this run's start, and an untouched cache entry keeps its previous hash.
   */
  const root = createBuildWorkspace();
  try {
    const warm = liveHash(root);
    const emits = emittingSpawn(root);
    const seededRun = runBuild({ rootDir: root, spawnFn: emits, env: {} });
    assert.equal(seededRun.status, 0, "a first real build is green");
    const recorded = readBuildManifest({ rootDir: root }).entries["@fusion/demo"];
    assert.ok(recorded, "the build recorded what it built");
    const cacheBefore = readPluginBuildCache(root).entries;

    const run = runBuild({ rootDir: root, spawnFn: emits, env: {} });
    assert.equal(run.status, 0);
    assert.ok(
      !run.log.some((line) => line.includes("VIOLATION")),
      `no violation lines expected, saw: ${run.log.filter((line) => line.includes("VIOLATION")).join(" | ")}`,
    );
    assert.deepEqual(readPluginBuildCache(root).entries, cacheBefore, "an untouched cache entry was not rewritten");
    assert.equal(
      readBuildManifest({ rootDir: root }).entries["@fusion/demo"].buildStartedAt,
      recorded.buildStartedAt,
      "merge-on-write left the skipped package on the baseline that describes ITS build",
    );
    assert.equal(readBuildManifest({ rootDir: root }).entries["@fusion/demo"].sourceHash, warm);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a run that wrote nothing into an artifact older than the previous record reports it without blaming this run", () => {
  /*
   * What this shape proves, and what it does not. The bytes are older than a build that claimed to
   * produce them, so SOMETHING is wrong with the record — but the run being asked did not write those
   * bytes either, and it has no way to name who did. Refusing here is the false positive this card
   * measured against the real tree: eight healthy packages (engine, plugin-sdk, six plugins) failed a
   * green incremental build for exactly a contradicted record they did not author. So the build says
   * `UNVERIFIED [freshness] no-emit-provenance-unknown` and keeps going, and the fatal form of the same
   * question lives where the claim is unambiguous — the operator command, below.
   */
  const root = createBuildWorkspace();
  try {
    writeBuildManifest({
      rootDir: root,
      entries: {
        "@fusion/demo": {
          buildStartedAt: new Date(Date.now() - 2 * HOUR_MS).toISOString(),
          decision: "built",
          requiredOutputs: ["packages/demo/dist/index.js"],
        },
      },
      now: () => new Date(Date.now() - 2 * HOUR_MS),
    });
    writeFileSync(path.join(root, "packages/demo/dist/index.js"), "export const demo = 1;\n");
    utimesSync(path.join(root, "packages/demo/dist/index.js"), new Date(Date.now() - 6 * HOUR_MS), new Date(Date.now() - 6 * HOUR_MS));

    const run = runBuild({ rootDir: root, spawnFn: () => ({ status: 0 }), env: {} });
    assert.ok(run.log.some((line) => line.includes("planned builds: @fusion/demo")), "the package really was rebuilt this run");
    assert.ok(
      run.log.some((line) => line.includes("UNVERIFIED [freshness]") && line.includes("no-emit-provenance-unknown")),
      "the contradiction is announced with a name",
    );
    assert.equal(run.status, 0, "a run cannot be failed for a claim it never made");

    const record = readBuildManifest({ rootDir: root });
    assert.equal(record.entries["@fusion/demo"].zeroEmit, true, "the run records that it wrote nothing");
    assert.equal(record.entries["@fusion/demo"].writeProven, "unknown", "and that nobody can say who wrote the bytes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the freshness violation stays fatal where two records contradict the artifact", () => {
  /*
   * The manifest says one build wrote these bytes an hour ago; the build cache independently says a
   * build finished ninety minutes ago; the file on disk is six hours old. No incremental no-op explains
   * that — only something replacing the artifact does — so the operator command refuses rather than
   * reporting unknown provenance. With one record only, the same bytes are `unverified`: the guard
   * declines to convict on a single witness, because the healthy incremental tree looks identical.
   */
  const root = createBuildWorkspace();
  try {
    writeBuildManifest({
      rootDir: root,
      entries: {
        "@fusion/demo": {
          buildStartedAt: new Date(Date.now() - HOUR_MS).toISOString(),
          decision: "built",
          zeroEmit: false,
          writeProven: "this-build",
          requiredOutputs: ["packages/demo/dist/index.js"],
        },
      },
      now: () => new Date(Date.now() - HOUR_MS),
    });
    writePluginBuildCache(root, {
      version: BUILD_CACHE_VERSION,
      entries: { "@fusion/demo": { sourceHash: "sha256-demo", builtAt: new Date(Date.now() - 90 * 60_000).toISOString() } },
    });
    writeFileSync(path.join(root, "packages/demo/dist/index.js"), "export const demo = 1;\n");
    utimesSync(path.join(root, "packages/demo/dist/index.js"), new Date(Date.now() - 6 * HOUR_MS), new Date(Date.now() - 6 * HOUR_MS));

    const streams = captureStreams();
    const code = verifyMain(["--root", root, "--package", "@fusion/demo"], streams);
    assert.equal(code, 1);
    assert.ok(streams.err.some((line) => line.includes("VIOLATION [freshness]") && line.includes("older-than-recorded-build")));

    // One witness, same bytes: unknown provenance, and the command stays at zero.
    rmSync(path.join(root, ".fusion", "cache", "plugin-build-cache.json"), { force: true });
    const single = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo"], single), 0);
    assert.ok(single.out.some((line) => line.includes("UNVERIFIED [freshness]") || line.includes("unverified=1")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an incremental no-emit build carries the previous baseline forward instead of convicting the next build", () => {
  /*
   * The healthy shape, measured rather than imagined: touching one core source invalidates 31 packages,
   * and `tsc --incremental` rewrites nothing in the eight whose own sources did not move. Stamping this
   * run's start over those outputs turns the NEXT healthy build red, permanently. The record therefore
   * stays with the build that provably wrote the bytes.
   */
  const root = createBuildWorkspace();
  const t0 = Date.now();
  // A fake clock per run: three rebuilds happen inside milliseconds of each other in a test, and a
  // 2-second slack cannot otherwise tell "the outputs are older than this run" from "they are not".
  const clock = (offsetMs) => () => new Date(t0 + offsetMs);
  try {
    const writes = () => {
      const out = path.join(root, "packages/demo/dist/index.js");
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, "export const demo = 1;\n");
      return { status: 0 };
    };
    const writesNothing = () => ({ status: 0 });

    assert.equal(runBuild({ rootDir: root, spawnFn: writes, nowFn: clock(0), env: {} }).status, 0);
    const first = readBuildManifest({ rootDir: root }).entries["@fusion/demo"];
    assert.equal(first.zeroEmit, false, "this build wrote the bytes it claims");
    assert.equal(first.writeProven, "this-build");

    // A later run rebuilds the package and tsc incremental rewrites zero files. The baseline must not
    // creep forward onto a run that wrote nothing, or the run AFTER it is refused for a tree that is fine.
    assert.equal(runBuild({ rootDir: root, spawnFn: writesNothing, force: true, nowFn: clock(10 * 60_000), env: {} }).status, 0);
    const second = readBuildManifest({ rootDir: root }).entries["@fusion/demo"];
    assert.equal(second.zeroEmit, true);
    assert.equal(second.writeProven, "prior-build");
    assert.equal(second.buildStartedAt, first.buildStartedAt, "the claim stays with the build that wrote them");

    assert.equal(runBuild({ rootDir: root, spawnFn: writesNothing, force: true, nowFn: clock(20 * 60_000), env: {} }).status, 0);
    assert.equal(
      readBuildManifest({ rootDir: root }).entries["@fusion/demo"].buildStartedAt,
      first.buildStartedAt,
      "a chain of no-emit rebuilds keeps one baseline, and stays green",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the operator command refuses the same artifact, in all three classes", () => {
  const root = createBuildWorkspace();
  try {
    const streams = captureStreams();
    const code = verifyMain(
      ["--root", root, "--package", "@fusion/demo", "--marker", "NOT_PRESENT", "--since", String(Math.floor((Date.now() + HOUR_MS) / 1000))],
      streams,
    );
    assert.equal(code, 1);
    assert.ok(streams.err.some((line) => line.includes("VIOLATION [marker]")));
    assert.ok(streams.err.some((line) => line.includes("VIOLATION [freshness]")));

    rmSync(path.join(root, "packages/demo/dist/index.js"), { force: true });
    const truth = captureStreams();
    assert.equal(verifyMain(["--root", root, "--package", "@fusion/demo"], truth), 1);
    assert.ok(truth.err.some((line) => line.includes("VIOLATION [artifact-truth]")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the command exits 2 before doing any work when the invocation is unusable", () => {
  // A real subprocess, because the exit code a deploy script reads is part of the contract.
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "verify-build-output.mjs");
  const result = spawnSync(process.execPath, [script, "--nope"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /error:/);
  assert.match(result.stderr, /help:/);
});
