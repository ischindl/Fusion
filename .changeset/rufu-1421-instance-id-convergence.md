---
"@runfusion/fusion": patch
---

summary: Converge accreted workflow node instance ids to their container so junk-width seeds self-heal.
category: fix
dev: enclosingContainerInstanceId (packages/engine/src/workflows/workflow-graph-executor.ts) now peels EVERY trailing #<iteration>:<nodeId> repetition iteratively instead of a single pass. The 2026-08-10 single-pass peel reached equilibrium on already-accreted seeds (removed one segment, the foreach/loop branch appended one back), which stopped growth but persisted junk width: the August 2026 FN-8869 episode left 31,989 workflow_work_items rows with run_id/node_instance_id up to 191,129 chars (~3.6 GB) that unbounded readers reloaded until the engine hit the V8 heap ceiling (hourly ABRT crash churn measured 2026-12-10). Iterative convergence makes a junk-width seed normalize to the bare container on the next dispatch. Genuine nesting (outer#1:inner for a leaf in a nested foreach) is preserved unchanged. RUFU-1421.
