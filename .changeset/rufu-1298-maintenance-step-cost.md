---
"@runfusion/fusion": patch
---

summary: Maintenance batch lines now price every step and name the ones the budget skipped.
category: internal
dev: The `Maintenance batch N complete` line gains `cost=[name=ms,…]` (five costliest, `*` = hit its wall bound) and `withheld=[…]` (first six steps the batch budget never reached). Previously only `slowest "X"` was printed, so a batch reporting `9/107 steps in 557346ms, notReached=98` could not be attributed.
