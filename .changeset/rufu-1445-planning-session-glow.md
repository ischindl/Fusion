---
"@runfusion/fusion": patch
---

summary: Planning-session cards now glow like running ones — the footer numerator and the board outlines count the same cards.
category: fix
dev: GET /api/executor/stats publishes planningSessionTaskIds from the same durable read as planningSessionsRunning (count derived from ids, identical by construction); a new module store (useSyncExternalStore) feeds isTaskAgentActive's optional planningSessionTaskIds set to TaskCard, ListView rows and Board column headers. The queued gate is the one measured exception a planning-set member bypasses (a running planning work item contradicts the scheduler transient); every other gate still subtracts, so glow stays a subset of the slot-holding population.
