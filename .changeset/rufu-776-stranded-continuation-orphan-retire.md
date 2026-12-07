---
"@runfusion/fusion": patch
---

summary: Stranded-continuation sweep: orphaned rows retire once; repeated failures leave a durable, horizon-bounded record.
category: fix
dev: reconcileStrandedWorkflowContinuations reads the owning card through readLinkedTaskOrUndefined, so a typed TaskNotFoundError (hard miss or tombstone read) drives the existing task-missing -> retire disposition instead of a per-pass warn storm. Repeated per-item failures now stamp retryAfter/deferredSince/lastError on the work-item row via the pure strandedFailureDeferral helper (same deferral ladder and RECLAIM_DEFERRAL_HORIZON_MS as the wait path; never stamped on runnable/retrying or due-gated-owner holds; refused past the horizon). No new audit event type; the existing sweep:candidate-failure row remains the per-window record.