import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FUSION_BUILD_STAMP_MARKER as BUILD_SIDE_MARKER, composeBuildStampLine, parseBuildStamp as buildSideParse } from "../lib/build-source-stamp.mjs";
import { FUSION_BUILD_STAMP_MARKER as LAUNCHER_SIDE_MARKER, parseBuildStamp as launcherParse } from "../../packages/cli/launcher-build-stamp.mjs";

/*
FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
The launcher module is the THIRD mirrored body of the workspace-ownership rule (with
FUSION_WORKSPACE_PACKAGE_NAME in packages/core/src/build-provenance.ts and
resolveFusionSourceWorkspaceRoot() in packages/cli/src/commands/dashboard.ts). Mirrors drift into a
false "published install" silently, so this file mechanically pins the declarations together: the
core constant, the root manifest, the launcher copy, the published `files` list, the node-only
import rule, the probe placement inside bin.mjs, and the build-side/launcher round trip.
*/

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => readFileSync(path.join(repoRoot, p), "utf8");

const SHA_A = "a".repeat(40);

test("launcher module is published in the CLI package files list", () => {
  const manifest = JSON.parse(read("packages/cli/package.json"));
  assert.ok(
    manifest.files.includes("launcher-build-stamp.mjs"),
    "a require that is not in `files` crashes only the published artifact, which no workspace test can see",
  );
});

test("launcher module imports nothing beyond node:*", () => {
  const source = read("packages/cli/launcher-build-stamp.mjs");
  const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0, "the module must actually import its node: seams");
  for (const specifier of specifiers) {
    assert.ok(specifier.startsWith("node:"), `non-node: import in a published standalone module: ${specifier}`);
  }
});

test("the ownership rule is pinned across its three mirrored bodies and the root manifest", () => {
  // Body 1: the core constant.
  const coreSource = read("packages/core/src/build-provenance.ts");
  const coreMatch = coreSource.match(/FUSION_WORKSPACE_PACKAGE_NAME\s*=\s*"([^"]+)"/);
  assert.ok(coreMatch, "core must declare the workspace package name constant");
  const coreName = coreMatch[1];

  // Body 2: the root manifest the probe compares against.
  const rootManifest = JSON.parse(read("package.json"));
  assert.equal(rootManifest.name, coreName, "root package.json name must equal the core constant");

  // Body 3: the launcher copy.
  const launcherSource = read("packages/cli/launcher-build-stamp.mjs");
  const launcherMatch = launcherSource.match(/FUSION_WORKSPACE_PACKAGE_NAME\s*=\s*"([^"]+)"/);
  assert.ok(launcherMatch, "the launcher must re-declare the workspace package name");
  assert.equal(launcherMatch[1], coreName, "launcher copy must not drift from the core constant");

  // The walk bound is part of the rule: both bodies climb at most ten levels.
  assert.match(coreSource, /WORKSPACE_WALK_MAX_LEVELS\s*=\s*10/);
  assert.match(launcherSource, /WORKSPACE_WALK_MAX_LEVELS\s*=\s*10/);

  // The two-marker requirement itself: BOTH signals, in both bodies.
  assert.match(coreSource, /pnpm-workspace\.yaml/);
  assert.match(launcherSource, /pnpm-workspace\.yaml/);
});

test("bin.mjs runs the probe after the existence guard and before the bundle import", () => {
  const source = read("packages/cli/bin.mjs");
  const existenceIndex = source.indexOf("constants.F_OK");
  const probeIndex = source.indexOf("reportLauncherBuildStamp");
  const importIndex = source.indexOf("await import(pathToFileURL");
  assert.ok(existenceIndex !== -1 && probeIndex !== -1 && importIndex !== -1, "all three seams must exist");
  assert.ok(existenceIndex < probeIndex, "the missing-bundle refusal must keep priority (AC4)");
  assert.ok(probeIndex < importIndex, "the notice must precede any behaviour the stale bundle would have");
  // The quiet-flag skip is decided by the launcher module's own argv predicate, not a new helper
  // wired into the entry selection (D6).
  assert.ok(source.includes("launcher-build-stamp.mjs"));
  const launcherSource = read("packages/cli/launcher-build-stamp.mjs");
  assert.match(launcherSource, /isQuietCliArgv/);
});

test("the two stamp parsers are the same rule and round-trip the composed line", () => {
  assert.equal(BUILD_SIDE_MARKER, LAUNCHER_SIDE_MARKER, "one marker literal, two mirrored bodies");

  const composed = composeBuildStampLine({ readHead: () => SHA_A, now: () => new Date("2026-12-17T00:00:00.000Z") });
  const bundleText = `#!/usr/bin/env node\n${composed}\nconsole.log("hi");\n`;

  const fromBuildSide = buildSideParse(bundleText);
  const fromLauncherSide = launcherParse(bundleText);
  assert.deepEqual(fromBuildSide, { sourceCommit: SHA_A, builtAt: "2026-12-17T00:00:00.000Z" });
  assert.deepEqual(fromLauncherSide, fromBuildSide, "the published parser and the build-side parser cannot drift");
});

test("the tsup CLI banner composes the stamp from the shared module", () => {
  const tsupSource = read("packages/cli/tsup.config.ts");
  assert.match(tsupSource, /composeBuildStampLine\(\{ readHead: \(\) => defaultReadHead\(workspaceRoot\) \}\)/);
  // The pluginSdk banner is a different bundle family and must stay untouched by this card.
  const pluginSdkBannerCount = (tsupSource.match(/createRequire as __createRequire/g) ?? []).length;
  assert.ok(pluginSdkBannerCount >= 2, "the pluginSdk banner and the CLI banner both exist");
});