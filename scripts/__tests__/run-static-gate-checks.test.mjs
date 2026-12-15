import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  extractLeadingStaticGateChecks,
  readStaticGateChecks,
  runStaticGateChecks,
} from "../run-static-gate-checks.mjs";

const check = (name) => `scripts/check-${name}.mjs`;
/*
FNXC:TestInfrastructure 2026-08-16-10:52:
FN-8991, FN-8994, and FN-9096 added runtime-skill-loader-drift,
workspace-package-graph, and cli-runtime-routing validators to the production
chains. Those chains are authoritative; retain their exact order here so this
mirror reports future declaration drift rather than preserving a stale list.

FNXC:TestInfrastructure 2026-08-25-12:13:
Commit 12c292ea6b added the 16th validator, check-no-comment-assertions-in-tests,
to the production gate:static chain without updating this mirror. RUFU-148
restores lockstep at the live position (between no-test-timeout-appeasement and
changeset-format); the chain in package.json remains the source of truth.

FNXC:SkillCatalogGenerationOwnership 2026-09-22-14:51:
RUFU-265 appends the 17th validator, check-fusion-skill-sync, at the end of the
chain so the contiguous validator prefix is preserved. It is the enforcement
point for the generated skill catalog: builds no longer regenerate those tracked
docs, so drift in the committed file must fail the blocking gate instead of
being silently rewritten by CI's earlier build step.

FNXC:LockfileDriftGate 2026-09-22-19:20:
RUFU-266 adds the 18th validator, check-lockfile-importers, beside
check-workspace-package-graph — both answer "does the workspace's declared
dependency graph actually match what is committed?", one against the workspace
globs and one against pnpm-lock.yaml. It belongs in the blocking chain because a
drifted committed lockfile is not discoverable from a task worktree: the dependency
auto-heal silently repairs it locally, and the resulting out-of-scope diff fails
unrelated cards' squash merges.

FNXC:RetentionCensus 2026-09-23-10:20 (RUFU-257):
RUFU-257 appends the 19th validator, check-retention-coverage, at the end of the chain. A dashboard
killed by its own heap looks like an infrastructure failure and costs hours of forensics, which is how
RUFU-249's death was finally explained; the census only prevents a recurrence while the ratchet that
forces every new module-scope cache to declare its bound stays in the BLOCKING chain. It runs there
rather than as an extra Lint step because `pnpm test:gate` already invokes every `check-*.mjs` in this
list through `run-static-gate-checks.mjs`, and Gate is one of the four required checks.
*/
const EXPECTED_GATE_CHECKS = [
  check(["no-", ["no", "hup"].join("")].join("")),
  check("no-cwd-relative-dashboard-test-reads"),
  check(["no-", "kill-", "40" + "40"].join("")),
  check("no-getdatabase"),
  check("prerebase-inert"),
  check("capacity-pool-id"),
  check("cli-runtime-routing"),
  check("no-node-only-core-imports-in-dashboard"),
  check("pi-versions-pinned"),
  check("workspace-package-graph"),
  /*
  FNXC:DockerWorkspaceManifestGate 2026-11-24-04:55 (RUFU-618, pre-existing drift repair):
  check-docker-workspace-manifests (landed in 7d9ee51757) has been in main's `test:gate:static` prefix
  while this mirror never learned of it, so the deep-equal census was red on main before RUFU-618 touched
  anything (measured: `git show refs/heads/main:package.json` carries the validator, `git show
  refs/heads/main:scripts/__tests__/run-static-gate-checks.test.mjs` mentions it zero times). A
  permanently-red drift guard cannot report the drift it exists to catch — the same reasoning RUFU-324
  recorded for the two entries above it — so it is restored here at its live chain position rather than
  left to hide every future insertion.
  */
  check("docker-workspace-manifests"),
  check("lockfile-importers"),
  check("no-test-timeout-appeasement"),
  check("no-comment-assertions-in-tests"),
  check("changeset-format"),
  check("mock-completeness"),
  check("inert-sync-lane-conversions"),
  check("runtime-skill-loader-drift"),
  check("fusion-skill-sync"),
  check("retention-coverage"),
  /*
  FNXC:TestInfrastructure 2026-10-08-05:06 (RUFU-324):
  check-changeset-migration-references was already the 20th validator in the production chain but was
  missing from this mirror, which is why this test was red before RUFU-324 touched anything (proved at
  base 89c2b53510: `node --test scripts/__tests__/run-static-gate-checks.test.mjs` -> 1 failure, plus 2
  in verify-fast.test.mjs). Repaired in the same commit that appends the 21st validator, because a
  permanently-red drift guard cannot report the drift it exists to catch.
  */
  check("changeset-migration-references"),
  /*
  FNXC:OperatorLanguageIntegrity 2026-10-08-05:06 (RUFU-324):
  Appends the 21st validator, check-nonlatin-tracked-text, at the end of the blocking chain. Model
  code-switch contamination in stored cards, PROMPT.md contracts, docs, and shipped source has been
  observed three times (RUFU-266 Cyrillic board cards, FNXC:FleetClaims' CJK comment, and a CJK
  insertion inside a shipped type contract's JSDoc) and no blocking chain could see any of it: lint,
  typecheck, build, and the gate ignore non-ASCII text entirely. Membership is pinned on its own below
  for the same reason RUFU-257/266 pinned theirs — the mirror list above would be updated by the very
  reshuffle that dropped the validator.
  */
  check("nonlatin-tracked-text"),
  /*
  FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
  Appends the 22nd validator, check-prompt-volatility, at the end of the blocking chain. Appending keeps
  the contiguous validator prefix in the same order package.json declares it, which the deep-equal mirror
  below compares positionally.
  */
  check("prompt-volatility"),
  /*
  FNXC:VitestCollectionScope 2026-11-24-04:45 (RUFU-618):
  Appends the 23rd validator, check-vitest-collection-hygiene, at the end of the blocking chain. Vitest
  ignores .gitignore, so a repository-rooted collection executes the whole-repo test copies Fusion keeps
  under .fusion/worktrees, .fusion/recovery/worktrees, .worktrees, and .tmp-* trees — measured 2026-10-10:
  one filtered run reported 23 failures that were all other cards' copies while the real test passed, and
  the AGENTS.md deletion ratchet tells an agent to quarantine a test it sees failing. The guard belongs in
  the BLOCKING chain rather than an advisory step because its failure mode is the destruction of green
  tests, and it appends (never inserts) so the contiguous validator prefix keeps the order package.json
  declares, which the deep-equal mirror below compares positionally. Pinned on its own below for the same
  reason RUFU-257/266/324 pinned theirs.
  */
  check("vitest-collection-hygiene"),
  /*
  FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932):
  Appends the 24th validator, check-no-duplicate-test-object-keys, at the end of the blocking chain. A test
  fake that declares one key twice runs only the LAST declaration, so the earlier double is dead code that
  reads as configuration while the suite stays green: RUFU-522 measured three such keys in
  unrun-pre-merge-gate-wedge.test.ts with 27 of 27 cases passing, and RUFU-686 collapsed that instance
  without any gate noticing either event. ESLint global-ignores packages/!(dashboard) test files and every
  __tests__ directory on purpose (eslint.config.mjs:295-299), so no-dupe-keys can never reach the area where
  the doubles live and this check is the only machine that reads those literals. Measured in-chain cost:
  `pnpm test:gate:static` moved 16.76 s -> 18.7 s with this member, and it appends (never inserts) so the
  contiguous validator prefix keeps the order package.json declares, which the deep-equal mirror below
  compares positionally.
  */
  check("no-duplicate-test-object-keys"),
  /*
  FNXC:MergeFixtureStoreSurface 2026-11-28-14:40 (RUFU-919):
  Appends the 25th validator, check-merge-fixture-store-surface, at the end of the blocking chain. It is the
  deterministic half of a three-fix chain around one silent-failure class: RUFU-540 taught an already-passing
  review gate to distrust a fixture-authored approval, RUFU-686 taught the scheduler to die inside its own
  `catch` on a store method production had grown, and RUFU-914 paid a human 4 d 18 h of wall clock for the
  same gap in the merge lane - because no machine can say "this fake answers every read the consumer needs"
  and neither lint nor typecheck nor tsc --noEmit can see an `as unknown as TaskStore` hole. The guard reads
  only the `runAiMerge`/`aiMergeTask`/`new SelfHealingManager` argument position, walks aliases through the
  AST, and reports `file:line -> consumer requires <method>` per missing member. Membership is pinned on its
  own below for the reason RUFU-257/265/266/324 pinned theirs: the deep-equal mirror above is updated by the
  very reshuffle that would drop a validator. Measured in-chain cost: 1.5-2.0 s for 258 fixture files /
  1314 handoffs, appended (never inserted) so the contiguous prefix keeps package.json's order.
  */
  check("merge-fixture-store-surface"),
  /*
  FNXC:BearerTokenSink 2026-11-23-11:15 (RUFU-687):
  Appends the 27th validator, check-bearer-token-sink, at the end of the blocking chain (the 24th when this
  validator landed; main had since appended vitest-collection-hygiene, no-duplicate-test-object-keys and
  merge-fixture-store-surface). The credential
  that authenticates every dashboard route was measured in cleartext 175 times in one `/tmp` watchdog log
  and one occurrence authenticated an operator-only route with HTTP 200; nothing else in the required set
  can see that shape, because lint, typecheck, build and every test lane stay green while a log statement
  carries a credential. Membership is pinned on its own below, for the same reason every other validator's
  is: this mirror list is updated by the very reshuffle that would drop a validator.
  */
  check("bearer-token-sink"),
  /*
  FNXC:i18nParityGate 2026-11-30-20:39 (RUFU-1033):
  Appends the 28th validator, check-i18n-parity-gate, at the end of the blocking chain. A card shipped 11
  English-only keys into the en app catalog and main has been red on catalog parity ever since: a blocking
  review note naming all 11 landed as a History line at 04:36 UTC, the code-review gate answered
  APPROVE_WITH_NOTES at 04:44:10Z, and the merge ran eight minutes later, because a History line has no gate
  authority. The reason the defect could reach main at all is that parity.test.ts is not in the gate: the
  merge gate is lint, typecheck, build and test:gate, and test:gate composes the static validators plus engine
  test:core, core test:pg-gate, core test:unit-gate and the CLI ci-shape, none of which include the i18n
  package, so its tests run non-blocking on push to main. The same class had already been closed by hand once
  (RUFU-152), which is the signature of a missing machine check. It appends (never inserts) so the contiguous
  validator prefix keeps the order package.json declares, which the deep-equal mirror below compares
  positionally, and it is pinned on its own below for the reason RUFU-257/265/266/324 pinned theirs.
  Measured in-chain cost: 0.4-0.5 s per run (408 ms reported in its own ok line), so it stays in pretest and
  pretest:full as well rather than taking the check-fusion-skill-sync shape.
  */
  check("i18n-parity-gate"),
  /*
  FNXC:PgTestNamingContract 2026-11-30-01:14 (RUFU-869):
  Appends the 29th validator, check-pg-test-naming, at the end of the blocking chain (the 23rd when this
  validator was first written; main had since appended docker-workspace-manifests, vitest-collection-hygiene,
  no-duplicate-test-object-keys, merge-fixture-store-surface, bearer-token-sink and i18n-parity-gate).
  Appending never inserting keeps the contiguous validator prefix in the order package.json declares, which
  the deep-equal mirror below compares positionally. It is gate-only and deliberately absent from
  PRETEST_CHECKS: pretest is a developer's fast loop, and a file whose name hides its database dependency
  costs nothing until it is about to be merged into the lane that will run it without one.
  */
  check("pg-test-naming"),
  /*
  FNXC:ToolResultAuthority 2026-12-09-01:05 (RUFU-885):
  Appends the 30th validator, check-tool-result-authority-drift, at the end of the blocking chain
  (the 29th when this validator landed; main had since appended docker-workspace-manifests, no other
  member was inserted between). The zero-authority tool-result rule has exactly one owner module; RUFU-885
  measured that the droid prompt-assembly layer can only carry it as a byte-identical copy, because a bare
  package specifier fails in emitted mode (ERR_MODULE_NOT_FOUND under plain Node) and a build on the canonical
  package flips it to build-responsible with 13 of 14 required outputs permanently missing. This ratchet is
  the gate-side enforcement of that sanction: the moment the two carriers differ, the rule exists twice and can
  disagree, which is invisible to lint, typecheck, build and every test lane outside the pi-claude-cli package.
  It appends (never inserts) so the contiguous validator prefix keeps the order package.json declares, which the
  deep-equal mirror above compares positionally, and it is pinned on its own below for the reason RUFU-257/265/
  266/324 pinned theirs.
  */
  check("tool-result-authority-drift"),
  /*
  FNXC:EngineTestLintCoverage 2026-12-08-18:45 (RUFU-831):
  Appends the 30th validator, check-engine-test-lint-coverage, at the end of the blocking chain.
  Engine test files were invisible to every blocking check: the global ESLint ignores covered
  every engine test path, so a lint rule that would catch a real defect in a test never ran
  there, and nothing in the chain asked whether that was still true. The validator proves the
  narrowed ignore globs stayed narrowed (through the real ESLint API, with a core __tests__ file
  as the anti-vacuity witness), that defect-shaped rules still report at engine test paths, that
  the test relaxation never leaked into engine production paths, and that file-wide
  eslint-disable directives (the @ts-nocheck equivalent for this surface, invisible to ESLint
  itself) do not grow past their measured baseline. Measured in-chain cost: ~0.7 s (one ESLint
  instance shared by four assertions plus a bounded 1775-file census). It appends (never inserts)
  so the contiguous validator prefix keeps the order package.json declares, which the deep-equal
  mirror below compares positionally, and it is pinned on its own below for the reason
  RUFU-257/265/266/324 pinned theirs.
  */
  check("engine-test-lint-coverage"),
  /*
  FNXC:RepoHygiene 2026-12-11-17:34 (RUFU-1002):
  Appends the 32nd validator, check-tracked-merge-artifacts, at the end of the blocking chain
  (the 31 members before it ended at tool-result-authority-drift and engine-test-lint-coverage,
  which main had appended since earlier pins were written). Measured vector: ea1072339c "fix(sync): post-merge integration
  repairs" committed two stale .orig copies of a live dashboard component and its test through the
  merger's bare `git add -A` staging sites, and this repo decides gates from token censuses over
  tracked files (RUFU-546's is*ColumnRole( call-count gate), so a hit inside a dead diverged copy
  is counted together with hits in live code. .gitignore now refuses *.orig and *.rej, but an
  ignore rule does not un-track a path already in the index, so this validator is the index-side
  half. It appends (never inserts) so the contiguous validator prefix keeps the order package.json
  declares, which the deep-equal mirror above compares positionally, and it is pinned on its own
  below for the reason RUFU-257/265/266/324 pinned theirs.
  */
  check("tracked-merge-artifacts"),
  /*
  FNXC:StoredTextCharset 2026-12-15-14:55 (RUFU-1098):
  Appends the 33rd validator, check-nonlatin-stored-text-policy, at the measured tail (the chain
  ended at check-tracked-merge-artifacts; never hardcode an ordinal, append at the measured tail).
  It locks the structural invariants the stored-text charset work introduced: the Guard Policy
  Table stays total with unique ids, authored reasons and a mode inside the closed vocabulary
  {refuse, report, census-only}; the report-only census module holds no write primitive (comments
  stripped before the token scan); and no supported locale is flagged by the shared rule, so a rule
  edit that flags French or any legitimate locale breaks i18n HERE, offline. It joins
  test:gate:static ONLY - pretest and pretest:full are deliberately NOT extended (the intake
  constraint), so PRETEST_CHECKS in verify-fast.test.mjs stays unchanged.
  */
  check("nonlatin-stored-text-policy"),
];

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "static-gate-checks-"));
  mkdirSync(join(root, "scripts"));
  return root;
}

