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

## Metadata-write census (RUFU-1319): what could have erased the keys, and can it happen again

RUFU-701 removed the self-reinforcement (ownership is a column now, provisioning is observable), but it never
identified what stripped the `builtInWorkflowRole` / `workflowRole` / `builtInMemoryAgent` keys from the saneca
rows in the first place. This section is the census that answers the question the codebase can answer without
external data: every code path that writes the `agents.metadata` jsonb column, classified merge-or-replace,
with the line that writes it.

**The write seam itself replaces, never merges.** The single PostgreSQL upsert in
`packages/core/src/async-stores/async-agent-store.ts` writes `metadata: agent.metadata ?? {}` on both the
insert branch (line 258) and the `onConflictDoUpdate` set (line 272). An `Agent` value that omits metadata
writes an empty object over whatever was stored; no surface at the store level patches keys into the stored
object. The only no-clobber rule in that statement (`ownershipUpdate`, line 240) protects the `builtinRole`
column, and `metadata` has no equivalent branch. `agentToData` (line 173, metadata copy at 184) carries the
same object into the `data` jsonb, and `mergeAgentRow` (line 311, read-back at 333) reads the `metadata`
column back as authoritative with the `builtin_role` column written last over any `data` copy.

| Surface | Classification | Writing line | Note |
| --- | --- | --- | --- |
| `writeAgent` insert values | REPLACES | `async-agent-store.ts:258` | `metadata: agent.metadata ?? {}` |
| `writeAgent` `onConflictDoUpdate` set | REPLACES | `async-agent-store.ts:272` | same expression; no merge branch exists |
| `agentToData` metadata copy | REPLACES (copy) | `async-agent-store.ts:184` | mirrors the column copy into `data` on every write |
| `mergeAgentRow` read-back | read | `async-agent-store.ts:333` | column wins; `builtin_role` written last over `data` |
| `AgentStore.updateAgent` | REPLACES (guarded) | `agent-store.ts:1669` | caller-supplied `metadata` replaces whole; `assertBuiltinProvenanceMirrorsUnchanged` (line 240, over the three keys at 219) refuses a CHANGE to a mirror key only, silent about every other key |
| `AgentStore.rollbackConfig` | REPLACES (mirrors re-derived) | `agent-store.ts:1755`, snapshot via `snapshotToAgentConfig` (4145) | still restores the revision's historical metadata object (rollback contract for non-mirror keys), but RUFU-1510 re-derives the three provenance mirrors from the surviving `builtin_role` column via `applyBuiltinOwnershipMirrors` before `writeAgent`, so the row can never disagree with its authority column after a rollback; regression suite `packages/core/src/agents/__tests__/rollback-config-metadata-mirrors.pg.test.ts` |
| `AgentStore.createAgent` | new row | `agent-store.ts:1138` | `input.metadata ?? {}` on a fresh id |
| `updateAgentState` / `assignTask` / `syncExecutionTaskLink` / `resetBudgetUsage` / `recordHeartbeat` and the one-time migrations | MERGES | `agent-store.ts:1853, 1971, 2538, 3350, 948, 1063` | each spreads a freshly read `Agent` inside the same `withLock`, so metadata rides along; `importLegacyFileAgents` (988) is create-only |
| Provisioning re-adoption / heal writes | MERGES | `agent-store.ts:2758, 2787, 2812, 2974, 3019, 3124` | spreads the row read inside the provisioning pass and adds the mirror keys |
| Provisioning loser demotions | deliberate strip | `agent-store.ts:2726, 2953` | strip the mirror keys on purpose under `isProvablyDemotedBuiltinWorkflowAgent` (359) plus an audit row; by design, not an accidental loss |
| Provisioning create | new row | `agent-store.ts:2855` | `createAgent` with the mirror keys seeded |
| `PATCH /api/agents/:id` | REPLACES (guarded) | `register-agent-core-routes.ts:745` copies `body.metadata`, `:880` calls `updateAgent` | the only HTTP writer of agent metadata |
| Dashboard agent settings save | REPLACES (guarded, stale-read) — ACCEPTED (RUFU-1510) | `AgentDetailView.tsx:4860` builds from the browser's `agent.metadata`, payload at `:5013` | round-trips a possibly stale object; non-provenance keys added engine-side after page load are dropped, an accepted loss class (self-correcting: the engine rewrites the recovery-budget keys on its next pass; `skills` is operator-editable in the same UI). Protected: the three mirror keys cannot be silently lost — `assertBuiltinProvenanceMirrorsUnchanged` refuses the stale save as an error. Escalation door for the residual class: request optimistic-concurrency save semantics on `PATCH /api/agents/:id` (base fingerprint + 409 + client retry), the only remedy that provably closes it |
| Other agent HTTP routes | WRITE NO METADATA | `register-agent-runtime-routes.ts:190, 223, 285, 343`; `register-approval-routes.ts:263` | permissions / instructions / soul / memory / pauseReason only |
| `fn_agent_update`, `fn_agent_set_instructions` | WRITE NO METADATA | `agent-tools.ts:768` | the param schema has no metadata field |
| `fn_agent_create` | new row (+1 merge) | `agent-tools.ts:9139` create; `:9153` pendingApproval write spreads the fresh created row | |
| Heartbeat error-recovery builders | MERGES (with a read-write window) | `agent-heartbeat.ts` reads `latestAgent` at 4032, writes at 4054/4115/4213/4249 | built from a snapshot taken before the write but not under the write's lock |
| Self-healing durable-agent recovery | MERGES (with a roster window) | `self-healing.ts` roster read at 35281, `updateAgent` writes at 35325-35629 spread roster metadata | stale-snapshot mirror-key loss is refused by the guard (the write throws); non-mirror keys are lost |
| CLI `fn agent import` | create-only | `agent-import.ts:382-403` | existing names are skipped or errored, never updated |
| Export (`agentToCompaniesManifest`) | loses metadata | `agent-companies-exporter.ts:100` | exports name/title/icon/role/reportsTo/skills/description/instructionsText/memory only; the import parser (`agent-companies-parser.ts:567`) seeds metadata `{skills, sources}` on create |
| `POST /api/agents/import`, `POST /api/org/import`, `materializeOrgBundle` | create-only | `register-agent-import-export-generation-routes.ts:446`; `register-org-portability-routes.ts:65`; `org-bundle.ts:126-139` | collision is skip or suffix; the only field ever written onto an existing destination row afterwards is `reportsTo` (`org-bundle.ts:143`) |
| `restoreBackup` | temporal whole-database replacement | `backup/backup.ts:193`, `postgres/pg-backup.ts:434` | CLI-only (`fn backup --restore`, `cli/src/commands/backup.ts:189`); writes no durable record of when it ran; the retained pre-restore backup stem is the only trace |
| Project copy / clone / duplicate | does not exist | `grep -rn "copyProject\|cloneProject\|duplicateProject" packages` returns no production route | recorded absent-with-command |

