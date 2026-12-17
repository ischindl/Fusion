import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  BUILD_CACHE_VERSION,
  PLUGIN_BUILD_GLOBAL_INPUT_PATHS,
  computePluginSourceHash,
  discoverWorkspacePackages,
  ensureFullPackageCliPlanned,
  detectPoisonedSkipHash,
  emptyScanDigest,
  evaluatePackageBuild,
  main,
  packageOwnInputFiles,
  planWorkspaceBuild,
  recordSuccessfulPackageBuilds,
  staleInputsAgainstOutputs,
  readPluginBuildCache,
  requiredPluginOutputs,
  wantsFullCliPackage,
} from "../build-workspace.mjs";

function createWorkspace() {
  const root = mkdtempSync(path.join(tmpdir(), "fn-7290-build-workspace-"));
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n  - 'plugins/*'\n");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "workspace-root", private: true }, null, 2));
  writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ extends: "./tsconfig.base.json" }, null, 2));
  writeFileSync(path.join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true } }, null, 2));
  mkdirSync(path.join(root, "plugins"), { recursive: true });
  writeFileSync(path.join(root, "plugins", "tsconfig.base.json"), JSON.stringify({ extends: "../tsconfig.base.json" }, null, 2));
  mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  writeFileSync(path.join(root, "scripts", "build-workspace.mjs"), "export {};\n");
  writeFileSync(path.join(root, "scripts", "lib", "content-hash.mjs"), "export {};\n");
  writePackage(root, "packages/core", {
    name: "@fusion/core",
    // RUFU-548: the real core build is no longer bare `tsc` — it stages its migration SQL.
    // Keep the fixture faithful so a future build-script-sensitive rule is exercised on the
    // script this repository actually ships.
    scripts: { build: "tsc && node ../../scripts/lib/stage-postgres-migrations.mjs --dest=packages/core/dist/postgres/migrations" },
  });
  mkdirSync(path.join(root, "packages/core", "src"), { recursive: true });
  writeFileSync(path.join(root, "packages/core", "src", "index.ts"), "export const core = 1;\n");
  writePackage(root, "packages/desktop", {
    name: "@fusion/desktop",
    scripts: { build: "tsc" },
  });
  writePackage(root, "plugins/fusion-plugin-alpha", {
    name: "@fusion-plugin-examples/alpha",
    scripts: { build: "tsc" },
    dependencies: { "@fusion/core": "workspace:*" },
    exports: { ".": { types: "./src/index.ts", import: "./dist/index.js" } },
  });
  mkdirSync(path.join(root, "plugins/fusion-plugin-alpha", "src"), { recursive: true });
  writeFileSync(path.join(root, "plugins/fusion-plugin-alpha", "src", "index.ts"), "export const alpha = 1;\n");
  return root;
}

function writePackage(root, dir, manifest) {
  mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, dir, "package.json"), JSON.stringify(manifest, null, 2));
}

function withWorkspace(fn) {
  const root = createWorkspace();
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function initGit(root) {
  spawnSync("git", ["init"], { cwd: root, stdio: "ignore" });
  spawnSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
}

function packageByName(packages, name) {
  return packages.find((pkg) => pkg.name === name);
}

function writePluginDist(root, dir = "plugins/fusion-plugin-alpha") {
  mkdirSync(path.join(root, dir, "dist"), { recursive: true });
  writeFileSync(path.join(root, dir, "dist", "index.js"), "export const alpha = 1;\n");
}

/*
FNXC:SchemaAssetPairing 2026-11-17-16:23 (RUFU-548):
A FRESH @fusion/core dist is no longer just the tsc JS mirror: the build stages its migration
SQL and dist/postgres/migrations/0000_initial.sql is a registered required output, so a warm
skip may rest on that staged half being present. Tests that expect a warm skip must fabricate
the FULL required set and thereby state the staged asset exists; a fixture emitting only
dist/*.js now (correctly) forces a `missing-output` rebuild — that refusal is the drift class
this card removes, so the fixtures must not silently re-encode the pre-staging shape.
*/
function writeCoreDist(root) {
  mkdirSync(path.join(root, "packages/core", "dist", "postgres", "migrations"), { recursive: true });
  writeFileSync(path.join(root, "packages/core", "dist", "index.js"), "export const core = 1;\n");
  writeFileSync(path.join(root, "packages/core", "dist", "postgres", "migrations", "0000_initial.sql"), "-- baseline\n");
}

test("discovers workspace packages and classifies plugin directories", () => {
  withWorkspace((root) => {
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const core = packageByName(packages, "@fusion/core");

    assert.equal(plugin.isPlugin, true);
    assert.equal(core.isPlugin, false);
    assert.deepEqual(plugin.requiredOutputs, ["plugins/fusion-plugin-alpha/dist/index.js"]);
    assert.deepEqual(plugin.inputPaths, [
      ...PLUGIN_BUILD_GLOBAL_INPUT_PATHS,
      "packages/core",
      "plugins/fusion-plugin-alpha",
    ].sort((a, b) => a.localeCompare(b)));
  });
});

test("unchanged packages with outputs and cache are skipped (plugins and non-plugins)", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    // Core required outputs from src/index.ts → packages/core/dist/index.js, plus the
    // staged migration asset RUFU-548 registered as required.
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const core = packageByName(packages, "@fusion/core");
    const pluginHash = computePluginSourceHash(plugin, root);
    const coreHash = computePluginSourceHash(core, root);
    const cache = {
      version: BUILD_CACHE_VERSION,
      entries: {
        [plugin.name]: { sourceHash: pluginHash },
        [core.name]: { sourceHash: coreHash },
      },
    };

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache });

    assert.deepEqual(plan.plannedPackages.map((pkg) => pkg.name), []);
    assert.deepEqual(
      (plan.skippedPackages ?? plan.skippedPlugins).map((pkg) => pkg.name).sort(),
      ["@fusion-plugin-examples/alpha", "@fusion/core"].sort(),
    );
    assert.deepEqual(plan.excludedPackages.map((pkg) => pkg.name), ["@fusion/desktop"]);
  });
});

