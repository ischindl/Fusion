---
"@runfusion/fusion": patch
---

summary: Moving a project root no longer strands worktree paths: dead pointers rebase, stale registrations prune.
category: fix
dev: A bounded rebase sweep (task:reconcile-stale-worktree-path) rewrites dead Fusion-managed worktree pointers to the current root once, proof-gated by the RUFU-537 classifier; the acquire side derives destinations from the current member layout, prunes superseded-root registrations (prune only, never remove --force), retries with the attach form, and adopts a checkout already at the derived destination. See docs/workspaces.md and docs/run-audit.md.