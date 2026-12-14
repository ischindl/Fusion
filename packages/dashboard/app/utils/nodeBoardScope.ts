/*
FNXC:NodeScopedBoard 2026-12-13-21:47:
Operator directive 2026-12-13 (chat, RUFU-1461): the board must be scopable by node. When the
operator selects a WORKER node (a registered node that owns no project and is not the central
`local` row), the board shows ONLY the work that node processes; on the BASE nodes (`local`, and
any node that owns at least one project — e.g. `rufu` owns RunFusion) the board stays unfiltered.
"Processes" is the same responsible-set vocabulary GET /api/nodes/:id/work already uses: the task
is pinned to the node (`nodeId` / scheduler-resolved `effectiveNodeId`) OR the node actually
EXECUTED or PLANNED it (`executedNodeId` / `plannedNodeId`, engine-stamped, RUFU-1458).

The two predicates live here as pure functions so the board filter and its tests share ONE
definition — a second copy of the vocabulary in App.tsx or the work route would be a drift that
silently changes what "this node's work" means on one surface only.
*/

import type { Task } from "@fusion/core";

/** Minimal node shape the scope decision needs (NodeInfo subset). */
export interface ScopeNodeLike {
  id: string;
  type: string;
}

/** Minimal project shape the ownership decision needs (ProjectInfo subset). */
export interface ScopeProjectLike {
  nodeId?: string;
}

/*
FNXC:NodeScopedBoard 2026-12-13-21:47:
A node is a BASE host when it IS the central identity (`type: "local"` — there is exactly one, and
projects without an owner run on it) or when it OWNS at least one project (the owner engine is the
project's host, so its board is the project's board). Every other registered node is a worker:
selecting it scopes the board to its responsible set. Ownership is read from the CENTRAL project
rows (`projects.nodeId`), never from a remote node's folded availability — a shared-DB mirror's
availability is a routing fact, not an ownership fact (RUFU-1429 kept those two apart).
*/
export function isBaseHostNode(
  node: ScopeNodeLike | null | undefined,
  projects: readonly ScopeProjectLike[],
): boolean {
  if (!node) return true; // no node selected = the unscoped base view
  if (node.type === "local") return true;
  return projects.some((project) => project.nodeId === node.id);
}

/*
FNXC:NodeScopedBoard 2026-12-13-21:47:
The responsible-set membership test, mirroring GET /api/nodes/:id/work's vocabulary exactly:
pinned (task override OR scheduler-resolved effective route) UNION executed UNION planned.
`checkoutNodeId` is deliberately NOT part of it — a checkout lease is transient execution state,
not "the node processes this card", and including it would make the board filter disagree with
the Node Work view it is supposed to agree with.
*/
export function taskScopedToNode(task: Task, nodeId: string): boolean {
  return (
    task.nodeId === nodeId
    || task.effectiveNodeId === nodeId
    || task.executedNodeId === nodeId
    || task.plannedNodeId === nodeId
  );
}

/*
FNXC:NodeScopedBoard 2026-12-13-21:47:
One entry point for the board filter: returns the tasks to render for the selected node. Base
nodes and "no node selected" return the input unchanged (identity, not a copy — the callers keep
their referential-stability memos); worker nodes return the filtered subset.

FNXC:DashboardTypecheck 2026-12-14-06:45:
The parameter and return type are mutable `Task[]`, not `readonly Task[]`: every consumer
(App.tsx's boardScopeTasks/footerTasks chain) feeds the result into props and memos typed with
mutable arrays, and a readonly return made the dashboard typecheck red on main (measured by
RUFU-1260's verify:fast run). The identity branch still returns the SAME array — mutability of
the signature changes no runtime behavior.
*/
export function scopeTasksToBoard(
  tasks: Task[],
  node: ScopeNodeLike | null | undefined,
  projects: readonly ScopeProjectLike[],
): Task[] {
  if (!node || isBaseHostNode(node, projects)) return tasks;
  return tasks.filter((task) => taskScopedToNode(task, node.id));
}

/*
FNXC:NodeScopedBoard 2026-12-14-01:55:
Board.tsx merges per-lane queue-head pages (useTaskQueuePages, up to `limit` rows per lane fetched
straight from the server) ON TOP OF the scoped `tasks` prop — the merge additions bypassed the board
scope entirely, so a worker node selection still rendered every lane's head rows (measured on the
operator's board 2026-12-14: wh-01 showed the full board). This is the scope decision applied to
THOSE additions, sharing the same responsible-set vocabulary as the prop path — one predicate, two
ingress points, no drift. `null`/undefined scopedNodeId = unscoped (base node or no selection).

FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
Both filters in this file are now the SECOND line of defense. A client-side filter can only remove
rows from a page the server already paginated, so it can never ADD a worker node's cards that
creation-order (whole-board page) or queue-order (lane head) ranked beyond the fetch window — the
shape that rendered wh-01's board EMPTY over an actively-working node (measured 2026-12-14). The
server now answers membership in SQL (`nodeId` param on GET /tasks/page, pushed down through
listCurrentTasksPage/listTaskQueuePage into the row-set predicate); these predicates stay applied
because they are idempotent on already-scoped rows and keep the base-node identity path correct.
*/
export function scopeQueueHeadAdditions(
  additions: readonly Task[],
  scopedNodeId: string | null | undefined,
): readonly Task[] {
  if (!scopedNodeId) return additions;
  return additions.filter((task) => taskScopedToNode(task, scopedNodeId));
}