function writeFixtureCheck(root, name, source) {
  writeFileSync(join(root, "scripts", `${name}.mjs`), source);
}

test("extractLeadingStaticGateChecks keeps only the blocking validator prefix", () => {
  assert.deepEqual(
    extractLeadingStaticGateChecks("node scripts/check-one.mjs && node scripts/check-two.mjs && sh -c 'test lanes'"),
    ["scripts/check-one.mjs", "scripts/check-two.mjs"],
  );
  assert.throws(
    () => extractLeadingStaticGateChecks("pnpm --filter @fusion/engine test:core"),
    /must contain one or more canonical static validators/,
  );
});

test("production gate inventory contains each canonical validator exactly once", () => {
  const checks = readStaticGateChecks();
  assert.deepEqual(checks, EXPECTED_GATE_CHECKS);
  assert.equal(new Set(checks).size, checks.length);
});

/*
FNXC:SkillCatalogGenerationOwnership 2026-09-22-14:51:
RUFU-265: the generated skill catalog has no build-time writer anymore, so the
drift check is the only thing standing between a stale committed catalog and
shipping it. Pin its membership in the blocking chain explicitly — the deep-equal
mirror above would also pass if someone dropped the entry and this list with it.
*/
test("blocking gate chain enforces the generated skill catalog drift check", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("fusion-skill-sync")),
    "scripts/check-fusion-skill-sync.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:VitestCollectionScope 2026-11-24-04:45 (RUFU-618):
