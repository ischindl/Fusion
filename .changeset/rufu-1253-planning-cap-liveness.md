---
"@runfusion/fusion": patch
---

summary: Stopped session-less planning claims from holding the planning queue full.
category: fix
dev: Planning-claim liveness is decided by one stamped authority, so the running-agent cap and the abandoned-planning reclaim read the same measurement.