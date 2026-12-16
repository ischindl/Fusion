---
"@runfusion/fusion": patch
---

summary: Review lane stops dispatching reviewers for cards that delivered nothing and recorded nothing.
category: fix
dev: New `nothing-to-review` dispatch class in `packages/engine/src/review/review-delivery-state.ts`, consumed by both `classifyReviewCard` (review dispatch sweep) and `isReviewWakeCandidate` (reviewer wake). The class fires only on the conjunction of a proven-zero delivery census (branch contained in the integration branch with zero outstanding commits, read through the canonical branch-presence probes) and zero non-superseded step-result rows for the card's enabled pre-merge gates. The withheld card burns no reviewer session, no reviewer-run row, and no attempt budget; one bounded History line and one `task:review-nothing-to-review` audit row name the state. Recovery owner: execution re-entry via operator Retry / `fn_task_retry`.