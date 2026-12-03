---
"@runfusion/fusion": patch
---

summary: An operator's closure order now works on a card parked as "only a human may close it".
category: fix
dev: "`closeTaskOutsideWorkflow` admits an `OPERATOR_CLOSE_REQUIRED` fence once a durable human decision naming that card resolves (approved approval request, or a proven operator chat message), then clears the fence and its pause mirrors wholly. A human comment, a request naming another card, `userPaused`, and a pending human-merge decision all keep refusing."