Explicit membership pin for the collection-hygiene census, mirroring the RUFU-265 precedent above: the
deep-equal mirror is updated in the same edit that would remove a validator, so only a named assertion
catches the chain losing the guard that stops vitest collecting other cards' scratch-tree copies.
*/
test("blocking gate chain enforces vitest collection hygiene", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("vitest-collection-hygiene")),
    "scripts/check-vitest-collection-hygiene.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-14:40 (RUFU-919):
Third link in the chain that turns a silent fixture-store failure into a named one. RUFU-540 fixed the
consequence (a review gate that trusted a fixture-authored approval), RUFU-686 fixed the symptom (a sweep
that died inside its own `catch` on a store method production had grown), and this guard removes the cause:
a hand-rolled fake handed to `runAiMerge`/`aiMergeTask`/`new SelfHealingManager` that answers none of the
reads those consumers now make. RUFU-914 spent 4 d 18 h of human time on the gap, and a later agent
misdiagnosed the same silent abort as an external blocker, so the class must fail loudly and locally.
The membership pin exists because the guard's value is exactly inverse to its visibility: with zero
violations today it prints one `ok` line, so the cheapest way to make a future chain reshuffle quiet is to
drop it - and nothing else in lint, typecheck, build, or the gate reads those object literals.
*/
test("blocking gate chain enforces merge-fixture store surface coverage", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("merge-fixture-store-surface")),
    "scripts/check-merge-fixture-store-surface.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:LockfileDriftGate 2026-09-22-19:20:
