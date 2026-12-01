---
"@runfusion/fusion": patch
---

summary: A maintenance step that overruns its wall bound hands the scheduler's loop back instead of holding it.
category: performance
dev: Two code-owned constants, `MAINTENANCE_STEP_WALL_BOUND_MS` (90 s) and `MAINTENANCE_BATCH_BUDGET_MS` (8 min), env-overridable via `FUSION_MAINTENANCE_STEP_WALL_BOUND_MS` / `FUSION_MAINTENANCE_BATCH_BUDGET_MS`. No card moves and no step is killed: an overrunning step is detached and its next pass reports `deferred=` until the orphan settles, and steps the batch budget never reached report `notReached=`. Measured before: batch-1 steps ran 967 637 ms and 731 366 ms while the same project's scheduler pass starved with `unattributed=727269ms` and 1061 of 1070 cards unevaluated.
