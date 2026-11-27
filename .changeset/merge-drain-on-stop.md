---
"@runfusion/fusion": patch
---

summary: Engine stop now waits up to 45s for an in-flight merge pass to finish instead of aborting it.
category: fix
dev: New `waitForMergeSettle`/`resolveMergeDrainBudgetMs` in `packages/engine/src/merge/merge-drain-wait.ts`, awaited by `ProjectEngine.stop()` before it triggers the merge abort. Budget from `FUSION_MERGE_DRAIN_BUDGET_MS` (default 45000 ms, ceiling 90000 ms, `0` disables) and authoritative when `RuntimeStopOptions.drainMs` is already supplied.
