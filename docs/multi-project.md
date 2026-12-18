# Multi-Project

[← Docs index](./README.md)

Fusion can coordinate multiple repositories from one installation, with shared visibility and global concurrency control. Multi-project mode means many registered projects; [workspace mode](./workspaces.md) means one registered project containing multiple Git sub-repositories.

The [2026-07-14 PostgreSQL runtime cutover review](./postgres-migration-review-2026-07-14.md) is the current authority for legacy-reader and deployment boundaries.

## Why Use Multi-Project Mode?

Use multi-project mode when you need to:

- Operate many repos from one dashboard/CLI
- Standardize settings and workflows across projects
- Monitor global activity and system-wide execution capacity

## Central Registry Architecture

Multi-project metadata is stored in the PostgreSQL `central` schema. Embedded mode uses Fusion's managed PostgreSQL data directory; external mode uses `DATABASE_URL`.

<!--
FNXC:SharedPostgresMultiNode 2026-07-14-23:45:
Multi-node durable state lives in shared PostgreSQL (central + project schemas), not per-node SQLite files or HTTP task replication. Embedded Postgres is per-machine only; multi-node shared boards require external DATABASE_URL.
-->

Fusion stores multi-project and multi-node coordination state in **PostgreSQL**:

| Schema | Role |
|---|---|
| `central` | Project registry, nodes, path mappings, global concurrency, **task claims**, **the database-wide task-ID claim registry** (`global_task_id_claim`), mesh topology helpers |
| `project` | Tasks, agents, settings, workflows, missions, distributed task IDs (row-isolated by `project_id` + RLS) |
| `archive` | Cold archive storage |

<!--
FNXC:TaskIdGlobalUniqueness 2026-11-08-10:49 (RUFU-320):
`project.tasks` is keyed `(project_id, id)`, so the same ID string is legal in two projects and both rows
are live cards. `central.global_task_id_claim` is the one place keyed on the ID string ALONE, which is
why it lives in `central` and not `project`: every project-schema table is required to carry `project_id`
in its primary key (forced RLS plus the project-key guards in `schema-applier.test.ts`), and a composite
claim key would permit exactly the duplicate state the table exists to forbid.
-->

Task IDs are therefore **unique per project for addressing and unique per database for ownership**: minting
reads the target project's own `project.config` for its prefix and the DB-wide claim registry for numbers
already handed to a sibling project, so a card created while another project is running never inherits
that project's namespace. A bare ID that exists in more than one project - only possible for rows written
before this registry existed - is refused by name rather than resolved to an arbitrary card.

**Default (single machine):** unset `DATABASE_URL` → embedded Postgres under `~/.fusion/embedded-postgres/`. That data directory is **local to the host**. Two laptops each running embedded Postgres do **not** share a board.

**Multi-node (shared board):** every Fusion node sets the **same external** `DATABASE_URL`. A direct URL needs no duplicate `DATABASE_MIGRATION_URL`; set that override only when the runtime URL is a transaction pooler or schema work needs a separate direct endpoint. All nodes share one database; execution (worktrees, agent processes) stays per node.

**Where backend keys are read from:** `DATABASE_URL` and `DATABASE_MIGRATION_URL` choose the Fusion backend and are read from the **process environment** (shell export, systemd `Environment=`, or the launcher) — never from a cwd `.env` by itself. Running `fn` inside a directory whose `.env` belongs to another application does not switch Fusion onto that application's database: the CLI loader skips those keys and prints a stderr notice naming the file, the key, and the `FUSION_DOTENV_BACKEND=1` opt-in (which must itself come from the shell or service environment, never from the `.env`). To intentionally use a `.env`-provided backend URL, set `FUSION_DOTENV_BACKEND=1` in the environment before invoking `fn`. Other keys in the `.env` (for example `FUSION_TEST_DATABASE_URL`) keep loading unchanged.

## PostgreSQL runtime pool capacity

`FUSION_PG_POOL_MAX` sets the normal runtime-query pool capacity for each Fusion store. It accepts only an integer from `1` through `500`; the default is `10`. Resolution is explicit startup `poolMax` option first, then `FUSION_PG_POOL_MAX`, then the default. Blank, fractional, non-numeric, zero, negative, and above-range environment values produce a safe warning and retain the default rather than being coerced or clamped.

Restart Fusion after changing this setting. Each store uses the configured runtime pool plus one dedicated migration session and one dedicated health session, so account for `FUSION_PG_POOL_MAX + 2` potential connections per active store when sizing a shared external PostgreSQL deployment. Raising the pool can help scheduler bursts only when the PostgreSQL server and pooler have sufficient capacity; it does not replace database connection limits or pooler configuration.

<!--
FNXC:PostgresPool 2026-11-06-22:55 (RUFU-483):
The default moved 3 -> 10 because one shared three-connection pool made every dashboard HTTP read queue behind
the engine's own lane queries (measured: a 100-card board 10.8-17.1 s, `limit=1` SLOWER than `limit=100`, raw
SQL for the same page 0.110 s). The multiplier below is why 10 was chosen over the better-measuring 20, and why
the refusal symptom has to be written down next to it.
-->

**Capacity math.** The ceiling is **per store**, so N project runtimes multiply it: `N × (poolMax + 2)` backends before the session-scoped advisory-lock and dispatch-wake sessions. At the default 10 that is 12 per store — roughly **72 backends for 6 stores** — and the arithmetic has to land under whichever bound applies to the deployment:

| Bound | Value | Stores that fit at the default `10` | Stores that fit at `20` |
|---|---:|---:|---:|
| Embedded `max_connections`, win32 default | `150` | 12 | 6 |
| Embedded `max_connections`, non-win32 default | `500` | 41 | 22 |
| `embeddedPostgresMaxConnections`, minimum clamp | `32` | 2 | 1 |
| `embeddedPostgresMaxConnections`, maximum clamp | `2000` | 166 | 90 |

The minimum clamp is the shape that bites: at `20` per store, two stores need 44 slots against a 32-slot floor, which is why the shipped default is 10 and not the value that measured fastest. These constants (`DEFAULT_EMBEDDED_MAX_CONNECTIONS`, `DEFAULT_EMBEDDED_MAX_CONNECTIONS_WIN32`, and the `32..2000` clamp) are **not** changed by raising the pool default; lower `FUSION_PG_POOL_MAX` per store instead of raising the clamp, unless the server really has the connections.

**What exceeding the quota now looks like.** A deployment whose server role or database quota is smaller than `stores × (poolMax + 2)` no longer merely runs slowly: PostgreSQL refuses the connection at startup (`FATAL: sorry, too many connections for connection pool`, a reserved-slot refusal, or a role-connection-limit refusal) and the store fails to open. Before the default was raised, that same server was slow instead of refusing — the old small default was the protection. The remedy is one environment value: set `FUSION_PG_POOL_MAX` low enough that `stores × (poolMax + 2)` fits the quota. The resolved ceiling is printed on each runtime's external-mode startup line (`… runtimePoolMax=N`) so a refusal names its own cause, and `fusion_postgres_pool_backends` / `fusion_postgres_pool_max` on `/metrics` show occupancy per store while the process is up (`docs/diagnostics.md`).

Core `central` tables (names as exposed by the data layer; SQL uses snake_case):

- `projects`
- `project_health`
- `central_activity_log`
- `global_concurrency`
- `nodes` / `peer_nodes`
- `project_node_path_mappings`
- `task_claims` (authoritative cross-node checkout mutex keyed by `(project_id, task_id)`)
- Topology helpers: `mesh_shared_snapshots`, `mesh_write_queue` (membership/auth retry only — **not** task-state replication)

Per-project task data is keyed by `projectId` in PostgreSQL's `project` schema. Each repo keeps `.fusion/project.json` as its filesystem identity marker; `.fusion/fusion.db` is read only by the one-time legacy migrator.

## Dashboard realtime task scope

Task IDs are project-local. Every task lifecycle frame emitted on a scoped `/api/events` stream carries that stream's `projectId`, including envelope payloads and their nested task rows. Dashboard task state is owned by `(projectId, taskId)`: a client discards a known foreign task event before it can update rendered rows or the saved board snapshot.

An absent `projectId` remains valid for legacy and unscoped streams. Clients accept those frames for compatibility, while a present identity that differs from the selected project is always rejected.

### Agent ownership predicates

<!--
FNXC:MultiProjectIsolation 2026-08-11-09:31:
Runfusion/Fusion#3414 requires every `project.agents` read, update, and delete—plus its agent-owned satellite rows—to carry the same ownership predicate as writes. External PostgreSQL deployments commonly use owner or superuser connections that bypass RLS, so application predicates remain the isolation boundary.

FNXC:ProjectIsolationGucContract 2026-11-23-06:04 (RUFU-930):
Correction to the clause above, which was inaccurate about the mechanism while recording a true rule. Under `FORCE ROW LEVEL SECURITY` a table owner does not bypass anything: FORCE is precisely what subjects the owner to the policy. Only a superuser or a role explicitly granted `BYPASSRLS` skips row-level security, so an "owner connection bypasses RLS" deployment is not a thing that exists on this schema. The rule the clause was there to keep stands unchanged: application predicates (`projectScopeFor`) remain the isolation boundary for agent-store operations, because they are the half that works from every session identity, exempt ones included. Full contract: § Project-isolation session parameters below.
-->

