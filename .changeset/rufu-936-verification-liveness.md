---
"@runfusion/fusion": patch
---

summary: Long verification runs no longer kill their own agent session with a false inactivity stall.
category: fix
dev: `fn_run_verification` now emits liveness per output chunk from the sandbox streaming backends plus a quiet-interval heartbeat that also covers the verification-slot queue wait, and `StuckTaskDetector.classifyStuckReason` lets an open verification bracket suppress the `inactivity` verdict inside the command's own deadline instead of only `loop` / `no-progress-churn`.
