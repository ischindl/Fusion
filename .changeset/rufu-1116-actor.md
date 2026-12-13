---
"@runfusion/fusion": patch
---

summary: Agent config revision history now names the acting surface, agent, and session, and diffs nested settings per key.
category: fix
dev: Adds an additive `actor` jsonb key (`surface` enum, `agentId`, `sessionId`) to each `agent_config_revisions` row; `source` is derived from the surface (`user`/`agent`/`engine`/`system`/`rollback`) instead of a hardcoded `"user"` literal, and object-valued columns diff per changed key (e.g. `runtimeConfig.heartbeatIntervalMs`). Pre-fix rows keep their legacy shape and readers tolerate both. No migration ships.