---
"@runfusion/fusion": minor
---

summary: A refused pre-merge review now records why on the step result row, so a stuck card names its own cause.
category: feature
dev: Additive optional jsonb field `reviewInputProofReason` on `WorkflowStepResult` (closed 6-member enum owned by `@fusion/core`, catch-all `proof-probe-unavailable`); stamped by both refusal emit sites and both graph result writers, labelled in the dashboard Workflow tab. Write-only evidence - no gate, verdict, or merge semantics change and no migration is required.
