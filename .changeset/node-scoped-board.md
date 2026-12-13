---
"@runfusion/fusion": minor
---

summary: Node-scoped board filter, host-node chip in the project picker, and context-menu routing of waiting cards between nodes.
category: feature
dev: Selecting a worker node scopes the board to that node's responsible set (pinned ∪ effective ∪ executed ∪ planned, the same vocabulary GET /api/nodes/:id/work uses); base nodes (central `local` and project owners such as `rufu`) stay unfiltered. The project picker shows which node hosts each project. Card context menus in pre-delivery lanes route a task to another registered node and back ("Route back to main" clears the pin).
