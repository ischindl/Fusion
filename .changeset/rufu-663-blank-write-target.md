---
"@runfusion/fusion": patch
---

summary: A supplied blank `task_id` is now refused instead of quietly writing the agent's own card.
category: fix
dev: `resolveWriteTarget` separates an omitted target (and the documented empty-string sentinel, still the bound card) from a supplied whitespace-only one, which now returns an `unsafe-target-id` refusal with zero bytes written in both the honours and refuses dispositions. The same blank-vs-absent ruling closes the trim-collapse outside the seam in `fn_workflow_select`, `fn_task_promote`, and both `fn_artifact_register` lanes, so no card write is reachable from a target the tool could not read.
