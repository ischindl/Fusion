---
"@runfusion/fusion": minor
---

summary: Add the governed rename-workspace action: move a project root and re-point every pointer, or refuse safely.
category: feature
dev: Core service renameWorkspaceRoot (preview, validation ladder, ordered mutation with an on-disk intent record, git worktree repair, registry commit, post-verification, bounded run-audit row project:workspace-root-renamed); a boot-time stale-root guard refuses roots carrying a relocated project-identity marker instead of minting a fallback partition; dashboard POST projects rename-workspace endpoint with cached-store eviction; CLI command fn project rename-workspace.