**Could this still happen?** The provenance keys specifically: no, through `updateAgent` - the guard refuses
any authored change to the three mirror keys, and every internal writer either spreads a fresh read or is a
provisioning strip with an audit row. Both replacing paths this census once named unguarded now carry a
named disposition (RUFU-1510): `rollbackConfig` is FIXED - it re-derives the three mirrors from the surviving
`builtin_role` column before writing, so a historical snapshot can no longer outrank the authority column
(regression: `rollback-config-metadata-mirrors.pg.test.ts`), and the dashboard settings save is ACCEPTED as
documented intent - see its table row for the loss class, the protected surfaces, and the escalation door.
The async `writeAgent` upsert itself remains a replace for any caller that hands it an `Agent` without
metadata - today only the private `AgentStore.writeAgent` reaches it, and every internal caller spreads a
read, so the exposure is future callers, not a present defect. What a replace CAN still cost today is every
NON-provenance key: `heartbeatErrorRecovery`, `durableErrorRecovery`, `skills`, and anything an operator
added. The dashboard settings save is the live example: it round-trips the metadata object it loaded, so a
key written engine-side after the page loaded is dropped on save without any error - accepted, self-correcting,
and covered by the escalation door above. Post-RUFU-701 a lost mirror key no longer creates a duplicate set
(the column is the authority and the partial unique index makes a second owner unrepresentable), so the
erasure cannot strand a role owner through key loss alone; and since RUFU-1510 no replacing path can
desynchronize mirror-keyed readers (`agent-role-policy.ts`, `agent-effective-model.ts`, the dashboard badge
path) through the rollback door either. What survives is the accepted class: silently reset retry budgets,
cooldowns, and operator-added keys, recovered by the engine's next pass or by the operator in the same UI.

