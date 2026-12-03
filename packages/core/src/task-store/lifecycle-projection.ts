/*
FNXC:TaskLifecycleProjection 2026-11-13-00:37 (RUFU-583):
Requirement this file exists to satisfy, stated by the operator: "include an explicit lifecycle state
in the list projection (deleted/archived at minimum) so absence of the field cannot read as 'alive'."

The measured defect: `rowToTask` maps `deletedAt: row.deletedAt ?? undefined`
(`task-store/serialization.ts:365`), so on a live row the key is `undefined` and `JSON.stringify`
omits it entirely. A consumer therefore cannot tell "this card is live" from "this projection never
told me anything about deletion", and the reflex filter `deletedAt is falsy` is blind by construction.
That is not hypothetical: on saneca five soft-deleted cards were listed with live-looking columns and
a verification built on that filter reported "0 of the deleted cards still present" while one of the
five had never been deleted at all (its delete was REFUSED for lineage references). The filter could
see neither the tombstones nor the survivor.

So the HTTP task projection states lifecycle on EVERY row, derived here by one total function that
answers for every row shape, and no consumer is permitted to reconstruct the state by filtering ids.

Two boundaries that keep this helper narrow:
 - This is a per-row LIFECYCLE state, not a workflow-lane fact. `Task.column` says where a card sits
   on a board; this says whether the card is still a live record at all. Lane resolution
   (`project-lane-vocabulary.ts`, workflow IR roles) stays a separate authority and is not consulted
   beyond the one sentinel-lane test named below.
 - It is a PROJECTION field. It is derived at the HTTP boundary and never persisted by a write path;
   stamping it inside `rowToTask` is deliberately NOT done, because that would push a derived key
   into engine-internal Task objects, SSE payloads, and exact-equality engine tests that are outside
   this contract.

Exactly TWO archival facts are admissible as evidence here, and no third may be invented:
 1. `Task.archivedAt` (`types/task/task-core.ts:2440`) — documented as present only on payloads
    hydrated from archived entries.
 2. `task.column` ∈ the caller's resolved `archived` lanes — on a board that declares the lane this is
    the archive destination; for a caller that supplies no lanes it is the legacy `archived` id, which is
    also the physical sentinel a soft delete stamps.
An earlier draft of this card claimed `getTaskImpl` stamps `archivedAt`; that was wrong (it throws
`TaskNotFoundError` for a tombstone), which is why the second fact is listed explicitly rather than
trusting the first to always arrive.
*/
import { LEGACY_COLUMN_IDS_BY_ROLE } from "../project-lane-vocabulary.js";
import type { Task } from "../types.js";

/**
 * The lifecycle state every projected task row carries.
 *
 * - `live` — a live record; the only state a default (non-forensic) board read may contain.
 * - `deleted` — a soft-deleted tombstone: `deletedAt` is set. Reachable only on a forensic read
 *   (`includeDeleted`), which RUFU-583 made genuinely reachable at the SQL layer.
 * - `archived` — archival evidence without a deletion timestamp: an archive-hydrated payload
 *   (`archivedAt`) or a row resting in the historical sentinel lane.
 */
export type TaskLifecycleState = "live" | "deleted" | "archived";

/** The key the HTTP projection carries the state under. Named once so routes cannot drift. */
export const TASK_LIFECYCLE_FIELD = "lifecycle" as const;

/**
 * Total derivation: every Task answers, and the answer is one of three literals.
 *
 * Precedence is deliberate: `deletedAt` WINS over any archival evidence, because a soft delete stamps
 * the sentinel lane too (`async-persistence.ts:667`), so a tombstone would otherwise read as merely
 * `archived` and a caller asking "was this deleted?" would get a wrong answer for exactly the rows
 * they asked about.
 *
 * FNXC:ForkedProductLine 2026-11-21-21:21 (RUFU-564):
 * `archivedLanes` is an OPTIONAL resolved answer, the same shape `getLiveTaskColumn` already uses. This
 * derivation is SYNC and runs at the HTTP boundary on every projected row, so it cannot pay a store read
 * per row; an async caller that already resolved the vocabulary passes it, and an omitted argument keeps
 * answering with the legacy `archived` id exactly as d3204c1eeb's fixed sentinel did. The sentinel export
 * this replaced (`ARCHIVED_SENTINEL_LANES`) is deleted, because on the restored upstream vocabulary the
 * `archived` id is a real board lane again and a constant cannot express "which lane this project names".
 */
