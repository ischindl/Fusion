---
"@runfusion/fusion": patch
---

summary: A PostgreSQL health probe that runs out of budget now reports a missed measurement, not corruption.
category: fix
dev: Adds `database.probeMiss` (`stage`, `reason`, `elapsedMs`, `budgetMs`, `probeBudgetMs`) to `/api/health` and the store health snapshot, gives the probe verdict a separate findings/miss shape, and composes each stage sentence once.
