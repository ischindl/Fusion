import { sql } from "drizzle-orm";
import type { DbTransaction } from "../postgres/data-layer.js";
import type { TaskStore } from "../store.js";

/*
FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440/RUFU-1441):
ONE durable count of live planning sessions, shared by BOTH consumers that need the same number:

- the engine's planning-continuation admission (`admitPlanningContinuation`), which caps planning
  sessions so a planning front cannot consume the whole `maxConcurrent` semaphore and starve WIP
  releases (measured 2026-12-12: 23 planning continuations + 4 persisted holders = 27/27,
  "project capacity gate is full" for an hour), and
- the dashboard's `/api/executor/stats` route, which reports the count beside the persisted footer
  counter so the operator can SEE the capacity the gate actually enforces (the footer read 4/27
  while the gate held 27/27, because in-flight planning sessions are invisible to the persisted
  task-row predicate).

The population is durable truth, not in-memory state: work items in `running` state on the built-in
planning nodes of a live task. The node set is CLOSED and deliberately the built-in planning nodes
(parse / plan / plan-review / plan-replan); a custom workflow whose planning nodes carry other ids is
NOT counted — this is a visibility and cap signal for the shipped planning topology, and widening it
by guesswork would make both consumers disagree with what they measure.

Boundary, stated for both consumers: a `running` row whose lease died with its session is counted
(over-count), which is the conservative direction for a CAP and the honest direction for a visible
count — liveness proof is in-process engine state this reader does not own. Paused and deleted task
rows are excluded: a paused card holds no live session.

FNXC:PlanningSessionCountPausedType 2026-12-12-16:36 (RUFU-1440 hotfix):
`tasks.paused` is an INTEGER flag column (0/1), not boolean — `t.paused IS NOT TRUE` raises
`argument of IS NOT TRUE must be type boolean, not type integer` in PostgreSQL and the query dies.
Measured 2026-12-12T16:2xZ in production after the RUFU-1440/1441 deploy: the dashboard route's
try/catch swallowed the raise and published `planningSessionsRunning: null` (footer fell back to the
persisted counter alone), and the engine's admission paths took their fail-open arms (triage fell
back to the persisted status loop, the drain fence counted 0), so the planning cap bound nothing.
The unit suite never caught it because its fake replaces `store.asyncLayer` and never executes SQL;
the regression pin is the .pg.test.ts companion, which runs this exact query against a real
database with a planted paused task. Use the integer-safe predicate, never `IS [NOT] TRUE`.
*/

/** The closed built-in planning-node set this counter recognizes. */
export const PLANNING_SESSION_NODE_IDS = ["parse", "plan", "plan-review", "plan-replan"] as const;

/*
FNXC:PlanningSessionGlow 2026-12-12-18:20 (RUFU-1445):
The count answers "how many planning sessions hold a capacity slot"; the dashboard ALSO needs to answer
"WHICH cards hold them" so the board can outline exactly the population the footer numerator counts
(RUFU-1441 published the count, and the operator saw 8/27 with only 4 cards glowing blue — the counted
planning sessions were invisible on the board). One closed query returns the DISTINCT task ids of the
SAME population this file counts, with the SAME exclusions (deleted rows, paused rows) and the SAME
closed node set — the two readers may never diverge on what "a running planning session" means.
Sorted at the seam so every consumer compares stable bytes, never query order.
*/

/**
 * List the task ids holding a live planning session: distinct tasks with a `running` work item on a
 * built-in planning node. The glow-set companion of {@link countRunningPlanningSessions}: identical
 * population, identical exclusions, ids instead of a count.
 *
 * Returns an empty array (never throws on an empty board) when the store has no async data layer, and
 * is sorted for referential stability at every consumer. A caller that needs ONLY the number must keep
 * using the count function: hydrating an id list it reduces to a number is the cost RUFU-871 documents.
 */
export async function listRunningPlanningSessionTaskIds(store: TaskStore): Promise<string[]> {
  const layer = store.asyncLayer;
  if (!layer) return [];
  const projectId = layer.projectId;
  if (!projectId) return [];
  return layer.transactionImmediate(async (tx: DbTransaction) => {
    const rows = await tx.execute(sql`
      SELECT DISTINCT w.task_id
        FROM project.workflow_work_items w
        JOIN project.tasks t ON t.id = w.task_id
       WHERE w.project_id = ${projectId}
         AND w.state = 'running'
         AND w.node_id IN (${sql.join(PLANNING_SESSION_NODE_IDS.map((node) => sql`${node}`), sql`, `)})
         AND t.deleted_at IS NULL
         AND COALESCE(t.paused, 0) <> 1
       ORDER BY w.task_id
    `) as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => String(row.task_id));
  });
}

/**
 * Count live planning sessions: distinct tasks with a `running` work item on a built-in planning
 * node. ONE aggregate `count(DISTINCT task_id)` — never a list plus `.length`, because a per-project
 * 5 s read that hydrates rows it then reduces to a number is the cost RUFU-871 documents.
 *
 * Returns 0 (never throws on an empty board) when the store has no async data layer: a light-boot
 * or sqlite-only store simply has no durable work-item rows to count, and both consumers treat 0 as
 * "no planning sessions observed", which is the safe direction for a cap.
 */
export async function countRunningPlanningSessions(store: TaskStore): Promise<number> {
  const layer = store.asyncLayer;
  if (!layer) return 0;
  const projectId = layer.projectId;
  if (!projectId) return 0;
  return layer.transactionImmediate(async (tx: DbTransaction) => {
    const rows = await tx.execute(sql`
      SELECT count(DISTINCT w.task_id)::int AS count
        FROM project.workflow_work_items w
        JOIN project.tasks t ON t.id = w.task_id
       WHERE w.project_id = ${projectId}
         AND w.state = 'running'
         AND w.node_id IN (${sql.join(PLANNING_SESSION_NODE_IDS.map((node) => sql`${node}`), sql`, `)})
         AND t.deleted_at IS NULL
         AND COALESCE(t.paused, 0) <> 1
    `) as unknown as Array<Record<string, unknown>>;
    return Number(rows[0]?.count ?? 0);
  });
}