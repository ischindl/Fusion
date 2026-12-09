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
