---
"@runfusion/fusion": patch
---

summary: Worker-node board views its own cards again — the node scope filter moved from the client into SQL.
category: fix
dev: GET /tasks/page accepts nodeId; listCurrentTasksPage/listTaskQueuePage push the responsible-set predicate (node/effective/executed/planned) into the row set and lane totals; cursors refuse cross-scope replay; the client filters stay as defense-in-depth.