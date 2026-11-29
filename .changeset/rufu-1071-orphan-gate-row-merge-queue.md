---
"@runfusion/fusion": patch
---

summary: Finished, approved cards stop getting stuck unmergeable behind a retired gate or a missing merge-queue entry.
category: fix
dev: The merge door's failed/pending step-result scans are now scoped to the card's resolved required-gate identity (`deriveRequiredPreMergeStepIds`), and two self-healing sweeps were added — `reconcile-orphaned-pre-merge-gate-rows` (stamps `supersededAt` on a gate row the card no longer requires; never deletes, never moves) and `reconcile-review-lane-merge-queue-gap` (re-enqueues a review-lane card with no `merge_queue` row, bounded to 3 per review-lane residency via `sourceMetadata.reviewLaneQueueGapEpisode`, so a card re-handed-off after a `REVISE` starts with a fresh budget). Every consumer that disposal-decides a card (moves it to `done` or emits `merged`) now forwards that gate identity, so a `failed` gate row retired by a dependency change can no longer read as "nothing blocking" to the no-op finalize lane. Each sweep emits a repaired/no-action run-audit pair plus one History line per published record.