test("force rebuilds packages even when cache matches", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const core = packageByName(packages, "@fusion/core");
    const cache = {
      version: BUILD_CACHE_VERSION,
      entries: {
        [plugin.name]: { sourceHash: computePluginSourceHash(plugin, root) },
        [core.name]: { sourceHash: computePluginSourceHash(core, root) },
      },
    };

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache, force: true });
    assert.ok(plan.plannedPackages.some((pkg) => pkg.name === "@fusion/core"));
    assert.ok(plan.plannedPackages.some((pkg) => pkg.name === "@fusion-plugin-examples/alpha"));
    assert.equal(packageByName(plan.plannedPackages, "@fusion/core").buildReason, "force");
  });
});

test("plugin packages build when required outputs are missing even with a matching cache", () => {
  withWorkspace((root) => {
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const hash = computePluginSourceHash(plugin, root);
    const cache = { version: BUILD_CACHE_VERSION, entries: { [plugin.name]: { sourceHash: hash } } };

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache });

    const plannedPlugin = packageByName(plan.plannedPackages, "@fusion-plugin-examples/alpha");
    assert.equal(plannedPlugin.buildReason, "missing-output");
  });
});

test("plugin packages build when no successful-build cache entry exists", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache: { version: BUILD_CACHE_VERSION, entries: {} } });

    const plannedPlugin = packageByName(plan.plannedPackages, "@fusion-plugin-examples/alpha");
    assert.equal(plannedPlugin.buildReason, "no-cache");
  });
});

test("plugin packages build when tracked source files change", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const originalHash = computePluginSourceHash(plugin, root);
    writeFileSync(path.join(root, plugin.dir, "src", "index.ts"), "export const alpha = 2;\n");

    const plan = planWorkspaceBuild({
      rootDir: root,
      packages,
      cache: { version: BUILD_CACHE_VERSION, entries: { [plugin.name]: { sourceHash: originalHash } } },
    });

    const plannedPlugin = packageByName(plan.plannedPackages, "@fusion-plugin-examples/alpha");
    assert.equal(plannedPlugin.buildReason, "changed-inputs");
  });
});

test("plugin packages build when untracked plugin source files are present", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const originalHash = computePluginSourceHash(plugin, root);
    writeFileSync(path.join(root, plugin.dir, "src", "extra.ts"), "export const extra = true;\n");

    const plan = planWorkspaceBuild({
      rootDir: root,
      packages,
      cache: { version: BUILD_CACHE_VERSION, entries: { [plugin.name]: { sourceHash: originalHash } } },
    });

    const plannedPlugin = packageByName(plan.plannedPackages, "@fusion-plugin-examples/alpha");
    assert.equal(plannedPlugin.buildReason, "changed-inputs");
  });
});

test("plugin packages build when declared workspace dependency files change", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const originalHash = computePluginSourceHash(plugin, root);
    writeFileSync(path.join(root, "packages/core", "src", "index.ts"), "export const core = 2;\n");

    const plan = planWorkspaceBuild({
      rootDir: root,
      packages,
      cache: { version: BUILD_CACHE_VERSION, entries: { [plugin.name]: { sourceHash: originalHash } } },
    });

    const plannedPlugin = packageByName(plan.plannedPackages, "@fusion-plugin-examples/alpha");
    assert.equal(plannedPlugin.buildReason, "changed-inputs");
  });
});

test("plugin packages build when root TypeScript/build-tooling inputs change", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const originalHash = computePluginSourceHash(plugin, root);
    writeFileSync(path.join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: false } }, null, 2));

    const plan = planWorkspaceBuild({
      rootDir: root,
      packages,
      cache: { version: BUILD_CACHE_VERSION, entries: { [plugin.name]: { sourceHash: originalHash } } },
    });

    const plannedPlugin = packageByName(plan.plannedPackages, "@fusion-plugin-examples/alpha");
    assert.equal(plannedPlugin.buildReason, "changed-inputs");
  });
});

test("invalid cache versions are ignored so plugins rebuild once", () => {
  withWorkspace((root) => {
    mkdirSync(path.join(root, ".fusion", "cache"), { recursive: true });
    writeFileSync(path.join(root, ".fusion", "cache", "plugin-build-cache.json"), JSON.stringify({ version: -1, entries: { stale: {} } }));

    assert.deepEqual(readPluginBuildCache(root), { version: BUILD_CACHE_VERSION, entries: {} });
  });
});

