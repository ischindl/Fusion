---
"@runfusion/fusion": patch
---

summary: Workspace cards stuck at review after a member checkout folder disappears are now recovered automatically.
category: fix
dev: `recoverMissingWorktreeReviewFailures` gained a fourth admission arm for the `workspace-member-worktree-missing:<member>` capture refusal (plus the pre-RUFU-519 raw-stderr shape already parked on live cards), so the park is cleared in place with `workspaceWorktrees` preserved and the next dispatch re-acquires the member. `workspace-member-base-unresolvable` remains refused; `worktreeSessionRetryCount` still bounds convergence at `MAX_WORKTREE_SESSION_RETRIES`, ending in the existing exhaustion event with the card visible in review. No new audit event type, wedge descriptor, or retry-accounting change.
