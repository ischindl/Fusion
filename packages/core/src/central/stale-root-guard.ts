/*
FNXC:StaleRootBootGuard 2026-12-17-14:10:
RUFU-590's measured failure: the operator moved the project root in a shell, the engine opened a
store over the stale path, `fallbackProjectIdForRoot` minted `local-<sha256(oldRoot)>`, and 137
live cards materialized into a SECOND partition while the dashboard read the frozen real one
(403 cards). The governed rename action moves the tree; this guard makes a second board impossible
to create by accident: a root that carries a project-identity marker but is no longer the
registered path refuses to boot instead of resolving to a path-derived fallback identity.

The evidence is the identity marker (`.fusion/project.json`, written by the central registration
and re-asserted by the rename action). A root WITHOUT a marker is a legacy/unregistered single
project and keeps today's unbound/fallback behavior unchanged — the guard only fires where a
marker exists, because a marker only ever appears after a central registration.

The refusal is the conjunction of the spec's four conditions (all must hold):
1. the marker's id resolves to a registered project;
2. that project's `nodeId` is unset or local (a project assigned to a REMOTE node owns its path
   there — the mesh path-mapping case still boots);
3. the registered path exists on disk (a registry pointing at a vanished directory names no
   competing board; refusing here would lock the operator out of the only surviving candidate);
4. the registered path differs from `rootDir` (resolved-path equality, so a trailing-separator or
   relative spelling of the SAME directory is not a false refusal).

Anything else passes: no marker, unregistered marker, failed registry/node reads (a broken read
must not take every boot hostage — fail-open, the same discipline as the immovable-carrier
admission check), and the explicit-projectId boot, which the factory skips entirely because an
explicit override is the operator naming the partition on purpose.
*/

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { readProjectIdentity, type ProjectIdentity } from "./project-identity.js";
import { resolveConfiguredNodeName, resolveLocalRegistryNodeId } from "../engine-node-identity.js";

type MigrationDb = PostgresJsDatabase<Record<string, never>>;

/**
 * The two stale shapes this guard names. They are distinct operator situations, so the error
 * carries which one fired rather than one prose bucket:
 * - `relocated`: the marker's project IS registered, at a different path — the tree moved and the
 *   registry (or the operator's terminal) has not caught up. The authoritative path is known.
 * - `unregistered-marker`: the marker's project is gone from the registry entirely — booting here
 *   would mint a fallback partition for a board nobody owns anymore.
 */
export type ProjectRootRelocationReason = "relocated" | "unregistered-marker";

/**
 * The pure classifier's full verdict space. Only `relocated` refuses a boot; `unregistered-marker`
 * is classified but deliberately NOT refused (a marker without a registry row describes a legacy
 * single-project root with no registered board to duplicate), and the remaining values are the
 * explicit pass-throughs a reader can audit one by one.
 */
export type ProjectRootRelocationVerdict =
  | "no-marker"
  | "unregistered-marker"
  | "ok"
  | "remote-node"
  | "registered-path-gone"
  | ProjectRootRelocationReason;

export class WorkspaceRootRelocatedError extends Error {
  constructor(
    public readonly rootDir: string,
    public readonly markerProjectId: string,
    public readonly authoritativePath: string | undefined,
    public readonly reason: ProjectRootRelocationReason,
  ) {
    super(
      reason === "relocated"
        ? `Refusing to boot ${rootDir}: it carries the project-identity marker of project ${markerProjectId}, whose authoritative root is ${authoritativePath}. Booting here would create a second board partition for the same project. Run 'fn project rename-workspace' to reconcile the registry, or open the authoritative root.`
        : `Refusing to boot ${rootDir}: it carries the project-identity marker of project ${markerProjectId}, which is no longer registered. Booting here would create a second board partition nobody owns. Re-register the root ('fn project add') or remove the stale marker.`,
    );
    this.name = "WorkspaceRootRelocatedError";
  }
}

/**
 * The pure decision behind the guard, so the boot leg and any future caller share one classifier.
 * Inputs are plain values; the classifier never reads disk or the registry itself.
 */