export function deriveTaskLifecycle(
  task: Pick<Task, "deletedAt"> & Partial<Pick<Task, "archivedAt" | "column">>,
  archivedLanes?: ReadonlySet<string>,
): TaskLifecycleState {
  if (task.deletedAt) return "deleted";
  if (task.archivedAt) return "archived";
  if (task.column && (archivedLanes ?? LEGACY_ARCHIVED_LANES).has(task.column)) return "archived";
  return "live";
}

/**
 * The degraded fallback when a caller supplies no resolved lanes — the built-in archive column id.
 *
 * DELIBERATE-LITERAL (RUFU-564, 2026-12-02-08:34): this is the labelled legacy id kept at a SYNC
 * boundary on purpose. `deriveTaskLifecycle` runs per projected row at the HTTP edge, where resolving
 * lanes would cost a workflow read per row, so async callers pass their resolved set and this constant
 * answers only for a caller that has none — the same trade `getLiveTaskColumn` documents.
 */
const LEGACY_ARCHIVED_LANES: ReadonlySet<string> = new Set<string>(LEGACY_COLUMN_IDS_BY_ROLE.archived ?? ["archived"]);

/**
 * The stamp a projection applies, so a route cannot apply half the contract: it always sets
 * `lifecycle`, derived, never guessed, and never mutates the caller's row.
 *
 * Applied at the HTTP boundary AFTER the store call and after the route's best-effort enrichments
 * (`branchProgress`, `plannerOverseerState`, `awaitingPlanning`), all of which spread `{...task}` —
 * the stamp therefore survives their spreads regardless of row shape, which is what makes it
 * independent of the RUFU-902 board-feed projection and the RUFU-615/RUFU-627 `fields` declaration.
 */
/*
FNXC:ForkedProductLine 2026-12-02-14:07 (RUFU-564):
`archivedLanes` rides through the stamp so an async boundary can answer for a RENAMED archive lane. The
routes awaiting their store read can resolve the vocabulary once per response and hand it down; the stamp
itself stays synchronous and per-row, so resolving is never paid per row. Omitting the argument keeps the
degraded legacy answer (`LEGACY_ARCHIVED_LANES`), which is what a caller with no workflow access gets.
Without this the derivation accepted resolved lanes but no production caller could deliver them, so a card
filed into a lane renamed away from `archived` was excluded from the live feed by SQL and then stamped
`live` on any read that did return it — the two surfaces disagreeing on the same card.
*/
export function withTaskLifecycle<T extends Task>(task: T, archivedLanes?: ReadonlySet<string>): T & { [TASK_LIFECYCLE_FIELD]: TaskLifecycleState } {
  return { ...task, [TASK_LIFECYCLE_FIELD]: deriveTaskLifecycle(task, archivedLanes) };
}

/** List-shaped form of {@link withTaskLifecycle}; stamps every row, preserving order. */
export function withTaskLifecycleAll<T extends Task>(tasks: readonly T[], archivedLanes?: ReadonlySet<string>): Array<T & { [TASK_LIFECYCLE_FIELD]: TaskLifecycleState }> {
  return tasks.map((task) => withTaskLifecycle(task, archivedLanes));
}

/**
 * Reads the stamped field back off a projected row. Returns `undefined` when the row never passed
 * through the projection, which lets a consumer distinguish "the server said this is live" from
 * "this payload predates the contract" instead of defaulting to `live` silently.
 *
 * DELIBERATE-LITERAL: archived — the three literals below belong to {@link TaskLifecycleState}, this
 * projection's own state vocabulary, and are never board column names: the receiver `value` is the
 * stamped `lifecycle` field read off the row. Resolving a state literal against a task workflow would
 * be the category error the census names, so the site is marked rather than converted.
 */
export function readTaskLifecycle(row: unknown): TaskLifecycleState | undefined {
  const value = (row as { [TASK_LIFECYCLE_FIELD]?: unknown } | null | undefined)?.[TASK_LIFECYCLE_FIELD];
  return value === "live" || value === "deleted" || value === "archived" ? value : undefined;
}
