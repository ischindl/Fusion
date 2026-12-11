---
"@runfusion/fusion": patch
---

summary: Idle board stops re-proving resting checkouts every 10s; /api/system-stats exposes cadence counters.
category: performance
dev: Split the checkout-emptiness proof TTL by purpose: dispatch/admission/capacity asks keep the 10 s bound (CHECKOUT_EMPTINESS_PROOF_TTL_MS); only dormant/resting-card asks get a doubling backoff capped at CHECKOUT_EMPTINESS_DORMANT_MAX_AGE_MS (300 s); destructive (reclaim) and granting (re-arm, merge re-entry) asks never read the proof cache. New worktree:emptiness-proof-cadence run-audit event (ids/counts/fixed enums only) and cumulative reusedCount/provenCount/invalidatedCount counters on GET /api/system-stats.