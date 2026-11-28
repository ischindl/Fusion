---
"@runfusion/fusion": patch
---

summary: Merge Advance Notice no longer offers Push to origin when the branch is behind origin; it says pull first.
category: fix
dev: `behind` joins `PushDisabledReason` and the push-origin outcome. `canPush` is now false when `behindCount > 0` unless the request carries `forceWithLease`, and a refused push records `push:origin` with `outcome: "behind"` after zero git commands. New locale keys: `merge.disabledBehind_one` / `_other` and `merge.pushRefusedBehind`.
