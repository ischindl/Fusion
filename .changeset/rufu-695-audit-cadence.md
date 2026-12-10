---
"@runfusion/fusion": patch
---

summary: Archive reconciliation no longer re-reports unchanged retained cards every pass; audit rows track state changes.
category: fix
dev: task:reconcile-archived-into-done retained no-op rows are now emitted once per (source, taskId) episode via createRepeatSuppressedLog; a changed reason, move, restore, or a row whose write did not land still emits. No event name, metadata key, or lifecycle behavior changed.