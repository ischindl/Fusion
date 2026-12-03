import type { TraitFlags } from "./workflows/trait-types.js";

/*
FNXC:WorkflowResolvedColumns 2026-07-30-15:05:
Column-ROLE predicates reachable from every package.

WHY THIS EXISTS AND WHY IT IS NOT A SECOND ABSTRACTION. The role helpers were introduced in
`packages/dashboard/app/utils/columnRoles.ts` — a dashboard-APP module. Measured against the census,
only 150 of 722 lifecycle guards (20%) sit where that module can be imported; engine (316), core
(148), the dashboard SERVER (78) and the CLI (24) cannot reach it at all. This is the SAME
flags-first / legacy-id-fallback predicate placed where the other 80% can call it, and core already
exports `resolveColumnFlags`, so no new resolution machinery comes with it. See
`docs/plans/workflow-owned-merge-stack/fleet-conversion-reachability.md` for the measurement.

SEMANTICS ARE MIRRORED, NOT INVENTED. The three distinctions below are the ones #2685 established
for the dashboard-side set, restated here deliberately so the two cannot answer the same question
differently:

  - `isCompleteColumnRole` does NOT count `archived`. An archived card is finished but not
    *completed*; a throughput surface counting both double-counts it.
  - `isWipColumnRole` keys on `countsTowardWip` — the same flag capacity arithmetic uses, so a board
    cannot have a column that counts toward WIP for capacity but not for this predicate.
  - `isReviewColumnRole` accepts `mergeBlocker` OR `humanReview`. They are separable traits, but
    every caller converted so far asks "is this card in review", for which both qualify. A caller
    that needs exactly one should read the flag directly rather than widen this.

WHY THE LEGACY FALLBACK IS NOT DEAD CODE. Flags are absent in two real states: a card resting in a
column its workflow no longer declares (mid-flight upgrade), and any caller holding a task row
without a resolved IR. A bare `flags.complete === true` returns false in both — silent degradation,
not a visible failure. The fallback is the degraded mode, named once and covered by tests, rather
than an inline id comparison repeated per call site.
*/

/**
 * Legacy column ids, used ONLY when a column has no resolved trait flags.
 *
 * NOT lifecycle rules. `todo` is the post-U11 merged planning column; `triage` is its pre-merge
 * predecessor, retained because a project upgraded mid-flight can still hold cards there while its
 * workflow no longer declares the column.
 */
const LEGACY_INTAKE_COLUMN_ID = "triage";
const LEGACY_PRE_IMPLEMENTATION_COLUMN_IDS: ReadonlySet<string> = new Set(["todo", "triage"]);
const LEGACY_HOLD_COLUMN_ID = "todo";
const LEGACY_REVIEW_COLUMN_ID = "in-review";
/*
FNXC:ForkedProductLine 2026-11-21-21:12 (RUFU-564):
Restored from upstream. d3204c1eeb deleted the archived id together with the role, which left every
`isArchivedColumnRole` question answering from a hard-coded literal at its own call site instead.
 */
const LEGACY_ARCHIVED_COLUMN_ID = "archived";
/*
FNXC:WorkflowResolvedColumns 2026-10-18-18:02 (RUFU-341):
The complete-lane id is now exported because a second consumer must keep the SAME floor.
`resolveTaskCompleteColumns` in `workflows/workflow-lifecycle-traits.ts` falls back to it whenever a
board's lifecycle vocabulary cannot be read, so the overlap-wait release decision and these predicates
cannot answer "is that predecessor finished?" differently — the disagreement that froze a released card.
*/
export const LEGACY_COMPLETE_COLUMN_ID = "done";

/*
FNXC:WorkflowResolvedColumns 2026-11-04-09:40 (RUFU-469):
Exported for the same reason `LEGACY_COMPLETE_COLUMN_ID` is: `resolveTaskWipColumns` in
`workflows/workflow-lifecycle-traits.ts` must fall back to the SAME id `isWipColumnRole(undefined, id)`
answers for a trait-less, column-less, or unreadable board. The overlap-wait release face added by
RUFU-469 refuses itself while the holder stands in a WIP lane, so a degraded board whose WIP floor this
consumer guessed differently would either release a live lease or freeze a delivered card — RUFU-341's
disagreement class, on the other lane.
*/
export const LEGACY_WIP_COLUMN_ID = "in-progress";

