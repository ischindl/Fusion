import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

let defaultNodeId: string | undefined;
let incarnationId: string | undefined;

/**
 * FNXC:Workspace 2026-08-15-08:23:
 * FUSION_NODE_ID names a deployment slot, not an authority to clear an
 * unexpired lease. Without it, hostname-pid changes after restart, so recovery
 * intentionally waits for TTL; the incarnation prevents restart inheritance.
 */
export function resolveEngineNodeId(): string {
  const configured = process.env.FUSION_NODE_ID?.trim();
  if (configured) return configured;
  return defaultNodeId ??= `${hostname()}-${process.pid}`;
}

/** Per-process identity distinguishes a restarted slot from its predecessor. */
export function resolveEngineIncarnationId(): string {
  return incarnationId ??= randomUUID();
}

/*
FNXC:DelegationNodeIdentity 2026-12-09-14:37:
Per-task delegation to a remote execution node (RUFU-1412) needs the node process to
resolve ITS OWN central.nodes registry row, not the central's. decideNodeDispatch
(packages/engine/src/project/node-dispatch-validation.ts) allows a dispatch only when the
routed target equals `localNodeId`; that localNodeId was resolved as the registry row with
type="local", which on a shared database is the CENTRAL's own row. A remote node registered
under its own name therefore refused every task routed to itself (remote-node-owned-elsewhere)
and could never claim its own work.

The fix resolves the process's registry identity by its configured NAME first, so a node
registered as type="remote" under its own name resolves to itself, and falls back to the
type="local" row only when no configured name matches (the central, or an unnamed node) -
preserving the pre-existing behavior exactly where it was already correct.

These two helpers are deliberately PURE and side-effect-free (no env read inside the
resolver, no hostname-pid synthetic fallback) so the central and a named node can share them
and the resolution is unit-testable without a database or a process env.
*/

/**
 * The central.nodes registry NAME this process identifies as, when explicitly configured.
 *
 * Unlike `resolveEngineNodeId()` this NEVER falls back to a `hostname-pid` synthetic id:
 * an unset FUSION_NODE_NAME / FUSION_NODE_ID means "no configured identity", which makes the
 * caller fall back to its type="local" registry row instead of matching a synthetic string
 * that could collide with a real node name. FUSION_NODE_NAME is preferred (it is the registry
 * name); FUSION_NODE_ID is the deployment-slot fallback.
 */
export function resolveConfiguredNodeName(): string | undefined {
  const fromName = process.env.FUSION_NODE_NAME?.trim();
  if (fromName) return fromName;
  const fromId = process.env.FUSION_NODE_ID?.trim();
  if (fromId) return fromId;
  return undefined;
}

/** Minimal registry-row shape the local-identity resolver reads. */
export type RegistryNodeIdentity = {
  id: string;
  name: string;
  type: string;
};

/**
 * Resolve this process's own central.nodes registry id from the full node list.
 *
 * Order of authority:
 *   1. a registry row whose `name` equals the configured node name (a named node owns its row
 *      regardless of `type`, so a remote-type node resolves to itself, not the central);
 *   2. otherwise the first `type="local"` row (the central's own identity, and the
 *      pre-existing behavior for any process without a matching configured name);
 *   3. `undefined` when neither resolves - callers treat that as "no local identity" and fail
 *      open rather than guess another node's rows.
 */
export function resolveLocalRegistryNodeId(
  registeredNodes: ReadonlyArray<RegistryNodeIdentity>,
  configuredNodeName: string | undefined,
): string | undefined {
  const trimmed = configuredNodeName?.trim();
  if (trimmed) {
    const byName = registeredNodes.find((node) => node.name === trimmed);
    if (byName) return byName.id;
  }
  return registeredNodes.find((node) => node.type === "local")?.id;
}

/*
FNXC:FullEngineOwnership 2026-12-10-21:50 (RUFU-1412):
Two-mode engine topology (operator directive 2026-12-10): one shared database, one UI board,
and engine processes in exactly two roles. A FULL engine owns the whole lifecycle (planning,
WIP, review, merge) of a group of projects assigned to it; a SLAVE is a pure WIP helper that
acts only on tasks explicitly routed to it and hands them back to the owning full engine.
The mode is DERIVED from the assignment, never configured separately: the ownership carrier is
the single-valued central.projects.node_id column, so the invariant "a project has at most one
full owner" is structural - enforced at the assignment seam (assignProjectToNode), not here.
A remote node with one or more assigned projects is full; a remote node with zero is a slave.
The read that decides this fails safe to "slave": an unanswerable assignment read must never
widen a node to full-board access, which is the measured bk3 leak class (2026-12-10).
*/

/** Which engine role this process runs, derived from its registry row + project assignments. */
export type NodeRunMode = "master" | "full" | "slave";

/**
 * Resolve the engine run mode of this process.
 *
 * - `master`: no own registry row, or the row is not type="remote" (the central and every
 *   unresolved identity keep the pre-existing full-board behavior exactly).
 * - `full`: a remote node owning one or more assigned projects - the boot filter restricts it
 *   to those projects, so its lanes need no task scope.
 * - `slave`: a remote node with zero assigned projects - the routed-only task scope applies.
 *   `assignedProjectIds === undefined` means the assignment read FAILED; that fails safe to
 *   "slave", never to "full".
 */
export function resolveNodeRunMode(input: {
  ownNode: RegistryNodeIdentity | undefined;
  /** Project ids assigned (node_id) to this node. `undefined` = the read failed. */
  assignedProjectIds: ReadonlyArray<string> | undefined;
}): NodeRunMode {
  if (!input.ownNode || input.ownNode.type !== "remote") return "master";
  if (input.assignedProjectIds === undefined) return "slave";
  return input.assignedProjectIds.length > 0 ? "full" : "slave";
}
