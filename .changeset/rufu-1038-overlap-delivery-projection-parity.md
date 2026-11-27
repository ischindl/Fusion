---
"@runfusion/fusion": patch
---

summary: Cards waiting on a landed predecessor stop stalling forever when its landing proof has no commit list.
category: fix
dev: One exported predicate, `overlapDeliveryIsSettled` from `@fusion/core` (also re-exported from the gate barrel), now answers whether a delivery discharges a file-scope wait. The engine's `deliveryEvidenceFromTask` derives from core's `overlapDeliverySnapshots` instead of re-reading `mergeDetails`, so the release face and the resume gate cannot disagree again. A `noOpMerge` landing with no `commitSha` (RUFU-504's commit-free record) and a workspace landing recorded only as `workspaceLandedFiles` now settle; a `landedSha` whose file capture failed settles too and is still gated on commit ancestry. A holder row with no `mergeDetails` at all stays refused.
