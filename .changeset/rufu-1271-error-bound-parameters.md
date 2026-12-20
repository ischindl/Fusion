---
"@runfusion/fusion": patch
---

summary: Database tool failures no longer quote bound values (card text, stored credentials) in agent-visible error text.
category: fix
dev: Bound-parameter stripping moved into core's summarizeErrorForOperator before chain render and truncation; the engine's private duplicate redactor was removed.
