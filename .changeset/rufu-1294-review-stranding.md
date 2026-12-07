---
"@runfusion/fusion": patch
---

summary: Review cards stranded by a failed continuation now have a named owner lane that revives or parks them.
category: fix
dev: Adds reconcileReviewContinuationStranding (registered at startup and maintenance batch 1), the review-continuation-stranding pause reason on the manual-retry-reset allow-list so the exits the park names are reachable, cause-accurate continuation close labels via a new CONTINUATION_CLOSE_LAST_ERROR leaf (verdict-refusal excluded by construction), and two run-audit events task:review-continuation-stranding-revived/-parked documented as prose in docs/run-audit.md outside the curated catalogue.
