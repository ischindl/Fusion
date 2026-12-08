---
"@runfusion/fusion": patch
---

summary: Slow board reads no longer starve hold-release passes: the reading phase gets its own allowance.
category: fix
dev: The hold-release sweep's single wall-clock deadline is partitioned. PREFETCH_ALLOWANCE_MS (20 s, dep override `prefetchAllowanceMs`) bounds the reading phase; the examine phase gets a fresh SWEEP_BUDGET_MS the instant the read ends, so a slow `getSettings`/`listTasks` can no longer produce `examined=0` passes. Summary lines gain a `prefetch-detail=(…)` leg group with RUFU-719 reconciliation and a `prefetch-truncated` disclosure; `scheduler:hold-release-pass` rows gain `prefetchChildrenMs` and `prefetchTruncated`, and `budgetOverrunMs` is redefined against the total declared window (allowance + budget + post-loop allowance).
