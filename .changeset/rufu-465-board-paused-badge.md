---
"@runfusion/fusion": patch
---

summary: A board card can no longer show a Paused badge that the server never authored.
category: fix
dev: `applyLocalTaskPatch` keeps FN-5148's absent-id acceptance but narrows it to what an absent id can prove — under no owning id a patch may not SET `paused`/`userPaused`/`pausedByAgentId`/`pausedReason` (every other key of the same patch survives), while an ownerless lifecycle CLEAR (`false`/`null`) is still applied so the path that un-pauses a card keeps working. Pinned at the write seam in `useTasks-cross-row-pause-isolation.test.ts` rather than a consumer predicate, because TaskCard, ListView, the TaskDetailModal stall banner and taskTiming all read these fields.
