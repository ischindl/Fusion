---
title: RUFU-779 durable-write inventory refresh disposition
category: test-failure
module: "@fusion/engine"
problem_type: fixture-drift
---

# RUFU-779 durable-write inventory refresh disposition

<!--
FNXC:TestRatchet 2026-12-07-10:57:
A mandated completeness guard that stays red has no teeth, and the durable-write inventory stayed red for a
class its own runbook could not see: an unclassified public `TaskStore` member does not merely fail one row,
it makes `assertInventoryRegenerationInputs` refuse the *whole* regeneration, so the refresh the runbook tells
the reader to run was inoperable and the red looked like plain line drift. Requirement this record encodes:
(a) every public `TaskStore` member a widening adds must be named in `STORE_METHOD_CLASSIFICATION` or
`NON_WRITER_REASONS` in the same change that adds it, because the census gap is what silences the ratchet;
(b) a refresh may publish a green only with real lifecycle verdicts, never `pending:classify` rows; and
(c) every published count for this fixture carries the SHA and date it was measured at, because this file's
own readings went stale twice before this card.
-->

<!--
FNXC:TestRatchet 2026-12-07-13:57:
Third sync pass on one card is what turned this runbook rule into a measured loop: local main moved twice AFTER the
Step 0 sync, and each move re-opened the same guard. Two facts a refresher must expect. (1) A merge can grow the
pinned closure without adding one durable write: 377bc1786c added packages/engine/src/refusal-park-tokens.ts, which
the import walk pulls into the closure, so scannedModules moved 383 to 384 while entries stayed at 537. (2) A merge
can move every line hint without touching the closure at all. Reading only one axis is how a refresh ships a fixture
that the rebuild assertion still refuses. Both axes are generator output; neither may be hand-written.
-->

## Observed failure (immutable local reproduction)

Reproduced on a synced `main` at `709d406f12` on 2026-12-07 (07:0x UTC), from `packages/engine`:

```text
./node_modules/.bin/vitest run src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts --reporter=dot
```

`Test Files 1 failed (1)` / `Tests 5 failed | 3 passed (8)`, exit 1. An equivalent run through
`pnpm --filter @fusion/engine exec vitest run …` produced the identical counts. Verbatim failing assertions:

1. `pins derived writer surface and closure` — `AssertionError: task-store method is not classified as a durable writer or non-writer: expected [ 'archiveAllDone', …(7) ] to deeply equal []`
2. `is bijective by call-site id and fingerprint and fails closed on suspects` — `AssertionError: new durable write is not classified: expected [ …(534) ] to deeply equal [ …(518) ]`
3. `rebuilds a current manifest without changing it` — `Error: cannot regenerate inventory with unclassified TaskStore methods: archiveAllDone, archiveTask, archiveTaskAndCleanup, archiveTaskBackend, cleanupArchivedTasks, closeTaskOutsideWorkflow, getTaskRow, unarchiveTask`
4. `marks a missing call-site verdict pending and fails the lifecycle guard` — the same refusal
5. `carries every human verdict forward while replacing structural fields` — the same refusal

The three passing tests were `pins the provable-alias versus unprovable-receiver split`, `enforces final lifecycle, axes, observations, proofs, and out-of-frontier tuple` (the `pending:` guard, because the committed manifest carried zero pending rows), and `refuses regeneration when classification or receiver derivation is incomplete`.

**Ref.** `origin/main` is not an ancestor of this worktree's `HEAD`. `origin/main` sits at `eaa4917a19` (2026-12-03), 1618 commits behind local `refs/heads/main` and carrying one commit local `main` lacks, because publishing on this host is explicit configuration (RUFU-366 deleted the silent `origin` default) and the deploy path never pushes. Every measurement below therefore names its ref: **local `refs/heads/main`**, which **is** an ancestor of `HEAD`.

## Red class, and the three pre-refresh claims this card corrects

The failure was the **unclassified-surface** class, not the specification's "structure/line drift" class. That distinction determined the whole repair order: while any public member is unclassified, `assertInventoryRegenerationInputs` refuses, so the rebuild, pending-sentinel, and verdict-forwarding tests all die on the same refusal and the regeneration-driven repair cannot run at all.

Every number in the task specification was a reading taken at `86fd9aa49c`. Re-measured at the synced base `709d406f12` (2026-12-07), each was corrected:

