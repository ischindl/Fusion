---
"@runfusion/fusion": patch
---

summary: Review attempts whose reviewer session never started are closed at once, and each one names the dispatch that opened it.
category: fix
dev: `openReviewerRunForTask` now accepts the claim/lease fields its writer already supported; the review dispatch sweep stamps `claim_run_id` and repeats the same token on the wake it fires, closes a session-less attempt with an `engine-lost:` reason (exempt from the re-dispatch budget), and `reconcile-stranded-reviewer-runs` no longer needs a `claim_run_id` to reap an attempt whose lease expired.
