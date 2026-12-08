---
"@runfusion/fusion": minor
---

summary: Remote node dispatch wire is live: assignments, execute, and metrics routes served; foreign-node dispatch refused.
category: feature
dev: Adds `CentralClaimStore.listTaskClaimsForNode(projectId, ownerNodeId)` store method; serves the three previously-404 node-side routes `GET /api/events/assignments`, `POST /api/tasks/:id/execute`, and `GET /api/metrics`; adds the `remote-node-owned-elsewhere` dispatch refusal code (a task routed to a remote node is never dispatched by a foreign node), the `remote-provider-credentials-unavailable` execute refusal (409 + History line, schedules nothing), and the `fn project set-node <project> <node> [--clear] [--force] [--json]` CLI surface writing `RegisteredProject.nodeId`.