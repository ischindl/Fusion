---
"@runfusion/fusion": patch
---

summary: Hold-release sweep log now names the `announce` bucket so an unattributed pass residual can be diagnosed.
category: internal
dev: Adds `"announce"` to the `(candidate-filter … slot, unattributed)` reconciliation list printed by every `Hold-release sweep:` line. If you parse that line, update your matcher; `sum(buckets) + unattributed == evaluate` still holds.
