import type { Task } from "@fusion/core";

/*
FNXC:StallParkReleaseBound 2026-11-23-04:05 (RUFU-877):
THE ONE FAKE OF `applyInReviewStallObservationFenced`'s PATCH APPLICATION.

Ten hand-written clones of this store seam exist across the engine suite (enumerated below), and every one
of them applied the patch as `Object.assign(task, patch-minus-logEntry)` — which was faithful until
RUFU-877 added a `sourceMetadataPatch` to that patch. Spread-assign stores it on the row as
`task.sourceMetadataPatch`, a property that exists on no real row, so a test would assert against a shape
production cannot produce AND silently miss the only behavior the new field has: `applyInReviewStallObservationFencedImpl`
merges it into `sourceMetadata` KEY BY KEY, because that column also carries `branchContext`, which RUFU-554
proves is unreconstructable once lost. A fake that overwrites the column would let a whole-column write pass
every engine test and destroy unrelated provenance on a real database. The real merge is proven against
PostgreSQL in `packages/core/src/__tests__/postgres/in-review-stall-observation-fence.pg.test.ts`; this
helper makes the fakes agree with that proof instead of with each other.

Clones routed through here: `reliability-interactions/in-review-stall-deadlock-disposition`,
`reliability-interactions/in-review-stall-empty-land-contradiction` (two sites),
`reliability-interactions/in-review-retry-exhausted-policy-convergence`, `review-revision-stall-park`,
`human-merge-approval-recovery`, `self-healing`, `self-healing-query-filter-blindness`,
`verdictless-pre-merge-gate-rerun`, `in-review-stall-progress-race.pg`.
*/

/** The row shape every clone mutates: enough of a Task to hold the fields this patch can carry. */
type StallObservationPatchTarget = Pick<Task, "log"> & Partial<Pick<Task, "sourceMetadata">> & Record<string, unknown>;

/**
 * Apply one fenced stall-observation patch to a fake row, mirroring core's field-bounded semantics:
 * the log entry is the caller's own business (each clone already appends it its way), every other field is
 * assigned, and `sourceMetadataPatch` merges per key — with an explicit `null` clearing the column, which
 * is `updateTask`'s documented contract for the same patch shape.
 */
export function applyStallObservationPatchFields(
  target: StallObservationPatchTarget,
  patch: Record<string, unknown>,
): void {
  const { logEntry: _logEntry, sourceMetadataPatch, ...fields } = patch;
  Object.assign(target, fields);
  if (sourceMetadataPatch === null) {
    target.sourceMetadata = undefined;
  } else if (sourceMetadataPatch !== undefined) {
    target.sourceMetadata = { ...(target.sourceMetadata ?? {}), ...(sourceMetadataPatch as Record<string, unknown>) };
  }
}
