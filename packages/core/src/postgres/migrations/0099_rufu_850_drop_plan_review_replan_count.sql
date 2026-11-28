/*
FNXC:PlanReviewReplanCap 2026-11-28-10:12 (RUFU-850 AC2):
`tasks.plan_review_replan_count` is dropped. It was a safety ceiling that could never show anything but 0:
the column was persisted (`persistence.ts`), defaulted (`0000_initial.sql` era), and reset
(`reset-lifecycle.ts`, `manual-retry-reset.ts`), but no code ever incremented it and no comparison ever read
it — `triage.ts` carries the tombstone, `legacy-tombstones.test.ts` ratchets it. The consequence was a card
parked as "Plan Review replan cap exhausted — awaiting operator arbitration" whose own badge contradicted
the live count (STAS-360: `planReviewReplanCount` 0 against `planReviewAttemptCount` 9; STAS-357: 0 against 10).

The live owner of that decision is not a persisted counter at all: `countPlanReviewRevisionAttempts` over
`workflowStepResults[].planReviewAttemptCount` plus the revision-keyed task-log markers
(`optional-step-revision.ts`), consumed by `request-pre-merge-optional-step-fix.ts`,
`plan-review-session-failure-budget.ts` and `park-plan-review-replan-cap.ts`. Two sources of truth for one
budget is the defect; deleting the dead one is the fix, per this repo's one-codepath rule. Incrementing the
column instead was rejected — it would have kept a second budget whose value the park does not consult.

The drop is safe to run twice and safe on a database that never had the column (`IF EXISTS`). Column removal
is paired in the same commit with the removal of EVERY writer, reader, reset, self-heal entry
(`postgres-health.ts`), and both explicit slim SELECT projections
(`task-store/task-row-mappers.ts`, `task-store/task-mutation-ops.ts`) — a dropped column still named in a
projection is a boot crash, so the pair is the contract. `0062_remove_task_subtask_splitting.sql` is the
precedent for this shape.
*/

ALTER TABLE project.tasks DROP COLUMN IF EXISTS plan_review_replan_count;
