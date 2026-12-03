---
"@runfusion/fusion": patch
---

summary: A card no longer waits forever for Plan Review behind another lane's leftover work item.
category: fix
dev: The continuation idle check, the stranded-Plan-Review classifier, and the release gate's capacity read now answer from one task-continuation slot predicate that matches `idx_workflow_work_items_one_active_task_continuation` (`kind = 'task' AND state IN (…)`), with a `running` row of any kind still defending its claim. Unleased leftovers like the measured `merge|runnable` population no longer occupy a slot their kind is excluded from; no lease bound could ever free them.
