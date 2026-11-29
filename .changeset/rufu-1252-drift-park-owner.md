---
"@runfusion/fusion": patch
---

summary: Cards parked by a workflow-drift error now recover instead of staying stuck forever.
category: fix
dev: The `Workflow drift park:` refusal now nulls `workflowIrPin`/`workflowIrPinNodeId`/`workflowIrPinColumnId` in the same write that parks the card (its sentence always promised this), and a new self-healing sweep `reconcileWorkflowDriftParks` (startup + steady-state maintenance) discharges already-parked cards, clearing the pin only when a freshly resolved workflow graph proves it unreachable. The refusal class is now owned by one core module (`tasks/workflow-drift-park`) that the producer, the merger's recovery arm, the sweep, and both CLI retry surfaces consume; `fn task retry` and `fn_task_retry` also clear a proven-stale pin instead of re-parking the card. Emits `task:reconcile-workflow-drift-park` / `-no-action`.
