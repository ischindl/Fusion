---
"@runfusion/fusion": patch
---

summary: Workspace cleanup no longer loops forever on cards pointing at an old project folder.
category: fix
dev: A persisted member worktree path is now classified against the current `central.projects.path` before any git command or deletion is derived from it: it is re-anchored onto the checkout the current root derives, retired (pointer blanked plus one `git worktree prune` of the surviving clone, never a removal) when the directory is gone, or parked after 3 identical passes with one card History line and one `outcome:"parked"` row (`out-of-root-existing` / `repo-root-missing`). The attempt register and the "already announced" record moved from process memory onto the card (`sourceMetadata.workspaceWorktreeTeardownStall` / `workspaceTeardownNotice`), so neither the bound nor the silence resets on restart; the register is keyed per repository, because the sweep charges it once per member of one card in a single pass and a per-card episode let a sibling erase another member's park and re-announce it forever. Both keys are cleared by manual Retry. Nothing outside the current root is ever deleted, and a pointer naming the workspace root or a member's source checkout is refused and announced instead of skipped silently. See `docs/workspaces.md` and `docs/run-audit.md`.
