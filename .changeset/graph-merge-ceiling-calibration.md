---
"@runfusion/fusion": patch
---

summary: Cards no longer fail their merge halfway through: the merge wait limit now exceeds a real merge run.
category: fix
dev: The graph `merge` node raced its requester against a local 30-minute constant in each of the two merge surfaces, while measured landed merge passes median 39 minutes — 60% of successful merges were being killed mid-flight, burning a `mergeRetries` unit and re-queueing behind the same congestion. The ceiling is now one shared export, `packages/engine/src/merge/graph-merge-ceiling.ts` (90 min). Cancellation latency and the integration land claim (5-minute TTL, holder-only release) are unchanged.
