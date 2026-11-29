---
category: test-failures
module: "@fusion/engine"
date: 2026-11-17
component: "scheduler / overlap-resume real-git harnesses"
severity: high
problem_type: root_cause
applies_when:
  - "A multi-file scheduler or overlap cluster reports `expected false to be true` with no refusal anywhere in the assertion"
  - "A cluster fails only when several files run together and passes when the file runs alone"
  - "A completion fan-out leaves a dependent `held` and the cause is a TypeError inside a catch"
  - "A fixture store waits for a maintenance sweep that never comes, because `getSettings()` omits a key production reads"
  - "A red cluster's proposed production repair has to be checked against what trunk asserts TODAY, not what it asserted when the diagnosis was written"
tags:
  - scheduler
  - overlap
  - plan-premise
  - base-branch
  - fixture-store-surface
  - fixture-settings
  - test-attribution
---

# The scheduler/overlap red cluster (RUFU-715)

## Pinned reproduction

```bash
pnpm --filter @fusion/engine exec vitest run --project=engine-default \
  scheduler-renamed-dependency-and-review-lanes overlap-resume-production-chain \
  workspace-file-overlap-parity scheduler-trait-dispatch self-healing-overlap-release-wake \
  self-healing-overlap-evidence-guard agent-heartbeat-overlap-wait \
  scheduler-deleted-blocker-wip-dependent --silent=passed-only --reporter=dot
```

`--project=engine-default` is load-bearing. Without it the run also collects the `*.pg.test.ts` and
pipeline lanes, whose global setup dials a PostgreSQL target that this host does not provision
(`ECONNREFUSED 127.0.0.1:5432`), so the command aborts before collection and reports **zero** files —
which reads as "the cluster is gone" and is actually "nothing ran".