Bound agent-store layers scope those operations with `projectScopeFor(..., projectId)`. An unbound or blank layer is intentionally a no-op scope for compatibility and cross-project analytics callers; it must not be converted to a literal empty `project_id` filter or a throwing project-id accessor.

Use PostgreSQL-native backup/restore tooling for authoritative runtime data. Legacy `fn backup` SQLite artifacts remain migration/recovery inputs; restoring one does not replace the live PostgreSQL registry.

`taskClaims` is the central cross-node lease mutex introduced by FN-4819 §2: claim acquisition/renewal/release happen in PostgreSQL, while per-project lease fields mirror the central winner for local scheduler/runtime consumption.

Legacy SQLite paths (`~/.fusion/fusion-central.db`, `<repo>/.fusion/fusion.db`) are migration/input only. Runtime writes go through the PostgreSQL schemas above.

`task_claims` is the cross-node lease mutex (FN-4819 §2): claim acquire/renew/release hit `central.task_claims` first; per-task lease columns on the project task row mirror the winner for scheduler/UI.

### Shared Postgres multi-node runbook

1. Provision one Postgres (local Docker, RDS, Supabase, etc.).
2. On **every** Fusion node: `export DATABASE_URL=...` (same URL). Do not duplicate a direct URL into `DATABASE_MIGRATION_URL`; if you use PgBouncer/Supavisor in transaction mode, set that override to a direct (non-pooled) connection for schema work and planning lifecycle locks.
3. Register projects and nodes so they appear in shared `central.projects` / `central.nodes`.
4. For each host, set `project_node_path_mappings` so that host’s absolute checkout path is recorded for each project.
5. Run `fn serve` / the engine on each node. Task IDs and settings are shared via Postgres; checkout exclusivity uses `task_claims`; abandoned-owner recovery uses `MeshLeaseManager`.
6. Keep provider credentials (`auth.json`) in mind: they are still file-local unless you use auth-sync. Task filesystem blobs under `.fusion/tasks/{ID}/` remain on the node that materializes them until a later blob strategy.

What is **not** multi-node via shared DB alone:

- Live agent/executor process migration mid-task
- Scheduler failover of another node’s tick loop
- Embedded Postgres sharing across machines

Canonical ownership / control-plane contract: [`docs/shared-mesh-protocol.md`](./shared-mesh-protocol.md).

<!--
FNXC:ProjectIsolationGucContract 2026-11-23-06:04 (RUFU-930):
This is the ONE authority section for the project-isolation session contract. The other surfaces
(`docs/storage.md`, `docs/postgres-migration-review-2026-07-14.md`) link here instead of restating it,
so a future change to the predicate has exactly one place to be updated. `packages/core/src/__tests__/
postgres/postgres-isolation-docs.test.ts` asserts that this file still names both session parameters
and the policy name, by importing the shipped constants rather than retyping them.

Written because the contract was invisible where an operator would look for it: the literal
`fusion.project_bypass` appeared nowhere under `docs/` while being the switch that turned a reported
"the board is empty" into 3217 readable cards. Nothing here changes the policy, the migrations, or any
schema; it documents what the database already does.
-->

### Project-isolation session parameters for readers outside Fusion

A second node, a `psql` session, a BI connector, or a Grafana panel is not Fusion. It gets no startup parameters, and against this schema the honest answer to "why does it see nothing" is a rule inside PostgreSQL, not a bug in a restore.

**The rule.** Every table in the `project` schema is row-level-security enabled *and forced* under one policy, `fusion_project_isolation`, with this predicate:

```sql
current_setting('fusion.project_bypass', true) = 'on'
  OR project_id = current_setting('fusion.project_id', true)
```

`0006_project_ownership.sql` is the origin (`ENABLE`/`FORCE` at lines 143-144, the policy with both `USING` and `WITH CHECK` at 146-158, the `fusion_assign_project_id` insert trigger at 159-163), and every table created after it repeats the same three statements — later migrations such as `0025_symbol_locks.sql`, and `packages/core/src/postgres/plugin-schema-hook.ts` for plugin-owned project tables. `archive.archived_tasks` carries the same pair (0006 lines 232-236). `FORCE` is the operative word: it is what subjects the table **owner** to the policy, so holding `SELECT` — or owning the table outright — says nothing about which rows come back.

Measure the census yourself rather than trusting any number below:

```sql
SELECT count(*) FILTER (WHERE relrowsecurity AND relforcerowsecurity) AS forced,
       count(*) AS project_tables
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'project' AND c.relkind = 'r';
```

**Which sessions the rule applies to.** Row-level security decides visibility for `fusion_runtime` (the role 0006 creates `NOLOGIN NOSUPERUSER` at line 54, which Fusion's runtime pool assumes through the `role` start parameter) and for every ordinary login role. It does **not** apply to a superuser or to a role granted `BYPASSRLS`, and `FORCE ROW LEVEL SECURITY` does not change that — FORCE reaches the table owner, not a superuser. Verify the empty-board behavior below **as the role your real reader will use** (`psql` as the BI role, the BI connector's own role). Pointing an exempt session at the database is how this contract gets mistaken for a no-op: it reads every row of every project regardless of both parameters. This repository's own `pnpm pg:test:up` provisions its login role `WITH SUPERUSER LOGIN`, which is why `packages/core/src/__tests__/postgres/project-isolation-guc-binding.pg.test.ts` assumes `fusion_runtime` and asserts `current_setting('is_superuser') = 'off'` before it believes a single count. The same asymmetry applies to a Fusion node: one whose runtime sessions connect as a superuser or a `BYPASSRLS` role has its `fusion.project_id` honored by the server and still reads every tenant, so its boot readback reports `[project-isolation-rls-exempt]` rather than staying silent — database-enforced isolation is inactive for that node and its application-level predicates are the only boundary.

**The empty-board rule, stated the way an operator needs it.** A session that names no project gets **zero rows from every project table, with no error and no hint**, because forced RLS filters rows instead of refusing the query. An unbound reader therefore cannot distinguish "there is no data" from "I am not allowed to see it".

The measurement that produced this section: an external PostgreSQL 18.6 container in `DATABASE_URL` mode — the topology step 2 above names as the only supported multi-node shape — with a role granted `USAGE` on the schema plus `SELECT` on every table. It counted 145 project tables then; the query above reports **150 of 150** forced on this build (PostgreSQL 15.18 embedded payload), and that difference is schema growth, not disagreement. That session returned `tasks=0` and `audit=0` with no error; `SET fusion.project_bypass = on` returned all 3217 cards, and `SET fusion.project_id` to one project id returned that project only.

**Why it looks like an empty database.** The `central` schema carries no row-level security at all, so the project registry, node rows, and health counts answer truthfully in the very session where every project table is empty. Two queries, run in the session that will do the reading, separate the two stories:

```sql
-- 1. Is the data physically present? `central` is not RLS-filtered, so this answers truthfully.
SELECT id, name, path FROM central.projects ORDER BY name;

-- 2. What is THIS session allowed to see?
SELECT current_setting('fusion.project_id', true)    AS bound_project,
       current_setting('fusion.project_bypass', true) AS bypass,
       (SELECT count(*) FROM project.tasks)           AS visible_tasks;
```

A populated list in (1) beside `bound_project IS NULL` and `visible_tasks = 0` in (2) means an unbound connection, not an empty or badly-restored database. Query (1) also yields the exact `id` value that (2) must be bound to.

**What each reader must set.** Pick **exactly one** of the two forms — they are alternatives, not a sequence. Each is shown with the readback that proves the setting took effect; run the readback in the same session that will do the reading, because a reconnect starts unbound again.

A read-only, BI, or Grafana connection sees one project:

```sql
SET fusion.project_id = 'a-real-central-projects-id';   -- from query (1) above
SELECT current_setting('fusion.project_id', true);      -- must answer that same string
```

A cross-tenant administrative or analytics connection — and never a routine reader — sees every project at once:

```sql
SET fusion.project_bypass = on;
SELECT current_setting('fusion.project_bypass', true);  -- must answer `on`
```

Do not paste both: statements run in order, and the second one decides what the session ends up seeing, which turns a "read-only" connection into a cross-tenant one without any error to show for it.

To bind every connection a tool makes without editing its queries, set the parameter at login for that tool's role (`ALTER ROLE <role> SET fusion.project_id = '<id>'`) — but bind it to a `central.projects.id` exactly as stored: the predicate compares the value against `project_id`, so a parameter holding any string that matches no project answers empty exactly like an unbound one.

That login-default trick is for a **reader's** role and must never be pointed at Fusion's own connections. A Fusion runtime session carries `fusion.project_id` and assumes the `fusion_runtime` role; it never carries `fusion.project_bypass`, which Fusion confines to its migration session and to transaction-local sanctioned reads (see the next section). A server-side `ALTER ROLE <role> SET fusion.project_bypass = on` on the role a Fusion node logs in with therefore does not make that node "configured for cross-tenant" — it makes it read every tenant while its own configuration names one project, and `probeProjectIsolationBinding` reports exactly that state at boot as `[project-isolation-cross-tenant]` (or `[project-isolation-rls-exempt]`, when the login role is also exempt from row-level security).