export function classifyProjectRootRelocation(input: {
  identity: ProjectIdentity | null;
  /** The marker's project row as the registry answered it; `undefined` = not registered. */
  registered: { path: string; nodeId: string | null } | undefined;
  /** This process's resolved registry node id; `undefined` = unresolved (fail-open). */
  localNodeId: string | undefined;
  /** Whether the registered path exists on disk right now. */
  registeredPathExists: boolean;
  rootDir: string;
}): ProjectRootRelocationVerdict {
  const { identity, registered, localNodeId, registeredPathExists, rootDir } = input;
  if (!identity) return "no-marker";
  if (!registered) return "unregistered-marker";
  /*
  FNXC:StaleRootBootGuardNodeScope 2026-12-17-14:40 (RUFU-590):
  A project assigned (central.projects.node_id) to a node OTHER than this process's resolved
  local identity owns its registered path THERE — the mesh path-mapping case. Refusing a boot
  over its marker here would lock the local node out of a board it legitimately sees through a
  mapping, so the verdict passes. An unresolved local identity fails open the same way: the
  guard cannot prove the assignment is local, and a guard that guesses is how an operator gets
  locked out of their own board.
  */
  if (registered.nodeId && registered.nodeId !== localNodeId) return "remote-node";
  if (!registeredPathExists) return "registered-path-gone";
  return resolve(registered.path) === resolve(rootDir) ? "ok" : "relocated";
}

/**
 * Resolve the registered project row of a marker id. Mirrors `lookupRegisteredProjectIdByPath`
 * (never throws): a read failure yields `{ readFailed: true }`, which the caller reads as
 * "proceed with today's resolution" — a broken registry must not fabricate a refusal.
 */
export async function lookupRegisteredProjectById(
  db: MigrationDb,
  projectId: string,
): Promise<{ row: { path: string; nodeId: string | null } | undefined } | { readFailed: true }> {
  if (!projectId) return { readFailed: true };
  try {
    const rows = (await db.execute(
      sql`SELECT path, node_id FROM central.projects WHERE id = ${projectId} LIMIT 1`,
    )) as Array<{ path: string; node_id: string | null }>;
    const first = rows[0];
    return { row: first ? { path: first.path, nodeId: first.node_id ?? null } : undefined };
  } catch {
    return { readFailed: true };
  }
}

/**
 * Resolve this process's own central.nodes registry id for the guard's local/remote decision.
 * Best-effort: an unreadable node registry yields `undefined`, which the classifier reads as
 * fail-open (a project with ANY node_id assignment then passes as remote).
 */
export async function resolveGuardLocalNodeId(db: MigrationDb): Promise<string | undefined> {
  try {
    const rows = (await db.execute(
      sql`SELECT id, name, type FROM central.nodes`,
    )) as Array<{ id: string; name: string; type: string }>;
    return resolveLocalRegistryNodeId(rows, resolveConfiguredNodeName());
  } catch {
    return undefined;
  }
}

/**
 * The boot-leg assertion: refuse when `rootDir` carries a project-identity marker whose project
 * is registered locally at a DIFFERENT, still-existing path. Every other shape passes silently
 * (see the module header for the full conjunction and its fail-open arms).
 */
export async function assertProjectRootNotRelocated(db: MigrationDb, rootDir: string): Promise<void> {
  if (!rootDir) return;
  const identity = readProjectIdentity(rootDir);
  if (!identity) return;
  const lookup = await lookupRegisteredProjectById(db, identity.id);
  if ("readFailed" in lookup) return;
  const registered = lookup.row;
  const localNodeId = registered ? await resolveGuardLocalNodeId(db) : undefined;
  const registeredPathExists = registered ? existsSync(registered.path) : false;
  const verdict = classifyProjectRootRelocation({
    identity,
    registered,
    localNodeId,
    registeredPathExists,
    rootDir,
  });
  if (verdict !== "relocated") return;
  throw new WorkspaceRootRelocatedError(rootDir, identity.id, registered?.path, verdict);
}

/*
FNXC:StaleRootBootGuardLegacyAlias 2026-12-17-14:45 (RUFU-590):
`lookupRegisteredProjectPathById` was the draft's path-only lookup; the guard now reads
`node_id` beside `path`, so the row-shaped lookup above is the single seam. The old name is
kept as a thin alias so any caller written against the draft (and the package entry export)
keeps resolving — it answers with the path only and never the node scoping.
*/
export async function lookupRegisteredProjectPathById(
  db: MigrationDb,
  projectId: string,
): Promise<{ path: string | undefined } | { readFailed: true }> {
  const lookup = await lookupRegisteredProjectById(db, projectId);
  if ("readFailed" in lookup) return lookup;
  return { path: lookup.row?.path };
}