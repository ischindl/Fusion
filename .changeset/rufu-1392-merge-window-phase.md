---
"@runfusion/fusion": minor
---

summary: Cards inside a merge window now name their phase: running, queued, cooldown, rebuilding, or abandoned.
category: feature
dev: Derived from the `sourceMetadata.mergeWindowPhase` episode authored by the engine's single merge-window seam; five new `TaskStallReasonCode` values render on the card face and detail banner in all seven locale catalogs, survive the fresh-agent-log clear, and are never alertable. No episode, no answer — a merge-active status alone never infers a phase.
