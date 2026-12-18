---
"@runfusion/fusion": patch
---

summary: Stuck review cards announce themselves: alert silence now requires durable ownership proof, not a bare retry budget.
category: fix
dev: Adds describeAutoRecoveryOwnershipProof and hasOutstandingTerminalFailureAutoRecoveryClaim; maybeNotifyTaskWedge returns a cause-tagged WedgeDispatchResult and the review-stall sweep records unavailableCause / withheld-for-owned-recovery.