---
"@runfusion/fusion": patch
---

summary: Plan-review REVISE cards outside the review lane now replan automatically instead of parking at "Owner: the operator".
category: fix
dev: The graph-failure sink routes the plan-review-REVISE-outside-review class to requestPreMergeOptionalStepFix's plan-replan branch BEFORE the Door 3 delivery-proof gate, which degrades open for pre-execution cards and could never schedule this class (RUFU-1448; measured STAS-540/STAS-544). A producer decline parks with the honest producer-declined cause and is never re-invoked through Door 3.