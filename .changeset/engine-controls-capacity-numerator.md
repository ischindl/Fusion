---
"@runfusion/fusion": patch
---

summary: Engine-control triggers (sidebar + desktop bar) now show the same load as the footer, counting live planning sessions.
category: fix
dev: The two EngineControlMenu triggers rendered `runningTaskCount / maxConcurrent` only, drifting from the footer chip that sums persisted holders PLUS `planningSessionsRunning` (RUFU-1441). Both now consume the shared `resolveRunningAgentLoad` helper in `useExecutorStats`, so the FN-419 mirror contract holds by construction.