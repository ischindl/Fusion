---
"@runfusion/fusion": patch
---

summary: A card stuck on a dead merge claim is reached again: the sweep that owns it now finishes inside its batch budget.
category: fix
dev: `reconcile-expired-work-item-claims` prices one candidate (`EXPIRED_CLAIM_CANDIDATE_BOUND_MS`) and consults its wall bound BEFORE the first candidate — the old `processed > 0` exemption made the first candidate of every pass unbounded — measures elapsed time from the caller's pass start (its own `getSettings()`/`resolveIntegrationBranch()` sit on the contended pool), abandons an unsettled proof without writing anything (never a `WORK_ITEM_CLAIM_PROOF_UNAVAILABLE` fence for our budget), and drains rotation past a window it could not pay for so a slow head stops damming the backlog. `stale-claim` and the owner's sweep name became one exported literal each in `workflows/claim-liveness.ts`, because two spellings of a hand-off is how a card becomes ownerless.
