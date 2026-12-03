/*
FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
`agents.builtin_role` makes built-in role ownership a real column instead of two jsonb keys that
provisioning's own demotion step deletes.

THE DEFECT THIS REMOVES, measured rather than hypothesised. `provisionBuiltinWorkflowRoleAgents` answered
"who owns this role?" by scanning `metadata.builtInWorkflowRole === true` plus `metadata.workflowRole`, and
its loser-demoting step stripped EXACTLY those two keys from every non-winning owner. That makes the
failure self-reinforcing: once the keys are gone from a whole set, the next store init sees zero owners and
creates a fresh agent for each role under a display name the project already holds, and the init after that
does the same. On saneca, measured 2026-10-16, that produced 80 rows named across the five built-in roles,
~75 of them carrying neither key, created in 14 batches of exactly five between 2026-10-03T15:26Z and
2026-10-06T13:12Z — one complete built-in set per batch — with zero run_audit_events rows and zero log lines
naming a built-in create anywhere in that window. The batch shape (5,5,5,...) is a wholesale provenance loss,
not a concurrency race; the race variant was already fixed by 1f9b0e644a (FN-8764) on 2026-08-07, two months
before duplicates were still being created.

ORDERING MATTERS, and is the reason this is three steps rather than one:
  1. add the column,
  2. backfill it from the jsonb keys, then COLLAPSE to one owner per (project, role),
  3. only then build the unique index.
Building the index before the collapse would fail on exactly the duplicated data this migration exists to
repair (saneca included 15 copies of some role), which would make every boot reject the database instead of
healing it.

The collapse rule is the SAME rule `compareBuiltinWorkflowOwnerAge` applies in TypeScript, so the migration
and the store never disagree about which of two owners survives: oldest `created_at`, then `id`.
`created_at` is TEXT ISO-8601 here, so lexical order IS chronological order for well-formed stamps; a
malformed stamp sorts by its bytes rather than chronologically, which the TypeScript comparator would
demote — a difference confined to already-corrupt rows, and it cannot produce two owners because the
collapse keeps exactly one per partition regardless of which one it picks.

The title/bundle evidence that the RUNTIME uses to re-adopt a demoted row is deliberately absent here:
`title` and `bundleConfig` are not columns, they live inside the `data` jsonb, so a SQL predicate cannot
read them without parsing the payload. Proving a row is a demoted built-in rather than an operator's own
same-named agent is a TypeScript-side decision, made against the deserialized `Agent`.

IDEMPOTENT: every statement is guarded, so a re-run converges and changes nothing.
*/

/*
FNXC:BuiltinAgentOwnership 2026-12-03-06:05 (RUFU-701):
The whole body sits behind a `to_regclass` guard for the same reason migration 0045 does: the schema-upgrade
harness applies migrations against PARTIAL historic schemas (the 0000/0001/0003 upgrade fixtures) that do not
have `project.agents` yet. Without the guard the upgrade path raises 42P01 `relation "project.agents" does
not exist` and every legacy-database upgrade dies on an agents-table migration. A normal startup applies this
same idempotent migration after the baseline, when the table does exist, so the guard skips nothing real.
*/
DO $$
BEGIN
  IF to_regclass('project.agents') IS NULL THEN
    RETURN;
  END IF;

  -- Step 1 — the ownership column.
  ALTER TABLE project.agents
    ADD COLUMN IF NOT EXISTS builtin_role text;

  /*
  Step 2a — backfill from the derived mirror. `metadata->>'builtInWorkflowRole'` reads a JSON boolean as the
  TEXT 'true'/'false', which is why the comparison is against the string. The role token is checked against
  the closed vocabulary before it is written: an arbitrary string that once lived in
  `metadata.workflowRole` must not become a durable ownership value, since `memory-keeper` and the four
  workflow roles are the only tokens `builtin_role` may ever hold.
  */
  UPDATE project.agents
  SET builtin_role = CASE
    WHEN metadata->>'builtInWorkflowRole' = 'true'
         AND metadata->>'workflowRole' IN ('triage', 'executor', 'reviewer', 'merger')
      THEN metadata->>'workflowRole'
    WHEN metadata->>'builtInMemoryAgent' = 'true'
      THEN 'memory-keeper'
    ELSE NULL
  END
  WHERE builtin_role IS NULL
    AND (
      (metadata->>'builtInWorkflowRole' = 'true'
         AND metadata->>'workflowRole' IN ('triage', 'executor', 'reviewer', 'merger'))
      OR metadata->>'builtInMemoryAgent' = 'true'
    );

  /*
  Step 2b — collapse duplicates to one owner per (project, role) before the index can exist.

  The losers lose BOTH halves of their ownership: the new column and the jsonb mirror. Clearing the mirror
  here is not decoration — the two must not disagree, and a loser that kept `builtInWorkflowRole = true` would
  still read as a built-in through `isBuiltinWorkflowRoleAgent` while owning nothing. This is precisely what
  provisioning's demotion path already does to a loser today; running it in the migration just closes the
  window before the next init rather than after it.
  */
  WITH ranked AS (
    SELECT
      project_id,
      id,
      builtin_role,
      ROW_NUMBER() OVER (
        PARTITION BY project_id, builtin_role
        ORDER BY created_at ASC NULLS LAST, id ASC
      ) AS rn
    FROM project.agents
    WHERE builtin_role IS NOT NULL
  )
  UPDATE project.agents a
  SET
    builtin_role = NULL,
    metadata = COALESCE(a.metadata, '{}'::jsonb)
      - 'builtInWorkflowRole'
      - 'workflowRole'
      - 'builtInMemoryAgent'
  FROM ranked r
  WHERE a.project_id = r.project_id
    AND a.id = r.id
    AND r.rn > 1;

  /*
  Step 3 — one built-in owner per project per role, enforced by the database. PARTIAL so that every ordinary
  agent (builtin_role IS NULL) stays outside the unique set: an operator who names their own agent
  "Workflow Reviewer" is legal and must remain so.
  */
  CREATE UNIQUE INDEX IF NOT EXISTS uq_agents_project_builtin_role
    ON project.agents (project_id, builtin_role)
    WHERE builtin_role IS NOT NULL;
END $$;
