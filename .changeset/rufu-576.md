---
"@runfusion/fusion": patch
---

summary: Aggregate run-audit sink degradation into one windowed log signal and stop the audit table growing forever.
category: fix
dev: Adds packages/core/src/run-audit/sink-health-window.ts; the awaited seam lanes, hand-off notices, and drain writer fold into a single "audit sink degraded" warn per 60s window (counts and latency only, log-only, per-event detail demoted to debug). The run_audit_events retention prune is re-keyed on (project_id, timestamp) in bounded batches so taskless/synthetic rows and rows of purged tasks are collected; the narrow RUFU-344 store:open exception is retired as subsumed. Emit, write, and batch bounds are unchanged. Measured census and decision table in docs/solutions/reliability/run-audit-sink-timeout-and-bloat.md.