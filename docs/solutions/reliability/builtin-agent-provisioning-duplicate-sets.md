---
title: "Built-in role ownership stored in droppable metadata grows a duplicate agent set nobody records"
date: 2026-12-03
category: reliability
problem_type: reliability
module: "@fusion/core"
component: agents / built-in-workflow-role-provisioning
tags:
  - agent-provisioning
  - built-in-agents
  - run-audit
  - postgres
  - unique-index
  - metadata-drift
  - evidence-gap
symptoms:
  - "one project carries ~80 agents named Workflow Planner / Executor / Reviewer / Merger / Memory Keeper while every other project carries five"
  - "duplicates arrive in batches of exactly five, one complete built-in set per batch, hours apart"
  - "most duplicate rows carry neither `metadata.builtInWorkflowRole` nor `metadata.workflowRole`"
  - "a run-audit query over the whole creation window for agent creation returns zero rows"
  - "no log line anywhere names a built-in agent being created"
  - "the agent list and every agent picker show same-named rows that are indistinguishable"
root_cause: "provisioning answered 'who owns this role?' from two metadata jsonb keys, and its own loser-demoting step deleted exactly those two keys; once a project lost them wholesale, the next store init counted zero owners and created a fresh set, with no audit row and no log line recording either act"
resolution_type: product-fix
applies_when: "diagnosing a project with an unexpected agent count, changing built-in provisioning or its demotion path, or deciding where durable ownership may be stored"
---

## The shape (RUFU-701)

A project whose durable agent count is an order of magnitude above every other project, all of the excess
bearing one of five display names. Measured on one project on 2026-10-16: 94 durable agents, 80 of them named
across the five built-in identities, 75 of those carrying **neither** provenance key. Their `created_at`
values fell into 14 batches between 2026-10-03T15:26Z and 2026-10-06T13:12Z, and every batch contained
exactly five agents — one complete built-in set. Grouped across nine other projects, the same query returned
zero duplicates, so this was project-specific rather than an engine-wide provisioning failure.

The two facts that made it durable rather than merely ugly:

1. **The write path had no evidence at all.** A run-audit query over the full eight-week window for agent
   creation returned nothing, and no log line named a built-in create. The board looked healthy because every
   surface that would have shown otherwise was empty by construction.
2. **The failure was self-reinforcing.** The demotion step that resolves a duplicate deleted the very keys
   the next provisioning pass reads to decide whether a duplicate exists.

## Why the batch shape is the diagnosis

Five names, five rows, one batch, hours apart is not a race. A concurrency race produces one extra row under
load and does not repeat on a schedule. A complete set per batch means the ownership query returned an empty
answer for **all five roles simultaneously** — which is what a wholesale loss of the provenance keys looks
like, and not what a single lost demotion looks like.

The concurrency variant in this same code path was already fixed on 2026-08-07 (`1f9b0e644a`, FN-8764, run
provisioning on the locking transaction). Duplicates were still being created two months later, which is the
evidence that the remaining cause was a different one and that re-fixing the race would have been a miss.

## The root cause, in one paragraph

`provisionBuiltinWorkflowRoleAgents` grouped existing agents by `metadata.builtInWorkflowRole === true` plus
`metadata.workflowRole`, and created a fresh agent for any role with no owner. Its loser-demoting step stripped
exactly those two keys from every non-winning owner. So the state "this row is a built-in" lived only in
`metadata`, which is writable by any metadata rewrite, export/import, restore, or by provisioning itself. Once
a project lost the keys wholesale, the next store init saw zero owners and created a brand-new set under names
the project already held, and the init after that repeated it. Nothing recorded either the create or the fact
that a same-named agent already existed N times.

## The fix, in the order that matters

1. **Ownership became a column.** `agents.builtin_role` is the single authority, and the partial unique index
   `uq_agents_project_builtin_role` on `(project_id, builtin_role) WHERE builtin_role IS NOT NULL` makes a
   second owner for one role unrepresentable rather than merely unlikely. A column cannot be dropped by a
   metadata rewrite. Partial is essential: an operator naming their own agent `Workflow Reviewer` must stay
   legal, and NULLs must stay outside the unique set.
2. **The mirrors became derived.** `builtInWorkflowRole`, `workflowRole`, and `builtInMemoryAgent` are still
   written for compatibility and still readable by every consumer, but `updateAgent` refuses a caller that
   authors them directly, and the read path takes the column last so a stale nested copy can never outrank it.
3. **Missing ownership became a repair, not a create.** Provisioning re-adopts an existing row only on positive
   proof that it is a demoted built-in — canonical display name plus canonical title or a canonical/partial
   managed bundle, no ownership claim, and not an ephemeral task worker — and otherwise refuses the create and
   records the refusal. A visible unowned role is recoverable; a second same-named row makes every list
   ambiguous.
