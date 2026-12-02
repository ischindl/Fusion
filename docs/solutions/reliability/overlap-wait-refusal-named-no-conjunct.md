---
title: "An overlap wait withheld with no named conjunct reads as a wait that is still owed"
date: 2026-12-02
category: reliability
problem_type: reliability
module: "@fusion/core, @fusion/engine"
component: overlap-wait release / self-healing / graph-failure exhaustion arm
tags:
  - overlap-wait
  - file-scope
  - self-healing
  - attribution
  - pg-test-lane
  - stale-fixture
symptoms:
  - "a large set of `todo` + `status=\"queued\"` cards names one predecessor that is `done`, checkout-free and delivered"
  - "every one of those cards carries the identical History line `File-scope overlap wait is still unsatisfied — in-place retry budget exhausted`"
  - "none of them carries a line from the release family (`Overlap wait released behind …`, `Cleared obsolete overlap/dependency indicators`)"
  - "the episode row behind the marker churns `revision` every pass with no phase change and no task-row write"
  - "the marker does not fall even though every release conjunct the predicate reads is answered"
root_cause: "the refusal sentence was one fixed string with no conjunct in it, and the release pass's own withholdings (bounded read, per-card throw) resolved to silence, so a wait that was spent, a wait that was owed, and a pass that never looked were indistinguishable from every durable surface"
resolution_type: product-fix
applies_when: "diagnosing a board full of queued cards naming one holder, changing `overlapPredecessorRelease` or its callers, or touching the overlap release sweep's refusal paths"
---

## The shape (RUFU-1133)

A board where 107 cards sit `todo` + `status="queued"`, 97 of them naming one predecessor. That predecessor
is `done`, its `worktree` and `workspaceWorktrees` are NULL, and its `mergeDetails` carries an attributed
landed commit with 22 landed files. Read against the release rule, every conjunct answers: it is in no WIP
lane, it holds no checkout, and it has a concrete delivery snapshot whose evidence is settled. The cards are
therefore not owed anything.

Each of them nonetheless repeats, every dispatch, one sentence with no conjunct in it:

```
File-scope overlap wait is still unsatisfied — in-place retry budget exhausted
```

and none of them carries a single line from the release family. Four questions a reader then has, and none of
them is answerable from the card: is the holder still executing? did it finish and keep its checkout? is its
delivery evidence unusable? did a release pass ever look at this card?

## What the census actually said (M1..M4)

Discriminating the mechanism BEFORE writing code is the whole lesson of this card. The spec's Step 2 was
scoped to "close the release seam", and that scope was wrong:

| Claim | Verdict | Evidence |
| --- | --- | --- |
| **M1** the release seam cannot answer / never clears the marker | **refuted by fixture, zero survivors** | a pg suite driving the production lane `reconcileReleasedOverlapWaits(store, () => false)` over the census shape released marker + queue gate in ONE pass in all five durable-record states (pending `observed`, retired `ready`, consumed `delivered`, `cancelled`, no row) and in the mixed-workflow shape |
| **M2** a pending-obligation re-write (`holdRefusedAcquisition`) re-parks them | **not these cards** | that writer's queue signature is `overlap-acquisition:<reason>:<episodes>` and every one of the day's rows named a different, legitimate live wait; the 107 carry `file-scope:<holder>` with zero acquisition rows |
| **M3** a reviewer revalidation re-seed | **not these cards** | no `revalidate` decision on any of the 107 episodes (`receipt` NULL on samples) |
| **M4** a scheduler/classifier lane re-derives the marker, or the periodic release lane never reaches them | **the residual, owned elsewhere** | the `revision` churn with no phase change is `transitionQueuedEpisode`'s no-write arm, which still observes inside its transaction; the sweep's own release audit row had not been written for days while RUFU-1132's execution-entry witness kept landing elsewhere. Periodic-pass starvation is RUFU-1298; the attempt budgets behind it are RUFU-673 |

Writing "M1 is closed" first and testing second would have produced a second release predicate beside a
correct one — the exact divergence class RUFU-1038 exists to prevent. The shipped deliverable is therefore
**attribution plus a ratchet**, not a new release face.

## The trap that hid the population from every existing test

Every fixture in the release family seeded its waiter in a **WIP lane**, whose release half is the `resumeIf`
arm. All 107 survivors wait in the **intake lane** with `status="queued"`, whose release half is
`values.status = null` gated on `!overlapRemains && !blockedRemains`. A green suite said "this is covered"
while the only shape on the live board was unrepresented. When a census contradicts a green suite, the suite
is describing a different board.

## `sourceMetadata.fileScope`, not `task.fileScope`

Reproducing overlap requires an intersecting declared scope, and the intersection is computed from
`sourceMetadata.fileScope`. The top-level `task.fileScope` column was NULL for **every** card on the measured
board, so a repro that sets it produces a silent false negative: no overlap, no wait, no bug, and a
confidently wrong "cannot reproduce".

## The two halves, and the sentence on the card

