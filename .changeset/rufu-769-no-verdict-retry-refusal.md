---
"@runfusion/fusion": patch
---

summary: `fn task retry` and `fn_task_retry` refuse a review card whose review gate died without a verdict.
category: fix
dev: The refusal is bound to the card's resolved review lane rather than `task.status === null`, so cards parked by the engine's in-review stall-deadlock park (`status: "failed"`) are covered. A refused retry writes nothing: status, error, pause, `mergeRetries`, column and gate rows all survive. The dashboard Retry button and the engine chat retry are unchanged - they can reach ProjectEngine's re-seed fence.
