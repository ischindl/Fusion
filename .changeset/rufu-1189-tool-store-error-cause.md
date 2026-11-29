---
"@runfusion/fusion": patch
---

summary: Store failures reported to agents now name the database cause, never the query's bound values.
category: fix
dev: Shared tool-store failure text composes through summarizeErrorForOperator; Drizzle's params segment is stripped before the context is truncated.
