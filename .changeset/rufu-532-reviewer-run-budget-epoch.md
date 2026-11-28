---
"@runfusion/fusion": patch
---

summary: An exhausted reviewer attempt budget is no longer a dead end: the dispatcher grants one audited second chance.
category: fix
dev: `invalidateReviewerRunsForTask(store, taskId, at, reason?)` gained an optional reason; a reasoned invalidation is a budget **epoch close** and is exempt from `ReviewDispatchSweep`'s `maxAttempts` via `isEpochClosedReviewerRun` (operator prefix `operator-epoch-closed:`, engine prefix `review-budget-revival:`). Unreasoned invalidation (the sweep's own supersession) still counts. The sweep now grants one automatic epoch close per review episode (`DEFAULT_REVIEW_BUDGET_REVIVALS`, History key `review-dispatch-budget`) and records it as `task:review-dispatch-budget-revived` / `-exhausted`; an operator Retry closes the epoch and re-arms that bound.
