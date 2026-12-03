---
"@runfusion/fusion": patch
---

summary: `GET /api/tasks/:id/workflow-admission` now names which read failed instead of answering bare `read-failed`.
category: fix
dev: Adds an optional `readFailure: { reader, kind }` to the response and to `ResolvedPreMergeGate`; `resolution` keeps its closed vocabulary. The three refusal arms (no engine handle, admission decision threw, workflow-selection read threw) previously produced byte-identical bodies. No error text is ever echoed — the classifier returns enums only.
