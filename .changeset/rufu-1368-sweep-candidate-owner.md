---
"@runfusion/fusion": patch
---

summary: Stranded-continuation repair failures now name their cause: one History line per card window, one console line per pass.
category: fix
dev: Candidate `sweep:candidate-failure` rows gain an optional closed `cause` key from `SWEEP_FAILURE_CAUSES` (`task-read`, `verdict-evaluation`, `row-transition`, `audit-emit`, `unattributed`), assigned by construction at labelled risky awaits in `reconcileStrandedContinuationsFrom`. The failing card carries one window-bounded History line per `(node, cause)` through the duck-typed `logEntryOnce` seam. Per-candidate console warns are gated on the episode claim returned by `emitSweepFailureAudit` (repeats demote to debug) and one aggregate warn per pass names the count. Audit-row cadence is unchanged; no window, threshold, or retry was widened.