/** The subset of resolved trait flags these role questions read. */
export type ColumnRoleTraitFlags = Pick<
  TraitFlags,
  "intake" | "hold" | "countsTowardWip" | "mergeBlocker" | "humanReview" | "complete" | "archived"
>;

/** Does this column play the INTAKE role — the lane a card enters before implementation? */
export function isIntakeColumnRole(flags: ColumnRoleTraitFlags | undefined, columnId: string): boolean {
  return flags ? flags.intake === true : columnId === LEGACY_INTAKE_COLUMN_ID;
}

/**
 * Is this column a PRE-IMPLEMENTATION lane — intake or a hold?
 *
 * Either trait qualifies: both mean work has not started there, so moving a part-done card in
 * risks discarding steps.
 */
export function isPreImplementationColumnRole(
  flags: ColumnRoleTraitFlags | undefined,
  columnId: string,
): boolean {
  return flags
    ? Boolean(flags.intake || flags.hold)
    : LEGACY_PRE_IMPLEMENTATION_COLUMN_IDS.has(columnId);
}

/** Does this column play the HOLD role — a lane a card WAITS in rather than works in? */
export function isHoldColumnRole(flags: ColumnRoleTraitFlags | undefined, columnId: string): boolean {
  return flags ? flags.hold === true : columnId === LEGACY_HOLD_COLUMN_ID;
}

/**
 * Does this column count as WORK IN PROGRESS?
 *
 * Keyed on `countsTowardWip` so this predicate and capacity arithmetic cannot disagree.
 */
export function isWipColumnRole(flags: ColumnRoleTraitFlags | undefined, columnId: string): boolean {
  return flags ? flags.countsTowardWip === true : columnId === LEGACY_WIP_COLUMN_ID;
}

/**
 * Is a card here awaiting REVIEW — a merge-blocking gate or an explicit human approval?
 *
 * Either trait qualifies; see the header note on why this is deliberately the union.
 */
export function isReviewColumnRole(flags: ColumnRoleTraitFlags | undefined, columnId: string): boolean {
  return flags
    ? Boolean(flags.mergeBlocker || flags.humanReview)
    : columnId === LEGACY_REVIEW_COLUMN_ID;
}

/**
 * Is this a terminal-SUCCESS column — work completed, dependencies satisfied?
 *
 * Excludes archived: see the header note. Use `isTerminalColumnRole` for "finished either way".
 */
export function isCompleteColumnRole(flags: ColumnRoleTraitFlags | undefined, columnId: string): boolean {
  return flags ? flags.complete === true : columnId === LEGACY_COMPLETE_COLUMN_ID;
}

/** Is this column ARCHIVED — globally hidden and out of the lifecycle? */
export function isArchivedColumnRole(flags: ColumnRoleTraitFlags | undefined, columnId: string): boolean {
  return flags ? flags.archived === true : columnId === LEGACY_ARCHIVED_COLUMN_ID;
}

/**
 * Is a card here FINISHED either way — completed or archived?
 *
 * Exists because the pattern `column !== "done" && column !== "archived"` is the single most
 * repeated shape in the backlog (e.g. `task-merge.ts` dependency/blocker checks). Naming the union
 * keeps callers from re-deriving it and from accidentally dropping one half.
 *
 * FNXC:ForkedProductLine 2026-11-21-21:12 (RUFU-564): the union is restored from upstream. For ~2.5
 * months this line collapsed it onto `isCompleteColumnRole`, so every "finished either way" consumer
 * silently stopped recognising the archive half, which is what made the mission delivery predicate and
 * `mergeTempTerminalColumns` need their own 2026-10-05 refusals.
 */
export function isTerminalColumnRole(flags: ColumnRoleTraitFlags | undefined, columnId: string): boolean {
  return isCompleteColumnRole(flags, columnId) || isArchivedColumnRole(flags, columnId);
}
