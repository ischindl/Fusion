---
"@runfusion/fusion": patch
---

summary: Stop review attempts that never started a session from spending the retry budget.
category: fix
dev: A review wake that closes its own heartbeat run before the provider session opens (budget, pause, checkout, worktree acquisition) now closes the reviewer-run attempt it just opened with the budget-exempt `engine-lost:` reason, in the same pass. `maxAttempts`, the revival bound, and `isReviewerRunLeaseDefended` are unchanged.
