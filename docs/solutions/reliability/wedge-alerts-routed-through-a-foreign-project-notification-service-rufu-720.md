---
title: "Wedge/stall alerts routed through a foreign project's NotificationService read \"not found\" for live cards"
date: 2026-12-12
category: reliability
problem_type: reliability
module: "@fusion/engine"
component: notification / util-notifier / self-healing
tags:
  - notifications
  - wedge-alerts
  - stall-alerts
  - project-routing
  - multi-project
  - soft-delete
  - error-classification
  - pending-evidence
symptoms:
  - "`[notify] <ID> wedge live-read failed (not found) - suppressed notification` repeats for card ids the board still resolves"
  - "a card sitting in a review lane, refused by the stall authority, produces no operator notification for hours"
  - "zero `[notify]` success lines in a daemon era while the board is otherwise healthy and dispatching"
  - "failing ids span at least six projects in one 4.5-hour era (274 hits: SKEN, DGXS, BANKS, STAS, ROZV, AIWO, RUFU)"
  - "durable pending wedge evidence disappears on a transient store-read failure"
applies_when:
  - "a daemon serves more than one project on a central DB"
  - "you are debugging a suppressed or missing wedge/stall/mailbox alert"
  - "you are touching NotificationService construction, NtfyNotifier, or any getActiveNotificationService() caller"
---

# Wedge alerts silently die: the notify seam reads "not found" for LIVE cards across projects

## Problem

The operator's only backstop for "this card is wedged" was a dead letter. In one measured
4.5-hour daemon era (2026-10-18, pid 973762) the seam logged
`wedge live-read failed (not found)` **274 times** and never once logged a success line.
Among the affected ids were live rows proven by first-party board reads in the same tick:
RUFU-293 (the board's largest blocker, 64 waiting cards) and RUFU-281 (paused in review).
Neither was soft-deleted, so `TaskNotFoundError` for those ids was wrong.

## Root cause

`maybeNotifyTaskWedge()` re-reads the row through `this.store.getTask(task.id)` before
dispatching, and treats a thrown `TaskNotFoundError` as "the row is gone" (a deliberate
fail-quiet rule: `getTask` *throws* for soft-deleted rows rather than returning `undefined`,
and an absent row must not prove an actionable park). That rule is correct - but the
service performing the read was resolved through a **process-global pointer**:

- `packages/engine/src/util/notifier.ts` has exactly one writer of
  `activeNotificationService`: the `NtfyNotifier` constructor. There is no unregister path.
- `project-engine.ts` constructs one `NotificationService`/`NtfyNotifier` pair **per
  project**. In a multi-project daemon the global pointer belongs to whichever project
  constructed its notifier LAST.
- Every wedge/stall dispatch site (the self-healing pending-wedge and review-stall sweeps,
  the no-action escalation, the DB-corruption dispatch, the runtime's CLI-agent
  awaiting-input dispatch) resolved through that global, while the candidate rows came
  from the sweep's OWN project store. So every foreign-project - and any same-tick
  misrouted - live row was read through a foreign project-scoped store and answered
  `TaskNotFoundError`, hitting the fail-quiet branch meant for deleted rows.

The failure was worse than silence on the deferred-alert path: the durable pending
wedge-episode/claim seam executes on the resolved service's store, so a foreign service
was **destructive** - a transient read failure also cleared the durable pending evidence.

Hypothesis verdicts (full measurement in the task's `root-cause` document):

- **H1 (project-scope mismatch): CONFIRMED** - single global pointer, no unregister,
  per-project construction; era ids span >= 6 projects a single pointer cannot all serve.
- **H2 (wider list than the service store): corollary of H1**, not independent.
- **H3 (delete/archive race): REJECTED for the alert-loss subset** - live rows resolved
  minutes later cannot be a race; H3 may legitimately explain some deleted-subset hits,
  which must keep being suppressed.

Split of the era hits: 274 total, 17 distinct ids. **Proven live (alert loss): 10**
(RUFU-293 x6, RUFU-281 x4). **Unprobed cross-project ids: 264** - reported as unprobed,
never as absent; prefix attribution does not prove deletion.

An important caution for future log readers: the delivered branch of `maybeNotifyTaskWedge`
logs **no success `[notify]` line at all**, so "zero success lines in-era" was never
evidence of zero deliveries. The fix's premise rests on the structural proof and the
first-party board reads, not on log absence.

## Fix

Two invariants, both pinned by tests at the narrowest seam
(`packages/engine/src/notification/__tests__/notification-service-project-routing.test.ts`,
`packages/engine/src/util/__tests__/notifier-project-registry.test.ts`, and the two
self-healing sweep test harnesses):

1. **A wedge alert is dispatched only by the service bound to the row's own project.**
   `packages/engine/src/util/notifier.ts` gained a project-keyed registry:
   `registerNotificationServiceForProject`, `unregisterNotificationServiceForProject`,
   and `getNotificationServiceForProject(projectId?)`. Resolution order:
   (1) a registered project id resolves to exactly that service; (2) an **unregistered**
   project id while the registry holds entries resolves to `undefined` plus one throttled
   warn - **never a foreign service**; (3) no project id resolves to the single registered
   entry, else the legacy global. An empty registry always falls back to
   `getActiveNotificationService()`, so single-project behavior is unchanged and the
   legacy export stays. All wedge/stall/self-healing dispatch sites and the runtime's
   CLI-agent dispatch now resolve by project; `NtfyNotifier.stop()` unregisters its own
   entry (a stale instance's unregister is a no-op). Board-level events
   (`notifyFallbackUsed`, `notifyGridlock`, `notifyBoardStallUnrecovered`) deliberately
   stay on the legacy path - they carry no row id and no live read.
2. **A store-read failure is never row absence.** In `maybeNotifyTaskWedge`, a typed
   absent-row miss (`isTaskNotFoundError` / `TaskDeletedError`) keeps the `not found`
   wording and the fail-quiet suppression; any other read failure is worded
   `read failure (...)`. In `runPendingWedgeCompletion`, only a typed absent-row miss may
   clear the durable pending evidence; any other failure keeps it and reports
   `unreadable` so the next sweep retries.

## Verification recipe

- Run the scoped suites:
  `pnpm --filter @fusion/engine exec vitest run src/util/__tests__/notifier-project-registry.test.ts src/notification/__tests__/notification-service-project-routing.test.ts src/notification/__tests__/notification-service-stall-wedge.test.ts src/__tests__/self-healing-review-stall-notification.test.ts src/__tests__/self-healing-pending-wedge-notification.test.ts --silent=passed-only --reporter=dot`
- From logs after deploy: a healthy multi-project daemon should show no repeat
  `wedge live-read failed (not found)` for ids the board resolves. The two warn classes
  are now distinct - `(not found)` means a genuinely absent/deleted row (correct,
  nothing to tell you); `(read failure (...))` means the read itself failed (worth
  investigating); `no notification service registered for project <id>` means the sweep's
  project has no notifier of its own (alerts deferred, not misrouted).
- Reproduction cases 1-3 (foreign-store suppression, foreign-service call, evidence
  destruction) fail against pre-fix code and pass after; cases 4-5 (typed miss, absent
  row quiet) pass before and after by design.
