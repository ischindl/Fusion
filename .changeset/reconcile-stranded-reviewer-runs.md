---
"@runfusion/fusion": patch
---

summary: Review cards stuck behind a reviewer run whose session died now recover on their own.
category: fix
dev: New self-healing sweep `reconcile-stranded-reviewer-runs` (startup + maintenance batch 2) closes reviewer attempts that are still `running` after a 30-minute floor once the canonical liveness triple proves the session is gone, emitting `task:reconcile-stranded-reviewer-runs`. Closes carry the `engine-lost:` reason prefix, which the review dispatch attempt budget now exempts, so an orphaned attempt no longer spends a card's retries. Rows are never deleted and `userPaused` cards are untouched. The close reason is composed from the closed `REVIEWER_RUN_CLOSE_REASONS` enum (`engine-lost` / `checkout-unrecorded`) and mirrored in a fixed-enum `closeReason` audit key; `checkout-unrecorded` additionally proves the card records neither a `worktree` nor a `branch` and names only that fact. The same sweep predicate is countable (`countStrandedLiveReviewerRuns`, `countStrandedLiveReviewerRunsByTask`) and rendered as the gauges `fusion_domain_project_zombie_reviewer_runs{project}` and `fusion_domain_project_zombie_reviewer_run_card_buckets{project,bucket}` (closed bucket set plus reserved `max-per-card`).
