---
"@runfusion/fusion": patch
---

summary: Self-healing no longer marks a gate on an already-delivered or merged task as a failed review.
category: fix
dev: `reconcile-orphaned-pending-step-results` gains write-seam admission. A `pending` gate row is now left byte-identical when the card rests in a complete-role lane or carries a durable merge record (`mergeDetails.mergeConfirmed` with a non-empty `commitSha`), instead of being rewritten to `failed` and bumping the delivered card's `updatedAt`. The row is never deleted and never stamped `skipped`, so a genuinely stranded card is still recovered and no reviewer waiver is fabricated. Each decline emits one deduped `task:reconcile-orphaned-pending-step-results-no-action` row with `reason` `terminal-column` or `durable-merge-record`.
