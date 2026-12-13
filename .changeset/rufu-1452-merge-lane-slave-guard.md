---
"@runfusion/fusion": patch
---

summary: A slave node no longer merges cards against its own checkout; the owning node's engine merges them.
category: fix
dev: New merge-lane SlaveLaneScope guard: `MergeDeferredToOwnerNodeError` / `merge-deferred-to-owner` wait class; chokepoints in `runAiMerge` and `landWorkspaceTask`, drain deferral arm, and a merge-sweep early return (RUFU-1452).