---
"@runfusion/fusion": patch
---

summary: Older ready work no longer loses a free slot to newer work from another lane.
category: fix
dev: The scheduler's `execute:<projectId>` provider on `projectAdmissionCoordinator` had no writer since U11 deleted the legacy todo dispatcher, so cross-lane capacity questions outside a scheduler pass always saw an empty execute lane. It now serves a pass-scoped projection of the execute candidates the hold/release sweep refused at the capacity gate, and an execute pass honours a handoff its project already holds instead of being refused by its own pending reservation. One function ends a handoff, wired at the pass's `finally`, `stop()`, the dispatched-move transfer, the symbol-lock refusal, the reservation handle release, and the closure catch. New seam: `ProjectAdmissionCoordinator.hasReservationFor(projectId, taskId)`.
