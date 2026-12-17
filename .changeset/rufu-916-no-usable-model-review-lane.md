---
"@runfusion/fusion": patch
---

summary: Provider "Model is unavailable" outages no longer spend the review budget; the card waits on an announced backoff.
category: fix
dev: New core ledger witness family (no-usable-model: prefix) on task_reviewer_runs, exempt from the review dispatch sweep's unfinishedAttempts budget; the sweep defers on a durable exponential re-probe (BASE 15 min, CEILING 4 h) derived from the ledger rows' own timestamps and announces the wait once per episode window; new run-audit event task:review-no-usable-model (deliberately outside the curated delivery-pipeline catalogue). The reviewer's bad-review fallback budget, the verdict-less gate re-seed envelope, merge-door semantics, and both operator bypass hatches are unchanged.