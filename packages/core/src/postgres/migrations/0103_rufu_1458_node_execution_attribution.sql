/*
FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
`tasks.executed_node_id` + `tasks.planned_node_id` record WHICH ENGINE NODE actually took a task —
the execution node that dispatched it through its hold→WIP admission seam, and the planning node
that published its `status:"planning"` claim.

THE DEFECT THIS REMOVES, measured 2026-12-13: the node-scoped work view (RUFU-1446,
GET /api/nodes/:id/work) could only show tasks PINNED to a node (`node_id` / `effective_node_id`),
and pinning is a ROUTING input, not an execution record — 3 of ~1120 RunFusion cards carried a
pin while 787 done cards carried none. The operator's "real state on this node" was therefore
structurally empty: the database never stored who executed what. These two columns are that
record, stamped by the engine at its two admission seams (scheduler dispatch commit, triage
planning claim), and they survive the card into the done column.

Both are NULLABLE and live-only: no backfill runs (the agent-usage session events carry the
TASK's pin, not the executing node, so historical attribution does not exist anywhere), and a
deployment that never stamps simply keeps showing what it showed before. Plain text columns with
no constraint — the value is a `central.nodes.id` reference kept as loose as `node_id`/
`effective_node_id` already are, because a node row can be re-registered and a hard FK would
turn that into a write refusal on a telemetry-shaped column.
*/

ALTER TABLE project.tasks ADD COLUMN IF NOT EXISTS executed_node_id text;
ALTER TABLE project.tasks ADD COLUMN IF NOT EXISTS planned_node_id text;
