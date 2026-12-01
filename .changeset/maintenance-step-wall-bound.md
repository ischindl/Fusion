---
"@runfusion/fusion": patch
---

summary: A maintenance step that overruns its wall bound hands the scheduler's loop back instead of holding it.
category: performance
dev: Two code-owned constants, `MAINTENANCE_STEP_WALL_BOUND_MS` (90 s) and `MAINTENANCE_BATCH_BUDGET_MS` (8 min), env-overridable via `FUSION_MAINTENANCE_STEP_WALL_BOUND_MS` / `FUSION_MAINTENANCE_BATCH_BUDGET_MS`. No card moves and no step is killed: an overrunning step is detached and its next pass reports `deferred=` until the orphan settles, and steps the batch budget never reached report `notReached=` plus a `resume-at="<step>"` cursor, so the next pass starts there instead of re-walking the head of the list. Measured before: batch-1 steps ran 967 637 ms and 731 366 ms while the same project's scheduler pass starved with `unattributed=727269ms` and 1061 of 1070 cards unevaluated. Measured after the first shipped pass: `recover-stranded-completed-todo`, `recover-active-mission-validations` and `reconcile-complete-lane-gate-evidence` each hit the 90 s bound and were handed back, a batch reported `timedOut=4, deferred=2, notReached=85` over a 106-step list, and batch 1 completed `25/25 steps in 28224ms` with `reconcile-orphaned-task-dirs` at 15 813 ms.
