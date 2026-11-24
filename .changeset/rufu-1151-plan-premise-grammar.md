---
"@runfusion/fusion": patch
---

summary: Plans whose `## Plan Premises` bullets cannot be parsed are refused while the plan is written, naming the exact line.
category: fix
dev: New shared detector `spec-validation/plan-premise-grammar.ts` is consulted by `fn_task_prompt_write` (new refusal reason `invalid-plan-premises`, nothing persisted, one deduped History line) and by `TriageProcessor.validateGeneratedPrompt` (ordinary deterministic spec failure, so the existing RUFU-251/RUFU-485 planning-refusal recovery owns the outcome). A missing section and an empty section stay vacuously satisfied, and the `checkPlanPremises` release door is unchanged as defence in depth.
