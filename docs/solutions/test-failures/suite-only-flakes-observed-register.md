---
category: test-failures
module: testing
date: 2026-08-01
problem_type: suite_only_flake
component: PostgreSQL test infrastructure
severity: medium
applies_when:
  - "A test fails under full-suite parallelism but passes when run alone"
  - "A first flake sighting is in a file whose remaining coverage is substantial"
  - "Capturing evidence before a file-level quarantine decision"
  - "A merge-gate canary is evicted from the blocking gate after a flake sighting"
tags:
  - flake
  - postgres
  - full-suite
  - quarantine
---

# Observed suite-only flakes register

This register has **9 active observation records** (entries 2, 13, 20, 21, 22, 23, 24, 25, and 26), plus the separately maintained active CLI dispatcher timeout below; all are **active first sightings**. Entries 1, 15, 18, and 25 closed after structural fixes with recorded verification, and stay in place below for campaign and first-sighting evidence. Entries 7 and 14 below are closed and retained for cross-reference only. It also has **1 merge-gate eviction record** (entry 6) and **12 archived closed records**. Only the active section drives quarantine and escalation decisions; the other sections preserve historical evidence.

<!--
FNXC:TestFlakeRegister 2026-08-19-11:14:
The flat register mixed closed narratives with open records, making it unusable as a quarantine-on-sight decision aid. Sections make the active decision surface explicit while entry numbers and heading text remain frozen for inbound anchors and cross-reference stability. Active status lines must distinguish first sightings from reproduced escalations and name the evidence owners retained by each record.
-->

<!--
FNXC:TestFlakeRegister 2026-09-03-22:23:
FN-9146 (the named evidence owner of active records 1 and 2 and the retained-evidence owner for
entries 1, 2, and 13) was archived on 2026-09-03 without a named successor. A register that names
an archived owner as live lies about ownership — the exact failure FN-9146 was created to fix — so
the status lines and the common-shape summary now record the archived-owner fact and the unowned
pending-next-sighting state. The pinned validator assertions in
scripts/__tests__/observed-flake-register.test.mjs were updated in the same change.
-->

<!--
FNXC:TestFlakeRegister 2026-09-12-04:32:
Entry 1's reproduced 15s project-identity timeout was structurally fixed by FN-9131 (queueing
admission in the shared PostgreSQL harness connection budget, wait hoisted off the test budget,
loaded 27-worker re-measurement green; merged 2026-08-16 as ae507afc37). No sighting in the
~4 weeks since. Closing the record — leaving it active would name an archived owner and deny
the landed fix, the same lie-about-ownership failure FN-9146's note fixed for FN-9146. The
record stays physically in the active section because the pinned campaign-evidence test reads
its per-run table in place, mirroring the entry 7 precedent.
-->

## Active observation records

### 1. Project identity returns no stored identity

- **Status:** Closed 2026-09-12 — structurally resolved by FN-9131 (queueing admission in the shared PostgreSQL harness connection budget; merged 2026-08-16 as `ae507afc37`; loaded 27-worker re-measurement green). No sighting since the fix landed; a new sighting re-opens normal escalation.

- **File:** `packages/core/src/__tests__/postgres/project-identity.test.ts`
- **Exact test:** `project-identity async (PostgreSQL integration) > returns null when no identity is stored`
- **Observed tree/SHA:** `origin/main` at `7927c7b58a`
- **Observed frequency:** 1-in-3 full-core-suite runs.

| run | result |
|---|---|
| full core suite (1st) | **1 failed** / 4824 passed |
| full core suite (2nd) | 4825 passed |
| full core suite (3rd) | 4825 passed |
| file alone ×2 | 6 passed, 6 passed |

**Evidence gathering pending 2026-08-16 (FN-9125):** Current-sha diagnosis did not reproduce this historical first sighting: three six-worker full-core lanes and a twelve-worker PostgreSQL-directory run retained full output without this subject failing. The harness uses a shared golden template plus per-module copies, but no direct evidence tied this identity's null read to shared state. This is not superseded or resolved: the required complete loaded failure capture is absent. Core PostgreSQL quarantine is policy-forbidden, so FN-9126 owns CI/host-specific activity instrumentation, full failure capture, and the escalation decision.

| verification | result |
|---|---|
| full core ×3, 6 workers | subject passed; unrelated settings-revision-attribution failure |
| PostgreSQL directory, 12 workers | subject passed; unrelated satellite-store ordering failure |

**Closed 2026-09-12 (FN-9131):** The reproduced subject is no longer active. FN-9131 diagnosed the mechanism behind the A02–A04 captures — the shared harness sized connections from constants and never asked the cluster how many backends exist or how many participants compete for them, so at 27 forks demand more than doubled `max_connections` and the first test in a file (`project-identity.test.ts:41:3`) consumed its whole 15s budget waiting — and shipped the structural fix in `packages/core/src/__test-utils__/pg-connection-budget.ts`: over-subscription became queueing (a participant that cannot be admitted waits holding zero backends, and admission exhaustion never throws into a test or hook), the first admission window moved to the shared per-worker setup module off the test budget, and the per-participant footprint shrank until the measured wait fit the R9 bound. The loaded acceptance — the exact 27-worker reproduction completing with the subject passing and no wall-time regression against the 177–203s pre-fix band, peak backends below `max_connections`, and the concurrent `pnpm test:gate` shape holding the same bound — is recorded done in FN-9131's step 6. The fix has been on main since 2026-08-16 with no further sighting of this identity in the register's own later updates (2026-09-03, 2026-09-10) or any task. Core PostgreSQL quarantine was never needed. A new sighting of this identity re-opens normal escalation from an unowned state.

**Second sighting — reproduced 2026-08-16 (FN-9126):** A credential-free, sterile-environment PostgreSQL-directory pass at 27 workers reproduced the registered assertion as a timeout at `packages/core/src/__tests__/postgres/project-identity.test.ts:41:3` on `3c235ce275b626a73da4fe508ac76fd6f5fbd686`. The typed, executor-authored per-run evidence is durable in task FN-9126, document key `evidence`; it records the 100-connection server ceiling and all run counters without retaining runner output. This is an escalation, not a resolution: core-config quarantine remains policy-forbidden by the gate-policy assertion, so FN-9131 owns root-cause diagnosis and a structural fix.

| run | result |
|---|---|
| PostgreSQL directory, 27 workers (run 1) | subject passed; 173 files; 1335 passed / 31 failed / 4 skipped |
| PostgreSQL directory, 27 workers (run 2) | **subject timeout reproduced**; 173 files; 942 passed / 46 failed / 382 skipped |

<!--
FNXC:PostgresFlakeDiagnosis 2026-08-19-12:25:
FN-9146 requires every active core PostgreSQL record to retain its own complete campaign verdict. Each per-run row carries the lane shape, selected subject result, wall-clock, whole-lane outcome, and measured cluster capacity so later sightings cannot collapse evidence from a different identity or mistake an unsampled run for pressure evidence.
-->

**Campaign outcome 2026-08-19 (FN-9146):** The pre-registered A×4/B×3/C×3/D×2 campaign completed at `ed2cbd08a13f02f1fa5e19d5072c471bb972a315` on PostgreSQL 15.15. The exact null-read identity timed out at its inherited 15s budget in A02–A04. Snapshots peaked at 73, 62, and 71 backends, below the 97 ordinary slots, and showed concurrent DDL/checkpoint/object-lock/WAL waits. Those records do not name a causal lifecycle seam: connection exhaustion, template ownership, drop contention, and the deliberately-unwired budget primitive remain unproven. Entry 1 stays active and reproduced-but-unattributed under FN-9146; no structural change, timeout/retry, or core-PG quarantine was made. Complete combined output and teardown JSONL for A01–D02 are durable FN-9146 task attachments, with parsed checkpoints in its task documents.

**Capacity-evidence remediation 2026-08-19 (FN-9146):** C01–C03's original green default-core logs had no activity snapshot, so they cannot substantiate a peak. One sampled replacement per affected shape (C01R–C03R) completed green with an external 250ms `pg_stat_activity` count sampler: 28/31/30 observed backends across 583/491/508 samples. The table labels retain the pre-registered C identities and disclose their sampled replacements; these are new measurements, not retroactive values for the original C logs. Each replacement retained full runner output, teardown JSONL, and sampler output in FN-9146's durable evidence checkpoint; after C03R, the dead-owner golden template was dropped and the leftover count returned to zero.

| run | shape / workers | wall | subject result | whole-lane result | cluster capacity (`max`/ordinary; peak) |
|---|---|---:|---|---|---|
| A01 | directory / 27 | 235.8s | pass | 25 files / 45 tests red | 100/97; 73 |
| A02 | directory / 27 | 220.2s | **captured: 15s timeout** | 60 files / 42 tests red | 100/97; 73 |
| A03 | directory / 27 | 205.5s | **captured: 15s timeout** | 35 files / 31 tests red | 100/97; 62 |
| A04 | directory / 27 | 224.2s | **captured: 15s timeout** | 36 files / 39 tests red | 100/97; 71 |
| B01 | directory / 12 | 110.8s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 26 |
| B02 | directory / 12 | 119.2s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 36 |
| B03 | directory / 12 | 121.1s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 28 |
| C01 / C01R | core default | 163.5s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 28 (583 samples) |
| C02 / C02R | core default | 136.6s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 31 (491 samples) |
| C03 / C03R | core default | 141.1s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 30 (508 samples) |
| D01 | configured pg gate / 4 forks | 3.6s | not selected | green, 2 files / 10 pass | 100/97; not sampled |
| D02 | configured pg gate / 4 forks | 3.7s | not selected | green, 2 files / 10 pass | 100/97; not sampled |

### 2. Schema applier retains registered dependents

- **Status:** Active first sighting — evidence owner FN-9146 (archived 2026-09-03; record unowned pending next sighting).

The FN-9128 harness-isolation fix does not close this record because no reproduced failure explained the original assertion mechanism.

