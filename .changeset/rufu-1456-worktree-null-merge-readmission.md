---
"@runfusion/fusion": patch
---

summary: Approved review cards whose task worktree was reclaimed re-enter the merge queue instead of stalling forever.
category: fix
dev: recoverMergeableReviewTasks now admits a single-repo card with a live branch ref even when task.worktree is null; the merge lane is branch-driven and rebuilds its clean room from the branch. A card with neither worktree nor branch stays refused.
