---
"@runfusion/fusion": patch
---

summary: A project whose engine failed to start now says so on the board instead of looking connected.
category: fix
dev: New central table `central.project_engine_start_failure` (migration 0106) records the last engine-start failure per project; `/api/engine/status` reads it, and a recorded failure now outranks lane-derived liveness.
