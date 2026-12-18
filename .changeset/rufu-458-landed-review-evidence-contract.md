---
"@runfusion/fusion": patch
---

summary: Landed-review recovery now always resolves the post-merge evidence contract; no silent skip.
category: fix
dev: The evidence-contract argument is now REQUIRED on the three core gate readers (getPostMergeEvidenceGateStatuses, getRequiredPostMergeEvidenceDecision, getRequiredPostMergeEvidenceBlocker); an upstream-shaped two-argument call is a compile error. The unreportable predicate (provider none) is the only exemption; the completed-lane arm of reconcileLandedReviewTask resolves the contract and routes a genuinely missing gate through the single reseed mechanism.