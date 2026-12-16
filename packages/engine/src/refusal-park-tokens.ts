/*
FNXC:RefusalTokenSingleSource 2026-12-07-12:44 (CEO heartbeat, from agent-d6802303's measurement):
Every terminal park in the engine names itself with an ALL-CAPS token written into `task.error`. Seven of
those tokens were READ as raw strings by `workflows/unclaimed-graph-work.ts::hasDurableRecoveryRecord`,
while the writing side owned four exported constants, one unexported module-local constant, and two tokens
with no owner at all. One token therefore existed as two independent literals, which is the exact shape
AGENTS.md "RefusalOwnership" forbids: "the matcher consumes the SAME exported literal the producer writes
- a repeated string on the matching side is a drift that silently orphans every parked card."

Two measured consequences of the duplication, both in the matcher that decides whether a dead graph row is
already announced (and therefore must NOT be redriven):
1. Renaming any producer constant would leave the matcher's raw string sitting silent - the card stops
   being recognised as announced and the seam re-drives a failure a named owner already holds.
2. `executor/execution-rearm.ts` carried BOTH spellings in one file (the exported prefix and a raw
   template in its own terminal park), and `executor/route-graph-merge-failure-to-retry.ts` authored its
   token through a runtime transform of `MERGE_BOUNDARY_UNPROVEN_VALUE`
   (`.toUpperCase().replaceAll("-", "_")`), so the matcher compared against a string no producer writes
   literally.

This module is the SINGLE WRITER of those literals. Owner lanes keep their established exported names by
re-exporting from here, so every existing import site (including the test lane) stays green; producers
interpolate these constants into the error they store; matchers `startsWith`/`includes` them. Shared
refusal-literal leaf module precedent: `packages/core/src/central/isolation-refusal.ts`.

Scope of the ratchet: `packages/engine/src` only. `PLANNING_FAILED_EXHAUSTED:` legitimately carries a
second copy inside `@fusion/core` (`tasks/planning-stranded-retry.ts`) because core cannot import engine -
that duplication is structural, not drift, and a scan that reached into core would demand the impossible.
*/

/** RUFU-308: the terminal park after the execution re-arm budget is spent. Sticky-hold marker. */
export const EXECUTION_REARM_EXHAUSTED_PREFIX = "EXECUTION_REARM_EXHAUSTED";

/** RUFU-768: planning re-seeded past its cycle ceiling; operator repair is required. */
export const PLANNING_RESEED_CYCLE_EXHAUSTED_PREFIX = "PLANNING_RESEED_CYCLE_EXHAUSTED";

/**
 * RUFU-288: the durable planning-handoff fence park. Carries the colon deliberately - requiring the
 * prefix, not just the `planningFailure` marker, is what keeps a recovered card's stale marker from
 * re-parking or re-alerting it.
 */
export const PLANNING_FENCE_PARK_ERROR_PREFIX = "PLANNING_FENCE_UNAVAILABLE:";

/**
 * Pre-RUFU-288 shape: the authoring-exhaustion sentence triage wrote for EVERY planning failure, fence
 * refusals included. This build writes no new one, so the token survives only as the legacy population
 * the fence-park sweep still has to select.
 */
export const PLANNING_FAILED_EXHAUSTED_PREFIX = "PLANNING_FAILED_EXHAUSTED:";

/**
 * RUFU-485: the deterministic spec checker refused its own output twice with an identical verdict.
 * Lane-separated from `PLANNING_RESEED_CYCLE_EXHAUSTED` (drifting failure) and the fence tokens
 * (infrastructure); blurring the three is what makes an un-actionable remedy get named.
 */
export const DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED = "DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED:";

/**
 * FN-9168: the merge boundary is unproven, so the card parks rather than merging on an unverified
 * landing. The graph lane's failure VALUE is the kebab-case `merge-boundary-unproven`; this is the
 * error-prefix form, written literally here instead of derived from the value by a transform.
 */
export const MERGE_BOUNDARY_UNPROVEN_ERROR_PREFIX = "MERGE_BOUNDARY_UNPROVEN";

/** FN-7863: the execute node re-queued the same no-progress signature until the loop budget ran out. */
export const EXECUTION_DISPATCH_LOOP_EXHAUSTED_PREFIX = "EXECUTION_DISPATCH_LOOP_EXHAUSTED";

/*
FNXC:SpecShapeRepair 2026-12-16-18:00 (RUFU-752):
The spec-shape repair lane's own terminal. A planning-lane duplicate-section refusal that the content-
preserving repair has already been granted three times over the SAME spec fingerprint parks here
instead of parking ownerless: the card keeps a named remedy (fix the duplicate at its source - the
on-disk PROMPT.md, the planner template, or the card description - which changes the spec fingerprint
and earns a fresh episode) rather than RUFU-489's silent `failed`. Lane-separated from
`DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED` (a refusal the checker cannot change) and from
`PLANNING_RESEED_CYCLE_EXHAUSTED` (a drifting failure): this is a repair that stopped converging, and
blurring the three is what makes an un-actionable remedy get named. Carries the colon so `startsWith`
— not the bare token — is the one discriminator every consumer uses.
*/
export const SPEC_SHAPE_REPAIR_EXHAUSTED = "SPEC_SHAPE_REPAIR_EXHAUSTED:";
