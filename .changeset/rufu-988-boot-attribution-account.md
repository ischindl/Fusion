---
"@runfusion/fusion": patch
---

summary: Boot-stall attribution now names the phase running at the deadline and closes the time account exactly.
category: fix
dev: The factory announces every phase start and names the previously silent regions (resolveDatabaseOptions, embeddedStart, joinedInstanceRetryBackoff, sqliteAutoMigration, projectIdentity, connectionRebind, taskStore.init). TaskStoreBootTransientError details gain coveredMs, unattributedMs, and inFlightPhase (string | null); coveredMs + unattributedMs === elapsedMs exactly. details.attribution and the rendered Boot attribution line now include the account tail (IN-FLIGHT marker for the running phase, unattributed remainder with its boundary). The 30000ms budget, transient classification, cooldown, and retry contract are unchanged.