| Specification claim (at `86fd9aa49c`) | Measured at `709d406f12` (2026-12-07) |
| --- | --- |
| `3 failed / 5 passed` | **`5 failed / 3 passed`** |
| writer set gained one method (273 derived vs 272 pinned) | **no writer-set gain existed**: derived and pinned both read 280 before classification; the eight unclassified members contributed 0 writers, so the drift that test 1 reported was the classification list, not the writer set. Post-classification both read **287** |
| 415 derived vs 432 stored call sites, "stored ids no longer derivable" | **518 stored, 534 derived pre-classification, 537 post-classification; 19 gained, 0 lost** — every stored id still derived |
| candidate trio `workflowDefinitionEpoch`, `workflowSelectionEpoch`, `workflowStateForMergeRequestState` | **retired as the delta**: the first two sit in `NON_WRITER_REASONS` (FNXC:WorkflowCacheEpoch 2026-10-11-22:51 / RUFU-584) and the third was already pinned |
| `lineHint` stale "12/12 sampled in `merger-ai.ts`" | **211 of 518** surviving rows carried a drifted `lineHint` and **6** a drifted `callSiteFingerprint` — derivable fields, refreshed by the generator, never hand-edited |
| `boostTask` possibly unpinned | confirmed already pinned by `64bb4c6dbf` (RUFU-312); **not** part of this delta |

## Drift table with per-delta commit attribution

