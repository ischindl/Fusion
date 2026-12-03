import { ARCHIVED_SENTINEL_LANES } from "../project-lane-vocabulary.js";
import { LEGACY_COMPLETE_COLUMN_ID } from "../column-roles.js";
import { resolveTaskCompleteColumns } from "../workflows/workflow-lifecycle-traits.js";
import type { WorkflowIr } from "../workflows/workflow-ir-types.js";
import type { WorkflowSelectionCache } from "../workflows/workflow-ir-resolver.js";

/*
FNXC:OverlapTerminalLane 2026-12-03-16:05 (RUFU-1232 — one vocabulary answers "can this lane still deliver?"):
Terminality of a HOLDER's lane was spelled three ways on this tree: the trait-resolved `complete` set behind
the release predicate (`resolveTaskCompleteColumns`, legacy floor `done`), the exported
`resolveTerminalColumnsFor` (also legacy-floored, 21 call sites across 15 engine files), and a module-private
`TERMINAL_BLOCKER_COLUMNS = ["done", "archived"]` inside the resume analysis. Only the third compared column
IDS, so a board whose finished lane is renamed discharged file-scope waits in the reconciliation pass and kept
refusing them at the execution gate — one card, two answers, and the refusal wins because it is what the waiter
sees.

This module is the ONE vocabulary both consumers answer through. It is a predicate over a resolved set, not a
widened set, on purpose: `resolveTerminalColumnsFor` cannot be the base (its union is legacy-only and carries
no soft-delete sentinel) and widening it would silently change 21 unrelated call sites. Membership comes from
`resolveTaskCompleteColumns` — every `complete`-trait lane, since a board may declare several — UNIONED with
`ARCHIVED_SENTINEL_LANES`, never substituted for it: `archived` stopped being a lane when archive removal
landed and survives as the soft-delete sentinel whose rows still carry the literal, so dropping it re-strands
every wait whose holder was soft-deleted (measured 11 such holders on 2026-11-26).

A caller that resolved the board's vocabulary passes it in the context; a caller that did not gets
`TERMINAL_LANE_FALLBACK`, which is exactly the honest floor the deleted array carried — `done` by id plus the
sentinel. That fail-soft is NOT a guess about a custom lane: an unresolvable IR answers terminal for `done` and
for nothing else, so an unknown lane name is never terminal, and an unreadable COLUMN is never terminal either
(RUFU-882: "no answer" is never evidence of absence).
*/

/** The lanes that are terminal when the board's own vocabulary could not be read: the legacy id plus the soft-delete sentinel. */
export const TERMINAL_LANE_FALLBACK: ReadonlySet<string> = new Set<string>([LEGACY_COMPLETE_COLUMN_ID, ...ARCHIVED_SENTINEL_LANES]);

/** What a caller may hand this predicate when it already resolved the holder's board vocabulary. */
export interface TerminalLaneContext {
  /** The holder's terminal lanes, from `resolveTerminalLaneColumns`. Absent means "never resolved" → fallback. */
  terminalColumns?: ReadonlySet<string> | undefined;
}

/**
 * True when a holder resting in `column` can never publish work again: one of its board's terminal lanes, or
 * the soft-delete sentinel. `undefined` / empty is NOT terminal — an unreadable lane is an absent answer, not
 * a finished card.
 */
export function isTerminalLaneColumn(column: string | null | undefined, ctx?: TerminalLaneContext): boolean {
  if (!column) return false;
  if (ARCHIVED_SENTINEL_LANES.has(column)) return true;
  return (ctx?.terminalColumns ?? TERMINAL_LANE_FALLBACK).has(column);
}

/**
 * The holder's board vocabulary, resolved: every `complete`-trait lane plus the soft-delete sentinel, or the
 * legacy floor when the workflow cannot be read.
 *
 * `resolveTaskCompleteColumns` is reused rather than re-derived — it owns the legacy floor and the
 * never-throws contract (RUFU-341: an empty answer must mean "this board declares no complete lane", never
 * "the vocabulary could not be read"), so this seam and the release predicate cannot disagree about whose
 * workflow they describe.
 */
export async function resolveTerminalLaneColumns(
  store: Parameters<typeof resolveTaskCompleteColumns>[0],
  taskId: string,
  cache?: Map<string, WorkflowIr>,
  selectionCache?: WorkflowSelectionCache,
): Promise<ReadonlySet<string>> {
  const complete = await resolveTaskCompleteColumns(store, taskId, cache, selectionCache);
  // `resolveTaskCompleteColumns` already answers the legacy `done` floor for a trait-less / unreadable board,
  // so this union is the whole rule: resolved lanes when there is a workflow, the honest floor when there is
  // not, and the soft-delete sentinel in both cases.
  return new Set<string>([...complete, ...ARCHIVED_SENTINEL_LANES]);
}