test("required outputs include source-export dist counterparts", () => {
  withWorkspace((root) => {
    mkdirSync(path.join(root, "plugins/fusion-plugin-beta", "src", "nested"), { recursive: true });
    writeFileSync(path.join(root, "plugins/fusion-plugin-beta", "src", "index.ts"), "export {};\n");
    writeFileSync(path.join(root, "plugins/fusion-plugin-beta", "src", "nested", "view.tsx"), "export {};\n");
    const outputs = requiredPluginOutputs(root, "plugins/fusion-plugin-beta", {
      exports: {
        ".": { types: "./src/index.d.ts", import: "./src/index.ts" },
        "./view": { types: "./src/nested/view.d.ts", import: "./src/nested/view.tsx" },
      },
    });

    assert.deepEqual(outputs, [
      "plugins/fusion-plugin-beta/dist/index.js",
      "plugins/fusion-plugin-beta/dist/nested/view.js",
    ]);
  });
});

test("root package build script points at the workspace build wrapper", () => {
  const rootPackage = JSON.parse(readFileSync(path.resolve("package.json"), "utf8"));

  assert.equal(rootPackage.scripts.build, "node scripts/build-workspace.mjs");
});

test("full package mode force-includes CLI even when content-hash would skip it", () => {
  const skipped = [
    { name: "@runfusion/fusion", isPlugin: false, buildReason: "unchanged", sourceHash: "abc" },
    { name: "@fusion/core", isPlugin: false, buildReason: "unchanged", sourceHash: "def" },
  ];
  const { plannedPackages, skippedPackages } = ensureFullPackageCliPlanned([], skipped, { fullPackage: true });
  assert.equal(plannedPackages.length, 1);
  assert.equal(plannedPackages[0].name, "@runfusion/fusion");
  assert.equal(plannedPackages[0].buildReason, "full-package");
  assert.deepEqual(skippedPackages.map((p) => p.name), ["@fusion/core"]);
});

test("full package mode is a no-op when CLI already planned", () => {
  const planned = [{ name: "@runfusion/fusion", buildReason: "changed-inputs" }];
  const skipped = [{ name: "@fusion/core", buildReason: "unchanged" }];
  const result = ensureFullPackageCliPlanned(planned, skipped, { fullPackage: true });
  assert.equal(result.plannedPackages.length, 1);
  assert.equal(result.plannedPackages[0].buildReason, "changed-inputs");
});

test("wantsFullCliPackage matches CLI packaging env rules", () => {
  assert.equal(wantsFullCliPackage({}, { fullFlag: false }), false);
  assert.equal(wantsFullCliPackage({}, { fullFlag: true }), true);
  assert.equal(wantsFullCliPackage({ CI: "true" }, { fullFlag: false }), true);
  assert.equal(wantsFullCliPackage({ FUSION_CLI_FULL_PACKAGE: "1" }, { fullFlag: false }), true);
  assert.equal(wantsFullCliPackage({ FUSION_CLI_FULL_PACKAGE: "0", CI: "true" }, { fullFlag: true }), false);
  assert.equal(wantsFullCliPackage({ npm_lifecycle_event: "prepack" }, { fullFlag: false }), true);
});

/*
FNXC:WorkspaceBuildCache 2026-10-15-20:46 (RUFU-565):
The skip cache can certify a stale dist as current when the git scan behind the hash is unusable:
every package then hashes the empty set to one shared digest, a written cache entry matches it
forever, and `pnpm build` exits 0 having rebuilt nothing. These tests pin the three properties that
make that impossible to miss again: unknown is never 'unchanged', a working scan outlives a poisoned
entry, and a run whose skips all rest on the zero-file digest cannot claim success.
*/

function emptyTreeGitFn() {
  return (args) => {
    if (args[0] === "rev-parse") return "true";
    if (args[0] === "ls-files") return "";
    if (args[0] === "status") return "";
    return null;
  };
}

function writeBuildCache(root, entries) {
  mkdirSync(path.join(root, ".fusion", "cache"), { recursive: true });
  const body = typeof entries === "string" ? entries : JSON.stringify({ version: BUILD_CACHE_VERSION, entries }, null, 2);
  writeFileSync(path.join(root, ".fusion", "cache", "plugin-build-cache.json"), body);
}

test("an unusable git scan builds with a named reason instead of reporting unchanged", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const core = packageByName(packages, "@fusion/core");
    writeBuildCache(root, { "@fusion/core": { sourceHash: "a".repeat(64) } });
    const brokenSnapshot = {
      trackedByPath: new Map(),
      dirtyPaths: new Set(),
      untrackedPaths: new Set(),
      scanFailed: true,
    };

    const evaluation = evaluatePackageBuild(core, {
      rootDir: root,
      cache: { version: BUILD_CACHE_VERSION, entries: { "@fusion/core": { sourceHash: emptyScanDigest(root) } } },
      snapshot: brokenSnapshot,
    });

    assert.equal(evaluation.sourceHash, null, "an unreadable scan must yield unknown, not a digest");
    assert.equal(evaluation.shouldBuild, true);
    assert.equal(evaluation.reason, "git-scan-failed");
    assert.notEqual(evaluation.reason, "unchanged", "unknown evidence must never read as current");
  });
});

