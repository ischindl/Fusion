---
"@runfusion/fusion": patch
---

summary: Closing a delivered card now sheds its stale engine failed badge in every shape; retry budget untouched.
category: fix
dev: The recordOnly closure write clears the discharged BLOCKING_TASK_STATUSES mirror in the same updateTask that writes the record; the History line names it. The merge door is unchanged - RUFU-1405's record-based discharge already clears the crossing case.