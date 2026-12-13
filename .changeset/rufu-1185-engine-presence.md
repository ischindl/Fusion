---
"@runfusion/fusion": minor
---

summary: Board engine-presence is re-derived from live evidence and clears itself after an engine restart.
category: feature
dev: The engine singleton holder now publishes `<projectRoot>/.fusion/engine-heartbeat.json` (projectId, pid, bound socketPath, resolved tmpdir, refreshed `at`) beside `engine.lock`, and the manager-free board evaluates socket probe OR published-address probe OR heartbeat freshness (`ENGINE_HEARTBEAT_STALE_MS`). `/api/health` publishes `engine: { available, reason }` with a closed seven-value reason vocabulary and no host facts. Operators running a split deployment should point deploy watchdogs at the engine's own health endpoint (`:4041/api/health`) plus landing proof — never at `:4040`'s `engine.available` — because that field is one host's observation at one instant.