Result before this card: `10 failed | 72 passed (82 tests)`, `2 failed | 6 passed (8 files)`.
Result after: `90 passed` across the 8 unit files, and `95 passed / 0 failed / 0 skipped` across 10 files
once the two live-PostgreSQL scheduler files are executed on a provisioned lane (see "Final measurement
at the delivery head"). The unit total rose because the surviving pass also added heading-level assertions
at the prompt-assembly and node-assembled emission sites (see "Section framing at the seven emission sites");
it fell by one when a case this card had added was deleted as superseded
(see "Cluster A2").

**How to read the `file:line` pairs in this article.** A pair inside a fenced failure block is the position
the failure was observed at on the **pre-fix head**; the file moved under this card's own repair, so those
pairs are provenance and not current pointers — the quoted message and the case name beside them are the
durable handles. Every pointer into production source is stated against the tree at the delivery SHA and was
re-verified there.

## The intake premise had drifted

The card claimed 21 failures across 8 files. Measured on `81c576a865` the same command reported 10
failures in 2 files. Eleven of the claimed failures no longer exist because the files that carried them
were repaired and landed while this card sat in the queue:

| File | Claimed | Measured | Who fixed it |
|---|---|---|---|
| `workspace-file-overlap-parity.test.ts` | red | green | RUFU-517 (`c7311e7dc4`) |
| `self-healing-overlap-release-wake.test.ts` | red | green | RUFU-330 (`343155dcab`) |
| `self-healing-overlap-evidence-guard.test.ts` | red | green | RUFU-330 (`343155dcab`) |
| `scheduler-trait-dispatch.test.ts` | red | green | RUFU-757 (closed as `CLOSE_NO_OP`, premise stale) |
| `agent-heartbeat-overlap-wait.test.ts` | red | green | (RUFU-524 still Todo, never touched this file) |
| `scheduler-deleted-blocker-wip-dependent.test.ts` | red | green | — |
| `scheduler-renamed-dependency-and-review-lanes.test.ts` | red | **6 red → 0** | diagnosed here; the repair landed independently on trunk in RUFU-832 (`8732b83b1f`), so this card ships no hunk for it |
| `overlap-resume-production-chain.test.ts` | red | **4 red → 0** | this card (two separate fixture causes) |

An intake count is a snapshot, not a contract. Re-measure before attributing anything.

## Cluster A1 — 4 release refusals: the plan-premise gate reads a file the fixture never wrote

```
scheduler-renamed-dependency-and-review-lanes.test.ts:113 / :149
AssertionError: expected false to be true
```

The chain, all of it correct product behavior:

1. The fixture answered `getTasksDir()` with `/tmp/project/.fusion/tasks`, a path that has never existed.
2. `checkPlanPremises` → `authoritativePrompt()` (`packages/engine/src/execution/plan-premise-check.ts:64`)
   reads the card's `PROMPT.md` from that directory and threw `ENOENT`.
3. `ENOENT` is `outcome: "unavailable"`, and `unavailable` is a **refusal**, not a pass — the gate has been
   fail-closed since FN-375 (`7313be2017`, 2026-09-13), because releasing unverified work into WIP is the
   expensive direction to be wrong in.
4. `issueRelease` (`packages/engine/src/execution/hold-release.ts`) returned `plan-premise-unavailable`, so
   the candidate was neither dispatched nor queued. The assertion saw `false` and named nothing.

Confirmed by instrumentation: `TMPDIAG releaseResult FN-CAND "plan-premise-unavailable"`.

Fixing only that exposed a second gate underneath: `evaluateCapacityHoldReadiness` then answered
`awaiting-planning:seed-prompt`, because `isUnplannedSeedPrompt`
(`packages/core/src/mesh/mesh-task-replication.ts:63`) compares the spec **verbatim** against
`buildBootstrapPrompt` / `buildRefinementSeedPrompt`. So the fixture needed a *planned-shaped* spec, not
merely a present one.

Fix: provision a real temp `tasksDir` and write a real `PROMPT.md` per card, the convention
`fast-lane-admission.test.ts`, `hold-release-unplanned-reason.test.ts` and
`merged-intake-hold-column.test.ts` already follow. Four cases flipped green.

## Cluster A2 — 2 base-branch cases: a repair written, refused by its own evidence, and dropped

```
scheduler-renamed-dependency-and-review-lanes.test.ts:176
AssertionError: expected 'fusion/fn-pred' to be null
```

An earlier pass of this card diagnosed these two as the cluster's only PRODUCT defect and shipped a fix
for it: a 25-line `suppliesBaseBranch` hunk in `Scheduler.resolveBaseBranch` restoring a
`mergeDetails.mergeConfirmed === true` short-circuit, on the reasoning that FN-9442 (`d6cb8cb915`) had
authored that rule and RUFU-200 (`4a4f1eea71`) had lost it while rewriting `taskHoldsUnmergedCheckout` to
 take a `Pick<Task, "worktree" | "workspaceWorktrees">` plus a `CheckoutEmptinessProofMap`. A changeset and
a 368-line differential test were written for it too.

**Every part of that was removed before this card landed**, for two independent reasons.

1. *The evidence rule.* A production path must be proven by the test that pairs with it. The hunk shipped
   with a brand-new test file and no assertion in any existing case, so the approval gate was right to
   refuse it: nothing demonstrated that the hunk was what made anything green.
2. *Trunk had moved underneath the diagnosis.* RUFU-832 (`8732b83b1f`, "release a card's file-scope lease
   when it reaches review") rewrote the same neighborhood and decides the contract the **opposite** way.
   It made `classifyFileScopeLease` answer `none` for the entire review branch, and it re-anchored stacking
   on **checkout retention** rather than on merge confirmation. Trunk's own assertions are explicit:
   `scheduler-renamed-dependency-and-review-lanes.test.ts:460` asserts a base branch IS still stacked on a
   review predecessor "whose landing is confirmed while its checkout is retained", `:473` asserts the base
   is dropped only "once the review predecessor's checkout is cleared", and
   `review-lane-file-scope-lease-release.test.ts:305` states "the review-lane branch stays a base for
   stacking". "A confirmed merge makes it not a base" is precisely the rule that fork declined.

So the disposition is `superseded by landed decision 8732b83b1f`, and the two cases are green on trunk
without any hunk from this card (`git log -S getTasksDir` and `-S writePromptOnce` over that file each name
only `8732b83b1f` as the commit that changed those harness reads after the intake window).

**The transferable lesson:** a *reconstructed* lost rule is a hypothesis about history, not a statement
about the present. Before restoring a rule an earlier commit seems to have dropped, read what trunk asserts
about that contract *now*. This diagnosis was internally consistent, cited real commits, and was still wrong
- the invariant it defended ("stacking authority is decided by merge confirmation") had been replaced by a
different authority ("...decided by whether the predecessor still has a checkout on disk"), and an
`expected 'fusion/fn-pred' to be null` assertion read identically under both theories.

## Cluster B — 4 fan-out cases: the fake store did not answer production's current surface

```
overlap-resume-production-chain.test.ts:287  expected 'held' to be 'succeeded'   (x3)
overlap-resume-production-chain.test.ts:377  expected undefined to be 'FN-D'
```

The log line that named the cause was invisible to every assertion:

```
[self-healing] reconcileCompletedTask FN-A: failed: this.store.workflowDefinitionEpoch is not a function
```

RUFU-584 (`58d561b1c1`, 2026-10-11) consolidated fifteen per-sweep IR caches onto one epoch-keyed cache,
and `SelfHealingManager.batchWorkflowIrCache()` calls `store.workflowDefinitionEpoch()` unconditionally.
The completion fan-out threw **inside its own catch**, so the holder's terminal reconciliation never ran
and the dependent stayed `held`. Only `workflowDefinitionEpoch` is missing on this path;
`workflowSelectionEpoch` is not consulted — verified by adding one and re-running.

This is the same class RUFU-540 (`993b933b96`) already repaired on the sibling real-git merge fixture, and
`docs/testing.md` already states the invariant under "Merge fixtures must answer production's current store
surface". Minimality check: adding the single reader turned **one** of the four cases green
(`restart-after-finalize`), which is what identified the second cause below. A repair that clears one case
out of four is a real cause plus an incomplete account, not a wrong cause.

## Cluster B2 — the other 3 fan-out cases: the fake answered `getSettings()` with a hole in it

After the epoch repair, three cases stayed red: `delivery-first`, `settlement-first`, and
`keeps the released continuation held while another dependency remains unmet`. The dependent's continuation
never drained, and the failure text (`'held'` / `Test timed out in 30000ms` / `expected undefined to be
'FN-D'`) named the product rather than the fixture.

Instrumentation named it: after the holder had landed, the dependent was still `status: "queued"` with
`overlapBlockedBy: "FN-A"`, `episode.phase` was still `observed`, and **`kick` had been called zero times**.
Nothing had tried to wake it.

The reason is a hole in one returned object:

1. The wake for a card whose blocker is already terminal is performed by a *sweep* —
   `clear-stale-blocked-by` and `reconcile-released-overlap-waits`, both registered in maintenance batch 1
   (`self-healing.ts:5515`; the wake itself is `self-healing/released-overlap-waits.ts:65`) — or by the
   dependent's own next dispatch.
2. That batch is armed by `settings.maintenanceIntervalMs ?? 900_000` (`self-healing.ts:4246`). The fixture's
   `getSettings()` did not include the key, so `manager.start()` armed the **fifteen-minute shipped default**.
3. Inside a 30-second test the batch therefore never ran, no release was issued, `kick` never fired, and the
   assertion reported the product as failing to wake a card whose blocker had already delivered.

That asymmetry is also why only one of the three `it.each` orders had ever been green here: the
`restart-after-finalize` order calls `manager.runStartupRecovery()` explicitly, and startup runs the same
batch. The two orders that relied on `manager.start()` alone were waiting on a timer that could not fire.

The fix is `maintenanceIntervalMs: 200` in the fixture's `getSettings()`. **It is not a widened timeout** —
the 30 s `testTimeout` is untouched and no wait was loosened. What changed is that the fixture now answers a
setting production consumes, so `manager.start()` arms a cadence at all and the wake arrives through the
shipped path: `publishTaskOverlapDeliveries` still ordered before `moveTaskIf`, the episode still terminates
at `phase: "delivered"`, and the dependent still drains through the durable wait table rather than by
polling. Twenty-seven other engine fixtures already answer this key (`0` to disable, `60_000` for a coarse
cadence), so this is the established convention for this knob, not a special case.

**Invariant:** *a fixture that omits a key production reads has not declared "no opinion"; it has made the
product's decision for it.* The symptom is indistinguishable from a product bug, because the consumer
silently substitutes a default and the default happens to be a number no test will ever wait for.

## Three further fixture defects that the epoch fix exposed

These mattered because they converted one failure into several, which is how a 4-case cluster reads as 5.

1. **Unstopped managers.** The three `it.each` orders each called `manager.start()` and never stopped it,
   while the two later cases in the same file do. A started `SelfHealingManager` keeps its heartbeat
   interval and its `task:moved` listeners, so zombie sweep loops kept doing real git work against a temp
   repository the `afterEach` had already deleted.
2. **Unreleased settlement barrier → leaked run key.** A case that threw before its `h.settle()` left the
   barrier parked forever, so the dispatch promise never settled and `planningContinuationRuns`
   (`runKey = projectId:taskId`, `packages/engine/src/runtimes/in-process-runtime.ts:1221`) kept `FN-B`'s
   key for the life of the worker. Every later case in the file was then refused with
   `deferred-in-flight-leak` — four failures naming a leak the harness itself caused. **A fixture whose
   failure path leaves a reservation held turns one expired wait into a cluster.**
3. **A clock where an event belonged.** Two terminal waits polled `vi.waitFor` (vitest default 1 s) on a
   chain that runs real git: repo init, two worktrees, `finalizeMerged`, then the completion fan-out. That
   chain measured **1.2–1.8 s of wall clock with the file running alone**, so in a multi-file run the poll
   expired while the chain was still correctly in flight and the assertion reported `'running'` as if the
   product had failed to deliver.

   The repair is **not** a wider timeout. Both waits now await the store's own transition / requeue events,
   so the fixture encodes no latency assumption at all; the suite's own `testTimeout: 30_000` stays the
   outer bound, and a dispatch that dies still fails its waiter immediately through the `onError` channel.
   Discriminating evidence: `--no-file-parallelism` and `--maxWorkers=2` produced the same failures, so this
   was never worker contention, and a longer `vi.waitFor` bound only proved the chain completes.

## Section framing at the seven emission sites

Seven places append the `## Overlap wait synchronization` section, and six of them write the heading as their
own literal rather than calling a shared builder, so a dropped append removes the half the model navigates by
and leaves the body assertion green. Note N5 named exactly this: before this card only
`agent-heartbeat-overlap-wait.test.ts` pinned the heading at all, and `overlap-resume-entry-points.test.ts`
pinned four builders by **context equality**.

| Emission site | Pinned by | Before | After |
|---|---|---|---|
| `executor/execution-prompt.ts:265` | `overlap-resume-entry-points.test.ts` | body only | body **and** heading |
| `execution/step-session-executor.ts:596` | same | body only | body **and** heading |
| `execution/step-session-executor.ts:678` (reduced prompt) | same | body only | body **and** its own framing sentence - see the note below |
| `executor/run-graph-custom-node.ts:803` | same (the case already captured the assembled prompt) | body only | body **and** heading |
| `executor/run-cli-agent-node.ts:81` | same (the case already captured the launch payload) | body only | body **and** heading |
| `agent-heartbeat.ts:6955` | `agent-heartbeat-overlap-wait.test.ts` | heading pinned | unchanged - this is the pattern the others were raised to |
| `executor/run-implementation.ts:2985` (resumed-session prompt) | **nothing** | uncovered | **still uncovered, and named** |

Two things about that last row, because a table that hides a gap is worse than a shorter table. The site sits
inside the implementation node's resume path, behind a live session harness: no seam in either file reaches it
without a real runtime, so covering it would mean a new test file and a new harness, both outside what this card
ships. Its heading literal is the same one the other five sites write, so it is not a different contract - it is
the same unasserted one, one layer deeper.

The reduced prompt is a deliberate exception rather than a hole: its owner does not emit a markdown heading at
all, it emits `OVERLAP WAIT SYNCHRONIZATION (must be preserved in reduced prompts):` because the reduced shape
is the one that survives a context overflow. Asserting the markdown heading there would demand a string
production deliberately does not write, so that site is pinned against the framing **its own** code produces.

**Invariant:** *a section a consumer navigates by is half of the contract, and a test that pins only the body
leaves the framing free to disappear.* Every one of these assertions reads the rendered prompt, never the source
text - a guard that greps for the literal in a `.ts` file would stay green while the literal was dead code.

## Gated lane evidence

All three lanes were run at least once against a live PostgreSQL with a non-zero executed count. PG was
provisioned as `FUSION_PG_TEST_URL_BASE=postgresql://postgres:postgres@127.0.0.1:55715` (own disposable
`pgvector/pgvector:pg16` container), because `pnpm pg:test:status` on this host answers
`admin-ddl-denied` and `pnpm pg:test:up` answers `refuse-unprovable` — a foreign PostgreSQL already listens
on `localhost:5432` and the script will not touch a cluster whose data-directory ownership it cannot prove.
`docs/testing.md` documents exactly this remedy.

### The sanctioned embedded server does provision here — it just must not be aimed at 5432

A later pass re-ran the same three files on the **project's own** lane rather than a container, and the
refusal above turned out to be a consequence of the default target, not of the host. The recipe that works:

```bash
export FUSION_PG_TEST_URL_BASE=postgresql://localhost:5499   # a port nothing listens on; NO database path
pnpm pg:test:up          # -> {"status":"healthy"} ; pnpm pg:test:status confirms health.status = healthy
```

`pg:test:up` against the default `postgresql://localhost:5432` is what answers `refuse-unprovable`/
`admin-ddl-denied`, because a foreign cluster owns that port and the script will neither touch nor borrow it.
Pointing the same script at a free port provisions the pinned embedded binaries as this OS user and needs no
container, no `PGUSER` pair, and no `PGPASSWORD`. Anything that then reads `FUSION_PG_TEST_URL_BASE` — the
engine's `*.pg.test.ts` files and the pipeline-smoke lane included — executes instead of self-skipping.

Measured on this base with that lane (`--project=engine-default`, executed counts, live-store timings of
115-410 ms so the pass mark cannot be a `pgDescribe` self-skip):

| Lane | Result |
|---|---|
| `workflow-scheduler-parked-columns-live-e2e.pg.test.ts` | executed, part of the 5 passed below |
| `workflow-scheduler-sync-role-conversion-inert-live-e2e.pg.test.ts` | executed, part of the 5 passed below |
| both together | **2 files collected, 5 passed, 0 failed, 0 skipped** |
| `vitest run --project=engine-pipeline-smoke pipeline-concurrency-and-merge` | **1 file collected, 9 records: 8 passed / 1 failed** |

### Re-measured on the embedded lane, 2026-11-29: the pg tests pass and the smoke lane is throughput-bound

A later pass re-provisioned the same lane on this host (`pg:test:up --port 5499`, health `healthy`; 5432 is
occupied by a foreign cluster and was never aimed at) and got:

| Lane | Result |
|---|---|
| `overlap-wait-retired-obligation-execution-entry`, `workflow-file-scope-lease-caller-gap-live-e2e`, `workflow-lease-rebound-live-e2e` | **3 files passed, 12 tests passed**, `hold-release-sweep-bench` self-skipped |
| `pnpm test:pipeline-smoke` (sanctioned runner) | **not completable on this host**: the runner's own watchdog killed it twice at `durationMs` 175 031 and 175 025 against `durationBudgetMs` 175 000, with a DIFFERENT `completedRecordCount` each time (33 then 36, 8 then 5 invocations unfinished) and **zero assertion failures recorded** |

The smoke numbers matter because they discriminate two very different claims. A scenario defect would fail
the same records at the same point; here the ceiling was missed by 31 ms and then by 25 ms while the number
of completed scenarios *moved*, which is what a throughput limit under this host's `CPUQuota=1200%` looks
like against a code-owned fixed budget. The honest disposition is `environment-blocked`, not `green` and not
`failing`.

Invoking the lane directly (`vitest run --project=engine-pipeline-smoke`) on the embedded server also
produced 11 failures whose root cause is `write CONNECTION_ENDED localhost:5499` - the embedded postmaster
dying mid-run - which reproduced at `--maxWorkers=1` and so is not a parallelism artifact. Scope that
measurement: it is the **whole-project** invocation. The same command narrowed to this card's named file
completes against the same server (`9 records: 8 passed / 1 failed`), as measured again at the delivery head
below, so the postmaster deaths belong to the wide lane's aggregate load, not to the named file. Two structural
facts settle causality without needing a control run: the `engine-pipeline-smoke` project collects only
`src/__tests__/pipeline-smoke/**/*.pipeline.test.ts` (`packages/engine/vitest.config.ts:549`), and neither
test file this card changes is referenced anywhere under that directory.

### Final measurement at the delivery head, 2026-11-29 04:0x UTC: every lane executed

The last unexecuted lane in this article was the smoke lane for the named file, and it was unexecuted for a
reason the earlier pass had misattributed. `pipeline-concurrency-and-merge.pipeline.test.ts:13` is
`const describeIfReady = hasGit ? pgDescribe : describe.skip;` - **the pipeline-smoke lane is itself a
PostgreSQL lane**, so with no test URL provisioned it self-skips all 9 records and the earlier pass read the
lane's silence as throughput failure. With the embedded server provisioned, the same command completes in
minutes:

```
export FUSION_PG_TEST_URL_BASE=postgresql://localhost:5499    # health: healthy; 5432 left alone
pnpm --filter @fusion/engine exec vitest run --project=engine-pipeline-smoke pipeline-concurrency-and-merge
# 9 records: 8 passed / 1 failed, 0 pending
# the one failure: Error: FN-182-S14-8 observed terminal merged-done; expected declared no-op-merge.
```

That is the `S14` signature the revert experiment already attributed to trunk, so the named file's disposition
is now **executed with one pre-existing scenario failure named below**, not `environment-blocked`. The
175 s watchdog account above stays true for what it measured: the *whole-project* runner (`pnpm
test:pipeline-smoke`, every scenario file) under this host's `CPUQuota=1200%`. Two scopes, two dispositions,
and conflating them is what produced the wrong one.

Re-measured at the final delivery head (`15e6d6b30f`, `--maxWorkers=1`, same provisioned lane): **8 passed, 1
failed, 125 s**, and the whole-project run through the wrapper still dies at `exited after 175s with signal
SIGTERM` after 67 records. The narrow file-scoped lane is the reproducible shape; the aggregate runner's
watchdog is a host fact, not a per-card finding.

The acceptance command, run once at the delivery head with the server provisioned, executes all ten named
files:

| File | Tests | Result |
|---|---|---|
| `scheduler-renamed-dependency-and-review-lanes` | 19 | pass |
| `overlap-resume-production-chain` | 12 | pass |
| `workspace-file-overlap-parity` | 13 | pass |
| `scheduler-trait-dispatch` | 9 | pass |
| `self-healing-overlap-release-wake` | 25 | pass |
| `self-healing-overlap-evidence-guard` | 6 | pass |
| `agent-heartbeat-overlap-wait` | 3 | pass |
| `scheduler-deleted-blocker-wip-dependent` | 3 | pass |
| `workflow-scheduler-parked-columns-live-e2e.pg.test.ts` | 2 | **executed**, pass |
| `workflow-scheduler-sync-role-conversion-inert-live-e2e.pg.test.ts` | 3 | **executed**, pass |
| **total** | **95** | **0 failed, 0 skipped** |

Both live-PostgreSQL files are proven executed by their non-zero counts (2 and 3), not by a pass mark: a
`pgDescribe` self-skip reports zero tests, which is the difference between green and never-ran.

### The one pipeline-smoke failure in this card's file is pre-existing and is not a `resolveBaseBranch` read

The narrow run of the named file fails exactly one record: `S14` ("Empty branch has explicit no-op outcome",
`_pipeline-scenarios.ts:182`) reports `FN-182-S14-<n> observed terminal merged-done; expected declared
no-op-merge`. `classifyTerminalState` reaches `no-op-merge` only through `emptyTaskDiff`, which is
`git diff --quiet <baseCommitSha ?? main>...<branch>` in `_pipeline-harness.ts:1012`; a non-empty diff makes
the same card classify as `merged-done` through `done && mergeConfirmed`. The zero-commit door that decides
what a commit-free card records is `packages/engine/src/merge/zero-commit-finalization-guard.ts`
(RUFU-274/RUFU-262), a seam this card never touches.

Causal experiment, same host, same lane, with the branch's then-production hunk reverted
(`git revert -n b475ee03c2`, then restored). Two caveats that keep this honest: that SHA is a **pre-rebase
revision of this branch** and is reachable now only as a dangling object, because the branch was rebased
twice after the experiment; and the hunk it reverted no longer exists at all (see "Cluster A2"), so the
current diff carries no production path and the conclusion holds a fortiori. Result:
**S14 still fails identically.** The failure is therefore on
trunk and independent of this card's change, and the lane's own record stands as the disposition —
`environment-executed, 1 pre-existing scenario failure named above`, not a quarantine and not a green.

An earlier pass of this card ran the whole lane through the wrapper instead of the narrow file-scoped
command, and reported:

| Lane | Result |
|---|---|
| `pnpm smoke:pipeline` (engine-pipeline-smoke, whole project) | 44 passed / 12 failed |

**The 12 smoke failures are pre-existing, not caused here.** Same command, same container, the three files
reverted to `81c576a865`: **13 failed / 43 passed**. With this card's change: **12 failed / 44 passed** —
one scenario moved from red to green and none the other way. Their classes are
`Missing workflow builtin:coding-ideas-v2` (the id is still imported into the built-in catalog at
`packages/core/src/workflows/builtin-workflows.ts` and still requested by
`pipeline-smoke/_pipeline-scenarios.ts:59`, so the missing row is a provisioning/migration matter this card
neither caused nor investigated), scenario-manifest count guards, `S07 declares parked` /
`S07 observed merged-done`, and `has no usable production-acquired worktree` — none of which reads
`resolveBaseBranch`. A skipped `pgDescribe` block is not PostgreSQL evidence, so the counts above are
executed tests.

## Disposition

Ten measured failures, one disposition each. "Fixture" below means the *test harness*, and every fixture
repair in this table adds an answer the product already asked for - none weakens an assertion.

| Failure | Disposition |
|---|---|
| 4x `expected false to be true` (dispatch/lease) | **already green via `8732b83b1f`** - the plan-premise fixture repair (real `tasksDir`, real `PROMPT.md`) landed independently on trunk; this card diagnosed it and ships no hunk for that file |
| 2x `expected 'fusion/fn-pred' to be null` | **already green via `8732b83b1f`**; the production repair this card had written for them is **superseded by that landed decision** and removed in `9c00b8c675` |
| 1x `expected 'held' to be 'succeeded'` (`restart-after-finalize`) | **fixed here** (`70c5dcb2d8`) - fake store answers `workflowDefinitionEpoch`, which the completion fan-out reads and whose absence threw inside its own `catch` |
| 2x `expected 'held' to be 'succeeded'` / timeout (`delivery-first`, `settlement-first`) | **fixed here** (`202386ea2b`) - fake `getSettings()` answers `maintenanceIntervalMs`, so `manager.start()` arms a cadence and maintenance batch 1's release pass can run |
| 1x `expected undefined to be 'FN-D'` | **fixed here** (`202386ea2b`) - same cadence cause; it stayed red after the epoch repair, which is what proves the two causes are distinct |
| 11 claimed failures in 6 files | **no longer exist** - repaired by RUFU-330, RUFU-517 and RUFU-757 landings during this card's queue time |
| both live-PostgreSQL scheduler files | **executed and green** at the delivery head (2 + 3 tests, non-zero counts, in the same pinned run as the 8 unit files) |
| 3 gated overlap/lease files (earlier pass) | **executed and green** - 12 tests passed, 1 bench self-skipped |
| `pipeline-concurrency-and-merge` (the card's named smoke file) | **executed on the provisioned lane**: 9 records, 8 passed / 1 failed. The 1 failure is scenario `S14`, reproduced identically with this card's then-production commit reverted, so it is **already green** is not claimed - it is **pre-existing on trunk**, owner `zero-commit-finalization-guard` |
| whole-project smoke lane (`pnpm test:pipeline-smoke`) | **environment-blocked on this host** - the runner's own fixed 175 s watchdog is exceeded by 25-31 ms with zero assertion failures and a moving completed-record count; this scope was never completable here and is not claimed green |
| RUFU-524 (the one live card whose scope named a file here) | **no hand-off needed** - its clue file `agent-heartbeat-overlap-wait.test.ts` is green and the 31-file neighbourhood sweep found nothing left for it to inherit |
| `updateTaskAtomic` fan-out class (26 tests, 7+ `self-healing*` files) | **handed off** - pre-existing on trunk and identical with this card's diff reverted; a shared-fake repair belonging to the self-healing fixture surface, not to this cluster's 21 |
| `hold-release-sweep-held-reason.test.ts` (1 test, discovered in the neighbour sweep) | **superseded by landed decision `6f3ea62c1b`** - the assertion asks the durable episode for pool counts that landed decision `wipAdmissionCountsAreOwn` withholds for any named-gate refusal; **handed off**, its file is byte-identical to `main` and outside this card's scope |
| `pnpm lint` exit 1, `packages/core/src/merge/closure-worktree-proof.ts:95` `no-fallthrough` | **handed off** - pre-existing on trunk; the file is byte-identical to `main` (blob `7705c40762…`), untouched by this card, and introduced by `ad1462ca51` (RUFU-1144). Full finding, including why its own "false positive" verdict does not survive reading, is in *Red this cluster's neighbourhood sweep found* below |
| `pnpm check:quarantine-ledger` exit 1, 3 expired rows | **handed off** - pre-existing on trunk; neither `scripts/lib/test-quarantine.json` nor any vitest config appears in this card's diff |
| `overlap-resume-entry-points` heading coverage at `run-implementation.ts:2985` | **named gap, not fixed** - the resumed-session prompt is reached by no seam in either test file without a live session harness, and shipping one would mean a new test file plus a production seam, both outside this card |

## Why `scheduler-overlap-cluster-attribution.test.ts` was written, and why it no longer exists

An earlier pass argued that the cluster's remaining risk was *surface coverage*: the scheduler loop and the
outer execution-entry gates re-apply the same decisions (`blockOuterDispatchWhenDependenciesUnmet`,
`blockOuterDispatchWhenFileScopeLeaseHeld`, `evaluateUnplannedForExecution`), and a column-id literal
surviving on only one of the two surfaces is invisible to the other one's test. It therefore added a 15-case
differential file over two vocabularies whose traits are byte-identical and whose ids are not, and measured
non-vacuity with three mutations, one per seam, each reddening exactly its own renamed-vocabulary case.

That file is **deleted**, for the same reason as the hunk in Cluster A2, and the reason is instructive rather
than embarrassing: its lease cases asserted that *a review-lane holder with a retained checkout is an active
claim that blocks a candidate*. RUFU-832 (`8732b83b1f`) removed that contract outright -
`classifyFileScopeLease` answers `none` for the whole review branch, before the pause, `status`, `failed`,
`merging`, or checkout-emptiness questions - and the same commit moved the fixtures off that lane and
re-asserted the new verdict. Its acceptance suite is `review-lane-file-scope-lease-release.test.ts` (443
lines, pinning both classifiers plus the "pause is never the release owner" rule), and the outer dispatch
gate has its own current coverage in `executor-file-scope-lease-dispatch-gate.test.ts`, which `8732b83b1f`
also updated.

So nothing is uncovered by the deletion; the file was re-asserting a decision under a different name. **A
test that asserts a deliberately removed contract guards nothing, and the honest resolution is to delete it
naming the change that removed its subject** - not to adjust its fixture until it goes green, which would
have re-imported the declined rule as a permanent expectation.

## Red this cluster's neighbourhood sweep found, that this card must not fix

The plan's own Step 6/8 sweep ("run the neighbours of the cluster files") surfaced three red blocks that are
not this cluster's. Each is named with its mechanism so the next card starts from the diagnosis and not from
the symptom, and none of them was absorbed, quarantined, or weakened here.

### `updateTaskAtomic` absent on shared fake stores - 26 tests across 7+ `self-healing*` files

Visible symptom is a fan-out assertion (`expected +0 to be 3`) and a log line, never an error naming the
cause: `this.store.updateTaskAtomic is not a function`. Same class as Cluster B - a fake store that does not
answer production's current surface - but on the *self-healing* fixture surface, and 26 pre-existing cases
across 7 files is not this cluster's 21. Attribution was measured three ways and all three agree it is trunk's
(identical counts with this card's change reverted, with all four card-changed files reverted, and unmodified
at HEAD). Disposition: **handed off** to the self-healing fixture surface. Fixing it here would have bundled
someone else's repair into a cluster report and made both harder to review.

### `hold-release-sweep-held-reason.test.ts` - a landed decision superseded its assertion

```
hold-release-sweep-held-reason.test.ts > names plan-premise-invalid when the card's own premise contract
  refuses the crossing
AssertionError: expected NaN to be greater than NaN        (the file's `Number(episode?.limit)` vs
                                                            `Number(episode?.occupants)`)
```

`NaN` is not a missing number, it is `Number(undefined)`: the durable episode carries **no** `limit` and
**no** `occupants` for this refusal, and the assertion's `Number(...)` wrapper turns that honest absence into
an arithmetic comparison that can only fail. The absence is the landed contract - `wipAdmissionCountsAreOwn`
(`packages/core/src/tasks/wip-admission-park.ts:111`) returns false for **any** named gate, and
`plan-premise-invalid` publishes the named gate `plan-premise-unmet`, so pool counts belong to no gate here and
are withheld. `git log -S wipAdmissionCountsAreOwn` names `6f3ea62c1b` (RUFU-1059) as the introducing commit,
which landed **after** `2d2b9ecbbb` (RUFU-758) authored this assertion - the stale contract is in the test, and
the test's own comment ("The capacity pool WAS consulted ... demonstrably did not refuse") states the pre-RUFU-1059
rule. Disposition: **superseded by landed decision `6f3ea62c1b`** and **handed off**: the file is byte-identical
to `main` (`git diff --exit-code main -- <file>` clean), it is outside this card's scope, and re-recording its
assertion belongs to whoever owns the WIP-admission attribution surface, not to a scheduler/overlap cluster.

### `pnpm check:quarantine-ledger` exits 1 on 3 expired entries

The ledger carries three quarantines past their 14-day deletion deadline (a dashboard virtualization file and
`executor-prompt.test.ts` among them). `scripts/lib/test-quarantine.json` and `packages/engine/vitest.config.ts`
are both untouched by this card (`git diff --name-only main` on those paths is empty), so the red is trunk's and
the deletion ratchet is the owner. Named here because the guard is in this card's own verification battery and a
silent omission would read as a pass.

## Bisect note

`git rev-list --bisect` cannot name the introducing commit on this tree. Without `--ancestry-path` it
reports side-branch commits whose trees lack the file at all (a false "No test files found"); with
`--ancestry-path` the first bad it reports is `28ae06c5b1` (2026-09-24 "sync upstream 67c7d80531"), whose
tree is itself **broken** — in **that commit's copy** of
`packages/engine/src/workflows/workflow-graph-executor.ts` `const verdictRequired` is declared twice in one
scope, at `:1246` and again at `:1377` (the current file carries neither pair) — so it cannot execute the test it is being
blamed for, and its failed checkout left 17 untracked files behind. Attribution therefore rests on a causal
experiment (add the one missing store reader, watch four cases flip) plus `git log -S "batchWorkflowIrCache"`,
not on a bisect verdict. A bisect that reports a non-compiling commit is a tool failure, not a finding.