test("a poisoned cache entry is outlived by the first working scan", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const core = packageByName(packages, "@fusion/core");

    const evaluation = evaluatePackageBuild(core, {
      rootDir: root,
      cache: { version: BUILD_CACHE_VERSION, entries: { "@fusion/core": { sourceHash: emptyScanDigest(root) } } },
    });

    assert.notEqual(evaluation.sourceHash, emptyScanDigest(root));
    assert.equal(evaluation.reason, "changed-inputs", "the legacy poisoned constant must not survive a real hash");
    assert.equal(evaluation.shouldBuild, true);
  });
});

test("detectPoisonedSkipHash fires only on the shared zero-file digest", () => {
  withWorkspace((root) => {
    const digest = emptyScanDigest(root);
    assert.match(digest, /^[0-9a-f]{64}$/);

    assert.equal(detectPoisonedSkipHash([], { rootDir: root }), null);
    assert.equal(detectPoisonedSkipHash([{ sourceHash: digest }], { rootDir: root }), null, "one package sharing a digest is not a pattern");
    assert.equal(
      detectPoisonedSkipHash([{ sourceHash: digest }, { sourceHash: "b".repeat(64) }], { rootDir: root }),
      null,
      "distinct real hashes are ordinary evidence even if one equals the digest",
    );
    assert.equal(
      detectPoisonedSkipHash([{ sourceHash: digest }, { sourceHash: digest }], { rootDir: root }),
      digest,
    );
  });
});

/*
FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
This test asserted that `main()` refuses exit 0 when every skip rests on the zero-file digest.
That refusal is now unreachable BY CONSTRUCTION, and the per-package guard is why: a package
whose hash equals the zero-file digest is planned with `unproven-content` at the decision site,
so no skipped package can ever carry that digest for `detectPoisonedSkipHash` to notice. The
run's outcome is strictly stronger than the refusal it replaced — the artifact is rebuilt rather
than the build being red over a skip nobody should have taken — so the assertions moved with the
behaviour instead of being loosened: nothing is skipped on blind evidence, every blinded package
names its own reason, and the blind value is not re-recorded into the cache. The detector itself
stays as the run-level backstop (a future skip path that re-accepted the digest would trip it)
and is still pinned directly by the `detectPoisonedSkipHash fires only on the shared zero-file
digest` case above, which is where its arity contract lives.
*/
test("main rebuilds every package whose skip would rest on the zero-file digest", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    const digest = emptyScanDigest(root);
    const seededCache = JSON.stringify(
      { version: BUILD_CACHE_VERSION, entries: {
        "@fusion/core": { sourceHash: digest },
        "@fusion-plugin-examples/alpha": { sourceHash: digest },
      } },
      null,
      2,
    );
    writeBuildCache(root, seededCache);
    const spawned = [];
    const spawnFn = (_cmd, args) => {
      spawned.push(args);
      return { status: 0 };
    };
    const options = { rootDir: root, spawnFn, gitFn: emptyTreeGitFn(), env: {} };
    const log = [];
    const originalLog = console.log;
    console.log = (...args) => log.push(args.join(" "));
    let status;
    try {
      status = main(options);
    } finally {
      console.log = originalLog;
    }

    assert.equal(status, 0, "a run that rebuilt everything is a success, not a refusal");
    assert.equal(spawned.length, 1, "the rebuild actually ran");
    assert.equal(
      spawned[0].filter((arg) => arg === "--filter").length,
      2,
      "both blinded packages were rebuilt, not skipped",
    );
    assert.ok(
      !log.some((line) => line.includes("skipped unchanged packages")),
      "blind evidence must never produce a skip",
    );
    assert.ok(
      log.some((line) => line.includes("@fusion/core (unproven-content)")),
      "the plan names why each blinded package rebuilt",
    );
    const persisted = readFileSync(path.join(root, ".fusion", "cache", "plugin-build-cache.json"), "utf8");
    assert.equal(
      persisted,
      seededCache,
      "the record pass persisted nothing: every hash it could compute was the blind zero-file digest",
    );

    // The documented bypass for the run-level backstop still resolves to a green run.
    assert.equal(main({ ...options, env: { FUSION_BUILD_ALLOW_POISONED_CACHE: "1" } }), 0);
  });
});

/*
FNXC:WorkspaceBuildCache 2026-11-19-19:29 (RUFU-565):
The 2026-10-05 deploy restarted from a twelve-hour-old dist because a per-package hash that
could not change was trusted at the decision site. Each case below pins one of the ways that is
now impossible: the unknown verdict for content that cannot be proven, the decision-site refusal
of a blinded cache entry, and the record path never re-persisting the blind value. `emptyTreeGitFn`
is the honest fixture throughout: a scan that SUCCEEDS (scanFailed false) and selects zero files,
which is exactly the shape the run-level >= 2 detector cannot see.
*/
test("a package whose selection resolves empty is unknown, never 'unchanged'", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const core = packageByName(packages, "@fusion/core");
    const blindSnapshot = {
      trackedByPath: new Map(),
      dirtyPaths: new Set(),
      untrackedPaths: new Set(),
      scanFailed: false,
    };

    const evaluation = evaluatePackageBuild(core, {
      rootDir: root,
      cache: { version: BUILD_CACHE_VERSION, entries: { "@fusion/core": { sourceHash: emptyScanDigest(root) } } },
      gitFn: emptyTreeGitFn(),
      snapshot: blindSnapshot,
    });

    assert.equal(evaluation.sourceHash, emptyScanDigest(root), "the fixture really resolves to the degenerate digest");
    assert.equal(evaluation.shouldBuild, true);
    assert.equal(evaluation.reason, "unproven-content");
    assert.notEqual(evaluation.reason, "unchanged", "a hash that cannot change is not evidence of unchanged content");
  });
});

