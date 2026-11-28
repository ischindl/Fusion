---
"@runfusion/fusion": patch
---

summary: A landed card whose post-merge gate can never run now waits for your decision instead of failing on every retry.
category: fix
dev: The auto-merge retry seam reads the `[post-merge gate unreachable: <refusal>]` marker (`isUnreachablePostMergeGateReason`) and defers that class — no `status`, no `error`, no `mergeRetries` spent — recording `task:merge-unrun-gate-retry-deferred` with the new `outcome: "post-merge-gate-unreachable"`, so the card stays in its review lane where a bypass or a workflow fix can act on it. `task:auto-merge-finalize-post-merge-gate-unreachable` and its mailbox notice are now one record per (card, gate, refusal, 6 h cooldown window) instead of one per auto-merge pass; the no-mailbox arm is bounded by the shipped `shouldRecordFinalizationRefusal` authority. `deliverMailboxMessageOnce` now distinguishes `inserted` from `deduped` (exported `MailboxNoticeOutcome`, replacing the collapsed `"delivered"`), which is what makes a per-window announcement bound possible; five audit rows' `notice` key and five consumer signatures follow it.
