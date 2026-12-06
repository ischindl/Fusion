---
"@runfusion/fusion": minor
---

summary: Agent log rows now say which session wrote them, so a heartbeat poll no longer reads as the card's own activity.
category: feature
dev: Persisted `AgentLogEntry.lane` takes the session-purpose vocabulary (`executor | triage | reviewer | merger | heartbeat | validation`); `agent` remains the logger's role. `getAgentLogs`/`getAgentLogCount`/`getAgentLogsByTimeRange` accept `{ excludeLane }`, applied before pagination and counting; `fn_task_logs_read` and `GET /tasks/:id/logs` gain `exclude_lane`, and the run-timeline response gains `counts.logEntriesByLane`. Rows with no `lane` keep their pre-attribution behavior everywhere.
