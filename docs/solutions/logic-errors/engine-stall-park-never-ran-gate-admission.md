---
title: "Engine stall-park over a never-ran pre-merge gate had no admission path: two private pause dictionaries in one hall"
date: 2026-12-03
category: docs/solutions/logic-errors
module: "engine/merge/pre-merge-gate-reseed + engine/self-healing"
problem_type: logic_error
component: self_healing_sweep
root_cause: duplicate_admission_predicate
resolution_type: code_fix
severity: high
related_components:
  - "packages/engine/src/merge/pre-merge-gate-reseed.ts (classifyUnrunGatePark, isRecoverableUnrunGatePark, rerouteUnrunPreMergeGateToReview, seedPreMergeReviewIfIdle)"
  - "packages/engine/src/self-healing.ts (routeUnrunGateParkBackToReview, recoverMergeableReviewTasks, stall watchdog park sentence)"
  - "packages/core/src/tasks/in-review-stall.ts (paused early return, IN_REVIEW_STALL_DEADLOCK_* composition)"
  - "packages/core/src/merge/pre-merge-approval.ts (findUnrunRequiredPreMergeStepIds, owedVerdictSkip)"
tags:
  - self-healing
  - pre-merge-gate
  - stall-park
  - recovery-admission
  - pause-dictionary
applies_when: >
  A review-lane card stays failed+paused with no repair owner, or a self-healing sweep refuses a
  card that its own seed lane is written to admit, or you are about to share one pause predicate
  across two recovery halls.
---

## Symptom

A card in review whose single required pre-merge gate produced **zero** result rows was parked by
the engine's own stall watchdog (`paused: true`, `pausedReason: "in-review-stall-deadlock"`,
`status: "failed"`) and nothing ever repaired it. The card also *looked* like an operator's break: it
wore a pause badge, and Retry was not the way out. The identical card with nothing paused repaired
itself on the next pass, so the pause was the only variable.

## Ground truth, measured before any edit

1. The never-ran hall has **two** candidate filters and a seed route, and each decided the pause in
   its own vocabulary:
   - `classifyUnrunGatePark` vetoed `task.paused === true` outright.
   - `isRecoverableUnrunGatePark` compared `task.pausedReason` to its own
     `IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON` literal and additionally required
     `task.error.endsWith(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)`.
   - `rerouteUnrunPreMergeGateToReview` admitted the deadlock pause only behind
     `options.allowDeadlockPark === true` **plus** raw `pausedReason` equality — and this hall never
     passed the flag.
2. `seedPreMergeReviewIfIdle` (the no-verdict route, the reference behavior) already admitted exactly
   this pause through the canonical `isEngineAuthoredInReviewStallPark`, and its note says the reason
   the predicate exists is that a card must not be stuck in its own pause.
3. Consequence: the class was **born unreachable** — every filter discarded the card before the one
   seed that can lift the pause was reached, and the release write cleared no pause field.

## Root cause: the duplicate-dictionary failure mode

One rule — "is this pause the engine's own live stall park?" — was written three times, and only one
copy was correct. Each recovery author wrote the pause check its own hall needed at the time, so the
correct rule lived in the seed lane while the two filters that run *in front of it* kept stale local
copies. Nothing fails lint, typecheck, or build when admission dictionaries disagree; only the card
that nobody repairs shows it, hours later, on a live board.

The invariant this record ships: **no site whose only evidence is the persisted park sentence may
hold a private pause rule.** Ask the canonical predicate, or name in code why you must not.

## How to tell an engine-authored park from an operator hold

`isEngineAuthoredInReviewStallPark(task)` (`packages/engine/src/merge/pre-merge-gate-reseed.ts`)
requires three facts together, which is what makes it safe to let a self-healing lane lift a pause:

1. `task.paused === true` and `task.pausedReason === IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON`;
2. the row's `error` still **starts with** `IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX` — so a park whose
   error was later overwritten by an unrelated failure is *not* this class;
3. the stall observation clause the watchdog itself composes.

Anything else — `userPaused`, `deletedAt`, `autoMerge: false`, a different `pausedReason`, an
overwritten error — is an operator hold and stays a hard refusal. `paused` alone carries no
information about who wrote it; the composed error sentence is the fingerprint of the author.
`task.paused === true && !isEngineAuthoredInReviewStallPark(task)` is the admission idiom to copy.

## Why the release write must clear the pause fields

`routeUnrunGateParkBackToReview` used to write `{ status: null, error: null, mergeRetries: 0 }`, which
was safe only because its candidate filter guaranteed no pause could reach it. Once admission widened,
that partial write became a **zombie park**: the error is gone, the card is still `paused`, and
`getInReviewStallReason` in `packages/core/src/tasks/in-review-stall.ts` early-returns for a paused
card — so the stall authority can never notice, and the pause is never lifted again. Any write that
clears a park's terminal fields must clear the pause pair it made reachable, in the same
`updateTaskAtomic`:

```ts
{ status: null, error: null, paused: false, pausedReason: null, mergeRetries: 0 }
```

The same rule generalizes: whenever you widen a candidate filter, grep for the write that follows it
and ask which fields the old filter guaranteed were dead.

## When a shared pause predicate must NOT be adopted

`isRecoverableUnrunGatePark` deliberately keeps its own pause arm, and canonicalizing it would strand
cards permanently. Two measured reasons, both of which must hold before anyone re-litigates this:

