---
"@runfusion/fusion": patch
---

summary: Stale workflow claims stop holding planning slots between engine restarts.
category: fix
dev: The `reconcile-expired-work-item-claims` step now gates on its own cadence (`WORK_ITEM_CLAIM_RECONCILE_INTERVAL_MS`, 5 min) instead of the hourly git-churn flag; one pass proves at most `EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS` (10) candidates and logs the rest as `deferred`; a card already fenced `WORK_ITEM_CLAIM_PROOF_UNAVAILABLE` is answered with zero git probes and re-asserts its audit row once per notice window. No verdict, disposition, or audit vocabulary changed, and a fenced claim still waits for operator Retry.
