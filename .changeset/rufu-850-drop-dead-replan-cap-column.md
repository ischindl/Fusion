---
"@runfusion/fusion": patch
---

summary: A Plan Review counter that always read 0 no longer contradicts the card sitting in front of you.
category: internal
dev: Migration 0099 drops `project.tasks.plan_review_replan_count` and `Task.planReviewReplanCount` with it — the column was persisted, serialized and reset by operator Retry but never incremented and never compared, so a card parked as "Plan Review replan cap exhausted" showed a badge of 0 while the live budget (`workflowStepResults[].planReviewAttemptCount` plus the revision-keyed log markers that `parkPlanReviewReplanCapExhausted` consumes) read 9 or 10. The drop ships with every reader removed, including both explicit slim SELECT projections and the `postgres-health.ts` self-heal entry that would otherwise re-add the column on boot; `legacy-tombstones.test.ts` ratchets the name. Rollback is safe: an older build carries its own self-heal entry, so booting it re-adds the column before its first read. Schema ceiling moves to 0099.
