---
"@runfusion/fusion": minor
---

summary: Add fn_task_boost and fn_task_queue_standing so coordination agents can raise a card's queue rank and read its standing.
category: feature
dev: The pi extension, engine heartbeat/chat, and dashboard chat all delegate to one shared core service (applyQueueBoostAsAgent) that owns the RUFU-281 authorization rule, the single TaskStore.boostTask writer call, and one task:queue-boost-attempt audit row per attempt. The human CLI transport (fn task boost <id>) was landed separately and is untouched. Rank is not permission to start: no start-now lever exists by decision (2026-12-07); the standing read reports dispatch rank, boost effectiveness, and lane slot holders.
