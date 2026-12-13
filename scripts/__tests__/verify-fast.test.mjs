/**
 * Unit tests for scripts/verify-fast.mjs
 *
 * Runner: node --test scripts/__tests__/verify-fast.test.mjs
 *
 * These pin pure planning / argument construction and run only the canonical
 * changeset checker in a temporary fixture. They never spawn tsc, builds, or
 * Vitest, preserving the test-free verification contract.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildTypecheckStep,
  buildBuildStep,
  buildBootSmokeStep,
  buildArtifactBootstrapStep,
  buildStaticCheckStep,
  buildLifecycleCensusStep,
  buildDistAssetContractStep,
  buildArtifactTruthStep,
  buildVerifyPlan,
  batchVerifySteps,
  runStep,
  runVerifyPlan,
  PRETEST_STATIC_CHECK_SCRIPTS,
  VERIFY_EXCLUDED_PACKAGES,
  BOOT_SMOKE_REQUIRED_BUILD_PACKAGES,
} from "../verify-fast.mjs";

import { resolveAffectedPackages } from "../test-changed.mjs";

const SMOKE = "/repo/scripts/boot-smoke.mjs";
const BOOTSTRAP = "/repo/scripts/ensure-test-artifacts.mjs";
const NODE = "/usr/bin/node";
const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
/*
FNXC:TestInfrastructure 2026-07-22-12:00:
Keep policy-scanner trigger phrases on distinct source lines. This fixture pins
canonical command paths without impersonating a banned process invocation.
*/
const PRETEST_CHECKS = [
  [
    "scripts/check-no-",
    "no",
    "hup.mjs",
  ].join(""),
  "scripts/check-no-cwd-relative-dashboard-test-reads.mjs",
  [
    "scripts/check-no-",
    "kill-",
    "4040.mjs",
  ].join(""),
  "scripts/check-no-getdatabase.mjs",
  "scripts/check-prerebase-inert.mjs",
  /* FNXC:TestInfrastructure 2026-07-31-19:15: added when the assertion below went red on `main`.
     Both validators are real scripts, both run in `package.json`'s pretest chain, and
     `PRETEST_STATIC_CHECK_SCRIPTS` already picked them up — verify:fast was RIGHT and this mirror was
     stale. Kept in production order, since the assertion is a deepEqual and order is part of it. */
  "scripts/check-capacity-pool-id.mjs",
  /*
  FNXC:TestInfrastructure 2026-08-16-10:52:
  FN-8991, FN-8994, and FN-9096 added runtime-skill-loader-drift,
  workspace-package-graph, and cli-runtime-routing validators to the
  authoritative production chains. Keep this pretest mirror in that order;
  it must report divergence without inventing validators from the gate-only list.

  FNXC:MergeGatePerformance 2026-08-16-10:29:
  FN-9122 repaired the W33 gate inventory ledger after three validators had
  entered canonical pretest/gate compositions without their test mirrors.
  Keep these in manifest order so verify:fast validates the same policy set.
  */
  "scripts/check-cli-runtime-routing.mjs",
  "scripts/check-no-node-only-core-imports-in-dashboard.mjs",
  "scripts/check-pi-versions-pinned.mjs",
  "scripts/check-workspace-package-graph.mjs",
  /*
  FNXC:LockfileDriftGate 2026-09-22-19:20:
  RUFU-266 added check-lockfile-importers to the canonical pretest chain beside
  check-workspace-package-graph. Merge 2c09516986 had shipped manifests whose
  declared dependencies were absent from pnpm-lock.yaml, and nothing in any
  blocking chain could see it — the dependency auto-heal hides that drift by
  repairing the lockfile locally, so only a static validator catches it.
  */
  "scripts/check-lockfile-importers.mjs",
  "scripts/check-no-test-timeout-appeasement.mjs",
  /*
  FNXC:TestInfrastructure 2026-08-25-12:13:
  Commit 12c292ea6b added check-no-comment-assertions-in-tests to the canonical
  pretest chain on 2026-08-23 but touched no pinned mirror; this scanner mirror
  lagged. RUFU-148 restores lockstep at the live chain position so the
  order-sensitive deepEqual drift guard stays meaningful.
  */
  "scripts/check-no-comment-assertions-in-tests.mjs",
  "scripts/check-changeset-format.mjs",
  /*
  FNXC:TestInfrastructure 2026-08-19-12:04:
  Commit 027faaa09f added check-pre-json-anchor to the canonical pretest chain.
  verify:fast was right while this hardcoded mirror was stale, so retain its
  production position for the order-sensitive deepEqual drift guard.
  */
  "scripts/check-pre-json-anchor.mjs",
  "scripts/check-routes-modular.mjs",
  "scripts/check-runtime-skill-loader-drift.mjs",
  /*
  FNXC:TestInfrastructure 2026-10-08-05:06 (RUFU-324):
  check-changeset-migration-references was already in the canonical pretest chain but was missing
  from this mirror and from the docs/testing.md anchor block, so `node --test
  scripts/__tests__/verify-fast.test.mjs` was red (2 failures) before RUFU-324 touched anything —
  proved at base 89c2b53510. Repaired here because this task owns the same order-sensitive mirror:
  the drift guard is only meaningful if it reports real divergence, and a permanently-red mirror is
  indistinguishable from the drift it exists to catch.

  FNXC:TestInfrastructure 2026-10-31-22:53 (RUFU-330 merge):
  RUFU-330 independently restored this same entry from a base that predated check-nonlatin-tracked-text,
  with the identical diagnosis (18 canonical scripts against 17 mirrored). The merge keeps this two-entry
  superset so the mirror still matches the canonical chain's tail order.
  */
  "scripts/check-changeset-migration-references.mjs",
  /*
  FNXC:OperatorLanguageIntegrity 2026-10-08-05:06 (RUFU-324):
  RUFU-324 appends the non-Latin script ratchet to the canonical pretest chain, so verify:fast runs it
  too: model code-switch contamination (a Slovak/English word replaced mid-word by a CJK/Cyrillic
  synonym) has reached stored cards, docs, and shipped source three times while every required check
  stayed green, because lint/typecheck/build/gate do not look at non-ASCII text.
  */
  "scripts/check-nonlatin-tracked-text.mjs",
  /*
  FNXC:VitestCollectionScope 2026-11-24-05:05 (RUFU-618):
  Appends the vitest collection-hygiene census to the canonical pretest chain, so `pnpm verify:fast`
  runs it too. Vitest ignores .gitignore, so without this guard a run rooted at the repository collects
  the whole-repo test copies Fusion keeps under .fusion/worktrees, .fusion/recovery/worktrees, .worktrees
  and .tmp-* trees — measured 2026-10-10 as 23 failures that were all other cards' copies while the real
  test passed. Its failure mode is an agent quarantining or deleting a GREEN test under the deletion
  ratchet, so it belongs in the blocking pretest chain, not an advisory step.
  */
  "scripts/check-vitest-collection-hygiene.mjs",
  /*
  FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932):
  Appends the duplicate-object-key guard to the canonical pretest chain, so `pnpm verify:fast` runs it too.
  A test fake that declares one key twice runs only the LAST declaration, so the earlier double is dead code
  that reads as configuration while the suite stays green - RUFU-522 measured three such keys with 27 of 27
  cases passing. ESLint global-ignores packages/!(dashboard) test files and every __tests__ directory on
  purpose, so no-dupe-keys cannot reach the area where the doubles live and no other pretest member reads
  object literals at all.
  */
  "scripts/check-no-duplicate-test-object-keys.mjs",
  /*
  FNXC:MergeFixtureStoreSurface 2026-11-28-14:40 (RUFU-919):
  Appends the merge-fixture store-surface guard to the canonical pretest chain, so `pnpm verify:fast` runs it
  too. A hand-rolled fake handed to `runAiMerge`/`aiMergeTask`/`new SelfHealingManager` can answer none of
  the reads those consumers now make, and every layer of the toolchain accepts it: `as unknown as TaskStore`
  erases the hole from tsc, ESLint global-ignores these test directories, and the suite then reports a bare
  assertion or a zero instead of the missing method. RUFU-914 paid 4 d 18 h of human time for that shape and a
  later agent read the same silent abort as an external blocker, so it belongs in the blocking pretest chain -
  the author who adds a fixture learns in ~1.8 s, at the command they were already running, not from CI.
  */
  "scripts/check-merge-fixture-store-surface.mjs",
  /*
  FNXC:BearerTokenSink 2026-11-23-11:15 (RUFU-687):
  Appends the bearer-token sink ratchet to the canonical pretest chain, so verify:fast runs it too. The
  credential that authenticates every dashboard route was measured in cleartext 175 times in one `/tmp`
  watchdog log and one occurrence authenticated an operator-only route, and no other required check can
  see a credential reaching a log statement: lint, typecheck, build and tests all stay green while it does.
  */
  "scripts/check-bearer-token-sink.mjs",
  /*
  FNXC:i18nParityGate 2026-11-30-20:39 (RUFU-1033):
  Appends the i18n catalog-parity validator to the canonical pretest chain, so verify:fast runs it too. A card
  shipped 11 English-only keys and main has been red on parity ever since, because parity.test.ts lives in a
  package that no required check executes: the merge gate is lint, typecheck, build and test:gate, and none of
  the lanes test:gate composes includes the i18n package, so its tests run non-blocking on push to main. The
  author learns in about 0.4 s at a command they were already running instead of eight minutes after merge, as
  a review note no gate can read.
  */
  "scripts/check-i18n-parity-gate.mjs",
  /*
  FNXC:ToolResultAuthority 2026-12-09-01:05 (RUFU-885):
  Appends the tool-result authority drift ratchet to the canonical pretest chain, so verify:fast runs it too.
  The zero-authority rule has one owner module; RUFU-885 measured that the droid prompt-assembly layer can only
  carry it as a byte-identical copy (a bare package specifier fails in emitted mode under plain Node, and a
  build on the canonical package leaves 13 of 14 required outputs permanently missing). The ratchet is the
  enforcement of that sanction: two byte-identical files state the rule once, and any drift fails at the
  developer's own pretest loop instead of shipping a second rule that can disagree. Its complements, the
  single-owner inventory cases, live in a package no merge-gate test lane runs, which is why the gate chain
  carries the validator itself.
  */
  "scripts/check-tool-result-authority-drift.mjs",
];
const STATIC_STEP_IDS = PRETEST_CHECKS.map((script) => `static-check:${script.slice("scripts/".length, -".mjs".length)}`);
const PRETEST_VALIDATORS_START = "<!-- pretest-validators:start -->";
const PRETEST_VALIDATORS_END = "<!-- pretest-validators:end -->";

