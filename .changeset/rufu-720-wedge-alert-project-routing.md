---
"@runfusion/fusion": patch
---

summary: Fix wedge/stall alerts silently dying in multi-project daemons; stuck cards now alert through their own project.
category: fix
dev: Wedge/stall notification dispatch resolves through a project-keyed registry (getNotificationServiceForProject) instead of a process-global pointer owned by the last-constructed NtfyNotifier, so a card is only ever notified by its own project's store-bound service; an unregistered project id resolves to undefined with one throttled warn, never a foreign service. The live-read catch now distinguishes a typed absent-row miss ("not found") from a read failure, and a non-absent failure no longer clears durable pending wedge evidence.
