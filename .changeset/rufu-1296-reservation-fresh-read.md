---
"@runfusion/fusion": patch
---

summary: Hold-release sweeps stop reading each waiting card in full, so a busy board stops starving the in-progress lane.
category: performance
dev: New `TaskStore.getTaskRow(id)` (one round trip, no task lock, no History/stall hydration, `null` instead of `TaskNotFoundError`) is what the scheduler's reservation freshness check now calls; measured 3.5x cheaper per candidate on wide rows.
