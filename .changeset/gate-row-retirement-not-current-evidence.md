---
"@runfusion/fusion": patch
---

summary: A gate row the engine retired no longer blocks closing a delivered card, and the refusal says it was retired.
category: fix
dev: The complete-column gate-evidence classifier reports a `supersededAt`-stamped latest row as `retired` instead of `not-approved` — same refusing weight as "no current row", never falling back to an older verdict — and an operator-authorized outside-workflow closure discharges it. Retirement is decided by one shared predicate, `isSupersededStepResult` (`packages/core/src/workflows/workflow-step-results.ts`), which the completion classifier, the card's gate projection, Plan Review approval, and the code-review verdict lookup all consume. A plain move into the complete lane over a retired row still refuses.
