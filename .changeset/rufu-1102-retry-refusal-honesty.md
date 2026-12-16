---
"@runfusion/fusion": patch
---

summary: Retry refusals on review cards name the real cause and leave a History line plus audit row, not a false merge verdict.
category: fix
dev: The chat Retry tool's `isInReviewMergeRetryStall` refusal branch now answers from core's closed `MergeRetryAdmissionRefusalCode` set; the missing-callback arm is `reset-provider-unwired` (a named host-wiring class) instead of the removed merge-authority sentence. Every refusal writes one deduplicated History line and one bounded `task:merge-retry-admission-refused` run-audit row. All four dashboard chat hosts now pass the engine-owned provider triple through `deriveMergeRecoveryProviders`, and the board route narrates its unwired no-verdict fence skip.