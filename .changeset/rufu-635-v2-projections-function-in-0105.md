---
"@runfusion/fusion": patch
---

summary: Task-log marker backfill now installs the v2 projections function it depends on, so it converges on installed databases.
category: fix
dev: Migration 0105 prepends CREATE OR REPLACE FUNCTION project.fusion_task_log_projections (v2 body from 0092). Migration 0092 was edited in place after release, so installed databases kept the v1 function body and the v<>'2' backfill filter never converged; the fix is idempotent on fresh installs.
