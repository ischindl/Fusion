---
"@runfusion/fusion": patch
---

summary: Plan-document Created date is now stamped from the card's real creation date instead of guessed by the model.
category: fix
dev: Adds applySpecCreatedHeader in @fusion/core spec-header-policy and stamps it at every PROMPT.md publishing seam (store updateTask, fn_task_prompt_write, planning finalizer, duplicateTask); triage templates copy the store value verbatim. Historical cards are untouched.