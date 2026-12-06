---
"@runfusion/fusion": patch
---

summary: Stop re-planning cards every maintenance pass when a declared dependency is mistaken for a stale wait indicator.
category: fix
dev: The overlap-wait reconciliation no longer nulls `blockedBy` for a task that still names the blocker in `task.dependencies` when the release face is `vacant` (idle holder); terminal (`complete`/`deleted`/`missing`) and `delivered` faces still release. Retained faces are the exported `OVERLAP_DECLARED_DEPENDENCY_RETAINED_FACES` consumed by the single clear site.
