---
"@runfusion/fusion": patch
---

summary: Memory files above the 8 MiB bound are now stream-retired instead of skipped, converging instead of growing forever.
category: fix
dev: The maintenance cost bound now selects the work path, not eligibility. New bounded streaming retirement module scans above-bound files with size-independent memory, retires at most the bound's worth of whole sections per pass into the dated cold tier with a read-back proof per chunk, and continues across passes. `retirementMode`/`collapseEvaluated` join the over-budget row; the narrowed `too-large` failure row carries the measured `entryCount`/`oldestSectionBytes`; streamed consolidated rows carry no collapse counts. No new event, stage member, or setting.