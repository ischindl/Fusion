---
"@runfusion/fusion": patch
---

summary: Name the caller behind the workflow-selection read seam and make its cost queryable.
category: performance
dev: Sampled attribution signatures now name the requesting function instead of an anonymous wrapper (synchronous-slot fast path plus named pass-view handoffs); the read-attribution window row gains durationSamples/durationTotalMs/durationMaxMs (ids/counts-only); capacity/scheduler pass store views record successful misses — including absent selections — into the pass-scoped cache.