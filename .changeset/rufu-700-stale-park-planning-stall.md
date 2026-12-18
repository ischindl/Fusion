---
"@runfusion/fusion": patch
---

summary: Aged failed/needs-replan/error cards in planning lanes now get a stall badge and audit row naming why.
category: fix
dev: Extends `isStallStatusOwnedByWriter` with a planning-arm fact (`staleParkMarkersUnowned`) over the closed `isPlanningLaneStaleParkStatus` set; the WIP arm and queued-marker clearing keep their answers unchanged. Adds `carriesStoredFailure` so the residual `plan-no-admission` is withheld (`error-names-reason`) when the row's stored error already names a refusal, and records `parkedStatus` in the plan-admission-stall episode and both `task:planning-admission-stalled*` audit rows. Old episodes without `parkedStatus` and existing call-site behavior remain readable and unchanged; no new stall codes, audit event names, or i18n entries.