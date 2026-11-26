---
"@runfusion/fusion": patch
---

summary: Restarted engines start immediately: the engine claim is released first, and a dead holder's lease is reclaimed.
category: fix
dev: `fn serve` releases the database engine claim as the first awaited shutdown step (matching `fn daemon`), logs every failed release instead of swallowing it, and `claimDatabaseEngineExecution` now reclaims a lease once when the holder pid is proven dead (`ESRCH`), keeping the refusal when liveness cannot be proven.
