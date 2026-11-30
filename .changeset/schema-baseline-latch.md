---
"@runfusion/fusion": patch
---

summary: Stop engine lane sessions failing to start when many projects boot against one PostgreSQL cluster.
category: fix
dev: The schema baseline took the cluster-wide `fusion:sqlite-migration-state` + `fusion:schema-applier` advisory pair on every store boot, so N concurrent project boots queued N DDL transactions and later waiters hit the 20 s lock bound. It now runs once per process per secret-free schema target (`schema-baseline-latch.ts`); a rejected apply is forgotten so the next boot retries.
