---
title: "A closure verdict declared in the disposition table but never emitted by the classifier makes every squash-landed card unclosable"
date: 2026-12-06
category: reliability
problem_type: reliability
module: "@fusion/core"
component: task-store/closure + merge/closure-worktree-proof
tags:
  - closure
  - operator-closure-park
  - squash-merge
  - landing-proof
  - patch-id
  - declared-vs-produced-value
  - RUFU-466
applies_when: |
  A card whose delivery is provably in main still refuses to close, or any change touches the
  closure worktree gate, its verdict union, or the landing-proof probes.
---

## The symptom

`fn_task_close_external` refuses a card whose delivery is already in `main`, under a valid operator
order, and the refusal sentence sends the operator to a merge that would duplicate landed work.

Live measurement (2026-12-06, this repository): card `RUFU-958` delivered commit `3de517326a`, which
is an ancestor of `main` (`git merge-base --is-ancestor` exits 0). No merge lane ever ran for the card,
so `mergeDetails.mergeConfirmed=false` and `commitSha=null`. Its branch tip was several commits ahead
of `main` because the project lands with `always-squash` and the pre-squash commits are never rebased
away. The closure gate refused on `commits-ahead`.

That shape is not an edge case. Under the project default `directMergeCommitStrategy="always-squash"`,
"N commits ahead of main" is the NORMAL state of a delivered card, so the door refuses the whole
population it is supposed to serve.

## The mechanism, in three reads

1. `packages/core/src/task-store/closure-ops.ts` measures only `git rev-list --count <base>..HEAD`.
   There is no containment read in that file and none in `packages/core/src/merge/closure-worktree-proof.ts`.
2. `classifyClosureLeg` in `packages/core/src/merge/closure-worktree-proof.ts` is the SOLE producer of
   `ClosureLegVerdict`, and it evaluates the commit count BEFORE it reads content. A positive count
   returns `commits-ahead` and the content branch below it is never reached, so a card that landed is
   refused without ever being asked whether it landed.
3. `packages/core/src/workflows/closure-disposition.ts` declares `already-landed` in the verdict union,
   lists it in `CLOSURE_PROVED_VERDICTS`, and maps it in `CLOSURE_REFUSAL_CODE_BY_VERDICT`. No code
   path produces it. The table answers for a verdict the classifier cannot emit, which is the
   `RUFU-466` defect (a declared value with no owning producer) pointed the harmless-looking direction.

## Why a green grep is the wrong check

Grepping the literal `"already-landed"` returns hits in six production files and proves nothing. Five of
them are engine seams (`engine/executor/merge-rearm.ts`, `engine/executor/worktree-verify-invariants.ts`,
`engine/merge/pre-merge-gate-reseed.ts`, `engine/notification/unrun-gate-park-notice.ts`,
`engine/workflows/workflow-merge-nodes.ts`), each carrying its own union or outcome type, and NONE of
them is a `ClosureLegVerdict`. Every one of those seams proves landing from a RECORDED merge
(`task.mergeDetails?.mergeConfirmed`), which is exactly the input the stuck card lacks: a card that
landed by hand or by an operator reset has no recorded merge. The closure path needs a content proof,
which is a different measurement.

Corollary, and the reason this entry exists: a green grep is evidence that the question must be asked
with a TYPE ("which union emits this value?"), never evidence of absence or presence.

## The two probe traps that mint false verdicts

- **A per-commit rule cannot prove a squash landing.** Per-commit `patch-id` never matches a squash
  landing; only the branch's aggregate NET-DELTA patch-id can. So a probe that iterates commits reports
  "not delivered" for a card that is delivered. `RUFU-1170` reached the same conclusion for
  `reconcile-vanished-task-dirs` from the other direction (an ancestry distance count that no
  squash-landed branch can ever fall to, so delivered cards were filed as lost work).
- **A tip-only path set is not a net delta.** The core landing probe
  (`packages/core/src/merge/default-branch-landing-proof-probe.ts`, `measurePatchEquivalence`) measures
  post-image blob identity over the paths of ONE sha (`git show --format= --name-only --no-renames`).
  Handed a tip that is N commits ahead, the earlier commits' content is never measured, so a genuinely
  delivered card reads `absent` and the probe mints the very false non-delivery claim the door exists
  to prevent. Coverage must include a fixture with TWO commits ahead where one touches a path the tip
  does not; a fixture whose content is only the tip's paths cannot tell the two readings apart.
- **Package boundary.** The aggregate net-delta classifier lives in `@fusion/engine`
  (`createUnmergedCommitProbe`, `packages/engine/src/notification/vanished-task-detection.ts`). Core
  never imports engine (AGENTS.md, circularity), so a closure-path fix in core must implement its
  containment read CORE-LOCAL. "Reuse the existing tool" is not implementable as written across that
  boundary, and the boundary check is `grep 'from "@fusion/engine"' packages/core/src` (zero hits).

## Rules for the author of the fix

1. The `already-landed` arm is reachable only AFTER the content leg has answered `clean`,
   `regenerable-ignored`, or `ignored-only`. `dirty` is first in `REFUSAL_PRECEDENCE` and `commits-ahead`
   is second; putting the new arm at the `commits-ahead` position would let a squash-landed card with
   uncommitted deliverable dirt walk through the door that exists to guard exactly that dirt. Ordering
   is a safety property, not formatting.
2. The new containment input is a REQUIRED field on the observation interface, never optional. The
   interface is exported and the leg literal is constructed in several surfaces outside the only
   real-code builder, so an optional field means a forgotten fill silently reads `commits-ahead` and
   typecheck cannot see it. This is the same hazard `RUFU-1063` records for a shared predicate that
   takes an optional liveness input: an omitted optional reads the refusing branch.
3. Assert the completeness of the disposition table in BOTH directions: the table answers for every
   verdict the classifier can emit, AND every table key has a producer or a comment naming it a future
   arm. Counting only `Object.keys(...)` keeps a producer-less key green forever.
4. The refusal sentence must name the state it actually measured and its remedy must belong to that
   class: containment read false names landing; containment read true with another bar refusing names
   checkout hygiene and never a re-land; the read unavailable says it could not measure and never
   asserts non-delivery. A count-based sentence sends an operator to merge work that is already done.
5. Keep the tri-state: an unprobed read is `null`, never a `0` or a `false`. Absence of evidence must
   not become proof of absence.
6. Do not anchor a fixture on a sha or a count read off a live card. `fusion/rufu-958` was measured at
   8 commits ahead at 06:50Z and at 0 commits ahead at 10:40Z after a branch reset, while the delivery
   fact (the ancestor relation) was unchanged. Construct the shape in the fixture instead.

## Where the carrier lives

The remedy is tracked as arm 3 of `RUFU-1327` (which already owns the fence-discharge arms 1 and 2 of
the same closure door), not as a new card. This entry records the measurement and the traps; the card's
description carries the acceptance criteria.
