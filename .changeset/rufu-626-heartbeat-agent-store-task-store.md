---
"@runfusion/fusion": patch
---

summary: Heartbeat lanes can release executor-class cards again; a missing TaskStore mount now reports a clear error.
category: fix
dev: The dashboard process builds its AgentStore through the exported `createDashboardAgentStore({ rootDir, asyncLayer, taskStore })` so the heartbeat lane's store is task-capable by construction. New diagnostic getter `AgentStore.taskStoreConfigured` lets `HeartbeatMonitor.start()` warn once about a composition root that mounted no TaskStore. `fn_task_handoff_to_workflow_executor` answers that class as a structured tool error (`isError`, outcome `infrastructure_unavailable`) instead of a raw tool_error, and `already_released` / `assigned_to_other` now name admission (or the other owner) as the next actor instead of reading like a retry hint.