- **Its population contains prose the canonical predicate refuses by design.** A never-ran park whose
  error is the `AUTO_MERGE_RETRY_REJECTED: …` wrap over a deadlock pause does not start with the
  deadlock prefix, so `isEngineAuthoredInReviewStallPark` returns false for it — and this hall is its
  **only** owner (`unrun-pre-merge-gate-wedge.test.ts` carries the green pair of legs). Adopting the
  canonical predicate there would make both halls refuse it, and because the stall classifier
  early-returns on a paused card, that pause could never lift itself.
- **Its deciding act is not the sentence at all.** The hall re-proves the live blocker through
  `getTaskMergeBlocker({ ...task, status: undefined, paused: false }, …)`; it deliberately ignores
  stale error text, so importing a prose-reading predicate would make it newly dependent on the very
  prose it discounts.

So the rule is not "one predicate everywhere", it is "**no sentence-only site may hold a private
rule**". A hall that re-derives the fact from live rows may keep its own arm; say so at the site.

## How to prove a self-healing symptom test is discriminating when two halls claim one class

The naive symptom fixture — bare blocker tail plus deadlock pause — was **green on `main`**: the
earlier hall already repairs that shape and its own write already clears the pause pair. A symptom
test that passes before the fix proves nothing. The discriminating recipe:

1. Build the shape the earlier hall **hands off**. Give the card a second required gate whose latest
   row carries an authored verdict: the live blocker then answers the gate-named
   `buildPreMergeGateApprovalBlocker(gateId)`, not the bare never-ran sentence, so the earlier hall's
   masked re-proof `continue`s and the card falls to the classifier that vetoes the pause.
2. **Assert the other hall's own admission premise inside your test** — assert that its re-proof
   returns the gate-named sentence and therefore *not* the bare blocker. That is the proof the repair
   could only have come from the hall under test.
3. Run every new assertion on the pristine tree before touching production code and record the failing
   assertion. A new assertion that is already green is a wrong fixture, not a passing test.
4. Keep the unpaused leg as a pair control (repaired before *and* after) so the pause is provably the
   only variable, and keep the wrapped-park control unmodified as a non-regression witness.

Assemble the watchdog sentence from `IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX` plus the composition the
watchdog itself uses; never hand-type a copy, or the fixture tests your typing.

## What shipped, and where each surface is pinned

Two classes landed under this card. The second one (class **RUFU-1212**, the ownerless terminal
`skipped` required gate) arrived through code-review remediation rounds because this card was itself
a live instance of it — its `code-review` row sat `skipped`, verdict-less, with no `bypassedBy`, and
no lane could re-run the gate, so the only lever was a human waiver over unread content. It is listed
here so the diff and the plan do not contradict each other; a future change to either class should
reference RUFU-1212 for the owed-verdict half.

| Surface | Change | Pinned by |
| --- | --- | --- |
| `classifyUnrunGatePark` | pause decided by `isEngineAuthoredInReviewStallPark`; content arms untouched | `pre-merge-gate-reseed.test.ts` truth table, `unrun-pre-merge-gate-wedge.test.ts` |
| `rerouteUnrunPreMergeGateToReview` | keeps `allowDeadlockPark` as the caller-intent half; pause half canonicalized (deliberately refuses a deadlock-reason park whose error was overwritten) | `pre-merge-gate-reseed.test.ts` refusal-reason rows |
| `isRecoverableUnrunGatePark` | **unchanged** — protected wrapped-park and drift-park shapes pinned so a later canonicalization fails a test | `pre-merge-gate-reseed.test.ts` exception rows |
| `routeUnrunGateParkBackToReview` | passes `allowDeadlockPark: true`; release clears `paused`/`pausedReason` beside the terminal fields, under the classifier-guarded drift check | `unrun-pre-merge-gate-wedge.test.ts`, `stall-park-release-guard.test.ts`, `stall-park-release-arm-census.test.ts` |
| `PreMergeApproval.owedVerdictSkip` | third recovery-routing signal, disjoint from `verdictLessFailed` (`failed`-only) and `missing` (zero rows); never an approval, merge door refuses byte-for-byte | `packages/core/src/__tests__/verdictless-skipped-required-gate.test.ts` |
| `countMergeGateReroutesInWindow` + the two ceilings moved to core | the owed-verdict `skipped` class has no row-side ledger, so exhaustion reads RUFU-588's `mergeGateRerouteEpisode` register; one home for the numbers, same 3-per-15-min values | `verdictless-skipped-required-gate.test.ts`, `merge-gate-unrun-refusal-bounded.test.ts` |

Nothing here adds a budget, a threshold, a run-audit event, a metadata key, a park-shape value, or a
lifecycle move. The re-route ceiling keeps its values; `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS` is
untouched; a `missing` (never-ran) target stays unbudgeted at the seed by design and is bounded by the
hall's three-drop starvation loop instead.

## Reconciliation steps for the next author in this area

1. Grep the hall for pause decisions (`grep -n "pausedReason" packages/engine/src/merge/pre-merge-gate-reseed.ts`)
   before adding a candidate filter; a third vocabulary is how this record was written.
2. Widen admission only together with the write that follows it, and re-run the release-bound tests —
   a guard that was defense-in-depth becomes load-bearing the moment admission widens.
3. When two halls can claim one card, prove which one owns it from inside the test rather than from a
   comment, and run the fixture red first.
4. Prefer the canonical predicate at a sentence-only site; keep a local arm only where the deciding act
   re-derives the fact live, and record the population it protects at the site.
