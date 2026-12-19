---
"@runfusion/fusion": patch
---

summary: CLI commands no longer wait on the schema-migration lock when the database is already current.
category: fix
dev: applySchemaBaseline probes structure lock-free first; the fusion:sqlite-migration-state + fusion:schema-applier pair is requested only when a gap is found, then re-verified under the lock.
