---
"@runfusion/fusion": patch
---

summary: Workflow switches now retire stale graph-position rows, so a switched card is dispatchable again instead of wedged.
category: fix
dev: New apply step reconcileTaskContinuationAfterWorkflowSwitchImpl wired into both switch seams retires kind:task continuation rows whose nodeId the target IR does not declare (lastError superseded-by-workflow-switch), clears a stale workflowIrPin trio, and emits one task:workflow-switch-continuation audit row plus one History line per reconciled switch. Placement stays resolveResumePlacement's province. Pinned by workflow-switch-continuation.pg.test.ts and workflow-switch-continuation.test.ts.
