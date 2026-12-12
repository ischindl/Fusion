---
category: test-failures
module: testing
date: 2026-12-11
problem_type: deterministic-red
component: dashboard-board-tests
severity: medium
applies_when:
  - "Dashboard board test files fail deterministically on main with no owning card"
  - "A behavior change landed and only some of its test fixtures were updated"
  - "A component mock renders affordances production no longer passes"
  - "A bare-render fixture stops matching the resolved props the production caller supplies"
tags:
  - vitest
  - dashboard
  - board
  - stale-test
  - stale-fixture
  - bisect
  - rufu-907
---

# Three deterministically red dashboard files on main: bisect, then fix the stale tests

RUFU-907 inherited three dashboard test files that failed **deterministically** on `main` —
`Board.test.tsx`, `ListView.test.tsx`, and `board-mobile.test.tsx`. They were not flakes, so
"Quarantined on Sight" had no subject; a file-level quarantine would have evicted 80+ passing tests
per file for a handful of red ones. Each failure group was bisected to its introducing commit and
closed the only way AGENTS.md allows: **stale tests/assertions corrected in the same batch, or the
product fixed**. All four groups turned out to be stale-test/stale-fixture failures; no production
regression existed.

## The four groups and their introducing commits

| Group | File | Cases | Introducing commit | Verdict |
|---|---|---|---|---|
| A | `ListView.test.tsx` (`ListView unmapped-workflow self-heal`) | 7 | `ce7b3a7aee` — perf(RUFU-479): repair lane metadata without a whole-board scan | Stale assertions (pre-RUFU-479 call shape) |
| B | `Board.test.tsx` (`multi-lane board (U9, flag ON)` create controls) | 3 | `aa0482b422` — feat(FN-367): Alpha dashboard official | Stale tests (mock-fed prop production stopped passing) |
| C | `board-mobile.test.tsx` (`TaskCard mobile` edit button) | 2 | `0db4bf4d83` — feat(FN-391): split description editing | Stale fixtures (missing resolved `taskColumnFlags`) |
| D | `ListView.test.tsx` (status-null running Plan Review badge) | 2 (new, found at tip) | `2d9087f340` — fix(RUFU-616): durable claim holds a capacity slot only with proof or a bound | Stale fixtures (dead-lease shape) |

Each candidate was measured against its direct parent in a detached checkout: candidate red on the
group, parent green, both verified ancestors of `main`. The apparent date paradox (candidates older
than the green point `eb7eef49d5`) is resolved by the merge topology: the candidates are ancestors
of `main` but NOT of the green point — they entered via lane branches merged in later, which is why
the green point stayed green while these commits already existed.

## Group A — the mock keyed on a call shape the production code stopped sending

`ce7b3a7aee` changed the unmapped-workflow repair from
`refreshBoardWorkflows({ forceFresh: true, taskIds })` to
`refreshBoardWorkflows({ taskIds, partial: true })` in `useUnmappedWorkflowRefetch.ts`. Every
assertion and all three mock branches in the seven-case group still selected on
`options?.forceFresh === true`, so the repair call never matched and each case counted zero calls —
`expected +0 to be 2` and friends. The live contract test `board-workflows-partial-merge.test.tsx`
forbids `forceFresh` on the partial path, so the fixtures encoded a pre-RUFU-479 shape.

Fix: re-keyed all seven assertions and the three mock branches onto `{ taskIds, partial: true }`,
keeping each case's own behavioral claim (one bounded repair fetch per suspect signature, the
attempt cap, the corrected render) and re-keying the negative case at the end of the group rather
than dropping it — a dropped negative silently stops guarding. The `forceFresh`-keyed force path in
`useBoardWorkflows.test.ts` and `workflow-selection-cross-surface.test.tsx` was deliberately left
untouched: it is still live.

## Group B — a mock-fed prop production stopped passing, with vacuous negatives

`aa0482b422` (FN-367) removed Board's `onNewTask` forwarding: the Header now owns the sole New Task
action and the per-column button is gone (`Column.tsx` carries the decision comment). The test
file's own `Column` mock kept mirroring `data-has-new-task` and a `mock-new-task-*` button fed by
`onNewTask`, so three cases asserted a prop production no longer passes: the button never rendered
(`Unable to find an element by: [data-testid="mock-new-task-intake"]`) and every "no" assertion was
**vacuously green** — the negative arms were already passing for the wrong reason before the
positive arms broke.

