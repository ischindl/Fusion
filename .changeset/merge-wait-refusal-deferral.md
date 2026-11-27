---
"@runfusion/fusion": patch
---

summary: A merge that only has to wait for another card's write burst no longer parks the card as failed.
category: fix
dev: The bounded auto-merge retry seam now defers wait-class refusals (integration-land claim contention, workspace sub-repo land / dispatch-lease contention, and a declined merge enqueue) instead of writing `AUTO_MERGE_RETRY_REJECTED:` + `status: "failed"`. Wait classes are recognized from literals exported by their producers in `packages/engine/src/merge/merge-wait-refusal.ts`; the deferral emits `task:merge-wait-retry-deferred` and writes no `status`, `error`, or `mergeRetries`.
