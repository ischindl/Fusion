---
"@runfusion/fusion": patch
---

summary: Charset warnings on saved task text now leave a queryable audit row instead of being dropped.
category: fix
dev: The `task:agent-text-charset-warned` emit passed no `runId`, and `run_audit_events.run_id` is NOT NULL with no writer-side default, so the server refused every row and the audit sink spilled it plus its batch of up to 50. The emit now passes the caller's run id, or a synthetic one for the two callers that register none. Add `prompt-write-charset-run-audit-delivery.pg.test.ts` for the delivery proof.
