---
"@runfusion/fusion": patch
---

summary: Stuck planning from phantom running rows is reclaimed, and a full agent cap now names its holders.
category: fix
dev: Bounded planning-claim liveness replaces claim-equals-live, so a dead planner stops consuming a `maxConcurrent` slot. The stranded-continuation reclaim pass is instrumented through `sweep:pass-failure` / `sweep:candidate-failure` and reads the board once per card instead of once per row. A stuck-session kill now settles the continuation it orphaned (`SelfHealingManager.settleStrandedContinuationsForTask`). `task:plan-admission-throttled` gains `holderTaskIds` (max 5) and `holderReasons`, a count per holding arm of `runningAgentTaskHoldReasons`, derived from the same admission pass as `claimed`.
