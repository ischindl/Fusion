/*
FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
`central.nodes.max_planning_concurrency` makes the planning-session cap a PARAMETER OF THE NODE
instead of a project-wide shared semaphore.

THE DEFECT THIS REMOVES, measured 2026-12-12: the planning cap (RUFU-1440) counted running planning
work items by `w.project_id` with NO cluster-node filter, so every engine on one project drew from a
single pool. A delegated slave node (workhorse-01) planned RUFU-1392 once, then starved behind the
owner's planning front over a todo backlog of 336 — "Planning dispatch skipped" while the node itself
had one pinned card. The cap belongs beside the existing per-node `max_concurrent` column.

NULLABLE with a documented fallback ladder (node parameter -> project setting
`maxPlanningConcurrency` -> shipped default), so no existing deployment changes behaviour until an
operator sets the parameter. The CHECK mirrors the registerNode/updateNode validation: a set value
must be a positive integer; NULL means "not configured here".

The `central.nodes` relation may not exist in a project-only database; the applier probe
(`to_regclass('central.nodes') IS NULL OR ...`) answers "nothing to drift" there, matching the
0100/0101 neighbours, instead of handing ALTER TABLE a 42P01 inside the baseline apply.
*/

ALTER TABLE central.nodes ADD COLUMN IF NOT EXISTS max_planning_concurrency integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'nodes_max_planning_concurrency_check'
  ) THEN
    ALTER TABLE central.nodes
      ADD CONSTRAINT nodes_max_planning_concurrency_check
      CHECK (max_planning_concurrency IS NULL OR max_planning_concurrency >= 1);
  END IF;
END
$$;