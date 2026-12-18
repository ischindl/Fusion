---
"@runfusion/fusion": patch
---

summary: Engine unavailable banner follows per-project status instead of process health; split boards stop ordering restarts.
category: fix
dev: Gate reads GET /api/engine/status reason; engineUnavailable body copy is reason-driven across seven locales.