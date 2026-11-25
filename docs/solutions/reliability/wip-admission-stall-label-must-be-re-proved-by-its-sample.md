---
title: "A WIP-admission stall label inherited across a refresh must be re-proved by the sample that publishes it"
date: 2026-11-25
category: reliability
problem_type: reliability
module: "@fusion/core"
component: execution / hold-release WIP-admission park
tags:
  - wip-admission
  - hold-release
  - stall-reason
  - run-audit
  - operator-surface
  - honest-absence
symptoms:
  - "a held card's face says the next column is full while its own numbers show free slots"
  - "`sourceMetadata.wipAdmissionStall` carries `code: \"downstream-full\"` beside `occupants: 1, limit: 4`"
  - "the History line reads `gate: downstream-full, 1 of 4 slots held`"
  - "the operator cannot tell from the card whether this is a capacity wait at all"
applies_when:
  - "editing `wipAdmissionStallWrite`, `moreSpecificWipAdmissionGate`, or the hold/release publish loop"
  - "adding a gate code, an occupancy field, or a renderer that prints a fill"
  - "reasoning about RUFU-393's sharpening ladder or RUFU-372/RUFU-442's flood bound"
---

# A WIP-admission stall label must be re-proved by its own sample

## The invariant in one sentence

A gate label that a write did **not** measure may be published only while the counts that same write is
publishing still support it.

## The measured pair

Card RUFU-524 (project Fusion, measured 2026-11-10 around 20:01Z) carried, in one record:

```json
{
  "code": "downstream-full",
  "signature": "capacity|todo->in-progress",
  "poolId": "WF-001",
  "occupants": 1,
  "limit": 4,
  "nodeId": "hold-release-sweep",
  "stallCount": 5,
  "firstAt": "2026-11-08T18:34:19.599Z",
  "lastAt": "2026-11-10T12:18:27.019Z"
}
```

`1 >= 4` is false. The card face rendered "The WF-001 limit of 4 is full (1 in use)": the second clause
refuting the first, on the surface an operator actually watches. Occupancy could not have been full in the
last accepted pass either, because `countCapacitySlot` counts only non-terminal parks and skips
`isFailedWipPark`, and that project's live vocabulary at the same measurement was `todo 512`,
`in-review 2`, `in-progress 1` - no budget-column set reaches a limit of 4 from there.

## Why two sound rules made an unsound pair

Each rule was justified on its own:

- **RUFU-393** lets the gate label be *sharpened in place* (`moreSpecificWipAdmissionGate`, upward only), so
  a lazy fact-less witness - the graph's `scheduler-seam` arm - cannot erase the arm the sweep actually
  measured.
- **RUFU-442 / RUFU-372** freeze the episode's *identity* and its *counts*: the notice signature excludes the
  gate code, the pool id, and the occupancy numbers, because folding a fluctuating occupant count into wait
  identity would make every poll of a full pool a new wait and restore the audit-row flood the bound exists
  to prevent (measured there: ~3 rows/min, 16 536 rows for one card over 2 d 19 h).

What neither authorized was a **sharpened label surviving into a sample that disproves it**. On a refresh the
code is inherited while `poolId`/`occupants`/`limit` are overwritten from the newest sample, so an
"exhaustion" verdict and the two numbers that refute it are written into one record by one function.

Freezing the identity bounds the storm. Freezing an inherited verdict serves the lie. The fix keeps both
rules exactly as built and adds the one missing condition at the single writer.

## Where it is enforced, and why not per-renderer

The pair is written **once**, by `wipAdmissionStallWrite` (`packages/core/src/tasks/wip-admission-park.ts`).
That is where the rule lives: `wipAdmissionPublishedCode` resolves specificity as before, and when the
resolved code differs from the incoming observation code (i.e. it was inherited) and
`wipAdmissionPoolClaimProven` is false for the incoming numbers, the write publishes the arm the publishing
pass actually measured. `WIP_ADMISSION_POOL_EXHAUSTION_CODES` is an explicit allowlist of exactly
`downstream-full` and `column-capacity`, so a new code defaults to *not* claiming exhaustion.

The publish site must therefore hand the writer the sample it measured. `publishWipAdmissionHold`
(`packages/engine/src/execution/wip-admission-park.ts`) forwards the sweep's `poolId`/`occupants`/`limit`
raw; core's writer is the single place that filters them with `wipAdmissionCountsAreOwn` (RUFU-1059) before
storing. Filtering at the publish site as well — an earlier shape of that seam — silently disarmed this rule
on the sweep's own path: a pass refused by a readiness gate arrived with no numbers, so nothing refuted the
inherited `downstream-full`, and the card kept a label it had not earned while its dispatch stayed dropped.
Stored content is identical either way, because the writer asks the same predicate on the same inputs.