test("a zero-match selection (renamed package dir) is unknown, never 'unchanged'", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const core = packageByName(packages, "@fusion/core");
    // The declared input paths stay non-empty; only the SELECTION goes to zero. That asymmetry is
    // why the guard keys on the selection and not on inputPaths.length.
    const renamed = { ...core, dir: "packages/core-moved", inputPaths: [...core.inputPaths, "packages/core-moved"] };
    const realHash = computePluginSourceHash(renamed, root);
    assert.notEqual(realHash, emptyScanDigest(root), "the wide selection still digests root globals");

    const evaluation = evaluatePackageBuild(renamed, {
      rootDir: root,
      cache: { version: BUILD_CACHE_VERSION, entries: { [renamed.name]: { sourceHash: realHash } } },
    });

    assert.equal(evaluation.shouldBuild, true);
    assert.equal(evaluation.reason, "unproven-content", "a package selecting nothing of its own cannot be certified current");
  });
});

test("a blinded cache entry alone is refused at the decision site for one package", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const core = packageByName(packages, "@fusion/core");
    const realHash = computePluginSourceHash(core, root);

    const evaluation = evaluatePackageBuild(core, {
      rootDir: root,
      cache: { version: BUILD_CACHE_VERSION, entries: { "@fusion/core": { sourceHash: emptyScanDigest(root) } } },
    });

    assert.equal(evaluation.shouldBuild, true);
    assert.equal(evaluation.reason, "changed-inputs");
    assert.notEqual(realHash, emptyScanDigest(root));
    assert.equal(
      detectPoisonedSkipHash([{ sourceHash: emptyScanDigest(root) }], { rootDir: root }),
      null,
      "the per-package guard is what makes the detector's >= 2 blind spot non-load-bearing",
    );
  });
});

test("two packages in one tree never share a source hash under a working scan", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const core = packageByName(packages, "@fusion/core");
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");

    const hashCore = computePluginSourceHash(core, root);
    const hashPlugin = computePluginSourceHash(plugin, root);
    assert.notEqual(hashCore, hashPlugin, "the incident shape was two unrelated trees resolving to one digest");
    assert.notEqual(hashCore, emptyScanDigest(root));
    assert.notEqual(hashPlugin, emptyScanDigest(root));
  });
});

test("editing one package's source moves its hash and no sibling's", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const core = packageByName(packages, "@fusion/core");
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");

    const hashAlphaBefore = computePluginSourceHash(plugin, root);
    const hashCoreBefore = computePluginSourceHash(core, root);
    assert.notEqual(hashAlphaBefore, hashCoreBefore);

    writeFileSync(path.join(root, plugin.dir, "src", "index.ts"), "export const alpha = 99;\n");

    assert.notEqual(computePluginSourceHash(plugin, root), hashAlphaBefore, "changed package's hash moved");
    assert.equal(computePluginSourceHash(core, root), hashCoreBefore, "sibling package's hash did not move");
    assert.equal(
      packageByName(planWorkspaceBuild({ rootDir: root, packages, cache: { version: BUILD_CACHE_VERSION, entries: { [plugin.name]: { sourceHash: hashAlphaBefore }, [core.name]: { sourceHash: hashCoreBefore } } } }).plannedPackages, plugin.name).buildReason,
      "changed-inputs",
      "the planner turns that moved hash into a rebuild",
    );
  });
});

test("the record path never persists the zero-file digest into the cache", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const core = packageByName(packages, "@fusion/core");
    const cachePath = path.join(root, ".fusion", "cache", "plugin-build-cache.json");

    recordSuccessfulPackageBuilds([core], {
      rootDir: root,
      cache: { version: BUILD_CACHE_VERSION, entries: {} },
      gitFn: emptyTreeGitFn(),
    });

    if (existsSync(cachePath)) {
      const written = JSON.parse(readFileSync(cachePath, "utf8"));
      for (const entry of Object.values(written.entries ?? {})) {
        assert.notEqual(entry.sourceHash, emptyScanDigest(root), "a blind digest must not become a future 'unchanged' verdict");
      }
    }
  });
});

test("BUILD_CACHE_VERSION 3 discards the entries the incident's blind hash wrote", () => {
  withWorkspace((root) => {
    // The value recorded for BOTH @runfusion/fusion and @fusion/dashboard on 2026-10-05,
    // verbatim, in a v2-versioned cache file. It is the digest of `package-build-v2` + NUL.
    const INCIDENT_V2_DIGEST = "d337ddb8105f4b9307d12a8114833182ac95a95da262628d9807b3a024b02567";
    mkdirSync(path.join(root, ".fusion", "cache"), { recursive: true });
    writeFileSync(
      path.join(root, ".fusion", "cache", "plugin-build-cache.json"),
      JSON.stringify({
        version: 2,
        entries: {
          "@runfusion/fusion": { sourceHash: INCIDENT_V2_DIGEST },
          "@fusion/dashboard": { sourceHash: INCIDENT_V2_DIGEST },
        },
      }),
    );

    assert.equal(BUILD_CACHE_VERSION, 3, "the bump is what invalidates the incident's entries");
    assert.deepEqual(readPluginBuildCache(root), { version: BUILD_CACHE_VERSION, entries: {} });
  });
});

