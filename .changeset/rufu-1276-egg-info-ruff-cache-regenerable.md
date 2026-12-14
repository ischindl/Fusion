---
"@runfusion/fusion": patch
---

summary: Already-merged worktrees holding only egg-info or ruff cache output are now cleaned up automatically.
category: fix
dev: The regenerable-ignored classifier matches a `.egg-info` name suffix in addition to its exact directory names, and learned `.ruff_cache`; matching stays last-segment-only and quoted-path fail-closed, so unknown ignored names still preserve.