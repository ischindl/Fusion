---
"@runfusion/fusion": patch
---

summary: Agent tool store boots defer the dominant log catch-up pass and stop new backlog work after caller abandonment.
category: fix
dev: Adds `skipTaskLogCatchUpOnInit` opt-in flag threaded through `createTaskStoreForBackend` → `TaskStore.init` → `initImpl`; transient seams (extension tools, one-shot CLI) pass it. Abandoned boots stop starting new backlog passes after the caller's deadline; the orphan still caches and serves later callers. The 30 s budget, 5 s cooldown, and no-retry rule are unchanged.