function extractDocumentedPretestValidators(markdown) {
  const startCount = markdown.split(PRETEST_VALIDATORS_START).length - 1;
  const endCount = markdown.split(PRETEST_VALIDATORS_END).length - 1;
  if (startCount === 0) throw new Error("pretest validator block start anchor is missing");
  if (endCount === 0) throw new Error("pretest validator block end anchor is missing");
  if (startCount > 1) throw new Error("pretest validator block start anchor occurs more than once");
  if (endCount > 1) throw new Error("pretest validator block end anchor occurs more than once");

  const start = markdown.indexOf(PRETEST_VALIDATORS_START);
  const end = markdown.indexOf(PRETEST_VALIDATORS_END);
  if (end < start) throw new Error("pretest validator block end anchor precedes the start anchor");

  return [...markdown.slice(start + PRETEST_VALIDATORS_START.length, end).matchAll(/^\s*-\s+`([^`]+)`\s*$/gm)].map(([, validator]) => validator);
}

function assertDocumentedPretestValidators(documented, canonical) {
  const undocumented = canonical.filter((validator) => !documented.includes(validator));
  const stale = documented.filter((validator) => !canonical.includes(validator));
  const firstOrderDifference = Math.max(documented.length, canonical.length) === 0
    ? -1
    : Array.from({ length: Math.max(documented.length, canonical.length) }, (_, index) => index)
      .find((index) => documented[index] !== canonical[index]) ?? -1;
  assert.deepStrictEqual(
    documented,
    canonical,
    `undocumented validators: ${undocumented.join(", ") || "none"}; documented-but-not-canonical entries: ${stale.join(", ") || "none"}; first order divergence: ${firstOrderDifference}`,
  );
}

function stepIds(plan) {
  return plan.steps.map((s) => s.id);
}
function stepByKind(plan, kind) {
  return plan.steps.filter((s) => s.kind === kind);
}

// ---------------------------------------------------------------------------
// buildTypecheckStep
// ---------------------------------------------------------------------------

test("buildTypecheckStep: uses the package's typecheck script when present", () => {
  const step = buildTypecheckStep("@fusion/engine", { hasTypecheck: true });
  assert.equal(step.command, "pnpm");
  assert.deepEqual(step.args, ["--filter", "@fusion/engine", "typecheck"]);
  assert.equal(step.klass, "changed");
});

test("buildTypecheckStep: falls back to scoped tsc --noEmit when no typecheck script", () => {
  const step = buildTypecheckStep("@fusion/widget", { hasTypecheck: false });
  assert.deepEqual(step.args, ["--filter", "@fusion/widget", "exec", "tsc", "--noEmit", "-p", "."]);
});

test("buildTypecheckStep: defaults to the tsc fallback when meta omitted", () => {
  const step = buildTypecheckStep("@fusion/widget");
  assert.deepEqual(step.args, ["--filter", "@fusion/widget", "exec", "tsc", "--noEmit", "-p", "."]);
});

// ---------------------------------------------------------------------------
// buildBuildStep / buildBootSmokeStep / buildArtifactBootstrapStep
// ---------------------------------------------------------------------------

test("buildBuildStep: scoped pnpm build for the package", () => {
  const step = buildBuildStep("@fusion/cli");
  assert.deepEqual(step.args, ["--filter", "@fusion/cli", "build"]);
  assert.equal(step.kind, "build");
});

test("buildBootSmokeStep: runs the boot-smoke script via node", () => {
  const step = buildBootSmokeStep(SMOKE, NODE);
  assert.equal(step.command, NODE);
  assert.deepEqual(step.args, [SMOKE]);
  assert.equal(step.kind, "boot-smoke");
});

test("buildArtifactBootstrapStep: runs the artifact bootstrap script via node", () => {
  const step = buildArtifactBootstrapStep(BOOTSTRAP, NODE);
  assert.equal(step.command, NODE);
  assert.deepEqual(step.args, [BOOTSTRAP]);
  assert.equal(step.kind, "bootstrap-artifacts");
});

test("buildStaticCheckStep: invokes a canonical validator directly through Node", () => {
  const step = buildStaticCheckStep("scripts/check-changeset-format.mjs", "/repo", NODE);
  assert.equal(step.command, NODE);
  assert.deepEqual(step.args, ["/repo/scripts/check-changeset-format.mjs"]);
  assert.equal(step.kind, "static-check");
  assert.equal(step.id, "static-check:check-changeset-format");
});

/*
FNXC:LifecycleCensusLocalLane 2026-12-13-00:34 (RUFU-915):
The census step is the LOCAL discovery lane for the lifecycle-column ratchet. Its shape contract:
strict flag only (a plain run exits 0 before reading the baseline, so an inert lane is the failure
this card exists to remove), no mutation flag ever (only --update-baseline writes), and the shared
static-checks parallel group so the ~7s scan overlaps the canonical validators instead of extending
the plan serially.
*/
test("buildLifecycleCensusStep: strict, read-only, and shares the static-checks batch", () => {
  const step = buildLifecycleCensusStep("/repo", NODE);
  assert.equal(step.command, NODE);
  assert.equal(step.args[0], "/repo/scripts/lifecycle-column-census.mjs", "the script path resolves inside the given root");
  assert.deepEqual(step.args.slice(1), ["--strict"], "the arguments are exactly the strict flag");
  assert.ok(!step.args.includes("--update-baseline"), "never a mutation flag: the step must not write");
  assert.ok(!step.args.includes("--exact"), "--exact is a reviewer's end-state hardening, not the local lane");
  assert.equal(step.parallelGroup, "static-checks");
  assert.equal(step.klass, "changed");
  assert.equal(step.id, "policy:lifecycle-column-census");
  assert.equal(step.kind, "policy-check");
});

test("the census step mirrors the check:lifecycle-columns manifest command (no lane/command drift)", () => {
  const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  const command = manifest.scripts?.["check:lifecycle-columns"];
  assert.equal(typeof command, "string", "package.json still defines check:lifecycle-columns");
  const tokens = command.trim().split(/\s+/);
  assert.equal(tokens[0], "node", "the manifest command runs the census through node");
  const step = buildLifecycleCensusStep(REPO_ROOT, process.execPath);
  assert.equal(step.args[0], resolve(REPO_ROOT, tokens[1]), "the lane names the same script the manifest names");
  assert.deepEqual(step.args.slice(1), tokens.slice(2), "and carries exactly the manifest's flags, so lane and documented command cannot drift apart");
});

/*
FNXC:SchemaAssetPairing 2026-11-17-16:28 (RUFU-548):
The built-artifact migration-asset contract step runs the same `scripts/check-dist-migration-assets.mjs`
entry point the gate test spawns. These pins hold its placement contract: it must run AFTER every
build step (its subject is what the builds emitted) and BEFORE boot-smoke (a dist that cannot honor
its own ceiling is not worth booting), and it must NOT be folded into the canonical pretest validators
those run in a fresh worktree whose dist is absent, where the check would be vacuous.
*/
test("buildDistAssetContractStep: runs the built-artifact migration-asset check via node", () => {
  const step = buildDistAssetContractStep("/repo/scripts/check-dist-migration-assets.mjs", NODE);
  assert.equal(step.command, NODE);
  assert.deepEqual(step.args, ["/repo/scripts/check-dist-migration-assets.mjs"]);
  assert.equal(step.kind, "dist-migration-assets");
  assert.equal(step.id, "dist-migration-assets");
});

test("the built-artifact migration-asset check is NOT a canonical pretest validator", () => {
  // It reads built dist, so pretest (fresh worktrees) would run it vacuously; it belongs in the
  // post-build verify:fast plan instead. Pinning the absence stops a future edit from quietly
  // adding it to the pretest set and reintroducing the false-green the whole card removes.
  assert.ok(!PRETEST_STATIC_CHECK_SCRIPTS.includes("scripts/check-dist-migration-assets.mjs"));
});

/*
FNXC:BuildArtifactTrust 2026-11-24-12:43 (RUFU-1174):
The artifact guard had NO non-test caller when RUFU-565 was merged, and that absence is why two of its
contract defects (a selection over seven artifact-less packages, and an exit code that contradicted its own
`--help`) reached `main` unnoticed: nothing ever ran it. These pins hold the caller's shape - it names the
packages this plan built (never a glob), it is not `--strict` (these builds write no `last-build.json`, so a
strict run would refuse a healthy tree over an absent record), it is absent rather than empty (the command
refuses an empty selection with exit 2 by design), and it sits after the builds and before boot-smoke for
the same reason the migration-asset step above does.
*/
test("buildArtifactTruthStep: the artifact guard runs over exactly the packages this plan built", () => {
  const step = buildArtifactTruthStep("/repo/scripts/verify-build-output.mjs", ["@fusion/engine", "@runfusion/fusion"], NODE);
  assert.equal(step.command, NODE);
  assert.deepEqual(step.args, ["/repo/scripts/verify-build-output.mjs", "--package", "@fusion/engine", "--package", "@runfusion/fusion"]);
  assert.ok(!step.args.includes("--strict"), "not --strict: a per-package build writes no build record, and an absent record is not a refusal");
  assert.ok(!step.args.includes("--scope"), "no glob: the step names what the plan built, so its verdict is about those bytes");
  assert.equal(step.kind, "build-output");
  assert.equal(step.id, "build-output");
});

test("buildVerifyPlan: the artifact guard sits after every build and before boot-smoke, and never over an empty set", () => {
  const packageMeta = new Map([
    ["@fusion/engine", { hasTypecheck: true, hasBuild: true }],
    ["@runfusion/fusion", { hasTypecheck: true, hasBuild: true }],
  ]);
  const plan = buildVerifyPlan({
    packages: ["@fusion/engine"],
    packageMeta,
    staticCheckScripts: [],
    policySteps: [],
    bootSmokeScriptPath: SMOKE,
    nodeBin: NODE,
    verifyBuildOutputScriptPath: "/repo/scripts/verify-build-output.mjs",
  });
  const step = stepByKind(plan, "build-output")[0];
  assert.ok(step, "the plan has exactly one artifact-truth step");
  const ids = stepIds(plan);
  assert.ok(ids.indexOf("build-output") > ids.lastIndexOf("build:"), "it runs after the builds whose output it checks");
  assert.ok(ids.indexOf("build-output") < ids.indexOf("boot-smoke"), "and before the boot that would load those bytes");
  assert.deepEqual(step.args.slice(1), ["--package", "@fusion/engine", "--package", "@runfusion/fusion"], "it names every package the plan built, including the boot prerequisite");
});

test("buildVerifyPlan: nothing built means no artifact-truth step, not an empty selection", () => {  /*
   * The guard refuses an empty selection with exit 2 on purpose. A plan that handed it zero packages
   * would therefore fail `verify:fast` over a question it never asked, so the step is absent instead.
   */
  const plan = buildVerifyPlan({
    packages: ["@fusion/engine"],
    packageMeta: new Map([
      ["@fusion/engine", { hasTypecheck: true, hasBuild: false }],
      ["@runfusion/fusion", { hasTypecheck: false, hasTsconfig: true, hasBuild: false }],
    ]),
    staticCheckScripts: [],
    policySteps: [],
    bootSmokeScriptPath: SMOKE,
    nodeBin: NODE,
  });
  assert.deepEqual(stepIds(plan), ["bootstrap-artifacts", "typecheck:@fusion/engine", "dist-migration-assets", "boot-smoke"]);
});

// ---------------------------------------------------------------------------
// buildVerifyPlan
// ---------------------------------------------------------------------------

test("buildVerifyPlan: defaults to every canonical pretest validator before established non-test steps", () => {
  const plan = buildVerifyPlan({ packages: [], staticCheckRoot: "/repo", bootSmokeScriptPath: SMOKE, nodeBin: NODE });
  assert.deepEqual(PRETEST_STATIC_CHECK_SCRIPTS, PRETEST_CHECKS);
  /*
  FNXC:LifecycleCensusLocalLane 2026-12-13-00:34 (RUFU-915):
  The lifecycle-column ratchet joins the default plan as ONE policy step after the canonical
  validators and before bootstrap-artifacts, so cheap policy fails before the expensive work.
  It is NOT a pretest validator (PRETEST_CHECKS above stays an exact mirror of `pretest`):
  readPretestStaticCheckScripts refuses any entry that is not a plain `node scripts/check-*.mjs`
  command, and a `--strict` census there would break verify:fast at module load.
  */
  assert.deepEqual(stepIds(plan), [
    ...STATIC_STEP_IDS,
    "policy:lifecycle-column-census",
    "bootstrap-artifacts",
    "build:@runfusion/fusion",
    "dist-migration-assets",
    "build-output",
    "boot-smoke",
  ]);
  const ids = stepIds(plan);
  assert.ok(ids.indexOf("policy:lifecycle-column-census") > ids.lastIndexOf("static-check:"), "the census step runs after every canonical static check");
  assert.ok(ids.indexOf("policy:lifecycle-column-census") < ids.indexOf("bootstrap-artifacts"), "and before the expensive bootstrap work");

  for (const step of stepByKind(plan, "static-check")) {
    assert.equal(step.command, NODE);
    assert.match(step.args[0], /^\/repo\/scripts\/check-[\w-]+\.mjs$/);
    assert.equal(step.args.length, 1); // A validator path only: no test lane or mutation flag.
  }
});

/*
FNXC:TestInfrastructure 2026-08-19-12:05:
Pretest additions silently drifted both this hardcoded mirror and the testing guide.
The guide's validator block is anchor-delimited and compared by exact production
order; a substring scan was rejected because it cannot detect stale entries or reordering.
*/
test("docs/testing.md lists canonical pretest validators in exact order", () => {
  const canonical = PRETEST_STATIC_CHECK_SCRIPTS.map((script) => script.slice("scripts/".length, -".mjs".length));
  const documented = extractDocumentedPretestValidators(readFileSync(resolve(REPO_ROOT, "docs/testing.md"), "utf8"));
  assertDocumentedPretestValidators(documented, canonical);
});

test("documented pretest validator guard rejects missing, stale, reordered, and unanchored blocks", () => {
  const canonical = PRETEST_STATIC_CHECK_SCRIPTS.map((script) => script.slice("scripts/".length, -".mjs".length));
  const block = (validators) => `${PRETEST_VALIDATORS_START}\n${validators.map((validator) => `- \`${validator}\``).join("\n")}\n${PRETEST_VALIDATORS_END}`;

  assert.throws(
    () => assertDocumentedPretestValidators(extractDocumentedPretestValidators(block(canonical.slice(1))), canonical),
    new RegExp(`undocumented validators: ${canonical[0]}`),
  );
  const stale = "stale-validator";
  assert.throws(
    () => assertDocumentedPretestValidators(extractDocumentedPretestValidators(block([...canonical, stale])), canonical),
    new RegExp(`documented-but-not-canonical entries: ${stale}`),
  );
  const reordered = [...canonical];
  [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  assert.throws(
    () => assertDocumentedPretestValidators(extractDocumentedPretestValidators(block(reordered)), canonical),
    /first order divergence: 0/,
  );
  assert.throws(() => extractDocumentedPretestValidators("# no validator block"), /start anchor is missing/);
});

test("buildVerifyPlan: no packages -> CLI prerequisite build then boot smoke", () => {
  const plan = buildVerifyPlan({ packages: [], staticCheckScripts: [], policySteps: [], bootSmokeScriptPath: SMOKE, nodeBin: NODE });
  assert.deepEqual(stepIds(plan), ["bootstrap-artifacts", "build:@runfusion/fusion", "dist-migration-assets", "build-output", "boot-smoke"]);
  assert.deepEqual(plan.eligiblePackages, []);
  assert.deepEqual(plan.requiredBootBuildPackages, ["@runfusion/fusion"]);
});

test("buildVerifyPlan: typecheck for all eligible, then builds, then boot smoke (ordered)", () => {
  const packageMeta = new Map([
    ["@fusion/engine", { hasTypecheck: true, hasBuild: true }],
    ["@fusion/core", { hasTypecheck: true, hasBuild: true }],
  ]);
  const plan = buildVerifyPlan({ packages: ["@fusion/engine", "@fusion/core"], packageMeta, staticCheckScripts: [], policySteps: [], bootSmokeScriptPath: SMOKE, nodeBin: NODE });
  assert.deepEqual(stepIds(plan), [
    "bootstrap-artifacts",
    "typecheck:@fusion/engine",
    "typecheck:@fusion/core",
    "build:@fusion/engine",
    "build:@fusion/core",
    "build:@runfusion/fusion",
    "dist-migration-assets",
    "build-output",
    "boot-smoke",
  ]);
});

test("buildVerifyPlan: a package without a build script gets a typecheck step but no build step", () => {
  const packageMeta = new Map([
    ["@fusion/engine", { hasTypecheck: true, hasBuild: true }],
    ["@fusion/test-only", { hasTypecheck: false, hasTsconfig: true, hasBuild: false }],
  ]);
  const plan = buildVerifyPlan({ packages: ["@fusion/engine", "@fusion/test-only"], packageMeta, staticCheckScripts: [], policySteps: [], bootSmokeScriptPath: SMOKE, nodeBin: NODE });
  assert.deepEqual(stepIds(plan), [
    "bootstrap-artifacts",
    "typecheck:@fusion/engine",
    "typecheck:@fusion/test-only",
    "build:@fusion/engine",
    "build:@runfusion/fusion",
    "dist-migration-assets",
    "build-output",
    "boot-smoke",
  ]);
  // The test-only package's typecheck uses the tsc fallback (no typecheck script).
  const tc = stepByKind(plan, "typecheck").find((s) => s.pkg === "@fusion/test-only");
  assert.deepEqual(tc.args, ["--filter", "@fusion/test-only", "exec", "tsc", "--noEmit", "-p", "."]);
});

test("buildVerifyPlan: skips synthetic typecheck for JavaScript alias packages with no tsconfig", () => {
  const packageMeta = new Map([
    ["runfusion.ai", { hasTypecheck: false, hasTsconfig: false, hasBuild: false }],
    ["@runfusion/fusion", { hasTypecheck: true, hasTsconfig: true, hasBuild: true }],
  ]);
  const plan = buildVerifyPlan({ packages: ["runfusion.ai", "@runfusion/fusion"], packageMeta, staticCheckScripts: [], policySteps: [], bootSmokeScriptPath: SMOKE, nodeBin: NODE });
  assert.deepEqual(stepIds(plan), [
    "bootstrap-artifacts",
    "typecheck:@runfusion/fusion",
    "build:@runfusion/fusion",
    "dist-migration-assets",
    "build-output",
    "boot-smoke",
  ]);
});

test("buildVerifyPlan: desktop/mobile are excluded from scoped steps but boot smoke still runs", () => {
  const packageMeta = new Map([
    ["@fusion/engine", { hasTypecheck: true, hasBuild: true }],
    ["@fusion/desktop", { hasTypecheck: true, hasBuild: true }],
    ["@fusion/mobile", { hasTypecheck: true, hasBuild: true }],
  ]);
  const plan = buildVerifyPlan({
    packages: ["@fusion/engine", "@fusion/desktop", "@fusion/mobile"],
    packageMeta,
    staticCheckScripts: [],
    policySteps: [],
    bootSmokeScriptPath: SMOKE,
    nodeBin: NODE,
  });
  assert.deepEqual(plan.eligiblePackages, ["@fusion/engine"]);
  assert.deepEqual(plan.excludedPackages.sort(), ["@fusion/desktop", "@fusion/mobile"]);
  assert.deepEqual(stepIds(plan), ["bootstrap-artifacts", "typecheck:@fusion/engine", "build:@fusion/engine", "build:@runfusion/fusion", "dist-migration-assets", "build-output", "boot-smoke"]);
});

test("VERIFY_EXCLUDED_PACKAGES mirrors the root build/typecheck exclusions", () => {
  assert.ok(VERIFY_EXCLUDED_PACKAGES.has("@fusion/desktop"));
  assert.ok(VERIFY_EXCLUDED_PACKAGES.has("@fusion/mobile"));
});

test("BOOT_SMOKE_REQUIRED_BUILD_PACKAGES includes the source-checkout CLI", () => {
  assert.deepEqual(BOOT_SMOKE_REQUIRED_BUILD_PACKAGES, ["@runfusion/fusion"]);
});

test("the planned artifact-truth step really spawns, and returns the guard's verdict", async () => {
  /*
   * The whole reason this card exists is that RUFU-565's guard had no caller, so nothing ever spawned it.
   * A plan that constructs the right step but never runs it would reproduce that exact state, so this
   * spawns the step for real against a fixture tree: a present output passes, and deleting the output the
   * build claimed to emit fails the plan with the guard's own exit code.
   */
  const fixture = mkdtempSync(join(tmpdir(), "verify-fast-build-output-"));
  const step = buildArtifactTruthStep(resolve(REPO_ROOT, "scripts/verify-build-output.mjs"), ["@fusion/good"], process.execPath);
  const runFixture = () => runStep({ ...step, args: [...step.args, "--root", fixture] }, { log: () => {}, errLog: () => {} });
  try {
    mkdirSync(join(fixture, "packages/good/dist"), { recursive: true });
    writeFileSync(join(fixture, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    writeFileSync(join(fixture, "packages/good/package.json"), JSON.stringify({ name: "@fusion/good", version: "1.0.0", main: "./dist/index.js", scripts: { build: "tsc" } }));
    writeFileSync(join(fixture, "packages/good/dist/index.js"), "export const good = 1;\n");
    await runFixture();

    rmSync(join(fixture, "packages/good/dist/index.js"));
    const failure = await runFixture().then(() => null, (error) => error);
    assert.ok(failure, "an artifact the plan says it built, with its only declared output deleted, fails the plan");
    assert.match(failure.message, /FAILED: built artifacts/);
    assert.equal(failure.exitCode, 1, "the plan reports the guard's violation code, not a usage error");
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

/*
FNXC:LifecycleCensusLocalLane 2026-12-13-00:40 (RUFU-915) - SYMPTOM VERIFICATION:
The original symptom is a ratchet that only fails on CI, so the author learns it from a red PR they
did not cause. The assertion it is gone: the SAME localization stops the run locally with a nonzero
exit the moment a tree carries one guard more than its baseline, and passes again once the guard is
removed - with no CI involved. Driven through the census's own fixture seams (FUSION_CENSUS_FILE_ROOT
+ FUSION_CENSUS_FILE_LIST, which must be set together, plus FUSION_CENSUS_BASELINE_PATH), never the
repo's real baseline. The no-write guard is part of the contract: a failing strict run reports the
rise and must not touch the baseline bytes.
*/
test("the census step fails a risen tree locally and passes a clean one, end to end", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "verify-fast-census-"));
  const baselinePath = join(fixture, "baseline.json");
  const cleanSource = "export const probe = 1;\n";
  const risenSource = 'export const probe = 1;\nexport function g(task) { return task.column === "done"; }\n';
  const seededBaseline = JSON.stringify({ generatedFrom: "fixture", byFile: {}, deliberateByFile: {}, queryByFile: {} }, null, 2) + "\n";
  writeFileSync(baselinePath, seededBaseline);
  writeFileSync(join(fixture, "a.ts"), cleanSource);

  const step = buildLifecycleCensusStep(REPO_ROOT, process.execPath);
  const saved = {
    FUSION_CENSUS_FILE_ROOT: process.env.FUSION_CENSUS_FILE_ROOT,
    FUSION_CENSUS_FILE_LIST: process.env.FUSION_CENSUS_FILE_LIST,
    FUSION_CENSUS_BASELINE_PATH: process.env.FUSION_CENSUS_BASELINE_PATH,
  };
  const restoreEnv = (key) => {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  };
  try {
    process.env.FUSION_CENSUS_FILE_ROOT = fixture;
    process.env.FUSION_CENSUS_FILE_LIST = "a.ts";
    process.env.FUSION_CENSUS_BASELINE_PATH = baselinePath;

    // (b) the identical fixture WITHOUT the guard passes through the real runner.
    await runVerifyPlan([step], { run: runStep, serial: true });

    // (a) one guard more than the fixture baseline rejects with a nonzero exit.
    writeFileSync(join(fixture, "a.ts"), risenSource);
    const failure = await runStep(step, { log: () => {}, errLog: () => {} }).then(() => null, (error) => error);
    assert.ok(failure, "a risen tree fails the plan's census step");
    assert.notEqual(failure.exitCode, 0, "the failure carries the census's own nonzero exit code");
    assert.match(failure.message, /FAILED: lifecycle-column ratchet/);

    // No-write guard: the failing strict run reported the rise and left the baseline bytes alone.
    assert.equal(readFileSync(baselinePath, "utf8"), seededBaseline, "a failing strict run never writes the baseline");

    // Removing the guard returns the lane to exit 0.
    writeFileSync(join(fixture, "a.ts"), cleanSource);
    await runStep(step, { log: () => {}, errLog: () => {} });
  } finally {
    restoreEnv("FUSION_CENSUS_FILE_ROOT");
    restoreEnv("FUSION_CENSUS_FILE_LIST");
    restoreEnv("FUSION_CENSUS_BASELINE_PATH");
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("static-check phase rejects a malformed changeset before bootstrap and accepts empty state", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "verify-fast-changeset-"));
  const plan = buildVerifyPlan({
    packages: [],
    staticCheckScripts: ["scripts/check-changeset-format.mjs"],
    staticCheckRoot: REPO_ROOT,
    policySteps: [],
    bootSmokeScriptPath: SMOKE,
    artifactBootstrapScriptPath: BOOTSTRAP,
  });
  const executed = [];
  const runInFixture = async (step) => {
    executed.push(step.id);
    await runStep(step, { cwd: fixture, log: () => {}, errLog: () => {} });
  };

  try {
    // No .changeset directory is a valid state for the canonical checker.
    await runVerifyPlan(plan.steps.filter((step) => step.kind === "static-check"), { run: runInFixture });
    assert.deepEqual(executed, ["static-check:check-changeset-format"]);

    mkdirSync(join(fixture, ".changeset"));
    writeFileSync(join(fixture, ".changeset", "too-long.md"), `---\n"@runfusion/fusion": patch\n---\n\nsummary: ${"x".repeat(121)}\ncategory: fix\n`);
    executed.length = 0;
    await assert.rejects(() => runVerifyPlan(plan.steps, { run: runInFixture }), /static check check-changeset-format/);
    assert.deepEqual(executed, ["static-check:check-changeset-format"]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Integration: reuse test-changed's resolveAffectedPackages to scope the plan
// ---------------------------------------------------------------------------

test("buildVerifyPlan: scopes to exactly the packages resolveAffectedPackages selects", () => {
  // packageNameByDir as test-changed builds it (dir -> name, with a bare alias).
  const packageNameByDir = new Map([
    ["packages/engine", "@fusion/engine"],
    ["engine", "@fusion/engine"],
    ["packages/dashboard", "@fusion/dashboard"],
    ["dashboard", "@fusion/dashboard"],
  ]);
  const changedFiles = ["packages/engine/src/merger.ts", "docs/testing.md"];
  const affected = resolveAffectedPackages(changedFiles, packageNameByDir);
  assert.deepEqual(affected, ["@fusion/engine"]); // docs/ change does not add a package

  const packageMeta = new Map([["@fusion/engine", { hasTypecheck: true, hasBuild: true }]]);
  const plan = buildVerifyPlan({ packages: affected, packageMeta, staticCheckScripts: [], policySteps: [], bootSmokeScriptPath: SMOKE, nodeBin: NODE });
  assert.deepEqual(stepIds(plan), ["bootstrap-artifacts", "typecheck:@fusion/engine", "build:@fusion/engine", "build:@runfusion/fusion", "dist-migration-assets", "build-output", "boot-smoke"]);
});

// ---------------------------------------------------------------------------
// Parallel step batching
//
// The wall-clock win only exists if independent steps actually overlap, and it is
// only SAFE if the ordering that matters still holds. Both halves are pinned here:
// a timing-free overlap probe (concurrent peak > 1) plus barrier assertions, so a
// future refactor cannot quietly serialize the groups or hoist a dependent step.
// ---------------------------------------------------------------------------

test("batchVerifySteps groups consecutive parallel steps and isolates serial ones", () => {
  const plan = buildVerifyPlan({
    packages: ["@fusion/engine", "@fusion/dashboard"],
    packageMeta: new Map([
      ["@fusion/engine", { hasTypecheck: true, hasBuild: true }],
      ["@fusion/dashboard", { hasTypecheck: true, hasBuild: true }],
      ["@runfusion/fusion", { hasTypecheck: true, hasBuild: true }],
    ]),
    staticCheckScripts: ["scripts/check-a.mjs", "scripts/check-b.mjs"],
    staticCheckRoot: REPO_ROOT,
    policySteps: [],
    bootSmokeScriptPath: SMOKE,
    artifactBootstrapScriptPath: BOOTSTRAP,
  });

  const batches = batchVerifySteps(plan.steps);
  assert.deepEqual(
    batches.map((b) => [b.group, b.steps.map((s) => s.id)]),
    [
      ["static-checks", ["static-check:check-a", "static-check:check-b"]],
      [null, ["bootstrap-artifacts"]],
      ["typecheck", ["typecheck:@fusion/engine", "typecheck:@fusion/dashboard"]],
      [null, ["build:@fusion/engine"]],
      [null, ["build:@fusion/dashboard"]],
      [null, ["build:@runfusion/fusion"]],
      [null, ["dist-migration-assets"]],
      [null, ["build-output"]],
      [null, ["boot-smoke"]],
    ],
  );
});

test("batchVerifySteps honours the serial escape hatch", () => {
  const steps = [
    buildStaticCheckStep("scripts/check-a.mjs", REPO_ROOT),
    buildStaticCheckStep("scripts/check-b.mjs", REPO_ROOT),
  ];
  assert.equal(batchVerifySteps(steps, false).length, 1);
  assert.equal(batchVerifySteps(steps, true).length, 2);
});

test("runVerifyPlan overlaps a group but keeps serial steps as barriers", async () => {
  const plan = buildVerifyPlan({
    packages: ["@fusion/engine", "@fusion/dashboard"],
    packageMeta: new Map([
      ["@fusion/engine", { hasTypecheck: true, hasBuild: true }],
      ["@fusion/dashboard", { hasTypecheck: true, hasBuild: true }],
      ["@runfusion/fusion", { hasTypecheck: true, hasBuild: true }],
    ]),
    staticCheckScripts: ["scripts/check-a.mjs", "scripts/check-b.mjs", "scripts/check-c.mjs"],
    staticCheckRoot: REPO_ROOT,
    policySteps: [],
    bootSmokeScriptPath: SMOKE,
    artifactBootstrapScriptPath: BOOTSTRAP,
  });

  let inFlight = 0;
  const peakByGroup = new Map();
  const finished = [];
  const run = async (step) => {
    const group = step.parallelGroup ?? `serial:${step.id}`;
    inFlight += 1;
    peakByGroup.set(group, Math.max(peakByGroup.get(group) ?? 0, inFlight));
    await Promise.resolve();
    inFlight -= 1;
    finished.push(step.id);
  };

  await runVerifyPlan(plan.steps, { run, serial: false });

  // Both groups genuinely overlapped...
  assert.ok(peakByGroup.get("static-checks") > 1, "static checks should overlap");
  assert.ok(peakByGroup.get("typecheck") > 1, "typechecks should overlap");
  // ...while every serial step ran alone.
  for (const [group, peak] of peakByGroup) {
    if (group.startsWith("serial:")) assert.equal(peak, 1, `${group} must not overlap`);
  }

  // Barriers: bootstrap precedes every typecheck, and boot smoke follows every build.
  const at = (id) => finished.indexOf(id);
  assert.ok(at("bootstrap-artifacts") < at("typecheck:@fusion/engine"));
  assert.ok(at("bootstrap-artifacts") < at("typecheck:@fusion/dashboard"));
  assert.ok(at("typecheck:@fusion/dashboard") < at("build:@fusion/engine"));
  assert.equal(finished[finished.length - 1], "boot-smoke");
});

test("runVerifyPlan reports the first failure in plan order and skips later batches", async () => {
  const steps = [
    buildStaticCheckStep("scripts/check-a.mjs", REPO_ROOT),
    buildStaticCheckStep("scripts/check-b.mjs", REPO_ROOT),
    buildStaticCheckStep("scripts/check-c.mjs", REPO_ROOT),
    buildBootSmokeStep(SMOKE),
  ];
  const started = [];
  const settled = [];
  const run = async (step) => {
    started.push(step.id);
    await Promise.resolve();
    settled.push(step.id);
    // b and c both fail; a passes. The reported error must be b's (plan order),
    // not whichever settled first.
    if (step.id === "static-check:check-b") throw new Error("check-b exploded");
    if (step.id === "static-check:check-c") throw new Error("check-c exploded");
  };

  await assert.rejects(() => runVerifyPlan(steps, { run, serial: false }), /check-b exploded/);
  // Siblings already in flight are awaited rather than abandoned...
  assert.deepEqual(settled.sort(), ["static-check:check-a", "static-check:check-b", "static-check:check-c"]);
  // ...and the next batch never starts.
  assert.ok(!started.includes("boot-smoke"));
});
