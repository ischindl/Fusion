---
"@runfusion/fusion": patch
---

summary: Cards blocked on a finished or deleted card's files now unblock themselves instead of waiting forever.
category: fix
dev: New self-healing sweep `reconcileOrphanedFileScopeHolds` (startup recovery + maintenance batch 1) releases a `held` planning continuation whose `file-scope:<blockerId>` blocker is missing, soft-deleted, in a `complete`-trait column, or itself blocked. One release per (waiter, blocker) pair, marked on `sourceMetadata.fileScopeHoldOrphanRelease`; operator pauses and live blockers are refused by name. Events `task:reconcile-orphaned-file-scope-hold` and `-no-action` carry ids and fixed enums only.