RUFU-266: mirror membership alone does not prove the validator is required, so pin
its blocking-chain membership explicitly the way RUFU-265 pinned fusion-skill-sync.
*/
test("blocking gate chain enforces lockfile/importer parity", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("lockfile-importers")),
    "scripts/check-lockfile-importers.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:RetentionCensus 2026-09-23-12:15 (RUFU-257):
Same reasoning RUFU-266 applied to lockfile parity: the mirror list above would be updated by the very
refactor that dropped the validator, so membership in the blocking prefix is pinned on its own. This is
the check that keeps a future chain reshuffle from quietly downgrading the retention ratchet to a
non-blocking step, which is the failure mode that let seven heap deaths accumulate before RUFU-249 was
explained.
*/
test("blocking gate chain enforces module-scope retention coverage", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("retention-coverage")),
    "scripts/check-retention-coverage.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:OperatorLanguageIntegrity 2026-10-08-05:06 (RUFU-324):
Same reasoning as RUFU-257/RUFU-266 above: pin membership directly so a chain reshuffle cannot
quietly downgrade the operator-language ratchet to a non-blocking step. Contamination that reaches
main is invisible to every other required check, so a gate that stops running it is the same as no
ratchet at all.
*/
test("blocking gate chain enforces non-Latin script contamination detection", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("nonlatin-tracked-text")),
    "scripts/check-nonlatin-tracked-text.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
