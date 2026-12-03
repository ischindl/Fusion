---
"@runfusion/fusion": patch
---

summary: A card delivered outside the board now closes to Done even when an engine park was holding it.
category: fix
dev: `closeTaskOutsideWorkflow` asked one question of a standing pause — "is there an `externalBlock` fence?" — so the triage stuck-kill park (`pausedReason: stuck-loop-exhausted-manual-intervention-required`, no fence) was read as `operator-held` and delivered cards could not be retired. Admission now asks the SAME authority the Retry surfaces use (`buildAutoPauseClearPatch`), and the patch it returns is spread into the closure write, so `paused`/`pausedReason` come off the row being retired instead of staying behind as a badge. `userPaused`, an `operator-closure` park, a human-merge lock, and any unrecognized pause reason refuse byte-identically with zero writes.
