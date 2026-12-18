---
"@runfusion/fusion": minor
---

summary: A hung or refused engine lane start now names the boot phase and cause, not one opaque stage.
category: internal
dev: Additive status fields on GET /api/engine/status (lastStartFailure.cause/lockKey/phase/phaseAgeMs, startingPhase/startingPhaseAgeMs/startingPhases) plus [engine-start] phase lines in the engine log; no timing constant, banner text, or EngineStatusReason value changed.