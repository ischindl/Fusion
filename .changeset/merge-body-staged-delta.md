---
"@runfusion/fusion": patch
---

summary: Squash-merge commit bodies keep their "Files changed" list again.
category: fix
dev: The merge prompt asked for `git diff --stat`, which compares worktree to index and prints nothing at the step where the squash result is staged, so the section was improvised. It now asks for `git diff --cached --stat`, the staged delta the deterministic merge body already uses.
