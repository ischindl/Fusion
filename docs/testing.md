# Testing Guide

[← Docs index](./README.md)

This guide consolidates the detailed testing guidance moved from `AGENTS.md`.

## The merge gate

CI blocks PRs on exactly four checks (`.github/workflows/pr-checks.yml`): **Lint, Typecheck, Build, Gate**. The Gate job runs the boot smoke (`scripts/boot-smoke.mjs`: independent CLI `--help` and real `fn init` preflights run concurrently, the latter proving a durable `.fusion/project.json` marker, then a real `fn serve` answers `GET /api/health`, all against one isolated home) and `pnpm test:gate`: 30 static policy validators, 24 curated `engine-core` files, two PostgreSQL canaries, six core unit files, then the CI-shape test.

Set `BOOT_SMOKE_TIMINGS=1` when invoking `pnpm smoke:boot` to print per-attempt help, init, health, and SIGTERM phase timings for diagnosis; the flag is off by default so normal gate output stays concise. Everything else — the 4-way shards, the engine slow tier, the dashboard inventory guard — runs NON-BLOCKING in `.github/workflows/full-suite.yml` on push to main.

One static-chain member earns its place precisely because it is not expressible as test membership: `scripts/check-merge-fixture-store-surface.mjs` refuses a hand-rolled merge or self-healing fixture store that omits a read production now requires, and the fixture files it refuses are outside the `engine-core` allow-list — so no amount of vitest curation in CI would have caught them. See *Merge fixtures must answer production's current store surface*.

Gate membership is the explicit allow-list in `packages/engine/vitest.config.ts` (`engine-core` project). Admission requires evidence of value (the test catches real regressions); tests never graduate in by default. A flaky gate test is evicted by deleting its allow-list line — the eviction PR does not need the flaky test to pass. The whole `engine-core` project must stay under ~60s wall-clock.

**A ratchet that must always be true is the strongest case for gate membership, not the weakest.** `src/__tests__/legacy-tombstones.test.ts` was admitted under RUFU-1003 for that reason alone: it had reported 2 failed on every run of main for two months because one PR re-added a tombstoned module, and because nothing blocking consulted it, a correct red was indistinguishable from a stale guard and got discounted. A test whose only job is to refuse the PR that reintroduces deleted machinery is worthless in a lane that runs after the merge. The admission note beside its allow-list line carries the determinism/cost evidence and the `index.gate.ts` barrel reason `reviewer.test.ts` stays out.

### Shard watchdog and timing-artifact ownership

The shard watchdog owns only the detached process group captured when it spawns a command. Timeout, forwarded cancellation, and wrapper-exit cleanup must not signal after the tracked child has reported exit; this prevents a late cleanup path from addressing a recycled process-group ID. Core's test subprocess guard similarly replaces its complete ownership record on duplicate registration, including close/error listeners and timer, so an old callback cannot clear a successor record. Global teardown also removes a worker root only while its marker still matches the setup closure that created it; a partial startup or stale teardown preserves a successor-owned root and its live sibling.

Use `pnpm test:ci:shard --shard 2 --total 4` to reproduce a shard lane and `node scripts/ci-test-shard.mjs --dry-run --total 4` to inspect its current mapping. The Full Suite artifact step remains `if: always()` and retains `test-timings-shard-1` through `test-timings-shard-4`; a partially failing run can refresh timings that reached reporter finalization without discarding valid measurements from commands that did not. The Full Suite and Pipeline smoke tiers are non-blocking post-merge signals, and Pipeline smoke is an independent surface rather than evidence of shard-watchdog behavior.

<!-- FNXC:FullSuiteReconciliation 2026-09-23-11:48: FN-9371 confirmed the pre-consumer build is necessary cache safety but is not a full-suite success claim; later red runs executed it successfully while independent workload failures remained observable. -->
### Full Suite runtime reconciliation

FN-9369 added a required fast-CLI workspace build before every Full Suite shard and Pipeline smoke consumer. The contract remains: `test-shards` computes its source hash after checkout, restores only an exact `dist-*` key, seeds the artifact hash cache only for an exact hit, and builds before its shard command; `test-pipeline-smoke` builds before its independent smoke command. Parsed workflow tests pin that ordering, so cold, partial, and stale output cannot bypass reconciliation.

FN-9371 rechecked terminal run `35837857934` (`f772db2c90`) and its timing and Pipeline smoke artifacts. The common FN-9370 regression was stale test infrastructure: merger, recovery, executor, and workspace fixtures omitted the new conditional `moveTaskIf` finalization seam, while Pipeline smoke inherited the hosted post-merge evidence gate even though a local scenario cannot produce a post-landing Full Suite record. Every evidenced production-shaped fixture now executes the live predicate before its terminal move, and Pipeline smoke explicitly disables only that external delivery gate, preserving its real planning, graph, merge, and finalization stages. Green PR Checks are not a Full Suite control because PR Checks run the curated Gate rather than the shard and Pipeline smoke workloads; retain artifacts and route any independently named failure to its production owner.

The Full Suite remains push-only and non-blocking, retains SHA-keyed no-cancel concurrency, full Git history for real-Git consumers, PostgreSQL readiness, four shards, and timing artifact uploads. The residual PR differences—pull-request cancellation, shallow Gate checkout, and Gate-only incremental cache namespace—are intentional and are not runtime-consumer reconciliation differences.

#### FN-9371 Engine slow disposition

Run `35837857934` reported nine direct stale-fixture failures after FN-9370 changed auto-merge finalization to require `moveTaskIf`. The affected production-shaped stores in `merger-ai-dependency-install.slow.test.ts` and `workspace-merger-idempotency.slow.test.ts` now evaluate the live predicate and return its conditional move result. This is separate from the Pipeline smoke overrun and the shard failures; no timeout, retry, skip, or coverage reduction is permitted as a disposition.

### Required post-landing Full Suite evidence

The default-on workflow `post-merge-verification` gate makes Full Suite evidence a blocking task-completion requirement for merge-capable built-ins without changing branch protection. The gate must refuse approval until the delivery record identifies the landed SHA, the first Full Suite push-to-main run at or after that SHA with its run ID and SHA, conclusions for Pipeline smoke and Test shards 1/4 through 4/4, and all four `test-timings-shard-1` through `test-timings-shard-4` artifacts. The `post-merge-evidence-gate` downloads the Pipeline smoke report and fails closed unless its current-manifest census is exactly 41 unique passing records within the fixed 175000ms budget; its normalized artifact retains that duration and count alongside the shard failure sets. When a shard fails before Vitest starts, the shard runner writes a collector-compatible diagnostic timing payload with an empty assertion list and the failed stage; the normalized artifact preserves that payload without fabricating a failed test name. When a producer artifact is absent, malformed, duplicated, or cannot be downloaded, the reached collector instead retains a versioned incomplete diagnostic manifest and then fails: that manifest is inspectable failure evidence only, never a substitute for the four genuine timing artifacts, valid Pipeline smoke report, or first eligible hosted-run requirement. Full Suite conclusions are non-blocking signals: a failed lane needs an explicit evidence-backed disposition, not a fabricated successful conclusion. A pre-landing run, an unrelated main run, partial artifacts, or local verification are not substitutes; record the verified GitHub-hosted evidence and every non-success disposition in the task delivery record before final approval.

<!-- FNXC:MergeGatePerformance 2026-08-16-10:41: FN-9122 corrected the W33 composition ledger: all 15 static validators, all 21 engine-core files, every PG/unit canary, nonzero propagation, and CI-shape-after-success remain blocking; a timing win that weakens any of those contracts is not accepted. -->
**Static-validator and lane ordering:** `test:gate:static` declares the canonical, directly runnable read-only validators — `scripts/run-static-gate-checks.mjs` prints the live count on success (17 as of RUFU-265; prefer it over any number quoted here, because this count grows and the sentence above it sat stale at 15 for a month). `scripts/run-static-gate-checks.mjs` starts them concurrently and waits for **every** result, so zero, one, or multiple policy failures remain fail-closed and observable before tests start. It then starts `engine-core`, `test:pg-gate`, and `test:unit-gate` concurrently; the shell waits for all **three** and returns nonzero if any fail. CI-shape runs only after that successful wait.

<!-- FNXC:i18nParityGate 2026-11-30-21:28 (RUFU-1033):
A package the gate does not name has no blocking test at all, whatever its own suite asserts. `test:gate` runs
engine `test:core`, core `test:pg-gate`, core `test:unit-gate` and the CLI `test:ci-shape`, so an invariant
owned by `@fusion/i18n` — or by any other package — is green-or-red only in the non-blocking push-to-main run,
and a red there does not stop the merge that caused it. Measured on the card that found this: 11 English-only
keys reached main while a blocking review note naming them sat in that card's History line, because a History
line has no gate authority and the code-review gate approved eight minutes later.
The remedy for an invariant that must be blocking is a read-only validator in `test:gate:static`, not a
package test. `scripts/check-i18n-parity-gate.mjs` is the worked example, including the reason it duplicates
`packages/i18n/src/parity.ts` rather than importing it: validators spawn as plain `node scripts/check-<name>.mjs`
with no TypeScript loader, and a duplicated invariant has to be pinned against its original, which
`packages/i18n/src/__tests__/parity-gate-wiring.test.ts` does with shared negative controls.
-->

<!--
FNXC:PgGateLaneRefusal 2026-11-30-23:36 (RUFU-1041):
The gate is the only blocking lane in this repo, so a PG lane that executes nothing and exits 0 made a
green gate claim nothing about the invariants it exists to protect. Measured before the fix: on a host
whose PostgreSQL refuses this process's identity, `pnpm --filter @fusion/core test:pg-gate` printed
`Test Files 3 skipped (3) / Tests 13 skipped (13)` and exited 0, and the root gate reported green.
The static half of this guard already existed (`scripts/lib/engine-gate-policy.mjs` knows the
`empty-gate` kind) but reads only the script TEXT, so it could never see an empty RUN.
-->
**PG lane execution refusal:** `test:pg-gate` runs through `scripts/assert-pg-gate-executed.mjs`, which
launches the same Vitest invocation with `--reporter=json` in addition to the dot reporter, then refuses
(a verdict, never a skip) whenever the lane exits 0 but executed nothing: `executed-none` (zero tests
registered - lane-membership drift), `all-skipped` (every test skipped, including the
`FUSION_PG_TEST_SKIP=1` opt-out, which the wrapper names), `missing-report`, or `unparseable`. A real
Vitest failure is mirrored with its own exit code and no added prose. Every outcome prints exactly one
grep-able line on stdout, `pg-gate execution evidence: lane=test:pg-gate files=<n> total=<n>
executed=<n> skipped=<n> verdict=<verdict>`, because Vitest's own summary for a fully skipped run is
elided under `--silent=passed-only`. Executed count is derived from per-assertion statuses, never from
the file status: an all-skipped file is reported `status: "passed"` by the JSON reporter. The shared
evaluator is `scripts/lib/vitest-execution-report.mjs`, which also backs `assert-engine-slow-nonempty.mjs`,
so one measurement serves both guards. `packages/cli/src/__tests__/ci-workflow.test.ts` pins the wiring
*and* drives the committed all-skipped artifact (`scripts/__tests__/fixtures/
pg-gate-report-all-skipped.json`) through the real wrapper, so un-guarding the lane fails CI-shape.

<!-- FNXC:SkillCatalogDrift 2026-09-22-15:34: RUFU-265 moves generated skill-doc enforcement onto the gate. `packages/cli/skill/fusion/SKILL.md`, `references/extension-tools.md`, and the `fusion-capabilities.md` tool table are generator output from the canonical pi-extension registrations, and the ONLY regeneration path is `pnpm sync:fusion-skill` (== `node scripts/sync-fusion-skill-tools.mjs`). Drift is measured by `pnpm sync:fusion-skill:check` and enforced by the blocking `check-fusion-skill-sync` gate validator. `packages/cli` no longer has a `prebuild` that writes these tracked files: a build that rewrites a tracked doc both dirties the working tree and — because the Gate job builds before it checks anything — makes the drift check structurally unable to fail on committed content. Generation stays an explicit author action; the check is the enforcement point. -->
**Generated skill docs:** edit the tool registrations, then run `pnpm sync:fusion-skill`; never hand-edit inside the `BEGIN`/`END` marker blocks. `pnpm sync:fusion-skill:check` reports per-artifact drift, and `scripts/check-fusion-skill-sync.mjs` runs that same check as a blocking gate validator, so a stale committed catalog fails CI on a clean tree before any build can overwrite it. `pnpm build` writes no tracked docs. The validator is deliberately absent from `pretest`, where the cache-gated call sites (`scripts/test-changed.mjs`, `scripts/ci-test-shard.mjs`) already run the check.

<!-- FNXC:MergeGatePerformance 2026-08-16-10:41: FN-9122 confirmed engine-core retains 21 files, fork worker budgeting, parallelism, bundle rebuild, and transform caching. This is never a test-result cache: every assertion and mock boundary remains evaluated for each invocation. -->
**FN-8783 warm result:** The paired W32 protocol recorded in task document `FN-8783/docs` measured the complete-gate median at **15.4s baseline** and **10.2s candidate** across five serialized AB/BA pairs on the same macOS arm64 host (Node 26.3.0, pnpm 10.33.0, identical lockfile). The final engine-core transform-cache profile used one priming run (6.3s), then five warm runs (**5.1, 5.2, 5.1, 5.0, 5.2s; median 5.1s**) versus the pre-cache 6.2s focused engine-core result. The residual full-gate critical path is the unchanged concurrent engine/PG/unit/CI-shape work; task evidence records commands, SHAs, preparation, raw timing order, and coverage counts.

**FN-9122 W33 re-measure:** the reported 14.0s weekly row did not reproduce. After a build preflight and priming pass, three serialized warm `pnpm test:gate` samples measured **9.5s, 9.3s, and 9.9s** (median **9.5s**); post-ledger-repair samples measured **10.1s, 9.5s, and 9.0s** (median **9.5s**). A cold-cache sample was 10.9s. Static fan-out was 2.0s, engine-core 5.3s, PG gate 3.5s, unit gate 5.5s, and CI-shape 0.7s, so no gate-only seam explained a three-second increase. Treat an isolated weekly spike as a diagnosis trigger: retain raw samples and only change the gate after at least three warm samples have median above 11.0s. See [the W33 gate investigation](solutions/developer-experience/merge-gate-w33-walltime-regression.md).

<!-- FNXC:PgGateRootTopology 2026-10-18-00:35: FN-9563 requires diagnosis to execute the real concurrent root gate and to retain observer evidence that global template readiness precedes both transactional canary bodies. -->
**PostgreSQL and unit gate policy:** `packages/core`'s `test:pg-gate` intentionally runs `handoff-to-review-atomicity.pg.test.ts`, `task-lifecycle-e2e.pg.test.ts`, and (since RUFU-1227) `tasks-list-read-index-anchor.pg.test.ts`, preserving atomic-handoff, lifecycle, and migration-0098 absent-anchor real-backend canaries. The canary paths stay visible as argv tokens of the script text - the wrapper receives them as arguments rather than owning them - because `scripts/__tests__/engine-vitest-gate-policy.test.mjs`, `scripts/test-pg-gate-root-topology.mjs`, and the root `test:gate` literal all parse that text. `sync-workflow-ir-is-always-default.pg.test.ts` was evicted under the merge-gate flake rule; its coverage remains in the non-blocking core suite (see the [observed suite-only flakes register](solutions/test-failures/suite-only-flakes-observed-register.md#6-sync-workflow-ir-default-canary-setup-hook)). `test:unit-gate` runs `task-merge.test.ts`, `legacy-adoption.test.ts`, `no-hardcoded-lifecycle-columns.test.ts`, and `sync-workflow-ir-callsite-allowlist.test.ts`. Every other former PG gate member remains enabled and discovered by the non-blocking command `pnpm --filter @fusion/core test` (default config: `src/**/*.test.ts`, no PG quarantine exclusions). `pnpm test:pg-gate-root-topology -- --evidence <absolute-path>` runs the exact root gate with the default-off observer enabled and fails unless preflight precedes setup and real test bodies for both canaries without a boundary breach. `scripts/__tests__/engine-vitest-gate-policy.test.mjs` checks its named PG and unit files as SUBSET policy invariants (adding a member never reddens the guard; dropping a named one does), plus all waits, CI-shape ordering, and every engine/static member. The wide `schema-applier.test.ts` file (92 pg cases) deliberately stays OFF this lane: it is a broad matrix over the whole applier, not a narrow real-backend canary, so it runs in the non-blocking core suite instead; the single blocking invariant it would need to protect (the 0098 absent-anchor deferral) is carried by the dedicated `tasks-list-read-index-anchor.pg.test.ts` canary above, per the [absent-anchor doc](solutions/database-issues/drift-probe-must-not-name-an-absent-relation.md).

<!-- FNXC:PgTestBootstrap 2026-08-16-18:59: PostgreSQL integration fixtures must use pg-test-harness bootstrap primitives so reachability, bounded maintenance DDL, and forced cleanup do not drift between files under forked loaded runs. Select createEmptyPgTestDatabase when the test proves first application/upgrades; use a baselined clone only when the schema-present state itself is the contract. -->
**PostgreSQL fixture bootstrap:** Do not hand-roll per-file `CREATE DATABASE` or drop helpers. Use `createEmptyPgTestDatabase` for migration-application and upgrade contracts, and `createBaselinedPgTestDatabase` only when an already-applied schema is the intended fixture state. Both keep database lifecycle and cleanup behavior aligned with the shared harness. Engine reliability fixtures follow the same bounded maintenance-connection and forced-cleanup contract; see [the reliability helper DDL audit](solutions/test-failures/postgres-reliability-helper-ddl-audit.md).

### PostgreSQL connection-budget experiment

FN-9131 retains `pg-connection-budget.ts` as a tested cluster-shared advisory-lock primitive, but it is deliberately **not wired into the shared harness**. The experiment charges a backend slot at the pool ceiling (runtime + dedicated migration + admin), partitions fixed lease/work bands, derives a conservative degraded floor, and records bootstrap/admission counters (`bootstrapRetries`, `bootstrapTokenWaits`, `bootstrapTokenReclaims`, `deburstDelayMs`, `floorAdmissionWaits`, `maxFloorWaitMs`, `lazyAdmissions`, `concurrencyRejections`, and `degradedCount`). A non-zero degradation count invalidates a capacity measurement.

The initial harness wiring made a 27-worker PostgreSQL directory run worse, even after registry contention was changed from bounded rejection to queueing. Do not restore the wiring, alter test timeouts, add retries, or cap workers as a workaround. FN-9139 owns selecting a per-worker lifecycle point that is inert for non-PostgreSQL lanes and can charge admission wait outside individual test budgets. See [the terminal-negative record](solutions/test-failures/pg-harness-connection-budget.md).

### Local PostgreSQL test server provisioning

<!-- FNXC:PgTestProvisioning 2026-08-22-17:08: FN-152 makes a durable local PostgreSQL test server opt-in because a postmaster derives `$libdir` from its executable and cannot survive deletion of an in-worktree payload. -->

Use `pnpm pg:test:up`, `pnpm pg:test:status`, and `pnpm pg:test:down`; forward flags as `pnpm pg:test:up -- --replace` and `pnpm pg:test:down -- --purge`. The script stages the pinned embedded PostgreSQL binaries under `~/.fusion/pg-test-server` (or `FUSION_PG_TEST_SERVER_HOME`) and never starts a relative or worktree-native executable. `dynamic_library_path` cannot repair `$libdir/plpgsql` because PostgreSQL resolves that path from its executable.

<!-- FNXC:PgTestReservedPorts 2026-12-09-23:00 (RUFU-848): the default port and the reserved set are code-owned policy; document what the refusal enforces so operators do not have to read the script. -->
**The default provisioning port is `25432`, and ports `4040` and `5432` are reserved.** `pg:test:up` resolves to `postgresql://localhost:25432` unless `FUSION_PG_TEST_URL_BASE` (or `--port`) says otherwise. `4040` belongs to the Fusion dashboard and `5432` is the global PostgreSQL default port that other projects on the same host keep their own databases on; `pg:test:up` refuses to provision on either, loudly, naming the reservation and printing the remediation (`pnpm pg:test:up -- --port 25432`, then `export FUSION_PG_TEST_URL_BASE=postgresql://localhost:25432`). There is no alternate-port retry and no silent fallback. `FUSION_RESERVED_PORTS` only **adds** to the reserved set — it never removes `4040` or `5432`. `pg:test:status` and `pg:test:down` are exempt from the reservation (CI's read-only prerequisite and stopping a legacy script-owned cluster on a now-reserved port must keep working). The same default port is shared by the provisioning script, the test harness (`DEFAULT_PG_TEST_URL_BASE` in `packages/core/src/__test-utils__/pg-test-defaults.ts`), and every test that derives its own `FUSION_PG_TEST_URL_BASE` fallback; a drift guard in `scripts/__tests__/pg-test-server.test.mjs` fails the build if any fallback expression resolves to `5432` again.

On Darwin, `pnpm pg:test:status` is supported for a manually provisioned local target and performs only target resolution plus read-only health probes. It cannot start, stop, replace, repair, clean, create roles, or create databases. `pnpm pg:test:up` and `pnpm pg:test:down` remain explicitly refused on Darwin; configure `FUSION_PG_TEST_URL_BASE` for the local server you operate yourself.

<!-- FNXC:PgTestProvisioning 2026-11-24-17:27: RUFU-929 - the shared-postmaster constraint is what forced a shutdown invariant's tests to be fixtures-plus-read-only rather than a live shutdown leg. -->

**One cluster serves the whole PG lane, so a shutdown is never a test subject.** `scripts/pg-test-server.mjs`
provisions one postmaster per version-platform-arch-port under `FUSION_PG_TEST_SERVER_HOME`, and
`packages/core/src/__test-utils__/pg-test-harness.ts` isolates tests by `CREATE DATABASE ... TEMPLATE` /
`DROP DATABASE ... WITH (FORCE)` over `uniqueDbName` — per database, never per postmaster. Consequences for any
test that reads server state: assert **presence and lower bounds** against `pg_stat_activity` (it reports every
concurrent worker's backends too), never an exact cluster census; and never issue `pg_ctl`, an OS signal, a
restart, or `pg_terminate_backend` at that postmaster. A shutdown leg would raise the same SQLSTATE `57P03`
refusal at every concurrent test and, the moment its held backend released, complete the shutdown and take the
rest of the lane down. Where a refusal *class* is the subject — e.g. distinguishing `the database system is
shutting down` from `... is starting up`, which share `57P03` — prove it from synthesized error objects and keep
the real-server leg read-only over `pg_stat_activity` plus the test's own sessions. Exercise shutdown modes
against an injected recording seam instead. See
[the shared-cluster smart-shutdown case record](solutions/reliability/embedded-postgres-shared-cluster-smart-shutdown-wedge.md#verification-constraints-this-fix-had-to-respect).

The configured identity follows `postgres@3.4.9`: role is URL username, then `PGUSERNAME`, `PGUSER`, and the OS user; password is URL password then `PGPASSWORD`; database is URL path, then `PGDATABASE`, then the role name. A role-only repair therefore still fails when its role-named database is absent. The readiness gate runs configured login, PL/pgSQL, maintenance, and admin-DDL probes. A bare or CI-shaped probe is diagnostic-only unless its independently resolved role/database is one the script provisions; no harness connect dials a path-less base URL.

<!-- FNXC:PgTestProbe 2026-11-09-10:03: RUFU-517 - a TCP-only probe classified a credential-refusing foreign server on the default port as available, so three pgDescribe files crashed mid-run instead of skipping. -->

The `pgDescribe` auto-skip decides on wire evidence, not on a socket. `packages/core/src/__test-utils__/pg-startup-probe.ts` sends a real `StartupMessage` and reads the server's first reply, and it downgrades availability **only** on positive proof of refusal: `AuthenticationOk` means the URL works; a `SASL`/`MD5`/`cleartext` request arriving on a URL that carries no password, or an `ErrorResponse`, means this process can never connect. Everything indeterminate — timeout, EOF, a non-PostgreSQL listener, and **any** reply to a URL that does carry a password (CI's shape, whose SCRAM exchange the probe does not negotiate) — keeps the plain TCP verdict, so the probe can never newly silence a suite that previously ran. A proven refusal also warns once per process naming host, port and role (never a password) with the `FUSION_PG_TEST_URL_BASE` remedy, because an invisible skip is what made the workspace land/finalize files read as product defects while a foreign container squatted `localhost:5432`.

<!--
FNXC:PgGateLaneRefusal 2026-11-30-23:36 (RUFU-1041):
The probe's verdict used to answer a second question it was never built for: whether skipping is FREE.
It is free only where the same coverage exists in another lane, and `test:pg-gate` is the sole carrier of
the transactional-handoff and task-lifecycle invariants, so the one boolean turned a missing execution
into a green gate. The disposition moved to `packages/core/src/__test-utils__/pg-lane-disposition.ts`,
which takes the lane marker as an input instead of guessing it from availability.
-->
**The auto-skip is two-tier, not one rule.** `resolvePgLaneDisposition` returns `run`, `skip`, or `refuse`
and a reason code from a closed set (`usable`, `explicit-skip`, `url-unset`, `probe-refused`,
`probe-unreachable`). Non-blocking lanes are unchanged: an unusable target yields `skip`, so a machine
without a server never turns an ordinary suite red. `pgDescribe` is therefore still only ever
`vitestDescribe` or `vitestDescribe.skip` - never a custom function - because a zero-registered file fails
loudly and `pgDescribe.skipIf` has to keep existing. The blocking carrier lane is marked by
`FUSION_PG_GATE_REQUIRE_EXECUTION=1`, which only `scripts/assert-pg-gate-executed.mjs` writes: there the
same refusal means `refuse`, i.e. the suites are registered normally and fail at their own first real
connection, and the harness prints `PG_GATE_LANE_REFUSED reason=<code>` naming endpoint, role, the
no-password cause and the remedy. `FUSION_PG_TEST_SKIP=1` remains the one skip a carrier lane may take -
it is a refusal to touch databases at all, and running DDL anyway would disobey the flag - so the harness
prints `PG_GATE_LANE_SKIP_REQUESTED_IN_BLOCKING_LANE` and the wrapper turns the resulting all-skipped
report into a refusal naming the flag. `PG_AVAILABLE` keeps meaning exactly "this process can connect":
`vitest-teardown.ts`'s golden-template preflight and `__pgTestDdlAdmission` provision DDL on it, and an
unusable target must never make them try. Measured: refused target → `reason=probe-refused`, lane exits
1; `FUSION_PG_TEST_URL_BASE` at an authenticating server → `Tests 13 passed (13)`, exit 0; the same file
run ad-hoc without the marker → still skips, exit 0.

<!-- FNXC:PgCredentialRefusal 2026-11-18-05:40: RUFU-724 - since FN-9563's golden-template prebuild a credential refusal can no longer stay an opaque 28P01 stack; it is named at the raising seam. -->

A refusal the probe cannot pre-prove still fails closed, and it is named at the raising seam. The probe skips only a provably-refused **passwordless** URL; any credential refusal that actually surfaces as a driver error - SQLSTATE class 28: `28P01` invalid_password (password authentication failed, no password supplied), or `28000` whose own message is the password/authorization refusal - is decorated by `packages/core/src/__test-utils__/pg-provisioning-diagnostics.ts` with the class, the refused login role resolved by the same precedence above, and both sanctioned remedies: start the sanctioned local test server (`pnpm pg:test:up`, inspect with `pnpm pg:test:status`, stop with `pnpm pg:test:down`), or point the harness at a credential-bearing target by exporting `FUSION_PG_TEST_URL_BASE` naming a user and supplying its secret via `PGPASSWORD` or URL userinfo. The decorated message never echoes a password or URL userinfo secret. This is above all the **credential-bearing** shape (a URL whose username carries a password stays probe-indeterminate, so a wrong secret reaches the harness and fails the lane loudly - never a silent skip). A reachable-but-refusing server therefore ends in exactly two states: documented skip-with-warning (passwordless URL) or fail-closed with the named remediation (credential-bearing URL). CI satisfies the prerequisite through the merge gate's own wiring: the `gate` job of `.github/workflows/pr-checks.yml` provisions a `postgres:15` service container and sets job-level `FUSION_PG_TEST_URL_BASE` plus `PGPASSWORD`; `packages/cli/src/__tests__/ci-workflow.test.ts` pins that service and credential environment so dropping or renaming it fails CI instead of 28P01-ing every CI-replicating dev box.

`FUSION_PG_TEST_URL_BASE` is shared by `up`, `status`, and `down`; export the same non-default URL for all three. A path-bearing URL is provisionable but reports `harness-url-concat`, since `${PG_TEST_URL_BASE}/${dbName}` corrupts the 24 harness URL constructions. The script refuses URL/`--port` conflicts and `PGHOST`/`PGPORT` endpoint divergence. It reuses healthy servers, never mutates a foreign server's roles or databases, and requires a proven data-directory/PID ownership chain before `--replace` can stop a broken PostgreSQL server. `pg_ctl` daemonizes the postmaster, avoiding detached process spawning. A skipped `pgDescribe` block is not PostgreSQL verification evidence.

### PostgreSQL setup-boundary participation and measurement

<!-- FNXC:PgTestPreAdmission 2026-08-17-03:20: FN-9139 requires the shared Vitest setup path to remain connectionless for every non-PostgreSQL lane. Participation is an explicit environment signal, rather than a reachability probe, because importing the harness itself performs a TCP probe. -->

`FUSION_PG_TEST_SETUP_PARTICIPANT=1` is the only opt-in for a PostgreSQL setup participant. It is intentionally accepted from a bare exported environment variable as well as the dedicated PostgreSQL configuration, so an ad-hoc directory reproduction has the same participation semantics. Any absent, malformed, empty, whitespace, or `0` value is non-participating; `FUSION_PG_TEST_SKIP=1` overrides participation. Setup work on the shared file must leave non-participating lanes with no PostgreSQL import, socket, filesystem token, or environment mutation.

`FUSION_PG_TEST_PREADMISSION_PROBE=1` is reserved for a default-off, observation-only measurement probe and is consulted only by a participating lane. A boundary probe must publish no token, lease, registry, singleton, or environment value that the harness can consume: coupling it would be an unmeasured admission rewiring, not a boundary experiment. `FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS=1` enables the existing JSONL measurement channel in both arms.

Use `scripts/pg-setup-boundary-probe.mjs` to survey setup boundaries before changing a shared setup hook. Its temporary, connectionless fixture uses a falsifying four-arm budget matrix: only a duration-verified `both-small` pass proves off-budget work; a reference-only pass is `completed-within-budget`. Every cell is repeated, calibration controls must pass, and unclassified, timed-out, flapping, or indeterminate data is `insufficient-data`. The ledger compares monotonic clocks only within a process and requires an epoch separation margin across processes. See [the recorded ownership survey](solutions/test-failures/vitest-setup-boundary-timeout-ownership.md). The campaign driver is executed only by a successor after that prerequisite is established; its pure unit suite is always safe to run. The loaded campaign is driven only by `scripts/pg-preadmission-campaign.mjs`, which alternates control and candidate arms, samples one shell's diagnostics, and enforces a five-minute run limit and sixty-minute campaign limit. Collect at least five valid runs per arm. The candidate is affordable only when its median wall time is no worse than the control maximum, its maximum failed-file count is no worse than control, its peak backend footprint is at most one above control, and it records no probe degradation. Fewer than five valid samples, invalid candidate probe records, a capped campaign, or an unavailable environment is deterministically `insufficient-data`, not a reason to tune timeouts or repeat unfavorable results.

<!-- FNXC:PgGateSetupEvidence 2026-10-18-00:25: FN-9563 requires root-gate diagnosis to retain phase evidence without changing hook budgets or treating one passing run as a reliability claim. -->
For an incident reproduction, run the concurrent root topology with `FUSION_PG_TEST_TIMEOUT_BOUNDARY_OBSERVER=1` and set `FUSION_PG_TEST_TIMEOUT_BOUNDARY_OBSERVER_LOG` to a task attachment path outside `/tmp`. Preserve the JSONL after a controlled cold and warm root-gate run, then inspect `template.ensure-golden`, `template.ensure-schema`, `database.clone`, `connections.create`, and `store.init` terminal, breach, and watchdog rows by worker and test file. The participating global setup builds the marker-backed golden template before Vitest forks start; the two PG gate canaries assert that readiness before their real shared-store setup, while ordinary PG discovery still covers on-demand cold construction. <!-- FNXC:PgCredentialRefusal 2026-11-18-05:40: RUFU-724 - name the credential as a hard prerequisite of the prebuild. --> Because that prebuild connects for real, a usable credential is a **hard prerequisite** of it, not merely of test execution: when the refusal raises, the participating preflight rethrows the decorated class-28 error to global setup (pin: `packages/core/src/__tests__/pg-setup-participation.test.ts`) and the lane fails with the remediation named in "Local PostgreSQL test server provisioning" above. Full identity and admin-DDL readiness is probed by `pnpm pg:test:status`/`up`; the harness availability gate itself only checks reachability plus positive refusal evidence. A no-breach sample proves only that the observed run stayed within the inherited 15-second budget; it does not authorize timeout changes, retries, canary removal, or a speculative harness rewrite. The golden-template lifecycle retains advisory-lock readiness and bounded, fail-closed orphan cleanup; investigate a new breach at the recorded phase before changing it.

<!-- FNXC:EngineTests 2026-07-08-03:00: FN-7667 decouples the engine-core gate's module graph from full-barrel growth so new feature modules don't silently inflate every gate fork's transform/import cost. -->
**Gate-safe `@fusion/core` barrel:** the `engine-core` project resolves `@fusion/core` to `packages/core/src/index.gate.ts` (a project-scoped `resolve.alias`, not the root map), not the full `packages/core/src/index.ts` barrel. `index.gate.ts` is a byte-for-byte copy of the full barrel minus the `export ... from` statements for modules added to the barrel after the last re-audit baseline — i.e. it re-exports everything the full barrel does except genuinely new, gate-irrelevant feature modules (diffed against the prior baseline commit's barrel, not hand-picked from what gate *test* files import — production modules under test pull in far more of the barrel transitively than their own imports suggest). `engine-default`/`engine-reliability`/`engine-slow` are unaffected and keep resolving the full barrel. `@fusion/engine` is untouched (no gate file imports it). When adding a new barrel module that no gate test needs, mirror the exclusion in `index.gate.ts` rather than letting gate wall-time grow — see the FNXC comment at the top of `index.gate.ts` and `packages/engine/vitest.config.ts`'s `engine-core` project for the audit procedure.

A missing gate-barrel symbol is not always a loud failure. When a gate file *calls* an export the barrel lacks, the lane dies with `… is not a function`. When it only uses the export to **build fixtures**, both sides of the comparison can come out `undefined` and the assertions pass for the wrong reason: measured 2026-10-19 (RUFU-369), `review-lane-dispatch-sweep.test.ts` built `workflowStepId: CODE_REVIEW_GROUP_ID`, which resolved to `undefined` under `engine-core`, so its verdict assertions were matching `undefined === undefined` until the module-side constant became real and seven gate tests went red. Barrel a symbol the moment a gate-listed file names it, fixture-only or not.

<!-- FNXC:GateBarrelImportReachability 2026-12-03-22:27 (RUFU-1139):
A family-registry guard closes one gap at a time and leaves every unregistered family unwatched, which is how
RUFU-369's constant stayed invisible after RUFU-453's audit helper had already been fixed. The paragraph below
records the second guard, the one that asks what the lane actually imports instead of what a family list happens
to name. -->

A barrel gap has a second half the parity guard cannot see, because a registry of module families is only as wide as its registered families: `packages/core/src/__tests__/gate-barrel-run-audit-parity.test.ts` stays in force for `./run-audit/*` and the claim-liveness module and for nothing else, so un-mirroring `CODE_REVIEW_GROUP_ID` leaves it green. `packages/core/src/__tests__/gate-barrel-import-reachability.test.ts` guards the wider and actually true invariant — **reachability of what the gate lane imports**. It derives that surface from the gate's own membership authority, reading the `engine-core` `include` array through `extractTestProjectInclude` (`scripts/lib/vitest-config-parse.mjs`) rather than copying the file list, and asserts every VALUE binding those files ask `@fusion/core` for is a key of the real `index.gate.ts` namespace, naming the importing file and the symbol when it is not. Two measurements fix that shape: `buildBootstrapPrompt`, imported as a value by `scheduler-workflow-cutover.test.ts`, reaches the barrel only through a wildcard re-export, so the oracle must be the live namespace and never a scan of named export lists; and only key presence is asserted, because reading a namespace value across a module cycle is how a deterministic structural guard becomes a flake. Type-only imports and `@fusion/core/<subpath>` specifiers are recorded but never asserted — the first is erased before the lane resolves anything, the second is alias-resolved to source ahead of the bare alias, so neither can bind `undefined` in this lane. Every assertion is a floor, never a frozen count (non-empty allow-list, every listed file present on disk, non-empty collected union containing `CODE_REVIEW_GROUP_ID`, each of the four import shapes classified at least once), so an empty scan cannot satisfy it. Its bite is proven rather than assumed: deleting the barrel's `CODE_REVIEW_GROUP_ID` line turns this guard red naming `packages/engine/src/__tests__/review-lane-dispatch-sweep.test.ts` while the parity guard stays green. It is admitted to `test:unit-gate`, so `pnpm test:gate` fails on the PR that un-mirrors an export a gate-listed file names.

<!-- FNXC:EngineTests 2026-07-08-05:30: FN-7669 pre-bundles the gate-safe @fusion/core barrel to attack the FN-7668-identified import-phase-dominated wall-time cost. -->
**Pre-bundled `@fusion/core` gate bundle:** FN-7668 profiled the gate's dominant wall-time cost as vitest/Vite SSR's **import-phase** — each fork worker independently re-resolves+evaluates the barrel closure from scratch with zero cross-fork sharing. `engine-core`'s `@fusion/core` alias now points at a single esbuild-bundled ESM file (`scripts/build-engine-core-gate-bundle.mjs`, entrypoint `packages/core/src/index.gate.ts`, `packages:"external"` so only the first-party closure — 411 inputs in the FN-9122 re-measurement — is inlined) instead of directly at `index.gate.ts`'s source, collapsing those per-fork Vite SSR module-loader round-trips into 1 file load per fork. The bundle is **rebuilt fresh on every gate invocation** via the `engine-core` project's `globalSetup` (the builder's own esbuild dependency graph determines what gets bundled — never a hand-maintained file/symbol list, so there is no drift surface), and lives at `packages/core/.gate-bundle/core.mjs` — a gitignored, non-committed artifact placed as a **sibling of `packages/core/node_modules/`, deliberately not nested inside it**: nesting inside `node_modules` triggers Vite's SSR external-dep heuristic (loads the whole bundle via Node's native loader, bypassing Vite's mock-interception pipeline) and silently defeats `vi.mock` for imports nested inside the bundle (see the FNXC comment in the builder script for the full repro/fix). Measured A/B (5 alternating runs each, FN-7669 task docs): median real wall-time −5.5%, import-phase aggregate −14.0%, transform-phase aggregate −25.9%, with full coverage parity (335/335 gate tests, identical per-file counts) — a modest but real, reproducible, zero-downside win. `@fusion/engine` stays on the full (unbundled) barrel: no gate file imports it directly, so bundling it would be zero-benefit churn against the core↔engine circular-import DI. Bundling the `@fusion/engine` relative-import graph (`merger.ts` et al., the untouched remainder of FN-7668's ~430-file closure) is a natural, larger-payoff follow-up, filed separately.

## Workspace local/remote landing matrix

Workspace landing regressions must use real Git repositories under a non-Git workspace root. Cover a remote-free modified repository (local CAS and durable leases, with no remote Git operation), remote-enabled targets (configured/default remote fences and atomic push), and mixed workspaces where clean acquired peers have no review or landing obligation. The focused local-only regression is:

```bash
pnpm --filter @fusion/engine exec vitest run src/__tests__/workspace-e2e.test.ts --silent=passed-only --reporter=dot
```

Do not replace this with a structural store that omits workspace lease APIs: that shape can hide remote fence and intent behavior.

<!-- FNXC:WorkspaceLandBatchFanout 2026-11-09-18:44: RUFU-517 measured the batch's worker ceiling on a loaded 24-core host. -->

### The workspace land/finalize batch needs a bounded fan-out

The full land/finalize selection (`workspace*`, `zero-commit*`, `merger-merge*`, `confirmed-merge*`, excluding `*.slow.test.ts`) is spawn-bound: every case forks real Git processes and three of the files also drive one shared PostgreSQL server. Its two heaviest cases (`workspace-merger-lease.test.ts > rejects a predecessor's real repo-b push after a successor republished its dispatch fence`, `workspace-e2e.test.ts > workspace local-only PostgreSQL landing`) fit the 30 s ceiling in seconds when alone but exceed it when their own fork fan-out competes with them.

Run the batch with `VITEST_MAX_WORKERS=2` on a host that is already loaded:

```bash
VITEST_MAX_WORKERS=2 pnpm --filter @fusion/engine exec vitest run src/__tests__/workspace-merger.test.ts src/__tests__/workspace-merger-lease.test.ts ... --silent=passed-only --reporter=dot
```

Measured 2026-11-09 on a 24-core host at load average 16-24 with a 1200 % CPU quota: at the CPU-derived default of 6 workers the batch went red in 6 of 7 attempts with `Test timed out in 30000ms` on those two cases, while sibling tests in the same file ran 3.5x-5x their solo duration (the disjoint-sub-repos case: 3.8 s alone, 13.2 s in the batch). Every one of the 5 attempts at `VITEST_MAX_WORKERS=2` passed all 131 tests at the same host load, and the aggregate `tests` cost fell from 566-905 s to 208-360 s while wall time stayed the same or improved (260-276 s). CI is unaffected either way: `computeMaxWorkers()` already resolves 2 workers on a 4-core runner, which is the shape that has been passing.

This is a scheduling bound, not a timeout. The engine `testTimeout` stays 30 000 ms and the appeasement guard still forbids raising it to absorb contention.

## Weekly signal-per-second baseline

Refresh and publish the weekly test velocity baseline with the canonical process in [Weekly test velocity baseline](#weekly-test-velocity-baseline). That workflow measures the merge gate, boot smoke, and changed-only test lanes; appends `scripts/test-velocity-history.json`; and publishes `docs/test-velocity-baseline.md`. Keep the trend flat or net-negative; use its slowest-file and quarantine signals to drive FN-5048 rewrites and deletion-ratchet reviews instead of adding low-signal coverage. A single boot-smoke spike is not regression evidence: follow the [FN-9105 controlled five-sample protocol](solutions/developer-experience/boot-smoke-w33-walltime-anomaly.md), with `BOOT_SMOKE_TIMINGS=1` and a median compared to 20,500 ms, before attributing or changing the boot path.

**The gate's blind spot, stated honestly:** typecheck + build + boot smoke + curated suite does not run the union suite a merge creates. Logic regressions outside the curated set land non-blocking by design — that is the accepted trade: the old broad gate caught no recalled real bugs while consuming ~70% of shipping time in flake triage.

## Required workspace gates

Use the narrowest command that exercises the behavior you changed, then broaden before reporting completion.

```bash
pnpm test              # gate suite + changed-only affected tests (bounded; never full-suite)
pnpm test:gate         # the merge gate: curated engine-core suite + CI-shape test
pnpm smoke:boot        # boot smoke: CLI --help + init marker + real serve /api/health + explicit-port refusal
pnpm smoke:pipeline    # opt-in, non-blocking real Git/PostgreSQL Coding pipeline smoke
pnpm verify:fast       # TEST-FREE: static check:* gates + lifecycle-column ratchet policy step + bootstrap + scoped typecheck/build + CLI build + dist migration-asset contract + built-artifact check + boot smoke
pnpm test:full         # full workspace suite — explicit opt-in only
pnpm lint              # lint all packages
pnpm build             # build workspace packages (excludes desktop/mobile; skips a package only when its git-backed content hash matches the cache AND every required dist output exists)
pnpm verify:build-output # prove the dist on disk is the artifact its build claims (never rebuilds; see § A built artifact is proven)
pnpm verify:workspace  # deep opt-in verification: lint -> test:full -> build (NOT the merge gate)
```

**Boot smoke also proves the port promise (RUFU-1166).** After `/api/health` answers on its ephemeral port,
`scripts/boot-smoke.mjs` spawns a second `fn serve --port <that port>` and requires exit `87` with the
refusal naming the port, and it fails if the output ever contains rebound wording (`using port N instead`,
`switched to port N`). That is the symptom-level assertion for a defect that used to look like a successful
boot: a refused explicit port rebound to `server.listen(0)`, kept serving on a random port, and started a
second set of engine lanes against the same database. The refused process exits before it opens a store, so
the phase costs one CLI startup rather than a boot, and the port it tests is the ephemeral port the attempt
already requested from the OS — the guard never binds or touches the reserved operator port. The phase list is
`createBootSmokePhasePlan`, and `scripts/__tests__/boot-smoke.test.mjs` pins the assertion names, so a new
boot assertion belongs in both places. The unit-level tables live in
`packages/cli/src/commands/__tests__/port-request.test.ts` (precedence, refusal, `--port 0`, prompt),
`packages/cli/src/commands/__tests__/port-holder.test.ts` (the `ss`/`lsof`/`netstat`+`tasklist` parsers and
the honest `null` when no tool answers), and `packages/engine/src/project/__tests__/database-engine-claim.test.ts`
(the claim's decision table over an injected lease backend, including the refuse-open shapes).


### Normal-test pre-gate diagnostics

`pnpm test` retains its normal merge-gate behavior when no changes are detected; `pnpm test:full` remains the only explicit full-suite request. Before it starts a gate or affected-package child, the runner prints structured `[test-changed] stage=<name> status=start|finish|failure elapsedMs=<n>` diagnostics for skill validation, test-artifact preparation, isolated-HOME creation, the isolation before-check, child watchdog launch, cleanup, pruning, and the isolation after-check.

The isolation checker is run as a watched child for its before and after passes. Each pass has a 30-second fail-closed pre-gate budget: a stalled snapshot exits nonzero with its named stage rather than leaving the command silent, and it never bypasses the baseline, leak check, protected repository/HOME `.fusion` mutation check, or after-check recovery sequence. The direct `pnpm test:check-isolation` and explicit `pnpm test:isolated` wrappers retain their existing contracts.

<!-- FNXC:TestInfrastructure 2026-12-17-20:32 (RUFU-1234): the signature walk is bounded and pruned so its cost is proportional to Fusion-managed state, not to the surviving worktree fleet, and any partial coverage is announced instead of implied by a green line. -->
The signature walk behind those passes is **bounded and pruned** (RUFU-1234). It skips a named, closed allowlist of dependency/build-output directory basenames - `node_modules`, `.pnpm`, `.pnpm-store`, `dist`, `build`, `target`, `.turbo`, `.cache`, `.next`, `.venv`, `venv`, `__pycache__` - which are neither recorded nor descended into, so a long-lived host whose `.fusion` carries thousands of surviving card worktrees (each with its own installed-package copies) no longer spends the 30-second budget counting third-party package copies. The exclusion is an allowlist of names, never a negation or a path glob, and Fusion-managed basenames (`worktrees`, `recovery`, `tasks`, `agent-memory`, `logs`, `scratch`, `memory`) can never enter it; shrinking or rewidening that list narrows detection and is a code-review-worthy change. Each protected root (`<cwd>/.fusion`, `$HOME/.fusion`) is walked deterministically (sorted entries, symlinks recorded but never followed, no per-entry `statSync`) under two bounds: an entry cap (100,000 recorded entries per root per pass) and a wall-clock budget (2 s per root per pass), keeping the worst-case pass (5 samples x 2 roots x 2 s + sleep windows) under `PRE_GATE_STAGE_BUDGET_MS`. Every root reports its own walk state - `complete`, `truncated-entries`, `truncated-time`, or `missing` - on an `[test-isolation] INFO: protected root ...` line, and a truncated walk prints `[test-isolation] WARN: signature walk truncated in <dir> (reason=maxEntries|timeBudget, ...) - detection covers the walked prefix only` so a partial pass can never read as a clean one. A truncated sample pair is never evidence of stability: comparisons that cannot be completed are announced (`live .fusion comparison is partial`) and bias the guard toward reporting, never toward skipping. The baseline payload is policy-versioned (`policy: "bounded-prune-v1"`); a baseline recorded under a different (or missing) policy skips the protected-root comparison with a named warning while the temp-leak half still runs, and `--before-fast` falls back to the full probe rather than reuse an unbounded walk's classification. The test-only overrides `FUSION_TEST_ISOLATION_MAX_ENTRIES` and `FUSION_TEST_ISOLATION_WALK_BUDGET_MS` may only **lower** a bound; oversized or unparseable values are ignored with a warning, because a budget-raisement vector is the appeasement pattern this policy exists to remove.

<!-- FNXC:TestInfrastructure 2026-12-13-05:50 (RUFU-991): the pre-gate stages are two cost classes and must not share one bound. Cold-worktree measurements are recorded in the scripts/test-changed.mjs FNXC block for ARTIFACT_PREPARATION_BUDGET_PER_PACKAGE_MS. -->
The pre-gate stages split into two cost classes (RUFU-991). **Validation-shaped stages** - skill-doc validation, the isolation before/after snapshots, and isolated-HOME creation - keep the tight 30-second fail-closed budget (`PRE_GATE_STAGE_BUDGET_MS`), so a genuinely stuck fast check is still caught immediately. The **workspace-dist preparation stage** (`test-artifact-preparation`, which spawns `scripts/ensure-test-artifacts.mjs` and may rebuild every package in `REQUIRED_BUILD_PACKAGES`) is build-shaped: a cold worktree needs minutes, not seconds. It carries its own budget derived per registered build package (`ARTIFACT_PREPARATION_BUDGET_PER_PACKAGE_MS`, currently 20 s/package), clamped monotonically between a floor at the fast bound (never tighter than the shared value) and `ARTIFACT_PREPARATION_BUDGET_CEILING_MS` (480 s, always below the engine's 15-minute `VERIFICATION_TIMEOUT_WORKSPACE_MS` workspace verification kill, so a healthy cold build reports its own diagnostics instead of being SIGKILLed and restarted). A warm worktree returns in milliseconds because preparation short-circuits when all dist artifacts exist and are fresh, so the larger bound costs nothing. If the preparation budget is exhausted, the run reports it as the bootstrap failure it is - the stderr sentence names the `test-artifact-preparation` stage and that the workspace dist artifacts still needed building, plus the remedy commands (`pnpm build` / `node scripts/ensure-test-artifacts.mjs`) - and the exit code is preserved, so pnpm's `ELIFECYCLE` follows a diagnosis instead of replacing one. `FUSION_TEST_ARTIFACT_PREPARATION_BUDGET_MS` is a **test-only** narrowing knob: it may only shrink the derived budget (used to bound the stage deterministically in tests) and is ignored for absent, unparseable, non-positive, or oversized input; it can never widen a bound.

<!-- FNXC:TestInfrastructure 2026-06-25-00:00: verify:fast is the opt-in test-free verification path. docs/testing.md observes the broad test gate caught no recalled real bugs while consuming ~70% of shipping time in flake triage; typecheck+build+boot-smoke gives deterministic, flake-free signal without running tests. It changes no default — pnpm test, the merge gate, and CI are untouched; the full suite stays available and runs non-blocking. -->
<!-- FNXC:TestInfrastructure 2026-06-26-00:49: verify:fast must bootstrap missing workspace dist artifacts and build @runfusion/fusion even when the CLI package is not in the changed-package set because package builds and the boot smoke invoke source-checkout wrappers that require dist outputs in fresh worktrees. -->
<!-- FNXC:TestInfrastructure 2026-07-22-12:00: Cheap deterministic policy gates must fail before verify:fast's expensive work. Read canonical package.json pretest commands and invoke their validator entry points directly so test-free verification and the merge gate cannot drift. -->
<!-- FNXC:SchemaAssetPairing 2026-11-17-16:28 (RUFU-548): the pipeline gained the built-artifact migration-asset contract AFTER every build and BEFORE boot smoke, because its subject is exactly what the builds emitted. It is deliberately NOT one of the pretest validators below: those also run in fresh worktrees whose dist is absent, where a built-artifact check would be vacuous. -->
`pnpm verify:fast` (`scripts/verify-fast.mjs`) is the recommended **test-free verification** command. It first runs the canonical, read-only static validators from root `pretest`:

<!-- pretest-validators:start -->
- `check-no-nohup`
- `check-no-cwd-relative-dashboard-test-reads`
- `check-no-kill-4040`
- `check-no-getdatabase`
- `check-prerebase-inert`
- `check-capacity-pool-id`
- `check-cli-runtime-routing`
- `check-no-node-only-core-imports-in-dashboard`
- `check-pi-versions-pinned`
- `check-workspace-package-graph`
- `check-lockfile-importers`
- `check-no-test-timeout-appeasement`
- `check-no-comment-assertions-in-tests`
- `check-changeset-format`
- `check-pre-json-anchor`
- `check-routes-modular`
- `check-runtime-skill-loader-drift`
<!-- FNXC:TestInfrastructure 2026-10-08-05:06 (RUFU-324): the two entries below were missing from this anchor block and from the verify-fast mirror while already present in the production chains, which left `verify-fast.test.mjs` red at base 89c2b53510. Repaired together with the RUFU-324 addition so this order-sensitive guard reports real divergence again.

FNXC:TestInfrastructure 2026-10-31-22:53 (RUFU-330 merge): RUFU-330 restored this same `check-changeset-migration-references` entry from its own base, where `check-nonlatin-tracked-text` had not landed yet. The two repairs are the same content, so the merge keeps this superset — both entries, in canonical pretest order — rather than the branch's one-entry block. -->
- `check-changeset-migration-references`
- `check-nonlatin-tracked-text`
<!-- FNXC:VitestCollectionScope 2026-11-24-05:05 (RUFU-618): appends the vitest collection-hygiene census. Vitest ignores .gitignore, so a run rooted at the repository collects the whole-repo test copies Fusion keeps under .fusion/worktrees, .fusion/recovery/worktrees, .worktrees and .tmp-* trees — measured 2026-10-10 as one filtered run reporting 23 failures that were every one another card's copy while the real file passed on main. It sits in the blocking pretest chain because its failure mode is an agent quarantining or deleting a GREEN test under the deletion ratchet. -->
- `check-vitest-collection-hygiene`
<!-- FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932): appends the duplicate-object-key guard. An object literal keeps only the LAST declaration of a key, so a test fake that writes one key twice runs the second double while the first reads as configuration - RUFU-522 measured three such keys in `unrun-pre-merge-gate-wedge.test.ts` with 27 of 27 cases green, and no gate noticed either the defect or its repair. ESLint global-ignores `packages/!(dashboard)` test files and every `__tests__` directory on purpose, so `no-dupe-keys` cannot reach the area where the doubles live. Measured in-chain cost: `pnpm test:gate:static` moved from 16.76 s to 18.7 s with this member wired in, and the check prints its own wall clock in its `ok` line so a cost regression is visible in the gate log without anyone re-measuring. It cannot see a key overridden by a later `...CONST` spread, nor numeric or computed keys, nor runtime `Object.assign` merges. -->
- `check-no-duplicate-test-object-keys`
<!-- FNXC:MergeFixtureStoreSurface 2026-11-28-14:40 (RUFU-919): appends the merge-fixture store-surface guard. A hand-rolled fake store handed to `runAiMerge`, `aiMergeTask`, or `new SelfHealingManager` can answer none of the reads those consumers now make, and every layer of the toolchain accepts the hole: `as unknown as TaskStore` erases it from `tsc --noEmit`, ESLint global-ignores these test directories, lint and build never read the literals, and the suite then reports a bare assertion, a `0`, or a swallowed mutation inside the sweep's own `catch` - never the missing method. RUFU-914 paid 4 d 18 h of human time for exactly that shape (a fixture factory frozen before the merge door gained `getStaleReviewCallbackWaiverReceipts`/`getProjectId`), and a later agent misdiagnosed the same silent abort as an external blocker and froze its own card. The guard reads only those three entry points' argument position, walks aliases through the AST, and prints `file:line -> consumer requires <method>`. It prints its own wall clock for the same reason the entry above does: measured 1.5-2.0 s over 258 fixture files and 1314 handoffs, so a cost regression is visible in the gate log. It cannot see a member supplied by a runtime `Object.assign`, a mixin, a Proxy, or a store assembled across module boundaries; those handoffs are reported as suspects and fail the run rather than being guessed safe. -->
- `check-merge-fixture-store-surface`
<!-- FNXC:BearerTokenSink 2026-11-23-11:15 (RUFU-687): appends the bearer-token sink ratchet, the 23rd validator of the canonical pretest chain and the 27th of `test:gate:static`. -->
- `check-bearer-token-sink`
<!-- FNXC:i18nParityGate 2026-11-30-20:39 (RUFU-1033): appends the i18n catalog-parity validator, the 24th of the canonical pretest chain and the 28th of `test:gate:static` (both read back from `readStaticGateChecks()` and root `pretest`, not counted by hand). A card shipped 11 English-only keys into the en app catalog and main has been red on parity ever since: a blocking review note naming all 11 became a History line at 04:36 UTC, the code-review gate answered APPROVE_WITH_NOTES at 04:44:10Z, and the merge ran eight minutes later. The parity test itself cannot prevent that because it is not in the merge gate at all - the gate is lint, typecheck, build and `pnpm test:gate`, and `test:gate` composes the static validators plus engine `test:core`, core `test:pg-gate`, core `test:unit-gate` and the CLI `test:ci-shape`, none of which is `@fusion/i18n`, so those tests run non-blocking on push to main. The validator recomputes the same verdict as `pnpm i18n:status` without importing the TypeScript parity module, because the gate spawns validators as plain `node scripts/check-<name>.mjs` with no loader, and `scripts/__tests__/parity-gate-wiring.test.ts` pins the two implementations against each other plus a shared negative control so they cannot drift apart. Measured cost: 0.4-0.5 s, printed in its own ok line. -->
- `check-i18n-parity-gate`
<!-- FNXC:ToolResultAuthority 2026-12-09-01:05 (RUFU-885): appends the tool-result authority drift ratchet, the 25th validator of the canonical pretest chain and the 30th of `test:gate:static`. The zero-authority tool-result rule has exactly one owner module; RUFU-885 measured that the droid prompt-assembly layer can only carry it as a byte-identical copy - a bare package specifier fails in emitted mode under plain Node (ERR_MODULE_NOT_FOUND), and giving the canonical package a build flips it to build-responsible with 13 of 14 required outputs permanently missing. The ratchet keeps that one-carrier sanction honest in the blocking chains: the moment the two files differ, the rule exists twice and can disagree, and no test lane outside the pi-claude-cli package can see it. -->
- `check-tool-result-authority-drift`
<!-- pretest-validators:end -->

<!-- FNXC:LifecycleCensusLocalLane 2026-12-13-00:34 (RUFU-915): the lifecycle-column ratchet joins verify:fast as ONE read-only policy step AFTER the canonical validators above and BEFORE bootstrap-artifacts. It is deliberately NOT an entry in the anchor block: that block mirrors root `pretest` in exact order (pinned by the docs-mirror guard in scripts/__tests__/verify-fast.test.mjs), and readPretestStaticCheckScripts refuses any pretest entry that is not a plain `node scripts/check-<name>.mjs` command - a `--strict` census there would break verify:fast at module load. Measured cost 7.4 s over 3094 scanned files, overlapping the static-checks parallel batch; the step carries `--strict` only and never a mutation flag. CI keeps both of its existing invocations (PR Checks Lint step, full-suite lifecycle-ratchet-drift job). -->
After the canonical validators, `verify:fast` runs one additional read-only policy step: the strict lifecycle-column census (`node scripts/lifecycle-column-census.mjs --strict`). It localizes the ratchet's discovery on the author's machine - a new lifecycle-column comparison fails this lane before bootstrap, with no CI involved - and it is pinned by a manifest-lockstep test so the lane and the `check:lifecycle-columns` command cannot drift apart.

### Delta-scoped changeset validation at merge time (RUFU-1260)

A delta-scoped changeset validation is composed into merge verification: when a branch diff adds or modifies a root `.changeset/*.md`, `inferDefaultTestCommand` prefixes every return branch with `node scripts/check-changeset-format.mjs --files <paths>` (engine module `merger-workspace-test-commands.ts`, `composeChangesetGuardSegment`). The validator's gate *membership* was never the hole — `check-changeset-format` is a member of `pretest`, `test:gate:static`, `verify:fast`, and CI, and this section adds and removes no member (the anchor block above stays as it was; `verify-fast.test.mjs` pins it against the manifest). The hole was **obligation**: measured on RUFU-1260, the merge lane composes a test-file-narrowed `pnpm --filter <pkg> exec vitest run <files>` command for a code card that also carries a changeset, and a narrowed command never invokes root `pretest` — so commit `97dd507be8` landed a 142-char `summary` that passed every check on its way to `main`, and only the unscoped `pnpm test` fallback (the later-card halt shape) could see it. The guard is **delta-scoped on purpose**: a whole-repo run at land time would refuse every later card for a violation already on `main`, which is the halt this card exists to end; naming only the diff's own changesets charges each card its own violation and never re-charges a base-side one. A legacy freeform entry stays a warning (exit 0) unless `--strict`. This is distinct from the RUFU-1033 i18n repair beside the anchor block: that one added a missing validator to the gate list; here the list was intact and the merge path had no obligation to run any of it.

`scripts/check-tracked-merge-artifacts.mjs` is the blocking guard against tracked merge leftovers: any
tracked path ending in `.orig` or `.rej` (case-insensitive) hard-fails with the `git rm <path>` remedy
printed, and a `git ls-files` read that cannot answer fails closed instead of passing silently. It exists
because the merger's bare `git add -A` staging sites let a sync commit capture stale copies (measured:
`ea1072339c` committed two diverged `.orig` copies of a live dashboard component and its test), and this
repo decides gates from token censuses over tracked files, so a hit inside a dead copy is counted together
with hits in live code. `.gitignore` refuses `*.orig` and `*.rej`, but an ignore rule does not un-track a
path already in the index; this validator is the index-side half. It is a `test:gate:static` member reached
locally through `pnpm test:gate` and in CI through the `gate` job, and it is deliberately ABSENT from
`pretest`, `pretest:full`, and `verify:fast` (following the `check-inert-sync-lane-conversions`
precedent): the census is one cheap `git ls-files` per run, and the leftover class it refuses only becomes
real once a sync or conflict-resolution session is about to merge.

`scripts/check-nonlatin-stored-text-policy.mjs` is the blocking structural guard for the stored-text
charset policy (RUFU-1098). It locks three invariants a prose test cannot hold: `STORED_TEXT_CHARSET_POLICY`
(the Guard Policy Table in `packages/core/src/text-integrity/stored-text-charset.ts`) stays total with
unique ids, an authored non-empty reason per surface, and a mode inside the closed vocabulary
{refuse, report, census-only} - "unclassified" is the guard's synthetic fallback for an unknown surface,
never an authored disposition; the report-only census module (`stored-text-census.ts`) holds no write
primitive (comments are stripped before the token scan, so a module may legitimately SAY "never deletes"
while its code stays free of `delete`); and no supported locale is flagged as a violation by the shared
rule - the locale list is read from the config source chain (`packages/i18n/src/config.ts` -> the
`SUPPORTED_LOCALES` literal in core), so a rule edit that flags French or any legitimate locale breaks
i18n here, offline, before a board renders a false contamination. It joins `test:gate:static` ONLY (the
intake constraint: "zasadzuje sa do uz existujuceho `test:gate:static` sejm, nie do sirokej sady"), so
`pretest`, `pretest:full`, `verify:fast` and `PRETEST_CHECKS` stay unchanged, following the
`check-tracked-merge-artifacts` precedent. The check is cheap and offline by construction: one core-dist
import through the sanctioned `importCore()` seam, two small source reads, no database, no network.

`scripts/check-bearer-token-sink.mjs` is the blocking structural guard for the global dashboard bearer credential. It reads
tracked production sources (`packages/*/src`, `scripts/`, excluding tests and the `packages/dashboard/app`
browser transport) and reports three structural rules: **R1** raw credential material inside a log sink's call
region (a credential-named identifier, an `auth.token` property access, or a hard-coded `?token=` / `?fn_token=`
value), **R2** a hand-built token-bearing query string outside the two producers allowed to assemble one, and
**R3** `originalUrl` or an HTTP request `.url` inside a log sink's call region. The rule is about the **sink**, not
the field: a secret may be printed raw only at an interactive terminal. A value that reaches the sink through a
sanctioned redaction call (`secretForDisplay`, `launchUrl`, `maskToken`, `maskApiKey`, `maskSecret`,
`redactBearerTokenMaterial`, `redactBearerTokenArgs`) is compliant and is **not** an allowlist entry; the allowlist
is three line-anchored, reasoned entries, and R3 is exempt from it by construction because a credential reaching a
log has never had a legitimate reason. The guard deliberately does **not** lint hand-written masking regexes: that
duplication is already the defect, and the shared helper in `@fusion/core` is the one implementation. When a
credential has already reached a file, masking the banner does not un-leak the bytes -- rotate it with
`fn daemon --rotate-token`.

`check-runtime-skill-loader-drift` enforces the Claude/Grok runtime skill loaders' clean rename-diff, and
`check-changeset-migration-references` fails a changeset that names a migration filename (`0088_example_name`)
no longer present under `packages/core/src/postgres/migrations` — a renumber leaves the number in prose, where
neither `check:changesets` nor the schema applier can see it. It then bootstraps missing/stale workspace dist artifacts, runs **typecheck + build scoped to the changed packages** (reusing the same git-diff / changed-package resolution as `pnpm test`), always builds the `@runfusion/fusion` CLI package required by the source-checkout boot smoke, runs the **built-artifact migration-asset contract** (below), runs the **built-artifact check** (`build-output`: `scripts/verify-build-output.mjs` over exactly the packages this plan built - see "A built artifact is proven, not assumed"), and runs the existing **boot smoke** once. The static phase invokes each existing validator entry point without update flags, is bounded and fail-fast, and runs **no Vitest or test lane**. It gives deterministic, flake-free signal in seconds, so it is a sound project `testCommand`/verification command when you want non-test verification. With no affected package (root/docs-only diff) it runs static checks, artifact bootstrap, the CLI prerequisite build, and boot smoke. Each step is bounded by the shared `runWithWatchdog` (class `changed`) so a hang fails fast, and it exits nonzero on the first failing step. This is purely additive: it does not change `pnpm test`, the merge gate, or CI, and the full suite stays available (`pnpm test:full`, non-blocking on push to main).

<!-- FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932): records the authority boundary and the measured blind spots of the duplicate-object-key guard in prose, because someone deciding whether to trust or extend the guard needs both and an anchor-block comment buried in a validator list is a poor place to state a scope claim. The tsc numbers are written down so the next author neither re-measures them nor assumes the type checker covers the area. -->
`node scripts/check-no-duplicate-test-object-keys.mjs` refuses an object literal in test code that declares the same key twice. Its authority boundary is narrow and stated: it reads exactly what `git ls-files -- packages plugins` reports whose path is a `.test.*`/`.spec.*` file or sits under a `__tests__` directory, transforms each file with the same esbuild vitest uses to run it, and reports a file it cannot parse as a finding rather than as a pass, because unreadability hides exactly this class. Waivers live in `scripts/lib/duplicate-test-object-keys-allowlist.json` — key-level by design, with a whole-file waiver honoured only on the parse-error branch so a readable file cannot waive a real double; a missing file is honest absence, a malformed one throws, and the shipped file carries no entries because every finding measured on RUFU-932 was dead code that could be collapsed.

Neither existing layer reaches this area, measured rather than assumed. ESLint global-ignores the dashboard-excluded test and spec patterns plus every `__tests__` directory on purpose, and `no-dupe-keys` is configured nowhere. `tsc` does diagnose the class as TS1117 and names the same surviving line esbuild does: re-running the three affected packages' own tsconfigs with only `exclude` cleared produced 30 TS1117 errors over the nine files RUFU-932 collapsed (13 dashboard, 12 cli, 5 engine), all of which vanish on collapse while every other error signature stays identical. No shipped program reads those files — engine's tsconfig drops everything under `src/__tests__`, and cli and dashboard drop every `.test.ts`/`.test.tsx` file plus everything under a `__tests__` directory. RUFU-825's changed-files typecheck overlay (`pnpm check:changed-test-types`, see "Changed test files are inside a blocking typecheck gate" below) now brings a `.test.ts` file under TS1117 as soon as a PR touches it, but the non-test fixture helpers under `__tests__` stay outside it unless a changed test file imports them, so this guard remains the only reader of those. Its blind spots are locked by named cases in `scripts/__tests__/check-no-duplicate-test-object-keys.test.mjs`: a key overridden by a later spread of a constant, numeric and computed keys, merges performed at runtime by `Object.assign`, and duplicate class members, which are out of scope by decision.

<!-- FNXC:SchemaAssetPairing 2026-11-17-16:28 (RUFU-548): documents the built-artifact half of the migration integrity invariant. RUFU-548 measured same-named dists in sibling worktrees declaring SCHEMA_BASELINE_VERSION 0089 with assets stopping at 0087 (the primary checkout: 0087 over assets ending at 0073) because bare tsc never copies .sql; every lane stayed green while operators watched every store boot refuse to start. -->
`node scripts/check-dist-migration-assets.mjs` (the `verify:fast` step `dist-migration-assets`, run after every build and before boot smoke; also invocable directly, with `--root <dir>` to name a specific checkout) answers one question per built package pair: does the emitted JS that declares `SCHEMA_BASELINE_VERSION` carry every registry-referenced `.sql` at or below that ceiling physically inside the SAME package's built migrations directory (`packages/core/dist/postgres/migrations`, `packages/cli/dist/migrations`)? It is **value-agnostic** (no hardcoded ceiling; the claim is read from the emitted artifact, so the check does not rot when the ceiling advances), **registry-referenced** (only versions a registry constant actually names are required; abandoned slot numbers are not failures), and it **never reads `src/`** - the src-side invariant stays with `packages/core/src/__tests__/migration-wiring-integrity.test.ts`, which now also carries the built-artifact half DB-free by spawning this same script against synthetic drift/correct trees in the merge-gate lane. A refusal names the package, the inspected tree (the `root` line, so a healthy checkout can never vouch for a broken sibling worktree), the ceiling, the highest present asset, and every missing version with its referencing file; a package whose dist was never built is a named SKIP with a counted `skipped-not-built`, never a silent pass. `@fusion/core`'s build now stages its migrations itself (`tsc && scripts/lib/stage-postgres-migrations.mjs`, a remove-before-copy whole-directory mirror shared with `scripts/lib/backend-db.mjs`), and `dist/postgres/migrations/0000_initial.sql` is a registered required output so the warm-build skip cache can never certify a migration-less `dist` as fresh - a correct build is correct by construction, and this validator proves it.

`pnpm check:workspace-package-graph` verifies that every `workspace:` dependency or override in the root importer or a glob-matched workspace manifest resolves to a glob-covered workspace package, and that no package directory under `packages/` or `plugins/` falls outside `pnpm-workspace.yaml` package globs.

<!-- FNXC:LockfileDriftGate 2026-09-22-20:08: RUFU-266 documented the importer-parity validator. A committed manifest declaration with no matching pnpm-lock.yaml record leaves a fresh worktree's plain `pnpm install` nothing to do but rewrite the tracked lockfile, so the card inherits a dirty `pnpm-lock.yaml` outside its File Scope, `pnpm install --frozen-lockfile` refuses main, and the squash-merge lane blocks on the File Scope guard. Workspace membership (the graph validator above) and lockfile parity are separate invariants, so the guard is a separate validator. -->
`pnpm check:lockfile-importers` (`scripts/check-lockfile-importers.mjs`) verifies the importer half of lockfile integrity: every dependency a workspace manifest declares — root, `packages/*`, `plugins/**`, and `plugins/examples/**` — must already have a matching record in that importer's `pnpm-lock.yaml` `importers:` entry, and the lockfile must not retain an importer for a manifest that no longer exists. Workspace *membership* is checked by `check-workspace-package-graph` above; this validator checks that each member's declared ranges are actually recorded, which is the invariant `pnpm install --frozen-lockfile` enforces at install time. It runs in `pretest` (so `verify:fast` and every test entrypoint) and in the blocking `test:gate:static` chain, and a range that a `pnpm-workspace.yaml` `overrides:` entry deliberately rewrites counts as in sync when the lockfile records the override value.

<!-- FNXC:OperatorLanguageIntegrity 2026-10-08-05:06: RUFU-324 documented the non-Latin script ratchet. The validator's own header carries the full detection contract and the measured first-run inventory; this paragraph is the operator-facing summary of what it refuses and how to clear it. -->
`node scripts/check-nonlatin-tracked-text.mjs` refuses any tracked text file containing a **true letter outside the Latin script** — Han, Hiragana, Katakana, Hangul, Cyrillic, Greek, Hebrew, Arabic, Thai, Devanagari, Georgian, Armenian, and every other non-Latin script — which is the shape model code-switching takes when a word inside a Slovak or English card, `PROMPT.md` contract, or code comment is replaced mid-word by a CJK or Cyrillic synonym. It reports the offending file, 1-based line, the line itself, and each code point with its Unicode script name. Latin-script text with diacritics (Slovak/Czech/French/Vietnamese/Turkish) is never flagged, and neither are emoji, arrows, or other non-letters. Exemptions are **not** accepted per invocation: legitimate i18n catalogs, translated docs, test fixtures, and notation docs belong in the centralized `ALLOWLIST` inside the script, each with a one-line reason, so the exemption set is reviewable in one place instead of scattered across commits. It runs in `pretest` (so every test entrypoint and `verify:fast`) and in the blocking `test:gate:static` chain, because lint, typecheck, build, and the gate otherwise ignore non-ASCII text entirely. The agent-text guard in `packages/core/src/agent-text-charset.ts` refuses the same letter class at agent-tool write surfaces (RUFU-1020), and both test files (`packages/core/src/__tests__/agent-text-charset.test.ts` and `scripts/__tests__/check-nonlatin-tracked-text.test.mjs`) carry one duplicated agreement probe corpus, so future drift between the two gates fails a build on one side or the other. The stored-text half of the same rule (RUFU-1098) lives outside this file's reach by design: `.fusion/` is gitignored, so task mirrors, stored task rows and memory files are invisible to a `git ls-files` scan. The violation-class regex and script table now live in ONE rule file (`packages/core/src/text-integrity/non-latin-rule.json`) consumed by this sentinel, the runtime stored-text guard (`packages/core/src/text-integrity/stored-text-charset.ts`, which refuses contaminated new authored comments/steering/rewrites and reports title/description/external/engine surfaces), the report-only census (`stored-text-census.ts` + `scripts/stored-text-nonlatin-census.mjs` + the engine sweep `report-stored-text-nonlatin-census`), and the policy gate `scripts/check-nonlatin-stored-text-policy.mjs` described above. Already-stored records are never rewritten or deleted by any of these surfaces; remediation stays an operator action.

<!-- FNXC:StaticMergeGate 2026-11-17-20:33 (RUFU-714): a JSDoc leak-surface list added by RUFU-687 named the banned unmanaged-launch launcher in prose and the whole static chain went red for every card on the board, because this checker scans comments as well as code and that line carried no allowlist marker. b1cfbe6d25 repaired the wording; this note records the convention so the next explanatory mention is written correctly the first time, and the guard's own suite now asserts the delivered tree passes. -->
`node scripts/check-no-nohup.mjs` scans git-tracked text under `packages/` and `scripts/`, comments included, and refuses any line carrying the banned unmanaged-launch token unless the **same physical line** also carries `process-supervisor-allowlist:` with a short reason. Put the marker on the line you are already writing, not on the line above: the checker tests one line at a time, while its sibling ESLint rule in `eslint.config.mjs` looks for the same colon spelling within the three lines above a detached `spawn` node, so the colon form satisfies both enforcement layers at once and also contains the checker's colon-less substring. Prefer rewording over a marker in shipped prose, because `check-no-nohup.mjs` is itself a match for its own word-bounded pattern (a hyphen is a word boundary), so no line under those two roots may name the checker or spell the token, and in-tree prose must describe the guard instead of naming it. This file, `AGENTS.md`, and the root `package.json` sit outside the scan roots and need no marker; coverage is exactly what `git ls-files` reports, so an untracked file is never checked, which leaves CI's `test:gate:static` chain as the enforcement and the new delivered-tree case in `scripts/__tests__/check-no-nohup.test.mjs` as fast local signal.

### PostgreSQL test-naming validator

`node scripts/check-pg-test-naming.mjs` refuses a test file that reaches PostgreSQL under a filename that does not declare it. Membership is the blocking `test:gate:static` chain only - never `pretest` or `pretest:full` - because a file whose name hides its database dependency costs nothing until it is about to be merged into the lane that will run it without one. It is also not the expensive member: warm repeated runs on this host put it at about 0.6 s over 4835 tracked test files, against about 2.9 s for `check-capacity-pool-id` over 1952 files and about 0.9 s for `check-nonlatin-tracked-text`, so it lands inside the band the chain already pays rather than setting a new floor.

Detection lives in `scripts/lib/pg-test-evidence.mjs` and is shared with the quarantine ledger's `mis-scheduled-pg` guard, so the two cannot disagree about whether one file is a database suite. Enumeration covers tracked **and** untracked-not-ignored files (`git ls-files --cached --others --exclude-standard`), because the contract's whole purpose is to refuse a file at the commit that introduces it - a tracked-only scan reports nothing about a file its author has not staged yet, which is the one moment the guard can still prevent the harm; in CI, where every file is tracked, the two enumerations are identical. Three paths are consulted: a bare `postgres` or `drizzle-orm/postgres-js` module specifier, any `pg-test-harness` specifier spelling (relative, cross-package, or the `@fusion/test-utils` alias), and identifier use of the harness API in code position. The third is the only one that catches a plugin-local re-export, where the import specifier names neither the database nor the harness. All three read a mask that preserves byte offsets and keeps executable template interpolation live, which is what stops the two meta-tests that name `pg-test-harness` and `pgDescribe` as *prohibited text* from being flagged by their own subject matter.

Exemptions are data, not code: `scripts/lib/pg-test-naming-allowlist.json` keys each entry by file with a non-empty `reason` and an ISO `allowlistedAt`, all three validated at load so a malformed entry cannot widen the list silently. The list is **shrink-only** - an entry whose file no longer violates, or no longer exists, is itself reported as a `stale-allowlist` violation - so retiring a file requires deleting its entry in the same commit and a paid-off exemption cannot linger to excuse the next file.

Flags:

- `--list-violations` prints the full census of PostgreSQL-backed tests whose name does not declare it, each labelled unexempted or grandfathered, and exits 0 while that census is non-empty. A census of a known state is not a failure; the failure is a *new* file arriving in it.
- `--json` emits the same census summary plus the violation list as machine-readable output.

The suffix is a naming contract, not a lane, and `scripts/__tests__/check-pg-test-naming.test.mjs` pins that measurement rather than leaving it as prose: `engine-default` discovers engine test files by the `.test.ts` ending, all 48 suffixed engine files already inside it, and the only config selecting by suffix is `packages/core/vitest.pg.config.ts` with three named canaries. So excluding a mis-named file would break the gate-policy assertion that the default core config keeps discovering PostgreSQL tests while moving nothing. See [the runbook](solutions/test-failures/pg-suite-under-plain-filename-deleted-as-flake.md).

### Quality file-scoped preset

Commands emitted by the Quality `file-scoped` preset run the package-local binary as `pnpm --filter <pkg> exec vitest run <package-relative paths>`. Package ownership is resolved from the execution cwd, so task worktrees and disposable QA worktrees use their own workspace metadata. The emitted command passes no reporter flag and relies on Vitest's default reporter; Vitest 4 removed `--reporter=basic`, which must never be emitted. This applies only to the Quality command builder: configured `--reporter=dot` call sites and the documented executor scoped-verification command remain valid Vitest 4 usage.

<!-- FNXC:WorkspaceBuild 2026-06-30-00:00: FN-7290 keeps root pnpm build operator-facing while allowing unchanged plugin workspaces to skip their package build only when required dist outputs exist and a git-backed content hash matches the last successful plugin build cache entry. Missing dist, absent entries, changed plugin, declared local workspace-dependency, or root build config/tooling inputs, unavailable git hashes, or cache-version changes must rebuild rather than trust mtimes. -->
<!-- FNXC:WorkspaceBuild 2026-11-24-12:52 (RUFU-1174): this paragraph claimed non-plugin packages "still build on every run". RUFU-565 moved the content-hash skip contract from plugins-only to EVERY package (BUILD_CACHE_VERSION 4) and the sentence was never brought with it, so the docs described a build that no longer exists. The rule it must state is the one `evaluatePackageBuild` implements. -->
`pnpm build` runs `scripts/build-workspace.mjs`: every workspace package with a build script is planned or skipped by ONE content-hash rule (excluding `@fusion/desktop` and `@fusion/mobile`, which the root build never builds). A package skips only when `.fusion/cache/plugin-build-cache.json` records the same hash as its current inputs - its own tracked and untracked sources, declared local workspace-dependency inputs, and root TypeScript/pnpm/build-tooling inputs - AND every required `dist/` output exists. A rebuild is forced for a missing or partial `dist/`, no successful-build cache entry, changed inputs, an unavailable git content hash, or a build-cache version change. The cache is an optimization only; cache writes are best-effort and a failed package build still makes `pnpm build` exit nonzero with the planned package names.

**An unreadable scan is unknown, never empty (RUFU-565).** The content hash comes from git, and a git call that fails must not be read as a tree with no files: `spawnSync`'s default 1 MB output cap once truncated this repo's 1.1 MB `git ls-files -s` with `ENOBUFS`, every package hashed zero files to one shared digest, the cache stored that digest as a legitimate `unchanged` verdict, and `pnpm build` exited 0 while leaving a three-day-old `dist` in place. Three contracts now prevent that shape from recurring silently:

- `defaultGitRunner` passes an explicit `GIT_OUTPUT_MAX_BUFFER` (64 MB), and `content-hash.test.mjs` ratchets the cap above the repository's real `git ls-files -s` size.
- `createRepoContentSnapshot` reports `scanFailed`, and `computeContentHash` returns `null` for unknown evidence. A package with unknown evidence is always planned, with build reason `git-scan-failed` (distinct from `no-git-hash`, which is the expected non-checkout case), and a `null` hash is never written to the cache. A run whose scan failed therefore rebuilds everything and says why, instead of reporting a green no-op.
- If the scan succeeded yet every skip rests on the digest of a zero-file scan, `pnpm build` **fails** with `skip cache is poisoned` rather than claiming success — a wrong artifact, not a slow build. Delete `.fusion/cache/plugin-build-cache.json` (or build once with `--force`) to regenerate honest entries; `FUSION_BUILD_ALLOW_POISONED_CACHE=1` is the escape hatch for a workspace that legitimately collides here. Existing poisoned caches self-heal: the first working scan produces a real hash, which mismatches the stored constant and rebuilds the package.

Deploys should treat the built artifact as unproven until the build plan is non-empty or the cache is known-good: assert a marker string that exists only in the new code inside the produced `dist`, rather than trusting `BUILD_EXIT=0`.

### A built artifact is proven, not assumed (RUFU-565)

<!-- FNXC:BuildArtifactTrust 2026-11-21-20:05 (RUFU-565): the skip cache can be blinded, so exit 0 and a cache hit are not evidence that the artifact on disk contains the code. This section is the operator contract for the guard that replaced that trust. -->
The incident this section exists for: `pnpm build --force` exited 0 and `pnpm deploy` shipped a three-day-old `dist`, because the only evidence the build had that a package was current was a content hash, and a content hash is one `spawnSync` away from describing nothing (`pnpm build` still exited 0 because the cache said `unchanged`). Exit 0 is the build's opinion about its own evidence; it is never a statement about the bytes. Three layers now make the artifact itself the evidence.

**1. The build records what it saw.** `.fusion/cache/last-build.json` is a *record*, not an optimization: per package it holds the required outputs, the source hash, whether that hash was the degenerate zero-file digest, when the recording build started, whether that build actually emitted into the outputs (`zeroEmit`), and which of three provenances applies (`writeProven`: `this-build`, `prior-build`, or `unknown`). Its `version` is its own and never moves with the skip cache's `BUILD_CACHE_VERSION`, and **nothing may ever derive a skip decision from it** - that is the self-approving loop that produced the incident. A no-emit rebuild therefore keeps the earlier claim instead of stamping its own start over bytes it never wrote, which is what stops a healthy `tsc --incremental` tree from failing the next build.

**2. The build verifies itself, and the check is reachable on its own.** `pnpm build --verify-marker <token>` fails (exit 1) when a package that has an artifact does not contain a token its *own sources* carry, and fails when the named token appears in no artifact and no source in scope - a green run over a zero-match check is the exact self-approval being retired. The same check is a standalone command, which is the form deploy scripts should use:

```bash
pnpm verify:build-output --package @runfusion/fusion --marker NEW_ROUTE_ONLY_IN_THIS_RELEASE
pnpm verify:build-output --scope 'packages/*' --strict --json
```

Exit codes: `0` passed (with `unverified>0` allowed), `1` violation - or unverified under `--strict`, `2` the invocation itself is unusable: a flag error, a `--package` name no workspace package holds, or **a selection that resolved to no package** (a glob that matched nothing, or one whose every match owns no root-build artifact). `2` and `1` stay distinguishable on purpose: `1` says "rebuild these bytes", `2` says "you asked me to check nothing", and a deploy that verified nothing must not exit 0. Selection: a `--scope` glob (no `packages/` prefix - it is a workspace glob as `pnpm-workspace.yaml` writes it) and the all-manifests default keep only packages that own a root-build artifact, decided by the same predicate `pnpm build` uses, while `--package` names a package exactly and is answered truthfully even for one the root build excludes. The chosen set is reported (`selected (N): …`, `selectedPackages` in `--json`) because which set ran is the first fact a refusal has to make readable. Full flag list: [CLI reference → `verify-build-output`](./cli-reference.md#verify-build-output--repository-artifact-guard).

Its non-test caller is `pnpm verify:fast`'s `build-output` step, which runs it over the packages that plan built, after the builds and before `boot-smoke`. **CI and the local production redeploy script do not call it, by operator decision rather than by oversight** - two measured reasons, not one preference. (1) The guard's `freshness` class compares artifact file mtimes against the build record, and a CI runner restores `dist` from `actions/cache`, which stamps file times from the archive's transport rather than from the source - the Build job's own comment there says such an mtime comparison "measures the cache service", and that is exactly why RUFU-565 opted the build itself out of it with `FUSION_BUILD_SKIP_MTIME_CHECK: "1"` in `pr-checks.yml` and `full-suite.yml`. The guard has no equivalent opt-out, so a CI step would be scoring the cache service, not the artifact. (2) The merge gate stays thin and the guard reads every artifact file in scope, so gate inclusion is a wall-time call a human owns; a deploy path that wants the guarantee calls the command itself on a tree where it built the bytes. Before RUFU-1174 the command had no caller at all, which is exactly how its selection and exit-code defects survived to `main`: a check nobody runs cannot fail loudly.

The `--marker` scan reads **every byte** of every artifact file in scope: it streams each file in bounded chunks with a carry-over window, so memory stays chunk + marker and an artifact of any size is covered. What it cannot inspect is stated, never folded into a pass or a violation - a file the read could not open, or a tree truncated at the scan's file-count cap, is reported as `unverified` with reason `marker-coverage-incomplete` naming how much of the tree the scan could not see, so `--strict` refuses an incomplete scan and absence the run never observed is never asserted as a defect. Without `--strict` that gap still exits `0` - the documented tolerance for `unverified` - but the verdict line carries it in words (`marker coverage INCOMPLETE for <pkg> - not a proven-clean scan`) so an incomplete scan is never readable as a proven-clean one.

**3. Boot refuses what it cannot load.** `pnpm dev`, `pnpm start`, `pnpm local`, and `pnpm smoke:boot` consult the same gate after their prebuild and before spawning anything: a package the record names as built whose declared output is missing, is not a file, or is an empty tree stops the boot with the remedy (`pnpm build --force`) instead of letting the process load an `import` that resolves to nothing, or report the merge gate's "the app starts" check green over such a process. A degenerate recorded hash warns and boots (the boot path takes no git scan, and a start command that refuses healthy trees gets routed around). `FUSION_SKIP_BUILD_ARTIFACT_CHECK=1` downgrades refusal to a warning (discourage it anywhere but an explicit opt-out), and `FUSION_BUILD_VERIFY_REBUILD=1` repairs once instead of refusing, reporting its own failure rather than booting over it.

The mtime skip signal also converges now, which it did not when first written: an input older than a *recorded* build cannot prove that build left a stale output. Before that cut-off, `touch`ing a package's sources replanned it as `stale-output` on every subsequent build, because incremental `tsc` rewrote zero files and the output mtime could never catch up with a source mtime nothing was going to change. One extra rebuild per touch is that rule's price; one extra rebuild per build forever is a cache people delete, and a deleted cache is how a stale artifact gets its second chance.

<!-- FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184): the layer above proves an artifact is the one its build wrote; this paragraph states the fourth claim that none of the three layers owned - the artifact names the SOURCE it came from, and the CLI entry re-proves it at runtime. -->
**4. The artifact names its source, and the CLI entry re-proves it (RUFU-1184).** Every `packages/cli` bundle carries a `fusion-build-stamp` comment with the source commit it was built from (`sourceCommit`, `null` on a git-less build host) and the build instant, composed by `scripts/lib/build-source-stamp.mjs` through the tsup banner. The launcher shim (`packages/cli/bin.mjs` + published `packages/cli/launcher-build-stamp.mjs`) re-proves that stamp against the checkout's live `HEAD` on every entry with exactly one bounded, time-boxed `git rev-parse HEAD`; a proven mismatch prints one advisory stderr line (class token `stale-bundle-source-stamp`, both shas, remedy `pnpm build`) and the command still runs. The boundary with the layers above is the point: `verify:build-output` proves an artifact exists, is non-empty, carries a named marker, and postdates the build that wrote it - it cannot answer "was this bundle built from THIS checkout's HEAD", which is what a source checkout running a weeks-old bundle needs. Any unknown (no marker, no `.git`, git failure or timeout, `sourceCommit=null`) is silence, `--version`/`-v`/`--help`/`-h` skip the probe, and the build planner gained one stricter skip reason (`stamp-missing`) so an un-stamped CLI bundle is never treated as current. No skip, cache, or assume-current path may trust a hash alone: a content hash answers whether sources moved, never whether the artifact on disk is the one that names them.


`pnpm test:full` runs each package's default test script with capped worker fanout (`FUSION_TEST_TOTAL_WORKERS=4 FUSION_TEST_CONCURRENCY=2 pnpm -r --workspace-concurrency=2 test`). Do not casually raise worker counts; dashboard/jsdom and integration-heavy packages destabilize when oversubscribed. Use `VITEST_MAX_WORKERS=<n>` only for targeted package-level investigation.

<!-- FNXC:CustomWorkflowReliability 2026-06-19-00:00: FN-6694 adds an executable custom-workflow reliability release-check lane for QA signoff, but it must stay out of the merge gate so reliability evidence does not inflate every PR's wall-time. -->
Custom workflow reliability release signoff has a dedicated on-demand lane: `pnpm test:workflow-release-check` runs the manifest-listed targeted seams from `scripts/lib/workflow-reliability-release-check.json`, while `--dry-run` validates the manifest and prints planned commands and `--json` emits machine-readable item/seam evidence. This lane is **not** part of the merge gate and should not be added to `test:gate` or the `engine-core` allow-list.

<!-- FNXC:iOSAcceptance 2026-06-18-17:25: Terminal acceptance gates that depend on real mobile Safari must use the credential-driven real-iOS surface runbook instead of treating desktop WebKit or jsdom as evidence. -->
Terminal acceptance tasks that require real mobile Safari should use [`docs/ios-acceptance.md`](./ios-acceptance.md) for the `--check` run-vs-NO-OP probe, credential wiring, and physical/cloud real-iOS evidence workflow.

Agents running verification through `fn_run_verification` are bounded by default: project `verificationCommandTimeoutMs` when set, otherwise 300s for package scope and 900s for workspace scope, with an 1800s hard cap. Marathon invocations such as root `pnpm test`, `pnpm test:full`, `pnpm verify:workspace`, whole-package tests without file filters, and shell repeat loops are soft-capped unless the agent explicitly passes `allowFullSuite: true`; the escape hatch still emits progress heartbeats and respects the hard cap. **Do not pass `allowFullSuite: true` unless absolutely necessary** — it is the main way verification balloons past its budget. Default to a targeted, file-scoped command such as `pnpm --filter @fusion/<pkg> exec vitest run src/path/to/test.ts --silent=passed-only --reporter=dot`; reserve `allowFullSuite` for a genuinely full run with no targetable test set (state the reason), with the thin merge gate (`pnpm test:gate`) as the cross-cutting safety net.

A directory path is not a wider version of the file list. `vitest run src/__tests__/reliability-interactions` collects `*.pg.test.ts` files and shared helpers that the per-file invocations do not, and the suite's own isolation guard then fails most of what it collects: measured on `main` at `f63c88612d`, that single command reported `76 failed | 565 passed` over 112 files, headed by `Tests must operate inside a temp directory. Use tempWorkspace() or useIsolatedCwd()`, while every file in the same directory is green when run by name. Compare any red set against the same command on the baseline tree before treating it as caused by your change.

<!-- FNXC:DashboardTestCheckBudget 2026-12-01-23:25 (RUFU-1085): the required Typecheck job ran the dashboard test-file program while its step comment claimed it was green, at a moment when it reported 624 errors. A number no check holds is not a budget, so this section states the measured figure, what the gate enforces, and what it does not claim. -->
### The dashboard test-file typecheck budget is a ceiling, not a claim of green (RUFU-1085)

`packages/dashboard/tsconfig.test-check.json` is the standing program that includes **every**
dashboard test file. Until RUFU-825 it was the repo's only test-including typecheck program of any kind;
`pnpm check:changed-test-types` now adds a diff-scoped one over every package, and its dashboard-app
profile extends this same config rather than forking a second dialect. Measured on **2026-12-01 at sha `28b849e85ee9eabeb4c7d3acdefcda3deb3f2594`**
it reports **624 errors across 159 files**. Two independent counters agreed exactly - a `grep -c
"error TS"` of raw output, and a diagnostic parser that ignores indented elaborations and pnpm
wrapper noise - and a warm run off the Actions buildinfo reported the identical 624, so the figure
does not depend on the cache.

The gate is `pnpm check:dashboard-test-check-budget`, which compiles that program itself and
refuses any **per-file rise** over the ceiling committed in
`scripts/lib/dashboard-test-check-baseline.json`. The rule is **"no rise", not "zero"**. The
ratchet is a *ceiling* and carries **no claim that the program is green**; a step printing a
verdict the measured state contradicts is how this sat red for a reported-healthy stretch.

**Why per-file and not one number.** A total is launderable two ways, and the ledger is shaped to
close both: fixing 3 errors in file A can pay for 3 new ones in file B, and 8 errors in one file
can redistribute across two. Both keep the total flat while quality falls. A file the ledger never
named starts at ceiling 0, so a brand-new red file is a rise immediately.

**Paydown contract.** Reducing the debt is a real improvement and must be recorded as one: land the
fix, then re-record the ceiling with
`pnpm check:dashboard-test-check-budget --strict --update-baseline` and commit the smaller ledger.
The check outlives the paydown - you shrink the number, you never delete the check that holds it.
The guard refuses to re-record from a blind run or over a ledger it cannot read, so
`--update-baseline` can never launder a rise it did not actually observe.

**It fails closed, because a check that saw nothing must never print success.** Under
`--pretty false` the compiler prints no `Found N errors` summary at all, so the witnesses that are
always available are (a) any error-carrying line the parser could not parse, which means the display
format drifted, and (b) exit code and parsed count disagreeing - non-zero with zero diagnostics, or
zero exit with diagnostics. A missing, unparseable, or empty ledger refuses the same way. Each of
these exits non-zero and prints `TEST_CHECK_BUDGET_INFRASTRUCTURE_FAILURE: <reason>`.

**Honest limitation.** `main` has no *blocking* check on this number. The full-suite job stays
non-blocking by project policy, and converting it into a merge blocker is out of scope here - it
would gate every PR on the slowest suite in the repo. What changed is that main is no longer
*silent*: `full-suite.yml`'s warm-gate step runs the same guard after each merge with no
`continue-on-error`, matching the shape of the existing lifecycle-ratchet-drift observer, so drift
lands as a red step rather than an unreported comment. The blocking enforcement remains the PR job.

The two guards stay deliberately split. `scripts/__tests__/dashboard-test-check-config.test.mjs`
ratchets the **program** against weakening (no test exclusions, no relaxed compiler options) and
asserts no count; `scripts/check-dashboard-test-check-budget.mjs` owns the **count**. Do not fold a
count assertion into the config guard: it would make a weakening failure and a regression
indistinguishable, and it would need a `tsc` spawn, which that file's own header rules out.
Behavioural coverage is `scripts/__tests__/dashboard-test-check-budget.test.mjs` - 30 cases, no
compiler spawn, ~100 ms.

<!-- FNXC:TestGateCoverage 2026-12-05-05:20 (RUFU-825):
Every package tsconfig.json in this repository - 26 of the 27 that exist - excludes its own test files,
so the blocking `Typecheck` PR job compiled none of the 2 759 test files on `main`. RUFU-446 found five
deterministically red ones; RUFU-813 showed the other failure direction, a red test file sitting
unnoticed until it blocked every PR that touched it. This section records what the new gate does, what it
does not do, and the numbers it was measured at, so nobody has to re-derive the covered set from the
source table. -->

### Changed test files are inside a blocking typecheck gate (RUFU-825)

`pnpm check:changed-test-types` is a blocking step of the `Typecheck` PR job, running after
`Typecheck` and after the dashboard budget step. It compiles the test files **your change touches**, in
each package's own dialect, and fails the PR on a type error inside one of them.

**Why it exists.** `pnpm typecheck` is not a test-file check: each package's `tsconfig.json` carries
`"exclude": ["src/**/*.test.ts", "src/**/__tests__/**"]`-shaped patterns, so `tsc` never opened those
files. The consequence was not hypothetical - five test files sat deterministically red on `main` while
the blocking lane was green (RUFU-446), and a red test file turns into a gate that refuses everyone
who edits near it (RUFU-813).

**How it reads a change set.** The comparison base is resolved from, in order: the `pull_request`
payload's `base.sha`, then `GITHUB_BASE_REF`, then the local trunk names `main`/`master`, then the
remote-named ones. Every candidate must *prove* itself with `git merge-base` - a name is not freshness,
and on this host local `main` holds 1556 commits that `origin/main` never received, so a change set
measured against the remote lands on `eb7eef49d5` (2026-10-26) and names 5647 files where local `main`
named 6. Nothing resolves means the step refuses with `base-unresolvable` and prints the candidates it
probed, because a check that saw no diff and
printed a plain pass is the failure mode this gate was built to remove. That is also why the `Typecheck`
checkout runs `fetch-depth: 0`: at the default depth-1 the base object is not in the clone. Measured on
a `git clone --depth 1` of this checkout, with the step's
`FUSION_CHANGED_TEST_TYPES_REQUIRE_BASE=1` unset the run exited **0** on `verdict=coverage-degraded`;
with it set the same run exited **1** naming the remedy. Locally the flag stays off, so a shallow or
detached clone gets a loud warning instead of a refused command; point it at a real base with
`FUSION_CHANGED_TEST_TYPES_BASE` or `FUSION_CHANGED_TEST_TYPES_BASE_BRANCH`.

**What it compiles.** `scripts/check-changed-test-types.mjs` derives coverage from the configs instead
of trusting prose: it reads each package's `exclude` list, and a package that hides nothing test-shaped
is already inside the blocking program. Measured on this repository: **34 packages discovered, 17 with a
proven profile, 15 already inside `pnpm typecheck`, and exactly 2 named gaps** - `packages/desktop` and
`packages/mobile`, both filtered out of `pnpm typecheck` itself, so there is no blocking program there
to be missing test files from. A package with an unparseable `tsconfig.json`, or with test code and no
tsconfig at all, is reported as a named gap rather than assumed covered. An unprofiled package is
reported too - that is how `plugins/fusion-plugin-roadmap` was found missing from the table.

**The rule, stated exactly.** An error blocks the PR only when its normalized repository-relative path is
exactly one of the paths in the change set. An error in an imported-but-untouched file is reported as
context and does not block, even when its basename or a string suffix resembles a changed path: a red file
you did not touch cannot hold your PR hostage, which is the RUFU-813 shape. A refusal names the package
directory, profile id, base config, and generated overlay that judged the diagnostic; context lines say
they are outside the change set and did not fail the run. The corollary is deliberate and it applies to this card's own PR - if you edit a file
that already carries type errors, you fix them in that PR. Repairing the pre-existing red census is
RUFU-446's work; this gate only makes new damage stop at the boundary.

**Cost.** Measured warm: 0.8 s for one file, 2.7 s for two files across two packages, about 60 s for a
21-file sample spanning 16 packages, and 543.7 s for a 13-package sweep over the whole tree - 2 657
changed test files over 24 profiles, which is what an un-scoped check would cost on every PR and is
why the diff is the scope. A normal PR pays the first number, not the last. The step runs after the
full typecheck because it
reuses the buildinfo that run wrote, and its own per-package overlay buildinfo
(`packages/*/dist/.tsbuildinfo-test-check-changed`, `plugins/*/dist/.tsbuildinfo-test-check-changed`) is
in the Actions cache path list of both workflow files.

**Run it before you push.** `pnpm check:changed-test-types` reads the same diff CI will read. To check a
file that is not yet in a diff - or to measure a profile the way the table's `proof` sentences were
measured - set `FUSION_CHANGED_TEST_TYPES_PATHS` to a comma-separated file list. `--json` prints the
machine-readable verdict, including `base`, `baseSha`, `candidatesTried`, per-package seconds, and the
three diagnostic buckets. No package `tsconfig.json` was edited to build this: `pnpm typecheck` behaves
exactly as before, and the overlay is a generated file that is deleted on every exit path.

Behavioural coverage is `scripts/__tests__/check-changed-test-types.test.mjs` - 49 cases, five of which
spawn the real compiler over a throwaway fixture package (clean file green, planted error blocks, an
untouched red file never compiled, a red imported helper held as context, and a suffix collision held as
context), and the CI wiring is pinned by `packages/cli/src/__tests__/ci-workflow.test.ts`.

<!-- FNXC:EngineTestLintCoverage 2026-12-08-19:38 (RUFU-831):
Engine test files joined the linted set when the global ignore globs were narrowed to
packages/!(dashboard|engine). The two required lanes below are the contract. The typecheck half is
deliberately NOT claimed here: packages/engine/tsconfig.json still excludes src/__tests__/**/* and
the whole-tree test-file typecheck program is RUFU-825's.
-->

### Engine test files are inside the lint surface, and the Gate job re-proves it (RUFU-831)

Engine test files (1775 of them) were covered by neither lane before this card: the global ESLint
ignore globs excluded every engine `__tests__` tree and `*.test.ts` form, so a rule that catches a
real defect in a test never ran there, and `pnpm typecheck` never opened test files at all. This
card owns the **lint** half. The whole-tree test-file *typecheck* program is RUFU-825's (the
section above) - "typecheck clean" still does **not** cover engine tests, and no sentence here may
be read as claiming it.

**The two required lanes.** Two CI-required lanes cover engine test files, and neither may be
dropped for the other:

- **`Lint`** - `pnpm lint` lints the engine test files themselves. The narrowing moved the global
  ignore globs to `packages/!(dashboard|engine)/**` test forms (engine joined dashboard in the
  extglob), so the engine test forms are inside the command. The residual was driven to **0 errors**
  (44 warnings, left as warnings - silencing rules to prettify output is forbidden) by fixing every
  finding at its site: four corrupt `@ts-nocheck` headers deleted, one ASI hazard joined, three
  `require-yield` sites given an explicit `yield* [];`, and eight `?.[k]!` assertions
  re-parenthesized.
- **`Gate`** - `pnpm test:gate:static` ends with `node
  scripts/check-engine-test-lint-coverage.mjs`, which re-proves the coverage itself on every PR:
  three engine test forms (an `__tests__` file, a `__tests__` helper, and a test living beside
  production code) are not ignored; an anti-vacuity witness - a core `__tests__` file that must
  still be ignored - proves the probe notices an ignore pattern when one matches; defect-shaped
  rules (`no-case-declarations`, `no-fallthrough`) still report at an engine test path; the
  relaxed rules have not leaked into engine production paths; and the file-wide-disable census has
  not grown. Measured runtime: 0.738 s standalone; the chain runs 30 validators.

**Refusal codes.** The validator fails closed with exactly five codes:

| Code | Meaning |
| --- | --- |
| `engine-test-files-re-ignored` | An engine test form is ignored again - the global ignore globs were widened back over engine. |
| `probe-defect-not-reported` | A defect-shaped rule no longer reports at an engine test path - the relaxed block swallowed defect detection. |
| `relaxation-leaked-into-production` | The relaxed block's `files` patterns grew past test files: a `: any` probe at an engine production path no longer errors. |
| `file-wide-disable-grown` | An `eslint-disable` directive that applies beyond one line (bare or rule-scoped) appeared - baseline 0, growth-only ratchet; a file-wide disable is the `@ts-nocheck` equivalent for this surface. |
| `engine-lint-measurement-unknown` | A probe could not be measured (throw, non-boolean answer, witness no longer ignored, zero-file census). An unmeasurable probe never reports success. |

**The relaxed-rules contract.** The `ENGINE TEST FILES — relaxed rules` block in `eslint.config.mjs`
is the only relaxation surface for engine tests. It mirrors the dashboard relaxed block with two
deliberate differences: it does **not** turn off `no-restricted-syntax` (that would delete the
`nohup` ban and `fusion/no-unsafe-detached-spawn` for engine tests), and it is guarded by the gate
validator above. Each relaxed rule, with the finding count measured 2026-12-08 by flipping the rule
back to `error` over the 1775-file engine test surface:

| Rule | Findings if armed | Why it is relaxed |
| --- | --- | --- |
| `@typescript-eslint/no-explicit-any` | 9732 | Tests use `any` for mock types and spy return values. |
| `no-unused-vars` | 2793 | Intentionally unused vars (destructured results, stub bindings). |
| `@typescript-eslint/no-unused-vars` | 529 | Same idiom, TS dialect. |
| `prefer-const` | 28 | Mutable bindings for reassigning mocks. |
| `no-useless-escape` | 22 | Regex-heavy string matching with escapes. |
| `@typescript-eslint/no-require-imports` | 4 | `require()` for dynamic fixture loading. |
| `@typescript-eslint/no-unused-expressions` | 3 | Expression-only statements for side-effect verification. |
| `@typescript-eslint/no-unsafe-function-type` | 2 | Function types for mock signatures. |

13,113 findings in total - structural to test idiom, and fixing them would be busywork, which is
the bar a relaxation must clear before a rule is turned off. The companion census is the
anti-laundering half: **zero** engine test file may carry an `eslint-disable` directive that
applies beyond one line; measured baseline 0 across 1775 files (~130 ms), and any growth refuses
with `file-wide-disable-grown`.

**Why the pin sits in `test:gate:static` - and nowhere else.**

- *Mirror cost.* `pretest`/`pretest:full`, the `pretest-validators:start/end` block in this file,
  and `PRETEST_CHECKS` in `verify-fast.test.mjs` are mirrors that move together (plus the CI
  workflow mirror). Adding the validator to any of them means touching all of them; this card
  deliberately leaves all four alone - the validator is gate-only.
- *Gate-admission cost.* The curated `engine-core` allow-list in `packages/engine/vitest.config.ts`
  admits tests by measured evidence of value. This pin is a configuration-coverage check, not a
  test-lane test, and admitting it there would mean adding an `eslint` dependency to
  `packages/engine/package.json`.
- *Root-only `eslint` dependency.* `eslint` is a root devDependency; the pin belongs at the root,
  where `test:gate:static` runs and where the import resolves.
- *A non-blocking lane never fires.* A `scripts/__tests__/*.test.mjs` file alone is not the fix -
  `pr-checks.yml:140` is the living proof that a ratchet parked in a reported (non-required) suite
  never blocks. `test:gate:static` is required by the Gate job.

## Bounded run evidence lives outside every working tree

<!-- FNXC:VerificationEvidencePlacement 2026-11-29-04:30: RUFU-715 was refused at its approval gate repeatedly
for one root cause that no number of green results could offset: verification logs written inside the checkout
under review. The rule and both failure directions are recorded from that card's own refusals. -->

A verification run that is worth keeping a number from produces bytes: a dot-output tail, a per-file tally, a
failure list. Where those bytes land is a hard constraint, not a preference, because two independent mechanisms
punish putting them in a working tree:

- **At the tree root or any tracked directory** an untracked file is listed by the review-checkout probe itself
  (`packages/engine/src/worktree/review-checkout-clean.ts` runs `git status --porcelain=v1 -z
  --untracked-files=all`), and non-empty output becomes a `REVISE` with a critical `review-checkout-not-committed`
  finding at the execute-step seam - **whatever the diff says and however green the suite is.** A run log is
  uncommitted content by definition, so a log written there refuses its own card.
- **Under an ignored path** (`.fusion/`, `.worktrees/` - see `.gitignore`) the file disappears from that probe,
  which is not the same as being outside. Worktree teardown and the reclaim sweeps treat ignored content as
  somebody's work-in-progress and refuse to discard it (`WorktreeContentPreservationError` from
  `packages/engine/src/worktree/worktree-backend.ts`), so the scratch survives the merge, is re-scanned by every
  later sweep, and is indistinguishable from a card that genuinely left files behind.

Both halves cost RUFU-715 real cycles: an earlier pass parked a scratch directory at the review-checkout root and
was refused for it repeatedly, and the directory then blocked its own cleanup.

**The rule:** a bounded run record belongs in a task document (`fn_task_document_write`) or at a path outside
every working tree. It never belongs in the checkout under review, it never becomes a committed file, and a
number quoted in a card, article, or summary points at one of those two homes. Deleting the scratch afterwards is
not a substitute for placing it correctly - between the write and the delete the card was unapprovable, and a
reclaim sweep can hold the tree anyway.

**Invariant:** *evidence about a checkout must not be content of that checkout.* The same discipline that keeps a
built artifact out of version control keeps a verification transcript out of one.

## An agent board read is proven by counted reads and counted parses

<!-- FNXC:BoardReadTestInvariants 2026-12-05-15:17 (RUFU-803):
Rule written from a defect that ran 16-25 minutes per board listing and was invisible to every test in the
repository. `agent-tools-renamed-terminal-columns.test.ts` covered the terminal FILTER and
`list-tasks-selection-batching.pg.test.ts` covered the STORE's batching, and nothing at all covered the
shape of the read an AGENT tool performs: the resolver passed only an IR cache into `resolveWorkflowIrForTask`
so every card issued its own selection SELECT, and an undeclared field set made the same call parse every
card's `PROMPT.md`. Both were green the whole time. -->

An agent-facing board read (`fn_task_list`, `fn_task_search`) is verified by **counted** workflow-selection
reads and **counted** `PROMPT.md` parses. Three things follow, and each one closes a hole that this repo has
already fallen into:

- **Counted, never cache-sized.** `packages/engine/src/execution/hold-release.ts` states the rule: cache-size
  growth is not evidence. A pass that issues one batch and a pass that issues N singles leave a cache with
  the same length; only `{ batched, singles }` distinguishes them. No test in this family may assert
  `cache.size`.
- **Counted, never timed.** No wall-clock, `sleep`, polling loop, retry, or widened-timeout assertion belongs
  in these tests. The incident measurement is already on record (960 595 / 1 068 189 / 1 485 897 ms at ~400
  cards, RUFU-799 rev3), so re-running a 20-minute board adds nothing and a timing assertion becomes next
  week's flake quarantine candidate.
- **Flatness is an assertion, not a vibe.** Run the read at two board sizes and `expect(at200).toEqual(at50)`.
  `O(workflows)` is allowed to be 2 at both sizes; a count that grows with cards is the regression.

The counter lives in the fake store, separated per read kind (`getTaskWorkflowSelectionAsync` singles /
`getTaskWorkflowSelectionsAsync` batches / `parseStepsFromPrompt` parses), and the tool's self-reported
`details` must **equal** that counted tally: a read shape the store never performed is worse than no report,
because the tool record is what an operator reads. See
`packages/engine/src/__tests__/agent-tools-board-read-read-shape.test.ts`.

Two supporting conventions the counted fake cannot supply on its own:

1. **A declared read must be proven against a real store, not only a fake.** A fake ignores `fields`, so it
   cannot show that a narrower SELECT still answers the same questions. The column-set and row-value legs
   live in `postgres/search-tasks-field-declaration.pg.test.ts` and
   `postgres/list-tasks-selection-batching.pg.test.ts`.
2. **Write the counted test RED first and keep its counts in the file.** A test authored after the fix cannot
   describe the failure it was written to prevent; the RED counts in the header are the regression record.

**Surface Enumeration placement:** for a change to a shared read path, the checklist's "data/lane states"
arm must include an empty board, at least two populated board sizes, a card with no workflow selection, a
card on each of two workflow definitions, a renamed `complete` lane, and a malformed `PROMPT.md`. Those are
the states where a read-shape fix and a correctness regression look identical.

Full note: [`docs/solutions/performance/list-tasks-agent-board-read-shape.md`](../solutions/performance/list-tasks-agent-board-read-shape.md).

## Dynamic-list verification

<!-- FNXC:DynamicListTesting 2026-09-07-17:16: FN-311 makes automatic pagination and bounded rendering one cross-surface contract. Tests must cover the production host, not only the primitive: stable cursor continuation, stale-response fencing, intersection and scroll fallback, variable-height remeasurement, prepend anchoring, unmount cleanup, and a bounded DOM under at least 10,000 logical rows. -->

When changing a dynamic dashboard list, update `listSurfaceInventory.ts` and keep a targeted production-reachability test named by that inventory entry. Manual “Load more” controls are reserved for explicit error retry actions; ordinary continuation must be driven by an edge sentinel and a single-flight loader.

<!-- FNXC:DoneKeysetPagination 2026-09-08-22:25: FN-318 makes the completion history a server-keyset collection. -->
Done-history tests must replay only the opaque `nextCursor` returned by `/api/tasks/done`, verify exact per-column and per-workflow counts independently of loaded rows, and accumulate rendered IDs while scrolling because the virtualized DOM intentionally never contains the full history at once.

## Dashboard source-read fixtures

Dashboard app tests that inspect CSS or TypeScript source must use `packages/dashboard/app/test/cssFixture.ts` helpers such as `readAppFile()` and `loadComponentCss()`. Never read a bare relative path or construct a source path from `process.cwd()`; root-anchored Vitest launches otherwise fail at import time. `scripts/check-no-cwd-relative-dashboard-test-reads.mjs` enforces this convention in the full-suite pretest hook and merge gate.

<!-- FNXC:DashboardTests 2026-08-09-08:59: FN-8894 requires mutation-response fixtures to model TaskStore's advancing update clock, rather than reusing a frozen task factory timestamp. -->

### Dashboard mutation-response clocks

Mocks that simulate `updateTask` or `moveTask` server responses must return a task with a strictly newer `updatedAt`. In `TaskDetailModal` suites, use `makeUpdatedTask(current, patch)` rather than rebuilding a response with `makeTask({ ...current, ...patch })`. `mergeTaskSnapshot` intentionally permits equal-clock sparse payloads to fill only absent fields; a frozen response can therefore retain populated detail metadata and falsely make a control appear not to repaint.

## Merge fixtures must answer production's current store surface

<!-- FNXC:MergeFixtureStoreSurface 2026-11-08-21:54: RUFU-540 closed a six-case red report whose cause was a fixture store literal that had fallen behind production's store surface. The same drift was still live, unrepaired, in a second fixture, so the class and its repair order are written down here. -->

<!-- FNXC:MergeFixtureStoreSurface 2026-11-23-02:20 (RUFU-813):
Two corrections to this section, both from a measured reproduction on the merge-queue pump
(`merge-queue-drain-delivery-hold.test.ts`), which died on this same door pair without being in the
sweep that fixed the first two fixtures. First, the obligation is wider than the three callees
originally named: the door runs BEFORE the merge body, so a fixture that mocks `runAiMerge` outright
still owes the door's reads, because its own engine resolves admission. Second, the original claim
that a missing door read comes "naming itself" is true only where the throw escapes to the caller.
Queue admission wraps the identical resolution in a bare `catch` returning
`merge gate could not resolve the task workflow` (`project-engine.ts`, the `resolveMergeGateBlocker`
admission arm), so on that path the defect is silent and the assertion says only "called 0 times".
The pump fixture's repair itself landed separately in `ac2e79ca30` (RUFU-1148). -->

<!--
FNXC:MergeFixtureStoreSurface 2026-11-23-03:26:
RUFU-851 inherits this section from a red report whose eleven named cases were already green on `main`, and
adds the two residuals it measured. The surface is four reads, not three: `peekMergeQueue` joins as the
quietest shape, because its `catch` answers a default and keeps the file green while the lane never once
consults the queue. And an epoch mock's value is load-bearing: `EpochedWorkflowIrCache` clears itself on any
CHANGE to what the epoch reader returns, so the mock must be a constant — a live clock in the mock body
quietly un-makes the pass-level cache RUFU-584 landed, and no assertion in the file can see it.
-->

A merge or self-healing test inherits a silent obligation the moment any code it drives reaches a production merge door with a hand-rolled store object: every store method production later adds becomes a fixture requirement. The callees that reach a door are `runAiMerge`, `aiMergeTask`, and `SelfHealingManager`, and also any test that builds a real `ProjectEngine` and drives `drainMergeQueue` — the last one even when it mocks the merge body outright, because queue admission resolves before that body is ever called. Four reads matter today — `getStaleReviewCallbackWaiverReceipts(taskId)` and `getProjectId()` at the merge door, `peekMergeQueue(taskId)` (`SelfHealingManager.isMergeLaneOwned`, the read FN-6086 added and the fixture gap RUFU-851 closed), and the two epoch reads `workflowDefinitionEpoch()` and `workflowSelectionEpoch()` (both halves of `SelfHealingManager`'s per-pass IR cache, RUFU-584).

The failure modes are not equally loud, which is why the drift survives CI, and loudness depends on which door asks. A missing door read whose throw escapes names itself, e.g. `store.getStaleReviewCallbackWaiverReceipts is not a function`. A missing door read consumed by queue admission names nothing at all: the admission arm swallows the `TypeError` into the fixed sentence `merge gate could not resolve the task workflow`, the door refuses, and the merge body is never dispatched — so the only thing the test can observe is a call assertion reading `expected "vi.fn()" to be called 1 times, but got 0 times`. A missing epoch read aborts a self-healing pass inside that pass's own `catch`, so the audited row it should have written never appears and the test fails as a bare `expected false to be true` over an event list — a boolean mismatch with no cause in the assertion. The quietest shape is a read whose `catch` answers a default: `isMergeLaneOwned` treats an unreadable queue as "not owned", so a fake without `peekMergeQueue` still produces the verdict its fixtures expect, and the only symptom is the swallowed-catch line repeated per case (measured: 38 `Unable to inspect merge queue ownership` lines across one 16-case file, two reads per case). That symptom is hidden by the flag scoped verification usually passes — `--silent=passed-only` suppresses console output — so a lane whose fixture never answers its own reads still reports green, and the count only appears when the flag is dropped.

Detection recipe for the silent form: a `0 times` call assertion in a pump or door test is not evidence about the merge body, it is evidence that admission refused. Read the door's swallowed error before touching the assertion — temporarily widen that `catch` to log the caught value, or assert `typeof store.<seam>` at the top of the resolution — then diff the fake against the door's store reads. Expect more than one gap: the reads are sequential, so `getProjectId` throws first and the waiver-ledger read behind it stays invisible until the first is answered.

The vacuity consequence is the more expensive half of the silent form. A refusal makes every `expect(mergeBody).not.toHaveBeenCalled()` case pass while the pump admits nothing at all, so those cases silently stop testing the refusal arm they name and start testing the fixture's own gap. That makes the file's positive control case the load-bearing witness: if it is red, no `not.toHaveBeenCalled()` in the same file is evidence of anything, and a green one proves the refusal cases actually reached the arm under test.

An epoch mock must be a **construction-time constant**, which is the in-tree shape (`workflowDefinitionEpoch: vi.fn(() => 0)`), never a body that reads a live clock. `EpochedWorkflowIrCache.syncEpoch()` clears the whole map whenever the value the reader returns CHANGES, so a mock calling `Date.now()` discards the pass's cache on every access: the pass silently loses the hoisted IR reads RUFU-584 exists to give it, and a consumer that captured `validUnderEpoch()` to fence a write sees an epoch different from the one that served its read. A constant is what a real epoch is for the life of a pass — unchanged unless something actually wrote.

Repair order, per the standing "fix at the shared fixture factory" rule:

1. `packages/engine/src/__tests__/merger-test-helpers.ts` — the shared merge store factory, which already carries the door pair; a fix there repairs the family.
2. The file's own local `makeStore` when the fixture hand-rolls a `TaskStore`-typed object deliberately (the real-git reliability fixtures do, and never import the shared factory).
3. A per-test inline literal, last.

Fixtures built on a real `TaskStore` (for example `reliability-interactions/_helpers.ts` constructing one over a PG layer) need nothing: the real store implements these surfaces, so they are immune to this class by construction.

Two discipline notes, both learned on the fixture this section came from. First, repair only a fixture whose own file-scoped run is red — a fixture whose flow never reaches the door needs no mock, and adding one is noise. Second, when a file is red on more than one case, settle each missing method separately and re-run between them: one fixture can carry two independent drifts, and patching the door pair while a second missing method still aborts the pass re-creates exactly the trap this class describes.

A third note, from the same class of report: a missing method is invisible when the call sits in a `try` that answers a default. Before accepting a green file whose subject is a recovery lane, re-run it once **without** `--silent=passed-only` and grep for the lane's own swallowed-catch warnings (for `SelfHealingManager`, `Unable to inspect merge queue ownership`). A warning repeated once per case means the fake, not the product, is deciding the outcome the test reports.

<!--
FNXC:MergeFixtureStoreSurface 2026-11-28-16:32 (RUFU-919):
The prose above this line was the whole defence for this class, and three repairs (RUFU-540, FN-9475,
RUFU-686) had each fixed FILES rather than the hole. `scripts/check-merge-fixture-store-surface.mjs` is
the mechanical form of the invariant and runs in `pretest`, `pretest:full`, and the blocking
`test:gate:static` chain, because the fixture population it watches — `non-executor-run-audit-sink-health.test.ts`
and the whole `src/__tests__/reliability-interactions/**` lane — is absent from the `engine-core`
allow-list, so no vitest membership in CI could ever have refused it.
-->

**The guard is `scripts/check-merge-fixture-store-surface.mjs`.** What it binds is the store argument **by position** at the three entry points — `runAiMerge(store, …)`, `aiMergeTask(store, …)`, `new SelfHealingManager(store, …)` — as a `CallExpression`/`NewExpression`, never as a text match: a file that merely contains the call spelling inside an assertion string (`merger-plugin-runner-wiring.test.ts`'s `expect(mergerSource).toContain("async function aiMergeTask(store: TaskStore")`) is not a handoff and is not reported. Each receiver is then classified by **provenance**, and only the class `real` — a receiver built by `new TaskStore(...)` — passes with no fixture obligation at all, because a real store answers every read by construction. Every other class either answers the required set from its own enumerable keys (an object literal, an object-literal factory, a `Object.assign({ ...BASE, ...overrides })` factory unioned with the call site's own argument keys), or **fails closed as a named suspect** — `param-receiver`, `property-receiver`, `spread-unresolved`, `factory-not-found`, `opaque-shape`, and the rest of the exported `SUSPECT_REASONS` vocabulary, which may only shrink. A receiver the resolver cannot prove is never a silent pass.

The required set is **not a global union**: it is what the consumer that receives this store actually reads, and liveness is re-derived from the AST on every run. A read production moved behind `store.getX?.()` or a `typeof store.getX` test can no longer kill a fixture, so it stops being required automatically and returns the moment the guard is removed — no edit to the validator, and no drift toward the dead surface RUFU-686 refused. Each required read is pinned to the production call site it is owed because of, inside a named **enclosing function** (`assertMergeDoorReads`, `runAiMerge`, `aiMergeTask`, `batchWorkflowIrCache`, `batchWorkflowSelectionCache`), and the guard AST-proves the `.<method>(` call still exists there, so an entry cannot outlive the read that justifies it. Per-consumer conditioning is explicit: the selection-epoch read belongs to a fixture whose own file exercises `reconcilePlanningAdmissionStalls()` — the seam's sole caller — and is not owed by one that never reaches it. A store read inside those functions that is *not* owed to fixtures must be consciously placed in the non-load-bearing map with a reason; a new read appearing in a load-bearing function with no classification is itself a finding.

A required read may be waived only by a named `EXEMPTIONS` entry carrying the **flow proof** — which code path proves the read is never reached — and the guard fails an unused entry, so the list can only shrink and cannot accumulate. Today that list is one entry (`workflow-lifecycle-live-e2e.pg.test.ts`, whose handoff is a `describe.each` callback boundary the resolver proves only to the shared PG harness store).

**The stated blind spot, so nobody has to rediscover it:** seam classification reads store calls inside the *named enclosing functions* on the merge and sweep paths. A read production adds in a **different function** on the same path is outside the seam and needs a new entry in the validator; the guard will not volunteer it. The second limit runs the other way and is deliberate: an open factory shape (`{ ...BASE, ...overrides }`) is answered by unioning the call site's own argument keys, which over-approximates a file whose cases differ per call — one case supplying a read excuses the file.

Cost, measured on this branch: **~2.5 s standalone**, and the blocking static chain runs **7.57 s with the guard against 7.66 s without it** — the entry adds wall-clock nothing because the chain fans validators out concurrently. `pnpm test:gate` stays green at a 44 s wall clock with the guard in the chain. Run it alone with `pnpm check:merge-fixture-store-surface`; `--report` prints the same findings with exit 0, which is how a repair pass gets a machine-readable census without redening a tree mid-repair.

<!-- FNXC:MergeFixtureStoreSurface 2026-11-17-22:26: RUFU-715 closed the same drift in a third fixture and found two further fixture defects stacked underneath it, which is how a four-case cluster reads as five. Repositioned as a fourth note when RUFU-919 landed the mechanical guard in this section. -->

A fourth note: once the missing read is repaired, expect the fixture's own unfinished business to surface behind it. RUFU-715 found a started-but-never-stopped `SelfHealingManager`, and a settlement barrier that a throwing assertion left parked so `planningContinuationRuns` kept the task's run key and every later case was refused `deferred-in-flight-leak`. Both multiplied one expired wait into a cluster, and both made the file pass alone while failing in a multi-file run. See [the recorded attribution](solutions/test-failures/scheduler-overlap-red-cluster-rufu-715.md).

<!--
FNXC:TestInfrastructure 2026-12-01-16:58 (RUFU-1081):
RUFU-686's own follow-up recommendation named `check:mock-completeness` as the validator to extend for the
"store fake has no method" class. Measured on HEAD it cannot reach it: its BARRELS config validates the
hardcoded `vi.mock` factories for the `@fusion/dashboard` and `@fusion/engine` barrels, and its `testDirs`
are the three `packages/cli/src` test directories plus `packages/dashboard/src/__tests__`. An object-literal
store double under `packages/engine/src/__tests__` is neither a barrel mock nor inside a scanned directory,
so it is invisible there structurally, not by omission. RUFU-1081, the card specced to build a third guard
for this class, found both of its prescribed guards already landed (this section's validator from RUFU-919
and the duplicate-key validator documented above from RUFU-932) and so built neither; a second reader over
the same population is the overlap its own intake forbids. The paragraph below records the boundary where a
planner will read it rather than in a task document.
-->

**The validator that is *not* this class's guard:** `pnpm check:mock-completeness` checks barrel-export parity against hardcoded `vi.mock` factories in the CLI and dashboard test directories, never an inline store fake. When a fixture store stops answering a read production performs, the machine that refuses it is `check-merge-fixture-store-surface` (this section) and, for a key declared twice inside one fake, `check-no-duplicate-test-object-keys`; widening `check:mock-completeness` to reach object literals would mean rewriting it into a different validator rather than extending it, which is why this class has its own file.

## Fresh-worktree dist bootstrap

`pnpm test` auto-runs `scripts/ensure-test-artifacts.mjs` to rebuild missing/stale dist artifacts. Dashboard and `dependency-graph` package lanes auto-bootstrap too. If you hit opaque `Failed to resolve import "./cli-spawn.js"` (or similar), treat it as bootstrap regression against FN-4605 — don't work around with a manual `pnpm build`.

Public `@fusion/core` exports consumed by runtime tools should include a literal built-dist guard (for example importing `packages/core/dist/index.js`) when package test aliases otherwise resolve `@fusion/core` to source.

## Engine static process guards

<!-- FNXC:EngineProcessRules 2026-06-26-03:58: FN-7056 adds a focused static guard for user-configured command paths. Keep the protected-path registry in the test file, not as a whole-file execSync ban, because engine git plumbing still has legitimate deterministic execSync uses. -->
`packages/engine/src/__tests__/user-configured-command-no-execsync.test.ts` guards user-configured command execution helpers against accidental `execSync` usage or dropped async bounds. Its registry covers verification helpers, `fn_run_verification`, executor configured-command execution, merger post-merge script execution, routine command execution, and the native/bubblewrap/sandbox-exec sandbox backends. Each protected slice must keep the appropriate bounded async safeguard (`timeout`/`timeoutMs`, `maxBuffer`, or `maxLifetimeMs`). The test intentionally slices named function bodies instead of scanning whole files; deterministic git-plumbing `execSync` in merger/self-healing/already-merged/integration/worktree-prune paths and the executor git ancestry check are explicitly out of scope.

## FNXC future-date advisory

<!-- FNXC:FnxcStampHygiene 2026-08-01-01:30: The baseline ratchet prevents new future stamps but cannot say whether a tolerated stamp is physically plausible. Keep the advisory non-blocking so existing authors' records are visible without forcing a mass rewrite. -->
`pnpm check:fnxc-future-dates` continues to block new future-dated stamps while reporting a non-blocking advisory for the existing population. It scans only `packages/`, `scripts/`, and `docs/`, classifying each future stamp as **timezone-plausible** (≤26h ahead), **suspect** (>26h through 48h), or **implausible** (>48h). Run `pnpm check:fnxc-future-dates -- --report-anomalies` for a read-only full census grouped by file and area; report mode never writes the baseline or fails the build.

## Lifecycle-column census (report-only)

<!-- FNXC:WorkflowLifecycleColumns 2026-07-30-14:50: added while converting the last of the tracked triage guards. The point of documenting it is the measurement, not the script: the number the workflow-owned-lifecycle program tracked was wrong in three ways at once, and the same mistake is available to any future migration that greps for one string. -->
`pnpm census:lifecycle-columns` reports every comparison against the six legacy column ids
(`triage`, `todo`, `in-progress`, `in-review`, `done`, `archived`) across the packages and plugins
source trees, with comments stripped. It reports **four separate numbers**, and that separation is
the whole value — three of the four must NOT be converted, and every one of them was silently
inside the single tracked figure:

- **COLUMN guards** — the real backlog. A lifecycle decision made by column NAME stops matching
  the moment a board renames a column.
- **ROLE comparisons** — `role === "triage"`, `agentType === "triage"`, `entry.agent === "triage"`.
  These compare an AGENT ROLE. The planner *lane* is named `triage` and keeps that name; U11
  removed only the *column*. These must NOT be converted — renaming the role silently empties the
  planner's prompt template and mis-binds its model markers.
- **STATUS comparisons** — `step.status === "done"`, `goal.status === "archived"`,
  `feature.status === "done"`. `StepStatus` is `pending | in-progress | done | skipped`, and
  missions, goals and features carry their own statuses; three of those names collide with column
  ids. This is the largest correction the census makes — 182 sites, inflating `done` by 105 and
  `in-progress` by 49. Converting one is a category error: asking which column carries the
  `complete` trait about a STEP's status would stop the step reading as finished.
- **DELIBERATE-LITERAL** — reviewed sites whose literal is correct, with the reason recorded at the
  site rather than in a list that can drift from it. Grep `DELIBERATE-LITERAL` to enumerate them.

Why it exists: the program tracked its remaining work by grepping `=== "triage"`, and that count
was simultaneously too low (six ids exist; `triage` was under 4% of the total, and the pattern was
anchored on locals named `column`, so real guards on `from` and `originColumn` were invisible) and
too high (12 role comparisons and 182 entity-status comparisons counted as backlog). A count that is
wrong in both directions sends work to the wrong files and hides the files that need it.

The two non-column classes are recognised structurally, not by a name list, because names are
unbounded and a name list was already wrong twice (`sessionPurpose`, `surface`). `AgentRole` is
`triage | executor | reviewer | merger` and `StepStatus` is `pending | in-progress | done | skipped`;
the members that are NEVER column ids (`executor`/`reviewer`/`merger`, `pending`/`skipped`) identify
which vocabulary an expression belongs to whatever its variable is called.

**The classifier is AST-based** (`scripts/lib/lifecycle-column-census-ast.mjs`, `ts.createSourceFile`),
because three people measured this backlog with three greps and got three different answers for the
role bucket (6, 8, 12). A regex cannot tell a column guard from an agent role, a session purpose, a
surface name, a step status, or a comment. The parser also sees shapes no per-line pattern can:
multi-line comparisons, literal-on-the-left, loose equality, and JSX. The text classifier is kept
beside it as an independent second implementation — `--compare` asserts the parser is a strict
SUPERSET of the regex (measured +6, all real) and FAILS if the regex ever finds something the parser
misses, which would mean the parser has a blind spot and its count cannot be the bar.

What the parser still cannot do, stated rather than implied: without a full type-checker program it
cannot prove a receiver is column-typed, so classification remains evidence-based (receiver name plus
the vocabulary its siblings use). That is why the four classes are reported separately and never
netted — a wrong classification stays visible instead of silently moving the bar.

`--json` emits the machine-readable form. `--strict` compares per-file counts against
`scripts/lib/lifecycle-column-census-baseline.json`:

- a **rise** fails hard — that is the ratchet's purpose, "no new guards";
- a **drop** reports that the baseline can be tightened and exits 0 without writing it.

<!-- FNXC:LifecycleColumnCensus 2026-08-01-23:23: Plain strict verification must stay read-only. Drops often
come from another merge and should not redden the gate, but a check that rewrites the baseline turns every
reader into an uncredited author. `--exact` catches drift at the pinned end state; explicit baseline recording
keeps the diff attributable to the change that reviewed it. -->
A dropped baseline must be **deliberately re-recorded and committed** with
`--strict --update-baseline`. `--strict --exact` restores hard failure on a drop, for the end state where the
count is pinned and any divergence is a real event. `--strict --update-baseline` re-records unconditionally
and prints `ACCEPTED RISES`, which is the only way to record a rise deliberately.

<!-- FNXC:LifecycleColumnCensus 2026-09-15-15:11: The PR-only ratchet let main-line drift
accumulate unseen until an unrelated pull request inherited the failure. Keep post-merge observation
separate from the merge gate while making the same strict command visible at the introducing commit.

FNXC:LifecycleColumnCensus 2026-09-20-03:41: Main-push visibility must retain a failing ratchet step
without becoming branch protection. The independent Full Suite job runs the same strict package command
without continue-on-error, so the introducing merge records drift while PR Checks remains the blocker. -->
The strict ratchet runs in the `Lint` job of `PR Checks` on `pull_request` and in the independent
`lifecycle-ratchet-drift` job of `.github/workflows/full-suite.yml` on pushes to `main`. Both invoke
`pnpm check:lifecycle-columns`; the Full Suite step must not use `continue-on-error`, while the workflow
itself remains a non-blocking post-merge observer rather than a required PR check. Locally it runs as
the strict policy step of `pnpm verify:fast` (RUFU-915): a risen column guard fails that lane on the
author's machine instead of first turning an innocent PR's Lint step red. `pnpm lint` does **not**
run this census. Resolve every rise by converting it to a live workflow-resolved check or adding a
declaration-leading `DELIBERATE-LITERAL` marker with its reason, then re-record the baseline with
`--strict --update-baseline` in the same change.

<!-- FNXC:LifecycleColumnCensus 2026-11-12-15:57 (RUFU-546): the census scores an INERT resolver
conversion as a win, and the two checks that catch it are in no local command anyone runs routinely.
Recorded in the run matrix because their absence from it is what makes the false green reachable. -->
**A conversion also has to be real, and two other ratchets decide that — the census itself cannot.**
The census counts comparisons against legacy ids, so a "conversion" that removes the id without routing
real board data through the guard lowers the number while behaving exactly as the literal did. Two
scripts own the two shapes:

- `pnpm check:inert-flag-seams` (`scripts/check-inert-flag-seams.mjs`) fails a conversion that adds a
  trailing **optional** lane/flag parameter (or component prop) that no production call site supplies —
  a literal `undefined` is not a supply. It is a blocking `Lint` step (`"Inert lane/flag seams"`) in
  `.github/workflows/pr-checks.yml`. Nothing local runs it: not `pretest`, not `pretest:full`, not
  `test:gate:static`, not `pnpm lint`, not `verify:fast`. Component props are covered separately by
  `packages/dashboard/app/__tests__/resolved-flags-seams-have-suppliers.test.ts`.
- `pnpm check:inert-sync-lanes` (`scripts/check-inert-sync-lane-conversions.mjs`, own ledger
  `scripts/lib/inert-sync-lane-baseline.json`) fails a guard fed by a **synchronous** resolver that
  always answers the default workflow under PostgreSQL (`store.resolveTaskWorkflowIrSync`). It is a
  member of `test:gate:static`, so locally it is reached only through `pnpm test:gate`; it is not a
  standalone `pr-checks.yml` step and not in `pretest` or `verify:fast`. A **rise** must be fixed by
  changing the conversion shape — resolving asynchronously, or carrying the resolved lanes on the
  payload — never by re-recording that ledger, which the script itself names as "the same false green
  one layer up".

Consequence for anyone converting a guard: `pnpm lint`, `pnpm test` and `pnpm verify:fast` exercise
neither path, so both scripts have to be run explicitly as part of the change. They are separate
ledgers from the census baseline — a re-record of one is not a re-record of the other.

The regression suite is `packages/engine/src/__tests__/lifecycle-column-census.test.ts`. It pins
each form the census must catch (all six ids, non-`column` locals, single quotes, negation,
multiple hits per line) and each it must not (role comparisons, comment prose, trailing line
comments, marked sites) — plus that one marker cannot launder a distant guard in the same file.
The CLI additionally exits non-zero on an empty file list, because a guard that reports success
without checking anything is worse than no guard.


## The review-lane dispatch invariant

<!-- FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205 Steps 3-8): the invariant, its buckets, and the closure signal a reviewer must assert. Read this before debugging "the reviewer never showed up": the pre-fix platform had no writer for the reviewer-run ledger at all, so "no reviewer work" was unsurveyable rather than rare. -->

**The invariant:** a card entering a review-lane column acquires reviewer work within one sweep
interval. *Reviewer work* means a `task_reviewer_runs` ledger row **and** the backing reviewer-role
`agent_runs` activity. An activity-log line, a chat message carrying a verdict, or a ledger row with
no session behind it satisfies none of this.

**A dispatch is only real when reviewer work starts in-process (mode 2).** `ReviewDispatchSweep`
(`packages/engine/src/scheduling/review-dispatch-sweep.ts`) begins the review by calling the engine's
in-process launcher, `HeartbeatMonitor.executeHeartbeat()`, which inserts the backing `agent_runs`
row in the engine's own process. Dispatch must never record an intent and wait for the reviewer
agent's own patrol to collect it: a ledger row in a live status with no visible session after
`DEFAULT_REVIEW_START_LATENCY_MS` (120,000 ms) is bucket **B6** — counted as a stall and healed by
the same sweep — and a B6 re-dispatch goes through the identical immediate-start path, so
`B6 → dispatch → B6` cannot loop; past `DEFAULT_REVIEW_MAX_ATTEMPTS` (3) the card parks loudly.

**The reviewer's heartbeat silence is not the signal, and a faster patrol is not the fix.** Closure
assertions key on the ledger row plus reviewer-role `agent_runs` work, never on `agent_heartbeats`
rows for the reviewer — the sweep, not the reviewer's timer, is the trigger, so a reviewer that never
self-wakes is the expected shape and proves nothing either way. The live reviewer's patrol interval
is 21,600,000 ms (6 h) and is deliberately **unchanged**; reconfiguring that dial is out of scope.
This also retires a contradicted intake claim: STAS-204 reported the Code Reviewer as having "ZERO
rows in `agent_heartbeats` ever" — measured live it has 4,413 heartbeat rows with
`heartbeatIntervalMs = 21,600,000` and `enabled = true`. The 6 h figure is a blackout window between
patrols, not an absent timer.

**Buckets, first-match order, actionable set.** Every review-lane card lands in exactly one bucket,
first match wins: `E2 → E4 → E1 → E3 → B4 → E5 → B6 → B2 → B7 → B3 → B5 → B1`.

| Bucket | Persisted state | Disposition |
| --- | --- | --- |
| E2 paused | `paused === true` | skip — no reviewer work is owed |
| E4 no-reviewer | zero enabled reviewers | fail loud, never pick a substitute agent; the durable record is `task:review-dispatch-declined` |
| E1 review-level exclusion | review level None/0, or Plan-only with plan review satisfied | skip |
| E3 nothing-reviewable | in review with no reviewable step, or a recorded nothing-reviewable outcome | fail loud, invent no review |
| B4 running-live | open attempt **corroborated** by a live reviewer session on this exact card | skip, healthy |
| E5 recorded refusal (`capability-declined`) | reviewer-run closed as `lane-capability-declined:<assignmentPolicy>/[<roles>]` for every enabled reviewer, no live run, no verdict | withhold dispatch, name it on the card once per policy episode; **not** a park, and a distinct count from `reviewer-busy` |
| B6 dispatched-no-work | live ledger row, no backing session, past the start-latency threshold | stall — re-dispatch on B3's budget |
| B2 dispatched-no-verdict | a review that genuinely ran and never got a verdict (upstream Fusion#1946) | skip + log; operator hatches only, never fabricate a verdict |
| B7 no-usable-model wait | the newest terminal ledger row carries the `no-usable-model:` failure prefix (the provider's 400 "Model is unavailable" on every candidate model, RUFU-916) and the durable exponential re-probe window (BASE 15 min, CEILING 4 h) is still open | named wait — skip, never `parked`, never charged to `unfinishedAttempts`; when the window closes the card falls through to the ordinary exhausted-ledger arms and is re-probed. Counted through `task:review-no-usable-model`; announced once per episode window on the card |
| B3 failed/crashed/stale | terminal-failed attempt, or a corroborated session that crashed/went stale | bounded re-dispatch, then park |
| B5 unclassifiable | anything no predicate above accepts (e.g. two rows simultaneously live) | fail loud, name it — never "healthy" |
| B1 row-absent | no ledger row for the current cycle | **dispatch** |

Actionable stall set = **B1 + in-budget B3 + in-budget B6 + B5** — never "everything in review",
which would over-count healthy B4 and under-count what a deploy actually starts. B7 is a named wait, not
an actionable stall: it defers on a measured window, exactly like E5 defers on a refusal. The reconciliation
identity `review-lane total = B1+B2+B3+B4+B5+B6+B7+E1+E2+E3+E4+E5` (each card ID exactly once) is the
under-count guard: a snapshot that does not reconcile is invalid, not merely incomplete. An empty
actionable set is **not** proof of anything; record `NO LIVE CASE OBSERVED — NOT PROOF`.

<!-- FNXC:ReviewLanePool 2026-11-20-03:13 (RUFU-530): RUFU-530 shipped review dispatch over a SET of reviewer
slots. Before this edit the section stated the pre-change contract in two places: `E4` covered every pool size
except exactly one enabled reviewer, and the lane cadence was justified by a sole reviewer whose single session
could receive a single card each tick. Both asserted the opposite of the shipped code, and the second named a
ceiling an operator could not raise. Requirement recorded here: the enabled-reviewer pool IS the lane's
concurrency, `DEFAULT_MAX_DISPATCHES_PER_TICK` is only a ceiling above it, one live session per reviewer is
the rule that survived the change, and `E4` means zero enabled reviewers only. -->

**More than one enabled reviewer is capacity, not a refusal.** The pool is every enabled, non-ephemeral
agent carrying the `reviewer` role (`resolveReviewerPool`), and each member is one dispatch slot, so two
enabled reviewers review two cards at once. `E4` names zero enabled reviewers and nothing else; it is the
only reviewer state that declines the lane, and its durable record is `task:review-dispatch-declined` with
reason `no-enabled-reviewer` (RUFU-478) — named here as a pointer to that contract, not re-implemented by
this section. A pool of two or more logs one rate-limited line naming the ceiling it makes available:
`Review lane pool: N enabled reviewers, so up to N concurrent reviews (one session per reviewer).`

**Reviewer-slot contract, in this order** (`resolveReviewSlot`, resolved before the bucket ladder sees a
run). **(1)** A reviewer already running THIS card keeps it: its own run is handed to the classifier, so the
card is `review-in-flight` and no second session opens. **(2)** Otherwise the first reviewer not already
allocated earlier in this tick and holding no run takes the card, and it is handed `activeRun: null` — that
null is what authorises a dispatch, so handing a busy run here would serialise the pool back to one.
**(3)** A lane whose capability refusal is on record for this card is not re-offered it: arms 2 and 3 skip
it, while arm 1 stays deliberately unfiltered because a lane running the card is a fact about a live session.
**(4)** When every member is allocated or busy the card is counted, never dropped: a card with a live
attempt is `reviewer-busy`, and a card with no attempt yet stays `never-dispatched` while the tick's own
`!free` guard withholds the dispatch. Neither shape is ever `no-reviewer` — that bucket belongs to an empty
pool alone.

**Cadence and thresholds, all derived and none tunable to hide a problem:** one shared scheduler tick
of 15,000 ms (`DEFAULT_REVIEW_TICK_MS`, equal to `pollIntervalMs`, not a competing timer); a 30,000 ms
handoff-settle grace (two ticks, 2,880x below the 86,400,000 ms `inReviewStalledThresholdMs` gate
`surfaceInReviewStalled` still owns with its observation-only contract intact); the 120,000 ms
start-latency bound above; 3 attempts; and at most `DEFAULT_MAX_DISPATCHES_PER_TICK` (4) dispatches per
tick, which is a ceiling ABOVE the reviewer pool rather than the lane's concurrency — the pool of enabled
reviewers is the concurrency, because a reviewer allocated earlier in the same tick or already holding a
run is never given a second card, one live session per reviewer being the rule that survived the change
(`startRun` fails an existing active run before starting another). Eligibility
is re-derived from persisted state every tick — lane, `paused`, ledger, live run — never from process
memory, so a restart re-derives the same decisions and the `task_reviewer_runs_live_unique` partial
index makes a concurrent second dispatch a no-op.

### Running these tests

```bash
# classification + timing (38 tests per engine project, 76 across both engine projects)
pnpm --filter @fusion/engine exec vitest run src/__tests__/review-lane-dispatch-sweep.test.ts --silent=passed-only --reporter=dot
# pool routing rules: resolveReviewSlot arms and pool resolution (8 tests)
pnpm --filter @fusion/engine exec vitest run src/__tests__/review-lane-pool-dispatch.test.ts --silent=passed-only --reporter=dot
# dispatch proof against a real PostgreSQL store: entry-path attribution, the live-slot index,
# and the two-reviewer pass that sends two cards to two reviewers (12 tests)
# identity comes from the URL userinfo, else PGUSER/PGPASSWORD, else this OS user; a cluster
# provisioned by `pnpm pg:test:up` answers as this OS user, so no PGUSER pair is needed here
FUSION_PG_TEST_URL_BASE="postgresql://<host>:<port>" \
  pnpm --filter @fusion/engine exec vitest run src/__tests__/review-lane-cli-entry-dispatch.pg.test.ts --silent=passed-only --reporter=dot
pnpm --filter @fusion/core exec vitest run src/__tests__/postgres/review-lane-entry-lifecycle.pg.test.ts --silent=passed-only --reporter=dot
```

Every line above was observed to run the file it names. That is worth stating because these are
`@fusion/engine` files: a `--filter @runfusion/fusion` run of the same paths matches **zero** files, since
that package's vitest `include` only sees `src/**` inside `packages/cli`, and a zero-file run reports green.
The engine's curated gate list carries `review-lane-dispatch-sweep.test.ts`, which is the confirmation that
these paths belong to `@fusion/engine`.

<!--
FNXC:PgGateLaneRefusal 2026-11-30-23:36 (RUFU-1041):
This passage told a reader that a headless gate pass proves nothing because the PG files skip. Half of
it went stale the moment the blocking lane learned to refuse: the sentence still had to keep the
"prove execution by the reported count" advice, which is the part that survives any disposition change.
-->
The engine's own `.pg.test.ts` file follows the engine's Postgres convention: it skips when no server is
reachable, because it is not a blocking carrier, so a headless `test:gate` pass is **not** evidence it ran.
The files of `test:pg-gate` no longer skip on an unreachable or credential-refusing target - that
lane is the sole blocking carrier and now refuses instead, exiting non-zero with a named reason (see
**PG lane execution refusal** above). Either way, prove the Postgres lanes executed by the reported test
count - measured 13 across the three files of `test:pg-gate` before the 0098 anchor canary joined the
lane in RUFU-1227 (12 in the engine entry-path file, 4 in the core entry-lifecycle file), and one more
in the anchor canary since - never by a green check mark on a skipped file, and in the gate lane read the
one line the wrapper always prints (dated example, from before RUFU-1227 widened the lane to four files):
`pg-gate execution evidence: lane=test:pg-gate files=3 total=13 executed=13 skipped=0 verdict=passed`. The cheapest way to get a target that authenticates is
`pnpm pg:test:up`.

Give
`FUSION_PG_TEST_URL_BASE` a throwaway server with admin DDL: on Linux, **export**
`FUSION_PG_TEST_URL_BASE=postgresql://localhost:<free port>` (a port nothing is listening on — `ss -ltn`
answers that) with **no** database path appended and **then** run `pnpm pg:test:up`, which provisions that
port and prints the same export line back. Passing `--port` without exporting first does not repoint the
harness probe — it measures the default server and refuses. The machine's global PostgreSQL default `localhost:5432` refuses
this OS user (and since RUFU-848 `pg:test:up` refuses to provision on it at all), and the engine's embedded instance is never a test database.

**Three checks were already red at the deployed pin and are not this change's.** When this work
landed, `schema-applier.test.ts` failed 7 assertions (FN-227 added migration `0071` without updating
the test's hardcoded inventory, and its patchnode ensure step re-runs `0071`'s DDL against a fixture
whose baseline lacks `fusion_assign_project_id()` → Postgres 42883), and both `check-lane-wiring` and
`lifecycle-column-census --strict` reported pre-existing violation lists. Attribute before chasing:
run them at a known pin with `git checkout --detach <sha>` and diff the output against HEAD — an
empty diff plus a changed file-scan count means your commit added nothing.

## CLI `fn task move` writes the shared store directly — by design, and covered anyway

<!-- FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205 Step 6): STAS-204 asked for the CLI-direct-DB path to be "routed or documented". It is documented, because routing it would be a cross-process refactor of a write that already lands in the right database. What matters is recorded here so nobody re-litigates it, and so the validator named in the ticket is not mistaken for a guard over this path. -->

`fn task move` never contacts the daemon. `packages/cli/src/commands/task.ts` resolves a project
context whose store boots through the PostgreSQL startup factory (`createLocalStore`, `task.ts:191`)
and calls `context.store.moveTask(id, column, { moveSource: "user" })` (`task.ts:1496`). The CLI
bundle LINKS core's `moveTaskInternalImpl` and runs it in its own process against the shared
database, so the mutation is complete when the command exits — there is no daemon round trip to
route through. Live evidence: STAS-201's 2026-09-08 12:06:20.317Z entry, whose
`run_audit_events.metadata.callerStack` places every frame of the mutation inside
`packages/cli/dist/bin.js`.

**This does not violate `scripts/check-cli-runtime-routing.mjs`.** That validator polices
*picker-provider* admission — the dashboard's `configuredProviders` census against
`cli-provider-routing.ts` — not task-move routing. It is not violated by the CLI writing the store,
and it was never going to detect it; the assumption that it guards this path is wrong at the
deployed HEAD.

**The consequence, and why the direct path is safe to keep.** Because the CLI and the daemon share
one codepath, everything that makes review dispatch reliable is placed where both must pass: the
lifecycle event is appended inside the move transaction at the store chokepoint, and reviewer
dispatch is derived from **persisted lane state** rather than from the identity of the caller. The
sweep reads the board, never `moveSource`, so a CLI-written move, a dashboard drag, and an
automation move are the same candidate. Routing CLI moves through the daemon would add a network
boundary and a privileged endpoint without making the invariant hold one bit better.

**Attribution still survives the direct write, but not in the lifecycle log.** Lifecycle events
name the `moveSource`, never the caller. The frame-level record is
`run_audit_events.mutation_type = 'task:handoff-invariant-violation'` with
`metadata.callerStack`, written at `packages/core/src/task-store/moves.ts:1291` when a card crosses
into review without a recognized entry. Closure assertions must key on that row.

**Proof artefact:** `packages/engine/src/__tests__/review-lane-cli-entry-dispatch.pg.test.ts`
drives the CLI's literal call against a real PostgreSQL store and then ONE sweep tick, asserting
(a) the violation event carries a non-empty `metadata.callerStack` naming the writing frame, and
(b) the card acquires reviewer work on the first eligible tick — on the default vocabulary and on a
renamed one, with a WIP-lane control and a no-reviewer (E4) control. It is a `.pg.test.ts` lane file,
so it self-skips when no PostgreSQL is reachable and does not affect the merge gate; run it with
`FUSION_PG_TEST_URL_BASE=<url> pnpm --filter @fusion/engine exec vitest run src/__tests__/review-lane-cli-entry-dispatch.pg.test.ts`.
Writing it earned its keep immediately: the first real-INSERT caller exposed that
`OpenReviewerRunInput.boardId` was typed `string | null` against a NOT NULL `board_id` column, so
every production dispatch would have failed at the ledger write — a defect no faked-ledger unit
test could see.

## Dashboard Availability & Supervised Mode

<!-- FNXC:DashboardAvailability 2026-06-30-23:20: The dashboard needs a supervised restart mode for long-lived remote access sessions. Planning parse failures now surface as retryable session errors instead of causing process-level exits. -->

When running the dashboard for extended UX review sessions (e.g., Atlas Notes Jony pass via Tailscale Serve), use the `--supervise` flag to prevent unexpected dashboard exits from leaving the Tailscale endpoint returning 502:

```bash
fn dashboard --project atlas-notes --port 4040 --supervise
```

The supervisor runs the dashboard as a child process with **bounded restart attempts** (one initial run plus up to 3 restarts with exponential backoff: 2s → 4s → 8s). Clean exits (SIGINT, SIGTERM, exit 0) propagate without restart. If the child crashes repeatedly, the supervisor gives up after the retry budget and prints actionable diagnostics including the actual restart command and health-check curl.

**Key invariants:**
- Planning sessions that receive non-JSON AI output persist as retryable error state (not process exit)
- `/api/health` remains available during planning session errors
- Remote Tailscale 502 means the local listener on `127.0.0.1:4040` is absent — restart the dashboard
- Check local health: `curl http://127.0.0.1:4040/api/health`

**Process management guardrails still apply:** The supervisor does NOT use `nohup`, shell kill loops, or unbounded retries. It never kills existing processes on port 4040.

## Dashboard Test Lanes

```bash
pnpm --filter @fusion/dashboard test                # curated app/API quality gate (default)
pnpm --filter @fusion/dashboard test:deep           # exhaustive app + API suite
pnpm --filter @fusion/dashboard test:app            # exhaustive React/jsdom
pnpm --filter @fusion/dashboard test:api            # exhaustive Node API/server
pnpm --filter @fusion/dashboard test:browser-smoke  # local browser CSS/layout smoke
pnpm --filter @fusion/dashboard test:build          # built client output contract
```

Run `test:deep` when changing broad dashboard architecture, shared modal/view infrastructure, or route registration. Run `test:browser-smoke` for layout/responsive/navigation/modal/CSS changes. Run `test:build` for Vite output, lazy-loading, chunking, or client-dist changes.

<!--
FNXC:DashboardBrowserSmokeGateReach 2026-11-23-15:26:
RUFU-1084 records three durable facts about the browser smoke lane that no code comment can carry:
1. CI DECISION: the lane stays LOCAL-ONLY. `grep -rn "browser-smoke" .github/workflows/` returns zero hits, re-measured
   on 2026-11-23 while RUFU-515's footer-menu gates sat unexecuted for 1009 days. It needs a Chromium binary, and the
   blocking PR gate already carries lint, typecheck, build, boot smoke and `pnpm test:gate`. The jsdom shards that DO
   run in CI - only in the non-blocking Full Suite shard on push to `main`, never on a pull request (see 2) - hold the
   static half of this coverage, so a layout contract can be guarded without a browser.
2. A lane page script is a STRING handed to CDP, so lint, typecheck, build and the gate all stay green while the text
   itself cannot parse. Every page script the lane evaluates is therefore exported as a `create*ProbeSource()` seam
   (`createAlphaDrawerProbeSource`, `createTaskDetailActionsMenuProbeSource`) and
   `app/__tests__/browser-layout-smoke-drawer-portal.test.tsx` compiles each emitted string with `node:vm`. That shard
   is in `qualityAppFoundationUiTests`, so this class executes in CI - but only in the non-blocking Full Suite shard on
   push to `main` (`.github/workflows/full-suite.yml`, `pnpm test:ci:shard`, dashboard lane distribution
   `dashboard-lane`, quality lane `app:foundation-ui`); a red run there is information, not a merge stopper. The
   blocking PR gate proves nothing about this shard beyond its typecheck: `pnpm test:gate` contains no
   `@fusion/dashboard` project, and the gate's only dashboard test-file contact is the `Dashboard test-file typecheck`
   step `pnpm check:dashboard-test-check-budget`, which compiles the same program and refuses any per-file rise over
   the committed baseline - a typecheck, never a test run. A pull request cannot fail on this class; a push to `main`
   can.
3. GATE INDEPENDENCE: `assertSmokeResult` throws and `runSmokeChecks` has no catch, so an abort cancels every gate
   written after it. Order is the only independence the lane has, which is why the Task Detail footer Actions gates
   collect and assert BEFORE the Alpha drawer loop (the collector is a const arrow, so definition and loop move
   together). A gate that cannot run must not be able to hide the gates behind it: measure a lane by its printed
   `ok:` lines, never by its exit code alone.

FNXC:DashboardBrowserSmokeGateReach 2026-12-13-21:52:
RUFU-1191 corrects the claim strength this block stated on 2026-11-23: the replacement for the old "blocks every PR"
wording repeated the same error by claiming the jsdom shard "fails in CI on every PR". Measured truth recorded here:
the blocking PR workflow (.github/workflows/pr-checks.yml) triggers on `pull_request` and its only test invocation is
`pnpm test:gate`, whose composition (root package.json) has no `@fusion/dashboard` project at all. The shard executes
only in the non-blocking Full Suite workflow (.github/workflows/full-suite.yml, `push` to `main`,
`pnpm test:ci:shard`), which is advisory by design and must never be added to required checks. The gate's only
dashboard test-file contact is the `Dashboard test-file typecheck` step `pnpm check:dashboard-test-check-budget`
(RUFU-825 replaced the raw `tsc --noEmit -p tsconfig.test-check.json` invocation with this budget-guarded step); it
is a typecheck that enforces no per-file rise, never a test run. Invariant: measure a CI claim by which lane actually
runs the work - the same discipline item 3 teaches for the browser lane's printed `ok:` lines.
-->
The browser lane is local-only by decision, not by omission, and it prints an `ok:` line per gate it actually evaluates. When a run exits non-zero, read which lines printed: four `ok:` lines plus one abort is not the same fact as four gates passing, and for 1009 days the lane's exit code was read as though it were.

<!-- FNXC:DashboardStyling 2026-06-19-00:00: FN-6693 promotes the dashboard-wide raw-CSS token-validity guard because jsdom does not resolve custom properties; run `app/__tests__/dashboard-css-token-validity.css.test.ts` with the CSS contract tests when adding component CSS variables or remapping design tokens. -->
The dashboard CSS contract lane includes `app/__tests__/dashboard-css-token-validity.css.test.ts`, which scans raw component/app CSS and fails any `var(--token)` reference that is not defined by CSS, assigned by React inline style, or explicitly allowlisted as runtime-local. Run it with `component-css-no-raw-rgba`, `dashboard-component-color-tokenization`, and `text-token-canonicalization` when touching design-token usage.

<!-- FNXC:CommandCenterTesting 2026-06-18-23:10: FN-6680 proved Command Center mobile chart regressions can pass jsdom because jsdom does not compute flex/grid layout, aspect-ratio, clamp(), min-content shrinking, overflow widths, or resolved heights. -->
<!-- FNXC:CommandCenterTesting 2026-06-19-02:09: FN-6685 added a real emitted-CSS `[data-smoke="command-center-charts"]` fixture so recharts pie/line/empty states are measured in Blink at mobile and desktop breakpoints, including lazy Command Center CSS chunks that index.html does not link directly. -->
Command Center responsive chart fixes need evidence beyond jsdom. Keep the jsdom scroll-owner tests for rule/structure coverage, but pair them with `packages/dashboard/app/components/command-center/__tests__/CommandCenter.mobile-chart-layout.test.ts`, which reads the co-located Command Center CSS files directly and asserts the mobile shrink/height/border rules that real layout depends on. For visible defects, also capture a real browser/device (or headless Chrome/Blink) reproduction with `scrollWidth > clientWidth`, zero/clipped `clientHeight`, or stretch measurements; do not close a Command Center mobile chart bug on jsdom-green assertions alone. The local `pnpm --filter @fusion/dashboard test:browser-smoke --require-browser` lane now includes `[data-smoke="command-center-charts"]` and gates representative Command Center recharts pie, line, and empty states at 390×844 mobile plus desktop viewports for visible SVG/container height, overflow containment, empty-state text, and chart scroll-owner violations.

The same required-browser lane also measures the Agents Overview fixture at 390×844 mobile and 1280×700 short-desktop viewports. It verifies the real Active Agents scroll owner overflows, reaches the final card after scrolling, preserves sibling Agents content, avoids horizontal page overflow, and leaves the metrics-only empty state unclipped.

<!-- FNXC:DashboardBrowserSmoke 2026-08-10-19:25: FN-8952 derives Quick Add Save smoke fixtures and their assertion count from shipped locales and tasks.save catalogs, so adding a locale cannot desynchronize the Chromium layout contract. -->
The Quick Add Save fixtures at the supported 300px minimum derive both their locale set and expected count from `SUPPORTED_LOCALES` plus each shipped `tasks.save` catalog entry; adding a locale needs no smoke-script edit. The fixture HTML escapes catalog labels to preserve React-equivalent text rendering, and `browser-layout-smoke-fixture.test.ts` uses an injection seam to guard locale derivation drift, missing translations, and escaping in the fast jsdom lane.

The shared mobile/tablet overflow-containment net lives at `packages/dashboard/app/__tests__/dashboard-overflow-containment.test.tsx`. It covers board/kanban columns, task-detail modal shell, workflow/simple workflow editors, and Activity Log modal at mobile, tablet, and landscape-phone breakpoints. Run it directly when touching dashboard viewport containment or shared modal/workflow CSS:

```bash
pnpm --filter @fusion/dashboard exec vitest run --project dashboard-app app/__tests__/dashboard-overflow-containment.test.tsx --silent=passed-only --reporter=dot --exclude '**/build-output.test.ts'
```

`pnpm --filter @fusion/dashboard test` runs the curated app/API quality gate through
`packages/dashboard/scripts/run-quality-tests.mjs` (FN-6308). The orchestrator keeps
the historical app/API quality split and the curated/backfill lane boundaries, but
schedules independent lanes with bounded process concurrency instead of chaining every
Vitest launch sequentially. Each lane still runs through
`packages/dashboard/scripts/run-vitest-with-heap.mjs --heap=6144`; do not bypass that
wrapper or recombine the jsdom-heavy app/API projects, because the old combined run
was SIGKILLed by heap pressure under workspace worker budgeting. The top-level
`pretest` artifact bootstrap runs once before the orchestrator; lane subprocesses must
not re-run `scripts/ensure-test-artifacts.mjs`.

Use the exact aggregate command below to attempt all 15 app/API lanes, including after
one or more lanes fail:

```bash
pnpm --filter @fusion/dashboard test -- --all
```

pnpm forwards that invocation as `-- --all`; the quality runner deliberately removes
only the leading package-script separator and still rejects genuine unknown options.
`--no-fail-fast` is an equivalent aggregate alias. Without either alias, the default is
fail-fast for quick local feedback: remaining lanes are reported as **NOT RUN** with
**UNKNOWN** status, never as passing. Aggregate mode attempts every lane exactly once;
any failed or signal-terminated lane keeps the command nonzero and is named in the
final failure summary. It must never print an all-passed summary when any lane failed.

<!-- FNXC:TestInfrastructure 2026-06-21-12:21: FN-6854 applies the dashboard heap-runner pattern to the engine affected-package lane because a wide `vitest --changed` fan-out selected hundreds of real-git-heavy engine files and could be OS-SIGKILLed by heap pressure before Vitest returned a verdict. Keep the engine lane isolated, heap-capped, and lower-worker rather than raising concurrency or widening timeouts.

FNXC:TestInfrastructure 2026-06-21-16:28: FN-6877 applies the same changed-mode envelope to the dashboard scoped affected lane because FN-6874 showed App/jsdom changed runs could be OS-OOM-killed even with inbound test concurrency already set to 1. Keep the per-lane watchdog finite and outside the env; the envelope is a heap-pressure guard, not a hang-budget increase.

FNXC:TestInfrastructure 2026-06-25-18:58: FN-7026 caps scoped affected watchdogs below the default 15min workspace verification timeout. A stale comparison base can make `vitest --changed` select thousands of live, git-heavy engine tests; the script watchdog must fail first with diagnostics instead of letting the executor kill root `pnpm test` and restart the whole sweep. -->
When `scripts/test-changed.mjs` runs affected-package `vitest --changed` scopes, `@fusion/engine` and `@fusion/dashboard` are each split out from other scopable packages into their own dedicated memory-envelope run: `NODE_OPTIONS=--max-old-space-size=6144` plus `FUSION_TEST_TOTAL_WORKERS=1`, `FUSION_TEST_CONCURRENCY=1`, and `VITEST_MAX_WORKERS=1`. All other scopable packages remain in the shared non-envelope group, and packages without a Vitest config still fall back to their package `test` scripts. The envelopes use a scoped affected watchdog ceiling below the default workspace verification timeout, so the expected failure mode is a normal Vitest pass/fail or script watchdog timeout, not raw pnpm `SIGKILL` or executor timeout restart. Re-measure with a wide changed selection (for example a dirty `packages/core/src/index.ts` boundary edit for engine, or an App/jsdom-affecting dashboard diff) before changing either envelope.

<!-- FNXC:TestInfrastructure 2026-06-25-14:30: wide `vitest --changed` fan-out guard. The 1-worker envelope above fixed OOM but NOT wall-clock: `vitest --changed <base>` does unbounded transitive graph expansion, so one hub source edit (measured: a `packages/engine/src/self-healing.ts` change selected 8393 matched test entries; just *listing* them took ~79s) runs ~the full suite at one worker and blows past the engine's 15-min per-task verification timeout (`VERIFICATION_TIMEOUT_WORKSPACE_MS=900_000`). The engine then SIGKILLs `pnpm test` mid-run and restarts the task, stacking 15-min timeouts (~9 observed in one task). The fan-out only triggers when a NON-test source file in the package's module graph changes, so the guard keeps the bounded contract: for engine/dashboard, a changed source file in-graph makes the lane run ONLY the directly-changed test files and delegate wider coverage to the merge-gate suite (which runs first in changed mode), mirroring the reverse-dependent blast cap; a test-file-only diff still runs `vitest --changed`. `pnpm test:full` is the explicit full sweep. Implemented via `changedSourceFilesAffectingPackage` in `scripts/test-changed.mjs`; do not "fix" this by raising workers or widening the watchdog. -->
For the heavy envelope packages this lane is additionally bounded against wide `vitest --changed` graph fan-out: when a changed non-test source file falls in the package's own dir or any transitive workspace-dependency dir, the affected lane runs only the directly-changed test file(s) and delegates the rest to the merge-gate suite, so a single hub edit can no longer expand into a near-full suite that exceeds the 15-min verification timeout. Pure test-file changes still run the normal `vitest --changed` scope.

Concurrency knobs:

- `FUSION_DASHBOARD_TEST_CONCURRENCY` controls dashboard quality lane process
  concurrency, defaulting to `2` and hard-capped at `2` to preserve the measured heap
  budget.
- Per-lane heap is fixed at `6144` MiB by the orchestrator. Treat any code change that
  makes this configurable or increases it as risky and re-measure for OOM/SIGKILL before
  landing.
- `FUSION_TEST_TOTAL_WORKERS` / `FUSION_TEST_CONCURRENCY` (or targeted
  `VITEST_MAX_WORKERS`) still bound Vitest thread fan-out inside each process via
  `computeMaxWorkers`; do not raise them casually for dashboard/jsdom runs.

New test files under `app/**` or `src/**` are picked up automatically by the
**backfill lanes** (`dashboard-app-quality-backfill` / `dashboard-api-quality-backfill`),
which include the broad globs and exclude only the files an explicit curated lane
already runs plus the skip-list. You do not need to register a new file by hand for
it to run — the curated-gate hole that silently skipped unenumerated files is closed
(see "Curated-gate completeness" below). Add a file to a curated `qualityApp*`/`qualityApi`
list only when you want it in a specific fast lane rather than the backfill catch-all.

## When a dashboard element is "missing", probe before theorising

`getByText` / `getByRole` failures name the element that was not found, which is almost never where
the fault is. Three separate causes in `App.test.tsx` and `board-mobile-view-switch.test.tsx` all
presented identically as a missing element, and in each case the DOM looked healthy:

| what the test said | what was actually wrong |
|---|---|
| `Unable to find "+ New Task"` | `ListView` rendered its workflow SKELETON, which carries the same `list-view` class as the real body, so the preceding `waitFor(".list-view")` passed |
| `Unable to find role="heading" "New Task"` | `NewTaskModal` THREW — an incomplete `vi.mock` was missing `isShortViewport` — and an `ErrorBoundary` swallowed it |
| `Unable to find [data-testid="switch-to-board"]` | an uncaught render error unmounted the entire React root; the DOM was empty three lines earlier |

**Three theories were offered for these before any probe, and all three were wrong** ("the board
renders nothing", "i18n is returning keys", "the FloatingWindow rework"). Three probes each landed
the cause on the first try. The technique is simply to print what is really there at the failing
assertion:

```ts
// eslint-disable-next-line no-console
console.log(
  "PROBE testids:", JSON.stringify([...document.querySelectorAll("[data-testid]")]
    .map((e) => e.getAttribute("data-testid")).slice(0, 12)),
  "| boundary:", document.querySelector('[class*="error-boundary"]')?.textContent?.trim() ?? "none",
);
```

What each signal means:

- **an `error-boundary` class in the DOM** — a component threw and the boundary ate it. Read its
  text; for a mock-related throw it names the missing export exactly.
- **an empty DOM with no boundary** — an uncaught render error unmounted the root. Everything after
  it fails misleadingly, so trust the FIRST failing assertion, not the reported one.
- **the element's container present but its contents absent** — a skeleton or empty state is
  standing in. Check whether the selector you waited on is shared with that state; `list-view` is,
  which is why `list-view-body` exists.

Corollary for writing assertions: **wait on a marker only the real thing has.** A class shared with a
loading or empty state turns "the list rendered" into "something rendered", and the test then fails
one line later against a DOM that looks fine.

## Curated-gate completeness and the skip-list

The dashboard quality gate is a chain of curated lanes plus two backfill lanes.
Together they must execute **every** `*.test.{ts,tsx}` under `packages/dashboard/app`
and `packages/dashboard/src`, or the file must be on the reviewed skip-list. This is
enforced by a guard (CI job `Dashboard curated-gate guard` in `full-suite.yml`, non-blocking):

```bash
node scripts/check-test-inventory.mjs --dashboard-curated
```

It fails when a dashboard test file is neither executed by a quality project nor
skip-listed. The skip-list lives at `scripts/lib/dashboard-curated-skiplist.json`;
every entry needs a non-empty `reason` (empty reasons are rejected). Skip-list policy:

- A file goes on the skip-list only when it genuinely cannot be gated yet — today
  that is pre-existing-failing orphans (tests that were never executed in CI and
  fail in isolation) and `build-output.test.ts` (runs standalone via `test:build`
  after a Vite build). Each carries a one-line reason.
- <!-- FNXC:DashboardTesting 2026-06-14-08:00: Skip-listed dashboard tests need actionable ownership; placeholder IDs block rescue/delete follow-through, so every non-standalone reason cites a concrete Fusion tracking task. --> Every skip-list `reason` for a pre-existing failing/orphaned test must reference a concrete `FN-NNNN` tracking task; if the test is rescued, remove the entry instead of leaving a tracking placeholder.
- <!-- FNXC:DashboardTesting 2026-06-14-10:27: FN-6445 closes the useChatRooms.test.ts tracking drift from FN-6442: a skip-list entry that is already matched by any quality project is not a genuine ungated orphan and would overstate the orphan count. --> The guard rejects any skip-list entry whose file is already executed by a quality project. Remove the entry instead; the skip-list is only for genuinely non-executed files.
- To remove a file from the skip-list: fix the test, confirm it passes under its
  project, delete the skip-list entry. The backfill lane then executes it.
- The skip-list is shared verbatim with `vitest.config.ts`, which excludes the same
  globs from the backfill projects — one source of truth.

## Engine-core gate admission is measured per file, not inherited

The `engine-core` `include` array in `packages/engine/vitest.config.ts` is the merge gate's whole engine-lane
allow-list, and every entry there carries its own admission evidence in the comment above it: what the file
touches (store, network, timers, subprocesses), whether the REDUCED `index.gate.ts` barrel can resolve what it
imports, and its measured runtime. Admission is decided per file on that evidence. A file being *important* is
not evidence, and a file being *red* is never a reason to admit it - the same reasoning that keeps
`reviewer.test.ts` out (that suite reaches exports the reduced barrel does not carry, so it fails 72 cases
under `engine-core` while passing in `engine-default`).

<!-- FNXC:EngineGateAdmission 2026-11-28-15:15 (RUFU-919):
Recorded so the answer does not have to be re-derived. RUFU-540's verification found six red cases in
`non-executor-run-audit-sink-health.test.ts` and named the reason it had survived weeks: the file appears
zero times in the `engine-core` allow-list, so `pnpm test:gate` cannot fail on it. RUFU-919 was asked whether
that membership should change, and the answer below is a measurement taken on this branch, not an opinion.
-->

### `non-executor-run-audit-sink-health.test.ts` is not admitted (measured 2026-11-28)

| Measurement | Value |
| --- | --- |
| `engine-core` lane, as shipped | 24 files, 576 tests, `Duration 13.01s`, 14 s wall |
| Same lane with the file appended | 25 files, 668 tests, `Duration 19.79s`, 21 s wall - **6 cases red** |
| Marginal cost of admitting it | +6.78 s lane duration (+52 %), +216 ms of it assertions; the rest is module-graph weight (`transform 3.54 s → 29.94 s`, `import 51.97 s → 85.52 s` aggregated over workers) |
| The file alone in `engine-default` | 92 tests, 227 ms assertions, `Duration 13.85 s` |
| The file alone in `engine-core` | the same 6 red, 86 green, `Duration 5.19 s` - so the reds are the project's module graph, not lane interference |
| `scripts/test-timings.json` quote | 6300 ms - neither the assertion time nor the cold duration above; quote the re-measurement, not the snapshot |

All six failures are one family: `clears a stale terminal branch-conflict park with a <mode> audit sink` (the
RUFU-439 cases). The cause is the reduced barrel, exactly the `reviewer.test.ts` shape: `self-healing.ts`
imports `computePauseAccountingPatch` from `@fusion/core`, `packages/core/src/index.ts` exports it, and
`packages/core/src/index.gate.ts` does not - so under `engine-core` the call at the terminal-park clear throws
`...computePauseAccountingPatch is not a function`, the sweep's per-candidate catch logs `clear failed`, and the
sweep returns `0` where the case asserts `1`. It is green in `engine-default` only because that project
resolves the real `index.ts`.

**Decision: stays out of `engine-core`.** Two independent reasons, either sufficient. First, admitting it today
requires exporting `computePauseAccountingPatch` from `index.gate.ts`, and widening that barrel is the trade the
config refuses to make for exactly this reason - it would buy one file's coverage by weakening the bundle that
defines the lane. Second, the cost is not the 216 ms of assertions but a permanent 52 % on a 13 s blocking
lane.

**The prevention the missing membership was supposed to buy is already in the gate.** The six reds were a
fixture store that had stopped answering reads production performs - the class `check-merge-fixture-store-surface`
now blocks statically as the 25th entry of `test:gate:static`, and that guard enumerates this file's four
`new SelfHealingManager(store, ...)` handoffs among its 1314. So the mistake that made these cases sit red for
weeks now fails the PR that would introduce it, without this file running in the lane.

**What an admission PR would have to show**, in order: `computePauseAccountingPatch` exported from
`index.gate.ts` (or the sweep reaching it another way), the six cases green under `--project=engine-core`, the
re-measured marginal cost accepted in the config comment as it is for every other entry, and 20 consecutive
clean `pnpm test:gate` runs - the last of which was deliberately not burned on a refusal.

<!-- FNXC:EngineGateAdmission 2026-12-07-12:59 (RUFU-1296):
Admission record for the hold-release fairness family, written the same way as the refusal above: measured on
the branch that asks, per file, not inherited from the family's importance.
-->

### The hold-release fairness family IS admitted (measured 2026-12-07)

Eight files that observe the one queue order the release sweep is supposed to enforce went in together:
`sweep-fairness-advance-per-pass` (the counter moving at all), `sweep-transient-skip-keeps-queue-position`
(a skipped member keeping its rank), `sweep-fair-window` / `sweep-fair-share` / `sweep-starvation-deficit-order`
(window, quota and deficit order), `sweep-fairness-progress` / `sweep-truncation-rotation` (the RUFU-1311
blindness pair), and `hold-release-starved-announce` (the badge and one-shot line the operator reads).

| Measurement | Value |
| --- | --- |
| `engine-core` lane before | 25 files, 610 tests, `12.99 s` warm |
| All eight appended | 33 files, 659 tests (`+49` cases), `14.41 s` warm - **`+1.42 s`** |
| Warm, four files appended | 29 files, 643 tests, `13.85 s` - `+0.86 s` |
| Cold lane (module cache cleared) before | `27.43 s` |
| Cold lane, all eight | `26.95 s` - no measurable cost once the module graph is warm |
| Cold, the new file plus one neighbour | 10 tests, `21.98 s` - the cold figure is module weight, not these cases |
| Reaches | the real `TaskStore` (`getTaskAsync`/`listTasks`/`updateTaskAtomic`), two queue singletons, process hrtime/Date. No network, no subprocess, no PostgreSQL |
| Reduced barrel | resolves it: all eight green under `--project=engine-core` |

The cost is not per case: four files with 33 cases cost `+0.86 s` and eight with 49 cost `+1.42 s`, and the cold
lane got *faster* with them in it. The pair that had to go in for the admission to mean anything was
`sweep-truncation-rotation` - the blindness bug RUFU-1311 was a test that asserted the counter and never asked
what was inside the window it counted, so an admission that counted advances while still truncating the same
head first would have admitted a guard over a broken measurement.

## Test-inventory harness

Engine test-harness integrity also includes
`packages/engine/src/__tests__/vi-mock-specifiers-resolve.test.ts`.

<!-- FNXC:TestHarnessIntegrity 2026-08-12-01:35: Engine tests are excluded from the engine TypeScript project, so typecheck cannot catch a stale test-only module path. The lexical harness guard keeps folder refactors fail-closed without treating fixture prose as code. -->

### Engine relative-specifier guard

The guard resolves literal relative specifiers in `vi.mock`, `vi.doMock`,
`vi.unmock`, `vi.importActual`, and `vi.importMock`; `typeof import("…")` type
positions (including `importOriginal<typeof import("…")>()`); and static or dynamic
imports in engine test files. It intentionally ignores package aliases, `node:`
specifiers, non-literal dynamic imports, and quoted/template fixture samples.

The engine tsconfig excludes its tests directory, so typecheck is not a substitute
for this check. When a folder refactor moves a module, update the `vi.mock` target
**and** every `importActual`, `unmock`, `typeof import(...)`, and ordinary-import
sibling in the same change. The guard ratchets explicitly allowlisted historical
dead `vi.mock` targets downward; do not add newly discovered stale paths to that
allowlist.

`scripts/check-test-inventory.mjs` is the standard coverage-superset verification
step. Node stdlib only.

```bash
# Snapshot the executed-test inventory (per package/project, normalized test ids).
node scripts/check-test-inventory.mjs --capture before.json
# ... make a change ...
node scripts/check-test-inventory.mjs --capture after.json
# Fail (exit 1) if any test id present in `before` is missing from `after`.
node scripts/check-test-inventory.mjs --diff before.json after.json
```

The capture spec (which packages/projects to enumerate) lives in
`scripts/lib/test-inventory-spec.json`. The diff lists the exact missing test ids;
a renamed file shows up as a remove (old path) + add (new path), so the rename is
reviewable. New test ids never fail the diff.

### The PROMPT.md writer-surface inventory ratchet (RUFU-948)

RUFU-536 shipped the publication gate (`inspectPromptDocument` /
`assertPromptDocumentPublishable`) for the store-boundary write, but PROMPT.md has writers that
never pass that gate, and its code review finding `bypass-writer-classification-missing` proved the
classification of those writers was never built. Two test files now own the contract:

- **The ratchet:** `packages/core/src/__tests__/prompt-writer-surface-inventory.test.ts` scans
  `packages/core/src`, `packages/engine/src`, and `packages/dashboard/src` (comments stripped,
  line-based) against a registered table and fails on an unregistered write/delete site, a
  registered count that drifted from measurement, a stale row whose module no longer carries
  writer sites, a registry class without an on-disk proof, or a vacuous scan (a package root
  yielding zero sites). Adding a PROMPT.md writer in any of the three packages without a registry
  row fails this test. The scan is line-based on purpose: every registered site is a single-line
  call, and the falsifiability case inside the test pins what the scanner catches (planted live
  calls, including the `join(..., "PROMPT.md")` removal form) and what it ignores (comment mentions
  and the atomic helper's own declaration line).
- **The per-class proofs:** every registered class except `deletion` (proof-exempt by a named
  reason: deletion composes no bytes) binds to a proof file that drives that class's real writer
  seam on the RUFU-519 fixture - an operator description that itself begins with
  `## Original Description` and quotes a whole older generation - and asserts one durable
  generation: integrity report ok, no duplicated lockable section, and the board's step list
  unchanged. Core classes (gated-publication, rollback-restore, cosmetic-sync,
  cosmetic-checkbox-reset, heading-only-edit, sanitized-copy, generated-seed) live in
  `packages/core/src/__tests__/prompt-bypass-writer-splice-guard.test.ts`; engine classes
  (section-append, section-injection, finalize-hygiene, mock-lane) live in
  `packages/engine/src/__tests__/prompt-bypass-writer-splice-guard.test.ts`. The finalize-hygiene
  class names its limitation in the test itself: the private `TriageProcessor` composition method
  is unreachable in-process, so the two exported owners that compose the bytes it wraps
  (`applyOriginalDescription` and `assertPromptDocumentPublishable`) stand in for it.

The splice-guard work also measured the classification's first real finding: a reviewer finding
body carrying its own H2 heading spliced a second copy of a lockable section through the section
injectors, so both injectors now validate the composed string and withhold the write on a blocking
integrity issue. That withhold is an observable outcome and carries a changeset; see
`docs/storage.md` § PROMPT.md is the plan for the writer-side contract.

## Pipeline smoke lane (opt-in, non-blocking)

<!-- FNXC:PipelineSmoke 2026-08-23-15:18: FN-182 documents the opt-in deterministic end-to-end lane separately from engine-slow so real store/Git workflow coverage stays visible without becoming a PR merge requirement. -->

`pnpm smoke:pipeline` runs the `engine-pipeline-smoke` Vitest project through
`scripts/run-pipeline-smoke.mjs`. It is the AI-free, network-free regression net for
the FN-175/FN-177 class: merge admission before a Code Review verdict, a failed card
whose branch has already landed, and cleanup that removes a live executor worktree.
It drives disposable local Git repositories, a throwaway PostgreSQL store, the real
built-in Coding (Ideas) and Coding (Auto) workflow definitions, real merger admission, and
deterministic mock-provider scripts under `testMode: true`.

Prerequisites are Git and reachable test PostgreSQL. Start the latter with
`pnpm pg:test:up`; the wrapper fails with that actionable instruction when either
prerequisite is absent (or accepts `--allow-skip` only for an explicit local
non-execution). On Darwin, where the embedded PostgreSQL helper is unavailable, point
`FUSION_PG_TEST_URL_BASE` at a manually provisioned Docker PostgreSQL service and run
`pnpm --filter @fusion/engine exec vitest run --project=engine-pipeline-smoke` as the
supported substitute. The wrapper pins its child to three Vitest workers: this prevents
the workspace-wide worker setting from oversubscribing the lane's single PostgreSQL
service while keeping the fixed 175-second watchdog budget unchanged. The workflow
project is intentionally excluded from `engine-default` and `engine-core` so it cannot
expand `pnpm test` or the merge gate. The non-blocking `Pipeline smoke tier` job in
`.github/workflows/full-suite.yml` runs after merge with `fetch-depth: 0` and a
PostgreSQL service; never add it to `pr-checks.yml`, branch protection, or the
engine-core allow-list.

<!-- FNXC:PipelineSmoke 2026-10-15-00:58: FN-9551 retained the fixed watchdog after a first hosted overrun and added diagnostic-only scenario starts, so an incomplete report identifies ongoing production work without lowering the strict completion census. -->
**Incomplete-run evidence:** Full Suite run `38660462920` reached 175018 ms of the fixed
175000 ms watchdog with 40 completed records and `S17/builtin:coding/post-merge` missing.
The artifact's last completed record was Coding S17 `merge-in-flight`; it contained no Vitest
JSON report, so it was an in-progress producer rather than a valid partial result. The incident
was a first suite-only observation: the focused Coding S17 file passed in 48.1 s and a local
`pnpm smoke:pipeline` passed all 41 records in 152924 ms. Do not raise the budget, workers,
or timeouts to reproduce or address it. Every scenario now writes a redacted `started` event;
on timeout, the retained failure report includes the uncompleted scenario key, its
`scenario-execution` stage, and elapsed time, while only terminal records count toward the exact
41 unique passing-record census. Use `pnpm smoke:pipeline` for an end-to-end reproduction and
inspect `packages/engine/.pipeline-smoke-report.json`; GitHub-hosted evidence remains required
for post-merge approval. A second sighting follows the file-level quarantine policy recorded in
the observed suite-only flakes register.

<!-- FNXC:PipelineSmoke 2026-09-12-22:57: FN-9291 keeps the opt-in lane observable from the ordinary engine test project without making its Git/PostgreSQL composition part of the merge gate. -->
**Import-integrity ratchet:** Engine TypeScript configuration excludes `src/__tests__/**/*`, and this opt-in project is excluded from `engine-default`. Consequently, a test-only named import of a deleted engine export can evade typecheck, build, `verify:fast`, and the merge gate until the full smoke lane runs. `pipeline-smoke-import-integrity.test.ts` runs in `engine-default` and resolves each non-type named relative import from pipeline-smoke modules against its runtime module namespace, failing with the importer, specifier, and missing binding. When product behavior is removed, delete the tests that assert that retired behavior in the same change rather than restoring a compatibility stub.

<!-- FNXC:PipelineSmoke 2026-08-23-20:49: The completed production-chain drivers measured 53,378ms and 60,459ms, so the declared budget is rounded to 70 seconds from current observed execution rather than the earlier seeded-row measurement. -->
<!--
FNXC:PipelineSmoke 2026-08-24-04:10:
Re-baselined 70s -> 90s at landing, and the distinction matters because the budget rule exists to
stop a DEGRADING harness from being masked. This harness did not degrade: the identical branch
measured 61,808ms / 62,176ms / 64,064ms against the pre-integration main, then 73,224ms /
76,480ms / 73,866ms / 80,162ms against the same main after it absorbed 65 upstream commits, on a
healthy PostgreSQL at load 2.37/24 cores. The cost grew in every phase the lane does not own
(transform 14.85s -> 18.37s, import 22.01s -> 26.30s, tests 164.25s -> 209.64s) because the lane
imports the real engine and the real engine got bigger. The budget was calibrated against a
smaller tree and had gone stale.
If a FUTURE overrun is not explained by a comparable measured upstream growth, it is a real
regression: fix the lane, do not repeat this bump. The standing lever is the per-file cost — four
of the five files each provision their own disposable PostgreSQL database and re-pay module import,
so consolidating files is the optimization to reach for before the budget is ever touched again.
-->

<!--
FNXC:PipelineSmoke 2026-08-24-16:20:
Re-baselined 90s -> 150s because the WORKLOAD grew, deliberately and measurably: `builtin:coding-ideas-v2`
was added to 17 of the 19 scenarios (previously 1), and a multi-repository workspace file was added.
That is 17 additional full scenario executions plus a second project shape, measured at 124.95s
against the previous 76.9s for the smaller matrix. This is the "comparable measured growth" case the
previous note allowed for, and it is attributable line by line rather than mysterious.
The standing rule is unchanged and now has two precedents: an overrun with NO such explanation is a
regression to fix in the lane, not a budget to raise. The optimization to reach for first is still
per-file cost — each file re-pays module import and provisions its own disposable PostgreSQL
database, so consolidating files is worth more than touching any assertion.

FNXC:PipelineSmoke 2026-08-25-06:55:
Re-baselined 150s -> 175s, again for attributable growth: a 7th file (the dedicated Code Review
remediation drive) plus S05 extended to `builtin:coding-ideas-v2`, one of the longest scenarios in
the matrix. Five consecutive runs measured 140.1s, 143.8s, 146.7s, 147.0s and 148.4s — green against
the old 150s ceiling, but with under 2s of headroom, which is a flake waiting to happen rather than
a passing lane. Third precedent for the same rule: growth must be nameable, or it is a regression.

FNXC:WorkflowSuccession 2026-09-06-02:15:
FN-297 removes the retired Ideas workflow from the 19 scenario matrices because its compatibility alias resolves the same surviving graph. The workload decreases by one duplicate workflow execution per affected scenario, while 175 seconds remains a ceiling rather than a target or a reason to conceal future regressions.
-->
<!-- FNXC:PipelineSmoke 2026-09-16-22:32: FN-9310 requires the post-merge runner to terminate the pnpm-to-Vitest process group at its existing budget, so descendants cannot outlive a timed-out smoke invocation. -->
<!--
FNXC:PipelineSmoke 2026-09-20-16:34:
FN-9339 retains the fixed 175-second ceiling after S17 exceeded it. The repair consolidates its
independent workflow records per restart stage and requires the runner to preserve bounded partial
attribution when a child fails, rather than treating a truncated report as a passing census.
-->
The declared budget is **175 seconds**, rounded up from a measured 148,434ms slowest full-matrix
run (7 files, 90 tests) after the Code Review remediation drive was added and S05 was extended to
`builtin:coding-ideas-v2`. The wrapper enforces it through bounded process-group termination at the
`pnpm` → Vitest boundary: timeout sends SIGTERM to the launched group and escalates to SIGKILL after
the watchdog grace window. An overrun, child failure, missing Vitest output, or incomplete scenario
JSONL is a fail-closed result to investigate, never a reason to widen timeouts. Use `--repeat=10`
for the reproducibility proof, `--json` for machine output, and `--budget-ms=<n>` only for loud
diagnostic measurement.

The success report derives its expected invocation census from the declared manifest, not merely the
scenario IDs. It requires every `(scenarioId, workflowId, variant)` key exactly once, rejects
missing, unexpected, duplicate, malformed, truncated, failing, or wedged records, and reports the
full invocation-key set. On any failed run, the same upload-path report is atomically replaced with
bounded evidence: watchdog outcome, elapsed duration, Vitest/scenario-report availability, complete
record count and final complete invocation, missing declared keys, and a truncated final JSONL record
when present.

<!-- FNXC:PipelineSmoke 2026-10-04-10:27: FN-9470 preserves the fixed watchdog and full scenario census by using fork workers, so each disposable fixture owns its HOME/TMPDIR lifecycle without serializing independent worker files through shared process environment state. -->
S17 continues to cover all three built-in workflows at planning, execution, review, merge-in-flight,
and post-merge, including the `builtin:coding-ideas-v2` post-merge boundary. Each workflow's five
restart cases share one disposable fixture while the unchanged three-worker fork-worker envelope keeps
HOME/TMPDIR fixture ownership process-local. A timeout atomically replaces stale success with its
complete partial evidence, including the final completed invocation, absent Vitest output, and every
missing manifest key. A hosted push-to-main artifact is required proof: it must report exactly 41
unique passing manifest keys, `passed: true`, and `durationMs <= 175000`; local Vitest evidence is a
supported diagnostic substitute on Darwin, not delivery evidence.

Each scenario declares one closed terminal state: `merged-done`, `inert-intake`,
`parked`, `manual-hold`, or `no-op-merge`. The harness fails on an undeclared terminal
(including an unexpected merge), and treats these as unconditional wedges: **W1**
contradictory park, **W2** repeated finalization/work-item loop, **W3** severed live
session, **W4** unreachable held/runnable work item, and **W5** bounded quiescence
without progress. A parked or manual-hold scenario must also prove its declared
recovery reaches `merged-done`.

### Adding a pipeline scenario

1. Add exactly one `SNN` entry to `PIPELINE_SCENARIOS` with its terminal state,
   trait-resolved workflow coverage, executable `arrange`/`act` drivers (and recovery when
   needed), and a hard persisted-state/Git invariant.
2. Implement those drivers in `_pipeline-drivers.ts` through `PipelineSmokeHarness`; keep
   the nominal/review, concurrency/merge, and resilience test files as scenario-to-report adapters.
3. If its terminal is `parked` or `manual-hold`, implement and assert a recovery to
   `merged-done`; never convert it into an implicit success.
4. Extend `CODING_NON_REGRESSION_FLOOR` when the scenario also applies to
   `builtin:coding`; document any Ideas-only exemption in the table.
5. Run `pnpm smoke:pipeline` and preserve the measured report. Do not add the file
   to default, slow, or gate projects.

## Engine slow tier (non-blocking CI)

The `engine-slow` vitest project (`packages/engine/src/**/*.slow.test.ts`) holds the
long real-git suites. It runs locally via `pnpm --filter @fusion/engine test:slow` and
in CI via the `Engine slow tier` job in `full-suite.yml` (non-blocking, push to main), which uses
`scripts/assert-engine-slow-nonempty.mjs` to **fail if zero tests executed** (so a glob
or config drift that silently empties the tier breaks the run instead of passing vacuously).
The CI job uses `fetch-depth: 0` because these tests run real git operations.

### Engine lease and CAS fixture honesty

<!-- FNXC:TestHarnessFidelity 2026-10-31-21:56 (RUFU-330): three red overlap/file-scope unit files were
stale fixtures, not product regressions; the durable rules that keep that cluster honest live here so
the next author finds them before re-theorising a product bug. Full worked example:
docs/solutions/test-failures/engine-overlap-file-scope-harness-cas-drift.md. -->

Two fixture rules are lane-level, not per-file preferences:

1. **A scheduling or admission unit test may not inherit a `git`-backed checkout-emptiness verdict.**
   `proveDormantCheckoutEmptiness` has six production call sites and **none injects a `prover`**, so the
   default is the process-global, per-rootDir-string prover cache shelling out `git status --porcelain`.
   A fixture whose card paths exist on no host therefore pays subprocess cost only to receive `unknown`
   from ENOENT — green by the absence of proof — and can read another file's cached verdict because
   engine suites reuse rootDir strings like `/repo`. Declare the verdict per case and call
   `resetCheckoutEmptinessProversForTesting()` on both sides of it; real `git` stays in
   `checkout-emptiness.real-git.test.ts` and the `engine-slow` tier.
2. **No collect-only compare-and-set fakes.** A fake `transitionWorkflowWorkItem` must own mutable rows,
   enforce `expectedState` / `expectedLeaseOwner` by returning the untouched live row on a mismatch (what
   `async-workflow-workitems.ts` does — a CAS loss is an ordinary outcome, not a throw), apply every
   non-fence patch field, and return the post-transition row **including `leaseOwner`**; a row without that
   key makes every honest call look like a lost race, so no production change can satisfy the assertion.
   The same fidelity applies to the move seam: finalization moves through the fenced `moveTaskIf`, not the
   public `moveTask` (see FN-9371's engine-slow disposition above).

When unit and PostgreSQL disagree on the same seam, run the PostgreSQL lane first: SQL enforces these
fences and a hand-written fake drifts silently the moment production gains a required input field, so a
green pg lane over a red unit file is evidence about **which side is stale**.

## Test collection scope: what a run may never execute

<!--
FNXC:VitestCollectionScope 2026-11-24-05:20 (RUFU-618): documents the collection-scope contract, its
single source of truth, the measured config-discovery rule, both guards, and the quarantine immunity
that closes the destruction path this defect created.
-->

**Vitest does not honor `.gitignore`.** A run whose root sits above Fusion's own scratch trees collects
the whole-repository test copies those trees hold and executes them as though they belonged to the
checkout it was launched from. Measured on `main` `7a16814fe2` (2026-10-10):
`packages/dashboard/node_modules/.bin/vitest run workspace-documentation --reporter=dot --silent=passed-only`
reported `Test Files 23 failed | 3 passed (26)` for a filter naming **one** file, and every failure path
began `.fusion/worktrees/…` or `.fusion/recovery/worktrees/…` — stale copies belonging to other cards,
while the primary-checkout file passed. 24 copies of that single file existed, and 13 672
`*.test.ts`/`*.test.tsx` files were reachable under `.fusion/recovery/worktrees` alone. The population
grows monotonically because task worktrees survive merges.

**One constant, one invariant.** `packages/core/src/__test-utils__/vitest-collection-exclude.ts` is the
single source of truth, exporting `FUSION_TEST_EXCLUDE_GLOBS` (`.fusion`, `.worktrees`, `.tmp-fn-*`,
`.tmp-kb-*` at any depth and as a bare directory entry) and `withFusionTreeExcludes(existing)`, which
returns existing entries first and appends the canonical globs de-duplicated. It imports nothing, so it
resolves from every config including a root-scope launch that has no `vitest` installed at the root.
Every test-level `exclude` in `packages/**` composes it — additive only: curated skiplists,
`quarantinedDashboardTests`, and the `engine-core` allow-list membership are untouched, and `include`
is never widened. `coverage.exclude` is deliberately exempt: it filters reports, not collection.

**Setting `exclude` REPLACES Vitest's defaults**, so any config that composes the wrapper must restate
the two stock entries (`node_modules`, `.git`) inside its own argument — the repo-root config does, and
omitting them collects the pnpm workspace-linked copies of package tests under `node_modules/`.

**Config discovery, measured on this repo (vitest 4.1.10 / vite 6.4.1).** A launch directory that owns a
Vitest config uses its own config and never consults the root one; a launch directory that owns **no**
config walks UP to the nearest ancestor config. That is why `vitest.config.ts` exists at the repository
root: it is deliberately minimal (no environment, setup files, projects, or `defineConfig` import — the
root has no `vitest` dependency) and it is the enforcement point for exactly the invocations the false
red came from, namely root-cwd and scratch-tree launches. Every `packages/*` and `plugins/*` lane owns a
config, so per-package lanes are unaffected. Run Vitest through its package anyway —
`pnpm --filter @fusion/<pkg> exec vitest run <file>` — because only that loads the package's
environment, setup files, aliases, and projects.

**Two guards, because a config that only *says* the excludes proves nothing.**

1. **Static census** — `pnpm check:vitest-collection` (`scripts/check-vitest-collection-hygiene.mjs`,
   also in `pretest`, `pretest:full`, `test:gate:static`, and the Lint CI job) reads every
   `vitest*.config.*` in the tree through the comment-stripping scanner
   (`scripts/lib/vitest-config-parse.mjs`, not a hand-rolled regex) and requires each collection-scope
   `exclude` to be governed by the wrapper. Plugin configs are exempt **only while** none sets
   `test.root`/`test.dir` — a redirected plugin root could collect anywhere, so the exemption prints its
   premise and a `test.root` cancels it. It also restates the canonical glob list on purpose: deleting a
   glob from the constant alone reddens the census instead of staying silently consistent. Current
   measurement: 40 configs census, 26 plugin configs exempt.
2. **Real-collector fixture guard** — `scripts/__tests__/vitest-collection-excludes-fusion-tree.test.mjs`
   (auto-run by `pnpm test:scripts`, also its own blocking CI step, and standalone as
   `pnpm test:vitest-collection-guard`) builds a bounded temp fixture and spawns the repository's own
   vitest binary twice. The **control** pass, with no excludes, must collect every planted file (6),
   otherwise the guarded pass is vacuous — the lesson from the Vitest 4 upgrade, where a config whose
   `include` matched nothing "passed" forever. The **guarded** pass must collect only the non-scratch
   control (1). Measured wall time ~0.55 s, single sequential spawn, fixture removed in `finally`. The
   fixture names sit inside the canonical families but are not real trees (`.fusion/guard-fixture-1/…`),
   so it can never touch a live card's directory.

**Deleting the copies is never the fix.** `.fusion/recovery/worktrees/rufu-286-*`-style copies hold
unmerged card work and `.fusion/worktrees/rufu-*` belong to live cards (the work-preservation rule).
Nothing in this contract removes, prunes, or "cleans" a scratch tree; it only makes collection refuse
to read them.

**To extend the contract:** add the glob to `FUSION_TEST_EXCLUDE_GLOBS` and to `REQUIRED_GLOBS` in the
census in the same commit, then run `pnpm check:vitest-collection` and
`pnpm test:scripts -- scripts/__tests__/vitest-collection-hygiene.test.mjs
scripts/__tests__/vitest-collection-excludes-fusion-tree.test.mjs`.

## Quarantine ledger and the deletion ratchet

**Run output is admissible evidence only for tests the checkout owns (RUFU-618).** A failure path under
`.fusion/`, `.worktrees/`, or `.tmp-fn-*`/`.tmp-kb-*` was produced by a collection defect, not by the
test: it is another card's copy of that file executing under this checkout (see **Test collection
scope**). Such output may not produce a `scripts/lib/test-quarantine.json` row, an `engine-core`
allow-list eviction, or a deletion, and `pnpm check:quarantine-ledger --strict` now refuses the row
outright with kind `collection-defect-evidence` naming the cited path, saying the run proves a collection
defect rather than a flake — so an agent is not left reading it as a "file missing" error and repairing
the wrong thing. The gate side shares the predicate in `scripts/lib/collection-defect-evidence.mjs`:
`evaluateEngineCoreGate` reports `collection-defect-member` for an allow-list member under a scratch tree
(instead of noticing it accidentally as `member-file-missing`) and `evaluatePgGate` reports
`collection-defect-evidence` for a canary or exclusion citing one. Both keep every pre-existing
violation kind and the `quarantined`/`canary-*` behavior intact.

Flaky tests are quarantined ON SIGHT and deleted on a 2-week clock. The ledger remains a simple JSON record, while `scripts/check-quarantine-ledger.mjs` mechanically checks every ledger/exclude pair (see the AGENTS.md standing rule "Flaky Tests Are Quarantined on Sight").

Quarantine is the default when a sighting is reproducible enough to justify evicting a file's coverage. The only exception is the narrow first-sighting record authority in AGENTS.md: a high-value file may be recorded in the [observed suite-only flakes register](solutions/test-failures/suite-only-flakes-observed-register.md) instead (`docs/solutions/test-failures/suite-only-flakes-observed-register.md`). A second sighting of a registered flake moves it to the ledger plus matching Vitest `exclude` in one lockstep commit.

**Merge-gate eviction is a separate branch.** A flake inside the blocking merge gate is evicted from its allow-list or canary script, not skipped and not timeout-widened; the eviction does not need the flaky test to pass. Coverage may remain in the non-blocking suite. Quarantining a PostgreSQL file additionally conflicts with the gate-policy assertion that `quarantinedCoreTests` stays empty, so that owner decision is escalated rather than performed inline. FN-8928's [default-IR canary record](solutions/test-failures/suite-only-flakes-observed-register.md#6-sync-workflow-ir-default-canary-setup-hook) is the worked example: FN-8912 observed a loaded-lane setup-hook timeout, so the file was evicted rather than quarantined.

**To quarantine a test** (a test that failed without a corresponding real bug in the change), in one commit:

1. Add an entry to `scripts/lib/test-quarantine.json`:
   `{ "file": "<repo-relative test path>", "reason": "<why + link to the failing run>", "quarantinedAt": "YYYY-MM-DD" }`
2. Add a matching one-line `exclude` entry to that package's vitest config. The CLI is the supported exception: add its package-relative path once to the static `quarantinedCliTests` list. That list is a recognized lockstep source and its `activeQuarantinedCliTests` filter removes an explicitly named file from routine discovery exclusion, so targeted diagnosis continues to run the real test assertions.

This CLI form is a non-blocking package-lane quarantine, not an `engine-core` merge-gate eviction. It retains the test for root-cause rescue or deletion review; the same 14-day clock applies, and timeout widening, retries, and assertion weakening are never rescue evidence.

**The clock:** an entry expires 14 days after `quarantinedAt`. Whoever touches the suite and finds an expired entry deletes the test file, its ledger entry, and its config exclude (git history is the archive). `scripts/check-test-inventory.mjs --diff` stays deliberately unwired in CI because it would fail on exactly these deletions.

### Quarantine deadline visibility check

Run `pnpm check:quarantine-ledger` to print a soonest-deadline-first summary of `scripts/lib/test-quarantine.json`. The command uses the same 14-day deletion clock (`quarantinedAt + 14d`) as the velocity baseline and reports each entry as expired, near-deadline, healthy, or unknown when `quarantinedAt` is missing/invalid. Default mode remains report-only for deadline status.

The checker enforces quarantine lockstep in both directions. It reads only comment-stripped `exclude:` array literals in every `packages/*/vitest.config.ts`, plus the CLI's statically declared `quarantinedCliTests` list; it never evaluates configuration. Include-shard lists, identifier/spread excludes outside that supported CLI list, and glob/partition values are deliberately out of scope. It reports `missing-file` (a ledger entry names no file), `missing-exclude` (a ledger file lacks its package exclusion), `dangling-exclude` (an exclusion names no file), and `orphan-exclude` (an existing concrete per-file exclusion has no ledger owner or deletion clock). Remove or restore an `orphan-exclude`; never add an expired ledger entry just to restart its clock. `--strict` fails on any of those violations as well as near/expired deadlines.

The fifth kind, `mis-scheduled-pg`, is a category guard rather than a bookkeeping one. A quarantine row means "this test is unreliable" and the 14-day clock means "so delete it", but a file that reaches PostgreSQL under a name that does not declare it is neither unreliable nor flaky - it is in a lane that never gives it a database. Register record 17 booked a `PostgresError` from a `beforeAll` hook as an assertion flake on that confusion and started a deletion clock over tests that had never failed one. The kind fires when a quarantined or excluded path is not PostgreSQL-bearing while its content says it is, checked once per file over both quarantine surfaces, and its remedy names the filename as the repair and the ledger row as the consequence of skipping it. Detection is imported from `scripts/lib/pg-test-evidence.mjs`, the same library the blocking naming validator uses, so the two surfaces cannot reach different verdicts about one file. See [A PostgreSQL suite under a plain filename gets deleted as a flake](solutions/test-failures/pg-suite-under-plain-filename-deleted-as-flake.md).

Flags:

- `--warn-within=<days>` changes the near-deadline window from the default 5 days.
- `--json` emits the computed rows, lockstep violations, and summary counts for machine consumption.
- `--strict` exits 1 when an entry is expired/near-deadline or a lockstep violation exists; this is enforced by the PR check.

**Rescue** (before the clock runs out) requires both: evidence the test catches real regressions, and a root-cause fix for the flake. Stabilization passes — widened timeouts, retries, loosened assertions — are appeasement, not rescue, and are banned (for agents especially).

<!-- FNXC:DashboardTestQuarantine 2026-08-04-18:43: FN-8788 decides that the Kimi K3 supplemental route test remains quarantined until its existing 2026-08-15 deadline. Keep the test, matching dashboard Vitest exclusion, and ledger entry together; do not treat an unquarantined timing observation as a root-cause fix or permission to delete them early. -->
<!-- FNXC:DashboardTestQuarantine 2026-08-09-10:27: FN-8900 supersedes the FN-8788 retention decision before the 2026-08-15 deletion-ratchet deadline. The retained route test reads pi-ai's real bundled Kimi catalog through a no-refresh registry seam because five samples reproduced live refresh at 74–300047 ms, including a 300.50 s process. The paired ledger and Vitest exclusion are removed together; no timeout budget was changed and no retry was added. -->
**2026-08-09 Kimi K3 disposition (FN-8900):** Rescued `register-model-routes-kimi-k3-supplemental.test.ts` before the 2026-08-15 deadline. The route test now consumes pi-ai 0.82.1's real bundled K3 catalog via a deterministic registry seam, retaining SDK-catalog regression signal and route merge/deduplication coverage without `ModelRuntime.create()` or live `ModelRegistry.refresh()`. The re-measurement recorded refresh samples of 224, 74, 75, 279, and 300047 ms (the last process took 300.50 s), so the ledger entry and dashboard Vitest exclusion were removed together rather than widening the unchanged 15 s budget or adding a retry.

<!-- FNXC:DashboardTestQuarantine 2026-08-10-05:53: FN-8936 rescued PlanningModeModal's high-value planning-flow suite before its 2026-08-20 deadline. A resumed plan can replace the newly discovered Proceed action during hydration, so each direct-create test now settles that commit and re-queries the live action before dispatch; do not replace this structural fix with waits, retries, or weaker assertions. -->
**2026-08-10 Planning Mode disposition (FN-8936):** Rescued `PlanningModeModal.planning-flow.test.tsx` before its 2026-08-20 deadline. Investigation found no product state-machine race: Proceed snapshots stable session/summary refs and takes its single-flight guard before create. The loaded failure was a test harness detached-node race when session hydration replaced an action-bar button returned by `findByRole`. All unsafe direct Proceed handoffs now settle hydration and query a live button before clicking, while retaining strict create arguments, task-created/onTaskCreated, desktop/mobile handoff, claim-retry, retry, and multi-task assertions. Exact and loaded-file runs passed, and the matching ledger entry and dashboard Vitest exclude were removed together without changing timeouts or adding retries.

<!-- FNXC:TestSubprocessGuard 2026-08-10-09:35: FN-8937 rescues project-engine.test.ts by fixing real-git and virtual-watchdog seam defects, without treating a guard budget as a scheduling interval. -->
**2026-08-10 project-engine disposition (FN-8937):** Rescued `project-engine.test.ts` before its 2026-08-20 deadline. The suite's un-mocked `exec`-based integration-branch probe spawned real git, while the shared subprocess guard watchdog used fakeable timers; a duplicate-registration path could also orphan a watchdog handle. The resolver is now a deterministic suite seam, and watchdogs use captured real timers with owner-scoped failure draining, preserving sibling-test failure ownership. The ledger claim that runtime schedules 120s was a misread of `FUSION_TEST_SUBPROCESS_TIMEOUT_MS`: production retains its correct 60s ladder at `packages/engine/src/project-engine.ts:4551`, and the test correctly forbids its uncapped 120000ms rung. Thus the request to update the assertion to 120s is a documented deviation; no timeout was widened, retry added, or assertion weakened. The ledger/config exclusions were removed together, while the file remains outside `engine-core` pending separate gate-admission evidence.

<!--
FNXC:ExecutorPauseLifecycle 2026-11-30-09:31 (RUFU-966):
Rescue-by-replacement is the third shape this section needs a witness for. RUFU-477 ran the deletion clock on `executor-prompt.test.ts` and found eight pause/lifecycle cases red in isolation, not flaky: the pause contract they encoded had moved under them twice (FN-5256, FN-312). The rescue here is a NEW suite in the engine-default lane plus a register annotation; the ledger row, the engine-default exclude, and the merge-gate allow-list are deliberately untouched, because the quarantined file and its ledger row belong to RUFU-477 and a second card editing the same regions races one owner. Do not read this as permission to widen a bound: the new suite states no timeout and replaces the quarantined file's hand-rolled `setTimeout` drain with `vi.waitFor` on a condition.
-->
**2026-11-30 executor pause-group disposition (RUFU-966):** Restored the in-session pause guard that the `executor-prompt.test.ts` quarantine left unowned, without waiting on that file's deletion. Eight pause/lifecycle cases failed in isolation, not under load, each reporting `moveTask` called zero times against `("FN-001", "todo", {})`. Reading the production side proved the contract had moved rather than the harness losing a stub: `FN-5256` (`cf0101be7c`) replaced the synchronous move in the `task:updated` pause arm with `awaitAbortInFlightTaskWork(id, "task paused")`, which disposes every active surface and returns without a lane write, and `FN-312` (`8a0a25ef5e`, `FNXC:LifecycleContainment 2026-09-07-17:45`) removed the graceful-exit move so a settled engine-pause abort preserves its lifecycle role in place. The listener guard's severity moved as well: a rejecting step-session teardown is now one interpolated `executorLog.warn` string via `promiseFromSignal`, not the two-argument `executorLog.error(id, err)` the retired case asserted. The guard now lives in `executor-pause-session-disposition.test.ts`, asserting today's real disposition — surface disposed and reaped from its map, `pausedAbortProvenance` marked, breadcrumb written, no `status:"failed"` write, no review handoff, card preserved in its execution lane — and it is proven non-vacuous by four mutation witnesses rather than by passing. Synchronization is an awaited listener (`_triggerAsync`), an awaited `execute()`, or `vi.waitFor` on a condition; no timeout was widened, no retry added, and no assertion relaxed. Adjacent seams keep their existing owners and are named rather than duplicated: the failure sink, the stuck-session abort, and dispatch refusal. The file stays outside `engine-core` pending separate gate-admission evidence, and its ledger row and exclusion remain RUFU-477's to remove.

<!--
FNXC:PluginRunnerFlake 2026-08-17-12:11:
FN-9141's completed shuffled worker-reuse/repeated-subject campaign reproduced a fixture defect rather than a product failure: cross-file `vi.clearAllMocks()` erased logger mock-result history between module initialization and the lifecycle warning assertion. Keep a stable hoisted mock logger and directly cover that cleanup sequence; do not replace the structural rescue with waits, retries, or weaker assertions.
-->
**2026-08-17 plugin-runner disposition (FN-9141):** Rescued `packages/engine/src/__tests__/plugin-runner.test.ts` before the 2026-08-30 deletion-ratchet deadline. The seed-recorded completed lane combined shuffled order, no-isolation worker reuse, and a temporary byte-for-byte subject repeat. It reproduced one hot-reload warning assertion failure in the original subject because an unrelated worker-reused file cleared `createLogger.mock.results`; the repeat passed. The suite now keeps the initialized mock logger in a stable hoisted reference and explicitly proves cleanup cannot erase it, retaining the strict `stopPlugin` rejection/warning and renamed-complete-lane `onTaskCompleted` dispatch contracts. The ledger row and default-lane exclusion remain removed together. No timeout, retry, assertion weakening, skip, polling, or permanent worker-policy change was used.


<!-- FNXC:TestQuarantineRatchet 2026-11-14-01:26: RUFU-956 cleared the two expired rows RUFU-477 does not claim. Both were rescued rather than deleted, and neither rescue touched a timeout, a retry, an assertion, or a skip. A row is retired by evidence about its own subject; "the row is old" is not that evidence. The CLI subject (built-bundle global-flag precedence over a guide request) is shipped behaviour, and the engine subject cannot be observed at all while PG test provisioning is refused, so deleting either would have removed live coverage or booked a fix that never ran. -->
**2026-11-14 skills-get disposition (RUFU-956):** Rescued `packages/cli/src/commands/__tests__/skills-get.test.ts`, 32 days past its 2026-10-13 deletion-ratchet deadline. Loaded-lane command: the owning directory `src/commands/__tests__` with the exclusion removed and `pnpm build` present. It reproduced the quarantined failure verbatim - `Error: Test timed out in 5000ms` at `skills-get.test.ts:91` - matching the 5228 ms and 5915 ms of register record 19. Mechanism: one case performed three sequential boots of the built bundle against the default 5 s budget, so its duration was CPU contention across three independent contracts; the "left running at end of test" subprocess-guard line in the same output is the abort's consequence, not a second defect. Disposition: split into one boot per case (version precedence, help precedence, duplicate `--project` refusal), every matcher verbatim, historical case title retained because closed register record 19 pins it. After the committed state the same loaded run reports 8 failed files / 79 failed tests with zero `skills-get` lines, against 9 files / 80 tests with it before, so the delta is exactly this file; the other 8 files fail identically at HEAD and are named as an out-of-scope finding. Its ledger row, the `quarantinedCliTests` entry, and the `lockstep-cli-quarantine.test.ts` case asserting the row must exist all moved in one commit, that case inverted to assert neither half exists.

**2026-11-14 agent-activity-writers disposition (RUFU-956):** Removed the quarantine on `packages/engine/src/__tests__/agent-activity-writers.test.ts` (32 days expired) with the file kept intact and unsplit. RUFU-869's provisioning check ran first and is decisive: `pnpm pg:test:status` exits 1 with status `admin-ddl-denied`, so `FUSION_PG_TEST_URL_BASE` never resolves and `pgDescribe` skips. Loaded-lane command: this file plus 24 sibling files under `--project=engine-default` - a real subset rather than the 1282-file directory walk AGENTS.md forbids. Result: the file's 6 mocked-lane cases passed and exactly 5 cases skipped, which is its whole `pgDescribe` block; the only failure was the sibling `agent-cwd-ratchet.test.ts`, which also fails on stock `main` at `packages/engine/src/agent-heartbeat.ts:1570` and is unrelated. The claim is therefore narrow on purpose: the flake was neither reproduced nor disproven at HEAD, because its subject is unobservable without PG provisioning, and the named changed premise is RUFU-517's conversion of that refusal from a crash into a skip. This card does not claim a fixed flake; it retires the row honestly and hands the file's `*.test.ts`-named PostgreSQL block to RUFU-869, whose lane-placement subject it always was. Note for the next author: unlike the CLI lane, the engine lane has no explicit-name bypass, so naming a quarantined engine file exits with no subject and validation requires the uncommitted exclusion removal used here.

<!-- FNXC:PgTestNamingContract 2026-11-23-04:52 (RUFU-869): RUFU-956's paragraph above stays verbatim - it was true as of its date and its provisioning measurement still holds. What changed is the shape of its subject, so the later disposition is recorded beside it rather than over it. A quarantine decision read against the older paragraph alone would now point at a file that no longer exists in the form it describes. -->
**2026-11-23 agent-activity-writers split (RUFU-869):** RUFU-956 kept `packages/engine/src/__tests__/agent-activity-writers.test.ts` intact because its own contract was the ledger row, and it named this card as the owner of the file's `*.test.ts`-named PostgreSQL block. That naming question is delivered here: the file's `pgDescribe("engine agent activity durable writer", ...)` block - 5 cases, register record 17's subject - moved byte-identically into `packages/engine/src/__tests__/agent-activity-writers.pg.test.ts`, and the plain-named file keeps its 6 mocked-lane cases, which now pass with no database present (`FUSION_PG_TEST_SKIP=1`). Neither half carries a ledger row or a Vitest `exclude`, so neither is under a deletion clock. Why a split rather than a rename: no engine lane selects by the suffix - `engine-default` discovers `src/**/*.test.ts` and already runs every engine file that carries the suffix, so a count is deliberately not quoted here because it grows with every file the contract adds - and `scripts/__tests__/engine-vitest-gate-policy.test.mjs` pins that the default core config keeps discovering PostgreSQL tests, so an exclusion would move nothing and would break a tested contract. `scripts/check-pg-test-naming.mjs`, in the blocking `test:gate:static` chain, now refuses the combined shape at the commit that introduces it. The quarantine mechanism keys on the whole file, which is the whole reason a mixed file cannot survive it: a second sighting anywhere in it evicts the cases that never touch a database.


### Validate before excluding and preserve timeout budgets

Capture **full runner output** before recording or filing a ledger entry—for example, tee it to a file. Never pipe a dot reporter through `tail`: the summary remains but the `FAIL` identity lines needed for evidence are truncated.

Validate a quarantine-bound file **before** adding its exclusion. The dashboard quarantine array is spread into every dashboard project exclude, so even an explicitly named CLI file is suppressed afterward; no CLI flag removes a configured exclusion. The only local route back to validation is an uncommitted removal of both lockstep entries. Hoisting expensive real-dependency construction into a reusable per-file `beforeAll` is a valid structural rescue, but it inherits the hook timeout and does not by itself fix a duration-driven flake. Do not widen a timeout under a “deliberate budget” framing without an owner-approved policy exception; FN-8647 and [#3245](https://github.com/Runfusion/Fusion/issues/3245) document this distinction.

When proving that a quarantine change did not alter the budget, inspect the **staged** diff before the final lockstep commit and fail nonzero on any added **or removed** config `testTimeout`, `hookTimeout`, or `teardownTimeout` line—removal falls back to a runner default. Then parse the resulting test source rather than applying a line-wise diff regex: any expression in a hook's second or case's third timeout position is forbidden regardless of its shape (`15 * 1000`, a bare identifier, or a cast all count). Resolve calls through a `vitest` import alias map and namespace bindings; reject local rebinding and computed access outright. Rebinding detection must scan the whole initializer/assignment RHS, not one root identifier, so container forms such as `const [h] = [beforeAll]`, object/conditional/sequence wrappers, and element access are caught while direct invocation callee positions are skipped.

Inspect options objects recursively through inline object-literal spreads. Reject every non-inline spread and every computed option key; identifier-spread immutability/dataflow proofs are unsound under direct and alias mutation. An out-of-tree guard must resolve TypeScript from the repository CWD with `createRequire(path.join(process.cwd(), "package.json"))`; an unrunnable guard is a hard failure. For a non-collection check, classify Vitest's status and no-files diagnostic first, then parse only the JSON test-file list: the diagnostic itself echoes the requested path.

### Vitest timeout-appeasement guard

`scripts/check-no-test-timeout-appeasement.mjs` runs in the fast `pretest`, `pretest:full`, and `test:gate` paths. It scans tracked `packages/**/*.test.*` and `plugins/**/*.test.*` files for per-file or suite-level Vitest timeout bumps, including `vi.setConfig({ testTimeout: ... })`, `vi.setConfig({ hookTimeout: ... })`, and bare `testTimeout:` / `hookTimeout:` properties in test files. It deliberately ignores global `vitest.config.*` timeouts.

Legitimate legacy exceptions must be recorded in `scripts/lib/test-timeout-appeasement-allowlist.json` as `{ "file": "<repo-relative test path>", "reason": "<owning cleanup/quarantine task and rationale>", "allowlistedAt": "YYYY-MM-DD" }`. Allowlisting is temporary: the real fix is to quarantine the flaky test or narrow the slow seam, then remove both the timeout bump and the allowlist entry.

**CLI shared-fixture rescue pattern (FN-6430):** the 2026-06-14 `@runfusion/fusion` quarantine batch passed direct runs but timed out or bled state only under package/workspace load. The rescue fixed the shared isolation seam, not the timeout: sweep stale top-level `fn-test-home-*` roots with a bounded one-level prefix scan, reject inherited `HOME` values that do not live under the current `fusion-test-workers-*` root, recreate/remark the worker root before each `mkdtemp`, reset module/singleton fixture state in the affected suites, close real stores created by research helpers, and narrow slow real-store seams by moving package imports out of timed test bodies. When rescuing a similar CLI batch, prove it with repeated rescued-file runs plus `pnpm --filter @runfusion/fusion test`, audit rescued files for `vi.setConfig`/`testTimeout`/`hookTimeout` appeasement, and keep ledger/config removals in the same commit.

**Non-CLI quarantine sweep pattern (FN-6433):** for engine/core/dashboard batches, first remove quarantine excludes only in temporary local configs and run the exact quarantined files together so suite-load coupling is visible before editing the ledger. Rescue is valid when the grouped package lane proves the invariant now holds (for example, FN-6433 fixed engine cross-file interference by replacing broad `activeSessionRegistry.clear()` cleanup with path-scoped unregistering) or when a prior shared-fixture fix is demonstrated under package load. Delete duplicate/low-value files under the ratchet when another deterministic suite owns the same invariant. Finish by making `scripts/lib/test-quarantine.json` and every package Vitest exclude array converge in one commit, then prove the empty/non-empty state with package lanes, `pnpm test:gate`, `pnpm test`, `pnpm build`, and the bounded temp-leak output from `pnpm test`.

**2026-06-15 rescue batch (FN-6486):** two same-day quarantines were rescued before their 2026-06-29 deletion deadline. `store-concurrent-writes.test.ts` kept its WAL/`transactionImmediate` regression value by making the external lock helper's timed release use synchronous `Atomics.wait` inside the child process, removing event-loop timer scheduling as the load-only flake source without widening retry windows. `extension-task-tools.test.ts` kept its worktree-root task-tool coverage by closing each real `TaskStore` fixture before temp-root removal and using non-hoisted mock cleanup. The reusable pattern is to remove scheduler/resource leaks in the helper or fixture seam, then prove the rescue with repeated exact-file runs plus package lanes, not with timeout bumps, retries, assertion loosening, or worker changes.

**2026-06-17 core cleanup rescue (FN-6600):** a broad `@fusion/core` timeout cluster was accompanied by `fusion-test-workers-*` `ENOTEMPTY`, while the named files passed in isolation and then under the package lane with the broad-run worker budget. The rescue hardened the shared worker-root teardown's bounded `ENOTEMPTY`/`EBUSY` retry window and added explicit cleanup-invariant coverage, then removed the same-day core quarantine entries in ledger/config lockstep after proving the unexcluded package lane. Reusable pattern: when multiple core files fail with a shared worker-root cleanup signature, fix or prove the shared cleanup seam first; only quarantine residual files after the loaded unexcluded core lane still fails without a seam fix.

**2026-06-18 engine isolation rescue (FN-6610):** a full `@fusion/engine` lane reported unrelated expectation drift, vanished-cwd/git-config errors, and SQLite `unable to open database file` failures. The reusable isolation fix is to revalidate the shared test cwd/HOME/worker-root seam at the operation boundary: subprocess wrappers recreate the owned worker root, HOME, and cwd immediately before `git`, direct SQLite setup helpers recreate their redirected `.fusion` parent before `DatabaseSync`, and regression coverage removes the redirect sink/HOME/cwd mid-test before proving `mkdtemp`, SQLite open, and git config all still work. Do not mask this class with retries, worker reductions, or timeout bumps; quarantine only residual files after the shared seam and direct-open parents are proven under package load.

<!-- FNXC:CliTestReliability 2026-06-19-13:32: FN-6734 found the same CLI affected-lane symptom can mix leaked real TaskStore handles, oversized truncation fixtures, and runtime-dist mocking order. Rescue this class by closing stores before fixture cleanup, keeping truncation data deterministic but small, and importing complete built barrels through Vitest before doMock; do not reduce workers, widen timeouts, or add quarantine entries unless the loaded package lane still fails after those seams are proven. -->

**2026-06-19 CLI affected-lane rescue (FN-6734):** a broad `@runfusion/fusion` lane reported default 5s test-body timeouts and `fusion-test-workers-*`/fixture `ENOTEMPTY` cleanup noise while isolated files exposed closeable real-store handles and a runtime-dist mock that was sensitive to package-lane module graph ordering. The rescue closed each real `TaskStore`/`AgentStore` before removing its temp fixture, kept task-list truncation coverage under the default timeout by reducing filler size rather than assertions, and preloaded the built `@fusion/core` barrel with `vi.importActual` before `vi.doMock` so complete dist artifacts exercise the CLI surface while partial stale dist skips cleanly. Prove this class with targeted file runs, `pnpm --filter @runfusion/fusion test`, the timeout-appeasement guard, bounded temp-prefix cleanup output, and the normal workspace gate/build; leave the CLI quarantine array empty when no file is actually quarantined.

<!-- FNXC:PostgresFlakeDiagnosis 2026-08-16-17:30: FN-9125 requires a suspected PostgreSQL cluster to be split by actual imports and retained full runner output before changing the shared harness. A mocked engine unit with no harness import is an independent deletion-ratchet decision; current non-reproduction of a core PG first sighting is escalated because policy keeps the core PG quarantine array empty. -->

**2026-08-16 PostgreSQL first-sighting diagnosis (FN-9125):** First classify each file by its real dependency path, not nearby failure timing. Retain complete `tee` output for repeated package lanes and record fan-out, server capacity, and target identities. If a current run cannot link a PostgreSQL test assertion to golden-template, DDL, pool, or teardown evidence, do not add timeouts/retries or infer a harness change: obtain CI/host activity and phase timings. A core PostgreSQL file is escalated rather than quarantined because `quarantinedCoreTests` remains policy-pinned empty; a non-PG engine file follows normal ledger-plus-exclude lockstep.

<!-- FNXC:PgTestHarnessTeardownDiagnostics 2026-08-16-19:32: FN-9127 requires a 15s PostgreSQL afterAll abort to preserve evidence before a hook can be killed. Diagnostics therefore observe pending teardown work with unref'd watchdogs, synchronously flush evidence, and cap a separate short-lived activity probe rather than extending or perturbing the teardown. -->

### PostgreSQL teardown diagnostics

Set `FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS=1` only while investigating an integration-test teardown. The default is off: no timer, probe connection, query, or sink file is created. When enabled, the shared PG harness records `store.close`, `layer.close`, `adminSql.end`, `dropDatabase`, and `rmRootDir` timings. `FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS_THRESHOLD_MS` (default `2000`) arms each phase watchdog; `FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS_HOOK_WATCHDOG_MS` (default `12000`) covers the whole teardown, safely below the inherited 15s hook budget. These are diagnostic observation bounds, never timeout extensions: a watchdog fires while work is still pending, so an aborted/hung teardown has evidence rather than only a post-hoc silence.

On a watchdog breach, the harness lazily opens one dedicated maintenance connection and queries `pg_stat_activity` across all databases. `FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS_PROBE_TIMEOUT_MS` (default `1500`) bounds connect/query/close; `FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS_MAX_PROBES` (default `3`) caps probes per process. Probes are single-flight, use no runtime or admin pool, are force-closed on abort, and are never awaited by teardown work. Timers are unref'd and every diagnostics failure is fenced, so the observer cannot keep a worker alive or change the outcome it measures.

Set `FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS_LOG=/path/to/teardown.jsonl` to synchronously append one JSON object per record. The schema includes timestamp, pid/worker, `trigger` (`phase-complete`, `phase-watchdog`, `teardown-watchdog`, or `snapshot`), phase-duration map, thresholds, `phaseIncomplete`/`elapsedAtSnapshotMs`, probe outcome/suppression, and snapshot rows (`datname`, state, wait event, backend type, query age, and backend count). Sink errors only fall back to `[pg-teardown-diagnostics]` stderr output. For the next loaded sighting, preserve full output and structured evidence with:

```bash
FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS=1 \
FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS_LOG=/tmp/fn-9127-diag-core.jsonl \
VITEST_MAX_WORKERS=12 \
pnpm --filter @fusion/core test 2>&1 | tee /tmp/fn-9127-core.log
```

Checkpoint parsed JSONL and run metadata in a durable task document after every run; `/tmp` is scratch storage, not the evidence system of record.

<!-- FNXC:PostgresFlakeDiagnosis 2026-08-19-11:56: FN-9146 requires loaded-flake campaigns to make a per-identity verdict rather than treating one red lane as proof for every subject. Capacity and gate selection are recorded because a configured gate may not include the investigated files. -->

For a pre-registered loaded-flake campaign, record PostgreSQL version, `max_connections`, reserved slots, baseline and peak backend counts, and each run's selected file list. Track each registered test or hook independently: a capture satisfies only that exact identity; every uncaptured identity requires the full pre-registered subject-containing run set. Preserve all runner output and JSONL as task attachments as well as checkpointing parsed counters in task documents. Do not count a configured lane that does not select a subject as negative evidence for that subject.

<!-- FNXC:PgDdlLaneMetric 2026-08-17-00:59: FN-9134 requires a pre-registered end-to-end band because teardown watchdogs become structurally meaningless when cleanup leaves the hook. The parser is intentionally report-only and the alternating samples are campaign observations, never Vitest retries. -->

<!-- FNXC:PgLoadedFailureCensus 2026-08-19-12:41: FN-9148 requires a retained loaded-lane failure population to be classified without contacting PostgreSQL, so a complete green log remains evidence rather than being conflated with a truncated capture. -->

### PostgreSQL loaded-failure census

Use `scripts/pg-loaded-failure-census.mjs` to inspect an already-retained Vitest runner log and its optional teardown-diagnostics JSONL. The script never opens a cluster or runs tests. Supply `--log`, `--diagnostics`, and the recorded `--ordinary-slot-ceiling`; repeat `--subject` to label campaign files without dropping them. Its output contains total and failing files, lifecycle and failure-shape breakdowns, observed backend peak/headroom, wait histogram, phase-duration order statistics, and watchdog/probe-degradation counts.

A run is `insufficient-data` when its runner log lacks a complete `Test Files` summary or when the reported failed-file count cannot be reconciled to parsed failure blocks. A complete passing summary instead produces `status: "measured"` with `failingFileCount: 0`; never treat that zero as missing evidence or coerce incomplete input to a healthy result.

<!-- FNXC:PgTimeoutBoundaryObserver 2026-08-19-14:33: FN-9149 requires a default-off observer that attributes setup, body, and teardown timeout boundaries without widening the budget it measures. The paired body window is necessary because Vitest invokes shared-harness beforeEach and afterEach as distinct hooks. -->

### PostgreSQL timeout-boundary observer

`FUSION_PG_TEST_TIMEOUT_BOUNDARY_OBSERVER=1` enables a diagnostic-only JSONL channel; when unset it creates no timer, probe connection, sink write, listener, or environment mutation. `observeBoundary()` wraps harness-owned setup and teardown work. `openBoundary()`/`closeBoundary()` span the shared harness's separate `beforeEach` and `afterEach` hooks, so `shared.body` measures test bodies without editing consumers. Each open body window receives a unique record `joinKey`; its stable file-level `supersessionKey` only closes a stale handle. Closing is idempotent; an abandoned window is superseded by a later open or disposed without inventing a completion.

The observer arms an unref'd watchdog at boundary start. Only a pending watchdog dispatches a maintenance-connection probe; completion records are host-only and emit when elapsed time meets `FUSION_PG_TEST_TIMEOUT_BOUNDARY_OBSERVER_THRESHOLD_MS` (default 2000; `0` measures every completion). With `FUSION_PG_TEST_TIMEOUT_BOUNDARY_OBSERVER_LADDER_MS` above zero, an independent unref'd checkpoint timer synchronously emits keyed payload-free `kind:"progress"` rows and rearms at that spacing. The last progress row is an elapsed lower bound for an abandoned boundary, with the configured spacing as its resolution; it is never a PostgreSQL-state snapshot. A settle/reject emits a keyed `kind:"terminal"` outcome without error text and clears both timers exactly once.

The watchdog first synchronously appends a keyed `kind:"breach"`, `payloadFree:true` record, then appends its enriched `kind:"watchdog"` probe result. This two-phase form preserves a joinable elapsed boundary when Vitest abandons work during the watchdog-to-probe residual window; a payload-free breach never affirms a cluster-state mechanism. A dispatched probe survives boundary settlement and appends when it resolves, with `settledDuringProbe`, `probeLatencyMs`, and optionally `probeStartDelayMs`; records can therefore be out of order and consumers must join by the per-window `joinKey`, never by JSONL order or the shared `supersessionKey`. `flush()`/`dispose()` drain bounded pending and queued probes; a missed drain becomes `probeSuppressed:"drain-timeout"`. The enabled-only `beforeExit` hook performs the same best-effort drain.

<!-- FNXC:PgTimeoutBoundaryObserver 2026-08-19-16:11: FN-9150 records checkpoint progress because settle-only telemetry censors exactly the boundaries Vitest abandons. Checkpoints and breach rows establish elapsed coverage, never cluster-state attribution or a reason to extend a timeout. -->

<!-- FNXC:PgTimeoutBoundaryObserver 2026-08-19-16:06: FN-9150 records a payload-free breach before probe scheduling because an inherited 15-second Vitest budget can abandon a boundary before the maintenance probe resolves. The record is coverage evidence only, never a cluster-state attribution. -->

<!-- FNXC:PgTimeoutBoundaryObserver 2026-08-19-16:56: Consecutive shared-harness bodies reuse a lifecycle supersession key, but each emitted window has a unique join key so a later healthy terminal cannot hide an earlier abandoned ladder boundary. -->

The independent, tighten-only bounds are `statement timeout < probe timeout < inherited budget`, `queue timeout < probe timeout`, and `threshold <= per-boundary watchdog < inherited budget`. A probe timeout is deliberately **not** tied to a short watchdog: forced wiring runs need a fast watchdog and a real cluster round trip. Floors are `MIN_WATCHDOG_MS`, `MIN_PROBE_TIMEOUT_MS`, and `MIN_STATEMENT_TIMEOUT_MS`; an impossible floor yields `bounds-floor`, never a wider budget.

| variable | default | purpose |
|---|---:|---|
| `..._LOG` | unset | JSONL destination |
| `..._THRESHOLD_MS` | 2000 | completion-record threshold; 0 measures all |
| `..._WATCHDOG_MS`, `..._WATCHDOG_SETUP_MS`, `..._WATCHDOG_BODY_MS`, `..._WATCHDOG_TEARDOWN_MS` | 12000 | global and per-boundary watchdogs |
| `..._PROBE_TIMEOUT_MS` / `..._STATEMENT_TIMEOUT_MS` | 1500 / derived below probe | bounded client/server probe stack |
| `..._PROBE_DRAIN_TIMEOUT_MS` | 3000 | bounded `flush()`/`dispose()` drain |
| `..._MAX_CONCURRENT_PROBES` | 1 | counting limiter, capped by `MAX_CONCURRENT_PROBES_CEILING` (8) |
| `..._PROBE_QUEUE_TIMEOUT_MS` | 0 | bounded slot wait; a queued probe records delay |
| `..._MAX_PROBES` | 4 | per-process diagnostic cost cap |

At concurrency 1 the cost profile matches the older single-flight observer. `probeSuppressed:"concurrency"` supersedes legacy `single-flight`; neither is a valid forced-wiring payload. The cap is configurable because once probes survive settle, a strict single flight would suppress simultaneous setup/body/teardown breaches. Probe payloads contain host load/CPU and watchdog scheduling drift (`eventLoopLagMs`, measured as the monotonic callback delay past its deadline at the snapshot instant), active SQL and lock/blocking rows, backend count, and golden-template owner/readiness plus separately reported granted advisory holders and non-granted advisory waiters. Only a non-owner waiter supports a template-convoy attribution; a holder alone does not.

For an enabled-wiring check, first run disabled and normal enabled bounds to compare duration, then threshold 0 to verify setup, `shared.body`, and teardown completion records, then force per-boundary watchdogs below measured elapsed times while independently retaining a probe/drain timeout above cluster round-trip and raising probe cap/concurrency to at least 3. Every forced boundary must have a non-suppressed payload; `cap`, `concurrency`, `bounds-floor`, `drain-timeout`, and `error` require diagnosis, not acceptance. Files using the shared harness are body-observable; direct `createTaskStoreForTest` files deliberately have no harness-owned body bracket and must be reported as `body-unobservable`.

Pass `--boundary-observer <jsonl>`, `--vitest-json <reporter.json>`, `--body-unobservable-files <list>`, and `--fully-unobservable-files <list>` to `scripts/pg-loaded-failure-census.mjs`. Capture the reporter per run with `--reporter=dot --reporter=json --outputFile=<reporter.json>`; it provides per-test duration and file identifiers but Vitest 3 provides no hook duration or failure position, so a hook-clock offset is unmeasurable rather than a point estimate. The census tolerates malformed and out-of-order rows, joins ladder/breach/enriched rows by key, and reports joined, `attributed-by-ladder`, `body-unobservable`, `position-unobservable`, and `unjoined` coverage counts plus probe suppression and latency distributions. `afterEach` consumer hooks are position-unobservable because the shared-harness body bracket closes before those hooks run. Failures from fully-unobservable files remain `unjoined` but are counted and listed separately so the known no-harness limitation is never mistaken for a missing observer join. Missing/empty input stays explicitly absent rather than a measured zero.

<!-- FNXC:PgClusterHygiene 2026-08-19-18:24: FN-9154 requires PostgreSQL campaign admission to distinguish a measured zero from an empty, failed, or truncated `psql -qAt` capture. The offline report consumes a complete envelope only and cannot authorize destructive cleanup.

FNXC:PgClusterHygiene 2026-08-19-18:58: PostgreSQL's unaligned boolean output is `false`/`true`, while the offline capture parser intentionally accepts the harness-compatible `f`/`t` representation. The documented query must normalize `datistemplate` so a live populated capture cannot be misread as a malformed measured zero. -->

### PostgreSQL campaign cluster-hygiene report

Before every FN-9152/FN-9153 campaign run, capture the maintenance-cluster rows and retain the three capture files plus the JSON report in the task document. The four counted hygiene classes are `fusion_test_%`, `fusion_schema_template%` per-module templates, `fusion_schema_template_<pid>_golden<token>` golden templates, and `fusion_pool_%`. The report classifies names itself, so the deliberately conservative SQL patterns cannot silently hide an unexpected matching name.

A capture is an envelope, not bare `psql -qAt` output: the `# fusion-hygiene-capture v1` banner, `kind`, cluster identity, ISO timestamp, query identity, declared row count, body, and terminal `# end` make `rows: 0` a measured zero. Missing, empty, header-less, truncated, count-mismatched, or wrong-kind captures are `insufficient-data`, never clean evidence. A supplied-but-unmeasured or wrong-kind `--markers`/`--liveness` companion makes the whole report `insufficient-data`; an omitted companion is not evidence, so Path A/C/D clean evidence requires all three captures supplied, measured, and bearing the same cluster identity. A stale marker row is dirty terminal evidence even when all four database counts are zero. With `PG_URL="${FUSION_PG_TEST_URL_BASE:-postgresql://localhost:25432}"` (the code-owned default since RUFU-848; `5432` is reserved for foreign servers), capture the database and marker rows as follows (write the displayed envelope fields around each query result):

```bash
capture() { # capture KIND QUERY SQL OUTPUT
  kind="$1" query="$2" sql="$3" output="$4"
  cluster="$(psql "$PG_URL/postgres" -qAt -c "SELECT current_setting('port') || '|' || version() || '|' || current_database();")"
  rows="$(psql "$PG_URL/postgres" -qAt -c "$sql")"
  { printf '%s\n' '# fusion-hygiene-capture v1' "# kind: $kind" "# cluster: $cluster" "# captured_at: $(date -u +%Y-%m-%dT%H:%M:%SZ)" "# query: $query" "# rows: $(printf '%s\n' "$rows" | sed '/^$/d' | wc -l | tr -d ' ')"; printf '%s\n' "$rows"; printf '%s\n' '# end'; } > "$output"
}
capture databases leftover-v1 "SELECT datname, pg_get_userbyid(datdba), CASE WHEN datistemplate THEN 't' ELSE 'f' END, (SELECT count(*) FROM pg_stat_activity a WHERE a.datname = d.datname) FROM pg_database d WHERE datname LIKE 'fusion_test_%' OR datname LIKE 'fusion_schema_template%' OR datname LIKE 'fusion_pool_%' ORDER BY 1;" databases.capture
capture markers markers-v1 "SELECT name, created_at FROM public._fusion_golden_templates ORDER BY 1;" markers.capture
# For each parsed template owner PID, record exactly one `<pid>|alive` or `<pid>|dead` body row from `ps -p "$pid" -o pid=` in an analogous `kind: liveness`, `query: liveness-v1` envelope.
node scripts/pg-cluster-hygiene-report.mjs --databases databases.capture --markers markers.capture --liveness liveness.capture --json
```

<!-- FNXC:PgClusterHygiene 2026-08-20-00:54: FN-9154 requires a broken supplied companion to fail closed and makes a safe-but-incomplete cleanup terminal, so campaign admission never mistakes unread evidence or a refused drop for hygiene. -->

The report is advisory: `reclaimable-dead-owner` means only recorded `dead` liveness plus zero sessions; missing liveness, an alive owner, an unparseable name, or sessions retains the row. It never grants approval. Removal requires all of G2–G6: that recorded liveness verdict, immediate zero-session recheck, one literal name-scoped `DROP DATABASE` **without** `FORCE` against a present target, equality-only deletion of that same marker row (never a broad stale-marker sweep), and a human-authored, verbatim, action-explicit, evidence-informed approval recorded after the pre-state evidence in the task's `removal-approval` document. Agents may never self-issue or infer that approval. A refused drop, pre-check abort, partial marker reconciliation, or unmeasurable/dirty post-state is terminal: record the evidence, file or reuse one scoped follow-up, exit honest-blocked, and never retry, force, or claim clean. Record the four counts for every campaign run; an absent report is FN-9152 R3 `leftover-counts-unrecorded` evidence, not a clean arm.

### PostgreSQL DDL loaded-lane acceptance metric

Use `scripts/pg-ddl-lane-metric.mjs` before judging a PostgreSQL DDL structural candidate. Run at least seven **interleaved** control/candidate pairs at `VITEST_MAX_WORKERS=12`; preserve one diagnostics JSONL sink and complete runner log per invocation. The exact lane is:

```bash
FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS=1 \
FUSION_PG_TEST_TEARDOWN_DIAGNOSTICS_LOG=/tmp/fn-9134-control-01.jsonl \
VITEST_MAX_WORKERS=12 \
pnpm --filter @fusion/core exec vitest run src/__tests__/postgres --reporter=dot 2>&1 \
| tee /tmp/fn-9134-control-01.log
```

Alternate the default control and enabled candidate; do not repeat an unfavorable completed run. The primary metric is median complete lane wall-clock time. Every run must be green and report zero surviving `fusion_test_%` databases. Completed `dropDatabase` p95/max, watchdog counts, and teardown-watchdog counts are descriptive only: moving cleanup out of the hook can zero them by construction.

The pre-registered verdict is `improved` only when each lane has at least seven valid samples, the candidate median is below the control's 25th percentile, and the candidate worst wall time does not exceed the control median. Any red run, missing wall time, or non-zero leak count is `no-improvement`; fewer than seven samples in either lane is `insufficient-data`. Generate a report without contacting the cluster:

```bash
node scripts/pg-ddl-lane-metric.mjs \
  --run control:/tmp/fn-9134-control-01.jsonl:/tmp/fn-9134-control-01.log:0 \
  --run candidate:/tmp/fn-9134-candidate-01.jsonl:/tmp/fn-9134-candidate-01.log:0
```

<!-- FNXC:EngineTestReliability 2026-06-27-10:05: FN-7119 rescued the 2026-06-26 engine scheduler/reliability quarantine burst by completing local TaskStore fakes for the scheduler heartbeat `updateSettings({ engineLastActiveAt })` write before adjusting any call-count assertions. When a scheduler batch reports zero mock calls or missing audit events after a heartbeat-era scheduler change, first mirror the production store surface in shared fakes and re-run the exact files together under `engine-default` / `engine-reliability`; do not weaken call-count invariants or quarantine ledger/config rows after the fake drift is fixed. -->

<!-- FNXC:TestQuarantine 2026-06-19-14:15: FN-6740 audited the same-day quarantine ledger as a coordinated deletion-ratchet batch. The ledger had 14 entries (3 dashboard, 6 core, 5 CLI) and every entry was mirrored in its package Vitest exclude; keep follow-up rescue/delete work scoped by subsystem so ledger/config edits remain lockstep and do not collide. -->

**2026-06-19 quarantine audit (FN-6740):** the 2026-06-19 ledger batch expires on **2026-07-03**. FN-6740 found no ledger/config half-state and chose no inline rescue/delete. The five CLI files (`extension-goal-tools`, `extension-mission-goal-tools`, `extension-task-tools`, `extension`, `research-extension-tools`) are explicitly deferred to FN-6734's outcome and must not get a duplicate rescue task. Five core files (`activity-analytics`, `db`, `store-create-summarize-deferred-hook`, `vitest-teardown-worker-root-cleanup`, `settings-export`) were rescued by FN-6741 after the loaded `@fusion/core` lane passed with only `store-concurrent-writes` re-quarantined; `settings-export` now closes its `TaskStore` before fixture cleanup. The dashboard files were split by likely root cause: FN-6742 rescued `session-cross-tab` cleanup `ENOTEMPTY` by closing the route/task-store seam before fixture removal; FN-6743 owns the third-repeat QuickEntryBox focus-restoration race after FN-6514/FN-6642; and FN-6744 rescued WorkflowNodeEditor duplicate-merge-seam concurrency by making fragment seam conflicts consult the loaded workflow IR before React Flow canvas nodes finish materializing. Until the remaining dashboard and core follow-ups rescue with root-cause evidence or delete under the ratchet, leave all corresponding ledger entries and package excludes in lockstep.

<!-- FNXC:CoreTests 2026-06-19-14:55: FN-6741 rescued five same-day @fusion/core quarantine entries after proving the broad core lane with only store-concurrent-writes still failing, then removed ledger/config entries in lockstep for the rescued files. Keep this rescue pattern evidence-driven: fix close-order leaks such as TaskStore handles before fixture cleanup, prove the package lane, and do not replace quarantine removal with timeout, retry, or worker-count appeasement.

FNXC:CoreTests 2026-06-19-15:05: Merge verification re-observed store-concurrent-writes failing under broad @fusion/core load with SQLite BEGIN IMMEDIATE lock exhaustion. Keep that single file quarantined until a root-cause fix proves the transient-lock regression under suite load; do not widen SQLite recovery timing to appease the flake. -->

**2026-06-19 core suite-load rescue (FN-6741):** `activity-analytics.test.ts`, `db.test.ts`, `store-create-summarize-deferred-hook.test.ts`, `vitest-teardown-worker-root-cleanup.test.ts`, and `settings-export.test.ts` were rescued before their 2026-07-03 deletion deadline. The key evidence was a loaded `pnpm --filter @fusion/core test` pass across the package after re-quarantining `store-concurrent-writes.test.ts`, with no `ENOTEMPTY`, `EBUSY`, hook timeout, or missed deferred hook in the rescued files. Four files needed no weakening because their regression value still held under load; `settings-export.test.ts` kept its import/export coverage but now closes the real `TaskStore` before removing the fixture root. `store-concurrent-writes.test.ts` remains in the deletion ratchet after merge verification re-observed the broad-lane SQLite lock flake. Required closure evidence for this class is ledger/config convergence, the rescued package lane, the timeout-appeasement guard, `pnpm test:gate`, `pnpm test`, `pnpm typecheck`, and `pnpm build`.

<!-- FNXC:CoreTests 2026-06-20-05:28: FN-6790 proved a loaded @fusion/core ENOENT can come from TaskStore deferred task-created work that writes task.json after close while a fixture removes the root. Rescue this class by making close quiesce active deferred write/hook work and skip late work after closing; prove it with a controlled deferred-summarizer regression, loaded core lane, timeout-appeasement guard, and bounded temp-prefix output, not retries, timeouts, or worker reductions. -->

**2026-06-20 core task-documents rescue (FN-6790):** `packages/core/src/__tests__/task-documents.test.ts` stays loaded and unquarantined. The broad-lane symptom was an `ENOENT` during atomic `task.json` rename; the root-cause class is fire-and-forget `TaskStore` deferred task-created work (title summarization and task-created hook) entering an update after `store.close()` while the fixture root is being removed. The fix tracks active post-summarization write/hook work, makes `close()` mark the store as closing and await active work, and skips late deferred work that has not entered the write phase so intentionally stalled summarizers do not hang teardown. The regression test releases a controlled deferred summarizer only after close and root removal, then asserts the fixture root is not recreated. Closure evidence is targeted file coverage, a loaded `pnpm --filter @fusion/core test` pass, timeout-appeasement guard, bounded `fusion-test-workers-*`/`kb-task-docs-test-*` output, `pnpm test:gate`, `pnpm test`, `pnpm typecheck`, and `pnpm build`; no quarantine ledger/config entries or timeout/worker appeasement are allowed for this file.

<!-- FNXC:CliTests 2026-06-20-10:09: FN-6795 rescued `store-concurrent-writes.test.ts`, `extension-goal-tools.test.ts`, `extension-mission-goal-tools.test.ts`, and `research-extension-tools.test.ts` after targeted and loaded lanes passed, but retained/re-quarantined `extension-task-tools.test.ts`, `extension.test.ts`, and newly observed `bin.test.ts` because the full @runfusion/fusion package lane still produced suite-load-only timeouts. Keep ledger/config lockstep and let the 2026-06-19 residual entries delete on 2026-07-03 unless a fixture-load root cause is fixed; do not widen timeouts, add retries, or change worker budgets. -->

**2026-06-20 residual CLI quarantine triage (FN-6795):** the six `2026-06-19` residual entries were temporarily unexcluded and exercised under targeted and loaded lanes. `store-concurrent-writes.test.ts`, `extension-goal-tools.test.ts`, `extension-mission-goal-tools.test.ts`, and `research-extension-tools.test.ts` were rescued because their direct and package/gate lanes stayed green with no `ENOTEMPTY`, lock exhaustion, or cross-test state drift. The final full `@runfusion/fusion` lane still timed out `extension-task-tools.test.ts`, `extension.test.ts`, and a newly observed `bin.test.ts` case only under package load while the focused rerun passed, so those files remain quarantined in ledger/config lockstep with the original 2026-07-03 deletion deadline for the two 2026-06-19 residuals. Treat future work as a fixture-load root-cause search, not timeout/retry/worker appeasement.

<!-- FNXC:CliTests 2026-06-21-09:58: FN-6839 rescued the retained `bin.test.ts`, `extension-task-tools.test.ts`, and `extension.test.ts` entries by proving the remaining root cause was not a task-created-hook-only skip but unawaited async TaskStore/cache shutdown before temp-root removal. Await cached/direct store closes, prove grouped and full package lanes unexcluded, and keep ledger/config empty for these files unless a new invariant fails. -->

**2026-06-21 retained CLI quarantine rescue (FN-6839):** `bin.test.ts`, `extension-task-tools.test.ts`, and `extension.test.ts` were rescued before their 2026-07-03/2026-07-04 deletion deadlines. The failed prior attempt to skip `task:created` hooks ruled out a hook-only root cause; the real reusable invariant is that `TaskStore.close()` is async and must be awaited for both extension cached stores and direct fixture stores before removing temp roots, otherwise deferred filesystem work and SQLite/WAL handles can survive under loaded `@runfusion/fusion` workers. `closeCachedStores()` now awaits each cached store close, the quarantined fixtures await direct/cached shutdown, and the extension regression test asserts cached shutdown does not resolve before async close settles. The three ledger entries and `packages/cli/vitest.config.ts` excludes were removed in lockstep; the grouped three-file lane and full CLI package lane pass unexcluded with no hook/body timeout, no `ENOTEMPTY`/`EBUSY`, and no timeout/retry/worker appeasement. The broader `pnpm test` command is currently blocked before tests by unrelated line-count guardrail failures tracked by FN-6849, not by these rescued CLI files.

<!-- FNXC:DashboardSessionTests 2026-06-19-16:19: FN-6742 proved dashboard session cross-tab coverage still catches real lock-holder regressions under mutation, but its route-only harness leaked TaskStore-backed `.fusion` cleanup work under a loaded shard. Rescue this class by disposing the API router, stopping scheduled session cleanup, closing stores/databases, and draining bounded check turns before removing the worker fixture; do not widen timeouts, add retries, or reduce worker load. -->

**2026-06-19 dashboard session-cross-tab rescue (FN-6742):** `packages/dashboard/src/__tests__/session-cross-tab.test.ts` was rescued before its 2026-07-03 deletion deadline. The loaded `dashboard-api-quality-backfill` shard reproduced the original `fusion-test-workers-*` `ENOTEMPTY` cleanup failure with the quarantine exclude temporarily removed, while the test's assertions retained value by failing when the expected lock holder was mutated from `tab-a` to `tab-z`. The fix keeps the test unquarantined by disposing the created API router, stopping `AiSessionStore` scheduled cleanup, closing the real `TaskStore`/SQLite handles, hiding route EventEmitter hooks not used by this harness, and draining four bounded check-phase turns before deleting the temp root. The ledger and `packages/dashboard/vitest.config.ts` exclude were updated in lockstep; later loaded runs no longer failed this file, and unrelated dashboard loaded-suite failures are tracked separately rather than weakening this test.

<!-- FNXC:DashboardTests 2026-06-21-12:55: FN-6860 found dashboard quarantine ledger/config drift after earlier rescues: session-cross-tab was still ledger-only, while dev-server-process remained excluded. Treat dashboard rescue closure as a loaded-shard proof plus same-commit ledger/config convergence; stale ledger-only entries should be removed after loaded proof, not re-quarantined.

FNXC:DashboardTests 2026-06-22-18:05: FN-6937 found FN-6860's session-cross-tab ledger-removal claim had not landed at HEAD even though the Vitest exclude was already absent. Confirm the ledger JSON at HEAD before declaring dashboard quarantine cleanup complete, then remove ledger-only stale entries after loaded-shard proof rather than re-adding excludes. -->

**2026-06-21 dashboard quarantine lockstep cleanup (FN-6860):** `packages/dashboard/src/__tests__/dev-server-process.test.ts` and `packages/dashboard/src/__tests__/session-cross-tab.test.ts` were intended to be cleared from the deletion ratchet after repeated `dashboard-api-quality-backfill` loaded-shard runs passed with the excludes removed. `dev-server-process` kept its process-lifecycle regression value by tracking lifecycle generations, disposed state, active stdout/stderr line work, and fallback probe work before close/failure cleanup resolves; its tests now assert duplicate URL detection is suppressed and probe timers are cleared on failure/restart/cleanup. `session-cross-tab` needed no code change in this batch because it was already active in Vitest config, but FN-6937 later found the stale ledger-only entry still present at HEAD. Closure evidence for this class is the grouped rescued-file lane, full `test:quality:api:backfill` runs, ledger/config empty-state convergence, lint, gate, `pnpm test`, and build, with no timeout/retry/worker appeasement.

**2026-06-22 stale ledger-only dashboard cleanup (FN-6937):** `packages/dashboard/src/__tests__/session-cross-tab.test.ts` was already active because `packages/dashboard/vitest.config.ts` had no quarantine exclude. FN-6937 reconfirmed the rescue under the loaded `dashboard-api-quality-backfill` shard, mutation-tested the lock-holder assertion by changing `tab-a` to `tab-z` and observing the expected failure, reverted the mutation, reran the loaded shard cleanly, and then removed the stale ledger-only row from `scripts/lib/test-quarantine.json`. Required closure evidence is ledger/config convergence, no `session-cross-tab` ledger match, the loaded backfill shard, the timeout-appeasement guard, bounded temp-prefix output showing no `kb-session-cross-tab-*` roots, `pnpm lint`, `pnpm test`, and `pnpm build`.

<!-- FNXC:WorkflowNodeEditorTests 2026-06-19-18:24: FN-6744 proved WorkflowNodeEditor duplicate-merge coverage still catches a real product race: the palette can be used after workflow IR loads but before React Flow nodes exist. Rescue this class by checking seam conflicts against the authoritative loaded IR during initial canvas materialization, then prove desktop and mobile conflict surfaces under the loaded dashboard components-b lane; do not add waits, retries, worker reductions, or timeout appeasement. -->

**2026-06-19 dashboard WorkflowNodeEditor rescue (FN-6744):** `packages/dashboard/app/components/__tests__/WorkflowNodeEditor.test.tsx` was rescued before its 2026-07-03 deletion deadline. The original duplicate-merge test passed in isolation but was load-sensitive because `handleInsertFragment` derived existing seams only from transient React Flow nodes; a fast palette click could arrive after `activeWorkflow.ir` loaded but before the canvas nodes materialized, allowing an invalid duplicate merge seam instead of showing the conflict alert. The fix keeps the test unquarantined by treating IR merge nodes as the merge seam and by unioning seams from the loaded IR only during initial canvas materialization, preserving post-load canvas-state semantics. Regression coverage now exercises both desktop and mobile fragment insertion surfaces and asserts the conflict affordance appears without growing the rendered graph. The ledger and `packages/dashboard/vitest.config.ts` exclude were removed in lockstep; targeted file runs, repeated `test:quality:app:components-b`, lint, gate, typecheck, and build are the closure evidence. A broader `@fusion/dashboard test` run currently fails unrelated Command Center ProductivityArea mock drift tracked by FN-6754, so do not re-quarantine WorkflowNodeEditor for that lane.

<!-- FNXC:DashboardTests 2026-06-19-22:14: FN-6753 classified `routes-auth.test.ts` as suite-load coupled rather than a proven low-value flake: it timed out in the broad dashboard API backfill shard, but repeated loaded local shard runs did not isolate a root-cause teardown or probe-spy leak. Keep auth-critical assertions active by moving the file into the curated dashboard API shard and out of the contended backfill glob; do not quarantine, widen timeouts, retry, or reduce worker load without new root-cause evidence. -->

**2026-06-19 dashboard API shard isolation (FN-6753):** `packages/dashboard/src/__tests__/routes-auth.test.ts` is classified as **suite-load coupling**. The observed symptom was a timeout only under the broad `dashboard-api-quality-backfill` shard; five loaded local runs of the isolated shard did not expose a concrete teardown, probe-spy, or product-code root cause. The remedy is shard isolation, not quarantine: keep `routes-auth` in the curated `dashboard-api-quality` include list so authentication coverage stays active, and let `backfillApiExclude` remove it from the broad `src/**/*.test.ts` backfill glob. Use the same pattern for critical route suites that fail only under broad backfill contention after loaded local proof cannot identify an owned fixture seam: preserve coverage in a curated shard, document the classification, and avoid timeout bumps, retries, worker reductions, or ledger entries unless a later loaded run proves a real flaky file that needs the deletion ratchet.

**2026-06-16 rescue (FN-6514):** `packages/dashboard/app/components/__tests__/QuickEntryBox.test.tsx` was rescued before its 2026-06-30 deletion deadline. The file still caught real quick-entry behavior regressions, but it leaked jsdom descriptors for `window.innerWidth`, `window.matchMedia`, `document.visibilityState`, `URL.createObjectURL`, and `URL.revokeObjectURL`; a mobile viewport helper could leave later tests in the same dashboard backfill shard observing `innerWidth=375` and mismatched responsive assertions. The rescue removed the ledger/config quarantine entries in lockstep, captured each original `PropertyDescriptor` at module load, restored those descriptors (or deleted own properties that were originally absent) in `afterEach`, and added a guard test that mutates all rescued globals before asserting they return to their original descriptors. Reusable pattern: any test file that changes jsdom globals with `Object.defineProperty` or spies on replaceable globals must snapshot the original descriptor at the top of the file, restore it in every `afterEach`, and prove the invariant with a guard test; do not use timeout bumps, retries, worker changes, or blanket `vi.restoreAllMocks()` when module mocks depend on stable implementations.

**Gate eviction:** a flake inside the merge gate cannot block all merges while red — it is evicted by removing its line from the `engine-core` allow-list (no quarantine entry needed unless it should also leave the non-blocking tier).

**Gate admission:** the mirror operation — add the test's path to the `engine-core` `include` array in `packages/engine/vitest.config.ts`, citing the evidence of value (a real regression it caught) in the PR. Keep the project under its ~60s wall-clock budget.

**Product-race escalation:** a second quarantine in the same subsystem is a smell that the flake is a real product race, not test noise — look at the product code before deleting (a dashboard flake was "stabilized" three times before being found to be a real race; see `docs/solutions/ui-bugs/skill-autocomplete-highlight-reset-on-swr-revalidation.md`).

## CI shard balancing (duration-weighted)

`scripts/ci-test-shard.mjs` packs the 4 CI shards (`pnpm test:ci:shard --shard N --total 4`,
called from `full-suite.yml`, non-blocking) by **measured duration**, not test-file count, using the
committed `scripts/test-timings.json` snapshot (U1/R4). A package's weight is the sum of
its files' recorded durations; files (or whole packages) absent from the snapshot fall
back to the snapshot's **median per-file duration** so untimed packages weigh
commensurably. Untimed packages are named in a logged warning.

- **Engine** keeps `vitest --shard X/Y` virtual slicing (its `test` is a single vitest
  invocation: `--project=engine-default --project=engine-reliability`); slices are now
  weighted by duration.
- **Dashboard** is *not* `--shard`-sliced — its default `test` script is a bounded
  concurrent lane orchestrator, so a forwarded `--shard` cannot apply coherently. Instead
  each leaf quality lane (enumerated programmatically from `packages/dashboard/package.json`
  and the dashboard quality orchestrator) is a separately-weighted schedulable unit; a shard
  runs `pnpm --filter @fusion/dashboard run <lane>` for its assigned lanes. Every lane is
  assigned to exactly one shard. **Lane weight** is the sum of durations of
  the files the lane's `--project`s execute, derived from the vitest config project
  `include`/`exclude` globs (imported via `tsx`); if the config cannot be imported the
  package duration is apportioned evenly across lanes (logged as `even-apportionment`).
- **Inspect the plan without running it:** `node scripts/ci-test-shard.mjs --dry-run --total 4`
  (optionally `--shard N`) prints the planned `pnpm` commands and per-shard weight totals.
- **Measure per-process startup cost:** `node scripts/ci-test-shard.mjs --cold-start-probe <package-name>`
  runs the package's cheapest test file in isolation and reports `wall − test time` overhead
  (the signal behind the deferred vitest-4 upgrade gate).

### Snapshot staleness policy

The committed snapshot is validated for **integrity**, never for age: it must be parseable and
non-empty, carry a valid non-future `capturedAt`, and reference only test files that still exist.
The guard uses a supplied clock, so an old snapshot remains valid and cannot turn the lane red by
aging.

<!-- FNXC:CITestSharding 2026-12-20-14:22: A committed timing snapshot is validated for integrity at a supplied clock, never for age; staleness remains a planner warning and a separate operator-invoked freshness gate. -->

The snapshot carries `capturedAt`. If it is older than **30 days**, the planner prints a
prominent warning and proceeds (balance degrades gracefully toward the file-count status
quo, never below it) — it does **not** fail the build. Refresh is **manual/scheduled from
the default branch only**: each CI shard uploads per-shard JSON timing artifacts (U1), and
`node scripts/ci-test-shard.mjs --write-timings` merges them into the snapshot. Download the
shard artifacts into `.timings/` first (the default lookup directory), or pass
`--inputs-dir <path>` to point at wherever they were downloaded.

<!-- FNXC:CITestSharding 2026-08-10-18:12: A deleted test can leave a phantom path in the committed timing snapshot. Prune only that drift without fabricating fresh timing evidence or resetting the staleness budget. -->

When deleted test files leave phantom snapshot entries, run
`node scripts/ci-test-shard.mjs --prune-timings`. Pruning removes only paths absent from disk,
drops packages with no remaining paths, and **never restamps `capturedAt`**. A real refresh still
requires `--write-timings` with timing artifacts. The 30-day staleness budget remains a planner
warning plus a non-zero `--check-timings-staleness` exit code when the snapshot is missing or
older than the budget; an operator or scheduled job may invoke that gate, and CI never consults
it. The staleness mechanism and its non-zero exit are covered by synthetic fixtures in
`scripts/__tests__/ci-test-shard.test.mjs`. Package test wrappers that launch Vitest (including
`@fusion/desktop`) must forward caller reporter/output arguments unchanged: shard telemetry uses
`--reporter=json` plus a package-relative `--outputFile.json=.timings/timings-*.json`. Wrappers
may default to dot only when callers do not select a reporter; a successful artifact set must
include parseable, non-empty desktop `testResults` under `packages/desktop/.timings/`.

### Heap-floor probe: the bounded board-read measurement

`FUSION_PG_TEST_URL_BASE=postgresql://localhost:25537 pnpm heap:floor` (`scripts/lib/heap-floor-probe.mjs`,
operator-run, needs a Postgres so it is not in CI) answers the one board-read question a seconds-long lane
can answer: **N genuinely-overlapping same-shape whole-board reads must cost one underlying fetch**,
counted by the production attribution seam below the coalescing, with the same overlap at
`coalesce: false` required to cost one fetch per reader so the first rule cannot be satisfied by a broken
counter. It also bounds the transient peak against one materialization measured in the same run — never
against an absolute GiB figure or a ratio to the heap limit.

Three rules keep this lane from becoming a slope claim in disguise:

- **Leg A must overlap.** Every reader promise in a group is created before any is awaited. A sequential
  loop cannot demonstrate coalescing — it never has two reads in flight — and the curve it draws is the
  shape of the loop, not of the fix. An earlier sequential shadow of this question measured a flat curve
  and looked like a fix working. **Leg B (sequential) is a plateau control**; assert it does not climb,
  and never quote it as evidence that coalescing works.
- **GC between samples, at the baseline only.** Sampling the baseline live was measured to be wrong (the
  first group reported a peak of exactly 0). Collecting at the transient peak is what hides the mechanism,
  so post-GC `retainedBytes` is reported for context and is deliberately not an assertion.
- **The in-proc lane is `scripts/__tests__/heap-floor-probe.test.mjs`** (runs under `pnpm test:scripts`),
  which exercises the probe's verdict against an injected store: the overlap rule, its non-coalescing
  failure mode, per-leg concurrency attribution, and the factor rule reporting `gated` rather than
  `passed` without a sampler. It proves the probe can fail. It does not prove the store coalesces —
  `packages/core/src/__tests__/postgres/list-tasks-inflight-coalescing.pg.test.ts` owns that claim.

Measured figures, the calibration limitation, and the exact sentence this probe licenses ("four
overlapping same-shape board reads now cost one fetch instead of four") are in
[`docs/solutions/performance/heap-floor-probe-runbook.md`](solutions/performance/heap-floor-probe-runbook.md).
The `/metrics` soak over hours stays the only sanctioned way to write a heap-headroom sentence; do not add
a slope assertion to this lane to make it quotable.

## Weekly test velocity baseline

FN-6612 tracks feedback-loop velocity as signal-per-second, not as a new blocking gate. Refresh the weekly baseline from a clean worktree with:

```bash
pnpm test:velocity -- --measure --write-report
```

In `--measure` mode, the script first runs a non-measured build preflight (`pnpm build`) so the built CLI and workspace dist artifacts exist before any lane is timed. The preflight duration is setup cost and is excluded from `pnpm test:gate`, `pnpm smoke:boot`, and `pnpm test` history fields; if the preflight fails, the report records `Build preflight (pnpm build)` in Measurement failures instead of fabricating lane times or letting boot smoke appear unavailable. Use `--skip-build-preflight` only in CI or another environment that has already built the workspace.

After the preflight, the script runs `pnpm test:gate`, `pnpm smoke:boot`, and `pnpm test` with bounded async process supervision, then appends the measured row to `scripts/test-velocity-history.json` and rewrites the postable artifact at `docs/test-velocity-baseline.md`. It reads the slowest 20 files from the committed `scripts/test-timings.json` snapshot and the flake/quarantine count plus 14-day deletion-clock buckets directly from `scripts/lib/test-quarantine.json`; do not run the full suite just to populate the slowest-file table.

Use cheap report-only regeneration when measurements already exist:

```bash
pnpm test:velocity
```

Each week, copy the `Post to #leads` block from `docs/test-velocity-baseline.md`. If a measured command fails because the local environment is not ready, keep the failure recorded in the report instead of fabricating a time, then fix or rerun separately as appropriate. Do not wire `pnpm test:velocity`, `test:full`, or any slow-suite expansion into PR checks; the merge gate stays the thin Lint, Typecheck, Build, and Gate path.

The baseline document is generated; never hand-edit it. Attach a durable measurement verdict with `pnpm test:velocity -- --note "<text>" [--note-target <capturedAt|ISO-cycle>]`. Notes are persisted on their history entries and the report renders all annotated cycles newest first with no history window cap, so an old investigation remains visible after later weekly appends. `--note-target` must match exactly one entry; use its `capturedAt` timestamp when an ISO week would be ambiguous.

## Event-driven dispatch: no clock advance in a healthy path (FN-519)

Dispatch-wake regressions have one hard rule: **a healthy-path case may not advance a clock.** The
only settling primitive is a bounded microtask drain (`for (let i = 0; i < 12; i++) await
Promise.resolve()`), and a controlled promise or barrier is used where real ordering matters.

The reason is not style. Every consumer still has a periodic backstop — triage's poll interval, the
runtime's 2 s continuation relève, the deferral deadlines — so a case that calls
`advanceTimersByTime` or `runAllTimers` will pass through the BACKSTOP and prove nothing about the
event path it claims to cover. That is precisely how a 150 ms deliberate wait and a 15 s unreleased
deferral survived a green suite. Concretely:

- Do not advance a clock in a case asserting that an admissible card reaches planning, that a review
  starts after its planner is released, or that a freed slot admits a waiting card.
- DO advance a clock (or use a bounded failure deadline) in a case whose subject IS the backstop:
  lost-notification recovery, reconnection catch-up, or a genuinely temporal deadline.
- Assert a CLAIM or a session/node entry, not a spy on `poll()`/`kick()`. A wake function having
  been called is not evidence that a card started.
- Prove no busy loop explicitly. Removing a timed window also removes the accidental rate limit it
  provided, so a no-progress pass must be asserted to publish no new wake.
- Model durable persistence in store doubles. A fixture whose `listTasks` returns a frozen snapshot
  while the code under test persists `status: "planning"` keeps the same rows eligible forever; with
  an immediate wake that becomes an admission per turn. Modelling the write is the fixture stating
  the intent it already had.

Cross-process behaviour is proven against a REAL PostgreSQL server, because the guarantees are the
server's: `NOTIFY` after commit, nothing on rollback, nothing for the window before `LISTEN`. Use
`createSharedPgTaskStoreTestHarness` with an explicit bound `projectId` (the wake payload is
project-scoped, and an unscoped store deliberately publishes nothing), and point
`FUSION_PG_TEST_URL_BASE` at the server you provisioned. With the default local server there is
nothing to export: `pnpm pg:test:up` provisions `postgresql://localhost:25432` and the harness
already defaults to it. Only a CI-shaped server (service container with its own credentials) needs
an explicit export such as `FUSION_PG_TEST_URL_BASE=postgresql://postgres:postgres@localhost:<port>`.
A negative assertion needs a committed CONTROL wake to bound it, otherwise
it also passes against a dead subscription.

```bash
pnpm --filter @fusion/engine exec vitest run src/__tests__/event-driven-dispatch.test.ts \
  src/__tests__/dispatch-wake-wiring.test.ts src/__tests__/dispatch-latency.test.ts \
  --silent=passed-only --reporter=dot

pnpm --filter @fusion/core exec vitest run --config vitest.pg.config.ts \
  src/__tests__/postgres/dispatch-wake.pg.test.ts --silent=passed-only --reporter=dot
```

## Suite baseline and red-test attribution

<!-- FNXC:SuiteBaseline 2026-12-11-11:20:
The "pretest output is not a baseline" sentence below corrects the conflation this transfer had to
fix (STAS-369): a scratch lane carrying gates/pretest.txt proves nothing about the suite state at
the base revision, because pretest.txt is the output of the pretest hook (a set of validators),
not a run of the suite. The verdict and reason vocabularies are restated here because reviewers
read this file, not the script. -->

When a test run is red, the reviewer needs a mechanical answer to "was this red before my card
touched anything, or did this card make it red?" Hand attribution (file overlap plus an error
signature) either withholds clean cards or admits regressions. `scripts/suite-baseline.mjs`
ships the procedure: capture a phase artifact at the base revision, capture one at the card
revision, then attribute the reds from those two artifacts alone.

**The `pretest` hook output is NOT a suite baseline.** `gates/pretest.txt` (or any
`pretest-validators` output) is the result of the validator scripts in the `pretest` hook, not a
run of the test suite at any revision. A scratch directory containing only pretest output and
after-suite output has no baseline, and this tooling refuses to guess from it.

### The three-command procedure

The scratch directory defaults to `.fusion/suite-baseline/` at the repo root, which the
repo-wide `.fusion/` ignore rule already covers - captured artifacts are evidence to attach,
never source to track.

```bash
# 1. Capture the BEFORE half: run the lane at the base revision (a clean checkout on the
#    integration branch), pointing the json reporter into the scratch directory.
pnpm --filter @fusion/engine exec vitest run <lane-files> \
  --silent=passed-only --reporter=dot --reporter=json \
  --outputFile.json=.fusion/suite-baseline/<card>/raw/base.json

node scripts/suite-baseline.mjs capture --phase before \
  --scratch .fusion/suite-baseline/<card> \
  --report .fusion/suite-baseline/<card>/raw/base.json \
  --cwd <base-checkout> --command "<the lane command verbatim>"

# 2. Capture the AFTER half: same lane command at the card revision (this card's worktree).
pnpm --filter @fusion/engine exec vitest run <lane-files> \
  --silent=passed-only --reporter=dot --reporter=json \
  --outputFile.json=.fusion/suite-baseline/<card>/raw/card.json

node scripts/suite-baseline.mjs capture --phase after \
  --scratch .fusion/suite-baseline/<card> \
  --report .fusion/suite-baseline/<card>/raw/card.json \
  --cwd <card-worktree> --command "<the lane command verbatim>"

# 3. Gate: attribute every red from the two artifacts plus the git diff between the two
#    recorded revisions. No second suite run is needed for the intersection.
node scripts/suite-baseline.mjs gate --scratch .fusion/suite-baseline/<card> --cwd <card-worktree>
```

The root script alias is `pnpm suite:baseline` (same arguments).

### Artifacts

- `before-suite.json` / `after-suite.json` - one per phase. Each carries `schemaVersion`, the
  git identity of the checkout the suite actually ran on (`revision.sha`, `short`, `branch`,
  `dirty` - read from git, never asserted), the run counters (`numTotalTests`, `numFailedTests`,
  `normalizedFailureCount`, `countDelta`), the recorded `--command` provenance, and the sorted,
  deduplicated red list with one first-line failure `signature` per red.
- `attribution.json` - ALWAYS written by `gate`, even on refusal, before any verdict is
  reported: the classification (`preExisting` / `newRegression` / `unattributed` / `fixed`),
  the `signatureCounts` map (a repeated signature is a count, not a manual read), the resolved
  `changedFiles`, and the partial evidence gathered.

### The two vocabularies

Verdicts are closed: `clean | regressions | refused`. There is **no `skipped` value** - a
missing or malformed baseline is a hard refusal naming its reason code, never a silent pass and
never a fallback that reads `after-suite.json` as the baseline. Exit code 0 only for `clean`;
1 for `regressions` and for every refusal.

Refusal reason codes (each printed as `SUITE_BASELINE_GATE: refused - <CODE> <path>`):

1. `MISSING_BEFORE_SUITE` - the baseline artifact is absent (the original symptom this card fixes).
2. `MISSING_AFTER_SUITE` - the after artifact is absent.
3. `UNSUPPORTED_SCHEMA_VERSION` - the artifact declares a schema other than the current one; there is no legacy reader.
4. `MALFORMED_ARTIFACT` - the artifact is unparsable or missing required fields.
5. `REVISION_UNRESOLVED` - git returned no answer for the revision; a null git answer is unusable evidence, never an empty revision.
6. `REPORT_MISSING` - a `--report` path does not exist (a report directory is scanned recursively, like the post-merge collector).
7. `UNDERCOUNT` - the runner reported failures but zero normalized reds were captured; the artifact would contradict its own counters.
8. `DIFF_UNAVAILABLE` - `git diff` between the two recorded revisions returned no answer. An unusable diff is never read as an empty diff, because an empty list would silently reclassify every own regression as `unattributed`.

The honest-absence boundary: git returning `null` (unusable) always refuses; git returning an
empty answer is a real empty state (a green run records `failures: []`; a genuine empty diff
leaves every non-baseline red `unattributed`). A red list backed by zero counters is
legitimate; a counter above zero with zero recorded failures refuses.

### Classification semantics

Per after-red identity: present in the baseline is `preExisting`; absent and its file is inside
the diff between the two recorded revisions is `newRegression`; absent and outside the diff is
`unattributed` (surfaced for review, never called a regression without diff evidence, and never
folded into `preExisting`); baseline identities absent from the after artifact are `fixed`. A
non-empty `unattributed` bucket means the run is not fully explained by the diff and must be
read before merge. The diff-vs-red intersection is computable purely from the artifacts - the
tracked fixtures under `scripts/__tests__/fixtures/suite-baseline/` pin the classification with
no git and no suite run at all (`scripts/__tests__/suite-baseline.test.mjs`).

This gate is invoked by the human or agent running the procedure. It is deliberately not wired
into `pretest`, the merge gate, or CI: those runs carry no captured baseline and every run would
refuse.

## Targeted commands

```bash
pnpm --filter @fusion/core test
pnpm --filter @fusion/engine test
pnpm --filter @runfusion/fusion test
pnpm smoke:pipeline
pnpm test:scripts
node --test scripts/__tests__/*.test.mjs
```

For a single Vitest file, use package-local `exec vitest`:

```bash
pnpm --filter @fusion/core exec vitest run src/__tests__/central-db.test.ts --silent=passed-only --reporter=dot
```

## Changed-only test cache (`pnpm test`)

`pnpm test` runs `scripts/test-changed.mjs`, which selects only the workspace
packages affected by your branch diff (plus their reverse-dependents) and skips
packages whose content hasn't changed since they last passed. A per-package
pass-cache lives at `node_modules/.cache/fusion/test-cache.json`.

To see which mode a run would pick — and why — without running any tests:
`node scripts/test-changed.mjs --print-mode` prints the
`[test-changed] mode=… reason=… packages=…` decision line and exits.

### What a cache entry's hash covers (dependency-aware invalidation)

Each package's cache hash (`computePackageHash`) folds in, so any of these
changing forces that package to re-run:

- **The package's own tracked files**, hashed via the **working-tree bytes** for
  any file that is dirty (unstaged/uncommitted edits) or untracked-not-ignored,
  and via git's index blob SHA only when the file is fully clean. This means an
  **unstaged edit to a tracked file busts the cache** — no false HIT on a stale
  index blob.
- **Every transitive workspace dependency's own hash.** A change to `@fusion/core`
  invalidates the cache entries of `engine`, `dashboard`, `cli`, and everything
  else that (transitively) depends on it, even when the dependent's own files are
  untouched. This is the R11 correctness fix: a dependent is never cache-skipped
  when a dependency it consumes has changed.
- **Shared inputs folded into *every* package**: `pnpm-lock.yaml`,
  `tsconfig.base.json`, and the shared `packages/core/src/__test-utils__` tree.
  The test-utils tree is imported by nearly every package's vitest config via a
  relative cross-package path, including packages that have **no** `@fusion/core`
  workspace dependency (mobile, droid-cli, pi-\*, and the plugins). Folding it in
  globally (like `tsconfig.base.json`) guarantees an edit there invalidates the
  whole workspace.

The hash carries a version prefix (`HASH_VERSION_PREFIX`). Bumping it (done in U4:
`v1` → `v2`) invalidates every pre-existing entry exactly once; old-format cache
files are discarded gracefully rather than crashed on.

### Escape hatches

If you suspect a stale or wrong cache result (e.g. a flaky test that happened to
pass got cached, or you want to force a clean re-run), bypass the cache:

```bash
pnpm test --no-cache          # bypass cache reads AND writes for this run
FUSION_TEST_NO_CACHE=1 pnpm test
```

`--no-cache` re-runs every selected package without consulting or clearing the
cache file; a subsequent normal `pnpm test` still hits the cache. `pnpm test:full`
already passes `--no-cache` (a full run means full). These flags already exist;
this section documents them.

### TTL rationale (7-day expiry)

Entries older than **7 days** are treated as a MISS even on a hash match
(`CACHE_MAX_AGE_MS`). The TTL is intentionally retained even though dep-aware
hashing makes content-staleness impossible: it guards against **environmental
drift** that the content hash cannot see — toolchain/Node upgrades, OS or native
dependency changes, and other host-level shifts that can change test outcomes
without changing any hashed file. Seven days bounds that blind spot while keeping
the cache useful across a normal work week.

## Engine test helper convention

`packages/engine/src/__tests__/executor-test-helpers.ts` defaults both `isUsableTaskWorktree` to `true` and `classifyTaskWorktree` to `{ ok: true }` via a helper-level `worktree-pool` mock. To test failure paths, override with `vi.spyOn(worktreePool, "classifyTaskWorktree").mockResolvedValueOnce({ ok: false, classification: "unregistered", reason: "..." })` (or `isUsableTaskWorktree` for legacy call sites). Production liveness assertions in `executor.ts` are unchanged.

<!-- FNXC:EngineTests 2026-08-09-11:30: Graph-owned executor tests must explicitly provide their routed durable principal, and reused-worktree fixtures must pass the production-shaped fail-closed preflight before testing downstream behavior. -->
**Graph-owned executor fixtures:** Construct `TaskExecutor` with `createWorkflowRoutingAgentStore(store).agentStore`; graph routing otherwise fails closed before any implementation or review seam is reached. The shared helper defaults reused-worktree preflight to `reconcileSecretsEnvFingerprint → { executionSafe: true, outcome: "clean" }` and `refreshReusedWorktreeBase → { kind: "up-to-date", executionSafe: true, durableBaseSha: null }`. Override either mock with its documented blocked result when testing `WorktreeBaseRefreshError`; do not invent result-union members. `StepSessionExecutor` owns forced/new-session execution, but resume-vs-fresh `SessionManager` assertions must use an unpinned, single-session workflow because step sessions never resume `task.sessionFile`.

## Before reporting done

- Code changes: affected package tests + any directly relevant browser/build lane.
- Cross-package, shared test infrastructure, or CI changes: `pnpm test:full`.
- Production/bundling-sensitive changes: `pnpm build`.
- Staged CLI plugin core imports: run `pnpm --filter @runfusion/fusion exec vitest run src/__tests__/staged-plugin-core-imports.test.ts --silent=passed-only --reporter=dot`. The AST guard checks every staged plugin's non-test source against the CLI core-runtime shim and each plugin manifest; it intentionally rejects unclassifiable, namespace-escaping, default, and core-subpath imports.
- Substantial work: `pnpm verify:workspace`.
- If you skip a relevant lane, say why.

## Test file organization

Test for `src/foo.ts` → `src/__tests__/foo.test.ts`. Test for `app/components/Bar.tsx` → `app/components/__tests__/Bar.test.tsx`. `__tests__/` is the standard.

## What NOT to write

Tests should cover behavior a user could notice break, not implementation shape. Don't write:

- **CSS-class permutation tests** — use one `it.each` for the boolean matrix, not one `it` per combination.
- **Field-presence tests** when a payload-roundtrip test already exercises the same field.
- **React.memo tautologies** — testing `React.memo` tests React, not us. Test custom comparators directly, one case.
- **Mock-the-world wiring tests** — if a test mocks 8+ deps just to render a component, shim children with `() => null` or delete and rely on an integration test one level up.
- **Structural CSS assertions** — "tab uses .class-name not inline style". Consolidate into one aggregate layout-contract test per component.

Prefer `it.each` over copy-pasted `it()` blocks. When trimming, keep: first case + opposite case + any precedence/override case.

## What TO keep unconditionally

- Tests linked to an FN-ticket in describe/it names — these guard real regressions.
- Integration tests exercising real SQLite, real worker pool, or spawned processes.
- Lean core/engine unit tests with low mock burden.

## Testing short-circuit guards and output handoffs

<!-- FNXC:PlanReviewOutputExclusivity 2026-09-06-01:01: FN-299 showed that a passing event-driven test can exercise only an earlier short-circuit term, and that a writer-side assertion can target data the real reader intentionally ignores. -->

For a disjunctive event guard, exercise each term with the earlier terms unarmed. In particular, do not emit a setup event that inserts an ID into a set if deleting that ID is the guard's first term; the later durable predicates then become unreachable even though the test passes. Cover nominal evidence directly rather than treating an exception form (such as an operator bypass) as coverage of the ordinary producer result, and include an identical-event case for any deduplication set.

For an output-chain claim such as “review approval queues execution” or “revision notes reach planning,” assert all three boundaries: the durable gate, the production trigger, and its observable consumer effect. Use the real reader for transmitted data; do not assert against an audit or activity-log copy that the reader excludes. When several routes share the same top-level outcome, route assertions must use visited nodes, durable writes, and the final queue/replan effect rather than the shared outcome value.

## Test isolation for module-singleton state

<!-- FNXC:ConcurrencyAdmission 2026-08-01-06:57: Module-singleton admission state can survive mocked lane starts and unstopped processors, silently consuming capacity in later tests. FN-8671 fixes that root cause without quarantine: stop tracked owners first, then clear shared state in a finally block and assert the result through read-only inspection seams. -->

When a test owns a process-wide singleton that has asynchronous owners (timers, processors, or lane starts), use the same teardown in `beforeEach` and `afterEach`: await every tracked owner’s `stop()` with `Promise.allSettled`, then clear all shared state in a `finally` block. Do not clear first: a pending stop or callback can repopulate the singleton after the apparent reset. Test reset mutators establish cleanup; read-only inspection seams must prove reservations, mutex/draining state, registrations, and companion module-global slots are actually empty. Fix the isolation seam at the root rather than adding retries, wider timeouts, weakened assertions, or a quarantine entry.

## Cross-package Vitest mock scoping

<!-- FNXC:CliTests 2026-08-11-04:53: CLI tests that drive dashboard or engine source must resolve pi-coding-agent through one exact alias so their runtime mock reaches every workspace importer. -->

In this pnpm workspace, one dependency version can resolve to several peer-hashed instances. A `vi.mock` declared in a `packages/cli` test is keyed by the resolved module path, so it does not automatically reach `@fusion/dashboard` or `@fusion/engine` source that imports another instance. For `@earendil-works/pi-coding-agent`, retain the anchored package-root alias in `packages/cli/vitest.config.ts` (with subpath aliases ordered first). The symptom is a mocked function with zero calls alongside real runtime/provider log noise. Use an `importOriginal()`-spread factory when cross-package consumers need unmocked exports, and keep a guard that fails when the alias is removed.

## Standing Rule: Do Not Add Slow Tests (FN-5048)

- Default new tests to narrow seams, in-memory fakes, shared harnesses, and targeted assertions.
- For bug-fix regressions, also follow `AGENTS.md` → **Standing Rule: Fix the Invariant, Not the Repro (FN-5893)** so coverage proves the invariant across known surfaces, not just one repro.
- Prefer fake timers over real polling/time waits (FN-2707 pattern: advance timers inside `act(...)`, restore with `afterEach(() => vi.useRealTimers())`).
- Do **not** mask slowness by raising worker/concurrency knobs (`FUSION_TEST_TOTAL_WORKERS`, `FUSION_TEST_CONCURRENCY`, `VITEST_MAX_WORKERS`, workspace concurrency settings).
- Do **not** add net-new real-network calls, real-`setTimeout` polling loops, or mock-the-world component shells when a narrower seam exists.
- Real Pi SDK catalog tests in the engine package must use `src/__tests__/_model-runtime-fixture.ts`: warm its shared runtime in `beforeAll` and request a fresh registry rather than constructing `ModelRuntime` inside timed test bodies.
- Use the canonical taxonomy in **What NOT to write** and **What TO keep unconditionally** when deciding trim vs keep.
- See `docs/test-speed-audit-FN-5048.md` for the measured baseline offender list and optimization priorities.

### Plan premise contract

Every implementation PROMPT.md carries a short `## Plan Premises` section. Each bullet is exactly one JSON object from this closed grammar:

- `{"kind":"file-exists","path":"project/relative/path"}`
- `{"kind":"file-absent","path":"project/relative/path"}`
- `{"kind":"text-present","path":"project/relative/path","literal":"exact text"}`
- `{"kind":"text-absent","path":"project/relative/path","literal":"exact text"}`

Choose one to a few facts that the implementation actually assumes and that can be disproved against the card's own committed tree. Paths must be relative, normalized, non-glob paths inside the project; text literals are exact, non-empty strings. Do not use prose, commands, regular expressions, JavaScript, goals, or restated steps. Parser tests cover all four kinds plus absent/empty sections, malformed JSON, extra keys, unknown kinds, traversal, absolute paths, globs, and command-shaped lines.

**Which commit the facts are measured at** (STAS-282). A premise is a claim about a repository, so it is verified against committed content and never against a working tree: the shared project checkout belongs to no card (it is routinely detached or parked on another card's branch), and an uncommitted edit is not a fact. The evaluated commit is resolved in one order — the card's own worktree HEAD once the engine proves that directory is a linked worktree owned by that card, then the card branch tip, then the declared base or resolved integration branch, and otherwise the verdict is `unavailable` (retryable, fail-closed). Existence and object type come from `git ls-tree`, content from `git show`, and attribution from `git log`/`merge-base`; a path that is a committed directory or symlink is answered as the non-regular entry it is, and a path that would have to be reached through one does not exist. The refusal detail names the evaluated identity (`Evaluated at card branch fusion/fn-123 at 1a2b3c4d.`), so a reader can tell which commit disagreed.

**Two different failures.** Falsification by the card's own commit set is `premise-invalidated-by-delivery`: it is recorded once in History plus in the card's `premise-invalidated` task document, keeps the card promotable, and never enters the refusal ladder — amending the PLAN is the remedy, never deleting delivered content to make an old assumption true again. Falsification by an upstream commit the card did not make — including a landed commit that names a different card or no card — stays loudly `stale` and names that commit, because that plan really is false and the hold → replan → park rungs exist for it. A landed card whose own merged commit falsifies its premise is `premise-invalidated-by-delivery`, not `stale`: the card's branch is gone, so nothing but the commit's `Fusion-Task-Id` trailer distinguishes its own delivery from upstream, and misreading it re-implements finished work. A premise set holding both classes stays `stale` and names both, so the re-plan it triggers is told which facts already exist.

`packages/engine/src/__tests__/plan-premise-card-tree.real-git.test.ts` proves the identity ladder, the attribution split, and that evaluation writes nothing (status, refs, and HEAD are unchanged) against real temporary git repositories. `hold-release-plan-premises.test.ts` and `hold-release-awaiting-planning.test.ts` exercise the same verdicts through the release authority, so their fixtures commit real history rather than editing loose files.

<!-- FNXC:PlanPremiseTesting 2026-11-18-08:03 (RUFU-727): names the suites that hold the disposition, the shape gate, and the refusal wire contract added in RUFU-727, so a future change cannot drop one of the three layers. -->
**What the premise suites must cover** (RUFU-727). The disposition a verdict produces is a separate subject from the verdict itself, and it is asserted where the decision is made: `hold-release-plan-premises.test.ts` holds the disposition table over the re-check outcome, releases a card whose own branch consumed the plan's fact through a real delivering branch, reproduces the under-lock shape (predicate refuses on upstream drift, the delivered branch attaches before the publication re-check) as a declined pass with no episode and no gate row, and proves the existing operator Retry — `{ status: null, error: null, ...buildManualRetryResetPatch() }`, composed exactly as the live Retry surfaces compose it — makes a parked card promotable again and releases it on the delivery verdict with `workflowStepResults` untouched. A source-scan guard in the same file holds the no-waiver rule by code construct rather than by comment. The authoring side has two deterministic suites: `spec-validation-plan-premise-shape.test.ts` for the shape rule itself (exact and glob containment, `(new)` artifact declarations, separator canonicalization, every classifier exclusion, unreadable premises yielding no finding, and no IO), and `executor-plan-review-premise-shape.test.ts` for the Plan Review wiring, whose whole point is that a refusal spends no reviewer-agent call and no review-revision budget. The refusal's wire shape is pinned on both sides of the same contract: `register-task-workflow-routes.unplanned-reason-copy.test.ts` over the closed release-admission vocabulary, and `Column.rejection-copy.test.tsx` so no key the server can emit reaches an operator untranslated (FN-8471).

<!-- FNXC:PlanPremiseAuthoring 2026-11-25-19:00 (RUFU-894): the suites below own the two halves RUFU-679 exposed — which copy of the section a gate reads, and that prose in the authored body is refused where it is written. -->
**What the premise-shadowing and authoring suites must cover** (RUFU-894). Two properties sit underneath every premise verdict, and each is pinned where it is decided rather than where its symptom appeared. The **shadowing** suite is `plan-premises.test.ts`: the parser reads the section the planner authored and never the copy the intake block carries. Its fixture reproduces the measured RUFU-679 shape — the two `- {"premise":...,"confidence":...,"verification":...}` bullets quoted inside the marked region, the authored `kind`/`path`/`literal` bullets below it — and asserts the authored facts alone survive, so the quoted copy contributes nothing to the verdict. That suite also holds the four consequences of the design, each of which is a way the fix could have been wrong: a malformed AUTHORED section is still refused when the quoted intake copy is well formed (masking removes a copy, it never waives a rule); the `Plan Premises line N` a refusal names is still the line an operator finds in the file, because masking blanks bytes rather than deleting them; an absent or empty authored section stays a vacuous `missing-section`/`empty-section` read even when the intake block carries bullets, so the vacuous pass and the wedge stay distinct facts; and a document with no resolvable intake region parses byte-identically to before, including under CRLF. The same shape is then held at the **door**: `hold-release-plan-premises.test.ts` releases a card whose authored premises are shadowed by a quoted section with no episode and no gate row — no waiver and no new parameter anywhere on the premise surfaces (FN-245) — and refuses `plan-premise-invalid` on the AUTHORED section when the quoted intake copy is well formed, so a seam and the door cannot disagree about one artifact. The **publication** half is `prompt-document-integrity.test.ts`: the new `plan-premises-invalid-section` kind refuses a prose bullet inside the authored section and names the offending line and the required shape, refuses the backtick-wrapped premise that shipped as RUFU-1148, never refuses premises the operator merely quoted, and publishes a premises-free or fully-holding document unchanged. It is blocking because a card carrying it can never pass its first release pass. Its assertions run through the file's existing helpers (`generatedRegion` builds the marked region, `kinds` reads the report, `gateOutcome` runs the writer's own gate), so the premise kind is proven blocking on the same path the duplication kinds already travel, and the refusal's `detail` is asserted to carry the parse reason and the shared rule sentence rather than a paraphrase of them. The refusal is asserted over the store seam itself (`assertPromptDocumentPublishable` via `updateTask({ prompt })`), which is the one path every full-spec write crosses and which refuses before the row commit and before `PROMPT.md` is touched, so a refusal is a total no-op; `agent-tools-plan-premise-grammar.test.ts` holds the tool-level mapping of that refusal to `invalid-plan-premises`. The door stays the backstop for a spec that predates the rule. The **one-producer rule** for the authoring sentence is asserted on every surface that quotes it (`plan-premises.test.ts` scans the template and both policy procedures; `agent-tools-plan-premise-grammar.test.ts` asserts the writer's repair guidance interpolates the same constant, which is the only channel the fast-planning lane has for the rule at all). The constant itself lives in a Node-free leaf because the prompt modules that interpolate it are in the dashboard's browser bundle: `core-types-browser-leaf.test.ts` is what makes importing it from the parser module fail loudly in the gate rather than at `vite build`.

<!-- FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151): a premise section that cannot be parsed was refused only at the release door, so two planner-authored cards (RUFU-1100, RUFU-1148) sat ready for hours before anything said which line was wrong. These are the suites that own the two planning seams and the unchanged backstop. -->
**What the premise-grammar suites must cover** (RUFU-1151). Bullet parseability is a property of one section, so it is refused where the bytes are written, and the release door stays the backstop rather than being weakened into agreement. Four suites hold that split and each owns a different half: `spec-validation-plan-premise-grammar.test.ts` holds the detector alone, including the rule that decides every premise seam — the parser is strict and reports `missing-section` and `empty-section` as failures, while the checker passes exactly those two vacuously (RUFU-246), so a seam that copied the parser instead of the pass-through would refuse every premises-free plan. `agent-tools-plan-premise-grammar.test.ts` holds the writer seam: the refusal arrives before any write with the parser's reason and its `Plan Premises line N` sentence, persists nothing, attributes through the planning attempt's refusal list rather than being laundered into a retryable store outage, stands down to the store's material-shrink refusal so a truncated argument still gets its recovery pointer, and publishes a well-formed, premises-free, or empty-section document unchanged. `triage-plan-premise-grammar.test.ts` holds the plan-validation seam through a real `TriageProcessor`, including that the returned diagnostic is byte-identical for the same artifact (the RUFU-485 rejection identity is a digest of that string, so a diagnostic that drifted per pass would reset the park and buy another planner session) and that the dangling-reference diagnostic is still produced for a premises-free spec. `hold-release-plan-premises.test.ts` closes the loop at the door: each shape the seams now catch still measures `invalid-contract` through `checkPlanPremises`, and the same prompt is cross-checked against the same detector, so a seam and the door can never disagree about one artifact. Do not weaken any of these four into one another; the pair of planner seams is prevention and the door is the backstop, and a change that removes either half leaves the other half as the only thing standing between a malformed spec and the execution lane.

**Quoted operator headings are not contracts (RUFU-846).** A `## File Scope` heading (or any section heading) that appears inside the verbatim Original Description region is quoted operator text, not plan structure. Two consumers read PROMPT.md sections and both skip that region the way they skip fenced code blocks: the File Scope parser (`locateFileScopeSection` and every harvest built on it — validation, effective write scope, sanitize, the store read seam, `fn_task_file_scope_add`, the merge file-scope gate) and the one-generation publication gate (`inspectPromptDocument` / `assertPromptDocumentPublishable`, which the store write boundary and triage's deterministic validator both consult). The skip is proof-gated: the region is skipped only when it is marker-bounded, or when the document's unmarked body provably decodes to the card's stored operator text; otherwise the quoted heading still counts and still refuses, because hiding a region the board cannot prove would shrink a real scope or legalize a spliced document. When you write tests for either consumer, cover the quoted-heading shape (valid canonical section plus an operator quote containing a bare-heading fixture), the unprovable-region fallback (today's verdict preserved), and the genuinely-invalid entry inside the real section (still refused).

### Surface Enumeration checklist

Copy this checklist into a bug-fix or UI-affordance add/remove task's `## Surface Enumeration` section and make the implementation tests prove the invariant across every checked surface. This checklist applies to bug-fix tasks and UI-affordance add/remove tasks that add, remove, or restructure icons, buttons, chevrons/arrows, toggles, badges, menu entries, or click targets. See `AGENTS.md` → **Standing Rule: Fix the Invariant, Not the Repro (FN-5893)** for the enforced planning/review contract.

- [ ] Providers / bridges / execution paths touched by the invariant
- [ ] For merge fixes: every merge-admission door, including periodic feeds, merge workers, direct/manual doors, and workspace landing
- [ ] For content-bound merge gates: singular diff fingerprints, workspace per-repository evidence, unavailable/empty descriptors, disabled review groups, renamed review lanes, and workflow-selection provenance (reader absent, no selection, and read failure)
- [ ] For merge finalization: confirmed-merge reconciliation, non-checklist blockers, and no failed park after a landed merge
- [ ] For a change to **landing / delivery proof** (what makes a card allowed to close as delivered): every finalize authority that consumes the verdict — auto-merge finalization, the AI merge lane, the core merge door, and every recovery arm that routes through the finalize seam; the yardstick's source (the resolved default branch, never a field the asking lane wrote such as `mergeDetails.mergeTargetBranch`, and never a lane's own ref); the merge-strategy shapes (`squash` with blob identity because `git cherry` is blind under squash, `merge`/`rebase` where ancestry suffices, a per-task strategy override); the deferral shapes that must proceed rather than refuse (bare repo, mid-rebase, unresolvable `origin/HEAD`, unreadable checkout) beside the positive refusals; `autoMerge: false` and human-merge terminal lanes; a branch ref already deleted by landing cleanup; a sibling task branch advanced after this card's commit; and both operator surfaces (the CLI's printed verdict and the reopen seam must classify through one shared function, or an operator reads one answer and acts on another) (RUFU-702)
- [ ] For a self-healing sweep that re-proves an **already-terminal** card: that reporting is the only automatic write (lifecycle containment forbids a backward move out of a complete lane, so a re-queue would be a worse defect than the false badge), the probe's per-pass cost bound and its fairness cursor, that an UNMEASURED card produces no finding/notice/audit row, and that `null` (could not read) is never collapsed into `0` (read, came back empty) (RUFU-702 / RUFU-690)
- [ ] For execution/merge exclusion: live executor refusal with and without approval, reciprocal executor dispatch refusal during merge, in-flight review revocation, and final ref-advance recheck
- [ ] For worktree cleanup: active-session, successor-session after abort, raw/canonical path spellings, workspace sub-repository worktrees, and proof-gated ignored-only versus deliverable/unverifiable checkout content
- [ ] Long-running subprocess or verification-active surfaces when the invariant involves engine liveness, stuck detection, or command execution (`fn_run_verification`, configured commands, timeout/deadline behavior). Enumerate both halves of such an invariant — who **produces** liveness and who **consumes** it — because a heartbeat nobody emits and a heartbeat that is thrown away fail identically from the operator's side (RUFU-936: the streaming sandbox branch emitted nothing, and the classifier tested `inactivity` before the suppression that was supposed to consume it). Cover the branch production actually runs (a lane that always resolves a sandbox backend proves nothing through a branch it never takes), the wait **before** the subprocess exists (a process-wide slot queue), the bound that must stop the heartbeat so a wedged command cannot satisfy the watchdog forever, and the tracking-key spellings the consumer resolves (`<taskId>` versus `<taskId>-step-<N>`)
- [ ] For a background recovery sweep that writes per-card history or audit rows: every state/reason combination it can act on, the named seam that owns each wait (a sweep that re-queues a hold another seam immediately re-parks fires on every pass forever — RUFU-263 measured 782 identical `[recovery]` lines on one card), the once-per-condition dedupe signature, and the durable bound that survives a process restart
- [ ] For a change to **where an automatic re-entry places a run** (resume, re-seed, re-queue, pin re-home): every authority that can answer that question — the durable continuation's node id, the column entry contract, each pin-reading recovery sweep, the continuation-reclaim verdicts, and the parse/pin-mismatch retry lane — plus the gate-evidence states that must not be replayed (`passed`, operator `bypassedBy`, versus a `remediationArchivedAt` collateral archive, `pending`, `failed`, an absent row, and latest-of-duplicate rows), the durable step ledger surviving the re-entry rather than being re-parsed, and the **two-actor boundary**: the graph records a `hold → wip` release seam and moves nothing, because the hold/release sweep is the sole mover there (RUFU-300 — a card with a `passed` Plan Review re-ran its planning prologue on every pass because no listed authority read the card's own gate evidence)
- [ ] For a module-scope cache that retains per identity (task/session/client-IP/token/root key): its named ceiling, its census registration id, a bounded-retention test driven with **1 000 distinct keys** (entries ≤ ceiling, oldest-insertion evicted, a duplicate-key write does not grow it), an **expired-key-is-absent** assertion (delete on expiry — a read that merely ignores an expired entry is the RUFU-257 leak class and it passes every functional test forever), a live-entry control proving eviction/expiry never drops a still-valid entry, and the blocking `pnpm check:retention-coverage` classification for that declaration (RUFU-257)
- [ ] For a **memoized read-path answer** whose staleness is bounded by an epoch + TTL (e.g. the project lane vocabulary, RUFU-1359): the consumer split enumerated on BOTH sides — every read-only consumer allowed to opt in, and every guard whose answer decides a row move/hide/refusal that must stay live on every call — pinned by a ratchet test that fails a fourth file opting in without classification. The call-count assertion (N calls → 1 definition read per epoch+TTL window; a guard's counter grows with every call) is the proof; never a timing assertion
- [ ] For a population of ids/rows **published to a consumer from a list read** (an agent's assigned-task inventory, a wake trigger, a persisted cursor, a board ranking): the by-id authority that consumer resolves each id through, tested on every real row state — live, soft-deleted, a row that exists only under another `project_id`, and absent — because a list read and a by-id read agree only if something asserts it (RUFU-455: a heartbeat wake delta named `ready_todo (tier 1)` assignments that `fn_task_show` answered "not found", and an operator routed work against one of those ids). Enumerate **every** publish of that population, not just the rendered one — a withheld id left in a compared cursor makes the next cycle read the phantom as unchanged — and name the fail-open verdict for a store whose probe is missing, since dropping an agent's real assignments over an unavailable diagnostic trades one defect for a worse one. The precedent pair in this seam: `wake-delta-user-paused-agreement.test.ts` (RUFU-264) and `wake-delta-unresolvable-assignment.test.ts` (RUFU-455), with `task-assigned-agent-parity.pg.test.ts` as the real-row proof that the guard is not a tautology. When that guard reports itself through run-audit, assert the emission rate separately from the withholding: a guard that runs on every collection emits once per collection unless something bounds it, and a row whose id has no `tasks` row is unreachable to retention, so 'once per episode' needs its own test (repeat the collection, expect the count unchanged, and assert the withholding still happened) plus a register-reset seam in any suite that re-uses one id across cases
- [ ] For a **deterministic board-rule refusal** (a store guard that rejects a write on the merits — a dependency edge that closes a cycle, a self-referential link, a rule violation the store states before writing): every tool implementation that can reach that guard through its write call, not just the file the incident names — the same tool is often implemented more than once (the executor lane, the durable-agent lane, and the CLI planning lane each carry their own `fn_task_update`), and one unwrapped copy still dies in an agent turn; the combined-call shapes where the refused half must not let the other half half-apply; the partial-write degradations where one key of a multi-key patch is refused and the rest must survive; the result-text transparency contract (what persisted, what did not, whether a retry may be re-sent); and the claim of the resulting audit row, whose id fields name what the row actually **persisted** and never what the caller requested (RUFU-552 — 40 measured refusals all arrived as exceptions because only one of three copies was ever wrapped)
- [ ] Desktop + mobile breakpoints / platforms that exercise the behavior
- [ ] Input CAPABILITY surfaces when the behavior depends on hover or pointer precision: fine-pointer hover, coarse pointer at mobile width, and coarse pointer ABOVE the mobile breakpoint (a touch tablet in landscape is reached by no `max-width: 768px` override, so a width-based guard leaves it regressive — FN-482)
- [ ] Empty / undefined / duplicate / populated data states
- [ ] Shared hooks / components / modules / helpers reusing the logic
- [ ] Every component that renders the affordance (search the codebase for the icon/class/testid, not just the one the user pointed at)
- [ ] Every HOST of a shared layout primitive when the defect is in a call-site ARGUMENT rather than the primitive: for a `ViewSidebar` rail, check which box each class lands on (`className` styles the outer `.view-sidebar`, `panelClassName` the inner `aside.view-sidebar__panel`) and scan the other rails for the same shape (FN-502 — a leftover `flex-direction: column` on the outer box removed the panel's vertical stretch and unbounded the whole scroll chain)
- [ ] Leftover shells after removal — empty buttons, orphaned click targets, now-unused wrappers, dangling aria-labels — are explicitly checked and fixed/hidden

Motivating incident: FN-6115/FN-6118/FN-6123 — a single workflow-row chevron required three tasks to fully remove because the affordance rendered across multiple components and one mobile surface kept an empty `btn-icon` button shell.

### Symptom Verification for bug-class tasks

Bug-class/bug-fix tasks must also include a `## Symptom Verification` section so FN-5893 acceptance proves the original user-visible failure is gone, not merely that a change landed or broad checks are green. Feature/docs/non-bug tasks are not required to carry this section.

Use the exact heading `## Symptom Verification` and include all three required contents:

- [ ] **Original symptom** — what the user/issue reported was broken.
- [ ] **Exact reproduction** — the precise steps, inputs, fixture, or automated repro that triggered the failure.
- [ ] **Assertion it is gone** — final verification reproduces the original failure condition and asserts it no longer occurs via a real automated test.

Symptom-based acceptance is mandatory for bug fixes: reproduce the original failure, prove it is gone, and keep the invariant covered across the `## Surface Enumeration` checklist. Green build/tests alone are insufficient when they do not exercise the reported symptom.

### Chromium touch hit-testing

Touch-resize regressions use the dashboard Vite fixture and Chromium CDP `Input.dispatchTouchEvent` start/move/end events. Run the dedicated `dashboard-browser-touch` Vitest project with:

```bash
pnpm --filter @fusion/dashboard test:touch-geometry
```

The shared task-modal/FloatingWindow lane in `packages/dashboard/src/__tests__/task-modal-touch-resize-browser.test.ts` covers 768px and wider tablets, a 767px phone sheet, and true phones on an ephemeral Vite port (`port: 0`); it must never bind port 4040. This is required where `elementFromPoint` and real touch hit testing matter; jsdom pointer dispatch does not provide layout hit testing.

This repository has no Playwright test runner: Vitest runs `playwright-core` as the Chromium CDP driver. Do not use `--project chromium` or `browserName` guidance from FN-8605/FN-8607. The lane finds an already-installed browser via `FUSION_BROWSER_SMOKE_BROWSER`, `CHROME_BIN`, or platform candidates, and skips with an explicit reason when none is available; it never downloads a browser. `FUSION_DASHBOARD_DEEP=1` does not collect this spec a second time — the dedicated project remains its only collection lane.

<!-- FNXC:BoardOrdering 2026-11-13-14:05 (RUFU-526): any claim about what fits on the operator's first screen belongs in this lane, never in jsdom. -->

### First-screen and geometry claims

A test that asserts what an operator sees **on the first screen** — inside the viewport, without scrolling — cannot be written in jsdom: jsdom runs no layout engine, so every `getBoundingClientRect()` and `offsetHeight` it returns is zero, and an assertion written there passes on a page that renders the card below every fold. Those claims belong in the `dashboard-browser-touch` lane, which drives a real layout. The specs that carry them:

- `src/__tests__/board-scroll-browser.test.ts` — the board's horizontal scroll and lane snap (FN-500).
- `src/__tests__/external-block-card-geometry-browser.test.ts` — an external-block notice contained inside its own card (RUFU-492).
- `src/__tests__/board-attention-viewport-browser.test.ts` — one failing card among 200+ idle `todo` cards rendering inside the first viewport at 1440x900 and on a 390x844 phone, reached by a real `Input.dispatchTouchEvent` pan (RUFU-526). Its fixture (`app/board-attention-e2e-fixture.tsx`) mounts the real `Board` behind a `window.fetch` stub that honours the `order` parameter the way the server does, so the assertion is falsifiable in both directions: a lane read that stopped asking for `attention` renders no card at all, and a client that stopped ranking it renders that card ~201st — which virtualisation then never mounts.

The RUFU-526 spec is the reason the split matters: it failed on its first real run with the lane's own scroll container at `scrollTop` 320 and the failing card at top `-218`, because the lane-head row arrival is a **prepend** to the virtualiser and its anchor compensation had added its 320px row estimate to the scroll position. The card the ranking had just promoted to rank zero was pushed above the fold — the exact symptom the ordering change exists to remove, invisible to every zero-rect environment. See `packages/dashboard/app/components/Column.tsx` (`followStartOnPrepend`) and `app/components/__tests__/Column.scroll-geometry.test.tsx`.

### PostgreSQL DDL admission bound

FN-9136 evaluated and rejected per-fork `TRUNCATE` database reuse: its two-sided golden-template gate passed the cluster smoke, but the required seven-pair 12-worker campaign left dead-fork pooled databases because the experiment lacked an awaited fork-exit flush and degraded to a shared local identity. The experimental wiring was removed rather than weaken isolation; see `docs/solutions/test-failures/postgres-ddl-admission-bound.md`.

<!-- FNXC:PgTestDdlAdmission 2026-08-16-21:29: FN-9130 measured uniform and DROP-only advisory wiring as worse than the ungated 12-worker baseline. The primitive stays independently tested, but harness DDL remains direct until a structural candidate proves non-regression; do not mask this with timeout, retry, quarantine, or worker-cap changes. -->

FN-9130 evaluated a reusable advisory admission primitive: server session locks coordinate forks while a process-local ledger coordinates counted same-session locks within a fork; async context allows true nesting only. It uses one maintenance-database connection per fork, holds a slot for one statement only, and reports fail-open degradation. `FUSION_PG_TEST_DDL_MAX_CONCURRENCY` and `FUSION_PG_TEST_DDL_ADMISSION_ACQUIRE_TIMEOUT_MS` configure that primitive for its deterministic coverage.

The harness does **not** currently wire the primitive into `CREATE DATABASE` or `DROP DATABASE`. Uniform CREATE/DROP pooling regressed the 12-worker lane (49 watchdogs / 5,068ms versus a 4–5 / 3,284ms baseline); drop-only wiring also regressed (27 / 3,361ms). A bounded off-hook reaper (R=2/Q=8, flush, and dead-pid sweep) was then measured and reverted: its watchdog zero was structural, but green runs took 117.2s and 122.4s against a 108.1s baseline maximum and a later run timed out. FN-9136 subsequently evaluated and rejected candidate C (per-fork reuse plus `TRUNCATE`) because its seven-pair campaign leaked dead-fork pooled databases. The pg-gate's four-worker cap remains a separate lane-shape policy.

### Workspace lifecycle parity regression

Use focused workspace tests for a two-repository task with one explicitly scoped, modified repository:

```bash
pnpm --filter @fusion/core exec vitest run src/__tests__/postgres/workspace-worktrees-concurrent-merge.pg.test.ts --silent=passed-only --reporter=dot
pnpm --filter @fusion/engine exec vitest run src/__tests__/reviewer-workspace.test.ts src/__tests__/self-healing-workspace.test.ts src/__tests__/workspace-merger.test.ts --silent=passed-only --reporter=dot
pnpm --filter @fusion/dashboard exec vitest run app/components/__tests__/WorkspaceWorktreesSummary.test.tsx --silent=passed-only --reporter=dot
```

The parity invariant is that a mono-repository task and a workspace task changing one scoped repository have identical review, completion, and landing outcomes. The acquired clean peer must be displayed as **No changes — not reviewed**, must not get a blocking verdict, and must not become a partial-land target.

### Forced stuck-resume race regressions

Test both deterministic FIFO orderings whenever executor ownership or stuck recovery changes. In the invalidation-first ordering, suspend the old attempt after it selects cleanup but before it enters the mutation section, reserve forced invalidation, synchronously signal abort, acquire a real successor through `TaskExecutor`, then release the old unwind; no old store writer, task move, task-keyed cleanup, Git cleanup, or lifecycle event may run. In the mutation-first ordering, suspend an asynchronous writer or destructive `StepSessionExecutor.cleanup()` after section entry and prove invalidation plus real successor acquisition remain unpublished until it settles, with no overlap between attempts. Exercise both step-session and single-session production paths, and assert that the successor's active-session registration and persisted checkout identity survive the late unwind.

The symptom fixture retains completed and in-progress steps plus workflow node, branch, worktree, and current column. It must assert those values survive and that logs contain neither an unattributed WIP→Hold move nor a parent-moved abort. The `check:move-target-literals` AST ratchet also records production engine `moveTask` calls lacking explicit `moveSource`; its baseline may decrease but no new omission is accepted, while operator routes and comments remain outside that engine-only population.

### Branch-writer validation regressions

When task-branch validation changes, test production acquisition and task creation callers in addition to the validation boundary. Keep a source census of direct and computed branch patches, and exercise single-repository assignment persistence failure plus workspace suppression so a caller cannot silently omit provenance.

### Workspace review-to-land regression

Workspace merge regressions must use the production per-repository review capture before landing. Cover a modified scoped repository, a clean acquired peer (`NOT_REVIEWED`), approval-missing, content-changed, and out-of-scope changes; do not manufacture the landing fingerprint as the decisive happy-path oracle.

## Credential assertions need the real transport, not an injected client fake

A request-builder fake cannot prove a credential reached the wire, and a green suite built on one is
how a read-side auth gap survived 8 320 successful writes. The Stash backend's injectable seam
(`StashHttpClient`, `packages/core/src/memory/memory-backend-stash.ts`) receives
`(path, method, payload)` and never sees headers, so `Authorization` is unrepresentable in every
assertion made through it. RUFU-994 is the measured case: write callers resolved the global
`stash-api-key` secret and read callers did not, so writes answered `201` and reads answered `401`,
while every read surface reported "no memories" because the fail-closed contract returns `[]` / `""`.

The convention for any test that asserts *who is authenticating* — not what was requested — is the
loopback harness in `packages/core/src/memory/__tests__/stash-read-auth-transport.test.ts`: an
in-process `node:http` server bound to `127.0.0.1:0`, driven through the real
`stashHttpJsonRequest`, recording `req.headers.authorization` per path so a header-less request is
observable rather than assumed. Close it in `afterEach`. Port 0 is mandatory (never 4040, which is
reserved), and no test may reach a real Stash instance or the network.

Two things follow from writing it this way, and both are the point:

- **Model the server's real auth shape.** The harness answers `401` with the same sentence Stash's
  `get_current_user` raises, and separates "refused an authorized request" from "answered and found
  nothing", because the pair an operator needs is refusal vs empty, not error vs success.
- **Assert the header, then assert the outcome code.** The fail-closed return (`[]`, `""`, `false`)
  must stay unchanged under a refusal, so the test asserts both halves: the credential on the wire and
  a read-outcome code that is not the one a genuine empty result produces.

Injection stays correct for everything the seam can see — URL shape, query normalization, scoring,
caching, fail-closed behavior — and `memory-backend-stash.test.ts` remains the right place for that.
Where a cache window or TTL is under test, prefer the backend's injectable `now` clock over a loopback
sleep: RUFU-994's one-hour suppression window is pinned that way in case 4b there, while the loopback
file asserts what only a real socket can (the header itself).

## Credential assertions need the real transport, not an injected client fake

A request-builder fake cannot prove a credential reached the wire, and a suite built on one cannot
catch a missing `Authorization` header. The Stash backend's test seam (`StashHttpClient`, injected as
`httpClient` in `packages/core/src/memory/memory-backend-stash.ts`) receives `(path, method, payload)`
only — headers are not part of its signature. Every pre-RUFU-994 Stash test used that seam, which is
exactly how read-side auth survived while 8 320 writes returned `201` and 2 334 reads returned `401`:
the same resolver asymmetry that broke reads was invisible to every assertion the suite could make.

Any test that must prove *what the server actually received* — a header, a credential, a real status
code, redirect or TLS behavior — therefore stands up an in-process `node:http` server on
`127.0.0.1:0` (port 0; never 4040, which is reserved) and drives the real transport
(`stashHttpJsonRequest`) against it, closing the server in `afterEach`.
`packages/core/src/memory/__tests__/stash-read-auth-transport.test.ts` is the reference shape: record
`req.headers.authorization` per request path, answer `201`/`401` the way the real server does, and keep
one mutable flag per failure mode so a case can refuse first and serve later without restarting
anything — that is what lets a test say "the next turn recovered" literally.

No test reaches the network or a real Stash instance. Keep using the injected-client fake for URL
shape, payload shape, cache and TTL behavior, where a fast recorder with an injected clock is the right
tool; use the loopback transport when the claim is about the wire.

## The lane-scoped request-set harness is the surface-enumeration checklist for polling work (RUFU-479)

"Fix the invariant, not the repro" needs an enumeration mechanism when the invariant is about REQUESTS, and
a heap profile is not one. Three harnesses divide the work, and a polling or read-cost change is not done
until the one that owns its claim is green:

- `app/__tests__/board-boot-request-set.test.tsx` pins the SET (which paths, how many, with which query
  parameters). `bootstrap-read-scheduler.test.ts` pins the QUEUE (classification, the 4-slot bound, mutation
  bypass); a bounded queue full of requests that should not exist is still a board that answers nothing, so
  neither file substitutes for the other.
- `app/__tests__/board-lane-read-cost.test.tsx` + `app/hooks/__tests__/useTasks.read-scope.test.tsx` pin the
  SCOPE: one read per visible lane, an off-screen view reads zero, narrowing re-reads only what it narrowed.
- `app/hooks/__tests__/visibility-poll-gating.test.ts` pins SUSPENSION across a representative sample of
  pollers, not one repro.

Rules these files enforce and a new case must keep:

1. **No assertion reads a clock.** Shape only: paths, counts, parameters. The motivating endpoints measured
   61 s and 82 s in two adjacent calls of ONE mount, so a timing assertion rots on the next warm cache.
2. **Read request parameters through a URL parser, never by substring.** A substring test for `scope=lanes`
   also matched the corrupted `?projectId=X?scope=lanes` the first cut really emitted, and certified as
   bounded the exact read the server answered unbounded.
3. **Absent and zero are different claims.** A route nobody asked for is ABSENT; a counter reports 0. An
   absence assertion that passes because the instrument is missing is the failure mode this harness exists to
   prevent.
4. **A per-pattern client counter must agree with the transport recording**, so coalescing shows as one in
   both places.

Two traps from this card that belong to the checklist rather than to a ticket:

- **A guard that closes behind an `await` is not a guard.** Dedupe guards keyed on a ref must publish the
  claimed value synchronously; reading a server snapshot first re-opened the guard for the whole fetch window
  and turned one project switch into six settings reads.
- **A published ceiling must come from the distribution of the shape it bounds.** The first byte ceiling
  (12 600 B/card) sat below the live p50 of the projected row (14 553 B), so real data violated it and the
  first discovery would have been a CI run. Re-derived as 20 000 / 10 000 B/card, still 3x below the
  whole-row figure, with the dropped columns asserted absent outright rather than merely small.

## The read-cost bench is the repeatable lane for page-work claims (RUFU-585)

`pnpm bench:tasks-list-reads` (`scripts/bench-tasks-list-reads.mjs`) exists because "the task list
is slow" is not measurable as a duration: durations move with whatever else is on the host, while
*work* is what a card can actually fix. The bench therefore reports both, and the work counters are
the ones a change must move.

- **Setup:** the bench connects; it never starts a server. `FUSION_PG_TEST_URL_BASE` is a base URL
  with no database path and is the ONLY thing that chooses the PostgreSQL it runs against (default
  `postgresql://localhost:5499`); an unrecognised flag is ignored, so `--pg-port=5501` would silently
  keep talking to 5499 — which may be another lane's server. Raise a disposable instance first and
  point both at the same port: `pnpm pg:test:up -- --port 5499` then
  `export FUSION_PG_TEST_URL_BASE=postgresql://localhost:5499`. The bench then creates its own
  throwaway database in that server (`rufu585_bench_<stamp>`), seeds it, and deletes it on exit — the
  server itself outlives the run. It seeds one subject project plus foreign projects that own
  `merge_queue` rows, because the reads this measures were cluster-proportional and a single-project
  fixture would show them as flat.
- **What it asserts:** per-pass read counts (SQL statements, merge-queue reads, settings reads,
  workflow selection/definition reads) at `limit` 20/100/600, one-way and 4-way concurrent, plus the
  page SQL captured verbatim from the store with its `EXPLAIN (ANALYZE, BUFFERS)` plan. `--foreign`
  is the shared-cluster shape; `--drop-index` measures with and without an index over identical
  rows, statistics, and cache.
- **What it does NOT measure:** the HTTP layer. The bench drives `TaskStore.listTasks({ limit })` —
  the seam the route calls — and reports the `/tasks` route's per-row enrichment cost separately as
  `routeEnrichment`. The route's own per-request read shape (one catalog read shared by both lane
  vocabularies, one batched workflow-selection read, at most one `PROMPT.md` read per hold-lane row)
  is owned by `packages/dashboard/src/__tests__/routes-tasks-read-cost.test.ts`, which drives the
  real route on an ephemeral port and asserts call counts, not durations. Do not go looking for the
  route's read counts in a bench report, and do not duplicate them there.
- **Why the plan-shape assertion lives here and not in a `.pg` test:** the new
  `idxTasksProjectLiveCreatedId` is only *chosen* by the planner when the board's project is a
  minority of `tasks` (measured chosen at 0.25 % of live rows, declined at 10 % where it mispriced
  1 097 against 1 272 while real times were 4.8 ms against 1.1 ms). A `.pg` test seeds rows into one
  project — a 100 % share — which is precisely the shape in which the planner honestly declines it,
  so a plan assertion there would fail for a reason unrelated to the invariant it meant to guard.
  The deterministic pg-lane-free guard is instead the expression-pairing test
  `packages/core/src/__tests__/rufu-585-list-page-plan.test.ts`: the page comparator, the
  fresh-database index declaration, and migration 0098 must remain one expression, because a drift
  between them produces no error anywhere and silently returns the project-blind scan.
- **Reading a concurrent result:** 4-way concurrency amplifies work that was already being done
  serially. Before the change the per-pass enrichment amplified with concurrency; page SQL did not.
  If a change makes the *page* statement amplify, that is a new defect, not the same one scaled.
