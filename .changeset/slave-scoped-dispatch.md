---
"@runfusion/fusion": minor
---

summary: Remote nodes now dispatch only tasks routed to them - master/slave topology on a shared database.
category: feature
dev: Scheduler gains an isSlaveMode scoped-worker arm at the node-routing leg (scheduler.ts); InProcessRuntime enables it when the process's own registry identity resolves to a type="remote" row, so a named remote node never races the master engine for unrouted tasks. Unrouted tasks stay with the central engine.
