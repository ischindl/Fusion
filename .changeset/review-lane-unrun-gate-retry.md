---
"@runfusion/fusion": patch
---

summary: `fn task retry` re-arms the gate re-seed for review cards whose required pre-merge gate never ran.
category: fix
dev: RUFU-402 measured the gap - a status-none in-review card with zero result rows for its required plan-review gate was refused by every retry door ("status: none") while its own stop line and the RUFU-588 park allow-list both named Retry as the remedy (the RUFU-1327 owner gap, one lane over). `classifyStrandedGateRetry` gains a review-lane arm returning an optional `unrunGateIds` (status-none only, review lanes only, zero rows only; the hold-lane shape is byte-identical); the four retry surfaces (chat tool, CLI extension, CLI command, dashboard route) now tell "the gate never ran" from "a row was discharged" and the chat surface spreads `buildAutoPauseClearPatch` because it writes without the `applyRetryReset` wrapper.
