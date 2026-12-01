---
"@runfusion/fusion": patch
---

summary: Branch and worktree upkeep scans read workflow selections once per pass instead of once per card.
category: performance
dev: `scanOrphanedBranches` and `scanIdleWorktrees` now build a pass-scoped selection cache with one batched `getTaskWorkflowSelectionsAsync` read and pass it to `resolveWorkflowIrForTask`. A store without that method, or a failed batch read, keeps the previous per-card live read. Measured before: 1 348 050 ms for 1 066 cards (~1 265 ms/card), paid hourly.