4. **Every outcome is recorded.** `agent:builtin-provisioned` fires only on a create, so the duplicate question
   is answered by its count alone. `agent:builtin-ownership-repair` carries `re-adopted`,
   `refused-operator-owned`, `demoted-duplicate`, and `provisioning-refused` — the repair and the refusal are
   recorded because the *absence* of a create row is only meaningful if the alternative is present.

## Three traps on the way, each of which bites again

**Emitting inside the advisory-xact transaction reproduces a known outage.** Provisioning runs on the
connection holding `pg_advisory_xact_lock` — that is the FN-8764 pool self-deadlock fix. The audit writer
`recordRunAuditEvent(layer, …)` opens **its own** `transactionImmediate`, so on a second pooled connection.
`DEFAULT_POOL_MAX` is 3: emit inside the lock and the lock holder can never finish while every database-backed
route queues behind it. The in-transaction alternative, `recordRunAuditEventWithinTransaction(tx, …)`, is the
opposite wrong answer — a refused audit insert then rolls back provisioning, which makes telemetry a lifecycle
dependency. The resolution is to **collect** outcome records inside the transaction and emit through the
bounded seam after it settles, which accepts on the record that the row is not atomic with the create. A
missing row is the cheaper failure when the defect being removed is that the event was unanswerable at all.

**Telemetry must not read a throwing getter.** The emit path originally read the store's `backendProjectId`,
which throws by design when no project id is bound. Measured: an unbound test store turned every provisioning
outcome into a thrown error out of `provisionBuiltinMemoryAgent` — the exact class the bounded seam exists to
make impossible, reproduced inside the telemetry the seam was added for.

**A test that reads its own audit rows has to drain first.** An accepted emit is not yet a durable row: the
best-effort sink buffers accepted rows one level below the seam and coalesces a 25 ms window into one batched
insert (RUFU-453). So a PostgreSQL test that counts provisioning rows must call `flushRunAuditSink()` before
reading, and must drain **before** it clears its own slate — the harness reset runs before the test body, so a
row accepted late in the previous test lands during this one and reads as a spurious extra create.

## What the migration could not do, and why that is not a gap

Migration `0101` backfills `builtin_role` from the jsonb keys, validates the token against the closed
vocabulary, collapses to one owner per `(project, role)` oldest-first, clears the losers' mirrors too, and only
then builds the index. The order is mandatory: building the index before the collapse fails on exactly the
duplicated data the migration exists to repair, which would make every boot reject the database instead of
healing it.

The re-adoption evidence the **runtime** uses — title and bundle — is deliberately absent from the migration.
`title` and `bundleConfig` are not columns; they live inside the `data` jsonb, so a SQL predicate cannot read
them without parsing the payload. Proving a row is a demoted built-in rather than an operator's own same-named
agent is a TypeScript decision made against the deserialized `Agent`. A migration that guessed on that
distinction would have conscripted operator agents into workflow routing.

## Deleting the aftermath safely

Deleting these rows is the part an operator actually has to do, and it is where a second mistake is
unrecoverable. `agent_runs`, `agent_heartbeats`, `agent_task_sessions`, `agent_api_keys`,
`agent_config_revisions`, and `agent_blocked_states` are `ON DELETE CASCADE`. `run_audit_events`,
`usage_events`, `agent_activity_events`, `goal_citations`, `workflow_work_items.principal_agent_id`, and
`tasks.assigned_agent_id` are **not** — they keep the id of a row that no longer exists.

The documented cleanup that worked did per-agent deletes and kept the five rows that still carried references,
then proved no new rows had appeared by checking `max(created_at)` over the five names afterwards. That
distinction was only possible because somebody counted references by hand first. `DELETE /api/agents/:id` now
answers it per row: it measures what the agent owns and refuses a sole built-in owner with `409
builtin-role-sole-owner` plus the impact payload, naming both what the delete destroys and what it orphans.
A duplicate owner deletes without prompting, because the project keeps its owner.

## How to tell this apart from a similar-looking wedge

- **Not a race.** Batches of five hours apart, not one extra row under load. The race variant is FN-8764.
- **Not an import/restore defect by itself.** An import that drops `metadata` is a plausible *trigger* for the
  wholesale key loss; it is not why re-init created a set instead of healing one. The missing ownership column
  is why.
- **Not a routing failure.** Routing kept working against the original owner; the duplicates were inert rows
  that polluted every list and picker.
- **Zero audit rows is the signature.** For most provisioning-era surprises there is at least one row. Here
  the correct read of an empty audit result was not "nothing happened" but "nothing was written".

## Related

- `docs/agents.md` → Built-in role ownership and safe cleanup (operator procedure)
- `docs/run-audit.md` → The built-in role that was provisioned, healed, or refused (event semantics and queries)
- `packages/core/src/agents/__tests__/builtin-role-ownership-column.pg.test.ts` and
  `builtin-role-ownership-audit.pg.test.ts` (the symptom replay, on real PostgreSQL)
- `packages/core/src/agents/__tests__/builtin-role-audit-catalogue-exclusion.test.ts` (why these events stay
  out of the curated catalogue, and why prose is the only legal documentation shape)
