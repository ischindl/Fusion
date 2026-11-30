---
"@runfusion/fusion": patch
---

summary: Cards with an auto-waived code-review gate stop being re-offered to reviewers, ending wasted review sessions.
category: fix
dev: `hasRecordedCodeReviewVerdict(task, waivedGateApproved)` in `@fusion/core` now takes the merge authority's verdict as an argument instead of judging the row alone; `hasValidStaleReviewCallbackWaiver` and `StaleReviewCallbackWaiverReceipt` became public exports (both barrels). The review-dispatch sweep and the reviewer wake resolve that answer through the new `packages/engine/src/workflows/review-gate-parity.ts`, which asks `hasValidStaleReviewCallbackWaiver` plus `evaluatePreMergeApprovals` over current content, so a carrier with no receipt, a revoked receipt, a drifted attempt identity, or an uncapturable diff (`git-diff-too-large`, `git-diff-failed`, a reclaimed worktree) keeps the card a review candidate as before. No deadline or retry budget was added to that unprovable-input chain.