Same reasoning as the retention and lockfile pins: the mirror list above is updated by the very refactor
that would drop a validator, so blocking membership is asserted on its own. A prompt-volatility guard that
silently left the blocking chain would be decoration — the volatile-creep defect it prevents is invisible
to every other gate (a lane that re-adds runtime state to a system prompt keeps lint, typecheck, build and
tests green; only provider-side cache behaviour notices).
*/
test("blocking gate chain enforces serialized-prompt volatility scanning", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("prompt-volatility")),
    "scripts/check-prompt-volatility.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:BearerTokenSink 2026-11-23-11:15 (RUFU-687):
The same membership pin as the validators above. A credential that reaches a log file is invisible to
every other gate and is only noticed when someone reads the file, so a bearer-token guard that silently
left the blocking chain would be decoration -- and the remedy for an already-leaked credential is
rotation, not masking, which is the fact this guard's failure message has to keep pointing at.
*/
test("blocking gate chain enforces the bearer-token sink rule", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("bearer-token-sink")),
    "scripts/check-bearer-token-sink.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:i18nParityGate 2026-11-30-20:39 (RUFU-1033):
Same membership pin as the validators above, and the reason it is not optional here is measured rather than
theoretical: the deep-equal mirror is updated in the same commit that adds or moves a validator, so a
reshuffle that silently drops this one also rewrites the mirror that would have reported it. English-only
keys are invisible to lint, typecheck, build and every test lane outside the i18n package, and a card that
merges them leaves the whole board red on a command no gate runs, so a parity validator that quietly left the
blocking chain would restore exactly the state that cost RUFU-1033 its existence.
*/
test("blocking gate chain enforces i18n catalog parity", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("i18n-parity-gate")),
    "scripts/check-i18n-parity-gate.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:PgTestNamingContract 2026-11-30-01:14 (RUFU-869):