**What bypass exposes.** `fusion.project_bypass = on` makes task rows, agent and task logs, chat content, stored secret rows, and run-audit history from **every project at once** readable in a single result set. It is an operator-administrator switch, not a convenient default and not a way to make a dashboard panel "just work". Fusion itself confines bypass to its migration session and to transaction-local sanctioned reads taken with `set_config(..., true)` inside one explicit transaction — see `packages/core/src/task-store/async/async-settings.ts` and `packages/core/src/async-stores/async-configuration-revision-store.ts` — never to a session default on a runtime pool.

**Pooler caveat, honestly scoped.** Behind a transaction-mode pooler (PgBouncer, Supavisor), a session-level `SET` does not survive between statements: the next statement may land on a different backend that never saw it. That is the same reason step 2 of the runbook requires a direct `DATABASE_MIGRATION_URL` for schema work. Readers should use a direct or session-mode connection, or set the parameter transaction-locally inside one explicit transaction (`SELECT set_config('fusion.project_id', '<id>', true)`). The Fusion-side consequence is the observed state, not an inferred cause: when startup parameters never reach a backend, Fusion's own store reads this same empty board, and the startup notice from `probeProjectIsolationBinding` in `packages/core/src/postgres/connection.ts` is what names it — a Fusion boot that asked for a binding and did not get one now says so (`[project-isolation-unbound]` or `[project-isolation-mismatch]`) instead of serving an empty board quietly. The same readback names the opposite failure, a bound session that is reading more than it asked for, as `[project-isolation-cross-tenant]` or `[project-isolation-rls-exempt]`: the probe reports what the session can actually see, not merely the parameters it was handed.

**Quarantined legacy rows.** A write from a session that names no project is not refused: the `fusion_assign_project_id` trigger stamps it into the `__legacy_unscoped__` partition for operator reconciliation, and such rows are visible only under bypass:

```sql
SET fusion.project_bypass = on;
SELECT count(*) FROM project.tasks WHERE project_id = '__legacy_unscoped__';
```

A non-zero count there after a restore means some writer was unbound at write time; it is also why the symptom cannot be fixed by re-granting privileges — the rows are filtered by ownership, not by permission.

## Durable workspace coordination across nodes

Workspace mode uses project-scoped PostgreSQL coordination records, not a node's in-memory registry, for sub-repository acquisition, per-repository landing, workspace-task liveness, merge-pending recovery guards, and merge-body dispatch. The durable records are `project.workspace_coordination_leases` and the write-ahead `project.workspace_land_intents`; lease operations are serialized with a project/resource advisory transaction lock.

Set a stable `FUSION_NODE_ID` on every engine host. Each process also creates a fresh, process-local incarnation ID at startup. A lease owner is the triple `(ownerTaskId, ownerNodeId, ownerIncarnationId)`, with a monotonically increasing fence token:

| Existing owner vs claimant | Result |
| --- | --- |
| Same task, node, and incarnation | Re-entrant claim: retain the fence token and refresh the TTL. |
| Same task, different node or incarnation | Contention: fail closed; the claimant must wait for expiry or authorized reclamation. |
| Different task | Contention: fail closed. |
| Expired holder | A new claimant may atomically reclaim the record and receives a new fence token. |

The TTL and its renewal timer indicate liveness; they are not authorization to mutate a shared resource. A caller must prove its owner triple and fence token at the action boundary. Lease-row changes use owner-and-fence-scoped conditional updates, while durable land intent, `landedSha`, merge admission, and merge-outcome writes run inside the same advisory-locked transaction that re-verifies the lease. Do not validate a lease and then act outside that transaction.

### Resource-bound fences

The fence token is enforced by the resource as well as by the database. Fusion uses exactly these mechanisms:

1. **Git fence refs.** When `pushAfterMerge` is enabled, a sub-repository land publishes `refs/fusion/workspace-lease/<repo-slug>` and a merge body publishes `refs/fusion/merge-dispatch/<task-id>`. At the irreversible push, one `git push --atomic` compare-and-swaps the target ref observed by that tenancy and every applicable published pin: the repository fence plus the enclosing merge-dispatch fence for workspace land, or the dispatch pin for a merge-only push. A target-tip-only CAS is insufficient: a superseded owner can otherwise push while the target tip is still unchanged. If the target CAS rejects because the remote is behind the approved squash, Fusion re-observes it once and retries only after proving that observed commit is an ancestor of the published commit; every fence pin remains unchanged. The remote must permit both `refs/fusion/...` namespaces; a rejected namespace or fence-ref publication fails closed and never falls back to a tip-only push. With `pushAfterMerge` off, workspace land uses its durable lease and local ref CAS without publishing remote fence refs.
2. **Transaction-bound durable writes.** The lease validity check and the protected state write occur in one advisory-locked transaction.
3. **Owner-and-fence conditional lease updates.** Renew, release, and lease-state transitions cannot alter a successor's row.

A fence ref is published once when a git-writing tenancy is `acquired` or `reclaimed-expired`. A re-entrant claim reuses the existing `fenceRefName` and `fenceRefSha`; it does not rotate the pin or increment the fence. Republishing would invalidate that same tenancy's prepared CAS push and orphan its pending intent. The only re-entrant exception is the publish gap: a git-writing row with no fence ref because the process died after claiming but before publishing may publish its missing pin. For a workspace merge-dispatch tenancy, the same deterministic pin is published to every target sub-repository remote before any workspace land begins; the non-git workspace root is never treated as the protected remote. Acquire-kind leases never carry a fence ref, and renewal never publishes or changes one.

### Merge dispatch and commit points

A merge-dispatch lease is claimed when the queue dispatches a merge body, not when it enqueues one. A losing dispatch claim is a benign drop rather than a task failure; the enqueue-to-dispatch interval intentionally has no active merge body.

The merge body re-proves its fence at every commit point: dispatch admission; the atomic target-plus-dispatch-fence push (and repository fence where a workspace land also owns one); each subsequent PR merge, remote-branch deletion, or status effect; and terminal outcome persistence. The fenced push is the first shared irreversible effect. Non-CASable remote effects must be idempotent and occur after it. Therefore a lease may expire during a long merge without making a second push or outcome valid: a superseded body stops before its next commit point. If the push succeeded but a later outcome write is fenced out, Fusion reports `merge-completed-unrecorded`; operators should inspect the remote target and audit trail rather than retrying blindly or expecting a rollback.

### Crash-safe workspace land recovery

Before a land push, Fusion writes a durable pending land intent containing the task/repository identity, expected target tip, intended SHA, `remoteUrl`, integration ref, and fence-ref pin. The order is intent → atomic target-and-applicable-fences push → one lease-validated transaction that persists `landedSha` and resolves the intent. This closes the crash window between a successful push and durable task state.

Pending intents are enumerated project-wide from PostgreSQL, not from the surviving node's local candidates, registries, or worktrees. Recovery fetches the recorded remote and proves intended-SHA reachability on the recorded integration ref; local tip equality, TTL alone, or a stale local object store are not proof. A subsequent land first resolves any pending intent for its task/repository, so it cannot squash a second time across an unresolved prior commit point.

Exactly two authorities may resolve an intent:

- The holder-authorized resolver holds a live lease handle and may resolve its equal-fence intent or a strictly lower-fence predecessor.
- The recovery-authorized resolver has no handle and resolves only when its transaction proves no held, unexpired lease exists; it also refuses an intent/lease fence mismatch.

There is no third writer. A pending intent is an operator-visible recovery state: inspect its audit records and remote integration ref, then allow holder or recovery reconciliation to establish ground truth rather than manually assuming the land failed.

### Reclamation and operator behavior

Lease renewal extends a live holder, but restart recovery never clears an unexpired lease—not even for a duplicated `FUSION_NODE_ID`. This deliberately trades a bounded TTL wait for safety. Startup releases only this node's expired predecessor-incarnation rows; periodic maintenance marks expired rows reclaimable without changing intents or fence refs. `isMergePending` first checks local queue state, then queries held `merge-dispatch` leases for every node; a durable-store error is conservatively pending. The phantom land-lease sweep also enumerates durable `land` and `acquire` rows, then reclaims only through an owner-and-fence CAS that derives terminal ownership from the task row in the same transaction; callers cannot supply a stale terminal proof. On contention, Fusion reports a busy/deferred operation and preserves the incumbent holder. Operators should wait for normal release/expiry or investigate a persistently pending intent, instead of bypassing a fence or editing a shared checkout.

### Cluster membership and process ownership

