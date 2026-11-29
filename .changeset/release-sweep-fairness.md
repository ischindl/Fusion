---
"@runfusion/fusion": patch
---

summary: Hold/release sweep no longer starves the same cards pass after pass; WIP now moves fairly.
category: fix
dev: The two deferred front streams (armed continuations, fairness queue) are woven one slot apiece with the leading stream alternating per pass, so every deferred card is reached at an unchanged `SWEEP_BUDGET_MS`. Measured: `task:hold-release-starved` fired 4970×/day with `unevaluatedCount` 1025→1028, `oldestDeferredAgeMs` ~140 days, `moves/30m=0`.
