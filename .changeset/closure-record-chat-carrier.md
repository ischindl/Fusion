---
"@runfusion/fusion": patch
---

summary: Cards ordered closed from chat can now be closed out of Review when their gates never ran.
category: fix
dev: `isValidClosureRecord` now accepts `authorization.operatorChatMessageId` as an authorization carrier, the same closed set `closeTaskOutsideWorkflow` admits since RUFU-1270. Before this a chat-carried closure record failed validation, so the merge door's confined discharge of its never-ran-gate arm never applied and `fn_task_close_external` threw `task has enabled pre-merge workflow steps that never ran`.
