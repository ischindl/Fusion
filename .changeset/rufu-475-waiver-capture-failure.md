---
"@runfusion/fusion": patch
---

summary: Waive code review only for a lost verdict, never for a review that read no diff.
category: fix
dev: Reuses the landed RUFU-857 `reviewInputProofReason` field via one shared predicate `hasReviewInputCaptureFailure`; the store issuance choke point gains the named refusal reason `review-input-capture-failure`; the merge authority's `hasValidStaleReviewCallbackWaiver` refuses a capture-failure carrier even with an attached receipt.