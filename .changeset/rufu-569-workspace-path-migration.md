---
"@runfusion/fusion": patch
---

summary: Workspace cards recover on their own after a project path change, with a named stale-path error.
category: fix
dev: Acquisition re-derives member worktree paths from the current project root and rewrites task.workspaceWorktrees in the acquiring transaction; the new workspace-member-worktree-outside-project evidence class rides the existing worktree:pin-rederived audit lane with a new source value.