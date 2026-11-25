---
"@runfusion/fusion": patch
---

summary: A card is no longer refused by a Plan Premises block its own pasted request quoted; refusals now name their class.
category: fix
dev: The premise parser masks the verbatim intake region (`fusion-original-description:start`/`:end`) before locating `## Plan Premises`, so only the section the planner authored is read; line numbers in refusals still match the file. `fn_task_prompt_write` now refuses prose in that section as `invalid-plan-premises` instead of letting it surface at the release door, and a premise-contract refusal publishes `plan-premise-invalid` naming `invalid-contract` rather than the retryable `source-changed` race code.
