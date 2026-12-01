---
"@runfusion/fusion": minor
---

summary: Agents can close a proven-delivered card outside the workflow; the operator only consents.
category: feature
dev: New `fn_task_close_external` agent tool on the chat/durable-agent surface (`createTaskCloseExternalTool`), registered only where an enforceable action gate exists. It carries the session's durable agent id as principal plus a human reference — an operator comment id on the card, an approval request id, or the consent the operator already recorded on the board (read back from the approval store, never invented). The authority stays in `closeTaskOutsideWorkflowImpl`, which re-runs the full ladder.
