---
"@runfusion/fusion": patch
---

summary: Pre-merge Code Review is withheld over an unfinished step ledger and recorded as "Not executed".
category: fix
dev: New not-run reason `step-execution-incomplete` and bounded run-audit event `task:review-gate-withheld` (prose in docs/run-audit.md, deliberately outside the curated catalogue). Admission and the merge boundary share one proof computation (`evaluatePreMergeReviewGateImplementationAdmission`).