/*
FNXC:WorkspaceBuildCache 2026-11-19-19:58 (RUFU-565):
The mtime cross-check is the second signal, and it exists because a content hash answers only
"did this package's content move since the build that recorded it" — it cannot answer "is the
artifact on disk actually that build". Every case below holds the CONTENT constant and moves only
mtimes, which is the honest shape of both the incident's aftermath (a merge rewrites mtimes across
the tree) and the CI shape that must not be judged this way (actions/cache restores `dist`, so the
times describe the archive transport and the two dist-restoring workflows opt out by name).

The comparison is newest own-dir input against OLDEST required output, so one emitted file older
than one source file proves the artifact cannot contain that source. The cases build that shape two
ways: injected `statFn` values for the decision-level assertions, and real `utimesSync` moves for
the `main()` case, which is the only one that proves the documented FUSION_BUILD_SKIP_MTIME_CHECK
escape hatch is read at the seam that decides rather than merely exported.
*/

const NOW_MS = 1_700_000_000_000;
/** Beyond DEFAULT_SLACK_MS (2 s) by a wide margin, so no test depends on the slack's exact value. */
const STALE_MS = NOW_MS - 60_000;

/** statFn seam: repo-relative mtime map, every unlisted path measuring `defaultMs`. */
function statFromMap(root, map, defaultMs = NOW_MS) {
  return (absPath) => {
    const rel = path.relative(root, absPath).split(path.sep).join("/");
    return Object.prototype.hasOwnProperty.call(map, rel) ? map[rel] : defaultMs;
  };
}

/** Move real mtimes; the bytes are untouched, so the content hash cannot see the difference. */
function setMtimes(root, map) {
  for (const [rel, ms] of Object.entries(map)) {
    const abs = path.join(root, rel);
    const when = new Date(ms);
    utimesSync(abs, when, when);
  }
}

/** A warm tree: cache holds the hash of the CURRENT content, so only mtimes can disagree. */
function warmCacheFor(root, packages, names) {
  const entries = {};
  for (const name of names) {
    entries[name] = { sourceHash: computePluginSourceHash(packageByName(packages, name), root) };
  }
  return { version: BUILD_CACHE_VERSION, entries };
}

/** Run main() with its console captured, so plan-output assertions read the real formatting. */
function runMainQuietly(options) {
  const log = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => log.push(args.join(" "));
  console.error = (...args) => log.push(args.join(" "));
  try {
    return { status: main(options), log };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

test("an own-dir input newer than the oldest required output rebuilds with a named reason", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const cache = warmCacheFor(root, packages, ["@fusion/core", "@fusion-plugin-examples/alpha"]);

    // Core's source is newer than its OLDEST emitted file; the plugin is untouched.
    const statFn = statFromMap(root, {
      "packages/core/dist/index.js": STALE_MS,
      "packages/core/dist/postgres/migrations/0000_initial.sql": STALE_MS - 1_000,
    });

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache, statFn });
    const core = packageByName(plan.plannedPackages, "@fusion/core");

    assert.ok(core, "a package whose own source postdates its output must rebuild");
    assert.equal(core.buildReason, "stale-output");
    assert.ok(
      (plan.packageEvaluations.get("@fusion/core")?.staleOutputs ?? []).some((entry) => entry.includes("packages/core/")),
      "the evaluation names the input that postdates the output, not just the reason label",
    );
    assert.deepEqual(
      (plan.skippedPackages ?? []).map((pkg) => pkg.name),
      ["@fusion-plugin-examples/alpha"],
      "one package's stale own directory must not drag a sibling into a rebuild",
    );
  });
});

test("outputs newer than every own input still skip, and a second pass plans nothing either", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const cache = warmCacheFor(root, packages, ["@fusion/core", "@fusion-plugin-examples/alpha"]);

    const statFn = statFromMap(root, {
      "packages/core/src/index.ts": STALE_MS,
      "packages/core/package.json": STALE_MS,
      "plugins/fusion-plugin-alpha/src/index.ts": STALE_MS,
      "plugins/fusion-plugin-alpha/package.json": STALE_MS,
    });

    const first = planWorkspaceBuild({ rootDir: root, packages, cache, statFn });
    assert.deepEqual(first.plannedPackages.map((pkg) => pkg.name), [], "a fresh dist must stay skipped");

    // The mirror case Step 6 asserts: the check must not turn a no-op tree into steady work.
    const second = planWorkspaceBuild({ rootDir: root, packages, cache, statFn });
    assert.deepEqual(second.plannedPackages.map((pkg) => pkg.name), [], "two consecutive passes plan zero");
    assert.equal(second.skippedPackages.length, 2);
  });
});