**Forensic rule.** A metadata change made through `updateAgent` or `rollbackConfig` appends an
`agent_config_revisions` row whose diff names the changed field; every direct `writeAgent` path - including
provisioning's own demotion strips and the store-open heals - appends none. So a past metadata loss visible in
a revision diff came through the guarded doors, and a loss with no revision row came through a direct write or
a restore. In the saneca window (2026-10-03 to 2026-10-06) no revision row exists in the environment probed
here, which points at a direct write or a restore and is not proof that nothing happened.

**The `fusion.project_id` question.** An agent write issued by a store whose `projectId` binding is empty
stores `''`, which the `fusion_assign_project_id` BEFORE INSERT trigger (migration 0006) rewrites to
`current_setting('fusion.project_id')` or quarantines as `__legacy_unscoped__` (`data-layer.ts:527-570`,
`connection.ts:103`). Read-side, `projectScopeFor` treats a blank binding as unbound and reads across projects
(`data-layer.ts:570`), and a reader filtering a specific project id never sees quarantined rows. So the
mechanism can make a project appear to lose or gain agent rows - rows land in a different partition - but it
relocates whole rows and cannot strip keys from a row inside one project. It does not match the saneca
measurement (80 same-named rows inside ONE project, zero audit rows). Pinned by
`packages/core/src/__tests__/postgres/agent-project-isolation.pg.test.ts` and
`project-isolation-guc-binding.pg.test.ts`; both self-skip without a configured database, so any green run must
report which state it measured (executed, skipped for want of a database, or refused by provisioning).

**What the saneca probes could and could not show.** A read-only path to a database containing saneca exists
in the audit environment (`central.projects` row `proj_e70af3a5554a4f03`). It holds 11 saneca agent rows, not
the ~80 RUFU-701 measured, so it is not the production dataset that article measured; treat its findings as
shape evidence, not as the production row set. Within it: one in-window duplicate survives -
`agent-d1274849` (Workflow Executor, created 2026-10-06T12:18:17Z) with no provenance keys and NULL
`builtin_role`, the same fingerprint as the class. Zero config revisions and zero run-audit rows exist for the
whole project in the 2026-10-03 to 2026-10-06 window; the earliest surviving revision is 2026-11-04 and the
earliest surviving audit row 2026-11-18, so retention has already consumed any in-window trace even if one was
written. The same database shows the dashboard settings-save surface exercised for real: a batch of
`user`-sourced revisions at 2026-11-18T22:00:30Z touching the `metadata` field across every saneca agent in
the same second. The workflow-ownership log lines named by the reporter (SANE-437, SANE-462, the FN-9442
cluster) are not reachable from this environment's logs; they name a downstream ownership-lookup symptom, not
a metadata writer, and remain unattributed.

**Not determined.** Which specific surface erased the production saneca keys in October (no in-window evidence
survives anywhere probed; the production dataset was not reachable from the audit environment); whether an
import, bundle materialization, or backup restore ran against production saneca in the window (no durable
record of a restore exists by design, so absence proves nothing); whether the production erasure predates or
postdates RUFU-701's guard (the guard landed 2026-12-03, long after the window). The owner of the next step is
an operator with production database access running the revision-and-audit queries from the forensic rule above
against the production `project_id`, or accepting the trigger as undeterminable now that the class cannot
self-reinforce.

## Related

- `docs/agents.md` → Built-in role ownership and safe cleanup (operator procedure)
- `docs/run-audit.md` → The built-in role that was provisioned, healed, or refused (event semantics and queries)
- `packages/core/src/agents/__tests__/builtin-role-ownership-column.pg.test.ts` and
  `builtin-role-ownership-audit.pg.test.ts` (the symptom replay, on real PostgreSQL)
- `packages/core/src/agents/__tests__/builtin-role-audit-catalogue-exclusion.test.ts` (why these events stay
  out of the curated catalogue, and why prose is the only legal documentation shape)
