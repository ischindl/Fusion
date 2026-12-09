---
"@runfusion/fusion": patch
---

summary: Mailbox wake reconciliation now converges: decided unread rows are excluded at the query, not re-logged per pass.
category: fix
dev: Adds durable per-message metadata.wakeDisposition (written by MessageStore.recordWakeDisposition on both backends) and a MessageFilter.wakeDeferredInput exclusion keyed to the recipient's messageResponseMode/eligibility fingerprint, layered over the process-local deferral memo. The per-message outcome=deferral-cap-reached emission is removed (the 256-id cap is a memory bound only); a bounded once-per-minute outcome=deferred-backlog unread=N probe keeps a fully-decided backlog visible, exempt for immediate recipients. See docs/diagnostics.md -> Mailbox wake reconciliation.