- **Owner:** FN-9128 (archived); FN-9146 (archived 2026-09-03) retains the campaign evidence; record unowned pending next sighting.
- **File:** `packages/core/src/__tests__/postgres/schema-applier.test.ts`
- **Exact test:** `schema-applier: VAL-SCHEMA-001 final-schema parity (table counts) > retains unreplaced registered dependents for every delete action`
- **Original observed tree:** PR [#2828](https://github.com/Runfusion/Fusion/pull/2828) merged-with-main.
- **Investigation tree/SHA:** `7380be699cfeb37f4fe706455cb07ef274d6cf31`.

The original failure block was not retained, so its mode cannot be reconstructed. FN-9128 ran the requested full-output campaign and **did not reproduce the registered test**: isolated control passed (45.6s); loaded core at default 6 workers (134.2s), 4 workers (159.0s), 8 workers (128.8s), and 12 workers (146.3s), plus a sampled 12-worker run (155.0s), all passed the schema-applier file and registered identity. The loaded runs retained unrelated settings-attribution failures at every fan-out; the 12-worker unsampled run also retained two unrelated command-center-activity failures. Those failures are not attributed to this entry.

DDL microbenchmarks of the pre-fix pristine shape measured `CREATE DATABASE` 44.5–106.9ms, pool connect 7.7–13.9ms, `applySchemaBaseline` 372.4–388.2ms, and forced drop 42.8–310.1ms. The registered four-action loop consequently pays about 1.5s of baseline DDL before its body. A 500ms all-database `pg_stat_activity` sample during the 12-worker run observed database-wide `DataFileWrite`, checkpoint, WAL, catalog-object, and advisory-lock waits; it did not establish a registered-test causal failure.

**Resolved 2026-08-16 (FN-9128):** The absence of a reproduced failure is recorded honestly, but measured repeated DDL and the bypassed shared lifecycle justified a structural isolation fix. The subject now uses `pg-test-harness`: first-apply and upgrade contracts use `createEmptyPgTestDatabase`, while schema-present parity and FN-8419 rekey contracts (including the registered four-action loop) use serialized `createBaselinedPgTestDatabase` clones, making their later apply a marker check instead of repeated DDL. Regression coverage proves both fixture states and that the registered path selects the baselined helper. No timeout, retry, assertion/title, skip, or quarantine change was made.

| run | result |
|---|---|
| full core suite on #2828 merged-with-main | **failed** (failure block unavailable) |
| file alone ×2 on the same tree | 75 passed, 75 passed |
| file alone on `origin/main` | passed |
| FN-9128 isolated + loaded campaign | registered test passed in every listed shape |

**Evidence gathering pending 2026-08-16 (FN-9125):** Current-sha loaded reproduction did not fail this assertion. This file still owns an inline unique `CREATE DATABASE` plus full baseline path rather than the shared template harness, but that is a distinct cost profile, not evidence that it caused the historical dependent-registration failure. This is not superseded or resolved: the required complete loaded failure capture is absent. FN-9128 exclusively owns entry 2's CI allocation/profile investigation and full failure capture; core PostgreSQL quarantine is policy-forbidden.

| verification | result |
|---|---|
| full core ×3, 6 workers | subject passed; unrelated settings-revision-attribution failure |
| PostgreSQL directory, 12 workers | subject passed; unrelated satellite-store ordering failure |

**Campaign outcome 2026-08-19 (FN-9146):** The exact registered dependents identity passed every subject-containing lane (A×4/B×3/C×3); D01–D02 do not select this file. The historical mode remains unattributed. Entry 2 stays active under FN-9146; the next sighting follows normal escalation and core PostgreSQL quarantine remains policy-forbidden. Complete combined output and teardown JSONL for A01–D02 are durable FN-9146 task attachments, with parsed checkpoints in its task documents.

**Capacity-evidence remediation 2026-08-19 (FN-9146):** C01–C03's original green default-core logs had no activity snapshot, so they cannot substantiate a peak. One sampled replacement per affected shape (C01R–C03R) completed green with an external 250ms `pg_stat_activity` count sampler: 28/31/30 observed backends across 583/491/508 samples. The table labels retain the pre-registered C identities and disclose their sampled replacements; these are new measurements, not retroactive values for the original C logs. Each replacement retained full runner output, teardown JSONL, and sampler output in FN-9146's durable evidence checkpoint; after C03R, the dead-owner golden template was dropped and the leftover count returned to zero.

| run | shape / workers | wall | subject result | whole-lane result | cluster capacity (`max`/ordinary; peak) |
|---|---|---:|---|---|---|
| A01 | directory / 27 | 235.8s | pass | 25 files / 45 tests red | 100/97; 73 |
| A02 | directory / 27 | 220.2s | pass | 60 files / 42 tests red | 100/97; 73 |
| A03 | directory / 27 | 205.5s | pass | 35 files / 31 tests red | 100/97; 62 |
| A04 | directory / 27 | 224.2s | pass | 36 files / 39 tests red | 100/97; 71 |
| B01 | directory / 12 | 110.8s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 26 |
| B02 | directory / 12 | 119.2s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 36 |
| B03 | directory / 12 | 121.1s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 28 |
| C01 / C01R | core default | 163.5s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 28 (583 samples) |
| C02 / C02R | core default | 136.6s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 31 (491 samples) |
| C03 / C03R | core default | 141.1s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 30 (508 samples) |
| D01 | configured pg gate / 4 forks | 3.6s | not selected | green, 2 files / 10 pass | 100/97; not sampled |
| D02 | configured pg gate / 4 forks | 3.7s | not selected | green, 2 files / 10 pass | 100/97; not sampled |

### 7. Mission store PostgreSQL teardown hook

- **Status:** Closed 2026-08-23 — file-level quarantine (second sighting of a different test in the same file); quarantine RESCUED and lifted 2026-09-02 by `9b29c6beab` (PR #3549); RETIRED 2026-09-06 by `82c635384d` (deletion ratchet — file, ledger row, and the core exclude key removed together, so vitest defaults apply). Measured conflict left for follow-up: the 2026-09-02 lift deleted the ledger row, no non-merge commit in `9b29c6beab..82c635384d^` re-added it, yet the row was present at `82c635384d^` — a merge reintroduced it, so the ratchet fired against a quarantine this record already recorded as rescued. The file is gone for good as far as this record is concerned; the retirement is not evidence that the rescue was wrong.
- **Status:** Closed 2026-08-23 — file-level quarantine (second sighting of a different test in the same file); quarantine RESCUED and lifted 2026-09-02 by `9b29c6beab` (PR #3549).

- **File:** `packages/core/src/__tests__/postgres/mission-store.pg.test.ts`
- **Exact test:** `MissionStore (PostgreSQL backend mode)` suite `afterAll` hook (`h.afterAll`).
- **Observed tree/SHA:** `32f677bbc207e421fd260ae2ba22fcefeeef4d86` (FN-8979 worktree).
- **Observed frequency:** first observation in a direct targeted rerun; 61 tests in the file passed.

| run | result |
|---|---|
| targeted file with `--silent=passed-only` | passed (exit 0) |
| targeted file with dot reporter | **afterAll hook timed out** at 15s; 61 tests passed |

The timeout occurred after all test assertions and is unrelated to FN-8979's canonical mission-blocker contract. This file retains substantial coverage, so this first observation is recorded rather than quarantined. A second sighting requires the normal file-level quarantine decision.

**Evidence gathering pending 2026-08-17 (FN-9136):** The shared-harness teardown is serial (store, layer, admin client, `DROP DATABASE WITH (FORCE)`, temporary directory), so a loaded close/drop block remains a plausible historical mechanism. FN-9136's seven-pair per-fork `TRUNCATE` reuse campaign was rejected because its experimental fork cleanup leaked dead-owner databases; that rejection preserves isolation but does not resolve this original loaded timing symptom. FN-9127 retains CI/host-specific phase instrumentation and full failure capture ownership; core PostgreSQL quarantine is policy-forbidden.

| verification | result |
|---|---|
| targeted dot reporter ×3 | 61 tests passed; afterAll passed |
| full core ×3, 6 workers | subject passed; unrelated settings-revision-attribution failure |

**Instrumented outcome 2026-08-16 (FN-9127): entry 7 remains unreproduced and is now self-diagnosing.** The default-off teardown recorder was measured on `beb8ae67dba1ed122cab94a4641e875ccebd21f1` against PostgreSQL 15.15 (`max_connections=100`, 97 ordinary slots). It writes synchronous JSONL records and its in-flight phase/teardown watchdogs fire before the inherited 15s hook is aborted, so a phase that never settles still leaves timing plus `pg_stat_activity` evidence. The durable campaign tables and full snapshot rows are retained in task document `FN-9127/evidence`; `/tmp/fn-9127-*.log` and `/tmp/fn-9127-diag-*.jsonl` are scratch copies only.

| instrumented shape | result | measured worst phase | watchdog / snapshot |
|---|---|---:|---|
| subject dot ×3 | all passed | `dropDatabase` 154ms | no / none |
| full core, 4 workers | unrelated settings attribution failure | 1,439ms globally | no / none |
| full core, 6 workers | unrelated settings attribution failure | 1,576ms globally | no / none |
| full core, 8 workers | unrelated settings attribution failure | 1,905ms globally | no / none |
| full core, 12 workers | unrelated settings attribution + schema-applier timeout | `dropDatabase` 3,582ms globally | 30 / 30 |

The 12-worker snapshots show 21 backends and concurrent template `CREATE DATABASE`/`DROP DATABASE WITH (FORCE)` work, including `IPC/CheckpointDone` and `IPC/ProcSignalBarrier`; they do not implicate this mission-store suite. FN-9130 measured advisory admission as a non-remedy: uniform pooling regressed to 49 watchdogs / 5,068ms and drop-only wiring to 27 / 3,361ms against the 4–5 / 3,284ms baseline. A bounded deferred-drop reaper also failed the end-to-end criterion: watchdogs became zero by construction, but two green runs took 117.2s and 122.4s versus the 108.1s baseline maximum, and a later run timed out in unrelated loaded setup. The reaper was reverted. FN-9136 then rejected candidate C after its golden-template gate passed: the required seven-pair 12-worker campaign left pooled `fusion_pool_*` databases owned by dead fork PIDs because the experiment lacked an awaited fork-exit flush and direct imports degraded to the shared `local` identity. The isolation failure required removing all harness wiring regardless of wall time. FN-9134 supplied a pre-registered report-only lane metric and completed its required seven-pair alternating control/candidate campaign at 12 workers. The control/candidate medians were 137.81s/146.91s, candidate pairs 02–06 were red, and every sample observed 32 or 33 surviving `fusion_test_%` databases (pair 04 increased 32 to 33). The tool's `no-improvement` verdict and the automatic non-zero-leak rejection removed the prototype and all of its wiring/tests together. The full per-run JSONL/log evidence is retained in task document `FN-9134/evidence`; this remains unresolved rather than becoming a quarantine or timeout change. No teardown behavior was changed: there is no evidence-backed cause for this entry's historical 15s afterAll abort. This first-sighting record remains retained; a second sighting follows the normal escalation. Core PostgreSQL files cannot be quarantined inline because the gate-policy assertion requires `quarantinedCoreTests` to remain empty; that is an owner-escalated decision.

**Campaign outcome 2026-08-19 (FN-9146):** The registered `afterAll(h.afterAll)` hook did not fail in every lane that selected this file. A02 instead timed out in `beforeAll(h.beforeAll)`, so its registered `afterAll` did not run and is recorded as not reached rather than passed; it is explicitly not entry-7 evidence. D01–D02 do not select the file. The historical afterAll mode remains unattributed. Entry 7 was subsequently closed on 2026-08-23 when the entire file was quarantined on a second sighting of a different test; see the note at the end of this entry. Complete combined output and teardown JSONL for A01–D02 are durable FN-9146 task attachments, with parsed checkpoints in its task documents.

**Capacity-evidence remediation 2026-08-19 (FN-9146):** C01–C03's original green default-core logs had no activity snapshot, so they cannot substantiate a peak. One sampled replacement per affected shape (C01R–C03R) completed green with an external 250ms `pg_stat_activity` count sampler: 28/31/30 observed backends across 583/491/508 samples. The table labels retain the pre-registered C identities and disclose their sampled replacements; these are new measurements, not retroactive values for the original C logs. Each replacement retained full runner output, teardown JSONL, and sampler output in FN-9146's durable evidence checkpoint; after C03R, the dead-owner golden template was dropped and the leftover count returned to zero.

| run | shape / workers | wall | subject result | whole-lane result | cluster capacity (`max`/ordinary; peak) |
|---|---|---:|---|---|---|
| A01 | directory / 27 | 235.8s | pass | 25 files / 45 tests red | 100/97; 73 |
| A02 | directory / 27 | 220.2s | not reached: `beforeAll` timeout (not registered `afterAll`) | 60 files / 42 tests red | 100/97; 73 |
| A03 | directory / 27 | 205.5s | pass | 35 files / 31 tests red | 100/97; 62 |
| A04 | directory / 27 | 224.2s | pass | 36 files / 39 tests red | 100/97; 71 |
| B01 | directory / 12 | 110.8s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 26 |
| B02 | directory / 12 | 119.2s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 36 |
| B03 | directory / 12 | 121.1s | pass | green, 176 files / 1385 pass / 1 skip | 100/97; 28 |
| C01 / C01R | core default | 163.5s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 28 (583 samples) |
| C02 / C02R | core default | 136.6s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 31 (491 samples) |
| C03 / C03R | core default | 141.1s | pass | green, 580 files / 5686 pass / 3 skip | 100/97; 30 (508 samples) |
| D01 | configured pg gate / 4 forks | 3.6s | not selected | green, 2 files / 10 pass | 100/97; not sampled |
| D02 | configured pg gate / 4 forks | 3.7s | not selected | green, 2 files / 10 pass | 100/97; not sampled |

**Closed 2026-08-23.** This observation is no longer active: the entire file was quarantined on 2026-08-23 because a different test in it (`serializes concurrent claims on the same task (Greptile P1 race)`) received a second loaded-lane sighting. See `scripts/lib/test-quarantine.json` for the ledger reason.

**Rescued 2026-09-02 (`9b29c6beab`, PR #3549).** The quarantine was lifted before the 2026-09-06 deletion deadline as a genuine rescue, not appeasement: the race test's 250ms wall-clock sleep was replaced with a deterministic `pg_blocking_pids()` blocking-graph probe over `pg_stat_activity` (the lock-wait rescue path the ledger reason named), and the file's ledger entry plus the `packages/core/vitest.config.ts` exclude were removed in the same commit. The file is live in the suite again; the deletion deadline above is moot. Note the commit message does not mention the rescue — the evidence is in the test-file diff.


### 13. Handoff-to-review atomicity PostgreSQL setup hook

- **Status:** Active first sighting — recorded 2026-08-23, unattributed.

- **File:** `packages/core/src/__tests__/postgres/handoff-to-review-atomicity.pg.test.ts`
- **Exact test:** `handoff-to-review transactional invariant (PostgreSQL)` suite `beforeAll(h.beforeAll)` setup hook (line 35).
- **Observed tree/SHA:** `39812f4898` (observed locally as `82c37ee3fd`, the same tree before an upstream rewrite) with uncommitted `packages/engine/src/executor/{execute-core,execute-workflow-graph}.ts` changes plus one new engine test. Those changes are engine-only; the subject is a core PostgreSQL file and imports nothing from them.
- **Observed frequency:** 1 sighting, on the FIRST `pnpm test:gate` invocation of the session; not reproduced in 8 subsequent runs across three shapes.

| run | shape | result |
|---|---|---|
| gate (1st of session) | `pnpm test:gate` | **`beforeAll` hook timed out** at the inherited 15s budget; 6 passed / 4 skipped in the lane |
| gate ×2 | `pnpm test:gate` | green, 715 tests each (4 lanes: 200 / 433 / 10 / 72) |
| pg-gate ×3 | `pnpm --filter @fusion/core run test:pg-gate` | 2 files / 10 tests passed each run |
| isolated ×3 | target file alone, `vitest.pg.config.ts` | 1 file / 4 tests passed each run |

**Evidence gap disclosed:** the original failing run's output was piped through `tail`, so only the summary and the `FAIL` identity lines survive; the full runner output was not retained. The identity is unambiguous (file, suite, `beforeAll` hook, 15s budget, `:35:3`), but this record cannot supply a full log for the failing run. The eight verification runs above were captured in full.

This is the same mode already characterized by entry 6 and by entry 7's A02 lane: a 15s `beforeAll` abort on the DDL-heavy per-file schema-template setup that the one shared Postgres serializes. Two properties make this sighting narrower than the shapes those entries measured. It occurred under the CAPPED gate lane — `PG_MAX_WORKERS = 4` and only two selected files — which `FNXC:PgTestWorkerCap 2026-07-18-18:00` established as the DB-safe ceiling (measured: 6 forks all time out, 4 forks pass in ~42s). And it occurred on the first gate invocation after the cluster had been idle, with every later run in the same shell green, which points at cold-cluster startup cost landing inside the first file's setup budget rather than at fork oversubscription. That correlation is a HYPOTHESIS, not a measurement: reproducing it means stopping the embedded cluster, which was not done because this host also runs a live Fusion instance.

Quarantine was not available as an alternative. Core PostgreSQL files cannot be quarantined inline — the gate-policy assertion requires `quarantinedCoreTests` to remain empty — and a merge-gate eviction of a transactional-invariant file is the owner-escalated decision described in the policy section below. The file carries only 4 tests, which is thin against the usual first-sighting coverage argument, but they are the atomicity invariant for handoff-to-review and one of just two files in the blocking PG lane; recording preserves that rather than trading it away over a single unreproduced cold-start abort. A **second sighting** follows normal escalation.

- **Disposition 2026-11-14 (RUFU-601):** controlled dual-tree re-measurement, **NOT REPRODUCED** — this stays a one-sighting record and no second sighting is claimed. RUFU-601 was filed as a production-deploy blocker on the report that three PostgreSQL review-lane gate files failed reproducibly on the merged deploy candidate `5cafe65894509bb4b2b74fd4cf9a8bf626ef5172` while passing on clean `main`. Under the identical configured commands on both trees the lane never failed: `pnpm test:gate` once per tree (both rc=0) and `pnpm --filter @fusion/core test:pg-gate` 3x per tree plus two concurrent-lane runs, 15 pg-gate executions in total, each reporting `3 files / 13 tests passed` with **zero failures and zero skipped**. Conditions were recorded per run and were not friendly: cluster `localhost:5432` PostgreSQL 16.14, `max_connections=100`, host at loadavg 15.6-26.5 on 24 cores with swap exhausted and 19 GB free on the workspace volume, product workload sharing that cluster. All 15 of those runs needed `FUSION_PG_TEST_URL_BASE` aimed at an authenticated URL, and that is a recorded deviation rather than the verbatim command: run with the default URL, which carries no password, the lane skipped all 13 cases and still exited 0 (measured at 13:07:43Z and 13:11:14Z), and nothing in the tracked tree asserts that the lane executed — a search for a zero-skipped check over the gate finds none. A green PG lane on such a host is therefore not by itself evidence that these invariants ran. The entry's own contention class was tested positively rather than assumed away: 3 and 4 concurrent pg-gate lanes peaked at 17 and 26 of 100 backends with zero `too many connections` and zero `source database is being accessed`. The shared-schema-state alternative the deploy report suspected is measured out — each run built its own golden schema template (probed through a throwaway `CREATE DATABASE ... TEMPLATE` read, because a template database refuses connections), and the marker sets differ exactly as the trees' constants differ: main's golden 97 markers ending `0097`, candidate's golden 89 markers ending `0090`, both carrying the widened `task_lifecycle_events_type_check`. The marker *collision* is real at tree level — slot `0088` is the review-lane ledger on the candidate (`SCHEMA_BASELINE_VERSION = "0090"`) and `0088_fn_9512_recovery_disposition.sql` on main (`REVIEW_LANE_LEDGER_VERSION = "0091"`) — but no database is shared between trees, so it cannot make this lane fail on one tree and pass on the other. The cold-cluster-startup hypothesis above remains a hypothesis: it was again not tested, because the remedy for it is stopping a cluster this host's live Fusion instance also uses. Two evidence gaps stay open rather than being papered over. This record's own original failing run still has no full log (it was piped through `tail`). And the deploy report's file count is still not resolved: its three numbers — 4, 1, 4 — are failing-case counts against files that hold 4, 4, and 5 cases (measured by running each spec alone), so they describe a real partial-failure shape of 9 out of the lane's 13 cases, and not, as this card first concluded, a case count misread as a file count; that first attribution was wrong and was corrected on the card the same day it was written. What is measured out is only the file count: no lane of either tree can name a fourth PG file (core-pg 3, core-unit 5, engine 22-24, ci-shape 1, 20-23 static validators), so the lead-in word belongs to the intake's wording while the failure shape it describes stays unreproduced. The transcripts themselves live in RUFU-601's `gate-transcripts` task document and in the artifacts registered against that card: five attempts to attach them to the card itself all failed on this host with a TaskStore boot timeout (a 30 s budget while `applySchema` alone took 4.6-7.4 s under the load of the moment), so nothing here claims an attachment that is not. One mechanism inside this lane's own setup protocol did reproduce on demand, and it is test infrastructure rather than product code: current main carries commit `c85d4f4e07` (FN-9563, gate-template prebuild before worker setup) and the deploy candidate does not, and the two setup-participation-aware specs in this lane - `handoff-to-review-atomicity` and `task-lifecycle-e2e` - fail at `await h.beforeAll()` with `AssertionError: expected false to be true` when invoked as single specs on current main, while the identical invocation passes 4/4 on the candidate. Vitest reports a file whose `beforeAll` throws as failed while reporting each of its cases as skipped, so per-file failure counts can be produced purely by setup-protocol divergence between two trees, with no product change anywhere. That asymmetry runs main-fails/candidate-passes - the inverse of the deploy report's direction - so it evidences the report's shape, not its direction, and it is recorded here rather than presented as an explanation. Escalation state is unchanged: a genuine second sighting still follows the normal path, and quarantine or gate eviction of this file stays an owner-escalated decision. <!-- FNXC:TestFlakeRegister 2026-11-14-13:03: RUFU-601 was filed to decide whether the deploy-blocking PG gate redness was a merge regression or environment. It was neither on the evidence: 15 executed lane runs across the deploy candidate and main gave 13/13 with zero skips, so the register gains a measured non-reproduction instead of a fabricated second sighting. The record-authority rule is what shapes this entry — a re-measurement of an already-registered mode lands as a disposition on that record, never as a new first-sighting record, and the pinned active-status list stays untouched because the active set and this entry's Status line did not change.

FNXC:TestFlakeRegister 2026-11-14-13:13:
Two corrections to that disposition, both from measurements taken after it was first drafted, and both kept in this record because they change what a future reader may conclude from a green PG lane. The deploy report's per-file numbers are failing-case counts over 4/4/5-case files (a 9-of-13 shape), so they cannot be dismissed as a misread case count; the honest claim is only that no lane named a fourth PG file and that the shape never appeared. And the bare configured lane command carries no password, so on a host whose server demands one the whole lane SKIPS and still exits 0 — measured at 13:07:43Z and 13:11:14Z — which is why the executed runs above name their authenticated `FUSION_PG_TEST_URL_BASE` as a recorded deviation rather than pretending the verbatim command produced them. -->


### 15. Workflow-results preserved-column selector mock ordering

- **Status:** Closed 2026-09-20 — FN-9336 structurally resolved the request-ordering mock drift. A new sighting re-opens normal escalation.
- **File:** `packages/dashboard/app/components/__tests__/WorkflowResultsTab.test.tsx`
- **Exact test:** `WorkflowResultsTab > calls onWorkflowReconciled for preserved-column workflow switches`
- **Owner:** FN-9336 — retained rather than quarantined because the file retains 126 passing tests and file-level quarantine would discard substantial coverage.
- **Observed tree/SHA:** `5977d630dbca4981342d6c5fb6dffbc5642b9f45`.
- **Observed frequency:** once, suite-only. Passed in isolation before the fix.

| run | result |
|---|---|
| target file at first sighting | **failed**: expected `selectTaskWorkflow("FN-001", "WF-002", undefined)` but received a null workflow selection |
| exact test in isolation at first sighting | **passed** |
| `pnpm --filter @fusion/dashboard exec vitest run app/components/__tests__/WorkflowResultsTab.test.tsx --silent=passed-only --reporter=dot` | **passed** after FN-9336 |
| `pnpm --filter @fusion/dashboard exec vitest run app/components/__tests__/WorkflowResultsTab.test.tsx -t "calls onWorkflowReconciled for preserved-column workflow switches" --silent=passed-only --reporter=dot` | **passed** after FN-9336 |

<!--
FNXC:WorkflowResultsTabMocks 2026-09-20-09:58:
FN-9336 closes this record with request-aware selector fixtures. The parent tab and nested selector
both fetch workflow definitions during mount, so fixtures now key task selection, definitions, graph
reads, and selection writes by their task, workflow, and project request instead of consuming a queue.
-->

**Closed 2026-09-20 (FN-9336):** `WorkflowResultsTab` and its nested `WorkflowSelector` independently fetch workflow definitions during mount, so shared `mockResolvedValueOnce` queues could give the preserved-column selection test a null/default response intended for another request. FN-9336 replaced selector API queues with request-aware task, workflow, and project fixtures for null/default inheritance, explicit custom selection, task-change failure, clear selection, stale and empty graphs, no usable board id, and the `WF-002` preserved-column response. Both the complete file and the exact registered test passed with its original request, enabled-step, and reconciliation assertions unchanged; no quarantine, retry, timeout, skip, or product-source change was made.

The failure occurred while validating FN-9334's unrelated resume-eligibility cases. The test's per-case resolved mock was consumed out of order only in the file run, while the isolated test passed; no timeout, retry, assertion, or product behavior was changed. A second sighting requires normal quarantine escalation.

### 15. Notification-service whole-file invocation memory exhaustion

- **Status:** Closed 2026-09-04 by the RUFU-186 fix-landed close (AGENTS.md record-authority; see Closure below). The whole-file invocation is safe — the suite is network-dead with a permanent connect-tripwire guard; no quarantine was ever created and none is owed.
- **File:** `packages/engine/src/notification/__tests__/notification-service.test.ts`
- **Exact identity:** a whole-file invocation pathology — `vitest run src/notification/__tests__/notification-service.test.ts` with no `-t` filter, i.e. the three describes `NotificationService deferred failure notifications`, `NotificationService manual dispatch dedupe`, and `NotificationService workflow transition notifications` in one file run. Not a single-case flake, but deterministic: every whole-file run dies at the START of describe 3's `NotificationService workflow transition notifications > does not add a manual-hold workflow notification when the failed status already represents the task update`. Count correction: the file collects **31 cases** (20 / 2 / 9); the "77 `it(` cases" figure circulating from the RUFU-180 evidence trail is a substring-grep artifact (`it(` also matches `emit(` etc.).
- **Observed tree/SHA:** `8803ecff6a` (RUFU-181 branch tip); base repro `dfc1f5ff05` with the three production files checked out to base dies identically; RUFU-180 observations on `fusion/rufu-180`.
- **Observed frequency:** 13 review-lane OOM-killed verification dispatches on 2026-09-03 01:33Z–19:27Z (RUFU-180), plus this card's three whole-file repros and one `-t`-filtered repro — all deterministic kills, no green whole-file run observed at any tree tried.

| run | result |
|---|---|
| per-describe `-t` (all three commands below) | **green** — 20 / 2 / 9 passing, each in seconds |
| whole file, unbounded | kernel journal `Out of memory: Killed process … (node-MainThread) … anon-rss:62094756kB` (RUFU-180); RUFU-181 diagnostic-run orphans killed at `anon-rss:68476596kB`, `64535016kB`, `63674596kB`, `68467460kB` |
| whole file, bounded (`systemd-run --user --scope -p MemoryMax=6G -p MemorySwapMax=0` + `NODE_OPTIONS=--max-old-space-size=4096`, wall bound 600 s) | `Memory cgroup out of memory: Killed process … anon-rss:6177920kB` ~17 s in; a 1 Hz RSS probe shows a flat ~553 MB plateau through every preceding test, then the probe never ticks again after the death case STARTS — event-loop starvation with ~350 MB/s growth |
| `-t` filtered describe 2 → describe 3 only | **reproduces** the same cgroup kill at the same case |
| `-t` filtered describe 1 + 3, describe 1 + 2, each describe alone, describe 2 + death case alone | green |

**[Superseded 2026-09-04 — the root cause WAS named and fixed by RUFU-186; see Closure below. The text below is preserved as the pre-fix record.]**

Localized, root cause NOT named. The wedge re-arm floor (`armPendingWedgeTimer`'s `Math.max(1, min(delayMs, wedgeNotificationSettleMs))` on `held`/`rearmed`) is exonerated at describe 3's default `wedgeNotificationSettleMs = 300_000`, and a small-heap-capped run GC-thrashes rather than producing a V8 heap OOM — the runaway allocation is transient garbage too fast for the event loop to service timers, not a single big object. The ordering dependency is real and currently irreducible below "describe 2 runs before describe 3": D1+D3 is green even though it contains every test D2+D3 runs inside describe 3, and D2 + the death case alone is green. A small-heap `--cpu-prof` capture showed only the launcher's module-load profile (test workers never flushed), so no allocation-site evidence exists yet.

**Second-sighting escalation:** a second sighting moves this to `scripts/lib/test-quarantine.json` + the one-line `"src/notification/__tests__/notification-service.test.ts"` exclude in the `engine-default` project of `packages/engine/vitest.config.ts` in one lockstep commit (AGENTS.md, no discretion). Note quarantine also removes the `-t` workaround below (no CLI flag lifts a configured exclude), which is why recording is the first-sighting path.

**Interim remedy — the review lane must use these bounded commands** while this is unfixed (each is the review-lane verification for this file's subject and produces a verdict). **[Superseded 2026-09-04:** the whole-file invocation is the normal invocation again; commands retained as the historical remedy.**]**

```
pnpm --filter @fusion/engine exec vitest run src/notification/__tests__/notification-service.test.ts -t "NotificationService deferred failure notifications"
pnpm --filter @fusion/engine exec vitest run src/notification/__tests__/notification-service.test.ts -t "NotificationService manual dispatch dedupe"
pnpm --filter @fusion/engine exec vitest run src/notification/__tests__/notification-service.test.ts -t "NotificationService workflow transition notifications"
```

Never run the whole file unbounded on a shared host. The host-safe bounded repro is: `systemd-run --user --scope -p MemoryMax=6G -p MemorySwapMax=0 --quiet env NODE_OPTIONS=--max-old-space-size=4096 timeout 600 pnpm --filter @fusion/engine exec vitest run src/notification/__tests__/notification-service.test.ts`.

**The `pnpm test` trap:** while unfixed, a card whose diff touches this test file with NO non-test source change in the engine module graph (docs-only, or test-comment-only) does NOT trip the wide-fan-out guard in `scripts/test-changed.mjs` — `changedSourceFilesAffectingPackage` filters every path through `isTestFilePath` — so `pnpm test` runs `vitest run --changed <base>`, collects this file whole-file, and reproduces the kill inside the bounded lane (heap-capped at `ENGINE_SCOPED_AFFECTED_HEAP_MB = 6144`, so it dies as a heap-OOM/red lane, never 62 GB RSS). Substitute: `pnpm test:gate` for cross-cutting coverage plus the three `-t` runs above for subject coverage. `pnpm test` becomes safe again only once this file is fixed or quarantined. The file is NOT in the curated `engine-core` merge-gate allow-list and stays out (gate criteria: fast/deterministic/curated). **[Superseded 2026-09-04:** the fix removes the whole-file hazard, so `pnpm test` is safe again for this file and the substitute guidance no longer applies; the file stays out of the curated gate allow-list.**]**

#### Closure 2026-09-04 (RUFU-186 — fix landed, no quarantine owed)

**Named root cause (supersedes the pre-fix localization above).** The pathology was a test-isolation defect, not in-file state: the harness's in-memory settings default `{ ntfyEnabled: true, ntfyTopic: "topic" }` with no `ntfyBaseUrl`, so `NotificationService` constructs a real production `NtfyNotificationProvider` whose base URL defaults to `https://ntfy.sh`. The file never stubbed `fetch`, so dispatches performed real HTTPS requests from the vitest worker; on Node 26.7.0 undici's fetch negotiates HTTP/2 over TLS, and Node's native `Http2Session::SendPendingData → CopyDataIntoOutgoing` enters a geometric-doubling `operator new[]` loop (interposer capture: 51.5 GB requested across 35 events ≥ 4 MB), ~350 MB/s RSS growth, event-loop starvation (the 1 Hz probe stops ticking), kernel/cgroup kill. Attribution evidence: task documents `allocation-site-evidence(-2)` (native site) and `g18-js-caller-attribution` (JS caller; the earlier AWS-SDK/`NodeHttp2Handler` hypothesis was falsified by direct stack evidence — the h2 client is Node's own fetch). The "describe 2 before describe 3" ordering trigger was reinterpreted: what accumulates across describes is the real-egress attempt count, not cross-describe residue (E1–E4 eliminations confirmed; no product-code defect — CI had meanwhile been receiving real pushes to a public topic named `topic`, which the fix also eliminates).

**Fix (commit `66f3c00af`, test-only).** `packages/engine/src/notification/__tests__/notification-service.test.ts` is now network-dead: `vi.stubGlobal("fetch", recordingFetch)` (sibling convention: `chat-recall-provisioner.test.ts`, `__tests__/mock-provider.test.ts`) plus a case asserting the real dispatch path reaches `https://ntfy.sh/topic` through the fake (a stronger assertion than the old accidental live call). Permanent regression guard: a module-top connect tripwire on `node:net`/`tls`/`http2` (via `createRequire`) records and synchronously refuses any non-loopback socket attempt — a refused connect cannot feed the native storm — and `afterAll` fails the run naming every attempt. Guard demonstrated red-before (stub line disabled → tripwire names 13 `tls->ntfy.sh:443` attempts, exit 1 in 7.4 s, bounded, no storm) and green-after.

**Symptom-gate evidence (host-bounded: `systemd-run --user --scope -p MemoryMax=6G -p MemorySwapMax=0` + `NODE_OPTIONS=--max-old-space-size=4096` + `timeout`).** Bounded whole-file runs 32/32 green ×3 consecutively, cgroup peaks 548/557/549 MB (the pre-fix shape climbs ~350 MB/s from the same ~550 MB plateau to a kill at ~15 s; A/B on the identical pair command: unfixed 5,503 MB/6 MB-heap kill vs fixed flat ≤300 MB green in 5.8 s). The three `-t` per-describe commands stay green (20 / 3 / 9); the scoped `src/notification/__tests__` suite is 113/113 green; the file now collects **32** cases (the new guard case joined describe 2). **Lockstep:** register intro 5→4 active, `scripts/__tests__/observed-flake-register.test.mjs` drops entry 15 from its pinned `deepEqual` list in this same commit, `scripts/lib/test-quarantine.json` is untouched (lockstep count 0 → 0) — the fix-landed branch retires the record without the quarantine that a second sighting would otherwise have forced. Profiling method and the safe bounded-run recipe are durable in [`vitest-worker-allocation-storm-profiling.md`](vitest-worker-allocation-storm-profiling.md).



### 18. Triage rate-limit retry log warning timer ordering

- **Status:** Closed 2026-10-05 — structurally resolved by FN-9498; no quarantine.
- **File:** `packages/engine/src/__tests__/triage.test.ts`
- **Exact tests:** `specifyTask — status restore failure diagnostics > logs warning when logEntry fails during rate-limit retry`; `specifyTask — status restore failure diagnostics > logs warning when transient-error retry status update fails`
- **Original observed tree/SHA:** `d486a4c275` (FN-9389 register-only commit).
- **Second observed tree/SHA:** `9f06d4fe16404f72c5d25ad97ebcfa93d4843b8c`.
- **Observed frequency:** The original rate-limit identity had two shard-2 sightings; the transient-status identity was a new single sighting in the second run.

Push Full Suite run [36053028228](https://github.com/Runfusion/Fusion/actions/runs/36053028228), shard 2 artifact `test-timings-shard-2` (`packages/engine/.timings/timings-shard2-1.json`), reported `STACK_TRACE_ERROR` at `triage.test.ts:6701` after 30032 ms. The shard completed 254 sibling tests; the three real-timer diagnostics in this describe passed.

Push Full Suite run [37260134709](https://github.com/Runfusion/Fusion/actions/runs/37260134709), job `111605429056`, ran `vitest run --silent=passed-only --reporter=dot --project=engine-default --project=engine-reliability --shard=2/2`. At `2026-10-05T03:58:14Z`, the rate-limit test had made zero retry-log calls and the following transient-status test timed out at 30000 ms. Its stderr shows the abandoned FN-207 work later consuming FN-208's mock queues, proving test cleanup contamination rather than a product retry defect.

FN-9498 removed the arbitrary fake-clock polling. The rate-limit test waits for its own production retry-log callback, then verifies one registered retry backoff, successful `specifyTask` settlement, and the best-effort warning after a rejected `logEntry`. The transient-status test independently verifies the attempted first bounded recovery write (`recoveryRetryCount: 1` and `nextRecoveryAt`), no terminal state, its warning, and spy cleanup. `withRateLimitRetry` and production triage policy were unchanged: the callback remains before backoff and the rejected persistence remains non-blocking.

| control | result |
|---|---|
| push run 36034454035 (`c76cb158`) | passed in 26.2 ms |
| push run 35991562171 (`618204ad`) | passed in 39.8 ms |
| FN-9498 diagnostics describe | passed; both failure injections completed through real `specifyTask` behavior |
| FN-9498 complete triage file | passed 255 tests in 6.9 s with the rate-limit and transient-status diagnostics retained |

The rate-limit identity was a repeated test-only failure, but a demonstrated structural test repair resolves it; quarantine would discard valuable coverage after the cause has been fixed. A future sighting is a new observation and follows the normal deletion-ratchet policy.

### 20. ProjectEngine research recall composition ordering

- **Status:** Active first sighting — recorded 2026-10-04, unattributed.
- **File:** `packages/engine/src/__tests__/project-engine.test.ts`
- **Exact test:** `ProjectEngine research recall composition > persists finalized research through ProjectEngine's live recall composition`
- **Observed tree/SHA:** `56a86a3437` during FN-9471 focused three-file engine verification.
- **Observed frequency:** 1 sighting in the combined three-file command; exact test passed alone.

The combined ProjectEngine/workspace-merger verification observed an empty recall list after the real detached writer was flushed. The exact test passed immediately in a file-scoped rerun, retaining its production `ProjectEngine` composition, real PostgreSQL layer, writer drain, and persisted-recall assertion. No timeout, retry, quarantine, or assertion weakening was applied. A second sighting requires same-change file-level quarantine under the repository deletion-ratchet policy.

### 21. Agent Detail legacy skill discovery ordering

- **Status:** Active first sighting — recorded 2026-10-05 by FN-9506; deterministic test repair landed, with a second sighting requiring file-level quarantine.
- **File:** `packages/dashboard/app/components/__tests__/AgentDetailView.core.test.tsx`
- **Exact test:** `AgentDetailView — core > loads compatible legacy skill details through the resolved canonical ID`
- **Observed tree/SHA:** Full Suite run [37279527225](https://github.com/Runfusion/Fusion/actions/runs/37279527225), `52e790446dbcfff118e4c6150056cec3d090da0c`.
- **Observed frequency:** One complete shard-3 reporter sighting; the exact focused test passed in isolation.

The verified `test-timings-shard-3` artifact (`11332755977`, SHA-256 `85a8465f96e26a8ec9f0d80ff9f051f6a9e66673a0042fdd18c2d434a7577ec4`) reported the badge as `pending` rather than `auto-available` at `AgentDetailView.core.test.tsx:507` after 58.443616 ms. The shard command was `pnpm test:ci:shard --shard 3 --total 4`; its dashboard reporter was otherwise complete (176 suites, 6,008 passing tests, one failure).

FN-9506 reproduced the pending-to-resolved transition with a deferred discovery response. It preserves the stored legacy reference in the tooltip, proves a pending click makes no content request, waits for `data-skill-state="auto-available"`, and then proves one `fetchSkillContent(canonicalId, projectId)` request. Production code was unchanged: `AgentDetailView` deliberately mounts skill discovery only after the agent has loaded, so agent-before-discovery is the reachable lifecycle. No retry, timeout, skip, or weakened assertion was introduced. The file has 55 focused cases and is outside the thin merge gate, so this high-value first sighting remains recorded rather than quarantined. A second sighting of this file requires a same-change file-level quarantine in `scripts/lib/test-quarantine.json` and `quarantinedDashboardTests`.

### 22. RUFU-076 pause-gate git-silence observes a maintenance process sweep

- **Status:** Active first sighting — recorded 2026-10-08 by RUFU-323, attributed only as far as the recorded shellout names it.
- **File:** `packages/engine/src/__tests__/in-process-runtime-076-pause-gate.test.ts`
- **Exact test:** `RUFU-076 runtime pause-gate seam (InProcessRuntime lifecycle) > I1: a project that starts paused stays git-silent across many maintenance windows`
- **Observed tree/SHA:** `b0c9889987` (RUFU-323 task worktree) inside a seven-file engine verification that also loaded `concurrency-worktree-capacity-emptiness.test.ts`.
- **Observed frequency:** 1 sighting in the combined run. The exact file passed 4/4 solo, the identical seven-file combination passed 2/2 (86 tests) immediately afterwards, and the two-file combination passed 12/12.

The failure read `expected "vi.fn()" to not be called at all, but actually been called 1 times`, and the single recorded call was a process-table sweep (`ps -axo pid=,ppid=,pgid=,command=` with a `stdio` option) — not the `git worktree prune` / `git branch` / `git log` storm the case exists to forbid, so the pause-arm invariant I1 guards was never violated. The case calls `runMaintenance()` directly and asserts the file's module-mocked `node:child_process` received zero calls, which makes it sensitive to any shellout from any batch item that settles inside its window. The named candidate emitter is the repository's only `ps -axo pid=,ppid=,pgid=,command=` sweep, `createFusionBrowserProductionReaperDeps().findProcessGroups` (`packages/engine/src/agent-browser-lifecycle.ts:172`), reached from the maintenance batch item `reap-expired-agent-browser-leases` (`packages/engine/src/self-healing.ts:2413` and `:3429`); no diagnosis beyond that attribution was performed, and none is justified by one observation.

No timeout, retry, skip, quarantine, or weakened assertion was applied. The file holds 4 runtime-boundary cases and is outside the thin merge gate (`packages/engine/vitest.config.ts`'s `engine-core` include array names no `076` entry), so this first sighting is recorded rather than file-level quarantined. A second sighting of this file requires a same-change file-level quarantine in `scripts/lib/test-quarantine.json` plus the package vitest exclude list.

### 23. Pipeline smoke Coding S17 post-merge restart

- **Status:** Active first sighting — recorded 2026-10-15 by FN-9551; no quarantine.
- **File:** `packages/engine/src/__tests__/pipeline-smoke/pipeline-restart-coding.pipeline.test.ts`
- **Exact test:** `pipeline smoke: Coding restart scenarios > S17 runs every Coding restart stage through one fixture lifecycle` (`builtin:coding`, `post-merge` record).
- **Observed tree/SHA:** Full Suite run [38660462920](https://github.com/Runfusion/Fusion/actions/runs/38660462920), `0a427caf1fa2a3ba04b70d887686ca9c9e31942c`.
- **Observed frequency:** One hosted Pipeline smoke sighting; the focused test and one full local smoke reproduction passed.

The retained `pipeline-smoke-report` artifact recorded a watchdog timeout at 175018 ms against the unchanged 175000 ms budget. It retained 40 completed records, last completed `S17/builtin:coding/merge-in-flight`, and exactly one missing key: `S17/builtin:coding/post-merge`. The report contained no malformed line and no Vitest result JSON, proving the producer was still executing rather than accepting a partial census.

FN-9551 ran the unchanged focused engine-pipeline-smoke Coding S17 file successfully in 48.1 s and `pnpm smoke:pipeline` successfully in 152924 ms with all 41 unique passing records; Coding S17 post-merge completed once in 5769 ms. The incident did not reproduce locally. FN-9550 changes only PostgreSQL cleanup/status support and does not cross this runner or S17 execution path. The smoke report now retains a redacted start event so a future watchdog failure names the in-flight scenario, `scenario-execution` stage, and elapsed time while the 41-record census still fails closed. The file retains five real Git/PostgreSQL restart stages and valuable production coverage, so this first isolated observation is registered rather than quarantined. A second sighting requires same-change file-level quarantine under the deletion ratchet.

### 24. System Controls rebuild-tail manual-scroll preservation

- **Status:** Active first sighting — recorded 2026-10-23 by FN-9573; no quarantine.
- **File:** `packages/dashboard/app/components/command-center/__tests__/SystemControlsArea.test.tsx`
- **Exact test:** `SystemControlsArea layout integration > keeps manually scrolled rebuild output in place while SSE lines grow`
- **Observed tree/SHA:** Full Suite run [39925899487](https://github.com/Runfusion/Fusion/actions/runs/39925899487), shard-1 job `120322070883`, `3bba3080bc9ca08bb1986a97c8aa38cac25bb7a4`.
- **Observed frequency:** One hosted dashboard backfill-1 sighting; the focused file and exact historical backfill workload passed in a clean detached worktree at the reported SHA.

The hosted job exposes only a generic process-failure annotation; GitHub restricts the downloadable log, so its expected/received scroll values are unavailable. FN-9573 reran the subject file first and then `pnpm --filter @fusion/dashboard run test:quality:app:backfill-1` at the reported SHA; both passed. The focused check proves the reachable ordering: an SSE line, synchronous manual unpin at scroll position 100, geometry growth, a second SSE line that retains 100, then a near-bottom re-pin and a third line that follows the new 700-pixel bottom. The equivalent server-log path passes too.

Production tracing found separate synchronous rebuild and server-log follow refs, with their respective line-effects as the only auto-follow writers. Job hydration, adoption, reconnect reconciliation, duplicate suppression, cap handling, and terminal handling do not reset an ordinary manually unpinned line tail. No product or fixture defect was reproduced, no timeout/retry/skip/assertion weakening was made, and FN-9570's engine MCP ledger-only files do not overlap this dashboard surface. This high-value multi-case file remains active rather than quarantined. A second sighting requires a same-change file-level quarantine in `scripts/lib/test-quarantine.json` and `quarantinedDashboardTests` under the deletion ratchet.

### 25. Worktree-pool idle scan asserts a listTasks call shape that depends on file order

- **Status:** Active first sighting — recorded 2026-12-01 by RUFU-1298; no quarantine.
- **File:** `packages/engine/src/__tests__/worktree-pool.test.ts`
- **Exact test:** `scanIdleWorktrees > correctly identifies idle vs active worktrees`
- **Observed tree/SHA:** local `main@5e9bf8f95d`, `pnpm --filter @fusion/engine exec vitest run src/__tests__/worktree-pool.test.ts --silent=passed-only --reporter=dot` → `1 failed | 20 passed (21)`, assertion `expected "vi.fn()" to be called with arguments: [ { slim: true, …(2) } ]`.
- **Observed frequency:** Deterministic in the full-file run, absent when the case is selected alone (`-t "correctly identifies idle vs active worktrees"` → green), so the failure depends on a sibling test's shared store mock state rather than on timing or parallelism.

Attributed to the file's own shared `createMockStore`/`execSync` harness, not to product code: the same run
was reproduced byte-identically with `packages/engine/src/worktree/worktree-pool.ts` reverted to its
committed content (`1 failed | 20 passed (21)`, same assertion), so the RUFU-1298 batched-selection-read
change neither caused nor widened it. Quarantine is file-level and would evict 20 passing tests including
the branch-reclaim coverage this file is the only owner of, so the sighting is recorded, not quarantined.
A second sighting is an ordinary on-sight quarantine under AGENTS.md.

### 26. RUFU-076 runtime pause gate — order-dependent I1 failure in a multi-file engine batch

<!--
FNXC:TestFlakeRegister 2026-12-10-10:25 (RUFU-1140):
RUFU-564 (0017a0738d) appended this first sighting as a trailing `## Entry:` and raised the stated count to 9
in the same commit, but the active-count parser only reads `### N.` records inside the Active observation
records section — so the stated count and the parsed count disagreed and the register guard
(scripts/__tests__/observed-flake-register.test.mjs) went red on main. The entry moves into the active
section as record 26 unchanged in content, which is what makes the stated count true; the pinned inventory in
the guard test gains its element in this same commit, per that file's own append-last rule.
-->

- **Status:** Active first sighting — recorded 2026-11-22 by RUFU-564; no quarantine.
- **File:** `packages/engine/src/__tests__/in-process-runtime-076-pause-gate.test.ts`
- **Exact case:** `RUFU-076 runtime pause-gate seam (InProcessRuntime lifecycle) > I1: a project that starts paused stays git-silent across many maintenance windows`
- **Observed tree/SHA:** `fusion/rufu-564` at `f18dc5cc08` (+ uncommitted RUFU-564 worktree edits restoring the archive subsystem), observed 2026-11-22 ~02:30 UTC, inside a 6-file batch (`reconcile-archived-into-done`, `ghost-bug-archive-visibility`, `archived-lane-branch-reclaim`, `archived-review-failure-merge-wedge`, `worktree-reclaim-placement.real-git`, this file). The other 4 tests in the file passed in the same run.
- **Observed symptom:** `I1` fails its "stays git-silent" assertion once, and never again: the identical 6-file invocation reran green three times in a row immediately afterwards, and the file passes when run alone and in a 2-file batch with `ghost-bug-archive-visibility` twice each.
- **Provenance proof that RUFU-564 did not cause it:** the only RUFU-564 source reachable from this case is the `task:moved` listener in `packages/engine/src/runtimes/in-process-runtime.ts`, whose new branch is entered only when the move's resolved archive lane (or the legacy `archived` id) is the destination. `I1` moves no task into any lane — it asserts that a paused project issues zero git calls — and the assertion that fails is a call-count claim about git, not about lanes or sessions.
- **Why recorded rather than quarantined:** quarantine in this package is file-level and would evict the four sibling cases that pin the pause/unpause timer re-arm, the global-pause mirror, and `stop()` idempotency — the whole seam RUFU-076 exists to protect — over a single non-reproducing observation. No timeout was widened, no retry added, no assertion relaxed or deleted, and no `.skip` was added.
- **What a second sighting should do:** capture the batch composition and worker count, then reproduce with `--no-file-parallelism` to separate shared-temp-directory/state leakage from a real timer race in `InProcessRuntime`'s maintenance-window scheduling; only then decide between a file-level quarantine entry in `scripts/lib/test-quarantine.json` plus its matching vitest `exclude`, and a product fix.

### Common shape and investigated result

FN-9125 established that former entry 3 was not PostgreSQL-suite-adjacent: `plugin-runner.test.ts` used an in-memory mocked TaskStore and had no PostgreSQL/harness import. FN-9135 did not identify a root cause, but FN-9141's completed shuffled worker-reuse campaign reproduced and structurally fixed the logger mock-history fixture defect; the suite and its renamed-complete-lane dispatch coverage remain active. Entries 2 and 13 remain active, unreproduced PostgreSQL observations; entry 7 was closed on 2026-08-23 when the whole file was quarantined on a second sighting of a different test; entry 14 was closed on 2026-09-09 after deterministic diagnosis showed its assertions encoded FN-217-removed lifecycle behavior (see the archived record below). FN-9146 completed the later A×4/B×3/C×3 campaign without the entry 2 or entry 13 exact identities failing. Entry 1 reproduced under FN-9126 and again under FN-9146's A02–A04 lanes, then FN-9131 attributed the mechanism (harness demand scales with fan-out against a fixed cluster supply; the first test in a file eats the 15s budget) and shipped the structural queueing-admission fix, closing the record on 2026-09-12. The golden-template/advisory-lock lifecycle and schema-applier's inline baseline path are concrete architecture facts, not a demonstrated cause of these assertions. Core policy forbids inline PG quarantine: FN-9146's retained evidence for entries 2 and 13 is durable, but FN-9146 was archived on 2026-09-03 without a named successor, so those records are presently unowned; the next sighting follows normal escalation from an unowned state. entry 7 was closed on 2026-08-23 (see above). No source or fan-out change is justified before a diagnostic names a causal lifecycle seam. Entry 13 is a further unreproduced instance of that same 15s setup-hook mode, narrowed to the capped four-fork gate lane on a cold cluster. Entry 6 instead records a merge-gate eviction after a loaded-lane setup-hook timeout; `FNXC:PgTestTemplateDb 2026-07-19-17:20` and `FNXC:PgTestWorkerCap 2026-07-18-18:00` are already-landed mitigations for that mode, not new diagnoses to re-open. The Planning Mode entries are separate frontend timing observations.



### CLI dispatcher cold-import timeout (first sighting)

- **Status:** Active first sighting; retain the other 75 passing routing cases. A second sighting requires file-level quarantine, not a timeout increase.
- **File:** `packages/cli/src/__tests__/bin.test.ts`
- **Exact test:** `bin command routing and fallbacks > launches dashboard when no args are provided`
- **Observed tree/SHA:** `0981a5aff21a1cef6f9b551c28af7b624ea34156` plus local uncommitted dispatcher-reuse refactor, observed 2026-10-18 UTC.
- **Reproduction:** `pnpm --filter @runfusion/fusion exec vitest run src/__tests__/bin.test.ts --silent=passed-only --reporter=verbose`; one 15,007ms timeout, 75 passes, 22.53s file duration, 14.89s aggregate transform time.
- **Evidence:** local `/tmp/kb-bin-after.log` (failure), `/tmp/kb-bin-after2.log` (diagnostic re-run: 76/76 passed in 10.03s). These logs are ephemeral, not CI artifacts.
- **Investigation:** This is the first generic-command invocation, which dynamically loads the command barrel and its transitive graph. Cold transformation overhead is suspected, not proven; collect import/CPU timing if it recurs. No timeout, retry configuration, assertion, or exclusion changed. The entrypoint-reuse refactor removes repeated module loading, not the initial command graph import.

<!--
FNXC:CliColdImportTimeout 2026-12-03-00:34 (RUFU-595):
Recurrence of the SAME mechanism at a second CLI file, recorded here rather than as a new entry because this
record already names the mechanism and asked for timing data "if it recurs". It also carries a pre-existence
proof, which is what makes it evidence for the next reader instead of an accusation against RUFU-595: the card
added ~150 lines to `commands/project.ts` and then watched this case go red, which is exactly the situation
where confidence is worthless and a revert experiment is cheap.
-->

- **Recurrence (2026-12-03, RUFU-595, first sighting of THIS identity):**
  - **File:** `packages/cli/src/commands/__tests__/project.test.ts`
  - **Exact test:** `project commands > exports all project command functions`
  - **Observed tree/SHA:** RUFU-595 worktree at `d73cbf721da384c6f84937c9745d6319bd776b69`.
  - **Reproduction:** `pnpm --filter @runfusion/fusion exec vitest run src/commands/__tests__/project.test.ts -t "exports all project command functions" --silent=passed-only --reporter=dot` → red 3 of 3 solo invocations (`Test timed out in 5000ms`), and red 1/36 in the unfiltered whole-file run. Same command with `--testTimeout=30000` → 36/36 green, the case measured at **4,896 ms** against the 5,000 ms budget (run duration 5.46 s, aggregate transform 3.64 s).
  - **Pre-existence proof:** with `packages/cli/src/commands/project.ts` restored to its pre-RUFU-595 parent (`git checkout 660e14218a^ -- …`) in the same checkout, the identical case timed out at **5,007 ms**. The card's change is not the cause; the import cost was already ~4.9 s and the card's ~150 lines moved it inside the noise band of a loaded host (observed under `CPUQuota=1200%`, `weight=10`, load average ≈ 10 on 24 cores).
  - **Disposition:** recorded, not quarantined — the file holds 35 other passing cases and quarantine is file-level. No timeout widened, no retry added, no assertion relaxed, no `.skip` added. This card did edit `project.test.ts` elsewhere, but not this case: its hunks in that file land at `:24`, `:76`, `:130`, `:255`, `:263`, `:348` and `:356`, while the failing case sits at `:178` with its body and its dynamic import unedited (zero matching lines in the card's diff of the file). A second sighting of THIS identity is an ordinary file-level quarantine.
  - **What a fix would look like:** this is the same cold-transform cost the record above suspects; both sightings are the FIRST generic command module an isolated CLI test file imports, so any repair belongs at the shared seam (warm the command graph in a setup file, or split the module the test imports) rather than in either test file.

<!--
FNXC:CliColdImportTimeout 2026-12-15-21:05 (RUFU-1488):
Second sighting of this identity, dispositioned by the second-sighting rule: quarantine landed on
sight, then the register's own prescribed shared-seam repair was proven and the quarantine lifted
in lockstep as a rescue. Append-only record: the RUFU-595 lines above are untouched.
-->

- **Second sighting + disposition (2026-12-15, RUFU-1488):**
  - **File:** `packages/cli/src/commands/__tests__/project.test.ts`
  - **Exact test:** `project commands > exports all project command functions`
  - **Observed tree/SHA:** second sighting 2026-12-15T19:02Z on the RUFU-571 worktree (`fusion/rufu-571`, clean tree); executor baseline RUFU-1488 worktree at `598fe2b675289862c17808e6b3c27769182674e0`.
  - **Reproduction:** the record above's repro command was re-run at the executor baseline under `CPUQuota=1200%`: RED, `Test timed out in 5000ms`, 1 failed | 38 skipped, run duration 7.1 s. The recorded second sighting measured red 3/3 isolated and 7688 ms under `--testTimeout=120000`; the control file `backup-lock-retry.test.ts` in the same tree showed the same timeout shape on three tests, marking the mechanism as host cold-import slowness, not a branch regression.
  - **Disposition:** quarantined on sight in lockstep (commit `2bf704373e`: ledger row + `quarantinedCliTests` exclude, 14-day deletion clock from 2026-12-15), then RESCUED before the deadline via the repair this block prescribed at :468: mechanism A, a CLI-local Vitest setup module `packages/cli/src/__test-utils__/warm-command-graph.ts` wired into `packages/cli/vitest.config.ts` `setupFiles` after the core setup file, importing `../commands/project.js` so the command-graph transform is paid during setup instead of inside the first test's budget. Measured post-warm at the same loaded conditions: the case passes in **183 ms** at the default 5000 ms budget (setup 6.41 s absorbs the warm import; transform 4.48 s pre-paid), three consecutive green repro runs, whole-file run green, control file green. Both rescue conditions hold: (a) the test catches real regressions — it asserts the complete export surface of the command module, so a removed or renamed `runProject*` export turns it red; (b) root-cause fix — the shared-seam warm removes the cold-import cost rather than hiding it. Ledger row and exclude were removed in lockstep; `project.test.ts` itself was never edited; no timeout widened, no retry added, no assertion relaxed, no `.skip`. Precedent: the RUFU-956 rescue lifted both halves the same way.

## Merge-gate eviction records

### 6. Sync workflow IR default canary setup hook

- **Status:** Merge-gate eviction 2026-08-16 by FN-8928.

- **File:** `packages/core/src/__tests__/postgres/sync-workflow-ir-is-always-default.pg.test.ts`
- **Exact test:** `resolveTaskWorkflowIrSync ignores a task's real workflow (PostgreSQL)` suite `beforeAll` setup hook.
- **Observed tree/SHA:** FN-8912 evidence; local confirmation tree `51437558ac352dad3481e0dbe9622fa51af4c599`.
- **Observed frequency:** 1 observed merge-gate sighting in FN-8912; not reproduced locally. This is an **evicted merge-gate canary**, not a first-sighting register exception.

| run | result |
|---|---|
| FN-8912 loaded `pnpm test:gate` | **setup hook timed out** at the inherited 15s budget; direct scoped rerun passed |
| shape A: capped `test:pg-gate` ×5 | 3 files / 13 tests passed each run |
| shape B: isolated target ×3 | 1 file / 3 tests passed each run |
| shape C: uncapped default-config PostgreSQL directory ×5 | 153 files / 1263 passed plus 1 skipped each run |

FN-8928 evicted the file from the blocking gate under the AGENTS.md gate rule; default-core discovery preserves its regression coverage. Shape C was clean, so no quarantine escalation was required. A later non-blocking-core failure is an ordinary on-sight quarantine decision. `FNXC:PgTestTemplateDb 2026-07-19-17:20` (run-shared golden template) and `FNXC:PgTestWorkerCap 2026-07-18-18:00` (four-fork PG-gate cap) are already-landed mitigations for this same 15s setup-hook timeout mode.

## Policy and escalation

Quarantine is file-level, while the first-sighting exception preserves coverage in files retaining 6 / 75 / 80 passing tests. Under that exception, recording preserves valuable coverage. A **second sighting** of a registered test is an on-sight quarantine: add it to `scripts/lib/test-quarantine.json` and the matching Vitest `exclude` in one lockstep commit; this register entry is then evidence for the ledger `reason`.

Merge-gate eviction records follow a separate branch: the gate can no longer be reddened by that file, while the non-blocking suite retains coverage. A further failure there is an ordinary on-sight quarantine. For PostgreSQL files, quarantine is legitimate only once the file is also gone from the blocking `test:pg-gate` script, because a ledger row naming a file the blocking lane still runs is itself a gate-policy violation; that lane decision is what makes it an owner decision escalated as its own task rather than an inline edit. Records dated before 2026-09-08 phrase the same rule as "`quarantinedCoreTests` remains empty" — that named core-config array was removed by the 2026-09-06 deletion ratchet (`82c635384d`), so read those passages as the rule above, not a live identifier.

Capture **full runner output** before recording or quarantining a failure—for example, tee it to a file. Never pipe a dot reporter through `tail`: the summary survives while the `FAIL` identity lines needed for a quarantine entry are exactly what gets truncated.

Record a parametrised case by its **source template**, never by the name the runner prints. The drift guard (`scripts/__tests__/observed-flake-register.test.mjs`) matches each `>`-separated segment of `Exact test` as a literal substring of the subject file, so `on $viewport`, `with $label`, and `at node %s` are what match, and a runner-rendered `on 'mobile'` never appears in the source and reddens the guard. Name the observed row in prose after the closing backtick, as record 14 already does (its observed case is stated as `%s` = `merge`), so the entry still says which concrete case was seen. The matcher stays literal on purpose: a template keeps matching after its concrete case row is renamed or deleted, which is precisely the drift this guard exists to catch, so loosening it would trade the guard's whole signal for one convenient form. RUFU-1091 restated the PlanningModeModal `'reconnect'` record from the rendered form after it had been recorded from runner output.

<!--
FNXC:TestFlakeRegister 2026-11-27-19:03:
RUFU-1091. The PlanningModeModal 'reconnect' record had been written from the vitest-rendered `it.each` case
name (`keeps 'reconnect' ... on 'mobile'`), which is not text in the subject file, so the drift guard sat red on
main for a documentation-form reason and reported no signal at all. The convention above is the rule the record
now follows: the register carries the source template (`$recovery`, `$viewport`, `%s`) and the observed row is
named in prose, because the guard's literal-substring matcher is what detects a renamed or deleted case row and
must not be relaxed to accommodate a rendered name.
-->

Source: [Runfusion/Fusion issue #2862](https://github.com/Runfusion/Fusion/issues/2862).



## Archive — closed records

Archived records are historical evidence only and never authorize a quarantine decision.

<!--
FNXC:DesktopTestQuarantine 2026-09-24-07:48:
FN-9383 received three artifact-backed second sightings for the updater setup pair. The complete
native suite must be quarantined through the dated ledger and literal Vitest exclusion in the same
commit, preserving its assertions for a root-cause rescue instead of adding tolerance or retries.
-->
<!--
FNXC:TestFlakeRegister 2026-09-29-07:58:
FN-9419 quarantines entry 17 after its second identical terminal graph-gate assertion failure.
The archived evidence must retain both runs and the unchanged strict assertion so rescue requires a root-cause fix rather than tolerance.

FNXC:SkillsGetFlakeRegister 2026-09-29-17:01:
FN-9425 closes entry 19 after a second independent timeout-shaped Full Suite sighting. Preserve both
runs and six passing siblings while the 14-day CLI quarantine excludes routine discovery but keeps
explicit-file diagnostics runnable; timeout, retry, and assertion appeasement remain prohibited.
-->
### 19. Built skills-get global flag completion

- **Status:** Closed — quarantined 2026-09-29 by FN-9425 after the second sighting triggered the deletion ratchet; deletion deadline 2026-10-13.
- **File:** `packages/cli/src/commands/__tests__/skills-get.test.ts`
- **Exact test:** `fn skills get > preserves global flag precedence and validation for built guide requests`
- **First-sighting tree/SHA:** `7d5e1dccca` (FN-9421).
- **Observed frequency:** 2 timeout-shaped sightings, Full Suite push shard 3 only.

Push Full Suite run [36562243319](https://github.com/Runfusion/Fusion/actions/runs/36562243319), shard 3 timing artifact `test-timings-shard-3` (`packages/cli/.timings/timings-shard3-0.json`; artifact id `11031020537`), reported `STACK_TRACE_ERROR` at `skills-get.test.ts:91` after 5228.5 ms. The six sibling cases in the file passed, including the FN-9395-owned guide/version case. The immediately preceding push run [36541404695](https://github.com/Runfusion/Fusion/actions/runs/36541404695) at `3d051dbfab` passed this exact case in 4247 ms.

Push Full Suite run [36580840868](https://github.com/Runfusion/Fusion/actions/runs/36580840868) repeated the exact case after 5914.7 ms. Its failed-set delta against run 36562243319 was 0 newly failed / 0 fixed / 188 still failing, so recurrence across independent main pushes is flake evidence rather than a product regression tied to FN-9423's register-only diff.

FN-9423 rebuilt the CLI and ran the exact file through the built `bin.mjs` entry point successfully. It exercised the version, help, and duplicate-project built-child requests without changing the five-second test budget, adding retries, weakening assertions, or changing guide behavior. FN-9425 quarantined the whole file through the dated ledger and static CLI list; direct naming still runs the file for diagnosis. No engine-core merge-gate allow-list changed. Rescue before 2026-10-13 requires evidence that the test catches a real regression and a root-cause fix; it must not widen the timeout, add retries, force process termination, or weaken output or exit assertions.

### 17. Terminal graph-gate activity outbox contract

- **Status:** Closed — quarantined 2026-09-29 by FN-9419 after the second sighting triggered the deletion ratchet; deletion deadline 2026-10-13.
- **File:** `packages/engine/src/__tests__/agent-activity-writers.pg.test.ts` <!-- FNXC:PgTestNamingContract 2026-11-23-06:25 (RUFU-869): repointed, not rewritten. This case always lived in the file's pgDescribe block, and RUFU-869 split that block into its own PostgreSQL-named file, so the pointer had to follow the code. The record's subject, sightings, and Closed status are unchanged; the File: line names where a future sighting would be reproduced, and it now names the only file that still holds the case. The database-free half of the old combined file stayed at the plain name and never contained this test. -->
- **Exact test:** `engine agent activity durable writer > persists a terminal graph gate through the production TaskStore outbox facade`
- **Observed tree/SHA:** `c76cb158f4` (FN-9388).
- **Observed frequency:** 2 sightings, Full Suite push shard 1 only.

Push Full Suite run [36034454035](https://github.com/Runfusion/Fusion/actions/runs/36034454035), shard 1 artifact `test-timings-shard-1` (`packages/engine/.timings/timings-shard1-1.json`), reported this exact test at line 381: `events[0]` was shown as `{ seq: '2', …(11) }` and did not match the unchanged `workflow:gate-passed` contract. The CI run's full runner output and timing JSON remain in that GitHub Actions run; the incident task document records the inspected command output and planner evidence.

No product race was established. The terminal writer appends exactly one event after the persisted terminal result; `appendAgentActivityEvent` serializes each project-wide counter allocation and stores the type in the same transaction; and `queryAgentActivityEvents` filters by project, task, and `type: "workflow:gate-passed"` before mapping its returned row. Sequence `2` is therefore valid evidence of an earlier event in the same project, not event identity and not a path by which a non-gate row can pass the type filter. The current shard planner still assigns `@fusion/engine --shard=1/2` to Full Suite shard 1, with the runner defaults resolving to 12 workers and concurrency 2.

| control | result |
|---|---|
| exact `c76cb158f4`, full file | passed, 11/11 in 10.9s |
| exact `c76cb158f4`, exact test | passed, 1 passed / 10 skipped |
| push run 35974858442, instance 3 | passed; exact full name absent from the shard failed set |
| push run 35991562171, instance 4 | passed |
| current targeted file | passed, 11/11 |

Push Full Suite run [36533908544](https://github.com/Runfusion/Fusion/actions/runs/36533908544), SHA `3471d08566` (FN-9406), repeated the exact terminal graph-gate assertion after 195 seconds while ten sibling cases passed. This was the same assertion as the first sighting, so FN-9419 quarantined the file through the dated ledger and direct `engine-default` exclusion.

The strict production TaskStore outbox path remains untouched: `events.length === 1` and the `toMatchObject({ type: "workflow:gate-passed", ... })` contract are unchanged. No timeout, retry, skip, or assertion weakening was introduced. Rescue requires evidence that the test catches a real regression plus a root-cause fix before the 2026-10-13 deletion deadline.

- **Disposition 2026-11-23 (RUFU-869):** both sightings above were observed in `packages/engine/src/__tests__/agent-activity-writers.test.ts`, the file that then carried the database-free suite and this `pgDescribe` case under one plain name. RUFU-869 split that file: this whole PostgreSQL suite moved byte-identically into `packages/engine/src/__tests__/agent-activity-writers.pg.test.ts`, and the plain-named file keeps only its 6 database-free cases. The subject, both run ids, the `Exact test:` line and the Closed status above are unchanged, and the `File:` line names the file that holds the case today. <!-- FNXC:PgTestNamingContract 2026-11-23-04:35 (RUFU-869): this entry keeps the pre-split path literal because scripts/__tests__/observed-flake-register.test.mjs pins it as the archived entry's evidence, and the repointed File: line no longer contains it - the .pg stem is inserted before .test.ts, so the suffixed path is not a superstring. The literal is retained by restating the disposition, never by deleting the observation or renaming the suite: quarantine keys on the whole file, so a plain name carrying a PostgreSQL hook is exactly what made a connection failure read as an assertion flake against 6 healthy database-free cases. -->

### 16. Native updater setup mock lifecycle

- **Status:** Closed — quarantined 2026-09-24 by FN-9383 after three artifact-backed second sightings; deletion deadline 2026-10-08.
- **File:** `packages/desktop/src/__tests__/native.test.ts`
- **Exact tests:** `native integrations > setupAutoUpdater > registers updater listeners and checks for updates`; `native integrations > setupAutoUpdater > sets updater download and install flags`.
- **First-sighting tree/SHA:** GitHub Actions Full Suite push run [35920595803](https://github.com/Runfusion/Fusion/actions/runs/35920595803), `2ed9b65c116cf85e19f2428832a335fc56b0fa09`.
- **First-sighting artifact provenance:** complete, unexpired `test-timings-shard-4` artifact `10777232469`, created `2026-09-23T21:18:59Z`; normalized Vitest reporter records identify both exact names.
- **Local reproduction at first sighting:** `pnpm --filter @fusion/desktop exec vitest run src/__tests__/native.test.ts --silent=passed-only --reporter=dot` passed, including both subjects.
- **Repeated Full Suite evidence:** QA downloaded the completed `test-timings-shard-4` artifacts for push runs [35959852349](https://github.com/Runfusion/Fusion/actions/runs/35959852349) (`70f6fc2d43fb68da91f20f890f8f024a381a20aa`, artifact `10791528512`), [35965109937](https://github.com/Runfusion/Fusion/actions/runs/35965109937) (`ee71b2a82f7bede2d906c15e1ad28e32299f4181`, artifact `10794177333`), and [35965648898](https://github.com/Runfusion/Fusion/actions/runs/35965648898) (`d05dd7e8b4d18d47c9de74438d74b8b521cb058e`, artifact `10794277474`). Each artifact records both exact tests as failed.
- **Failure modes:** the listener case timed out at `native.test.ts:326` with `expected "vi.fn()" to be called 1 times, but got 2 times`; the flags case reported `STACK_TRACE_ERROR` from the Vitest runner.
- **Disposition:** FN-9383 quarantined the complete file through `scripts/lib/test-quarantine.json` and a matching literal desktop Vitest exclusion. No timeout, retry, skip, assertion, or updater implementation changed. Rescue requires evidence that the tests catch a real regression plus a root-cause fix before the 2026-10-08 deletion deadline.

### 14. Merge-node paused-abort retry sequence

- **Status:** Closed 2026-09-09 by FN-9283 — deleted after the deterministic stale-lifecycle-assertion diagnosis.
- **File:** `packages/engine/src/__tests__/reliability-interactions/merge-node-paused-abort-retryable.test.ts`
- **Exact test:** `merge-node paused-abort retry classification (FN-6735) > re-enqueues benign paused merge graph failure at node %s without operator-action failure` (parameterized `it.each`; the observed case was `%s` = `merge`, plus 12 sibling sequence failures).
- **Observed tree/SHA:** first sighting `f3e1e7d1f`; second sighting during FN-249 verification after `2ab621ac6`.
- **Observed frequency:** Two file-sequence failures; the selected exact subject passed in isolation after each.

| run | result |
|---|---|
| first file as `engine-reliability` | **13 failed / 44 passed**; paused-abort retry and implementation-incomplete sibling assertions missed their expected recovery writes |
| first selected exact subject alone | passed (exit 0) |
| second file as `engine-reliability` | **13 failed / 44 passed** with the same recovery-write misses |
| second selected exact subject alone | passed (exit 0) |

The failure remains sequence-only evidence, not an attribution to FN-249: its changed user-cancellation path is not enabled by this fixture, and the selected pre-existing engine-abort subject passes in isolation. Per the mandatory deletion ratchet, the second sighting is quarantined in `scripts/lib/test-quarantine.json` and the matching `engine-reliability` exclude; no timeout, retry, or assertion was changed. Rescue requires a root-cause fix that proves the file's recovery coverage is stable.


**Closed by deletion 2026-09-09 (FN-9283):** The required whole-file `engine-reliability` reproduction still produced **13 failed / 44 passed**, but the same current failed cases also failed when selected with `-t`. A temporary unique-task-id probe retained the same 13 failures, ruling out the suspected task-id-keyed process-state channel. The failure is deterministic stale coverage after FN-217: `route-graph-failure-to-execution-resume.ts` now refuses automatic review-to-WIP moves, and `handle-graph-failure.ts` preserves failed in-review merge parks. Rescuing the file would reintroduce forbidden lifecycle authority or weaken/delete assertions, so FN-9283 selected the deletion decision rule's forbidden-repair clause.

The recorded failing shape was always the single whole-file `engine-reliability` run; the four-file command was only a derived neighbour probe and was never an observed reproduction. Deletion loses the file's direct FN-6735 matrix coverage for merge-seam node aliases, auto-merge pause-abort retry, manual-hold stale clearing, implementation-incomplete resume, and preserved active-worktree registration. The source-tree grep found no surviving test file that references FN-6735. Follow-up task **FN-9297 — Restore merge pause-abort recovery coverage** delivered the mandatory deterministic successor: the restored coverage now lives in `packages/engine/src/__tests__/merge-pause-abort-recovery.test.ts` as narrow unit coverage over `is-retryable-benign-merge-pause-abort.ts` and `graph-failure-pure.ts`, including pause-abort retry, manual hold, implementation-incomplete routing, and active-worktree registration.

| FN-9283 verification | result |
|---|---|
| whole file, engine-reliability | **13 failed / 44 passed** |
| three selected current failures with `-t` | each failed in isolation |
| unique-task-id whole-file diagnostic | **13 failed / 44 passed** |
| four-file derived neighbour probe | subject 13 failed; unrelated sibling baseline failures also present |

### 3. Plugin runner complete-lane lifecycle hook

- **Status:** Closed 2026-08-17 by FN-9141 — rescued (fixture defect).

- **File:** `packages/engine/src/__tests__/plugin-runner.test.ts`
- **Historical exact test:** `PluginRunner > task lifecycle hooks > should invoke onTaskCompleted when the complete lane is RENAMED`
- **Observed tree/SHA:** PR [#2799](https://github.com/Runfusion/Fusion/pull/2799) merged-with-main.

| run | result |
|---|---|
| full engine suite on #2799 merged-with-main (1st) | **8 failed** (7 in this file + 1 inherited) |
| full engine suite, same tree (2nd) | 1 failed (the inherited one only) |
| file alone | 80 passed |
| full engine suite on `origin/main` ×2 | clean |

Seven tests failed in `plugin-runner.test.ts`, but only this one identity survived capture: `--reporter=dot | tail -3` truncated the `FAIL` lines and retained only the summary.

**Quarantined 2026-08-16 (FN-9125):** Source inspection proved this unit file uses a local mocked TaskStore and has no PostgreSQL or harness import, so it does not belong to the database cluster. Three current full-engine lanes did not reproduce it, but the historical loaded failure lacks enough identities for a structural repair. The deletion-ratchet ledger and engine-default exclude were added together; assertions and timeouts are unchanged.

| verification | result |
|---|---|
| full engine ×3, 6 threads | subject passed; 35–36 unrelated baseline-red files remained |
| targeted plugin-runner | covered by subsequent quarantine-ledger verification |

**Retained after investigation 2026-08-17 (FN-9135):** FN-9135 temporarily lifted the paired default-lane exclusion and captured full verbose output for two runs each at 2, 6, and 8 workers. The subject passed every run and the 82-test isolated control; the loaded lane's unrelated baseline-red files did not identify a product or harness cause. The fixed microtask flush, duplicate helper, registry singleton, and hook timeout were investigated, but no root-cause defect or qualifying rescue was demonstrated. The test file, ledger row, and default-lane exclusion therefore remain together until the 2026-08-30 ratchet deadline, preserving plugin loading/contribution/runtime/hot-reload coverage and the remaining `onTaskCompleted` lifecycle-dispatch coverage.

| FN-9135 loaded reproduction | subject result | whole-lane result |
|---|---|---|
| 6 workers, run 1 (247.08s) | pass | 40 failed / 794 passed files; unrelated baseline-red |
| 8 workers, run 1 (197.47s) | pass | 40 failed / 794 passed files; unrelated baseline-red |
| 2 workers, run 1 (577.55s) | pass | 39 failed / 795 passed files; unrelated baseline-red |
| 6 workers, run 2 (230.06s) | pass | 39 failed / 795 passed files; unrelated baseline-red |
| 8 workers, run 2 (188.61s) | pass | 39 failed / 795 passed files; unrelated baseline-red |
| 2 workers, run 2 (590.97s) | pass | 39 failed / 795 passed files; unrelated baseline-red |

**Rescued 2026-08-17 (FN-9141):** FN-9141 completed the terminal new-strategy campaign with shuffled files/tests, worker reuse without per-file isolation, and a temporary byte-for-byte repeated subject. The completed two-worker lane reproduced a named test-fixture defect: a neighbouring worker-reused file can call `vi.clearAllMocks()` after `PluginRunner` has initialized, erasing `createLogger.mock.results` before the hot-reload warning assertion reads it. The assertion already catches the real `stopPlugin` rejection/warning contract; the repair keeps its logger instance in a hoisted stable reference and explicitly proves cleanup cannot erase that reference. The ledger row and default-lane exclusion remain removed together. No timeout, retry, assertion weakening, skip, polling, or permanent worker-policy change was used.

| FN-9141 new-strategy reproduction | seed | workers | isolation | duration | subject result | whole-lane result |
|---|---:|---:|---:|---:|---|---|
| shuffled, worker-reuse loaded engine-default | 914141 | 2 | disabled / worker reuse | 900.1s (campaign bound) | 82 passed | terminated before summary; unrelated `project-engine` timeouts after subject completed |
| shuffled, repeated-subject loaded engine-default | 914142 | 8 | enabled; temporary byte-for-byte subject repeat | 222.66s | original 82 passed; repeat 82 passed | complete: 48 failed / 787 passed / 1 skipped files; 117 failed / 11230 passed / 14 skipped / 1 todo tests; no subject failure |
| shuffled, worker-reuse, repeated-subject loaded engine-default | 914143 | 2 | disabled / worker reuse; temporary byte-for-byte subject repeat | 1548.60s | reproduced one hot-reload warning fixture failure; repeat passed | complete: 224 failed / 611 passed / 1 skipped files; 1801 failed / 9534 passed / 26 skipped / 1 todo tests; unrelated loaded failures also present |

The rescue retains plugin loading, contribution accessor, runtime compatibility, hot-reload, and lifecycle-hook assertions, including the renamed-complete-lane `onTaskCompleted` dispatch that would have been uniquely lost under deletion. The direct regression now covers the worker-reused cleanup sequence that caused the reproduced warning assertion failure.

### 4. Planning Mode direct task handoff

- **Status:** Closed 2026-08-10 by FN-8936 — superseded.

- **File:** `packages/dashboard/app/components/__tests__/PlanningModeModal.planning-flow.test.tsx`
- **Exact test:** `PlanningModeModal sequential flow > creates the task directly and offers task and session-list handoffs`
- **Observed tree/SHA:** `4e21f53996` (FN-8757 worktree)
- **Observed frequency:** first observation in the targeted file run.

| run | result |
|---|---|
| targeted file run | **1 failed** / 56 passed; `mockCreateTaskFromPlanning` was not called and jsdom reported unimplemented `window.scrollTo()` |
| isolated exact test | passed |

The failure is unrelated to the mobile question footer: it exercises the completed-plan Proceed handoff, while FN-8757 changes only the active-question footer. The file retains substantial coverage, so this first sighting is recorded rather than quarantined; a second sighting requires the normal file-level quarantine.

**Superseded 2026-08-10 (FN-8936):** The second sighting moved the file to the deletion-ratchet ledger. Investigation classified the direct handoff as a detached test-node hydration race, not a product create-state race; the suite was rescued by settling hydration and re-querying the live Proceed action before every previously unsafe direct click. The ledger and Vitest exclusion were removed together after exact and loaded-file proof, without timeout/retry/assertion appeasement.

### 5. Planning Mode mobile plan-tab selection

- **Status:** Closed 2026-08-10 by FN-8936 — suite re-admitted.

- **File:** `packages/dashboard/app/components/__tests__/PlanningModeModal.planning-flow.test.tsx`
- **Exact test:** `PlanningModeModal sequential flow > uses full-view Questions and Plan preview tabs on mobile`
- **Observed tree/SHA:** `main` at `4ff41a723c` with the Planning Mode task-creation fix uncommitted.
- **Observed frequency:** first observation in a targeted three-file dashboard run.

| run | result |
|---|---|
| targeted three-file dashboard run | **1 failed** / 198 passed; React reported an update outside `act(...)`, and the Plan tab still had `aria-selected="false"` immediately after `fireEvent.click` |

The failure exercises the pre-existing mobile tab transition, while the task-creation fix changes the completed-plan Proceed handoff. The file retains substantial coverage, so this first sighting is recorded rather than quarantined; a second sighting requires the normal file-level quarantine.

**Suite re-admitted 2026-08-10 (FN-8936):** This first-sighting mobile observation did not receive a second failure. The shared file-level quarantine was removed only after the direct-handoff root cause was structurally fixed and the unexcluded loaded suite, including this mobile coverage, passed.

### 8. Planning Mode duplicate-response generation reconciliation

- **Status:** Closed 2026-08-16 by FN-9116 — resolved (product race).

- **File:** `packages/dashboard/app/components/__tests__/PlanningModeModal.planning-flow.test.tsx`
- **Exact test:** `PlanningModeModal sequential flow > silently reconciles duplicate-response generation conflicts on $viewport with $label`

<!-- FNXC:TestFlakeRegister 2026-08-16-10:52: Parametrized `it.each` cases are registered by their source-template title because the register validator checks raw test-file hierarchy segments. The concrete failing `'mobile'` row (`a durable next question`) and earlier contaminated `'desktop'` row remain recorded below as evidence. -->
- **Observed tree/SHA:** `main` at `8ee2ace2c1` (dashboard bare-run repair batch).
- **Observed frequency:** one clean sighting — solo standard-lane run (`node scripts/run-quality-tests.mjs`, lane `app:backfill-3`) on a quiet machine; the earlier `'desktop'`-row failure ran concurrently with a full bare vitest run and live peer-session edits to planning API files, so it is recorded as context, not as an independent clean sighting.

| run | result |
|---|---|
| solo standard lane (quiet machine) | **1 failed** (`'mobile'` row) / rest of lane passed |
| targeted file run immediately after | 58/58 passed |
| earlier busy-machine standard lane | **1 failed** (`'desktop'` row); targeted rerun 58/58 passed |

This file now carries THREE distinct register/ledger histories (entries 4 and 5 above plus this one) and one prior FN-8936 stabilization. Under the AGENTS.md repeated-quarantine rule this is a subsystem product-race smell: the duplicate-response generation reconciliation path (FN-8756 banner suppression / duplicate-generation dedup) should be investigated as a product race rather than stabilized a fourth time. Filed as a Fusion task; a second clean sighting of this exact test is an ordinary on-sight quarantine.

**Resolved 2026-08-16 (FN-9116): Product race.** `handleSubmitResponse` caught a duplicate response-generation rejection, awaited `fetchAiSession(sessionId)`, then wrote its old session snapshot after a newer writer could already own the UI. The fix captures the response load and turn epochs before the response await, so an A → B → A reload cannot let the old A response adopt the new A load epoch. Every reconciliation/fallback write drops when a newer load, response, stream event, or recovery transition owns the view.

Crucially, an accepted SSE `onError` is a turn boundary only after stale-event rejection. Its recovery captures that turn token across fetch and auto-retry awaits; a later response cannot be overwritten by an old reconnect, retry failure, or permanent error, and reconciliation from the errored turn cannot overwrite the recovery. The loading-poll error path now also claims its recovery turn *before* auto-retry: a successful retry returns early, so claiming afterward had left a held reconciliation authorized to overwrite recovery loading state.

FN-9116 adds deterministic ordering coverage for desktop and mobile rows across durable-question, result-only plan-review, generating snapshots, A → B → A reload/rejection, `onError`-before-reconciliation, `onError` recovery losing ownership to a later response, and loading-poll recovery landing before a held reconciliation. The non-duplicate actionable-error assertions remain intact and passing. Response actions now settle hydration and query the live control before dispatch, removing the detached hydration-node test seam without changing product semantics.

- **Resolved tree/SHA:** `d5f29bbdbc` (FN-9116 worktree; final documentation commit follows).

| verification | result |
|---|---|
| targeted planning-flow file ×3 | **passed** (76 tests each run) |
| shared-helper sibling suites ×1 | **passed** |
| `app:backfill-3` run 1 | **passed** (5,693 tests) |
| `app:backfill-3` run 2 | **passed** (5,693 tests) |
| `app:backfill-3` run 3 | **passed** (5,693 tests) |
| `pnpm lint`, `pnpm verify:fast`, `pnpm build` | **passed** |

The flake is structurally removed rather than stabilized: every hydration/recovery writer now has an ownership boundary before it can overwrite a newer turn. This is a published behavior fix, so FN-9116 includes a patch changeset.

### 11. Settings revision attribution reset-ordering assertion

- **Status:** Closed 2026-08-16 by FN-9129 — resolved (reset-ordering assertion).

- **File:** `packages/core/src/__tests__/settings-revision-attribution.test.ts`
- **Exact test:** `settings revision attribution > round-trips every explicit provenance variant through committed JSONB revisions`
- **Owner:** FN-9129
- **Observed tree/SHA:** retained FN-9128 logs; remediation started at `5e5422de6e57ead4f0c4a253b47b59063c1f9fe3`.
- **Observed frequency:** 5/5 retained loaded full-core runs (default, 4, 8, 12, and sampled 12 workers), not 4/5.

| run | result |
|---|---|
| FN-9128 loaded campaign | **failed 5/5**; retained `/tmp/fn-9128-core-*.log` |
| FN-9129 isolated pre-fix | **failed**; `/tmp/fn-9129-solo-1.log` |
| FN-9129 full core, 4 workers ×3 | subject passed after repair; first run had unrelated satellite-store failure, remaining two runs clean |
| FN-9129 full core, 12 workers ×1 | passed after repair; co-observed command-center cases passed |

Verbatim observed failure:

```
FAIL  src/__tests__/settings-revision-attribution.test.ts > settings revision attribution > round-trips every explicit provenance variant through committed JSONB revisions
AssertionError: expected [ { id: 'fusion-system', …(1) }, …(4) ] to deeply equal [ { kind: 'human', …(1) }, …(4) ]
```

**Resolved 2026-08-16 (FN-9129):** This was not configuration-provenance loss. A direct table dump retained in the FN-9129 `evidence` task document and `/tmp/fn-9129-instrumented.log` showed all five explicit actors physically persisted among 19 rows. The shared harness intentionally restarts identities between tests; consequently `ORDER BY sequence ASC` has duplicate values across reset boundaries, and the test's `.slice(before.length)` count window selected previous system rows. The assertion now identifies each explicit write by its test-owned `taskPrefix`, retains its immutable revision UUID, and re-reads only those IDs; regression coverage adds a post-snapshot background system write to prove it cannot enter the provenance assertion. This preserves the provenance invariant without retries, waits, quarantines, timeout changes, or a broad harness mutation.

The two command-center durable-agent activity cases observed once at 12 workers are classified as co-observed identity-reuse risk, not this subject's cause: the repaired 12-worker campaign passed them. Core PostgreSQL quarantine remains forbidden and `quarantinedCoreTests` remains empty.

### 9. Create Room picker loaded-lane state ordering

- **Status:** Closed 2026-08-16 by FN-9120 — resolved (product race).

- **File:** `packages/dashboard/app/components/__tests__/CreateRoomModal.test.tsx`
- **Exact test:** `CreateRoomModal > shows loading, empty, no-match, populated, and selected-member picker states`
- **Observed tree/SHA:** `7527d2651f` (FN-9120 baseline).
- **Observed frequency:** 2/2 loaded `dashboard-app-quality-backfill` shard-2 runs failed; a targeted rerun had passed before this investigation.

| run | result |
|---|---|
| loaded backfill shard 2 | **failed** — 1 failed / 2,134 passed; full output retained |
| loaded backfill shard 2 with picker instrumentation | **failed** — same assertion; fetch calls were exactly 1/2/3 and the member list still rendered Alpha/Beta after typing `zzz` |
| new ordering tests against unfixed component | **failed** — stale project result overwrote current roster; rejected load rendered no-agents copy |

**Resolved 2026-08-16 (FN-9120): both a timing-sensitive test assertion and a product race.** The original third phase synchronously asserted after `userEvent.type` while the loaded lane still rendered populated rows, even though its once queue had not shifted. Independently, the production effect had no cleanup or request identity, so a close/reopen, project change, or unmount could let a stale fetch write roster/loading/error state; initial `loadingAgents=false` also exposed terminal empty copy before the first effect.

The component now owns an explicit idle/loading/loaded/failed phase and fences each request with an epoch plus cleanup. A current successful reload removes selected IDs absent from its roster. The test uses controlled deferred promises in a single persistently-mounted modal, proves close/reopen/project ordering, failure and unmount fencing, duplicate-name/selection reconciliation, and desktop/mobile empty-state copy invariants without retries, sleeps, waits around the old assertion, or mock re-pinning.

### 10. Planning Mode loaded-turn affordance ownership

- **Status:** Closed 2026-08-16 by FN-9117 — resolved (product ownership race).

- **Files:** `packages/dashboard/app/components/__tests__/PlanningModeModal.planning-flow.test.tsx`, `PlanningModeModal.ui-interactions.test.tsx`
- **Exact cases:** `opens Plan preview without submitting and preserves the current mobile answer on return`; `can restart initial planning after stopping its first generation`; `can refine a stopped initial plan into the first question`; both desktop/mobile rows of `keeps five substantive choices and one Other usable on %s`; `submits an answer after deferred same-session hydration on %s`; and FN-9117's `keeps post-Stop plan review when a pre-Stop loading poll resolves on %s`.
- **Observed tree/SHA:** original reports at `9a9e591b72`; completed remediation tree `603373b93a`.

**Resolved 2026-08-16 (FN-9117): Product ownership race, not a timeout defect.** `QuestionForm` rendered from `workspaceQuestion`, while submit formerly branched on a closed-over `view`; a late hydration could therefore drop an enabled Next action. It also restored every new `initialResponse` object identity, overwriting a dirty same-question draft and disabling the mobile Next-question path. FN-9117 binds submit to the live session/question state and preserves a dirty same-question draft.

The Stop audit also confirmed the recovery-poll ownership hazard: Stop invalidates loading state then can restore the same session id for a question or summary terminal view. FN-9116's load-and-turn fence now rejects a poll started before that boundary. FN-9117 adds real-modal desktop and mobile deferred-poll coverage: fake timer time starts the 8-second poll, a deferred stale durable question resolves after Stop, and post-Stop plan review remains intact. The pre-FN-9116 source had effect-cleanup cancellation once terminal React state committed; the epoch fence closes the earlier render/cleanup interval structurally. No timeout, retry, widened wait, sleep, weakened assertion, or quarantine was used.

This completes the two Stop reports rather than deferring them as unreproduced. A same-session `ai_session:updated` rehydrate was the remaining transient-unmount path: `loadSession` cleared `workspaceQuestion` before its fetch resolved, unmounting `QuestionForm` and discarding the dirty answer. It now preserves an active question/plan-review workspace only for a refresh of that same session; a different session still enters the neutral loader. The real-modal deferred-hydration test uses per-character `userEvent.type` on desktop and the mobile Other choice, then asserts the exact `respondToPlanning` payload after the controlled commit.

It is the companion to entries 4, 5, and 8: FN-8936 fixed detached test-node handoff; FN-9116 fences duplicate-response and recovery writers; FN-9117 ensures visible question controls use the live turn and retain operator drafts.

| verification | result |
|---|---|
| targeted planning-flow + ui-interactions ×3 | **passed** (84 planning-flow tests, 20 UI-interaction tests) |
| all `PlanningModeModal.*` sibling suites | **passed** |
| `test:quality:app:backfill` aggregate attempt | shards 1–3 passed; initial 300s bound ended during shard 4, which passed when run directly |
| `test:quality:app:backfill` aggregate attempts 2–3 | blocked by repeated unrelated `CreateRoomModal` search-state failures; filed as FN-9121 with full logs `/tmp/fn-9117-backfill-run-{2,3}.log` |
| `pnpm lint`, `pnpm verify:fast`, `pnpm build` | **passed** |

No UI surface changed; this was a state-ownership and regression-coverage repair. The existing patch changeset remains applicable because Planning Mode behavior is user-visible.

### 12. Satellite approval audit lifecycle ordering assertion

- **Status:** Closed 2026-08-16 by FN-9132 — resolved (product ordering defect).

- **File:** `packages/core/src/__tests__/postgres/satellite-stores.pg.test.ts`
- **Exact test:** `PostgreSQL satellite stores (U6 consolidated, shared harness) > PostgreSQL satellite DB-injected stores (VAL-DATA-016) > ApprovalRequestStore: replayed/conflicting decisions 409, grants expire, ownership enforced`
- **Owner:** FN-9132
- **Observed tree/SHA:** deterministic pre-fix reproduction on `b31be1ba7c7415b9ee20c4c76875c961be73a0c3`; structural fix begins at `c3e3a2648a`.
- **Observed frequency:** co-observed in retained FN-9125 12-worker PostgreSQL-directory, FN-9129 4-worker full-core run 1, and FN-9130 loaded-measurement evidence.

Verbatim observed failure:

```
FAIL  src/__tests__/postgres/satellite-stores.pg.test.ts > PostgreSQL satellite stores (U6 consolidated, shared harness) > PostgreSQL satellite DB-injected stores (VAL-DATA-016) > ApprovalRequestStore: replayed/conflicting decisions 409, grants expire, ownership enforced
AssertionError: expected [ 'approved', 'created' ] to deeply equal [ 'created', 'approved' ]
```

| run | result |
|---|---|
| retained FN-9125 PostgreSQL directory, 12 workers | **failed** with the verbatim ordering assertion |
| retained FN-9129 full core, 4 workers run 1 | **failed** with the verbatim ordering assertion |
| FN-9132 deterministic one-worker frozen-Date repro, pre-fix | **failed**; both rows existed with identical `createdAt` values |
| FN-9132 targeted lifecycle, project-isolation, satellite, and dashboard-route suites | **passed** post-fix |
| FN-9132 PostgreSQL directory, 12 workers | **passed**; 173 files, 1370 tests passed, 1 skipped |

**Resolved 2026-08-16 (FN-9132):** This was a product ordering defect in `getApprovalAuditHistory`, not PostgreSQL DDL contention, harness identity reuse, or test timing. `appendAuditEvent` creates deterministic IDs containing the event type, while the read ordered tied timestamps by `id ASC`; that lexically placed `approved` before `created`. The read now applies a lifecycle rank derived from `APPROVAL_REQUEST_AUDIT_EVENT_TYPES`, followed by ID only as a final total-order tiebreak. Regression coverage freezes `Date` around real create/decide/complete writes and proves tied approved, denied, and completed states, distinct timestamps, mixed ties, project isolation, and the public store delegate. No timeout, retry, worker-count, skip, assertion weakening, or quarantine change was made; `quarantinedCoreTests` remains empty.

This resolves the previously unclassified “unrelated satellite-store ordering failure” mentions in entry 1's 12-worker verification table, entry 2's 12-worker verification table, and entry 11's FN-9129 4-worker run table. Those sightings are now classified separately from their entries' identity and DDL investigations.

**Terminal negative 2026-08-17 (FN-9131):** The reproduced 27-worker PostgreSQL-directory symptom was investigated with a cluster-shared connection-budget primitive. The first harness wiring and a follow-up that queued registry over-subscription while retaining leases both made the loaded run worse (135 failed files in 174.1s, then 144 failed files in 223.3s); the subject itself was not the only failure. The harness wiring was reverted, the primitive remains characterized independently, and FN-9139 owns a setup-safe admission boundary. No quarantine, timeout change, test retry, skip, worker cap, or assertion change was made.

---

## Entry: `self-healing-pending-wedge-notification` marker-selection count (first sighting)

- **Status:** Closed 2026-08-23 — file-level quarantine (second sighting); quarantine RESCUED and lifted 2026-09-02 by `9b29c6beab` (PR #3549); RETIRED 2026-09-06 by `82c635384d` (deletion ratchet — file, ledger row, and engine exclude line removed together), on the same resurrected-row basis recorded under record 7 above.
- **Status:** Closed 2026-08-23 — file-level quarantine (second sighting); quarantine RESCUED and lifted 2026-09-02 by `9b29c6beab` (PR #3549).
- **File:** `packages/engine/src/__tests__/self-healing-pending-wedge-notification.test.ts`
- **Exact test:** `reconcile pending wedge notifications > selects elapsed markers and audits the completion outcome verbatim`
- **Owner:** unowned — first sighting, recorded rather than quarantined because the file's remaining coverage (4 tests over the pending-wedge reconciler) is substantial and quarantine is file-level.
- **Observed tree/SHA:** `ea48af7ab5`, during a full `@fusion/engine` suite run while auditing pre-existing failures.
- **Observed frequency:** once, suite-only. Passes deterministically in isolation.

Verbatim observed failure:

```
FAIL  |engine-default| src/__tests__/self-healing-pending-wedge-notification.test.ts > reconcile pending wedge notifications > selects elapsed markers and audits the completion outcome verbatim
AssertionError: expected 2 to be 1 // Object.is equality
 ❯ src/__tests__/self-healing-pending-wedge-notification.test.ts:50:62
```

| run | result |
|---|---|
| full engine suite (967 files), `ea48af7ab5` | **failed** with the verbatim count assertion |
| same file in isolation, same tree | **passed** (4/4) |
| full engine suite, baseline `3f448f7292` | not observed |

Reads as cross-test state bleed into the reconciler's marker selection (an expected-1 selection saw 2),
not a timing wait — so no timeout, retry, or assertion change was made. A SECOND sighting is an
ordinary on-sight quarantine with no further discretion, per the standing rule in AGENTS.md.

**Second sighting 2026-08-23, quarantine lifted 2026-09-02 (`9b29c6beab`, PR #3549).** The second
sighting arrived on a full engine-suite run at `a97aa84a20` and the file was quarantined on sight
(ledger entry plus a `packages/engine/vitest.config.ts` exclude, with a 2026-09-06 deletion
deadline). The quarantine was then lifted as a genuine rescue, not appeasement: the test now pins
its own clock (`vi.useFakeTimers()` plus `vi.setSystemTime`) and restores real timers in
`afterEach`, removing the cross-suite timer-state bleed this entry hypothesized — no timeout was
widened, no retry added, and no assertion relaxed. The ledger entry and the engine vitest exclude
were removed in the same commit and the file is live in the suite again. The commit message does
not mention the rescue — the evidence is in the test-file diff.

---

## Entry: `spec-drift-reconciler` exponential-backoff case (rescued 2026-09-12, FN-9290)

- **Status:** Rescued and closed 2026-09-12 by FN-9290. The quarantine-ledger row and matching `engine-default` Vitest exclude were removed together with the root-cause fix.
- **File:** `packages/engine/src/__tests__/spec-drift-reconciler.test.ts`
- **Exact test:** `SpecDriftReconciler > backs a persistent outage off exponentially instead of re-firing every second`
- **Root cause:** The test advanced coarse absolute 1s/1s/2s windows even though retries chain jittered delays from the prior firing. With d1 in [500,1000) and d2 in [1000,2000), the third attempt lands before 2000ms when d1 + d2 < 2000: a 25% probability. Minimum jitter deterministically reproduced `expected 3 to be 2`; this was neither load-dependent nor a product scheduler race.
- **Repair and coverage:** The reconciler now exposes its existing delay constants plus a default-identical random seam. The rescued test checks exact retry instants across eight gaps for four pinned draw sources, including two consecutive 60s-clamped ceiling gaps; a companion records arbitrary real `Math.random` draws and checks their exact schedule and ranges. Another companion keeps unrelated timeouts, an interval, microtasks, and promise chains active in every gap while checking no retry fires early. Additional tests cover success reset, duplicate retry-arm suppression, and `stop()` cancellation.
- **Mutation evidence:** Flattening delay and removing the ceiling clamp both fail the pinned and unpinned-random schedule guards. Removing the success reset fails the reset guard, and removing the pending-timer duplicate-arm guard fails the duplicate-arm guard.
- **Stability evidence:** 50 consecutive selected-file runs completed with zero failures, representing at least 50 independent asserted real-random samples rather than an assertion-free repetition loop.
- **Policy evidence:** No timeout was widened, retry added, assertion relaxed, or test skipped. The shared-harness cross-check found no timer fixture imported by both this file and `self-healing-pending-wedge-notification`; that separate quarantine record remains unchanged.

---

## Entry: `PlanningModeModal.planning-flow` under dashboard lane sharding (first sighting)

- **File:** `packages/dashboard/app/components/__tests__/PlanningModeModal.planning-flow.test.tsx`
- **Exact tests:** a DIFFERENT case failed on each of two consecutive full-lane runs —
  `PlanningModeModal sequential flow > keeps the newer session when delayed duplicate reconciliation returns 'a durable question' on 'mobile'`, then
  `PlanningModeModal sequential flow > can refine a stopped initial plan into the first question`.
- **Owner:** unowned — first sighting for this file. Recorded rather than quarantined: the file carries 83 tests and quarantine is file-level.
- **Observed tree/SHA:** `c82e420ba0`, via the package's real command `pnpm --filter @fusion/dashboard test` (the `run-quality-tests.mjs` lane runner), lane `app:backfill-3` (`--project dashboard-app-quality-backfill --shard=3/4`), concurrency 2, 6144MiB heap per lane.
- **Observed frequency:** twice in two full-lane runs, each time a different case; passes 83/83 in isolation every time.

Verbatim observed failure (second run):

```
FAIL  |dashboard-app-quality-backfill| app/components/__tests__/PlanningModeModal.planning-flow.test.tsx > PlanningModeModal sequential flow > can refine a stopped initial plan into the first question
TestingLibraryElementError: Unable to find an element by: [data-testid="planning-plan-review"]
```

| run | result |
|---|---|
| lane runner, default (fail-fast), `c82e420ba0` | **failed** on the delayed-duplicate-reconciliation case |
| lane runner, `--all --no-fail-fast`, same tree | **failed** on the refine-stopped-plan case |
| isolated `vitest run <file>`, same tree, repeatedly | **passed** 83/83 |

The moving target plus a "cannot find element" shape points at render/settle timing under a loaded
shard, not a product defect — a wait that is adequate on an idle machine and not under four
concurrent 6GB lanes. No timeout was widened, no retry added, no assertion relaxed. A SECOND sighting
of the *same* case is an ordinary on-sight quarantine per the standing rule in AGENTS.md; because the
case moves, the honest rescue is a deterministic settle signal in this file's harness rather than a
longer wait.

---

## Entry: dashboard `api:backfill-*` lanes — PostgreSQL contention under lane concurrency (pattern, not a single test)

- **Files:** no fixed set. Across three consecutive full-lane runs on the same tree, a DIFFERENT file failed each time:
  - run 1: `app/components/__tests__/PlanningModeModal.planning-flow.test.tsx`
  - run 2: `src/__tests__/routes-branch-groups.test.ts`, `src/__tests__/routes-planning.test.ts`
  - run 3: `src/__tests__/register-signal-routes.test.ts`, `src/__tests__/server-view-preload.test.ts`
- **Command:** `pnpm --filter @fusion/dashboard test -- --all --no-fail-fast` (the `run-quality-tests.mjs` lane runner: 15 lanes, concurrency 2, 6144MiB heap per lane).
- **Observed tree/SHA:** `cc19584cc4`.
- **Every one passes in isolation**, including re-running the exact multi-file command that had just failed.

Failure shape in run 3 (`api:backfill-1`, `api:backfill-2`):

```
Error: Hook timed out in 15000ms.
fnlvl=warn [dashboard-github-tracking-reconciler] … pass failed (other passes still run): Failed query: select … from "project"."tasks" …
```

The hook timeout arrives alongside PostgreSQL `Failed query` warnings. Those warnings were FIRST READ
as proof of connection exhaustion; that reading was WRONG and is retracted here. The warnings come from
a background github-tracking reconciler still polling an already-torn-down store, i.e. noise that
follows the timeout rather than causing it. Measured 2026-08-23: a live `dashboard-api-quality-backfill`
lane peaked at **14 backend connections against `max_connections=100`**. There is no connection
shortage. Two attempts to act on the exhaustion theory were reverted — lowering the harness `poolMax`
from 5 to 2 took core's PostgreSQL suite from 1 failure to 11, matching FN-9131, where a shared
connection-budget primitive also made a loaded run worse.

This is suite infrastructure, not a defect in any of the five files above, and chasing the file that
happened to lose the race on a given run is whack-a-mole.

Scale for context: run 3 executed roughly 15,200 tests across 15 lanes and failed 2.

### Reproduction attempt 2026-08-23 — did NOT reproduce

Re-run on a quiet 28-core machine at `7e59494448`, after this session's 816 cross-package test failures
were fixed:

| Run | Result |
| --- | --- |
| `--group api` alone (3 lanes) | **passed** — 156 files, 1,437 tests, 0 hook timeouts, 0 gate degradations |
| full runner, all 15 lanes | **passed** — 23,584 tests, 0 hook timeouts, 0 gate degradations, 0 failed files |

Two candidate mechanisms were tested and NEITHER is supported by evidence:

1. **DDL admission saturation.** `pg-ddl-admission.ts` waits up to `acquireTimeoutMs` (default 10s),
   then degrades and runs the DDL anyway, against a 15s `hookTimeout` — mechanically enough to overrun.
   But both runs emitted **zero** `[pg-ddl-admission] degraded` warnings, so the gate never saturated.
   Unsupported; do not cite it as the cause without a run that actually shows the warning.
2. **CPU oversubscription.** The api group spends `import 191.63s` against `tests 45.01s`, and
   `hookTimeout` is wall-clock, so a starved worker overruns setup without any database involvement.
   This remains the leading candidate purely because it survives the disproofs above — the original
   sightings occurred while several agent subprocesses ran concurrently, and the clean 2026-08-23 runs
   had a quiet machine. It is UNPROVEN: no run has yet captured the failure with CPU pressure recorded.

**Next attempt should capture, at the moment of failure:** per-worker CPU wait, the gate's
`observe()` degradation counters, and which hook overran. Without those, any fix is a guess.

**Not quarantined deliberately, and nothing deleted.** Quarantine is file-level and the failing file
moves, so quarantining would evict healthy coverage without touching the cause. Deleting the files was
considered and rejected: they are 112 tests pinning FN-8823 (shared-branch-group merge boundaries),
FN-7438, FN-7611, FN-8341, and FN-8442, including an explicit guard against a hand-rolled
`promoteBranchGroup` mock. No timeout was widened, no retry added, and no assertion relaxed anywhere in
this investigation.

One genuinely structural failure WAS found and fixed rather than recorded here: the lane runner's own
self-tests spawned `pnpm --filter @fusion/dashboard test`, re-entering the suite from inside it. See
`cc19584cc4`.

---

## Entry: `executor-prompt` pause-resume agent-creation count (quarantined second sighting)

- **Status:** Quarantined 2026-10-05 by FN-9510 under the deletion ratchet; delete the file, ledger row, and engine-default exclusion after 2026-10-19 unless a non-appeasement root-cause repair rescues it.
- **File:** `packages/engine/src/__tests__/executor-prompt.test.ts`
- **Exact test:** `TaskExecutor pause behavior > resumes unpaused in-progress task with no active session`
- **Observed trees/SHAs:** [run 33034719148](https://github.com/Runfusion/Fusion/actions/runs/33034719148) at `5769d5cd610e8830be24c4ede6eb79b38d2143c1`, and [run 37339500295](https://github.com/Runfusion/Fusion/actions/runs/37339500295) at `1a648d35d3987a6722b221e37df3084f75df6f0d`.
- **Observed frequency:** two shard/multi-file sightings. The first record's six-file arrangement and the current isolated file both passed locally; the current hosted shard failed with 564 reported engine results.

The second-sighting timing artifact [`11358593242`](https://github.com/Runfusion/Fusion/actions/runs/37339500295) reports the exact identity failed in 79.776822 ms at `executor-prompt.test.ts:1083:51` with `AssertionError: expected 0 to be greater than or equal to 2`. Post-merge artifact `11359244080` confirms it was the only failed engine identity in shard 2. The original assertion is retained unchanged; only routine engine-default discovery excludes the file.

| evidence | result |
|---|---|
| first sighting: six files in one command (`task-done-refusal-x-invariant`, `executor-workspace`, `executor-prompt`, `verify-worktree-invariants-missing`, `executor-workspace-config-propagation`, `executor-workspace-capture`) | **failed** — 1 failed / 147 passed |
| first sighting: `executor-prompt.test.ts` alone | **passed** (114/114) |
| FN-9510: current `executor-prompt.test.ts` alone | **passed** in 6.3s |
| FN-9510: documented six-file engine-default arrangement | **passed** in 8.6s |

The assertion counts `createFnAgent` calls after a resume and observed zero only in broad shard/multi-file execution. FN-9510 traced the production `task:updated` listener through its synchronous single-flight claim, pause/dependency admission, active session/graph re-check, resume log, and graph-owned execution handoff; no reachable resume invariant violation was found. No timeout was widened, no retry added, and no assertion relaxed. This is therefore a file-level quarantine rather than a product repair, with healthy coverage intentionally excluded until the 14-day deletion deadline.

- **Disposition (RUFU-966, 2026-11-30):** the whole-file quarantine hid a second, different rot behind the flake this record was opened for. RUFU-477 ran the 14-day clock and, running the file directly, eight pause/lifecycle cases failed in isolation (not load-dependent) with `expect(store.moveTask).toHaveBeenCalledWith("FN-001", "todo", {})` reporting `Number of calls: 0`, identically at the pre-remediation head of `fusion/rufu-477`, so the failures pre-date the ratchet commit. They assert a contract production stopped authoring: `FN-5256` (`cf0101be7c`) replaced the synchronous move in the `task:updated` pause arm with `awaitAbortInFlightTaskWork(id, "task paused")`, which disposes every active surface and returns without a lane write, and `FN-312` (`8a0a25ef5e`, `FNXC:LifecycleContainment 2026-09-07-17:45`) removed the graceful-exit move so a settled engine-pause abort preserves the lifecycle role in place. The eight retired identities were `TaskExecutor pause behavior > terminates agent and moves task to todo when paused during execution`, `> does not move to in-review when paused during execution (graceful session end)`, `> moves paused task to todo when session ends gracefully (regression for FN-827)`, `> handles rapid pause→unpause without duplicate executor runs`, `> preserves sessionFile when task is paused (graceful exit)`, `TaskExecutor task:updated listener guards > catches and logs errors from async task:updated operations`, and `TaskExecutor global pause behavior > disposes all active sessions when settings:updated fires with globalPause: true` and `> moves paused tasks to todo (not marked as failed)`.
  The guard is restored in `packages/engine/src/__tests__/executor-pause-session-disposition.test.ts`, which is in the engine-default lane from its first commit and therefore live regardless of whether RUFU-477 has landed. It asserts today's disposition at the seam that owns it: the surface is disposed and reaped from its map, `pausedAbortProvenance` is marked, the abort breadcrumb is written, no `status:"failed"` write and no review handoff occur, and the card is preserved in its execution lane. Four mutation witnesses (pause-listener disposal removed, the preserved-in-place arm made to author a move, `markPausedAborted` dropped, global-pause sweep disposal removed) each turned it red naming the matching observable, so no case is vacuous. Its own anti-appeasement note records that the hand-rolled `setTimeout` drain loop copied from this file was replaced by `vi.waitFor` on the real condition. Adjacent seams stay with their existing owners and are named, not duplicated: `executor-paused-abort-todo-benign.test.ts` drives the failure sink, `executor-stuck-requeue-preserve-progress.test.ts` drives the stuck-session abort, `scheduler-paused-dispatch-refusal.test.ts` owns dispatch refusal.
  This record's `Exact test` identity above is untouched in the quarantined file, as the parser's drift check requires; only the eight pre-move cases were retired, and the register-pinned resume case still exists at its own line.

### 15. `packages/cli/src/__tests__/package-config.test.ts` > `shipped agent skills` > `keeps computer-use in the published skill tree`

- **File:** `packages/cli/src/__tests__/package-config.test.ts`
- **Exact test:** `shipped agent skills > keeps computer-use in the published skill tree`
- **Owner:** unowned — first sighting, recorded rather than quarantined because the file's remaining 41 tests are substantial coverage and quarantine is file-level.
- **Observed tree/SHA:** deterministic (not a flake-shape): reproduced on pure `origin/main 2adc171f2c` (fresh probe worktree) and on the v0.78.0-beta.1 merge tree — 1 failed / 41 passed both ways.
- **Root cause:** host `npm` is 12.0.2, whose `npm pack --dry-run --json` emits a keyed object (`{"<name>": {...}}`) while the test parses npm 10/11 array shape (`packed[0].files`) → `TypeError: Cannot read properties of undefined (reading 'files')` at `package-config.test.ts:565`. Upstream CI (older npm) stays green.

---

## Entry: `MissionManager.reconcile` pre-commit switch window (first sighting)

- **File:** `packages/dashboard/app/components/__tests__/MissionManager.reconcile.test.tsx`
- **Exact tests:** `MissionManager reconcile control > silently discards preview resolution and rejection in the pre-commit switch window` and `MissionManager reconcile control > refuses a same-batch retained-panel apply click so no write reaches the abandoned mission`
- **Owner:** unowned — first sighting, recorded rather than quarantined because the file's remaining 20 tests are substantial coverage and quarantine is file-level.
- **Observed tree/SHA:** `0dc3ef5eb` (FN-402). Both cases sit at file lines 179 and 190, i.e. BEFORE the single FN-402 edit in this file at line 263, so the change cannot have run ahead of them.
- **Observed frequency:** once, and only when the file ran in the same vitest command as 31 other `MissionManager.*` / `MissionInterviewModal.*` / `PlanningModeModal.*` files. Passes deterministically alone and on an immediate rerun of the identical multi-file command.

Verbatim observed failure:

```
FAIL  src/__tests__/package-config.test.ts > shipped agent skills > keeps computer-use in the published skill tree
TypeError: Cannot read properties of undefined (reading 'files')
 ❯ src/__tests__/package-config.test.ts:565:46
```

A proper fix normalizes both npm-JSON shapes test-side (upstream-owned); no assertion was relaxed locally. A SECOND sighting on npm<12 hosts, or any evidence the packlist semantics itself regressed, is an ordinary on-sight quarantine with no further discretion, per the standing rule in AGENTS.md.

### 16. `prepare-graph-node-execution` FN-282 tests vs FN-288 invariant change (deterministic upstream-main failures)

- **Files/tests:** `packages/engine/src/__tests__/planning-before-worktree.test.ts` > `prepareGraphNodeExecution skips read-only acquisition (workspace=false|true)`; `packages/engine/src/__tests__/workspace-file-overlap-parity.test.ts` > `workspace implementation base-refresh enablement > forwards refresh from write-capable code and skips read-only graph preparation`
- **Owner:** upstream. FN-282 (d18d8c7b99) authored both tests and the prepare-graph-node-execution skip contract; FN-288 (8803ecff6a) then rewrote `prepare-graph-node-execution.ts` so `requiresWorktree:true` proceeds through `store.getTask` before any read-only short-circuit, and did NOT update these two tests. The tests encode the pre-FN-288 contract, so they fail deterministically at `origin/main 8803ecff6a` itself (verified by file-identity: post-merge code+tests are byte-identical to upstream, and the assertion contradicts line 46 of the merged source).
- **Why upstream main stays green:** these files are outside the thin merge-gate allow-list; `full-suite.yml` is push-to-main non-blocking.
- **Observed tree/SHA:** reproduced on the v0.78.0-beta.2 merge tree and by identity argument on pure `8803ecff6a`; failures: `expected "vi.fn()" to not be called at all, but actually been called 1 times` (getTask / ensureGraphCustomNodeWorktree).
- No assertion was relaxed locally. The fix is upstream-owned: re-express the two tests against the FN-288 invariant (read-only nodes never arrive with `requiresWorktree:true`, or move the plan short-circuit above the `getTask` line in the implementation if that is the intent).

### 17. `pg-backup-migration-bookkeeping.pg.test.ts` FN-9255 restores on a host where PATH pg client tools (18.6) are newer than the embedded server (15.18) (environment-dependent, deterministic here)

- **File/tests:** `packages/core/src/__tests__/postgres/pg-backup-migration-bookkeeping.pg.test.ts` > `restores the exact migration version set captured with project data`; `reports unavailable and leaves bookkeeping untouched for a legacy pair`; `leaves bookkeeping untouched for a central-only restore`
- **Owner:** environment (this host) with an upstream hardening gap. This machine runs the Fusion **embedded** PostgreSQL (native `15.18.0-beta.17` under `~/.fusion/pg-test-server`, clusters on ports 25432/54329/5433) plus docker PG15/16 clusters; `pg_dump`/`pg_restore` from PATH are **18.6**. Verified: `pg_dump` 18.6 writing against a 15.18 source embeds `SET transaction_timeout = 0;` (a PG17+ GUC) in the dump preamble, and `pg_restore` replaying that dump into the 15.18 server fails with `could not execute query: ERROR: unrecognized configuration parameter "transaction_timeout"`. CI stays green because it pairs client tools of the same major as the server.
- **Observed tree/SHA:** reproduced on the v0.78.0-beta.2 merge tree with `FUSION_PG_TEST_URL_BASE=postgresql://localhost:25432`; error: `pg_restore failed: Command failed: /usr/bin/pg_restore --format=custom ... --single-transaction .../fusion-pg-*.dump`.
- **Production implication (this host):** production is the same embedded 15.18 server and `pg-backup.ts` resolves `pg_dump`/`pg_restore` from PATH (upstream deliberately does not bundle them), so dashboard-created backups here carry the PG17+ SET and FN-9255 restores would fail the same way until either PATH tools match the server major or upstream resolves the embedded-native `bin/` binaries first. Operator workaround: put the embedded-native client bin first on PATH (`~/.fusion/pg-test-server/native/15.18.0-beta.17-linux-x64/bin`).
- **Action:** do NOT appease. On a version-matched host this becomes an ordinary on-sight quarantine; the durable fix is upstream-owned (pin/embedded-native tools or a client-major guard in `pg-backup.ts`).

### 18. `AgentDetailView.core.test.tsx` skill-badge state under full-suite load (first sighting)

- **File:** `packages/dashboard/app/components/__tests__/AgentDetailView.core.test.tsx`
- **Exact test:** `AgentDetailView — core > renders assigned skills as readable badges with full id tooltip`
- **Owner:** unowned — first sighting, recorded rather than quarantined because the file's remaining 53 tests are substantial coverage and quarantine is file-level.
- **Observed tree/SHA:** v0.78.0-beta.3 merge tree (pre-merge HEAD `26e41764c0` + staged merge of `dd808ed2c6`), full `npx vitest run` in `packages/dashboard` (log `/tmp/dash-test2.log`). The identical tree passed this file in the FIRST full merged run (`/tmp/dash-test.log`) and the file passes deterministically in isolation (53/53), so the shape is suite-only load/timing nondeterminism, not a code regression. Test also exists on `origin/main` untouched.
- **Symptom:** badge renders `data-skill-state="unknown"` instead of `"auto-available"` at `AgentDetailView.core.test.tsx:482` — reads as the async skill-catalog lookup losing the render race under suite load, not an assertion needing widening.

Verbatim observed failure:

```
FAIL  |dashboard-app-quality-backfill| app/components/__tests__/AgentDetailView.core.test.tsx > AgentDetailView — core > renders assigned skills as readable badges with full id tooltip
Error: expect(element).toHaveAttribute("data-skill-state", "auto-available") // element.getAttribute("data-skill-state") === "auto-available"
Expected the element to have attribute:
  data-skill-state="auto-available"
Received:
  data-skill-state="unknown"
 ❯ app/components/__tests__/AgentDetailView.core.test.tsx:482:23
```

No timeout was widened, no retry added, no assertion relaxed. A SECOND sighting is an ordinary on-sight quarantine with no further discretion, per the standing rule in AGENTS.md.

**Second sighting (2026-09-07) → quarantined.** Reproduced identically (`data-skill-state="unknown"` at `:482`) in a `npx vitest run app/components/__tests__/` subset run on the v0.78.0-beta.4 merge tree (this session, 2026-09-07 ~09:22 UTC; the run failed 4 files, this test among them, while a same-day 2-file run passed it). The file now carries a `quarantinedDashboardTests` exclusion and a `scripts/lib/test-quarantine.json` row (`quarantinedAt: 2026-09-07`); deletion clock runs to 2026-09-21 unless rescued with a root-cause fix.

FAIL dashboard-app-quality-backfill app/components/__tests__/MissionManager.reconcile.test.tsx > MissionManager reconcile control > silently discards preview resolution and rejection in the pre-commit switch window
AssertionError: expected "vi.fn()" to be called 2 times, but got 1 times
 ❯ app/components/__tests__/MissionManager.reconcile.test.tsx:179:112
```

| run | result |
|---|---|
| 32 files in one command (all `MissionManager.*`, `MissionInterviewModal.*`, `PlanningModeModal.*`) | **failed** — 2 failed / 317 passed |
| `MissionManager.reconcile.test.tsx` alone, same tree | **passed** (22/22) |
| the same 32-file command rerun, same tree | **passed** (319/319) |

Both assertions depend on real-timer `waitFor` windows around deferred preview/apply promises, so a
loaded worker reads as scheduling pressure rather than a product race. No timeout was widened, no retry
added, and no assertion relaxed. A SECOND sighting is an ordinary on-sight quarantine with no further
discretion, per the standing rule in AGENTS.md.

## Entry: PlanningModeModal 'reconnect' recovery, pool-dependent (first sighting)

- **File:** `packages/dashboard/app/components/__tests__/PlanningModeModal.planning-flow.test.tsx`
- **Exact test:** `PlanningModeModal sequential flow > keeps $recovery stream-error recovery when stale duplicate reconciliation resolves on $viewport` (parameterized `it.each` at `packages/dashboard/app/components/__tests__/PlanningModeModal.planning-flow.test.tsx:1572`; the observed case was `$recovery` = `reconnect` on `$viewport` = `mobile`.) The runner prints this title with the placeholders interpolated, while the register guard matches the source template, so the template is what is recorded here (restated from the runner-rendered name by RUFU-1091; see the convention under Policy and escalation).
- **Owner:** unowned — recorded rather than quarantined, per the first-sighting exception: the file retains 83 passing tests, so a file-level quarantine would evict substantial coverage over one observation. A SECOND sighting is an ordinary on-sight quarantine with no further discretion.
- **Observed tree/SHA:** recorded while completing the merge of `main` ← `origin/main 33945a9270` (FN-9511) onto `61b7bd271b`. The conflicted hunk resolved in this merge was in a DIFFERENT test of the same file (the `Next`-button readiness hunk), so the failing case was not edited by this change.
- **Observed frequency:** 1 of 4 runs, and only under one invocation path: `pnpm --filter @fusion/dashboard exec vitest run <file>` fails (project `dashboard-app-quality-backfill`), while `npx vitest run <file>` from `packages/dashboard` passed 84/84 twice. Same file, same code, different pool assignment.
- **Root cause hypothesis (not proven):** pool/shard-dependent state leaking between files that share the mock dashboard lane — the same shape FN-9510 just quarantined for pause/resume and FN-9511 tried to stabilise here. It is NOT a widened-wait problem, so no timeout was touched, no retry added, and no assertion relaxed.
- **What a second sighting should do:** add the `scripts/lib/test-quarantine.json` entry plus the matching vitest-config `exclude` in the same commit, per AGENTS.md. Do not "fix" it by adding an `await`.

## Entry: executor-wip-admission-deferral `executeCore` group — fixture-pinned wall clock (first sighting)

- **Status:** Closed 2026-12-10 — the fixture clock decay was fixed by RUFU-558 (`const NOW = Date.now()` anchor with in-file FNXC history); this record is closed by RUFU-1140, which adds the in-file fixture-freshness guard (re-pinning the anchor to a calendar date reddens the suite on its own), swept `packages/engine` for the same decay class (every `Date.parse("20` site classified clock-injected, `vi.setSystemTime`, or data-only — table in the card's `notes` document), and lands this closure. No quarantine, no assertion relaxed; the file's full suite green on the post-fix tree.
- **File:** `packages/engine/src/__tests__/executor-wip-admission-deferral.test.ts`
- **Exact cases (3):**
  - `executeCore — the outer dispatch surface honors the marker > defers dispatch without claiming graph routing`
  - `executeCore — the outer dispatch surface honors the marker > keeps deferring across repeated dispatches, which is the hot loop it exists to stop`
  - `executeCore — the outer surface never starves in-lane work > still defers a card with no in-lane work, on every pass — the storm bound is intact`
- **Observed tree/SHA:** worktree branch off `14bd96f1a9` while implementing RUFU-372's second revision, observed 2026-11-02 ~21:47 UTC. The other 26 tests in the file passed in the same run.
- **Observed symptom:** all three assert `deps.executeWorkflowGraph` was NOT called, and each gets exactly one call.
- **Root cause (proven by reading, not hypothesis):** the fixture hard-codes `const NOW = Date.parse("2026-11-02T12:00:00.000Z")` and builds its parked episode with `lastAt: new Date(NOW - 60_000)`. The predicate under test, `wipAdmissionParkDefersDispatch(task, now = Date.now())` (`packages/engine/src/execution/wip-admission-park.ts`), releases the deferral once `now - lastAt >= WIP_ADMISSION_STALL_REFRESH_FLOOR_MS` (15 min) — by design, freshness is the release signal. The test file calls `vi.useRealTimers()`, so after 2026-11-02 ~12:14 UTC the episode is permanently stale and the deferral correctly declines to hold the card. The test therefore passes only inside a ~14-minute window after its own fixture timestamp and self-decays; nothing in the product is wrong — the row it simulates has genuinely aged out.
- **Why recorded rather than quarantined:** the failure is a fixture that encodes a wall-clock instant, and the fix belongs to whoever owns this file (inject `now` into `executeCore`'s call path or derive `NOW` from `Date.now()`), not to a quarantine that would evict the 26 still-meaningful tests around it. No timeout was widened, no retry added, no assertion relaxed, and no `.skip` was added.
- **What a second sighting should do:** add the `scripts/lib/test-quarantine.json` entry plus the matching vitest-config `exclude` in the same commit, or fix the fixture to derive `NOW` from `Date.now()` so the freshness window is always live.

## Entry: agent-usage-telemetry-wiring source scan — cross-file order-dependent (first sighting)

- **File:** `packages/engine/src/__tests__/agent-usage-telemetry-wiring.test.ts`
- **Exact test:** `FN-8868 agent usage telemetry wiring > pairs every executable AgentLogger construction with a local telemetry attach`
- **Observed tree/SHA:** `main` at `1a19b6100d` (proven identical with all working-tree changes stashed) while running the RUFU-597 affected-lane batches, observed 2026-11-11 ~23:50 UTC.
- **Observed frequency:** deterministic within one invocation shape, absent in another: `vitest run src/__tests__/agent-log-round-trip-fidelity.test.ts src/__tests__/agent-usage-telemetry-wiring.test.ts` (+`executor-step-text-fidelity`) fails the pairing assertion, while the same telemetry file alone passes and `prompt-composition-nullish-sites + telemetry` passes. The scan roots at `join(process.cwd(), "src")`, so a concurrently-created artifact that contains an `new AgentLogger` construction inside `packages/engine/src` during the scan window reads as an unpaired logger.
- **Root cause hypothesis (not proven):** a sibling test file leaves a transient fixture under `packages/engine/src` (or under the shared cwd) that the telemetry scanner globs mid-run. Not investigated further: unrelated to any change under test.
- **Why recorded rather than quarantined:** the file is the FN-8868 pairing inventory itself — quarantining it evicts the whole ratchet over one ordering observation, and the real fix is scoping the scan (skip transient `.tmp-*`/fixture paths or snapshot the file list deterministically). No timeout was widened, no retry added, no assertion relaxed.
- **What a second sighting should do:** reproduce with `vitest run agent-log-round-trip-fidelity.test.ts agent-usage-telemetry-wiring.test.ts`, identify the artifact visible mid-scan, and fix the scanner's exclusion list — or add the `scripts/lib/test-quarantine.json` entry plus matching vitest-config `exclude` per AGENTS.md.

## Entry: useAgentsMapCache default-options case — closed by a structural fix (2 sightings)

- **File:** `packages/dashboard/app/hooks/__tests__/useAgentsMapCache.test.ts`
- **Exact test:** `useAgentsMapCache enabled flag > behaves exactly as before when no options are passed`
- **Observed tree/SHA:** `fusion/rufu-591` at `1a6dd21346` (+ uncommitted RUFU-591 worktree edits to `app/hooks/useAgents.ts`, `app/hooks/agent-roster-owner.ts`, and the roster-refresh test file), observed 2026-11-14 ~13:32 and ~13:51 UTC.
- **Observed symptom (captured under a loaded worker on the second sighting):** `AssertionError: expected undefined to be 'Alpha'` at the line asserting `result.current.agentsMap.get("agent-1")?.name`, one line after the assertion that passed.
- **Root cause (proven, not hypothesis):** the case waited on the *call* (`waitFor(() => expect(mockFetchAgents).toHaveBeenCalledWith(undefined, "proj-1"))`, true the instant the effect runs) and then asserted the *delivered* map on the next line. Delivery needs the response promise, `writeCache`, and a React render, so a starved worker reached the second assertion before the response was applied. Nothing in the product is wrong: the file's own `loads on cache miss and writes through` case asserts the delivered state inside its `waitFor` and never failed.
- **Observed frequency:** 2 failures in ~10 invocations of multi-file `dashboard-app-quality-backfill` batches, zero in isolation; reproduced deterministically by running the same batch while six busy loops held the CPU.
- **Closure:** both facts now sit in one `waitFor` window, which is what the file's other cases already do. No timeout was widened, no retry added, no assertion relaxed or deleted, and no `.skip` was added - the assertion still requires the same two facts, it just stops claiming the second one at the first one's moment.
- **Evidence after the fix:** the CPU-pressure reproduction (the shape that produced the captured failure) reran green; `useAgentsMapCache.test.ts` passes alone and in the batch.

## Entry: TaskDetailModal generic stall banner — order-dependent missing `role="alert"` (first sighting)

- **File:** `packages/dashboard/app/components/__tests__/TaskDetailModal.stall-reason.test.tsx`
- **Exact cases (2):**
  - `TaskDetailModal generic stall banner > defers to the failure alert for a failed card instead of stacking a generic banner`
  - `TaskDetailModal generic stall banner > defers to the ExternalBlockNotice for an externally blocked card`
- **Observed tree/SHA:** `fusion/rufu-807` at `a080ee4731`, observed 2026-11-21 ~04:37 UTC, inside the `dashboard-app-quality-backfill` shard. The other 29 tests in the file passed in the same run.
- **Observed symptom:** both cases end on `screen.getByRole("alert")` (line 76 and its external-block sibling) with `TestingLibraryElementError: Unable to find an accessible element with the role "alert"`, and the dump shows the detail header buttons rendered but no alert node. The run logs `An update to TaskDetailContent inside a test was not wrapped in act(...)` immediately before each failure.
- **Provenance proof that the RUFU-807 change did not cause it:** the same two cases fail from the file's OWN HEAD revision copied to a scratch filename (added tests absent), and still fail after `packages/dashboard/app/utils/stallReason.ts` was reverted to HEAD with the scratch file in place. Both therefore reproduce with no RUFU-807 source or test content in the picture.
- **Observed frequency:** deterministic within a full-file run of this file; absent when either case is run alone (`-t "defers to the failure alert"` passes). So the defect is intra-file ordering plus an unwrapped async state update, not a product behavior change — the alert the cases look for is produced by a state update that has not been applied by the time the assertion reads the DOM.
- **Why recorded rather than quarantined:** quarantine in this package is file-level and would evict ~30 still-meaningful stall-banner cases, including the four RUFU-807 cases added beside them, over an assertion that reads the DOM one microtask too early. The owner's fix is to move each `getByRole("alert")` inside the `waitFor` window that already wraps the sibling assertion, or to await the deferred render, exactly as the `useAgentsMapCache` entry above records. No timeout was widened, no retry added, no assertion relaxed or deleted, and no `.skip` was added.
- **What a second sighting should do:** add the `scripts/lib/test-quarantine.json` entry plus the matching `exclude` in that package's vitest config in the same commit, or fix the two cases to assert the alert inside a `waitFor` so the deferred render is part of the assertion window.

## Entry: ListView unmapped-workflow self-heal — 7 deterministic failures on an unchanged file (first sighting)

- **File:** `packages/dashboard/app/components/__tests__/ListView.test.tsx`
- **Exact cases (7):** the whole `ListView unmapped-workflow self-heal` describe — `forces one board-workflows refetch when a rendered task has no workflow mapping`, `retries once more when the forced fetch races the selection write`, `still spends its second attempt when the first forced fetch rejects`, `waits for a slow forced refresh to settle before spending the next attempt`, `abandons a pending repair when the project changes`, plus its two remaining cases.
- **Observed tree/SHA:** `fusion/rufu-807` at `a080ee4731`, observed 2026-11-21 ~04:40 UTC. 229 other tests in the same file passed.
- **Observed symptom:** every case ends on `AssertionError: expected false to be true` at its "the repair fired" assertion — the board-workflows refetch the component is expected to force never happens.
- **Provenance proof that RUFU-807 did not cause it:** the failures reproduce with the file run ALONE (no other file in the invocation) and reproduce unchanged after `packages/dashboard/app/utils/stallReason.ts` — the only RUFU-807 source file this component can reach — was reverted to HEAD. Nothing in RUFU-807's diff (core/engine stall state, dashboard stall copy, i18n `stall.*` keys) is on the board-workflows mapping path.
- **Why recorded rather than quarantined:** this is not a flake — it is deterministic — and the file carries 229 passing cases. Quarantine would evict all of them and, worse, would make a real regression in the unmapped-workflow self-heal path invisible; the failure is a claim that the component's forced-refetch behavior changed, which its owning lane has to answer with the product code in hand. No timeout was widened, no retry added, no assertion relaxed or deleted, and no `.skip` was added.
- **What a second sighting should do:** run `vitest run app/components/__tests__/ListView.test.tsx` on a clean `main`, and if it reproduces there, bisect the board-workflows mapping change that removed the forced refetch rather than quarantining; only a run-shape-dependent failure belongs in the quarantine ledger.

## Entry: heartbeat-done-boundary-closure — post-close assertions sample a coalesced store (first sighting, pre-existence proven)

<!--
FNXC:HeartbeatTerminalBoundary 2026-11-27-15:06 (RUFU-524 land verification):
Recorded from the landing verification of RUFU-524, because the reds appeared exactly at the boundary
that card changed and the cheap wrong answer ("524 broke RUFU-783") was disproven by reverting the three
production files, not by argument. The stale gate-bundle fact below is what actually manufactured the
first false diagnosis, so it is recorded with the flake.
-->

- **File:** `packages/engine/src/__tests__/heartbeat-done-boundary-closure.test.ts` (RUFU-783's suite; NOT in RUFU-524's file scope)
- **Exact cases (3 in this file, 1 sibling elsewhere):**
  - `an accepted fn_heartbeat_done closes the run immediately > records the acknowledgement first, additively, while the row it describes is still active` — 4 observations, `AssertionError: expected undefined to be 'active'` at `firstAcked?.status`
  - `an accepted fn_heartbeat_done closes the run immediately > AC2: settles the agent out of running and records no missed heartbeat for the run` — 2 observations, `expected 'running' not to be 'running'`
  - `... > closes exactly once when the session calls fn_heartbeat_done twice under one runId (RUFU-524 shape)` — 1 observation, `expected +0 to be 1` at `terminalWritesFor(runId)`
  - sibling: `heartbeat-unresponsive-recovery-bound.test.ts > RUFU-524 zombie run-log stops at the terminal boundary > force-stops a session that declared done and then hangs, inside the drain grace` — 1 observation
- **Observed tree/SHA:** `main` at `a722125d05` (the squashed RUFU-524 land) and the byte-identical content at `fusion/rufu-524` `476fe71aee`; observed 2026-11-27 15:58–16:05 local (14:58–15:05 UTC).
- **Observed frequency:** 1–2 of the file's 6 cases per invocation; 4 of 6 invocations red in the primary checkout, 1 of 6 in a task worktree, green inside the 9-file heartbeat batch (382/382 once). Never all six.
- **Pre-existence proof (this is why it is recorded and not blamed on the land):** with `packages/core/src/agents/agent-store.ts`, `packages/engine/src/agent-heartbeat.ts` and `packages/engine/src/util/run-audit.ts` reverted to pre-land `f9a2cc2423` in the same worktree, the ack-ordering case failed with the identical `expected undefined to be 'active'` in 1 of 6 runs. The RUFU-524 fence is not the cause.
- **Mechanism (read from the harness, shared by all three cases):** each case waits with `await flushUntil(() => h.savedRuns.some((row) => row.status !== "active"))` — a real-timer poll — and then asserts on the *order* and *count* of already-persisted snapshots. Under CPU pressure the additive ack write and the terminal `saveRun` land in one persisted row and the settle lands after the sample, so `firstAcked` is undefined, `terminalWritesFor` reads 0, and `agent.state` still reads `running`. The product invariants those cases exist for (run reaches a terminal status, registry cleared, agent settles) are what the passing runs show; the failing runs disagree only about *when the sample was taken*.
- **Measurement trap recorded with it, because it produced a wrong verdict first:** the engine suite in the PRIMARY checkout resolves `@fusion/core` through `packages/core/.gate-bundle/core.mjs`. After a direct-to-main land that bundle still carried its 13:45 mtime and `grep -c RUN_LOG_TERMINAL_TAIL_ROWS` = 0 while `agent-store.ts` was at 15:57, so the first engine run reported 5 failures and a rebuilt bundle reduced them to 2. Before believing an engine red right after a land, prove the new token is inside the bundle.
- **Why recorded rather than quarantined:** quarantine is file-level and would evict all six RUFU-783 boundary cases that pin the reported `orphaned-run-reaped` false-`stuck` defect, over an assertion that samples a coalesced store. No timeout was widened, no retry added, no assertion relaxed or deleted, no `.skip`.
- **What a second sighting should do:** make each post-close assertion the *wait condition* rather than a post-wait read — `flushUntil(() => the ack row exists && its status is "active")`, and the same for `agent.state !== "running"` and the terminal-write count — which keeps the ordering contract and removes the sampling race. Only if it still reproduces after that, add the `scripts/lib/test-quarantine.json` row plus the matching vitest `exclude`.

<!--
Second sighting recorded 2026-11-30 by RUFU-1261. Kept inside this record rather than as a new one so the
first-sighting mechanism above and the disposition below are read together: the ledger row that now exists
did NOT arrive through the escalation this bullet prescribed, and a reader must be able to see that gap.
-->

- **Second sighting (2026-11-30, RUFU-1261):** measured on `main` at `ae62b1c4ae` in a clean task worktree, eight identical paired runs of both heartbeat boundary files (18 tests). `heartbeat-done-boundary-closure.test.ts` went red in 3 of the 8 runs, one case each (`closes exactly once when the session calls fn_heartbeat_done twice under one runId (RUFU-524 shape)` at `:414` with `expected +0 to be 1`, and `AC1: leaves no active registry row, with the run closed completed and the ack persisted`), and passed 4 of 4 isolated solo runs. `heartbeat-unresponsive-recovery-bound.test.ts` went red in 2 of the 8 paired runs (2 and 3 cases) and in 3 of 6 isolated solo runs — so that file is load-*amplified*, not load-only, which the first sighting did not establish. Observed failure counts per run were 0/1/0/2/1/4/0/0: variable, never all cases, some runs fully green. The recorded `Measurement trap` above was checked and did not apply — the bundle is built by the config's `globalSetup` in a fresh worktree, and every collected path was package-relative, so no scratch-worktree copy was sampled.
- **Stabilization status — the prescribed rewrite has NOT been applied.** Nothing in this record's mechanism has been changed: `heartbeat-done-boundary-closure.test.ts` still waits with `await flushUntil(() => h.savedRuns.some((row) => row.status !== "active"))` at `:379`, `:396`, `:411` and `:422`, and each of those waits is still followed by a plain post-wait read — `h.agent.state` at `:399`, `terminalWritesFor(runId)` at `:405` and `:414`, `firstAcked?.status` at `:432`, `terminalWritesFor(run.id)`/`h.agent.state` at `:448`–`:449`. The sibling keeps the same shape reading `savedRuns.filter(...)` after a fixed `advanceTimersByTimeAsync(DRAIN_PROBE_MS)` at `:456` and `:474`. No timeout was widened, no retry added, no assertion relaxed or deleted, and no `.skip` was introduced; both files are byte-identical in the diff.
- **Disposition:** quarantined under the standing *quarantine on sight* rule, which grants no discretion on a second sighting. That makes this the branch the clause above did not intend: the ledger row and the vitest `exclude` landed **without** first applying the wait-condition rewrite, so "only if it still reproduces after that" is recorded as **superseded for the ledger half only**. It is not recorded as satisfied — nobody has observed the flake surviving the rewrite, because the rewrite has never been written.
- **What the deletion clock now requires (deadline 2026-12-14):** the rescue this card never attempted, namely the rewrite above — move each post-close assertion into the `flushUntil` predicate at all four wait sites, and the same class at the sibling's `:456`/`:474` post-advance reads — followed by a green repeat under load. A rescue that merely re-runs the file until it goes green is appeasement and does not discharge this; the open rewrite is the evidence. **Ownership is still unclaimed:** a task-execution session cannot file cards, so RUFU-1261 hands the rewrite over as its completion recommendation and no card owned it when this record was written. Whoever reads this before 2026-12-14 must open the owning card (or land the rewrite) — otherwise the ratchet deletes both files over a remedy nobody ever wrote.

<!--
FNXC:OverlapWaitSynchronization 2026-11-27-16:09 (RUFU-1079):
Recorded while landing the terminal-predecessor release, because the reds landed in the SAME area of the board
as the change and the honest question ("did the escape break the production chain?") has to be answered by a
revert experiment, not by confidence. It did not: the file is red on main with the change reverted.
-->

- **File:** `packages/engine/src/__tests__/overlap-resume-production-chain.test.ts` (11 cases; 4 red, 7 green)
- **Exact cases:**
  - `overlap resume production chain > uses the real terminal finalizer, FN-329 fan-out, durable drain, refresh, and transport (delivery-first)` — `AssertionError: expected 'held' to be 'succeeded'`
  - `... (settlement-first)` — same assertion
  - `... (restart-after-finalize)` — same assertion
  - `overlap resume production chain > keeps the released continuation held while another dependency remains unmet` — `AssertionError: expected undefined to be 'FN-D'`
- **Observed tree/SHA:** `main` at `fcad4f0e9c`, observed 2026-11-27 17:06–17:12 local (16:06–16:12 UTC), deterministic: 4 of 4 invocations red, both in a 7-file batch and as a solo run.
- **Pre-existence proof:** with `packages/engine/src/execution/overlap-resume-analysis.ts` and `packages/engine/src/executor/overlap-resume-gate.ts` reverted to `HEAD` in the same checkout, the file reported `Test Files 1 failed (1)` / `Tests 4 failed | 7 passed (11)` — the identical four cases. The RUFU-1079 escape is not the cause.
- **What the assertion actually reads:** a workflow continuation row that the chain expected to reach `succeeded` still reads `held`, and in the fourth case the held continuation's blocker id is `undefined` where `FN-D` was expected. That is a continuation-finalization question upstream of the overlap gate this file drives, and it names a real diagnosis someone owes the board — it is NOT a sampling race like the entries above.
- **Why recorded rather than quarantined:** the four cases pin the FN-329 fan-out and durable-drain contract end to end, and quarantining the file would evict the seven green cases with it. No timeout widened, no retry added, no assertion relaxed, no `.skip`.
- **What a second sighting should do:** open the continuation row the chain leaves `held` (its `blockedReason` and owning node) rather than re-running the file — the failure is deterministic, so the answer is in the row, not in a repeat.

<!--
FNXC:FlakeRegister 2026-12-07-21:30 (RUFU-313):
First sighting recorded during RUFU-313 landing verification. The red landed in an area the card
never touched, and the pre-existence proof is a revert experiment (base commit red too), not argument.
-->

## Entry: self-healing-maintenance-essential-segment essential-step budget race (first sighting)

<!--
FNXC:TestFlakeRegister 2026-12-10-10:25 (RUFU-1140):
This record was appended headingless: its bullets sat under the preceding `## Entry:` heading, so the register
parser attributed its File bullet to that other record and a future Status line written for that record could
leak into this one via the parser's pendingStatus arm. The heading restores the record's own identity; the
bullets are unchanged.
-->

- **File:** `packages/engine/src/__tests__/self-healing-maintenance-essential-segment.test.ts` (3 cases; 1 red, 2 green)
- **Exact case:** `maintenance essential segment (RUFU-1232) > runs every essential step on a pass whose budget is already spent` — `AssertionError: expected [ 'release-file-scope-holds', …(2) ] to deeply equal [ 'release-file-scope-holds' ]` (all three steps ran; only the essential one should have).
- **Observed tree/SHA:** `fusion/rufu-313` at `56f5647680` and base `e2c683c3be`, observed 2026-12-07 ~21:10–21:25 UTC in the RUFU-313 task worktree. Head-of-branch: 3 of 3 invocations red. Base commit (RUFU-313's `self-healing.ts` reverted via `git checkout e2c683c3be -- packages/engine/src/self-healing.ts`): 1 of 4 invocations green, 3 of 4 red — so the flake PRECEDES the branch and the two earlier green observations were luck, not a pass the branch lost.
- **Mechanism (read from the harness):** the case sets `maintenanceBatchBudgetMs: 1` and relies on `Date.now() - batchStartedAt >= 1` being true by the time the loop reaches the first rotating step. On an idle, fast host the essential step plus loop overhead completes inside one `Date.now()` tick, the budget check reads 0 >= 1 (false), and every rotating step runs. The test's premise ("a budget of 1 ms is spent before the loop's first check") is only true when the host is slow enough that at least one millisecond elapses — a real-time race the test cannot control without fake timers, which the RUFU-1232 record deliberately avoided ("Assertions are on COUNTS OF CALLS ... never on elapsed wall time").
- **Why recorded rather than quarantined:** quarantine is file-level and would evict the two sibling cases that pin the essential-segment walk and the cursor-rotation arithmetic (the whole RUFU-1232 invariant), over a `Date.now()` resolution race in one case. No timeout widened, no retry added, no assertion relaxed or deleted, no `.skip`.
- **Not in the merge gate:** the file is absent from the `engine-core` include allow-list in `packages/engine/vitest.config.ts`, so `pnpm test:gate` is unaffected.
- **What a second sighting should do:** make the budget deterministically spent before the loop starts — e.g. `vi.spyOn(Date, "now")` returning a fixed clock that jumps past `batchBudgetMs` after `batchStartedAt`, or a first rotating step whose `fn` itself advances the fake clock — keeping the count-of-calls assertions intact. Only if it still reproduces after that, add the `scripts/lib/test-quarantine.json` row plus the matching vitest `exclude`.

<!--
FNXC:FlakeRegister 2026-12-11-18:10 (RUFU-1422):
First sighting recorded during RUFU-1422 Step 3 verification, in a file the card EXTENDED (not
authored) - the new spec-render fallback cases and the pre-existing resilience cases share one pg
harness. The single red run carried no captured assertion message (the summary reporter frame was
not retained), so the exact assertion is recorded as unconfirmed rather than invented.
-->

## Entry: task-detail-prompt-resilience EISDIR-case single red under load (first sighting)

- **File:** `packages/core/src/__tests__/task-detail-prompt-resilience.test.ts` (11 cases; 1 red, 10 green)
- **Exact case:** the error frame points at `getTask PROMPT.md read resilience (task-write-API 500 regression) > returns the task detail (and mutations still work) when PROMPT.md cannot be read` (around `:50`); the assertion message itself was NOT captured (the failing invocation piped through `tail`), so this is recorded with the frame evidence only.
- **Observed tree/SHA:** RUFU-1422 worktree at `6c81814923`, observed 2026-12-11 ~18:05 local: one invocation reported `Tests 1 failed | 10 passed (11)`; the immediately following identical invocation (18:06) reported `11 passed (11)`, and an earlier package-scoped run at 17:5x also exited 0. Same bytes both ways - non-deterministic, load-correlated (two other verification runs had just finished on the host).
- **Why recorded rather than quarantined:** first sighting; the file holds 11 cases including the RUFU-1422 symptom-verification suite, and file-level quarantine would evict all of them over one unconfirmed red. No timeout widened, no retry added, no assertion relaxed or deleted, no `.skip`.
- **What a second sighting should do:** capture the full failure output first (`--reporter=verbose` or no `tail` filter) before touching anything; if it reproduces, attribute it to the shared pg harness (two `describe` blocks each build and tear down their own harness in one file) rather than to either case's assertions.

<!--
FNXC:FlakeRegister 2026-12-12-02:40 (RUFU-734):
First sighting recorded during RUFU-734 Step 7 verification. The red landed in a file this card did
not touch; the batch that surfaced it ran eight files at once, and the immediately following
narrower reruns of the same file (alone and beside its two sibling timeout files) were green.
-->

## Entry: workflow-step-timeout-run-audit lane-reach timing red under eight-file batch load (first sighting)

- **File:** `packages/engine/src/__tests__/workflow-step-timeout-run-audit.test.ts` (19 cases; 1 red, 18 green)
- **Exact case:** `task:workflow-step-timeout durable countability (RUFU-684) > keeps the disposition unchanged when the sink settles after its own bound` — `Error: lane plan-review never reached: primary session` at the `pump` helper (`:255`) inside `runUntilBothAttemptsExpire` (`:263`).
- **Observed tree/SHA:** RUFU-734 worktree at `83163c1c52` plus an uncommitted one-line fixture fix in `verdictless-pre-merge-gate-rerun.test.ts`, observed 2026-12-12 ~02:38 UTC: one eight-file batch invocation reported `Tests 1 failed | 151 passed (152)`; the standalone rerun (03:40Z) reported `19 passed (19)`, and a three-file timeout-family rerun exited 0. Same bytes both ways — non-deterministic, load-correlated (eight vitest files fanned out on one host).
- **Why recorded rather than quarantined:** first sighting; the file holds the RUFU-684 durable-countability suite (19 cases) and file-level quarantine would evict all of them over one load-correlated red in a case whose failure is a harness pump waiting for a lane to reach a session — a timing premise, not an assertion about the sink bound. No timeout widened, no retry added, no assertion relaxed or deleted, no `.skip`.
- **What a second sighting should do:** reproduce under the same batch load before attributing; if it reproduces standalone, inspect the `pump` helper's wait premise (whether `lane plan-review` can miss the primary-session window under host contention) rather than the disposition assertions.

<!--
FNXC:FlakeRegister 2026-12-13-09:17 (RUFU-847):
First sighting recorded during RUFU-847 Step 12 verification. The red landed in a file this card
EXTENDED (ledger lists + migration guards); the batch ran four pg-heavy files at once on a heavily
loaded host (llama-server, qemu VMs, two other fusion serve processes), and the immediately
following `-t`-filtered rerun of the same case was green in 12.6 s against the 15 s budget.
-->

## Entry: schema-applier 0039-upgrade baseline timeout under four-file pg batch load (first sighting)

- **File:** `packages/core/src/__tests__/postgres/schema-applier.test.ts` (118 cases; 1 red, 117 green)
- **Exact case:** `schema-applier: VAL-SCHEMA-001 final-schema parity (table counts) > upgrades a database recorded through 0039 with both lifecycle outbox tables` — `Error: Test timed out in 15000ms.` at `schema-applier.test.ts:1107` (a wall-clock timeout inside the full-baseline apply, not an assertion about the schema).
- **Observed tree/SHA:** RUFU-847 worktree at `dc0238d37a`, observed 2026-12-13 ~09:14 UTC: one four-file pg batch invocation (`task-target-repository.pg.test.ts` + `schema-applier.test.ts` + `archive-entry-serialization.test.ts` + `migration-wiring-integrity.test.ts`) reported `Tests 1 failed | 117 passed (118)`; the `-t`-filtered rerun of the same case at 09:16 UTC reported green in 12.6 s against the 15 s budget. Same bytes both ways — non-deterministic, load-correlated (four pg harnesses plus a saturated host).
- **Why recorded rather than quarantined:** first sighting; the file holds the entire migration-ledger and ceiling contract (118 cases, including this card's 0102/0103 ledger appends), and file-level quarantine would evict all of them over one load-correlated timeout in a case whose premise is a full baseline apply finishing inside 15 s. No timeout widened, no retry added, no assertion relaxed or deleted, no `.skip`.
- **What a second sighting should do:** reproduce under the same four-file batch load before attributing; if it reproduces standalone, measure the baseline apply duration on this host (the 0102/0103 `DO $$` guards add negligible SQL) and check whether the 15 s budget is simply below the host's real apply time — a budget question for the file owner, not an appeasement target.

<!--
FNXC:FlakeRegister 2026-12-17-14:15 (RUFU-590):
First sighting recorded during RUFU-590 Step 2 verification. The red landed in a file this card
created; the immediately following five identical invocations (one under the same fn_run_verification
scope) were green with the same bytes.
-->

## Entry: workspace-rename pg happy-path mirror sessionFile single red under load (first sighting)

- **File:** `packages/core/src/__tests__/postgres/workspace-rename.pg.test.ts` (6 cases; 1 red, 5 green)
- **Exact case:** `workspace rename (PostgreSQL integration) > happy path: pointers rebased, mirrors under the new root, one partition, ids/counts-only audit` — `AssertionError: expected undefined to be '/tmp/wsr-new-1797512732051/.fusion/sessions/KB-001.jsonl'` at `:181` (`expect(mirror.sessionFile)`): the mirror was written with the rebased `worktree` but without the rebased `sessionFile`.
- **Observed tree/SHA:** RUFU-590 worktree at `7ec579717d` plus the uncommitted Step 2 working tree, observed 2026-12-17 13:04 UTC: one `fn_run_verification` invocation (`pnpm --filter @fusion/core exec vitest run src/__tests__/postgres/workspace-rename.pg.test.ts --silent=passed-only --reporter=dot`) reported `Tests 1 failed | 5 passed (6)`; five subsequent invocations of the same command (including the identical fn_run_verification scope at 14:0x UTC) reported `6 passed (6)` with the same bytes. The phase-3 merge was instrumented in every green run and carried `sessionFile` in the written patch, and no async mirror writer exists in the store (`isWatching` is off in the harness), so the failing read premise (phase-1 mirror read without `sessionFile`) was never observed reproducing.
- **Why recorded rather than quarantined:** first sighting; the file holds the entire RUFU-590 symptom-verification suite (6 cases, all named in the card's Symptom Verification section), and file-level quarantine would evict all of them over one unconfirmed red whose failure mode is a single field missing from a deterministic write. No timeout widened, no retry added, no assertion relaxed or deleted, no `.skip`.
- **What a second sighting should do:** capture the full failure output (`--reporter=verbose`, no pipe filter) and re-read the phase-1 mirror (`store.taskDir(task.id)/task.json`) content at failure time before touching anything; if it reproduces standalone, the suspicion is the mirror-read-before-updateTaskAtomic ordering in `rebaseTaskPointers`, not the assertion.