Relieving the invariant per-renderer is the second-authority defect RUFU-372 removed: a chip that refused
the pairing while the writer still produced it would leave the contradiction in the durable episode, the
History line, and run-audit, with only one of the four surfaces honest. Renderers may only refuse to
**over-claim**, never re-derive which gate bound - so `capacityGateFactsSentence` re-uses the writer's own
arithmetic through the exported `wipAdmissionCountsDisproveFullness` rather than restating `occupants < limit`
a second time.

## The surfaces that must agree

| Surface | Producer | What it must never say |
| --- | --- | --- |
| Card face stall chip | `deriveWipAdmissionStall` -> `stallReason.ts` | "the limit is full" beside `occupants < limit` |
| Card History line | `announceWipAdmissionPark` | `gate: downstream-full, 1 of 4 slots held` |
| Run-audit row | `task:workflow-run-suspended` | an exhaustion `stallCode` beside `capacityOccupants < capacityLimit` |
| In-process sweep memo | `heldSince` / `trackHeld` | (unchanged - it already reports only THIS pass's reason) |

Three operator surfaces, one measurement. Absence is a different claim from fullness and keeps its own
honest-absence rules: `capacityPoolId: null` means no pool was consulted, never an empty one; an absent
`capacityHeldBy` renders "not recorded" while an empty array renders an empty pool; counts absent or
non-finite disprove nothing, which is what keeps a fact-less witness from dulling a genuine exhaustion label.

## A label correction, not a clock reset

The relabel touches `code` and nothing else. `firstAt`, `stallCount`, `signature`,
`WIP_ADMISSION_STALL_REFRESH_FLOOR_MS`, and the key-preserving `sourceMetadataPatch` write are untouched, so
the age claim and the 4-records/hour/card bound survive exactly as RUFU-393 shipped them. Restarting the
clock as a side effect of relabeling would have traded a false label for a lost wait duration.

The consequence the change was really for is a lifecycle one: `wipAdmissionParkDefersGraphEntry` reads
`downstream-full` as "nothing to run", so a card whose real arm was `awaiting-planning` could have its
planning dispatch dropped on the strength of a verdict it no longer held.

## Deliberate non-goals

- **RUFU-853** - capacity fields *absent* on a scheduler-seam row. Here the fields are present and
  contradictory; absence is that card's surface, not this one.
- **RUFU-629** - documentation over-attributing a cause to the sweep mirror.
- **RUFU-758** - the merged refusal vocabulary that folds arms into `move-rejected-or-no-slot`.
- **RUFU-896** - the acquisition loop and its delivered-file-evidence sentence.
- **No backfill sweep.** A stale episode on a real card self-heals on the next accepted refresh and clears at
  the move seam, which `clearWipAdmissionPark` owns. A second lane clearing episodes is how episode
  ownership gets lost.
- **No new i18n key.** The card-face fix is a render guard over existing sentences, because
  `stall-catalog-values.test.ts` requires every `stall.*` leaf to be non-empty in all seven locales. A new
  key would therefore arrive untranslated in six of them and turn that guard red on a card that ships no
  translation. Measured on the delivered tree the guard is GREEN (`ko`, `zh-CN` and `zh-TW` all carry
  translated `stall.wip-admission-throttled.facts.*` values, 9/9 passing), which is the opposite of the red
  baseline this card was specified against - the leaves got translated upstream in the meantime, and the
  reason not to add a key is the seven-locale requirement itself, not an existing hole.

## Two things that will bite the next author

1. **`pnpm build` is the only check that sees the browser barrel.** The dashboard's `@fusion/core` vite alias
   resolves *only* to `packages/core/src/types.ts`, so a new pure helper exported from `index.ts` but not
   re-exported there fails the rollup trace while typecheck and vitest stay green through the package barrel.
   That is how this fix was broken for one commit.
2. **A bound's counter-proof can hide inside a label assertion.** RUFU-558's inertness case proves the cadence
   bound is not keyed on the episode code, and its teeth are the `reserveCalls` counts at the pass where the
   row still reads the rank-4 label. Only its trailing assertion demanded that label *survive* a refresh whose
   sample read 0 of 4. Fix the stale sentence, never the bound.