Fix: retired the subject-free `onNewTask` arms from the file's `Column` mock and rewrote the three
cases onto the surviving create-column contract — quick-create presence, the resolved workflow id
(`data-default-workflow-id`), and the callback the surviving affordance actually fires
(`handleWorkflowQuickCreate` / `handleAggregateWorkflowQuickCreate`). The bare-variant button (a
quick-create click naming no `workflowId`) now drives the resolution fallbacks, so the asserted
workflow id is the resolution result, not an echo of the click payload. The dead production prop
chain (`BoardProps.onNewTask`, the `_onNewTask` destructure, `Lane.tsx`'s `onNewTask` spread) was
reported, not removed — removal is out of scope for this card.

## Group C — a bare-render fixture that is not a real surface

`0db4bf4d83` (FN-391) changed `TaskCard`'s `canEdit` from `isFieldEditableColumnRole` to
`isDescriptionEditableColumnRole`, whose legacy fallback resolves only the `ideas` id. The
`board-mobile.test.tsx` fixtures render `TaskCard` bare in `column: "todo"` with no
`taskColumnFlags`, so no "Edit task" button rendered and the cases failed before their tap claims
could run. Every real caller (`Column.tsx`, `WorktreeGroup.tsx`, `DockTaskList.tsx`, the right-dock
controller) passes `taskColumnFlags`; **a bare render is not a real surface**.

Fix: added the resolved trait following the in-repo green precedent
(`taskColumnFlags={{ intake: true, manualIntake: true }}` from `TaskCard.test.tsx`), keeping both
mobile invariants intact (the tap opens the inline editor and does not open task detail; the pen is
present, named, and a touch target). The third originally-named case — the
`.inline-create-priority-select` CSS assertion — had already been legitimately retired by
`ca02340a19` (RUFU-515) before this card: its subject was deliberately deleted upstream, so it was
recorded, not resurrected. The collection count of 35 (not the card's 36) is that retirement, and
it is the honest number.

## Group D — a time bomb the introducing commit defused everywhere but two fixtures

`2d9087f340` (RUFU-616) made `hasLiveWorkflowStepLease` delegate to `classifyReviewLease` with the
`PLAN_REVIEW_LEASE_STALENESS_MS` floor: a `pending` lease is live only with an owner AND a `startedAt`
inside the floor. The commit fixed its shared factory in `taskActivity.test.ts` but missed two
component fixtures in `ListView.test.tsx` (plus the paused negative beside them) that hardcoded
`startedAt: "2026-07-11T12:00:00.000Z"` with no `leaseOwner` — the exact claim-left-behind shape
the change stopped counting, so `agent-active` never landed. These two cases were green at the card
base and only broke at tip; they were found by running the files at tip, not named by the card.

Fix: each fixture now states a lease owner and a per-call fresh clock, so the cases cannot rot
again. The paused negative beside them got the same live-lease treatment so its assertion actually
proves the pause guard instead of passing vacuously.

## The traps worth reusing

1. **A mock-modeled affordance is not a real surface.** When a component mock mirrors props
   (`data-has-new-task`, `mock-new-task-*`), a production change that stops passing the prop turns
   every positive assertion red AND every negative assertion vacuously green at once. Retire the
   mock arm and rewrite onto the surviving contract; a green negative over a deleted subject guards
   nothing.
2. **A bare-render fixture is not a real surface either.** When production resolves a trait from
   props the fixture omits (`taskColumnFlags`), the legacy fallback silently picks a different
   branch. Copy the resolved-trait shape from the green precedent instead of guessing.
3. **A commit that changes a call shape owns every mock branch that keys on the old shape.** Grep
   for the old literal (`forceFresh`, dead-lease fixtures) across the package in the same batch —
   the sibling red file found by this sweep (`board-quickcreate-workflow-lane-visibility.test.tsx`)
   is the same class one file away.
4. **A date-pinned fixture is a time bomb.** Any fixture whose liveness depends on a staleness
   floor must carry a per-call fresh clock, or it will pass until the floor crosses it and then
   fail forever — deterministic red, invisible to flake rules.

## Method notes

- Bisect was per file (not per window), in throwaway detached checkouts; the primary checkout was
  never moved off `main`.
- Identical test names and ordering on two trees do not prove identical cause: the failure text was
  compared byte-for-byte at base and tip per case (all persistent cases identical wording), and the
  classification came from reading the introducing commit's diff, not from dates.
- No quarantine entry, no vitest `exclude`, no widened timeout, no retry, no `.skip`, and no
  loosened assertion was introduced. Every rewritten assertion was mutation-checked: the temporary
  mutation (reverting the hook to `forceFresh`, restoring the forwarding, removing `taskColumnFlags`)
  made the group fail again with the original message, and the revert restored green.

## Out-of-scope findings recorded for follow-up

- `board-quickcreate-workflow-lane-visibility.test.tsx` is red at tip with the same Group A root
  cause (repair mock keyed on `forceFresh` at `:443-444`); same fix shape, one file outside this
  card's scope.
- `TaskCard.test.tsx` carries four pre-existing failures (status-null running Plan Review / optional
  gate badges) from the same RUFU-616 dead-lease fixture class as Group D; not caused by this card.
- Dead production prop chain: `BoardProps.onNewTask` and the `_onNewTask` destructure in `Board.tsx`
  and `Lane.tsx`'s `onNewTask` spread have no consumer after `aa0482b422`. Report-only; removal is a
  separate decision.