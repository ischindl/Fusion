---
"@runfusion/fusion": patch
---

summary: A card waiting for a free reviewer no longer spends its review retry budget and never parks permanently for a queue wait.
category: fix
dev: `classifyReviewCard` gained the reviewer-capacity arm in the exhausted-ledger branch, so `reviewer-busy` is reported as the wait it is; only a dispatch that reached a reviewer still charges `maxAttempts`.