Same reasoning as the bearer-token and prompt-volatility pins: the positional mirror above is rewritten by
the very reshuffle that would drop a validator, so blocking membership is asserted on its own. This
validator especially needs the independent pin, because the defect it prevents reports itself exactly
once, two weeks late: a test file whose name hides its PostgreSQL dependency is scheduled into a lane
with no database, its connection hook throws a file-level failure while every assertion is intact, the
quarantine ledger books that as flakiness, and the 14-day deletion ratchet destroys working coverage.
Measured on packages/engine/src/__tests__/agent-activity-writers.test.ts (quarantined 2026-09-29,
register record 17). No other gate in any chain can see that shape - lint, typecheck, build and the
lane itself all report success for a mis-scheduled file - so a non-blocking placement would leave the
deletion ratchet as the only automated notice anyone ever gets.
*/
test("blocking gate chain enforces the PostgreSQL test-naming contract", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("pg-test-naming")),
    "scripts/check-pg-test-naming.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:ToolResultAuthority 2026-12-09-01:05 (RUFU-885):
Same membership-pin reasoning as the validators above: the deep-equal mirror is updated by the very
reshuffle that would drop a validator, so blocking membership is asserted on its own. This ratchet is the
only gate-side enforcement that the sanctioned byte-identical droid carrier of the zero-authority rule stays
identical to its canonical module: the pi-claude-cli single-owner inventory cases that complement it live in
a package no merge-gate test lane runs, so a chain reshuffle that dropped this validator would leave the
copy sanction unchecked by anything blocking.
*/
test("blocking gate chain enforces the tool-result authority drift ratchet", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("tool-result-authority-drift")),
    "scripts/check-tool-result-authority-drift.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

