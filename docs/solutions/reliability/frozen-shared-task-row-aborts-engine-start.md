---
title: "A frozen shared task row made engine start throw and the project looked alive while dead"
date: 2026-11-30
category: reliability
problem_type: reliability
module: "@fusion/engine"
component: startup-recovery / task-store reads
tags:
  - engine-start
  - frozen-read
  - task-store
  - merging-status
  - startup-sweep
  - test-blind-spot
symptoms:
  - "`Failed to start engine for project <id>: Cannot assign to read only property 'status' of object '#<Object>'`"
  - "`[serve] cwd project engine failed to start — falling through: Cannot assign to read only property 'status'`"
  - "one project has no scheduler, no heartbeats and no merge enqueue while its `agent_runs` rows still read `status = 'active'`"
  - "only SOME projects die, and the difference is board state, not configuration"
  - "the whole suite is green against the code that throws"
root_cause: "the startup stale-merge sweep assigned `status = null` through a row returned by `TaskStore.listTasks`, which has handed out one frozen shared snapshot for coalescable reads since RUFU-627 (5507da7d58, 2026-10-23); the assignment is awaited unwrapped on the critical startup path, so the strict-mode TypeError aborted `engine.start()`"
resolution_type: product-fix
applies_when: "adding or changing any consumer of `store.listTasks`, touching the engine startup path, or writing a test that stubs a board read"
---

## The shape (RUFU-1004)

`ProjectEngine.clearStaleMergingStatuses()` runs on the critical startup path (registered inside
`FNXC:FasterStartup`) and clears the `merging` / `merging-pr` statuses that a previous engine
lifecycle left behind. Its old body did two things with each hit:

```ts
await store.updateTask(t.id, { status: null });   // persist
(t as any).status = null;                          // patch the row it just read
cleared.push(t);
```

`updateTask` is correct and stays. The second line writes through a row the store owns. Since
RUFU-627's in-flight coalescing seam, `listTasks` hands every coalescable reader the SAME frozen
row (`packages/core/src/task-store/reads.ts`), so in strict ESM that assignment throws:

```
TypeError: Cannot assign to read only property 'status' of object '#<Object>'
```

Nothing catches it. The call is awaited unwrapped, so the rejection propagates out of
`engine.start()`, and `ProjectEngineManager` records the failure and releases the starting attempt.
The project is then left with no scheduler, no heartbeat timers, no merge enqueue and no
self-healing sweeps, because all of those live inside the engine that refused to start.

The reported attribution was wrong twice over, and both corrections matter for future triage:

- The card blamed RUFU-496. `git log -S` puts the assignment in `0690c9ee84` (2026-04-13) and the
  freeze in `5507da7d58` (RUFU-627, 2026-10-23). The freeze made a six-month-old write fatal;
  RUFU-496 (2026-11-07) only owns the notification channel that reported it.
- The card hypothesised a differing project-settings field. No settings field participates in the
  path at all (the sweep calls only `listTasks` and `updateTask`), and all 25 projects in the live
  `central.projects` had `settings IS NULL`. The differing condition is board state: a project dies
  exactly when some row of its carries a leftover `merging` / `merging-pr` status.

## The self-enclosing pair

The row that kills the start is cleared by the only code that could clear it, and that code is the
code that dies on it. The project therefore does not merely stay dead, it stays dead by
construction: the first restart after a leftover appears is the one that fails. Measured twice on
this board, with the same ordering both times: the engine lifetime started, the `merging` row
appeared minutes later (STAS-484 on 2026-11-23, RUFU-954 on 2026-11-30), so the running lifetime
logged nothing and the NEXT restart is the one that loses the project.

## Why the suite never saw it

Two independent blind spots, and the interesting one is not the assertion:

1. **The shape.** The suite's fake board (`makeEngine` in
   `packages/engine/src/__tests__/startup-stale-merging-lane-invariant.test.ts`) returned fresh
   mutable row objects. Production returns frozen shared rows. The bug could not reproduce at any
   timeout setting.
2. **The assertion.** The test asserted `[null, null, null, null]` over the returned cleared rows,
   which only a code path that mutates the row in place can satisfy. The test was not merely blind;
   it **required** the mutation. Measured against the pre-fix code the pre-fix test file passed
   green. That is why the fix ships with a corrected assertion, not only a new case.

Closed by: `makeEngine` now freezes every row of its fake board with the same call production makes
(`freezeBoard()` mirroring `reads.ts`), a symptom case asserts the sweep resolves, persists
`{ status: null }`, returns cleared COPIES and leaves the shared snapshot byte-identical, and
`packages/engine/src/__tests__/no-task-row-mutation.test.ts` ratchets the whole class: any
`(t|task|row as any).<field> =` write in a production file under `packages/engine/src` fails the
suite (comments stripped, test files excluded, allowlist empty, non-vacuity pinned in both
directions so the ratchet cannot rot into a no-op).

The producer side is pinned where the freeze actually happens:
`packages/core/src/__tests__/postgres/list-tasks-inflight-coalescing.pg.test.ts` gained a leg
asserting the lone caller of a coalescable read receives frozen rows.

## The contract

- A row a store hands out is not the consumer's scratchpad. Persist through the store, then return
  a copy: `cleared.push({ ...t, status: undefined })`.
- `undefined`, not `null`, in the returned copy: `Task["status"]` is `status?: string`, and the
  repo's existing cleared-view helper (`clearMergeConfirmedTransientStatus` in
  `packages/core/src/merge/task-merge.ts`) already returns `undefined` for the same reason. The
  PERSISTED clear remains `{ status: null }`, which is what `updateTask` has always written.
- The returned array is frozen too: `sort`, `push` and `splice` on it throw with three different
  messages, all of them proving the write was to a row and not to a list.
- The throw stayed fatal. No try/catch was added to the critical path: isolating startup sweeps is
  a different decision with its own evidence requirement, and silencing this one would have hidden
  the class while leaving the corruption in place.
- Freezing stays. The frozen snapshot is a deliberate immutability contract (resolved consumer-side,
  not by unfreezing at the producer).

## What it does not fix: the outage is still hard to see

The fix restores automation, and because the same sweep then clears the leftover row, the masking
precondition disappears with it. But two measured paths keep a recorded start failure from reaching
the operator, and both are follow-ups rather than this card (see `docs/architecture.md` → A frozen
shared read model is never a consumer's scratchpad):

- `lastStartFailures` lives in the memory of the process that attempted the start. The board runs as
  a separate `fn dashboard --no-engine` process, whose `/api/engine/status` arm has no failure field
  at all, so on that surface `start-failed` is unreachable by construction.
- `lanesRunning` is computed from task rows via `runningAgentTaskHoldReasons`, and the
  `review-merge-lane` arm fires on exactly `status ∈ {merging, merging-pr}` in a review/merge column.
  The leftover row therefore answers `connected: true`, and `EngineStatusBanner` returns `null` for a
  connected project, so neither the message nor a Start button renders.
- RUFU-1367 now bounds the settings-only capacity read and makes its boundary and failed-attempt
  details readable on the manager banner. The manager-free durable cross-process carrier and its
  Mailbox notice remain RUFU-1268's scope.

Also corrected here: the stale-active `agent_runs` row is not ownerless.
`SelfHealingManager.recoverStaleHeartbeatRuns()` closes it and is registered in startup recovery and
in a maintenance batch; it is PID-aware, and it runs inside a started engine, which is exactly why a
project whose engine never starts has no reclaim at all.
