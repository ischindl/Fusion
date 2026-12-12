---
"@runfusion/fusion": minor
---

summary: Executor footer now shows the capacity the engine gate actually enforces, including live planning sessions.
category: feature
dev: `GET /api/executor/stats` publishes `planningSessionsRunning` (durable count of running planning work items, null on a failed read) and `maxPlanningConcurrency`; `ExecutorStatusBar` renders the Running numerator as persisted holders + planning sessions instead of the persisted half alone. Closes RUFU-1441 — the footer read 4/27 while the gate held 27/27 because in-flight planning sessions were invisible to the persisted task-row predicate.