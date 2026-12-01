---
"@runfusion/fusion": patch
---

summary: Hold-release sweep log names the never-evaluated announcement legs so a pass residual can be diagnosed.
category: internal
dev: The announcement legs (`announceNeverEvaluatedResolved`, `announceNeverEvaluatedCards`) are now named in the `(candidate-filter … unattributed)` reconciliation list printed by every `Hold-release sweep:` line, as `post-loop-resolved` and `post-loop-wait-lines` (RUFU-1207's post-loop bucket names; the originally-proposed separate `announce` bucket would have been declared but never recorded, because RUFU-1207's slice wrappers time those calls). If you parse that line, update your matcher; `sum(buckets) + unattributed == evaluate` still holds.
