---
"@runfusion/fusion": patch
---

summary: A review card whose worktree vanished is recovered by the sweep instead of parking behind the engine's stall park.
category: fix
dev: New singular sweep arm in recoverBranchMisboundInReviewTasks routes the engine-authored in-review-stall-deadlock park through the FN-9304 reconcileLandedReviewTask fence; landed leg finalizes, not-landed leg clears the park, re-creates the worktree via acquireTaskWorktree, and re-enqueues. New run-audit event task:reconcile-absent-branch-park-repaired (prose in docs/run-audit.md).