test("a changed dependency rebuilds its dependent by content, not by the narrowed mtime check", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");
    const cacheBefore = warmCacheFor(root, packages, ["@fusion/core", "@fusion-plugin-examples/alpha"]);

    // Dependency content moves; the dependent's own mtimes stay the oldest thing on disk.
    writeFileSync(path.join(root, "packages/core/src/index.ts"), "export const core = 2;\n");
    const statFn = statFromMap(root, {
      "plugins/fusion-plugin-alpha/src/index.ts": STALE_MS,
      "plugins/fusion-plugin-alpha/package.json": STALE_MS,
      "plugins/fusion-plugin-alpha/dist/index.js": NOW_MS,
    });

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache: cacheBefore, statFn });
    const plannedPlugin = packageByName(plan.plannedPackages, plugin.name);

    assert.ok(plannedPlugin, "a dependency edit must still reach its dependent");
    assert.equal(plannedPlugin.buildReason, "changed-inputs", "the content path, not the mtime path, decides it");
  });
});

test("staleInputsAgainstOutputs compares disjoint sets and treats an unmeasurable output as a violation", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const plugin = packageByName(packages, "@fusion-plugin-examples/alpha");

    // A newer own input than the oldest output is one violation, reported apart from a pass.
    assert.deepEqual(
      staleInputsAgainstOutputs(plugin, root, { scanFailed: false, files: ["plugins/fusion-plugin-alpha/src/index.ts"] }, {
        statFn: statFromMap(root, { "plugins/fusion-plugin-alpha/dist/index.js": STALE_MS }),
      }),
      ["plugins/fusion-plugin-alpha/src/index.ts"],
    );

    // A package that TRACKS its dist must not compare one emitted file against another forever.
    const selfTracking = { ...plugin, requiredOutputs: ["plugins/fusion-plugin-alpha/dist/index.js"] };
    assert.deepEqual(
      staleInputsAgainstOutputs(selfTracking, root, {
        scanFailed: false,
        files: ["plugins/fusion-plugin-alpha/dist/index.js", "plugins/fusion-plugin-alpha/dist/index.d.ts"],
      }, {
        statFn: statFromMap(root, {
          "plugins/fusion-plugin-alpha/dist/index.js": STALE_MS,
          "plugins/fusion-plugin-alpha/dist/index.d.ts": STALE_MS - 30_000,
        }),
      }),
      [],
      "a package's own required outputs are never its own inputs",
    );

    // Unreadable evidence refuses the skip instead of defaulting to it.
    assert.equal(
      staleInputsAgainstOutputs(plugin, root, { scanFailed: false, files: ["plugins/fusion-plugin-alpha/src/index.ts"] }, {
        statFn: () => null,
      }).length,
      1,
      "an output whose mtime cannot be measured is a violation, not a pass",
    );

    // An unknown own selection is not an empty one: nothing is claimed either way.
    assert.deepEqual(
      staleInputsAgainstOutputs(plugin, root, { scanFailed: true, files: [] }, { statFn: () => STALE_MS }),
      [],
    );
  });
});

test("FUSION_BUILD_SKIP_MTIME_CHECK=1 restores the skip it exists to restore", () => {
  withWorkspace((root) => {
    writePluginDist(root);
    writeCoreDist(root);
    initGit(root);
    const packages = discoverWorkspacePackages(root);
    const cache = warmCacheFor(root, packages, ["@fusion/core", "@fusion-plugin-examples/alpha"]);
    writeBuildCache(root, cache.entries);

    // Identical bytes, moved times: exactly what a checkout or a branch switch back produces, and
    // exactly what a restored actions/cache archive looks like to a check keyed on mtime.
    setMtimes(root, {
      "packages/core/src/index.ts": NOW_MS,
      "packages/core/package.json": NOW_MS,
      "packages/core/dist/index.js": STALE_MS,
      "packages/core/dist/postgres/migrations/0000_initial.sql": STALE_MS - 1_000,
      "plugins/fusion-plugin-alpha/src/index.ts": STALE_MS,
      "plugins/fusion-plugin-alpha/dist/index.js": NOW_MS,
    });

    const spawnCalls = [];
    const spawnFn = (_cmd, args) => {
      spawnCalls.push(args);
      return { status: 0 };
    };

    const guarded = runMainQuietly({ rootDir: root, spawnFn, env: {} });
    assert.equal(guarded.status, 0);
    assert.ok(spawnCalls.length === 1 && spawnCalls[0].includes("@fusion/core"), "the stale shape rebuilds");
    assert.ok(guarded.log.some((line) => line.includes("@fusion/core (stale-output)")), "the plan names the reason");

    const optedOut = runMainQuietly({ rootDir: root, spawnFn, env: { FUSION_BUILD_SKIP_MTIME_CHECK: "1" } });
    assert.equal(optedOut.status, 0);
    assert.equal(spawnCalls.length, 1, "the opt-out restored the skip instead of re-planning the rebuild");
    assert.ok(
      optedOut.log.some((line) => line.includes("skipped unchanged packages: @fusion/core")),
      "the escape hatch is honoured at the decision seam",
    );
  });
});

