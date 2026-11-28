---
"@runfusion/fusion": patch
---

summary: Retry in review now reopens the reviewer attempt budget, so a retried card can be reviewed again.
category: fix
dev: `invalidateReviewerRunsForTask(store, taskId, at, reason?)` gained an optional reason; a reasoned invalidation is an operator epoch close and is exempt from `ReviewDispatchSweep`'s `maxAttempts` count via `isOperatorEpochClosedReviewerRun`. Unreasoned invalidation (the sweep's own supersession) is unchanged and still counts.
