---
"@runfusion/fusion": patch
---

summary: A dropped database connection degrades scheduler, heartbeat and review lanes instead of wedging them.
category: fix
dev: Adds `isStoreTransportFailure` in `@fusion/core` (with a `55P03` lock-cancellation negative arm), a shared `db:connection-drop-observed` audit event carrying the event-loop lag witness, a bounded deferred heartbeat-run-closure registry (`agent:heartbeat-run-closure-deferred`), and an UNREADABLE reviewer busy-verdict state in the review dispatcher. No pool, budget, or concurrency constant changed.
