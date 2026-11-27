---
"@runfusion/fusion": patch
---

summary: Stopping Fusion can no longer take the database away from a Fusion process that is still running.
category: fix
dev: The embedded PostgreSQL stop decision is now a pure function over a per-data-directory ownership claim plus a live `pg_stat_activity` client census, and it defaults to issuing no signal; the allowed stop is explicitly fast mode (smart shutdown is gone), pinned by `FUSION_EMBEDDED_PG_STOP_MODE=auto|never|fast|immediate`. Start/stop are serialized per data directory, a dead holder's claim is reclaimed by joining the running postmaster, and every refusal is logged and recorded as `postgres:cluster-stop-declined`. External `DATABASE_URL` deployments claim, census, and signal nothing.
