---
"@runfusion/fusion": patch
---

summary: Planning lifecycle lock waits out a bounded contention grace instead of failing after 5 s on a short-lived holder.
category: fix
dev: New exported `PLANNING_LIFECYCLE_CONTENTION_GRACE_MS` (30 s default, injectable `contentionGraceMs` on the lock options) on the acquisition phase only, earned by a proven live holder; refusals that survive the grace quote the extended stated total and persist replayable context (reason/holderLabel/holderPid/budgetMs/waitedMs) on the `planningFailure.lifecycleLockTransport` marker.
