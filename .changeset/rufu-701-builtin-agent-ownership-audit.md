---
"@runfusion/fusion": patch
---

summary: Stop projects accumulating duplicate built-in agents, and warn before deleting one that owns a role.
category: fix
dev: Adds `agents.builtin_role` (migration 0101) as the ownership authority with a partial unique index on
`(project_id, builtin_role)`, so a project can no longer hold two owners for one role. `metadata.builtInWorkflowRole`,
`metadata.workflowRole`, and `metadata.builtInMemoryAgent` become derived mirrors that `updateAgent` refuses to let
callers author directly. Provisioning now repairs instead of creating: it re-adopts a provably demoted built-in, and
otherwise refuses and records the collision. Two new run-audit events, `agent:builtin-provisioned` (fires only on a
create, so the duplicate question is answered by its count) and `agent:builtin-ownership-repair` (re-adopted,
refused-operator-owned, demoted-duplicate, provisioning-refused), are deliberately outside the curated catalogue.
`DELETE /api/agents/:id` refuses a sole built-in role owner with 409 `builtin-role-sole-owner` plus an impact payload
separating cascade-owned rows from references left dangling, and deletes on `?force=true`. Migration 0101 backfills
from the mirrors, validates the token against the closed vocabulary, collapses duplicates oldest-first, clears the
losers' mirrors, then builds the index, and is guarded with `to_regclass('project.agents')` for partial historic
schemas. Role provisioning failure no longer aborts agent-store startup.