test("runStaticGateChecks runs clean fixture validators and waits for all", async () => {
  const root = createFixture();
  try {
    writeFixtureCheck(root, "check-first", 'console.log("first passed");');
    writeFixtureCheck(root, "check-second", 'console.log("second passed");');
    const messages = [];
    const results = await runStaticGateChecks(
      ["scripts/check-first.mjs", "scripts/check-second.mjs"],
      { root, log: (message) => messages.push(message) },
    );

    assert.deepEqual(results.map((result) => result.code), [0, 0]);
    assert.deepEqual(messages, ["[static-gate] 2 validators passed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runStaticGateChecks reports every violating fixture validator before failing closed", async () => {
  const root = createFixture();
  try {
    writeFixtureCheck(root, "check-clean", 'process.exit(0);');
    writeFixtureCheck(root, "check-first-violation", 'console.error("first violation"); process.exit(1);');
    writeFixtureCheck(root, "check-second-violation", 'console.error("second violation"); process.exit(2);');
    const errors = [];

    await assert.rejects(
      () => runStaticGateChecks(
        [
          "scripts/check-clean.mjs",
          "scripts/check-first-violation.mjs",
          "scripts/check-second-violation.mjs",
        ],
        { root, errorLog: (message) => errors.push(message) },
      ),
      /2 static merge-gate validators failed/,
    );

    assert.deepEqual(errors, [
      "[static-gate] validator failed: scripts/check-first-violation.mjs (exit 1)",
      "[static-gate] validator failed: scripts/check-second-violation.mjs (exit 2)",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:45 (RUFU-831):
Explicit membership pin for the engine test lint coverage census, mirroring the RUFU-265
precedent: the deep-equal mirror above is updated in the same edit that would remove a
validator, so only a named assertion catches the chain losing the guard that keeps engine
test files inside the linted surface. With zero violations the validator prints one ok line,
so the cheapest way to make a future chain reshuffle quiet is to drop it.
*/
test("blocking gate chain enforces engine test lint coverage", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("engine-test-lint-coverage")),
    "scripts/check-engine-test-lint-coverage.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:RepoHygiene 2026-12-11-17:34 (RUFU-1002):
Same membership-pin reasoning as the validators above: the deep-equal mirror is updated by the very
reshuffle that would drop a validator, so blocking membership is asserted on its own. With zero
tracked leftovers the validator prints one ok line, so the cheapest way to make a future chain
reshuffle quiet is to drop it - and nothing else in lint, typecheck, build, or the gate reads the
index for merge leftovers.
*/
test("blocking gate chain enforces tracked merge-artifact refusal", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("tracked-merge-artifacts")),
    "scripts/check-tracked-merge-artifacts.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});

/*
FNXC:StoredTextCharset 2026-12-15-14:55 (RUFU-1098):
Same membership-pin reasoning as the validators above: the deep-equal mirror is updated by the very
reshuffle that would drop a validator, so blocking membership is asserted on its own. The stored-text
policy gate is the only check that the Guard Policy Table stays total and the census stays write-free,
and nothing else in lint, typecheck, build, or the gate reads the policy table's shape.
*/
test("blocking gate chain enforces stored-text policy invariants", () => {
  const checks = readStaticGateChecks();
  assert.ok(
    checks.includes(check("nonlatin-stored-text-policy")),
    "scripts/check-nonlatin-stored-text-policy.mjs must stay in the contiguous blocking validator prefix of test:gate:static",
  );
});
