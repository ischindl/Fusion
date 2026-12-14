---
"@runfusion/fusion": patch
---

summary: Idle status-none review cards now re-arm: the engine restores the missing checkout and re-enqueues the approved merge.
category: fix
dev: New self-healing recovery arm (RUFU-1466) in the absent-branch sweep claims the review-lane class with status none, all steps done/skipped, an approved gate row, a missing worktree, and no live owner; it restores the checkout via acquireTaskWorktree and re-enqueues the merge lane through the fenced seam, so the existing merge door re-compares the standing reviewInputFingerprint unchanged (match merges, mismatch refuses stale-content, absent identity keeps refusing unprovable-content by name). Bounded per card by a statusNoneIdleReviewRearm episode (3 attempts). Engine-backed retry surfaces (dashboard in-place arm, chat tool resetInReviewMergeRetry) trigger the same re-arm immediately via the new SelfHealingManager.recoverStatusNoneIdleReviewTaskById hook; CLI/extension resets are drained by the sweep within one maintenance cycle. New run-audit event task:reconcile-status-none-idle-review-rearm.