- Topology visibility is cluster-wide: dashboard mesh reads aggregate node registry state (and optional remote health probes), with degraded fallback metadata when a peer HTTP probe fails.
- `mesh_write_queue` / `mesh_shared_snapshots` are **not** a multi-leader task write log. Under shared Postgres they are limited to topology/auth retry and degraded membership reads. Task durability is the database commit itself.
- `NodeDiscovery` and `NodeConnection` in `@fusion/core` handle discovery and remote connectivity/auth probes.
- `PeerExchangeService` in `@fusion/engine` gossips membership (and optional `authMaterial`); it does **not** replicate tasks/settings over HTTP when nodes share Postgres.
- `MeshLeaseManager` is the single authority for stale lease detection and abandoned-work recovery.
- Distributed task-ID allocation uses shared `project.distributed_task_id_*` rows. Under Postgres, reserve/commit/abort always hit the local allocator against those shared rows — never a remote “coordinator” hop.
- `runServe()` / `runDashboard()` own process-level peer-exchange + discovery lifecycle (one instance per process, after the HTTP port is known).
- `InProcessRuntime` stays project-scoped and does **not** start mesh services.

## Mesh lease recovery in multi-node execution

Task ownership is durable lease metadata on the shared task row (`checkedOutBy`, `checkedOutAt`, `checkoutNodeId`, `checkoutRunId`, `checkoutLeaseRenewedAt`, `checkoutLeaseEpoch`) plus the authoritative `central.task_claims` row.

When a node disappears or stops renewing ownership, recovery is routed only through `MeshLeaseManager.recoverAbandonedLease(...)`. The manager performs a two-write release: release the central `task_claims` row first, then clear per-task owner fields and bump `checkoutLeaseEpoch`.

If one side succeeds and the other fails, the next scheduler/self-healing tick runs `reconcileLeaseRow(taskId)` to converge claim and task-row state. Recovery emits `task:auto-recover-lease-*` run-audit events for traceability.

This fencing prevents double-claims: a restarted or delayed stale owner cannot reclaim work once central ownership has been released and the lease generation has advanced.

## Recovering a missing central project row

If a project's PostgreSQL central-registry row is deleted, Fusion recovers it on next startup:

1. Startup checks central for a row at the project path.
2. If missing, it reads `<project>/.fusion/project.json` (or imports a legacy SQLite identity once).
3. If present, central reattaches that exact `projectId` instead of creating a new one.

This prevents “empty workspace” regressions where project data still exists but is keyed to an older `projectId`.

PostgreSQL backups remain the first-line protection strategy, but this identity reattach path restores the path-to-project mapping without minting a new ID.

## Registering and Managing Projects

```bash
fn project add my-app /path/to/app
fn project list
fn project show my-app
fn project set-default my-app
fn project clear-default
fn project detect
fn project remove my-app --force
```

### Governed workspace rename (RUFU-590)

Moving a project's root location is a governed action, not a shell `mv`. Before RUFU-590 a moved
root left every persisted pointer behind: per-card `worktree`/`workspaceWorktrees` paths, task
mirror locations, git worktree registrations, per-node path mappings, and the registry row itself
all disagreed, and any store that booted over the unknown root minted a path-derived fallback
partition (`local-<sha256(root)>`) — a second, silent copy of the board (measured: 403 frozen cards
in the real partition plus 137 live cards in a fallback one).

```bash
fn project rename-workspace <new-path> [--project <name|id>] [--dry-run] [--yes] [--reconcile-existing-root]
```

The action (`renameWorkspaceRoot` in core, `POST /api/projects/:id/rename-workspace` over HTTP) does
exactly one of two things: it completes every re-point together, or it refuses with a typed code
and changes nothing. There is no partial state and no second board.

What a completed rename moves together:

- the root tree, once, via a single filesystem rename (a cross-device destination refuses with
  `cross-device` — move the tree with your own tooling and re-run with `--reconcile-existing-root`);
- every persisted per-card pointer under the old root (`worktree`, `workspaceWorktrees[].worktreePath`,
  and the task.json-only `sessionFile`), re-emitted mirrors included;
- git worktree links in both directions, via `git worktree repair` (not per-worktree `git worktree
  move` — the managed worktrees live inside the root, so the tree move already relocated them);
- the central registry row and every per-node path mapping under the old root;
- the project-identity marker, re-asserted at the new root.

While the action runs, an on-disk intent record (`.fusion/recovery/project-rename.json`) names the
phase it is in; it is cleared only after post-verification succeeds, so a half-state stays
explainable. Run-audit records one `project:workspace-root-renamed` row carrying ids, counts and
fixed enums only — never paths.

Refusal gates (the action refuses, the tree stays untouched): a live engine for the project, board
cards with running agent tasks, a destination that does not exist or is occupied by another
project, a destination inside the source, a missing identity marker or a mismatched one, and a
registry collision re-checked immediately before the registry commit.

**Reconcile mode** (`--reconcile-existing-root`) adopts a tree that was already moved in a shell:
it skips the filesystem move, re-points every pointer at the new root, and repairs the git links.

**The boot guard.** Independently of the action, a root that carries a project-identity marker
whose project is registered at a different, existing local path refuses to boot
(`WorkspaceRootRelocatedError`) instead of minting a fallback partition. A root without a marker
(legacy single-project) and a marker whose registered path no longer exists (the reconcile case)
keep today's behavior; a registry read failure fails open.

## `--project` Flag and Resolution

You can target a project explicitly:

```bash
fn task list --project my-app
fn task create "Fix oauth callback" --project my-app
```

Resolution order without `--project`:

1. explicit flag — a project name, or the `@default` token for the stored default project
2. current-directory auto-detection
3. no match: the command errors with `No fusion project found…`; the stored default is never used implicitly

### Routing visibility

<!--
FNXC:ProjectRoutingVisibility 2026-09-23-00:20:
RUFU-269. The order above is the contract and is deliberately unchanged — cwd-over-default would break
agent lanes that rely on a configured default. What changed is the silence around it: a default project
pointing at another repo used to file cards there with no output naming the target, and the printed
`Path:` looked cwd-relative. An operator standing in Fusion created two cards that landed physically in
another project's checkout and only found out by listing that disk. Resolution provenance is now recorded
on the project context, printed by every card-minting command, and confirmed interactively when the
central default disagrees with the project the shell sits in.

FNXC:DefaultProjectNotARouter 2026-10-20-20:06 (RUFU-572):
SUPERSEDED by RUFU-572, which reverses the deliberate choice above. "cwd-over-default would break agent
lanes" turned out to be the hazard, not the safety: a card that is a filesystem object under the project
that owns its `.fusion/tasks/` directory was being written into a foreign checkout, and a confirmation
prompt on every card is not a fix for routing that should never have fired. A one-shot command now takes
`--project` (or `@default`) or its current directory, and nothing else. The mismatch warning and the
interactive confirm are deleted because the state they fired on is unreachable; the target line stays.
-->

The CLI tells you which branch of the order fired. `ProjectContext` carries the resolution source (`flag` / `cwd` / `cwd-fallback`) plus the project detected from the current directory, and every command that mints a card (`fn task create`, `duplicate`, `refine`) prints the target before it writes:

```
  Project: gedapp  /home/me/code/gedapp  (resolved via current-directory detection)
  ✓ Created GEDA-1057: Fix checkout button
    Column: triage
    Path:   /home/me/code/gedapp/.fusion/tasks/GEDA-1057/
```

Nothing asks for confirmation. An explicit `--project` is the operator's own instruction and a `cwd` resolution derived its target from the folder they are standing in, so neither is second-guessed; the unregistered-cwd fallback has its own louder stderr notice. RUFU-572 removed the one route that needed a prompt: the stored default winning over a different project's checkout. An invalid `--project` value errors out during resolution and creates nothing.

### What the stored default project still does

`fn project set-default <name>` records `defaultProjectId` in the global settings file, and that value is read in exactly two places:

