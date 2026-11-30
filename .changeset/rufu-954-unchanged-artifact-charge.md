---
"@runfusion/fusion": patch
---

summary: A rejected Plan Review round now costs a revision turn only if the plan document actually changed.
category: fix
dev: The reviewed `PROMPT.md` digest is recorded on the step row as `planReviewArtifactFingerprint` (optional jsonb field, no migration); it stays out of the durable `reviewInputFingerprint` because both row writers persist that field only for content-binding (`code`-kind) gates, so the merge-gate content proof, the stale-content reroute and the review-remediation episode witness can never read a plan digest as a diff hash. `isPlanReviewRoundUnbilled` is the single predicate both the biller and the remediation seam consult: an identical artifact neither advances `planReviewAttemptCount` nor writes the `attempt N/` revision marker, so the round is free on both ledgers; after `MAX_UNCHANGED_PLAN_REVIEW_ROUNDS` (3) consecutive identical rounds the exemption lapses and billing resumes, and the ceiling comparison remains the sole author of the `plan-review-replan-cap` park, so a cap park always reports a round count that really reached the cap.
