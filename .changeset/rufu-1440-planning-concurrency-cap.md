---
"@runfusion/fusion": minor
---

summary: Cap concurrent planning sessions with a new maxPlanningConcurrency setting (default 10) so planning cannot starve WIP.
category: feature
dev: New project setting `maxPlanningConcurrency` (positive finite, default 10, no disable sentinel) resolved via `resolveMaxPlanningConcurrencySetting` in `workflow-capacity.ts`. Both planning admission paths honor it: triage's poll loop gates on `admissionRoom = min(projectRoom, planningRoom)` and the throttle row names `planning-concurrency-cap` as the binding gate with `planningCap`/`planningConcurrency` counts; the continuation drain re-checks the durable planning-session count (`countRunningPlanningSessions`) at the serialized ownership authority and defers with the existing `deferred-capacity` outcome. Closes RUFU-1440.