/*
FNXC:BuildArtifactTrust 2026-11-21-19:45 (RUFU-565):
The mtime skip rule has to converge, and measured on the real tree it did not: `touch`ing a package's
sources put `@fusion/core` into `stale-output` on three consecutive runs, because `tsc --incremental`
rewrote zero files, so the output mtime never caught up with a source mtime nothing was going to change.
One extra rebuild per touch is that rule's documented price; one extra rebuild per build forever is a
cache people delete — and a deleted cache is how a stale artifact gets its second chance.
*/
test("an mtime-only touch costs one rebuild, then the recorded build settles it", () => {
  const MINUTE = 60_000;
  const root = path.join("measured", "tree");
  const recordedBuild = 1_700_000_000_000;
  const pkg = { name: "@fusion/demo", dir: "packages/demo", requiredOutputs: [path.join("packages", "demo", "dist", "index.js")] };
  const ownSource = path.join("packages", "demo", "src", "index.ts");
  const own = { files: [ownSource], scanFailed: false };
  const outputAbs = path.join(root, pkg.requiredOutputs[0]);
  const sourceAbs = path.join(root, ownSource);
  const statFor = (sourceMs) => (abs) => {
    if (abs === outputAbs) return recordedBuild - 10 * MINUTE;
    if (abs === sourceAbs) return sourceMs;
    return null;
  };

  // No recorded build: the output provably predates its own input, so the package is rebuilt.
  assert.deepEqual(
    staleInputsAgainstOutputs(pkg, root, own, { statFn: statFor(recordedBuild - 5 * MINUTE) }),
    [ownSource],
    "an output older than its own input cannot contain it",
  );

  // A build recorded AFTER that input's mtime already saw these bytes; what it wrote is all there is.
  assert.deepEqual(
    staleInputsAgainstOutputs(pkg, root, own, { statFn: statFor(recordedBuild - 5 * MINUTE), builtSinceMs: recordedBuild }),
    [],
    "the rule must settle once the build it asked for has happened",
  );

  // An input that moved AFTER the last recorded build still proves staleness: the cut-off is a
  // convergence guarantee, not a grace period that lets real edits ship an old artifact.
  assert.deepEqual(
    staleInputsAgainstOutputs(pkg, root, own, { statFn: statFor(recordedBuild + 5 * MINUTE), builtSinceMs: recordedBuild }),
    [ownSource],
  );
});

/*
FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
The `stamp-missing` reason exists so the launcher's remedy sentence ("run pnpm build") cannot lie
on the tree it was filed for: fast mode may skip @runfusion/fusion on a matching content hash, and
a hash cannot see whether the bundle it is skipping CARRIES a source-identity stamp. The check is
strictly a stricter skip decision on the would-be-skip path, scoped to the CLI package's real
required .js outputs; a git-less host's sourceCommit=null stamp is a recorded fact and stays a
skip, so no build host can loop forever.
*/
const STAMP_SHA = "c".repeat(40);

function writeCliFixturePackage(root) {
  writePackage(root, "packages/cli", {
    name: "@runfusion/fusion",
    scripts: { build: "tsup" },
  });
  mkdirSync(path.join(root, "packages", "cli", "src"), { recursive: true });
  writeFileSync(path.join(root, "packages", "cli", "src", "bin.ts"), "export {};\n");
}

function writeCliFixtureDist(root, stampCommit) {
  mkdirSync(path.join(root, "packages", "cli", "dist"), { recursive: true });
  const stamp =
    stampCommit === undefined
      ? ""
      : `/* fusion-build-stamp sourceCommit=${stampCommit} builtAt=2026-12-17T00:00:00.000Z */\n`;
  for (const entry of ["bin.js", "extension.js"]) {
    writeFileSync(path.join(root, "packages", "cli", "dist", entry), `${stamp}export {};\n`);
  }
}

function cliFixtureCache(root) {
  const packages = discoverWorkspacePackages(root);
  const cli = packageByName(packages, "@runfusion/fusion");
  return {
    packages,
    cli,
    cache: { version: BUILD_CACHE_VERSION, entries: { [cli.name]: { sourceHash: computePluginSourceHash(cli, root) } } },
  };
}

test("a matching cache hash over an un-stamped CLI bundle plans stamp-missing", () => {
  withWorkspace((root) => {
    writeCliFixturePackage(root);
    writeCliFixtureDist(root, undefined);
    initGit(root);
    const { packages, cache } = cliFixtureCache(root);

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache });

    const plannedCli = packageByName(plan.plannedPackages, "@runfusion/fusion");
    assert.ok(plannedCli, "the un-stamped CLI must be planned even when the source hash matches");
    assert.equal(plannedCli.buildReason, "stamp-missing");
  });
});

test("a stamped CLI bundle with a matching cache hash skips as unchanged", () => {
  withWorkspace((root) => {
    writeCliFixturePackage(root);
    writeCliFixtureDist(root, STAMP_SHA);
    initGit(root);
    const { packages, cache } = cliFixtureCache(root);

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache });

    assert.ok(!packageByName(plan.plannedPackages, "@runfusion/fusion"));
    const skippedCli = packageByName(plan.skippedPackages, "@runfusion/fusion");
    assert.ok(skippedCli);
    assert.equal(skippedCli.buildReason, "unchanged");
  });
});

test("a sourceCommit=null stamp is NOT missing: a git-less host never rebuilds in a loop", () => {
  withWorkspace((root) => {
    writeCliFixturePackage(root);
    writeCliFixtureDist(root, "null");
    initGit(root);
    const { packages, cache } = cliFixtureCache(root);

    const plan = planWorkspaceBuild({ rootDir: root, packages, cache });

    assert.ok(!packageByName(plan.plannedPackages, "@runfusion/fusion"), "D4: null commit is recorded, not missing");
    const skippedCli = packageByName(plan.skippedPackages, "@runfusion/fusion");
    assert.ok(skippedCli);
    assert.equal(skippedCli.buildReason, "unchanged");
  });
});
