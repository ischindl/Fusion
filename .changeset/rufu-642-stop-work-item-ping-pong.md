---
"@runfusion/fusion": patch
---

summary: A stalled work item no longer re-runs itself every few seconds; repeated identical waits back off to 6 minutes.
category: fix
dev: The graph's `suspended` disposition records a task-keyed no-progress episode (`workflows/no-progress-release-episode.ts`) and `settlePlanningContinuationDispatch` consumes it on its release CAS, stamping `retryAfter` 45s/90s/180s then a 6-minute ceiling (`NO_PROGRESS_RELEASE_DEFER_BASE_MS` = `CAPACITY_REFUSAL_DEFER_MS`, `NO_PROGRESS_RELEASE_DEFER_CEILING_MS`). First occurrence is byte-identical (`retryAfter` stays NULL), a changed wait signature or a moved card resets the ladder, and a bounded item is re-claimed the moment its stamp expires — the item is never parked `held`. `attempt`, `deferredSince` and the card's column are untouched; the bound's own History line is fire-and-forget and can neither delay nor alter a release.