- **Boot-time host runtime directory** (`resolveHostRuntimeProjectPath()`): the dashboard/daemon/engine resolve their runtime dir from the default project once, at startup. That binding is unchanged.
- **`--project @default`**: the token dereferences the stored name in `resolveProject()` and nowhere else, so the default is reachable but never implicit. `@default` with no default set is an actionable error, and a default naming an unregistered project is reported as stale. See [CLI reference — Project routing visibility](./cli-reference.md#project-routing-visibility).

The stored value lives in ONE authority and is mirrored to one best-effort column:

- **Authority:** global settings `defaultProjectId`. It is written by `fn project set-default <name>` / `fn project clear-default` and, since RUFU-270, by the dashboard too — `PUT /api/projects/default` and `DELETE /api/projects/default` (the "Set as default" / "Clear default" controls in the project switcher and project card grid) write the same setting through the same store, so a default chosen in the browser is the default the CLI reads a second later. No restart is required, and the settings cache behind this write is per-process, not cross-process.
- **Best-effort mirror:** `central_settings.default_project_id`. The route writes it after the authority write succeeds, and a mirror failure still answers 200 with `mirrorSynced: false` — no rollback, no 500. Its readers are the server-side boot bindings (`server.ts` running-agent counts and engine presence, `serve.ts` / `daemon.ts` `default-setting` bind arms).

The clear is idempotent - running it with no default set is a success that says so - and it names the project it removed, so the action is auditable. Clearing changes no routing rule: plain `fn …` commands keep targeting the folder you are standing in, and `--project @default` simply has no target until a new default is set.

## Request tenancy: a request that names a project mutates only that project

<!--
FNXC:ProjectTenancy 2026-11-19-22:38 (RUFU-518):
Measured in production, then reproduced at the route layer: `POST /api/tasks/SANE-463/merge?projectId=<B>`
answered `500 {"error":"Task SANE-463 not found"}` in ~0.05 s for a card that
`GET /api/tasks/SANE-463?projectId=<B>` returned 200 for in the same window, while the identical call
seconds later did 10.7 s (once 59 s) of real merge work. The fast call never touched project B: the route
kept the correctly-scoped STORE but fell back to `options.onMerge`, a callback permanently bound to the
project the SERVER was launched in. Reads were scoped correctly the whole time, so the message read as a
deleted card and invited destructive cleanup against the wrong project. The invariant below is what stops
the two halves of one request (store and engine) from having different owners.
-->

A dashboard HTTP request may name a project with `?projectId=` (or the equivalent header). The invariant:

> **A request that names a project may only mutate inside that project.** If that project's engine has not started yet, the request is refused with a retryable status — it is never served by the project the server was launched in.

The subtlety that makes this a real rule rather than a tautology is that `getProjectContext` resolves **two** things, and only one of them is always right:

- The **store** is correctly scoped even for a cold project, because `getScopedStore` resolves it directly. This is why scoped reads and `POST /tasks/:id/retry` answer correctly while the project is still starting.
- The **engine**, and every process-level `options.on*` callback (`onMerge`) plus the process-default `automationStore` / `routineStore` / `routineRunner` / `engine`, belong to the **launch** project. A cold project has no engine for the request to use, and the lazy start is deliberately fire-and-forget so a read is never blocked by it.

So `engine: undefined` used to mean two different things — "unscoped request" and "foreign project still starting" — and any route with a launch-callback fallback silently resolved that ambiguity into the wrong project. `ProjectContext.launchScoped` now carries the distinction, and it is derived in exactly one place (`namesForeignColdProject()` in `packages/dashboard/src/routes/context.ts`) so no route can disagree with any other. Reads stay non-blocking and unchanged; only a mutation that would otherwise borrow a launch-tenancy object refuses.

The four states the predicate answers, and what each gets:

| Request | Outcome |
|---|---|
| No `projectId` (unscoped / legacy launch dir) | Today's behaviour — launch-owned objects are correct |
| `projectId` **is** the launch project's own id | Today's behaviour — those objects already name the right project |
| Foreign `projectId`, engine **warm** | That engine serves the request; unchanged |
| Foreign `projectId`, engine **cold** | `503`, nothing mutated, `Retry-After: 5`, `details.code = "engine-starting"` |
| Host started with `--no-engine` (no `engineManager`) | Today's behaviour — that host has no other merge path |

The refusal body is:

```json
{
  "error": "The project's engine is not running yet. Retry in a few seconds.",
  "details": { "code": "engine-starting", "retryable": true, "projectId": "proj_…" }
}
```

with a `Retry-After` header. The sentence never contains "not found", and that wording is part of the contract, not a style choice — see the rule below. The same `details.code` covers the surfaces that had the same leak: the automation/routine stores and the routine **runner** (which previously executed a routine in the launch project while the request named another), and the three remote login-URL / QR sites, which minted a token from the named project's store and addressed it at **another** project's tunnel host.

A warm-up read does **not** wire the target engine into the route context, so this is not a race you can lose only on the first request: every request re-derives its context, and the lazy start stays pending for the whole starting window. The first engine-backed **mutation** after a restart is the one that used to misroute, which is why the refusal is asserted *after* preceding scoped reads in the tests, not on a virgin mount.

### Rule for automated drains and scripts

When you script a board drain (merge everything in review, sweep a lane, reconcile a board), distinguish *gone* from *still starting*:

- **On a build with this fix:** key on the status, not the message. A retryable `503` with `details.code = "engine-starting"` (and a `Retry-After` header) means wait that many seconds and retry the same call. It is never a deletion.
- **On a build without this fix:** a `Task <id> not found` that arrives in **well under a second** is cold-engine noise, not a deletion — because no real merge in that project finishes that fast. Confirm with `GET /api/tasks/<id>?projectId=<same id>`: if the card reads back, retry the merge. Only treat the card as deleted when a read that you have confirmed answers 404. Never act on the fast `not found` by cleaning up, deleting, or re-creating work — that message was produced by a request that looked the card up in a *different project*.

## Project Health Tracking

Central health tracking keeps mutable project metrics, including:

- active task counts
- in-flight agent counts
- project status (`initializing`, `active`, `paused`, `errored`)
- dashboard project status badges degrade gracefully if registry or health data briefly carries an unknown or missing status value

`projectHealth.inFlightAgentCount` is persisted slot/health bookkeeping, not an authoritative live running-agent count. Read-layer surfaces that need the current number of running agents (for example the dashboard project health route and `fn project list/info`) derive it from in-progress executor tasks plus active triage planners (`column === "triage"`, `status === "planning"`, and not paused) while preserving the stored health row for non-count metadata.

## Global Concurrency Management

<!-- FNXC:GlobalConcurrencyControls 2026-06-26-18:35: Live global-concurrency readouts must count both in-progress executors and active triage planners because both hold concurrency slots; paused or non-planning triage rows stay excluded. -->
A singleton central record enforces system-wide limits so one project cannot monopolize all execution slots. `globalConcurrency.currentlyActive` remains persisted slot bookkeeping maintained by acquire/free flows; live read-only running-agent displays derive `currentlyActive` and per-project active counts from `in-progress` tasks plus triage tasks with `status === "planning"` that are not paused in already-open project stores, while the persisted `globalMaxConcurrent` cap and `queuedCount` continue to come from central concurrency state. The slot acquire/free limiter semantics and DB column names are unchanged.

## Plugin Scope in Multi-Project Mode

Plugin persistence is split across global and project scopes:

- Global installation metadata is shared across projects in PostgreSQL `central.plugin_installs`
- Per-project activation/runtime state is tracked separately per normalized project path (`project_plugin_states`)
- Project-local `.fusion/fusion.db` `plugins` rows are legacy migration-only input and are no longer a write target for installs

Operationally:
- `install` / `uninstall` are global actions
- `enable` / `disable` and runtime state/error are project-scoped
- A single global plugin install can be enabled in one project and disabled in another
- The Plugin Manager list/toggle, lifecycle SSE stream, and every loader for a project resolve the same normalized project root key. An enable or disable response is reflected immediately; a daemon launch directory never substitutes its state when an explicit project is selected.

## Isolation Modes

Projects can run with:

- **`in-process`** (default): low overhead, shared process
- **`child-process`**: stronger isolation with an independent process boundary — **only on a host where `HybridExecutor` runs**

<!--
FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
The `child-process` bullet carried no host caveat, which is how the mode read as universally available. The
`ChildProcessRuntime` it names is constructed only under `HybridExecutor`, and
`packages/engine/src/concurrency/hybrid-executor-gate.ts` refuses that executor on a local-only single-node
install (`reason: "single-node-local-only"`), so on the most common local deployment the mode cannot run at
all. It is now refused explicitly at every surface that can accept it; see "Host precondition" under
*Task Routing Architecture* in `docs/architecture.md`.
-->

On a single-node local install the mode cannot be honored, and every surface that accepts it says so instead of
storing it quietly: the engine logs one refusal per project start and records a
`project:isolation-mode-refused` run-audit row, `POST /api/projects` answers
`503 isolation_mode_unsupported_on_host` before persisting anything, `PATCH /api/projects/:id` keeps answering
`503 isolation_transition_unavailable` (without promising that a restart will apply the mode), and
`fn project add --isolation child-process` stores the mode while printing the host requirement it observed.
Setting `FUSION_HYBRID_EXECUTOR=1`, or registering a remote node, is what makes the mode achievable.

<!--
FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0/P1:
"Cannot be honored" is a question the engine now ASKS rather than a conclusion it draws from a stored row. The
engine start and the two HTTP routes all call `shouldUseHybridExecutor()`
(`packages/engine/src/concurrency/hybrid-executor-gate.ts`) — the same predicate `fn serve` / `fn daemon` /
`fn dashboard` consult before constructing a `HybridExecutor` — and stay silent or accept the mode when it
answers `enabled`. The first cut of the refusal keyed on the stored mode alone, which would have refused a
project on a host whose executor was genuinely running (`HybridExecutor.initialize` → `ProjectManager.addRuntime`
→ `ChildProcessRuntime` for exactly that project), and `POST /api/projects` keyed its verdict on whether a
caller happened to pass an executor into `createServer`, which only `fn dashboard` does. Both bodies now also
carry the gate's own reason token as `gateReason`, so a refusal states which condition produced it.
-->

## Node Routing

Multi-project deployments use three related node/path records at different layers:

1. **Project runtime placement** (`central.projects.nodeId` in PostgreSQL)
   - Decides where a project runtime is hosted in multi-project orchestration.
2. **Project working-directory mapping** (`central.projectNodePathMappings` in PostgreSQL)
   - Stores the absolute path for a project on each node (`projectId` + `nodeId` key).
   - Local mappings are auto-created from `projects.path` at registration and kept in sync when local canonical path changes.
3. **Task dispatch default** (`defaultNodeId` in project settings)
   - Decides where tasks route when they do not have a per-task override.

These fields are intentionally distinct.

### Path mapping API surface

Dashboard and node workflows should use dedicated mapping endpoints rather than overloading `projects.nodeId`:

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/projects/:id/path-mappings` | List all node-specific absolute paths for one canonical project ID. |
| GET | `/api/projects/:id/path-mappings/:nodeId` | Read a single project+node mapping. |
| PUT | `/api/projects/:id/path-mappings/:nodeId` | Upsert a project+node absolute path mapping. |
| DELETE | `/api/projects/:id/path-mappings/:nodeId` | Remove a project+node mapping. |
| POST | `/api/projects/:id/rename-workspace` | Governed root rename (RUFU-590): `{ newPath, dryRun?, reconcileExistingRoot? }`. Maps the service refusal ladder to statuses (400 input-shaped, 404 unknown project, 409 state conflicts) and evicts the cached project store after a completed non-dry-run. |
| GET | `/api/nodes/:id/path-mappings` | List all project mappings known for one node. |

These APIs persist/read `projectNodePathMappings` (`projectId` + `nodeId` key). They do **not** assign runtime hosting, and they do **not** change task routing defaults.

### Node onboarding path-capture flow

When adding a node from the dashboard, onboarding now supports attaching already-registered projects and capturing a node-specific absolute path for each selected project.

- Step 1: register the node (`POST /api/nodes`)
- Step 2: upsert one `projectNodePathMappings` record per selected project (`PUT /api/projects/:id/path-mappings/:nodeId`)

This onboarding mapping capture is intentionally separate from:
- `projects.nodeId` (runtime host-node assignment)
- `projects.path` / `ProjectInfo.path` (canonical registered project path)

So node onboarding records where a given node can access a project on disk, without changing which node hosts the runtime or task-routing defaults.

### Runtime placement (`projects.nodeId`)

`ProjectManager` uses project registration data plus isolation mode to pick runtime type:

- `isolationMode: "child-process"` → `ChildProcessRuntime`, **when `HybridExecutor` is live** (on a host whose gate refuses the executor, this manager never runs and `ProjectEngineManager` refuses the mode explicitly — see *Isolation Modes* above)
- `isolationMode: "in-process"` + remote `projects.nodeId` → `RemoteNodeRuntime`
- `isolationMode: "in-process"` + local/unset/missing node assignment → `InProcessRuntime`

Runtime startup now resolves `ProjectRuntimeConfig.workingDirectory` from the exact routed/current node mapping (`projectNodePathMappings` for `{projectId,nodeId}`) via `CentralCore` resolver APIs. It does **not** fall back to `projects.path` when that node mapping is missing; startup/update fails with a clear mapping error.

So `projects.nodeId` is a **project host-node assignment**, not a per-task override, and not the node-specific working-directory source of truth (that lives in `projectNodePathMappings`).

### Task routing defaults (`defaultNodeId` + `Task.nodeId`)

Within a project runtime, effective task routing resolves as:

1. task override (`Task.nodeId`)
2. project default (`defaultNodeId`)
3. local execution

Task creation also has a separate **transport node** concept: dashboard/API clients can route the create request through a remote node proxy while still setting `Task.nodeId` for where execution should occur later. Transport-node selection controls which node receives the HTTP write; `Task.nodeId` controls execution routing after the task exists.

This allows each project to maintain independent routing behavior even when managed from one central registry.

### Unavailable node policy in multi-project context

`unavailableNodePolicy` is project-scoped and can be set differently per project (`block` or `fallback-local`).

Dispatch ordering now enforces project/node path mapping validation before health policy evaluation:

1. Resolve effective node (`Task.nodeId` → `defaultNodeId` → local).
2. If routed to a node, require a persisted `projectNodePathMappings` entry for `(projectId, nodeId)`.
3. If mapping is missing/blank, dispatch is blocked in `todo` with a clear log message (`Execution blocked: project has no path mapping for node <id>`).
4. Only mapped nodes continue to unavailable-node policy (`block` vs `fallback-local`).

This keeps configuration errors (missing mapping) distinct from health/failover behavior.

### Example: different node defaults per project

- **Project A** (`projects.nodeId` assigned to remote host): runtime executes via `RemoteNodeRuntime`; `defaultNodeId=edge-a` routes unpinned tasks to edge-a.
- **Project B** (`projects.nodeId` unset): runtime stays local `InProcessRuntime`; `defaultNodeId=edge-b` still marks its task dispatch default independently.

See also:
- [Settings Reference → Node Routing settings](./settings-reference.md#node-routing-settings-project-scope)
- [Task Management → Node Routing](./task-management.md#node-routing)
- [Architecture → Task Routing Architecture](./architecture.md#task-routing-architecture)

### Verification coverage (automated)

The multi-node mapping/routing contracts are guarded by automated suites:

- Onboarding `projectMappings` payload + discovery UX: `packages/dashboard/app/components/__tests__/AddNodeModal.test.tsx`, `packages/dashboard/app/hooks/__tests__/useNodes.test.ts`, `packages/dashboard/src/__tests__/node-routes.test.ts`, `packages/dashboard/src/__tests__/routes-projects-across-nodes.test.ts`.
- Mapping persistence/backfill invariants: `packages/core/src/__tests__/central-core.test.ts`, `packages/core/src/__tests__/central-db.test.ts`, `packages/core/src/__tests__/central-project-node-mappings.test.ts`.
- Dispatch blocking on missing mappings + routed working-directory resolution: `packages/engine/src/__tests__/scheduler-node-routing.test.ts`, `packages/engine/src/__tests__/node-dispatch-validation.test.ts`, `packages/engine/src/__tests__/project-engine-manager.test.ts`, `packages/engine/src/__tests__/hybrid-executor.test.ts`.

## HybridExecutor wiring

Runtime startup in `fn serve`, `fn dashboard`, and `fn daemon` now keeps `ProjectEngineManager` as the per-project engine lifecycle owner and conditionally layers `HybridExecutor` for orchestration concerns (`ProjectRuntime` abstraction + `NodeHealthMonitor`).

Gate policy is centralized in `shouldUseHybridExecutor(centralCore)` and evaluated in this order:
1. `FUSION_HYBRID_EXECUTOR=1|0` env override (`reason: "env-override"`)
2. multi-node registry state (`reason: "multi-node"`)
3. multi-project active/initializing state (`reason: "multi-project"`)
4. otherwise disabled (`reason: "single-project-local-only"`)
5. central lookup failures degrade to disabled (`reason: "central-unavailable"`)

When enabled, shutdown ordering is deterministic: `hybridExecutor.shutdown()` runs before `engineManager.stopAll()` so runtime orchestration services (including node health monitoring) tear down before project engines.

### Boot lifecycle: background init, bounded shutdown, readiness gate

`HybridExecutor.initialize()` loads one project runtime per registered project, and each load boots a project store to read that project's concurrency settings. On a 24-project deployment that loop is tens of seconds and is coupled to database latency, so **no boot surface awaits it any more**. `fn dashboard`, `fn serve`, and `fn daemon` construct the executor, start the boot in the background, and go straight to releasing the migration holding server and binding the real HTTP listener — the same pattern `engineManager.startAll()` already uses. Before this, the awaited boot kept the holding server bound, and the holding server answers every non-health `/api/*` request with `503 "Fusion is starting (database migration may be in progress)"`, which froze the board for writing for as long as the boot took.

What that guarantees, and what replaces the old implicit "HTTP is up ⇒ the executor is up" assumption:

- **Observable completion.** When the loop finishes, the log carries one greppable marker: `HybridExecutor initialized: <N> project runtimes in <X>ms`. Projects that fail to load are counted into a separate warning, so the marker's count is the number of runtimes actually serving.
- **Bounded per-project probing.** The concurrency probe is capped by `startupCapacityProbeTimeoutMs` (default `2500` ms). A project whose probe times out or throws falls back to the registry concurrency snapshot and logs the project plus the reason, so one slow or broken project cannot stretch the boot.
- **Self-contained shutdown bound.** `shutdown()` waits at most `shutdownInitWaitTimeoutMs` (default `5000` ms) for an in-flight boot, then aborts it, tears down every runtime that did load (including ones that finish later), names the projects still loading in a warning, and rejects with `HybridExecutor shutdown incomplete: …`. `serve`/`daemon` have no shutdown-step timeout wrapper to lean on, so the bound lives inside the executor and every call site turns that rejection into a warning — an incomplete stop is reported, and the teardown queued behind it still runs.
- **Readiness is asked, never assumed.** `whenReady()` resolves when project runtime loading is complete, shares the in-flight boot with `initialize()`, and rejects when no boot has completed. A failed boot is not cached: a later `initialize()` starts a fresh attempt.

The one route that genuinely needs loaded runtimes is the live isolation-mode transition, `PATCH /api/projects/:id`. It now waits for readiness under a bounded, injectable window (`ServerOptions.hybridExecutorReadyWaitMs`, default `DEFAULT_HYBRID_EXECUTOR_READY_WAIT_MS = 5000` ms) and answers honestly instead of running the transition against a half-built executor:

| State | Answer |
| --- | --- |
| Runtimes loaded | unchanged `200`, or `409 active_tasks` when the project has live in-flight work (see **Isolation-mode transition** for what counts as busy; `details.blockingTaskIds` names the cards when the guard could name them) |
| Still loading when the window expires | `503 hybrid_executor_starting` — retry shortly |
| Boot never completed / last attempt failed | `503 hybrid_executor_failed` — waiting will not help |
| Runtimes loaded, but the transition failed for any other reason | `503 isolation_transition_failed` — the mode was not applied as requested; `details.reason` names why, and `restart_failed` adds `storedIsolationMode` plus `detail` (see **Isolation-mode transition**) |

Both refusals leave the stored `isolationMode` untouched, which is the same consistency guarantee the pre-existing `503 isolation_transition_unavailable` (no executor at all) already gave. The wait is floored at 1 ms, so a mis-set knob produces a retryable `503` instead of a request that hangs — the hang being the failure mode this whole change removes.

The last row is RUFU-729's, and it exists because the row above it used to be the only refusal the route knew about: every other failure reason fell through and answered `200` with the OLD mode in the body. `404` remains reserved for a project that is genuinely not there (a `project_not_found` outcome, or the `Project not found: …` race) — a runtime lookup failing inside the restart is a `503`, because the project WAS found and its row had already been written.

Note the wiring asymmetry: only `fn dashboard` passes `hybridExecutor` into its HTTP server, so the readiness branch is reachable there; `serve` and `daemon` construct and background the executor without exposing it to their routers, and that route keeps its existing `isolation_transition_unavailable` answer on those surfaces.

Guarded by `packages/engine/src/__tests__/hybrid-executor-boot-lifecycle.test.ts` (lifecycle, probing bound, shutdown drain, marker, readiness classification), `packages/cli/src/commands/__tests__/serve.test.ts` and `daemon.test.ts` (the real listener is reached while `initialize()` is still pending), and `packages/dashboard/src/__tests__/routes-project-isolation-transition.test.ts` (the transition refusals).

### Distributed claim mutex

Task checkout now uses an atomic claim path (`TaskStore.tryClaimCheckout`) keyed by a precondition on `(checkedOutBy, checkoutNodeId, checkoutLeaseEpoch)`.

- First claim from unowned state succeeds and bumps `checkoutLeaseEpoch`.
- Contending claims fail with `CheckoutConflictError` and keep the existing owner row intact.
- Lease renewal for the current owner requires an exact epoch precondition and updates `checkoutLeaseRenewedAt`/`checkoutRunId` without bumping the epoch.

### Unavailable node handoff

Owning-node outage behavior is explicitly governed by `owningNodeHandoffPolicy` (global and per-project settings):

- `block` → park work until owner recovers.
- `reassign-to-local` (default) → local node takes over.
- `reassign-any-healthy` → any healthy node may claim/restart.

`Scheduler` and `MeshLeaseManager` both call `decideOwningNodeHandoff(...)` so dispatch-time routing and lease recovery use the same decision surface.

| Capability | Status |
|---|---|
| Distributed checkout claim mutex | Shipped |
| Owning-node lease handoff policy | Shipped |
| Scheduler failover across nodes | Not shipped (explicit non-goal) |
| Live-process state migration | Not shipped (explicit non-goal) |

### Isolation-mode transition

`HybridExecutor.transitionProjectIsolation(projectId, nextMode, { force? })` provides the supported runtime path for isolation-mode changes.

- In HybridExecutor mode, transition persists via `CentralCore.transitionProjectIsolation(...)` then restarts the project runtime.
- If restart is blocked by active tasks and `force` is not set, the persisted isolation-mode change is rolled back and the call returns `reason: "active_tasks"`.
- **Every non-success transition outcome answers with a status error** (RUFU-729). The route used to special-case `active_tasks` and treat every other failure as success, falling through to a plain project update that answered `200` with the OLD `isolationMode` — a failed mode change was indistinguishable from a completed one, and the operator kept waiting for behavior that would never arrive. `HybridExecutor.transitionProjectIsolation()` now returns a closed union instead of `reason: string`, and the route's handling of it is total, so a reason it cannot name still refuses. Which sentence each outcome gives, all in the envelope the route already used (`error` = the code, `details` = payload + `message`):
  - `noop` → plain `200`, no error. The requested mode already equals the stored one; this is the one non-success that is not a failure, and the one outcome still allowed to reach the project update.
  - `active_tasks` → the `409` above, byte-for-byte unchanged (RUFU-328/RUFU-332).
  - `project_not_found` → `404`; nothing was persisted, so the project really is the missing thing.
  - `restart_failed` → `503 isolation_transition_failed` saying the stored mode IS now the requested one while the live runtime did not complete its restart and may still be running under the previous mode, with `details.storedIsolationMode` and `details.detail`. No rollback is attempted here, unlike `active_tasks`: that arm refuses a change that never happened, this one reports a change that did, and rewriting runtime state the engine can no longer observe would be a new decision rather than a report.
  - a reason this build does not recognise → `503 isolation_transition_failed` naming the raw reason in `details.reason` and **refusing to claim which mode is live**, because it genuinely does not know.
  - an exception escaping the transition call (`ProjectManager` throwing from a path the union does not cover) is converted at the call site: `Project not found: …` keeps its `404`, anything else becomes `503 isolation_transition_failed` carrying the caught message as `details.detail` and the caught error as the `ApiError` cause for the 5xx log. This is an intentional contract change: a runtime lookup failing inside the restart previously reached the route's outer substring match on `"not found"` and answered `404`, naming the PROJECT as missing when the project was found and its row was already updated.

  `CentralCore.transitionProjectIsolation()` keeps its own boundary and reports only persistence (`ok` / `noop`, throwing for a missing project); runtime truth belongs to `HybridExecutor` and the operator sentence belongs to the route. Guarded by `packages/dashboard/src/__tests__/routes-project-isolation-transition.test.ts` and `packages/engine/src/__tests__/hybrid-executor.test.ts`.
- **What "busy" means here is live work, not board traffic** (RUFU-323). The count is the executor's live worktree-holder count — a card is counted only while it is actively executing or holds a live session surface — so cards merely parked in in-progress or in-review lanes, including terminal `failed` cards, never refuse a transition. Before this, the number was the size of the executor's in-memory worktree map, which retains a terminal park's binding, so a project whose only activity was two failed cards answered `active_tasks` forever and the operator could not switch its isolation mode without `force`. A committed terminal park now also releases that binding, which is what makes the count converge on its own.
- **The guard decides from a decision-time observation, never from a cached estimate** (RUFU-332). `ProjectRuntime.getMetrics()` is a display/health estimate and is permitted to be stale — the global metrics poll calls it every few seconds, so making it synchronous-and-fresh would put a child round trip in front of that read. What the transition may no longer use as a permission is that same estimate: the transport interface now declares an optional `observeInFlight(): Promise<InFlightObservation>` whose result is the only form a lifecycle guard may decide from — `{ inFlightTasks, proven, source }`, `source` naming which transport answered (`in-process`, `child-process`, `remote-node`) or `unavailable` when no transport spoke. The refusal arms are `inFlightTasks > 0` **or** `proven === false`, and both directions were broken by the one cached number: on `child-process` a card parked `failed` while still holding a live session surface kept a stale non-zero count and refused an isolation transition forever, while the same cache shape inverted — never filled, or refilled by an unreachable transport — read as zero and would have restarted a runtime over live work. Per transport: `InProcessRuntime` reads its own live-holder count and certifies it `proven: true` (there is no round trip to be stale about, and treating a synchronous transport as unprovable would refuse every transition on the default mode); `ChildProcessRuntime` issues a fresh `GET_METRICS` bounded by `INFLIGHT_PROBE_TIMEOUT_MS` through the same bounded-read helper RUFU-328 introduced, and reports the last known count as unproven when there is no channel, the send rejects, the frame carries no usable count, or the budget expires — cache writes funnel through one generation-guarded writer, so a child that was already replaced cannot refill an estimate it never produced; `RemoteNodeRuntime` no longer fail-opens an unreachable node to zero at all (it keeps the last real observation and labels it unproven), and because it has no durable veto available, an unproven remote observation is a refusal. The budgets are declared once and ordered: `INFLIGHT_PROBE_TIMEOUT_MS` (1500 ms, one transport round trip) `<` `INFLIGHT_OBSERVATION_READ_TIMEOUT_MS` (2000 ms, the guard's own wait), so a transport that honours its bound always gets to report *its own* uncertainty, naming which peer failed, before the guard substitutes its blunter fallback — an inverted pair would report every busy child as `unavailable`. A transport that does not implement the seam keeps its historical treatment (proven by construction); `force: true` neither probes nor reads metrics, because a forced transition would only discard the answer. Guarded by `packages/engine/src/__tests__/project-runtime-in-flight-probe.test.ts` (all three transports declare the seam; a transport with nothing to ask never certifies idleness; the budget ordering), `packages/engine/src/runtimes/__tests__/child-process-runtime.test.ts` and `remote-node-runtime.test.ts` (fresh answer proves; wedged/unreachable/malformed/late answers do not; the stale-generation frame is dropped), `packages/engine/src/__tests__/project-runtime.test.ts` (observation and display estimate derive from one source), and `packages/engine/src/__tests__/project-manager.test.ts` (a stale busy cache released by a proven zero, an unprovable idle transport refused, a durable all-clear releasing an unprovable transport, a throwing probe, and a probe that never returns refused inside its bound).
- **The refusal says whether it looked** (RUFU-332). A bare-count refusal whose uncertainty came from the transport carries `details.inFlightUnproven: true` in the 409 body, because `activeTaskCount: 0` on its own reads to an operator as "blocked by nothing, yet refused" — the reading that made the reporter move cards that were already terminal looking for the blocker. The flag is **omitted, never sent `false`**, for a refusal that genuinely observed live work (with or without `blockingTaskIds`), so the proven-busy payload stays exactly as it was for existing clients and the two kinds of "we don't know" cannot collapse into one badge.
- **The durable row decides, the in-memory binding only informs** (RUFU-328). RUFU-323 made the metric read live holders; it did not change who holds the veto — a non-zero count still threw before anything durable was consulted, so a card whose stored row already reads `failed` refused its own project forever whenever its worktree release never landed (the leaked binding *is* a still-true in-memory signal, which is why a rule that exempted only "not live" cards could never release the guard it exists to release). When the busy metric says busy, the runtime now answers the question instead of the metric: `getInFlightBlockers()` resolves the holder ids out of the same live set the metric counted and reads their board rows in **one** batched list read (lane-scoped to `in-progress`/`todo`/`in-review`, `derive: false`, `excludeLog: true`, deliberately **not** `slim` — its finalize re-parses `PROMPT.md` per row and can issue writes on a read — and never `getTask()` per id, which serialises behind the per-task advisory lock), then releases a holder only when its row is `status: "failed"` **in the in-progress lane**: the canonical terminal-park shape. `failed` in `todo` or `in-review` still blocks, because that describes work the engine may resume. A card the read did not describe is unknown and unknown blocks. A released card whose in-memory surface is still live is recorded as drift in the engine log (`contradictedInMemory`) rather than re-blocking — the disagreement names the leak to repair.
- **Every failure mode of that read refuses conservatively** (RUFU-328). A runtime without the capability, a `null`, malformed, rejected or never-settling answer, a store that cannot answer, or an attempt whose budget is already spent — all keep the historical bare `{ kind: "active_tasks", count }` refusal with no ids, because "the board would not answer" is not evidence of an idle runtime. The budget is two code-owned constants declared once: `ISOLATION_BLOCKER_READ_TIMEOUT_MS` (500 ms) for one decision — a guard check, a drain vote, an IPC round-trip — and `ISOLATION_BLOCKER_STORE_READ_TIMEOUT_MS` (300 ms) for the single durable read answering it, enforced inner `<` outer. A slow database can therefore only ever make this guard behave exactly as it did before. `force: true` keeps its historical meaning: never consult the store, shut down on the unbudgeted path.
- **The shutdown drain is charged for the decision that unlocked it** (RUFU-328). A proven-clear answer carries `drainMs` — the runtime's own configured `runtimeStopDrainMs` (same key and default as `stop()` derives for itself) minus everything this attempt has already spent — and `ProjectManager.restartProjectRuntime()` hands it to `stop()`, charging the project lookups that happen in between as well. Only the proven-clear path carries it: a refusal never reaches the shutdown, and `force` never consulted durable state, so both keep the historical full drain a runtime derives for itself. An answer that could not decide never reaches `stop()` at all.
- **Each runtime answers for itself, or answers "cannot answer"** (RUFU-328). An in-process runtime reads its own `TaskStore`. A `child-process` runtime cannot reach the engine's store — the child holds none, its parent `TaskStore` is a proxy — so the parent asks over IPC (`GET_IN_FLIGHT_BLOCKERS`), and the child clamps to the **inner** bound rather than the parent's: forwarding the outer number would let a hung child-side store spend every millisecond the parent is also willing to wait, racing the child's answer against the parent's IPC timeout so that "cannot answer" degrades into whichever error frame lands first. Clamping makes the ordering deterministic, so the reason that reaches the operator names the store, not the channel; a handler rejection is folded into the `null` answer because `IpcWorker` would otherwise turn it into a transport-error frame. A `remote-node` runtime **deliberately has no** `getInFlightBlockers`: it owns no local `TaskStore` (`getTaskStore()` throws by design), so the member is left absent — the safe branch, not an unfinished one. `restartProjectRuntime()` treats a missing capability exactly as it did before RUFU-328, so a remote project is never restarted on an answer it cannot prove, and the worst outcome is the historical conservative refusal, never a false all-clear. Inventing a cross-node status protocol for a settings-change guard is explicitly out of scope.
- **The 409 names the cards it refuses for** (RUFU-328). The refusal body gains `details.blockingTaskIds` next to `details.activeTaskCount` (the dashboard error envelope nests the payload under `details`), so the operator can reconcile the block against the board instead of guessing which counted card is actually live. The list is **omitted**, never sent empty, when the guard could not name anything: an empty array would claim the board proved nothing blocks while the transition stayed refused. `activeTaskCount` remains in every shape, so an existing client that reads only the count is unaffected.
- In single-project mode there is no `HybridExecutor` to ask, and the route answers `503 isolation_transition_unavailable` rather than persisting anything. (It used to fall back to `updateProject(...)` and return `transitionDeferred: true`, persisting a mode the live engine kept ignoring — that path no longer exists, and `transitionDeferred` in a response body is never `true`.)

For a bounded remediation/design predicate that clarifies the multi-node runtime readiness follow-up scope (distributed ownership claim boundary, unavailable-owner handoff semantics, single↔multi isolation transition guards, and explicit no-remediation non-goals), see `docs/design/fn-4814-multi-node-runtime-readiness.md`. That brief is the execution contract for FN-4813 and supersedes any stale framing that implies HybridExecutor wiring is missing.

## Auto-Migration from Single-Project

On first run after upgrade:

- Existing project databases are detected
- Projects are registered into central DB automatically
- Existing single-project workflows continue working

Migration is idempotent and designed to avoid repeated re-registration.

## Backend rollback

There is no SQLite runtime rollback. Do not delete PostgreSQL data or set `FUSION_NO_EMBEDDED_PG`; the flag now fails startup. Restore PostgreSQL from backup or point `DATABASE_URL` at a recovered database, then run `fn init` / `fn project add` only to repair project registration metadata.

## Runtime Architecture

### ProjectRuntime interface

Each project runtime supports start/stop/status/metrics and access to scheduler/task store (for in-process mode).

### HybridExecutor

HybridExecutor orchestrates all project runtimes and forwards project-attributed events.

### IPC Protocol (child-process mode)

Host → worker commands include:

- `START_RUNTIME`
- `STOP_RUNTIME`
- `GET_STATUS`
- `GET_METRICS`
- `GET_TASK_STORE`
- `GET_SCHEDULER`
- `PING`

Worker → host events include:

- `TASK_CREATED`
- `TASK_MOVED`
- `TASK_UPDATED`
- `ERROR_EVENT`
- `HEALTH_CHANGED`

## HybridExecutor Diagram

```mermaid
flowchart TD
    HE[HybridExecutor]
    PM[Project Manager]
    CC[CentralCore]

    HE --> PM
    HE --> CC

    PM --> A[Project A Runtime\n(in-process)]
    PM --> B[Project B Runtime\n(child-process)]
    PM --> C[Project C Runtime\n(in-process)]

    B --> IPC[IPC Worker Channel]
```

See also: [Architecture](./architecture.md), [CLI Reference](./cli-reference.md), and [Missions](./missions.md).

## Identity persistence and recovery

Each project persists its canonical central identity in `.fusion/project.json` as `id` and `createdAt`. Registration paths use `CentralCore.ensureProjectForPath({ path, identity, ... })` after `readProjectIdentity()`; that reader accepts a legacy SQLite identity only as migration input. Reattachment refuses silent remint when the persisted ID belongs to another path.

Dashboard `POST /api/projects` now surfaces this mismatch as `409` with `error: "orphan-identity"` and recovery metadata, and callers can opt into recovery flows with `acceptRecovery: true` behavior at the route layer.

Back up PostgreSQL with the deployment's PostgreSQL backup tooling; `.fusion/project.json` is identity metadata, not a substitute for a database backup.

## Workspace task repository scope

For a workspace project, configured repositories may all be acquired before planning, but acquisition is not task scope. Fusion persists an explicit per-task repository scope that planning confirms. Only repositories both in that scope and evidenced by qualified modified files are reviewed, landed, or considered by partial-land recovery. A clean scoped repository appears as **No changes — not reviewed** and is neither a failed review nor a partial land.

Before the first land, an accepted extension is recorded in task scope history. After a land begins, scope extension is refused and should be handled as a follow-up task, preserving the existing integration boundary and per-repository leases.
