---
title: "Two projections of one delivery row disagreed, and the waiter was refused by the release that freed it"
date: 2026-11-27
category: reliability
problem_type: reliability
module: "@fusion/core, @fusion/engine"
component: overlap-wait / file-scope synchronization
tags:
  - overlap
  - file-scope
  - delivery-proof
  - merge-details
  - resume-gate
  - projection-parity
symptoms:
  - "a card waiting on a landed predecessor fails every dispatch with `Delivered file evidence is not yet available for overlap synchronization`"
  - "the refusal repeats at a steady rate through engine restarts and manual Retry (33 in one hour, 73 in the next on RUFU-366)"
  - "the predecessor is `done`, its work is on the base branch, and `overlapPredecessorRelease` answers `delivered` for it"
  - "the card keeps its worktree, branch registration, and file-scope lease while making no progress"
  - "the refusal arrives before Preflight, so no step ever runs and no log line explains what evidence was missing"
---

# Symptom

A card whose file-scope overlapped a finished predecessor was refused at the starting line on every dispatch:

```
OverlapResumeSynchronizationError: Delivered file evidence is not yet available for overlap synchronization
```

The predecessor had landed. Its row answered `delivered` at admission, which is the face that moves a waiter to
the front of the acquisition queue. And still the waiter refused - not once, but on every heartbeat, through
engine restarts and manual Retry, holding its worktree, its branch registration, and its file-scope lease the
whole time. On RUFU-366 the same sentence reached History 33 times in one hour and 73 times in the next.

# The two projections

`tasks.merge_details` is one stored row that two lanes read:

1. **Admission**, `overlapDeliverySnapshots` + `hasConcreteOverlapDelivery` in
   `packages/core/src/tasks/overlap-wait-release.ts`, feeding `overlapPredecessorRelease`'s `delivered` face and
   the store's wait reconciliation.
2. **Resume**, `deliveryEvidenceFromTask` + `analyzeOverlapResume` in
   `packages/engine/src/execution/overlap-resume-analysis.ts`, reached from the executor's gate via
   `synchronizeOverlapWaitBeforeExecution`.

Lane 1 was core's. Lane 2 kept **its own** reading of the same fields, and the two spellings of "did the holder
deliver?" had drifted into three (the release face, the reconciliation's inline clause, and the engine's
projection). The engine's version computed `noOp` itself, and its third branch

```ts
if (details.landedFilesCaptureFallback === "attribution-failed" || details.landedFiles === undefined) {
  return [{ ..., landedSha: details.commitSha, evidence: "unavailable" }];   // no `noOp` on this path
}
```

could therefore never carry a no-op claim. `analyzeOverlapResume`'s old test
`unknown = evidence === "unavailable" || (!noOp && paths === undefined)` then reported an unknown delivery, and
the gate threw `delivery-unavailable` / `OVERLAP_DELIVERY_UNAVAILABLE_ERROR` -> `step-failed`.

# The class of holder that fell through

RUFU-504's **commit-free landing record**, written by `self-healing.ts`'s empty-input-approval finalize and its
workspace commit-free discharge:

```ts
{ mergedAt, mergeConfirmed: true, noOpMerge: true, noOpReason: "zero-commit-discharged:empty-input-approval", mergeTargetBranch }
```

`commitSha` and `landedFiles` are **deliberately** absent - "a tip SHA is evidence about a branch, not a landing
this card authored". Core reads that as `noOp: true` and calls it concrete, so admission released the waiter.
The engine read it as `evidence: "unavailable"` with no sha and refused it.

**Why nothing could repair it:** the gate's freshness probe `missingDeliveries` only ever tests a delivery that
*has* a sha (`repositoryDeliveries = deliveries.filter((d) => d.repository === repository && Boolean(d.landedSha))`).
With no sha there was nothing to prove, so `missing` stayed empty, the `freshness-unproven` path - the one path a
refresh, a fetch, or a rewritten-SHA reconciliation could clear - never ran, and the only exit left was the
unrepairable `delivery-unavailable`. A refresh could not help; a Retry re-entered the same line.

**The second divergence, same row, opposite direction:** the engine's workspace branch read only
`workspaceLandedShas`, so a holder carrying `workspaceLandedFiles` with no per-repository sha fell through to
repository `"."`. The gate then filtered deliveries by repository and **discarded** the delivery, leaving an
empty list to reason over. Reproduced in the fix's red run as `expected [] to deeply equal [ 'repo-b' ]`.

# The fix

One exported core predicate, read by every consumer:

```ts
export function overlapDeliveryIsSettled(delivery: OverlapWaitDeliverySnapshot): boolean {
  if (delivery.noOp === true) return true;
  if (delivery.evidence === "unavailable" && !delivery.landedSha) return false;
  return hasConcreteOverlapDelivery(delivery);
}
```

* Exported from **both** core barrels (`index.ts`, `index.gate.ts`), together with
  `overlapDeliverySnapshots` and `hasConcreteOverlapDelivery`. The gate barrel had no export from that module at
  all while engine production modules already value-imported `OVERLAP_DELIVERY_UNAVAILABLE_ERROR` from it, so
  under the `engine-core` vitest alias those imports had no binding. The module pulls in only `../types.js` and
  `./tasks/file-scope-lease.js`, which both barrels already reach, so no new module entered the gate's graph.
