---
"@runfusion/fusion": minor
---

summary: Node view shows the real state per node: executed/planned attribution plus per-column counts including done.
category: feature
dev: New `tasks.executed_node_id` / `tasks.planned_node_id` columns (migration 0103), stamped by the engine at its dispatch and planning-claim seams; `GET /api/nodes/:id/work` now returns pinned ∪ executed ∪ planned tasks with `columnCounts`; the Node Detail modal renders per-column count chips. Attribution is live-only (no backfill). Also implements the relation-absent migration guard 0102 only claimed in its comment (pre-existing 42P01 in project-only fixtures).
