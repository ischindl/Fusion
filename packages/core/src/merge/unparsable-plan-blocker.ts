/*
FNXC:UnparsablePlanBlockerLeaf 2026-12-15-11:00 (RUFU-577):
Browser-safe home for the canonical unparsable-step-plan blocker sentence and its classifier.

Why a leaf and not a definition inside merge/task-merge.ts: the dashboard's production bundle aliases
the `@fusion/core` root to the types-only leaf (packages/dashboard/vite.config.ts), and the stall-chip
copy needs the predicate as a VALUE to name the plan repair instead of the Review tab. Routing it
through task-merge.ts would drag the whole merge-door graph (and node:crypto) into the client bundle.
The repo's established answer for a dashboard-needed core value is a small leaf with no runtime imports
that `types.ts` re-exports (merge/stale-content-blocker.ts is the exact precedent).

The definitions live here and merge/task-merge.ts re-exports them, so every existing import path (core
index.ts, index.gate.ts, relative core imports) resolves to the same binding - one literal, consumed by
name on both sides (RefusalOwnership). The sentence is deliberately DISTINCT from the pre-merge
not-run family: `isPreMergeStepsNotRunBlocker` compares with `===` and the wrap-aware classifier
matches by `includes`, and an unparsable plan is never a deferrable gate wait - the repair lane that
reseeds gates against an unreadable plan would loop, so this refusal is final until the plan parses.
*/

export const UNPARSABLE_STEP_PLAN_BLOCKER =
  "task has an unparsable step plan: its PROMPT.md steps cannot be read; repair the plan before merge";

/** True when a merge door or stall derivation reports the unparsable-plan refusal. */
export function isUnparsableStepPlanBlocker(blocker: string | undefined | null): boolean {
  return typeof blocker === "string" && blocker.trim() === UNPARSABLE_STEP_PLAN_BLOCKER;
}