All eight newly named members were attributed with `git log -S<name> -- packages/core/src/store.ts` plus the
occurrence count immediately before and after the named commit (this distinguishes *added* from *re-adopted*,
which a bare `-S | head -1` cannot: `archiveTaskBackend` and `getTaskRow` both have older upstream hits —
`getTaskRow`'s oldest hit is a substring of the unrelated `getTaskRowCount`).

| Delta | Introducing commit | Evidence |
| --- | --- | --- |
| `archiveTask`, `archiveTaskAndCleanup`, `archiveTaskBackend`, `archiveAllDone`, `cleanupArchivedTasks`, `unarchiveTask` unclassified | `0017a0738d` (RUFU-564, 2026-12-03) re-adopted them after `d3204c1eeb` (FN-295, 2026-09-05) removed the subsystem | `archiveTaskBackend` count in `store.ts`: `0` at `0017a0738d^`, `4` at `0017a0738d`. The census gap exists because at capture time the members were not in this fork at all |
| `closeTaskOutsideWorkflow` unclassified | `a0b35b5cc6` (RUFU-1144, 2026-11-30) | `store.ts` count `0` → `4` across that commit |
| `getTaskRow` unclassified | `47046468d7` (RUFU-1296, 2026-12-02) — **not** the archive family | its nearest census neighbour is the separate member `getTaskRowCount` (already a non-writer), so no existing entry covered it |
| writerSurface 280 → 287 | same seven writer classifications above | one `node` pass over both fixtures |
| writerSurfaceClassification 581 → 591 | this card | the 8 newly classified names plus `listArchivedTasks` and `resolveUnarchiveTargetColumn`, already named non-writers in the derivation and merely unpinned |
| scannedModules 363 → 383 (20 in, 0 out) | inherited from `main`, not authored here — includes `merge/completion-claim-evidence-guard.ts`, `review/review-verdict-surface.ts`, `self-healing/board-stagnation.ts`, `agents/heartbeat-session-decline.ts` | `git diff refs/heads/main...HEAD -- packages/engine/src packages/core/src` added **zero** durable-writer calls |
| entries 518 → 537 (19 gained, 0 lost) | per-module below | fingerprint-equality scan: **0 re-keyed rows**, so all 518 prior verdicts carried forward by exact `callSiteId` |
| `lineHint` refreshed on 211 rows, `callSiteFingerprint` on 6 | generator output, not hand edits | e.g. `agent-tools.ts::createTaskRetryTool::store.moveTask::#1` |

The 19 new rows by module: 6 in `agent-tools.ts`, 4 in `duplicate-marker-clear.ts` (`e3fbd2ebf5`), 4 in `merge/gate-reseed-budget-park.ts` (`3de517326a`, RUFU-958), 3 in `merge/pre-merge-gate-reroute-bound.ts` (`1e5362bcc3`), 1 in `executor/memory-capture.ts` (`8fcf4bdbaa`), 1 in `self-healing/expired-claim-reconciliation.ts` (`1b2c4f07b6`, RUFU-1222).

## Verdicts supplied for the newly opened rows

All 19 rows carry the full `out-of-frontier` tuple (`owningEntryPoint: "out-of-frontier"`,
`axis2Provisional: "out-of-frontier"`, `axis2Final: "not-applicable"`,
`observedInSuite: "no-suite-observation:lifecycle-only durable write"`,
`executionProof: "not-applicable:out-of-frontier"`, one `reachableDataStates` item, and `axis1Evidence` naming
`No call edge` with its caller list). None needed a follow-up card: no new row is `must-be-fenced`,
`indeterminate`, or `unresolved`, and the six pre-existing `unresolved` rows keep their inherited `FN-8958`.

Each verdict was read from source at this base, then independently re-corroborated: `merge/merger-ai.ts` and
`merge/auto-merge-finalization.ts` reference none of the six modules holding the new writes, and no file under
`packages/engine/src/merge/` calls any of the seven enclosing symbols
(`clearPromptStagingBuffer`, `stagePromptWriteBody`, `createTaskArchiveTool`, `createTaskUnarchiveTool`,
`createTaskCloseExternalTool`, `applyLiveCanonicalDuplicateClosure`, `appendDuplicateClosureHistory`,
`runTaskCapture`, `reconcileExpiredWorkItemClaims`). Closure membership is not a call edge — the pinned manifest
already classified the 8 rows in `merge/pre-merge-gate-reseed.ts` out-of-frontier at `refs/heads/main`, and the
two new `merge/` modules hang off that same re-seed and graph-failure lanes.

Store classifications were read from their implementations, not their names:
`archiveTaskBackendImpl`'s archive transaction in `packages/core/src/task-store/archive-lifecycle-2.ts`,
`cleanupArchivedTasksImpl`'s cold-snapshot upsert plus the project-row `DELETE` whose cascade purges documents
and artifacts (`packages/core/src/task-store/task-mutation-ops.ts`), `closeTaskOutsideWorkflowImpl`'s closure
record plus lane crossing (`packages/core/src/task-store/closure-ops.ts`), and `getTaskRowImpl`'s single
`readTaskRow` with no hydration, lock, or write (`packages/core/src/task-store/reads.ts`).

## Second sync pass: main moved while this card was in flight

The Step 0 sync landed on `026aaf1824`; by the time the refresh was committed, local `refs/heads/main` had advanced 7 commits (`69e07cfb66`..`853c1bff96`, RUFU-1296 / RUFU-1311 / RUFU-1322 work). The runbook's sync-first rule is what caught the residual drift, and merging before the final regeneration is what kept this branch from reverting whoever regenerated last: none of the 7 commits touches the fixture or the derivation helper, but two of them add 109 production lines to `packages/engine/src/execution/hold-release.ts`, a module inside the pinned merge closure.

| Delta introduced by the merge | Introducing commit | Evidence |
| --- | --- | --- |
| 7 `lineHint` values in `hold-release.ts` (1214→1225, 1212→1223, 4185→4275, 3843→3933, 3784→3874, 3903→3993, 3950→4040) | `4f219a1772` (RUFU-1296, +57/-6 in that file) and `141d5d31b4` (RUFU-1296, +52/-13) | `git show --numstat <c> -- packages/engine/src/execution/hold-release.ts`; the other five merge commits change that file by zero lines, which is why only these two are charged |
| rows, modules, writers, classifications, verdicts, `pending:` | **none** — regeneration after the merge moved only the seven line hints | `git diff` over the fixture shows seven changed `lineHint` lines and nothing else: zero `callSiteId`, `callSiteFingerprint`, `writer`, `ordinal`, `enclosingSymbolPath`, module or verdict-field changes, zero rows gained or lost |

Post-merge census at `7faa4a7a10` (2026-12-07, measured 12:1x UTC): **537 rows, 383 modules, 287 writers, 591 classification rows, `closureBoundary []`, 0 `pending:`**, with the same `axis2Final` split (455 / 51 / 25 / 6) as the pre-merge reading — the merge added no durable write, and `git diff HEAD...refs/heads/main` over `packages/engine/src` and `packages/core/src` shows the only added `store.updateTask` text in test mock assertions, not production calls.

The runbook's navigation table was re-derived mechanically at the same tree: it had drifted to 52 of the manifest's 56 `merger-ai.ts` rows, and the four tip-advance rows (`mergeAndReview>carryEpisodeAcrossTipAdvance`, `>invalidateEpisode`, and both `>recordTipAdvanceHistory` History writes) were appended from manifest fields in sorted position, with no verdict authored here.

## Third sync pass: main moved again before delivery

Between the post-merge commit and this record, local `refs/heads/main` advanced 5 more commits
(`3e62c6fd58`, `377bc1786c`, `6fe7f0853d`, `5d9ba67b87`, `6526c52a56`; RUFU-1296 / RUFU-707 / refusal-park-token
work). None of them touches the fixture or the derivation helper, but two edit modules inside the pinned merge
closure, so the committed line hints went wrong a second time and the closure gained a module. Regenerating at the
merged tree moved exactly this:

| Delta introduced by the merge | Introducing commit | Evidence |
| --- | --- | --- |
| `scannedModules` 383 -> 384 (1 in, 0 out): `packages/engine/src/refusal-park-tokens.ts` | `377bc1786c` (a refusal park token has one writer) added the 65-line module | the module holds no durable write (no `store.` reference in it), so entries stay 537; it reaches the frontier through the import walk from closure members that already carry pinned rows (`executor/execution-rearm.ts`, `executor/handle-graph-failure.ts`, `workflows/unclaimed-graph-work.ts`, and six others) |
| 5 `lineHint` values in `execution/hold-release.ts` (`issueRelease>doMove` 4275->4340, `publishPremiseReplan` 3933->3998 and 3874->3939, plus the two neighbours) | `3e62c6fd58` (RUFU-1296, +75/-10 in that file) | `git log --numstat 853c1bff96..refs/heads/main -- packages/engine/src/execution/hold-release.ts` charges exactly one commit |
| 7 `lineHint` values in `executor/execution-rearm.ts` (e.g. `attemptExecutionRearm store.logEntry` 628->635) | `377bc1786c` (+10/-3 in that file) | same numstat pass; the other three merge commits touch that file by zero lines |
| rows, writers, classifications, verdicts, `pending:` | **none** - 537 / 287 / 591 / 0 before and after | one `node` pass over both fixture blobs compared on `callSiteId + enclosingSymbolPath + writer + ordinal`: zero gained, zero lost, zero re-keyed, and the verdict-field tripwire over the diff is empty by construction (line hints and one module path only) |

Census at the delivered fixture `52658c0d88` (measured 2026-12-07 13:30 UTC): **537 rows, 384 modules, 287 writers,
591 classification rows, `closureBoundary []`, 0 `pending:`**, `axis2Final` 455 / 51 / 25 / 6 and `axis1`
455 / 76 / 6 unchanged, both arrays re-proved UTF-16 sorted by the same `node` pass rather than eyeballed.

## Local verification

Measured at `HEAD = 7faa4a7a10` on 2026-12-07 (11:50–12:16 UTC), all local, on the merged tree that carries the delivered fixture:

| Command | Result |
| --- | --- |
| guard file, env var unset | `Tests 8 passed (8)`, exit 0 |
| guard file with `FUSION_UPDATE_MERGE_INVENTORY=1` | `8 passed`, and `git status --porcelain` **empty** afterwards — the committed fixture equals generator output |
| guard + `merge-orphan-body-durable-writes.test.ts` + `workspace-durable-coordination.test.ts` + the 7 `hold-release-*` files main just changed (10 files, one run) | exit 0 |
| `pnpm lint` | exit 0 (74s) |
| `pnpm test:gate` | exit 0 (30s) — the curated blocking gate is untouched and green |
| `pnpm build` | exit 0 (71s) |
| `pnpm verify:fast` | `PASS — 80 step(s) green in 472.4s (no tests run)`, exit 0 — scoped typecheck + scoped builds + CLI build + dist-asset contract + built-artifact check + boot smoke |
| `check:nonlatin-tracked-text`, `check:fnxc-future-dates`, `check:no-comment-assertions-in-tests`, `check:changesets` | all exit 0 (0 future-dated stamps) |

Re-measured at the delivered tree `HEAD = 52658c0d88` on 2026-12-07 (13:28-13:36 UTC), after the third sync pass:

| Command | Result |
| --- | --- |
| guard file, env var unset | `Test Files 1 passed (1)` / `Tests 8 passed (8)`, exit 0 (11.5s) |
| guard file with `FUSION_UPDATE_MERGE_INVENTORY=1`, run twice | exit 0 both times, and `git status --porcelain` lists nothing but this card's own scratch directory - the committed fixture equals generator output |
| guard + `merge-orphan-body-durable-writes.test.ts` + `workspace-durable-coordination.test.ts` in one run | `Test Files 3 passed (3)` / `Tests 18 passed (18)`, exit 0 |
| `pnpm lint` | exit 0 (64s) |
| `pnpm test:gate` | exit 0 - 29 static validators, `engine-core` 33 files / 659 tests, gate lane 7 files / 255 tests, `pg-gate` 3 files / 13 tests **executed** (0 skipped), `ci-workflow` 84 tests |
| `pnpm build` | exit 0 |
| `pnpm verify:fast` | exit 0 (600s) |

The first `pnpm build` attempt inside the verification resource scope died by signal at 254s with no failing step;
it was re-run to completion rather than retried blind, and the rerun is the exit-0 result above. Same shape as the
earlier `verify:fast` signal death recorded below - the resource scope, not the pipeline, was the cause both times.

An earlier `pnpm verify:fast` attempt on this tree died by signal inside the verification resource scope at 493s without a failing step; it was re-run to completion rather than retried blind, and the rerun is the exit-0 result above. The pre-merge pass at `0d2a831487` measured the same gates green (lint, `verify:fast` 675s, `build` 86s, `test:gate` 36s); the numbers above are the post-merge re-measurement, which is the tree this card delivers.

Fixture census at `7faa4a7a10` (2026-12-07): 537 rows, 383 modules, `closureBoundary []`,
**0 `pending:` rows**; `axis2Final` = 455 out-of-frontier / 51 already-fenced / 25 benign-unfenced / 6 unresolved;
`axis1` = 455 out-of-frontier / 76 checkpoint-covered / 6 indeterminate; writerSurface 287,
writerSurfaceClassification 591, both arrays proved UTF-16 sorted by a `node` pass rather than eyeballed.
Baseline census at `refs/heads/main 026aaf1824` (2026-12-07): 518 rows, 363 modules, 280 writers, 581
classification rows, 0 pending. Verdict-field tripwire across the whole fixture diff: **0 verdict lines
removed**, 171 added (19 rows × 9 judgement fields), so no prior human verdict was rewritten; the post-merge
re-sync tripwire is empty by construction (line hints only).

The ratchet still bites: the guard test file carries **no diff at all** against `refs/heads/main`, and the two
fail-closed cases named there — `marks a missing call-site verdict pending and fails the lifecycle guard` and
`refuses regeneration when classification or receiver derivation is incomplete` (the hostile-input proof that the
derivation still throws) — are among the eight passing. Nothing was quarantined, skipped, widened, or deleted,
and no entry was added to `scripts/lib/test-quarantine.json`: this was a deterministic divergence, not a flake.

## Census state at delivery, and the live card this makes stale

The census gap that made this ratchet inoperable is **closed**: `FUSION_UPDATE_MERGE_INVENTORY=1` exits 0 at
`be5c540f15` (2026-12-07 14:06 UTC) and `pins derived writer surface and closure` is among the eight passing, which
is the only proof that matters, because `assertInventoryRegenerationInputs` refuses the rebuild while any public
`TaskStore` member is unnamed. Every name this card and its predecessors chased is now in the map: the eight
archive/closure/`getTaskRow` members this card classified, plus `diagnosePlanningLifecycleLock`,
`releasePlanningLifecycleLock` and `listPlanningLifecycleHolderSessions` (named since RUFU-600's repair).

That makes **RUFU-1037** ("Classify the three unclassified TaskStore methods so the merge durable-write inventory can
regenerate again", live in `todo` at measurement, zero gate result rows) stale in both of its populations: its own
History already records that its named trio was classified before it dispatched, and its corrected 8-method
population is what this card shipped. If it later dispatches from a `main` that does not yet carry this delivery and
regenerates, its squash merge reverts whichever refresh landed first - the collision this repository has measured
before on this exact file. It needs a rescope or a retirement decision, not an implementation; this card does not
own another card's lifecycle, so the finding is recorded here rather than acted on.

## Hosted-evidence rule

This record is a **local** verification and is not a hosted rerun. A later hosted pass may be recorded only with
its run ID and URL, source SHA, shard/job identity, retained artifact ID and digest, and the exact result of the
named assertions. Do not infer a hosted pass from the local green above. This file runs in engine affected tests
and the non-blocking full-suite push lane; it is **not** in the curated blocking `engine-core` merge gate and
must never be described as a merge-blocking CI gate.
