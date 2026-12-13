---
"@runfusion/fusion": patch
---

summary: Retry no longer erases approving review gate rows: such cards clear their park in place or refuse with a fixed code.
category: fix
dev: New core sibling classifier `classifyReviewEvidenceRetry` in `packages/core/src/tasks/approval-destroying-retry.ts` (asked after `classifyApprovalDestroyingRetry` on all four retry surfaces: chat tool, `fn task retry`, extension `fn_task_retry`, dashboard Retry route) answers review-lane cards holding approving pre-merge gate evidence with an in-place park clear or the fixed refusal `review-evidence-park-held` naming a fresh code review and the audited `fn_task_bypass_review` lever. Refusal narration mirrors the RUFU-599 bounded History contract via `recordReviewEvidenceRetryRefusal`.