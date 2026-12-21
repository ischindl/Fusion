---
"@runfusion/fusion": patch
---

summary: Merge-finalize failures now state that branch authority is unproven instead of calling the branch a phantom.
category: fix
dev: Renamed the internal unknown-phantom reason to branch-authority-unproven and collapsed the duplicated board-facing classification ternaries into one shared helper; no behavior change.
