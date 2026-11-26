---
"@runfusion/fusion": patch
---

summary: A card waiting on a named card now reads "Blocked by RUFU-X" instead of sitting silently in In progress.
category: fix
dev: `getTaskWipLifecycleBadgeLabel` accepts `blockerTaskId`; TaskCard and both ListView render paths pass `getTaskNamedBlockerId(task)` (`overlapBlockedBy` outranks `blockedBy`), and the chip appears only on the engine's own waiting statuses (`queued`, `contention-hold`, empty).
