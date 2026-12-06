---
"@runfusion/fusion": patch
---

summary: A stuck never-ran review gate now stops re-seeding after 3 attempts and tells you what to do.
category: fix
dev: Adds a durable per-card/per-gate re-seed ceiling that survives a window rolling off and a process restart; exhaustion parks the card with its own alert key instead of logging "already advanced". `fn task retry` re-arms the budget, `fn task bypass-review` remains the other door.
