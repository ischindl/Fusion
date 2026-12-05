---
"@runfusion/fusion": patch
---

summary: Agent task listings now load in seconds instead of minutes and report their read cost.
category: performance
dev: `fn_task_list` / `fn_task_search` now issue one batched workflow-selection read per listing instead of one SELECT per card, and declare `fields: ["description"]` so no card's `PROMPT.md` is parsed. `TaskStore.searchTasks` accepts the same `fields` declaration `listTasks` already took (`[]` = no wide fields, absent = wide), and both board surfaces read through one shared `readBoardTaskRowsForAgent`. Printed listing text is unchanged; the tools' `details` gained `selectionReads` / `definitionReads` beside the existing `count`.