RUFU-1132 established that a file-scope wait has two halves: the `project.task_overlap_waits` episode (the
half that refuses work at acquisition) and the task-row `overlapBlockedBy` marker (the half the board
displays). This card adds the third thing a withheld wait needs — a sentence that says **which conjunct** is
unmet, or says honestly that none is:

- `describeOverlapWaitUnmet` (`packages/core/src/tasks/overlap-wait-release.ts`) returns a closed token
  union: `holder-lane:wip`, `holder-checkout-retained`, `delivery-unproven`,
  `delivery-evidence-unavailable`, `vacancy-unprovable`, `lane-vocabulary-unresolved`,
  `release-refused-unclassified`. It is a **derivation** over `overlapPredecessorRelease` plus
  `overlapDeliveryIsSettled`, so an explanation cannot disagree with the door it explains. An empty list
  means satisfied, and nothing may be inferred beside it.
- `lane-vocabulary-unresolved` is load-bearing rather than defensive: RUFU-882's guard makes an absent lane
  bag refuse the lane faces, so a holder whose workflow cannot be read is held by absence-of-knowledge.
  Naming it is the only way a withheld release reads as an infrastructure question instead of a delivery
  question.
- The executor's exhaustion arm now has three dispositions: satisfied → a line naming the predecessor, its
  column, and the true remaining condition (its release pass has not run); unmet → the pinned sentence plus
  the tokens; unreadable or marker-less → the pinned sentence byte-for-byte, because
  `overlap-wait-graph-routing.test.ts` pins it and a card with nothing to attribute must not be narrated.
  The arm still writes no status, no error, no counter, and never releases from the dispatch path.
- The release sweep says which bounded read arm lost, and a per-card reconciliation throw writes one deduped
  `Overlap recovery deferred` History line. `log.warn` is not a board surface.
- Both new writes ride `logDiagnosticOnce` (RUFU-643): an appending `logEntry` bumps `updated_at`, which kept
  the idle watchdog and merge-quiescence clocks permanently open on a card whose only activity was
  announcing that it is stuck.

## "Released" is not "reached execution"

Clearing a marker is worth nothing if the card still cannot be claimed. That half needed no new authority:
the single existing classifier `evaluateUnclaimedGraphWork` answers `owned-elsewhere` /
`queue-release-sweep` while the marker and the queue gate stand, and answers `terminal-node-orphan` with
`action: rearm, owner: execution-rearm` (WIP lane) or `action: replan, owner: triage` (intake lane) once
`reconcileTaskOverlapWaits` has cleared both. Pin that transition rather than adding a second reachability
path.

## Verification note: a green pg lane that ran nothing

The pg harness self-skips when its target is unreachable — and **still exits 0**. The default
`FUSION_PG_TEST_URL_BASE` (`postgresql://localhost:5432`) refuses the handshake this process can make, while
the reachable server is the one `DATABASE_URL` names (a different port, with credentials). So a first run of
the whole overlap-release family reported zero tests and exit 0, which is zero coverage, not a pass. Point
the base at the `DATABASE_URL` server's host:port and the same command executes and reports
`lane=test:pg-gate … executed=13 skipped=0 verdict=passed`.

The same unset variable produces two opposite-looking shapes, and both were measured here: a `pgDescribe`
suite **silently skips and exits 0**, while the engine's `reliability-interactions` lane **fails loudly** with
`PostgresError: password authentication failed for user "<role>"` and a remediation sentence naming
`pnpm pg:test:up`. Neither shape is a code defect, and neither is a verdict about the assertions.

Two consequences worth remembering:

1. **A pg claim must name which of its three states it measured** — executed, skipped for want of a database,
   or refused by provisioning. `pg-gate execution evidence` exists to be read.
2. **A pg file that never ran carries stale assertions with it.** Two fixtures in the same release family had
   rotted unnoticed: one asserted that an unattributed aggregate receipt leaves the episode untouched, which
   RUFU-1232's terminal discharge had already made false; the other asserted a raw `getTask` row against
   `overlapBlockedBy: null`, while `rowToTask` hydrates a NULL column to `undefined`. Both files are now
   green and both assertions state the current truth. Fixtures that have never executed are not evidence;
   they are latent lies.

## Foreign red found on the way

Three reds measured here are NOT this class and are recorded so the next reader does not re-spend the time:

- `overlap-wait-cycle.pg.test.ts` (2 cases) fails identically with this card's core files reverted to base —
  cycle naming/breaking is a different owner.
- `pnpm check:lane-wiring` exits 1 on 12 files, and the report is byte-identical at the merge base with this
  card's sources reverted: base-side ratchet drift, none of it in the overlap family.
- The pg suite's default target (above) is an environment defect, not a test defect.
- `packages/engine/src/executor/handle-graph-failure.ts` is already past the `check:line-count` hard cap on
  `main` (2259 lines against a 2000 cap). This card's arm first grew it to 2331; the attribution is now a
  separate module (`overlap-wait-exhaustion-notice.ts`) so the god-file grows by 13 lines instead of 72. The
  file's own split is a dedicated follow-up, in the precedent of FN-7028/FN-7029, not a side quest inside a
  release-attribution card.
