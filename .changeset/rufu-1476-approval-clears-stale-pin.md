---
"@runfusion/fusion": patch
---

summary: Plan approval clears the stale workflow IR pin, stopping misleading resume-placement diagnostics.
category: fix
dev: Adds three null fields (workflowIrPin, workflowIrPinNodeId, workflowIrPinColumnId) to the approve-plan route's shared approvalPatch in packages/dashboard/src/routes/register-task-workflow-routes.ts; updateTask's existing null sentinel performs the clear on both the decision-evidence and final writes. Adapted from upstream PR #3722.