* `deliveryEvidenceFromTask` is now a **derivation** over `overlapDeliverySnapshots` plus the path normalization
  and repository order that file always applied. It no longer computes `noOp` or `evidence`.
* `OverlapDeliveryEvidence extends OverlapWaitDeliverySnapshot`; `OverlapLandedPath` derives from
  `OverlapWaitLandedPath` and adds only the analysis-local `diff`. Exported names are kept, so every existing
  importer compiles unchanged.
* `analyzeOverlapResume`'s first line became `unknown = deliveries.some((d) => !overlapDeliveryIsSettled(d))`.
* The store's inline clause `!hasConcreteOverlapDelivery(d) || (d.evidence === "unavailable" && !d.landedSha)`
  became `!overlapDeliveryIsSettled(d)`, and the fourth hand-rolled spelling in
  `recordOverlapBlockerResetInTransaction` became `.filter(hasConcreteOverlapDelivery)`.

# The reviewed consequence (looks like a loosening, is not)

A `landedSha`-bearing delivery whose file capture failed (`landedFilesCaptureFallback: "attribution-failed"`)
is now **settled**. What protects a resuming card was never the file list - it is the gate's independent
freshness proof (`includesCommit` on the sha, plus FN-429 rewritten-delivery reconciliation). The file list only
ever produced a briefing, so an unattributable list costs a waiter its context, never its safety. Pinned at the
seam in `overlap-resume-freshness.test.ts`: a sha-bearing delivery with no file list recaptures, and if the sha
is not an ancestor of HEAD it refuses through **`freshness-unproven`** (repairable), never
`delivery-evidence-unavailable` (not repairable).

The one direction that stayed strict: `unavailable` **without** a sha keeps refusing even if it lists files.
Unreachable from any writer, and its bias is fail-closed.

# Where the invariant is pinned

* `packages/core/src/__tests__/overlap-delivery-settlement.test.ts` - every holder shape against both the
  settlement predicate and the admission face, the reviewed ordering exception, and both barrels.
* `packages/engine/src/__tests__/overlap-resume-delivery-authority.test.ts` - the retired reading reconstructed
  verbatim as a negative control (per-shape table: `admitted` vs `retiredRefused`), plus gate-level symptom
  tests over a real git worktree.
* `packages/core/src/__tests__/postgres/overlap-wait-release-delivered-faces.pg.test.ts` - the commit-free
  holder released through the production store seam against a real database.
* `overlap-resume-entry-points.test.ts` keeps the fail-closed no-evidence arm, now beside the settling arm, so a
  change to one has to face the other on the same screen.

# Forensics notes (measured, not assumed)

* **Writer census** before ordering the clauses. Does any writer pair `landedFiles: []` with
  `landedFilesCaptureFallback: "attribution-failed"`? One writer emits that fallback
  (`captureRebaseLandedFilesForTask`'s catch arm in `merger.ts`), it runs only inside
  `if (!isEmptyCommit && !mergeWasEmpty && recordedSha)`, and `commitSha: recordedSha` is written into the same
  object - so the fallback always carries a sha. Every other `landedFiles: []` writer also stamps its own no-op
  flag (`noOpMerge` in `self-healing.ts` 17892/18073/18094 and `merger.ts` 6630/7850/8149;
  `noOpVerifiedShortCircuit` in the rebase capture fast-path), so it settles on the no-op clause, not on the
  empty list. That correction also fixed a wrong sentence in RUFU-469's own comment block, which claimed an
  empty `landedFiles` is refused by `hasConcreteOverlapDelivery` - its second clause is `Array.isArray(paths)`,
  which accepts `[]`.
* **`landedFiles` that is not an array throws today.** `overlapDeliverySnapshots` maps it without an
  `Array.isArray` guard. This is not a divergence: the retired engine reading called `.map()` on the same value
  and threw in the same place, so both projections refused alike. The shared normalizer is RUFU-1028's pending
  finding, deliberately not folded into this card.
* **Route matters.** The divergence is reached through the gate's **legacy fallback** (an episode whose
  `observation.deliveries` is empty, so the gate reads the holder row via `deliveryEvidenceFromTask`). A freshly
  published episode carries core's snapshot and already settled. RUFU-1035's lane-resolution rewrite plausibly
  changed which route a commit-free holder takes; both routes are now pinned.
* **Red-before evidence**: run against the Step 1 commit, 4 of the 8 new authority tests failed, including the
  exact production sentence thrown at `overlap-resume-gate.ts:371` and the workspace delivery arriving as an
  empty repository list. All 8 green after the derivation.
* **Pre-existing red at the same base** (`2760925275`, verified by detaching, not by stashing):
  `store-overlap-repair-lanes-resolved.test.ts` (5), `overlap-wait-release-vacant-holder.pg.test.ts` (1), and
  `overlap-resume-production-chain.test.ts` (4). None is this change; none was appeased.
* The produced cards (RUFU-366, RUFU-293) recorded their `mergeDetails` under an earlier build, and no tool
  surface exposes a task row's `mergeDetails`, so the holder shapes are reconstructed from the writer sites -
  which is why the tests enumerate shapes rather than replaying rows.

See also `docs/solutions/reliability/delivered-file-evidence-acquisition-wedge.md` (RUFU-373, the same sentence
from the acquisition side) and `docs/architecture.md` -> *One authority for the settlement question*.
