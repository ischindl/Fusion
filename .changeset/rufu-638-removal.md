---
"@runfusion/fusion": patch
---

summary: Repairing a card's damaged activity log now refreshes its timing and recent-activity badges too.
category: fix
dev: repairDoubleEncodedTaskLogsAsync authors timing_total_ms/log_recent/log_projection_at in the same statement. Drops TaskStore.rewriteDependentsForRemoval and rewriteBlockedByResidueDependentsForRemoval (zero callers; store.db throws unconditionally in backend mode). The log-projection pairing guard now also scans raw UPDATE tasks SET SQL.
