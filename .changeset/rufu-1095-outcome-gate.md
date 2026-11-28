---
"@runfusion/fusion": patch
---

summary: Task-log History entries now reject unreadable characters in the result field too, not just the message.
category: fix
dev: `fn_task_log` gates both `message` and `outcome` through the shared agent-text allowlist at both factories (plain and run-context), refusing with the same `U+XXXX` sentence and zero `store.logEntry` calls. Omitted, empty, and clean `outcome` values still persist byte-identically; stored History lines are never rewritten.
