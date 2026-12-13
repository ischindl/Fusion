---
title: "A Code Review REVISE naming its corrections in notes (remediation=null) must still reach the remediation node"
date: 2026-12-13
category: reliability
problem_type: reliability
module: "@fusion/engine"
component: executor / graph-failure remediation routing
tags:
  - code-review
  - remediation
  - review-revision
  - backward-move
  - lifecycle-containment
  - resume-placement
symptoms:
  - "Card stays in in-review with status null and pending steps after a Code Review REVISE"
  - "History line: remediation was not scheduled"
  - "task:resume-placement-mismatch with shape pin-behind-column"
  - "In-review stall code flips from awaiting-review-revision to merge-blocker after 6 h"
  - "merge door refuses: task has incomplete steps"
applies_when:
  - "Routing, guarding, or refactoring the review-to-WIP backward move decision"
  - "A reviewer names corrections in the verdict notes rather than structured findings"
  - "Any change to hasPendingReviewRemediationWork / hasScheduledReviewRemediationWork consumers"
---

# Code Review REVISE with `remediation: null` and backward routing

## The measured incident (2026-11-20)

A card whose Code Review row read `status=failed`, `verdict=REVISE`, `remediation=null`,
`remediationArchivedAt=null`, `bypassedBy=null`, with 701 characters of concretely named
corrections in `notes`, never reached the `code-review-remediation` node. It stood in
`in-review` with `status=null`, pending steps, and the merge door refusing
`task has incomplete steps` — for 7 h 40 min without a live session, through eight
`awaiting-review-revision` stall surfacings and then `merge-blocker` surfacings after the
6 h `REVIEW_REVISION_PARK_DEFER_HORIZON_MS` horizon elapsed. The graph failed at
`code-review-step` with `automatic recovery cannot move 'in-review' backward`, then wrote
`remediation was not scheduled`, and `resolveResumePlacement` — resolving from the column
because the card never moved — placed it at `browser-verification` while the IR pin said
`code-review-remediation` in `in-progress` (the RUFU-300 `pin-behind-column` shape).

The same day, a second card (RUFU-782) with the same verdict shape DID receive
`Lifecycle move: in-review -> in-progress (backward) - Code Review REVISE requested
implementation fixes [source=engine]`. The difference was not policy but a preliminary
the first card did not fill — the backdoor keyed on `remediation` provenance that the
verdict writer never stamps.

## Why the shared helper misled under `reopen-trailing`

The verdict writer (`fn_record_review_verdict`) and the remediation appender are not one
transaction (RUFU-447). A reviewer who names corrections in `notes` authors a real `REVISE`
with no `step.remediation` provenance and no `remediation` row field. Under
`stepReopenPolicy: "reopen-trailing"` (`builtin:coding`), the broad predicate
`hasPendingReviewRemediationWork` can read an ordinary pending planning step as
"remediation already exists" — so the graph-failure guard skips the producer, the bounce
refuses with `refused-no-remediation`, and the card freezes with pending work and no owner.
The shared predicates' meanings were frozen for their stall-classifier consumers
(`remediation-steps.ts` FNXC notes); the fix reuses the shipped seams instead of changing
them.

## The RUFU-516 absorption timeline

RUFU-516 (done, merged 2026-12-08, commit `761af31c`) landed the guard split this class
demands:

- `reviewRemediationProducerShouldRun` (arms a-d, `handle-graph-failure.ts`) — arm c
  invokes the producer when the remediation round is unproven, so a notes-only REVISE no
  longer reads "remediation already exists" from an ordinary pending step.
- `isReviewRemediationRoundProven` (`optional-step-revision.ts`) — the episode-proven
  bounce license; degrades OPEN on an absent failing row, by design.
- `missingCodeReviewFixSteps` (`append-review-remediation-steps.ts`) — the deterministic
  fallback that authors a structural `Fix:` step for a REVISE without usable findings, so
  notes-named corrections produce at least one step with round provenance.
- `classifyReviewLaneRemediationDecline` — the cause vocabulary that replaced the
  self-contradicting park sentence.

This card (RUFU-1120) measured the end-to-end incident shape on the current tree and
found every surface green: Branch A (regression lock + documentation, no runtime change,
no changeset). The lock is
`packages/engine/src/__tests__/review-revision-null-provenance-backward-routing.test.ts`
(plus the `pin-behind-column` incident-shape assertion in `resume-placement.test.ts`,
whose placement authority is owned by RUFU-1157).

## The invariant

A card with an authored `REVISE` verdict whose IR pins a remediation node must be either
(a) moved backward to that node through the sanctioned reason
`code-review-revise-remediation`, or (b) held by exactly one named owner (a park or a
sweep claim with a durable History line naming it). The third state — no park, no owner,
pending steps — is a defect and is forbidden by test. The licensing evidence is the
authored verdict plus the published remediation round (episode marker or structural
`Fix:` step), never step provenance and never `remediation` row provenance alone. The
graph retains no backward authority: any routing change lives at the producer and the
round publication, never at the column boundary (FN-9243).

What must NOT change: the 6 h defer horizon and `isAwaitingReviewRevision` (the horizon
behaved correctly in the incident — what was missing was anything doing the work after
it); the verdict-less leg (RUFU-217 fused predicate, byte-identical answer); the
verification-failure and merge-fix REVISE decisions (`review-unchanged-tree-loop.test.ts`
and `unrun-pre-merge-gate-wedge.test.ts` are the polarity controls); operator holds
(`paused`/`userPaused`/`autoMerge:false`), live sessions, proven live owners, and the
RUFU-351 `operator-task-hold` decline code — none may be rerouted.

## Exemplar fate

The intake's named live exemplar, card id RUFU-556, no longer exists as that card: the id
has been REUSED by a different, delivered card (landed 2026-11-21, `fce8f3a4`, re-measured
at planning time via `fn_task_show`). Future readers must not hunt the stale id; the test
fixture above is the exemplar.

## How it is tested

`review-revision-null-provenance-backward-routing.test.ts` reconstructs the exact incident
shape on a mock store (code-review row `failed`/`REVISE`/real fingerprint/`remediation:
null`/non-empty notes; trailing-only pending steps; IR pin `code-review-remediation` in
`in-progress`; empty task log) and asserts, in order: policy resolves to
`reopen-trailing`; the graph-failure guard evaluates arm c true and invokes the producer;
after round publication the bounce does not return `refused-no-remediation` and
`moveTaskWithLifecycleReason(..., "code-review-revise-remediation")` is called; the routed
card's steps carry the round's provenance; `resolveResumePlacement` does not place the card
at a column-derived non-remediation node while the remediation pin stands; ZERO
`task:review-remediation-declined` rows; no `remediation was not scheduled` write; no
`paused`/`status: "failed"` write for the routed shape. The already-stranded variant is
pinned at the holder-disposition level (Step 3 of the card): recovery surfaces either
claim it or a named holder owns it, never neither.