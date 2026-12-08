---
"@runfusion/fusion": patch
---

summary: A card the engine falls back to the planning queue keeps its place instead of being buried behind the backlog.
category: fix
dev: moveTaskInternalImpl delegates to boostTaskImpl for non-user falls from wip/hold/review into the intake column; the rank is stay-scoped, idempotent per stay (`auto-fall:<taskId>:<columnEntryAt>`), fire-and-forget, and refuses itself via expectedColumn/expectedColumnEntryAt if the card moved on. User-driven moves keep arrival order; boostTaskImpl stays the single mechanical writer of queueBoost.
