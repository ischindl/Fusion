---
"@runfusion/fusion": minor
---

summary: Cards can declare a targetRepository so their lane is provisioned in an explicit repository, not the project's own.
category: feature
dev: New nullable `tasks.target_repository` column (migration 0104, renumbered from 0103 which RUFU-1458 took first) plus the `resolveTaskRepositoryRoot` resolver shared by acquisition, both post-acquisition gates, and recovery paths; `getTaskMergeBlocker` refuses automatic delivery of a declared cross-repo card with a named blocker sentence. New bounded audit event `worktree:target-repository-refused` (prose in docs/run-audit.md, outside the curated catalogue).