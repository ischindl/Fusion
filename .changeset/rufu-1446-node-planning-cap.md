---
"@runfusion/fusion": minor
---

summary: Add a per-node planning-session cap and a node-scoped work view so each node bounds its own planning fan-out.
category: feature
dev: New nullable `central.nodes.max_planning_concurrency` column (migration 0102, positive integer, null clears) carried by `registerNode`/`updateNode`; `resolveNodePlanningCap` ladder (node param -> project `maxPlanningConcurrency` setting -> shipped default) in `workflows/node-planning-cap.ts`; triage's poll gate and the planning-continuation fence switch BOTH cap and numerator to per-engine counts only when the resolver reports `source: "node"` (gate label `planning-node-cap`, audit gate `maxNodePlanningConcurrency`), otherwise the RUFU-1440 project path is byte-identical; `POST/PATCH /api/nodes` accept and validate the parameter; new `GET /api/nodes/:id/work` returns the node's parameters plus owned-and-mapped projects with their node-pinned tasks (capped, role-labelled); NodeDetailModal gains the cap field and the Node Work section. Closes RUFU-1446.
