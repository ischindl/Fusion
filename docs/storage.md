# Fusion Dashboard Storage Audit (FN-1202)

> Current authority: Fusion runtime metadata lives in PostgreSQL. `.fusion/project.json` is the local identity marker; `fusion.db`, `archive.db`, SQLite inventories, FTS5 notes, and worktree-DB hydration sections below are retained only as pre-cutover migration/history records and do not describe a supported runtime fallback.

See the [2026-07-14 PostgreSQL runtime cutover review](./postgres-migration-review-2026-07-14.md) for the audited authority inventory, exact authorized legacy readers, and deployment/rollback checklist.

<!--
FNXC:ProjectIsolationGucContract 2026-11-23-06:04 (RUFU-930):
The short version of the project-isolation session contract, for readers who arrive through this file
because they want to know where runtime data lives. The authority stays in `docs/multi-project.md`; do
not restate the contract here, or the next predicate change will be applied in one place only.
-->

## Project-isolation session parameters for readers outside Fusion

Every table holding Fusion runtime data lives in the `project` schema under one forced row-level-security policy, `fusion_project_isolation`, whose predicate is `current_setting('fusion.project_bypass') = 'on' OR project_id = current_setting('fusion.project_id')`. Two PostgreSQL session parameters therefore decide what any connection outside Fusion sees, and neither one is a privilege: a role granted `USAGE` plus `SELECT` on every table still gets **zero rows from every project table, with no error and no hint**, because forced RLS filters rows rather than refusing the query. That is why an unbound `psql`, BI, or Grafana connection reads like an empty or badly-restored database. Verify before concluding anything:

```sql
SELECT id, name, path FROM central.projects ORDER BY name;                 -- `central` has no RLS: truth about what exists
SELECT current_setting('fusion.project_id', true)    AS bound_project,      -- NULL here means "this session named nothing"
       current_setting('fusion.project_bypass', true) AS bypass,
       (SELECT count(*) FROM project.tasks)           AS visible_tasks;
SELECT count(*) FILTER (WHERE relrowsecurity AND relforcerowsecurity) AS forced, count(*) AS project_tables
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'project' AND c.relkind = 'r';                            -- the isolation census (150 of 150 on this build)
```

Then bind the session that will do the reading. Choose **exactly one** of the two forms and never both in one block: statements run in order, so a block that ends with the bypass leaves a "read-only" connection cross-tenant, with no error to show for it.

A read-only, BI, or Grafana connection sees one project:

```sql
SET fusion.project_id = '<id from central.projects.id>';
```

A cross-tenant administrative connection — never a routine reader — sees every project at once, which exposes every project's tasks, logs, chat, secrets, and run audit in one result set:

```sql
SET fusion.project_bypass = on;
```

Neither form belongs on a Fusion node's own connection: Fusion's runtime sessions carry `fusion.project_id` (and assume the `fusion_runtime` role) and never carry the bypass, which Fusion confines to its migration session and to transaction-local sanctioned reads. The `ALTER ROLE <role> SET ...` login default is therefore advice for a reader role that is **not** the one Fusion logs in with; on a Fusion node it is reported at boot as `[project-isolation-cross-tenant]`.

This rule is only observable through a role that row-level security applies to: a superuser or a `BYPASSRLS` session reads every row of every project regardless of both parameters, and `FORCE ROW LEVEL SECURITY` does not change that (it subjects the table owner, not a superuser). Full contract, pooler caveat, and the `__legacy_unscoped__` quarantine partition: [Project-isolation session parameters for readers outside Fusion](./multi-project.md#project-isolation-session-parameters-for-readers-outside-fusion).

## Overlap wait synchronization episodes

File-scope contention keeps its durable synchronization obligation in `project.task_overlap_waits`, independently of the transient `tasks.overlap_blocked_by` display marker. Each row is partitioned by `(project_id, task_id, episode_id)`, snapshots the predecessor identity, and advances through observation, freshness, ready, delivery, or cancellation phases with revision/owner compare-and-set fencing. Clearing or replacing the marker therefore cannot erase an unconsumed **delivery**. Reset cancels the reset task's active generations and stamps its incoming waits in the same task-locked publication transaction, preserving any landed snapshots before clearing merge metadata. `reconcileTaskOverlapWaits` retires unlanded waits behind reset, deleted, missing, or completed predecessors; a real landed commit still requires ordinary checkout synchronization. This distinction prevents a discarded execution from becoming a permanent missing-delivery blocker. The obsolete model-verdict phases are drained to `ready` by migration 0077 without deleting delivery proof.

Receipts contain the deterministic decision and delivery/freshness references. They are authoritative after restart; the task log and best-effort run audit are diagnostic projections, not alternate state. The owner task uses a composite foreign key, while predecessor identity intentionally remains after predecessor archival or deletion.

Startup and periodic self-healing run `reconcile-released-overlap-waits`, including failed work whose display marker is already absent. The same reconciliation runs before execution synchronization. It removes obsolete scheduling indicators and resumes an idle missing-delivery or superseded-owner failure **in its current work lane**, preserving steps, reviews, branches and worktrees. It does not clear other failures, fabricate delivered files, override user pauses/live continuations or auto-merge-Off policy, or remove explicit dependencies. Pre-upgrade resets with a retained successful original-description replacement log can also be recognized; incomplete branch-cleanup logs alone are not sufficient proof of a committed Reset. A predecessor whose work has already landed also retires the indicator once its checkout is gone, even while it rests in a non-WIP, non-terminal lane awaiting post-merge work (RUFU-469) — see `docs/architecture.md` § Overlap release synchronization for the six release faces.

## Dormant retained-worktree release (RUFU-753)

The persisted checkout-path fields (`tasks.worktree`, `tasks.workspaceWorktrees[].worktreePath`) are capacity inputs: any retained path in a non-terminal, non-WIP lane counts a `maxWorktrees` slot, and an unmerged review card can never be proven empty. The self-healing sweep `reconcile-dormant-retained-worktrees` shrinks that population: for a card whose retained checkout is proven disposable (content the removal door can discard, branch ref resolving in the main repository), it removes the directory and clears ONLY the recorded path fields - `worktree: null` for the singular checkout, or the workspace entry's `worktreePath: ""` through the same `mergeWorkspaceWorktreeEntry` normalizer acquisition writes. The entry survives with its per-repository branch and recorded base, the branch and its commits are untouched, and the next execution re-acquires the checkout from the branch. Run-audit events `task:reconcile-dormant-retained-worktrees` / `-no-action` record releases and refusals (ids/counts/fixed enums only); see `docs/run-audit.md`. Off-switch: project setting `dormantRetainedWorktreeReleaseEnabled` (default true).

## SQLite→PostgreSQL cutover status

- During a first-boot cutover, `fn dashboard`, `fn serve`, and `fn daemon --port <port>` keep their known HTTP port available with a migration holding page. Open dashboard tabs poll `/api/health` and show the migration banner with live progress.
- After a successful cutover, the usual dismissible data-migrated notice may appear. If the durable cutover marker remains `running` or `failed`, real-server `/api/health` reports `status: "degraded"` with migration detail and the dashboard keeps the migration banner visible. Do not delete retained legacy `.fusion/fusion.db` backups; check logs and run `fn db migrate` after fixing a failure.
- The migrator recognizes only documented retired SQLite schema (`tasks.breakIntoSubtasks` and central `globalConcurrency`) and reports it as an intentional skip. It also completes a source as a stale duplicate only when all of its attempted rows conflict and PostgreSQL is already ahead in that same project partition. This preserves newer PostgreSQL data rather than overwriting it; an unknown column/table, a partial copy, or same-count content divergence without that source-level evidence remains a real failure.
- Retained `fusion.db`, `archive.db`, and `fusion-central.db` files are migration inputs and operator backups only. The migrator never edits, moves, quarantines, or deletes them automatically. Startup reads a source only while its matching `fusion_sqlite_migrations` key is incomplete: `project:<projectId>` gates core/archive/identity work, `central:legacy-sqlite` gates central work, and `project-plugins:<canonical project path>` independently gates plugin adoption. A completed core marker makes a retained duplicate inert but never suppresses a still-incomplete plugin bridge.
- Root-directory startup resolves a core key from an explicit project ID or the PostgreSQL `central.projects` rootDir mapping before using the deterministic fallback. A migration that learns an ID from legacy central SQLite must first materialize the same canonical rootDir-to-ID mapping in PostgreSQL before recording completion, so future boots never need the retained database to rediscover identity.

## Embedded PostgreSQL startup resources

### Linux bundled ICU compatibility repair (FN-9528)

- Before local PostgreSQL starts, Fusion restores missing bundled ICU 60 SONAME links only when their exact bundled 60.2 targets are present: `libicui18n.so.60`, `libicuuc.so.60`, and `libicudata.so.60` link to their corresponding `.so.60.2` files.
- This repair is limited to Fusion's embedded PostgreSQL `native/lib` payload. Fusion does not use, downgrade, or modify the host system ICU; a loader failure after the repair retains PostgreSQL's actual diagnostic for investigation.

### Windows owned-cluster recovery (FN-8522)

- Windows readiness uses bounded TCP probes. Runner-log reads are diagnostic open/read/close snapshots only; Fusion keeps no persistent runner-log handle, so PostgreSQL can retain its own `pg_ctl` log without a Fusion-induced sharing-violation retry.
- Each Windows PostgreSQL child gets the bundled native `bin` directory prepended to its own case-insensitive `PATH`; Fusion does not mutate the dashboard process environment.
- After readiness, an **owned** cluster that logs the complete `0xC0000142` backend exception plus PostgreSQL shutdown sequence gets one lifecycle-scoped restart on the same initialized data directory and port. Joiners are never restarted or stopped. A second incident, shutdown, or failed recovery is terminal and leaves the original data directory intact.

- The zero-config embedded PostgreSQL lifecycle uses mmap-backed primary shared memory to avoid exhausted SysV shared-memory IDs on constrained hosts.
- The supported, tested constrained-host floor is **64MB `/dev/shm`**. Both `fn serve` and boot smoke inherit this lifecycle default; an explicit later PostgreSQL `-c shared_memory_type=…` flag remains an operator override.

### One owner per embedded cluster, and the stop mode it may use (RUFU-929)

An embedded cluster is one operating-system process shared by every Fusion process that can reach its data
directory, so "which process is allowed to stop it?" is a question with a right answer and a wrong one. The
wrong answer used to be `ownsProcess` — a boolean recording which process spawned the postmaster — and it
caused a 4 h 28 m total blackout: see
[An exiting process stopped an embedded cluster a live process still held](./solutions/reliability/embedded-postgres-shared-cluster-smart-shutdown-wedge.md).
The shipped rule is evidence-based instead.

- **The stop decision is one pure function over two measurements** — who holds the durable per-data-directory
  claim, and how many live client backends PostgreSQL reports right now (`pg_stat_activity`, counted
  cluster-wide across every database, excluding the probing session and every other process's probe).
  When the evidence is missing, stale, or inconclusive, the answer is **issue no signal and leave the cluster
  running**, plus one log line naming a fixed reason code. Guessing in the direction of a signal is what is
  no longer possible.
- **`ownsProcess` survives as a necessary condition and is no longer a sufficient one.** A process that did
  spawn the postmaster still may not signal it while another live process has clients attached; it detaches
  and leaves the cluster running instead.
- **The stop that is allowed is fast, never smart.** Fast shutdown (SIGTERM) terminates client connections
  rather than waiting for them to leave on their own. Smart shutdown (SIGINT), which is what the embedded
  library issued by default, waits for every client — forever, when those clients belong to a surviving
  process. Smart mode is not offered by any code path, and it is asserted never to be delivered.
- **One environment value pins the mode: `FUSION_EMBEDDED_PG_STOP_MODE`.**
  | Value | Behavior |
  | --- | --- |
  | `auto` (default) | The client census decides: fast stop when this process holds the claim and no foreign client is attached, otherwise no signal. |
  | `never` | Never signal. The in-process equivalent of pointing Fusion at an external database container. |
  | `fast` | Always stop in fast mode when the ownership and client evidence allows it (the `auto` allowed-branch mode). |
  | `immediate` | SIGQUIT. A **dirty** shutdown that leaves the cluster to crash-recover its WAL on next start. Operator-selected only, never chosen automatically, and specifically never chosen because a stop is taking long. |
  An unrecognized value falls back to `auto` and says so in the log — a typo must not buy a dirty shutdown, and must not silently re-enable the outage.
- **A stop that does not land is reported, not escalated.** If the postmaster is still alive when the wait
  bound expires, Fusion sends no second signal: an unresponsive cluster under fast shutdown is a cluster with
  something still using it, which is the reason not to signal it harder.
- **The claim lives beside the data directory, never inside it**, so PostgreSQL's own lock reclaim and
  `isDataDirInitialized()` keep seeing an untouched `PGDATA`. It records the holder pid, the postmaster pid,
  the port, the postmaster generation (pid + its own start time), and a per-instance token that fences
  release: an exiting process can never delete a claim a newer boot wrote. The last delivered stop is recorded
  in a companion per-directory file so "which mode killed my database?" stays answerable after that process is gone.
- **Start and physical stop are serialized per data directory.** A second start or stop cannot interleave with
  the first, and a run that discovers it lost the claim joins the existing cluster instead of stopping the
  winner. This is what removes the observed `ready → shutting down → ready` flap inside a single boot, whose
  authors were the transient capacity probes that boot a store and shut it down a few hundred ms later.
- **The crash/kill path never immortalizes a dead pid.** A claim whose recorded holder is *provably* dead
  (signal-0 probe: `ESRCH` = dead, `EPERM` = alive-but-foreign, anything else = unknown and therefore not
  dead) is reclaimed by the next boot, which then **joins the postmaster that is still running rather than
  starting a second one**. A claim that cannot be released is reclaimed later from the proven death of its
  recorded pid; nothing is deleted to force it.
- **External mode (`DATABASE_URL` set) performs no claim, no census, and no signal.** A foreign server's
  postmaster is never Fusion's to stop, and the container workaround operators applied to escape this outage
  keeps working unchanged.
- **An inconclusive census never licenses a stop.** `cluster-unreachable` is the one refusal code's opposite —
  the state in which an absent read *does* authorise a stop — so it is reserved for a definitive socket-level
  non-existence: `ECONNREFUSED`, or a unix-socket file that is not there. A connect timeout, a reset
  mid-flight, a permission denial, or a routing refusal means only "this probe got no answer", which on an
  overloaded host is what a cluster with live backends looks like from outside; it reports `census-unavailable`
  and issues no signal. The cluster stays running, and the next boot either joins it or reclaims the dead
  holder's claim. The single exception is a rollback of the start this same call performed (reason
  `own-start-rollback`), which is entitled by that intent alone and not by any other evidence — no other
  situation, including an ordinary shutdown of a cluster this process spawned, may stop on an inconclusive
  census.
- Every refusal is announced in one log line and recorded as the run-audit event
  [`postgres:cluster-stop-declined`](./run-audit.md), whose `reason` is the fixed vocabulary below.

Refusal and outcome reason codes an operator will see
(`embedded postgres: not stopping the cluster (<reason>)`):
`mode-never`, `not-process-owner`, `claim-absent`, `claim-unparseable`, `claim-held-by-live-foreign`,
`claim-held-by-dead-foreign`, `cluster-shutting-down`, `cluster-starting-up`, `census-unavailable`,
`peer-census-live`, `foreign-client-backends-live`, `no-live-client-backends`, `cluster-unreachable`,
`own-start-rollback`, `mode-immediate`.

## Schema migration direction and drift repair (RUFU-821)

- `public.fusion_schema_migrations` is forward-only bookkeeping: each row records a numbered migration that has run, and every build ships the highest slot it contains as `SCHEMA_BASELINE_VERSION`. Fusion never applies a migration backwards, and the table is written only by the applier plus the `CREATE TABLE IF NOT EXISTS` the marker reader needs.
- **Database behind the build self-heals.** A store boot applies pending migrations automatically, so an install that has not been started in weeks migrates its own data on the next open and logs nothing alarming.
- **Database ahead of the build never self-heals**, and that is arithmetic rather than policy: the migration that would bring the data into agreement exists only in a newer build. Such a boot therefore continues **warn-only** — this product line is deliberately feature-reduced and routinely opens databases carrying slots it will never implement — with one greppable `[stale-binary-schema]` line addressed to the operator. Unknown tables and columns are ignored rather than written to, and no card failure or retry can change the state.
- `fn db schema` is the sanctioned read of that state and the only surface that names the repair: it prints the build's ceiling, the database's marker, the direction, the gap in migration slots, the markers this build never saw, the detected install method, one repair command for that method, and the fixed prohibitions. It is read-only — one throwaway connection, one marker read, no store boot, no embedded postmaster start, and nothing executed — which is why it keeps answering when starting Fusion is the failure. Exit codes are the verdict: `0` aligned or behind, `2` database ahead, `1` unreadable.
- The repair replaces the **program**, so it is never automatic: `fn update` cannot replace the file it is running from, and a diagnostic that ran its own installer would be an unattended global install. The operator runs the printed command and restarts Fusion.
- Hand-patching is never the repair, in either direction. Editing, inserting, or deleting `fusion_schema_migrations` rows, hand-written patch SQL, or a down-migration converts a survivable warning into corrupted history: a false marker makes a later legitimate upgrade skip the schema it was waiting for. `fn db schema` prints these prohibitions in every state, and its tests assert no repair command it emits could write that table.
- One module owns both halves. `classifySchemaDrift()` and `planSchemaRepair()` in `packages/core/src/config/schema-repair.ts` are the single authority the store-boot guard, `fn db schema`, the dashboard update refusal, and the CLI update hint all read, so no surface can recommend a repair another forbids. See the [schema drift repair runbook](./solutions/database-issues/schema-drift-repair-runbook.md) for the per-install-method procedure — the docs, not the command, are the channel that reaches a build too old to contain it.

## Task-ID allocator authority and compatibility

- `distributed_task_id_state` is the authoritative local task-ID allocator state. `nextSequence` is the active high-water mark used for local ID reservations.
- `distributed_task_id_reservations` tracks reserve/commit/abort lifecycle entries. Aborted/expired reservations are burned and never reissued. Create-class writes commit the reservation in the same PostgreSQL transaction as the `tasks` row insert, then roll back the row/partial directory and move the reservation to aborted if post-insert `task.json`/`PROMPT.md` materialization or create validation fails.
- `config.nextId` is retained only as a deprecated legacy compatibility field and optional one-time seed source. Fusion still reads it during reconciliation, but runtime task creation and settings writes no longer mutate it.
- Startup/store-open allocator reconciliation bumps each active prefix sequence to `max(current nextSequence, max(tasks suffix)+1, max(archivedTasks suffix)+1, max(reservation sequence)+1)` so stale allocator rows self-heal before local task creation resumes.
- Create-class task persistence is intentionally non-destructive: new tasks use plain `INSERT` semantics, while upserts remain update-only. If counters drift and a reserved ID still collides, the create fails and the existing PostgreSQL row / task directory stays intact. A `committed` distributed reservation is valid only with a matching durable task row/directory; failed creates burn the reservation as `aborted` instead of leaving a committed-reservation-without-task phantom.

## Durable symbol locks (FN-8305)

- `project.symbol_locks` is the project-scoped, lease-based admission seam for later mission-lineage scheduling. Its composite `(project_id, symbol_key)` identity permits only one current lock row per normalized symbol in a project; ownership records task ID plus optional mission, feature, lineage, node, and agent IDs.
- Lock acquire is all-or-nothing over normalized keys. Held unexpired rows owned by another task return their owner as a conflict, while expired/released rows may be reclaimed. Renewal and release are owner-scoped and release is idempotent.
- The `0000_initial.sql` baseline defines the table and indexes only. The later `0025_symbol_locks.sql` migration enables and forces RLS, creates `fusion_project_isolation`, and attaches `fusion_assign_project_id` after `0006_project_ownership.sql` creates that function/policy machinery. Both fresh full-applier and upgrade paths therefore end with the same project-isolation contract.
- `project.agent_ratings` is project-owned with composite `(project_id, id)` identity, allowing the same rating id in separate projects without cross-project reads or deletes. The dynamic `0006_project_ownership.sql` migration reconciles the physical table; `0055_fn_8988_agent_ratings_project_partition.sql` repeats that guarantee idempotently for historical drift. Bound `addRating`, `getRatings`, and `deleteRating` apply the project ownership partition, while unbound compatibility layers retain trigger-stamped writes and unscoped reads/deletes.
- FN-8997 audited `workflow_steps`, `chat_room_members`, and `chat_room_messages`: their Drizzle declarations now model 0006's `project_id` and composite keys, and bound workflow/chat helpers scope reads and mutations on that partition. Chat isolation requires both membership/message predicates **and** the parent `chat_rooms.project_id` predicate; either leg alone can resolve a foreign row when room IDs collide. `plugins` remains an intentionally unmodeled compatibility table because it has no runtime Drizzle path. Migration `0056_fn_8997_project_ownership_declaration_drift.sql` is idempotent and adds only partition-prefixed predicate indexes; it does not rewrite healthy 0006 ownership columns or keys.
- FN-9004 reconciles the post-0006 `project.github_check_states` ownership default. Migration `0057_fn_9004_project_ownership_default_reconciliation.sql` idempotently restores the `0006` GUC/legacy-fallback default without rewriting rows, keys, RLS, or triggers; the `config`, `automations`, `deployments`, and `incidents` Drizzle declarations now also model their catalog-proven project-leading keys.
- `project.workflows` has project-local `(project_id, id)` identity. Bound definition reads, updates, deletes, companion workflow settings/prompt-override deletes, and analytics name prefetches use `projectScopeFor`; blank/unbound layers deliberately retain cross-project compatibility reads. The per-project workflow-id counter intentionally scans occupancy across every partition before allocation, because burning a colliding ID is safer than reusing a legacy or stale-counter ID held elsewhere.
- FN-9002 makes the `0006_project_ownership.sql` partition expressible for `artifacts`, `secrets`, `branch_groups`, `plugin_activations`, `chat_messages`, `run_audit_events`, `verification_cache`, and `approval_requests`: each declaration retains the database default and models its project-leading identity (plus the artifacts task FK and secrets/branch-name unique keys).
- FN-9000 scopes every load-bearing runtime Drizzle read, update, and delete for those eight tables with the bound `projectId`; blank/unbound layers intentionally retain cross-project compatibility reads. Chat message operations scope both `chat_messages` and their parent `chat_sessions` row. The `central.secrets_global` dispatch remains global, while `project.plugins` has no runtime Drizzle path and pre-cutover SQLite compatibility paths remain unchanged. Verification-cache entries now remain inside their owning project rather than being shared across projects.
- Startup and Batch 1 self-healing expire locks when their lease elapsed or the owner task is terminal/missing. They never move a task or alter scheduler, worktree, semaphore, or verification state. Run-audit events are `symbol-lock:acquired`, `symbol-lock:acquire-conflict`, `symbol-lock:renewed`, `symbol-lock:released`, `symbol-lock:reconcile-stale`, and deduplicated `symbol-lock:reconcile-stale-no-action`; metadata uses only counts/outcomes and normalized opaque keys.
- FN-8405 adds `Task.declaredSymbols` as the durable, normalized task declaration source. `## Declared Symbols` in PROMPT.md is parsed only on create/update writes: an absent key may hydrate from the prompt, while a present `undefined`, `null` (update), or `[]` clears and suppresses hydration; a non-empty explicit array wins. Store resolution (`resolveTaskSymbols` and `resolveTaskSymbolsForWorkItem({ taskId })`) reads only the durable field, and slim projections plus legacy archive snapshots retain it during reintegration. Scheduler admission remains a separate FN-8306 consumer; File Scope is never treated as a symbol source.

## Legacy archive snapshot authority

PostgreSQL `project.tasks` is the sole live authority. `archive.archived_tasks.task_json` is a temporary compatibility/recovery snapshot: reintegration reads it under the project/task advisory transaction, writes or revives the project-scoped live row, and deletes the cold snapshot only after the live write succeeds.

The merge is non-destructive. Present live values—including `0`, `false`, and empty arrays—win; cold values fill only fields whose live representation is absent. Historical timing, token usage, review/merge evidence, and modified-file provenance are recoverable when present. Worktrees, workspace leases/checkouts, active sessions, status/blocker/pause state, and active runtime errors are never restored from cold history. If neither PostgreSQL, a retained authoritative task artifact, nor durable task-to-commit evidence proves a value, repair tooling reports it as unavailable instead of storing zero.

The operational `scripts/reconcile-archived-task-history.mjs` command boots the canonical PostgreSQL backend for an exact project root. It is dry-run by default and delegates `--apply` to TaskStore reconciliation plus commit-association evidence backfill; it never reads a retained SQLite database as runtime authority.

## Soft-deleted tasks (FN-5105)

### History ledger (FN-227)

`project.patchnode_entries` is a permanent, project-scoped, append-only delivery ledger. This storage identifier and `reconcilePatchnodeLedger` intentionally retain their stable names. It deliberately has no foreign key to `project.tasks`, no row-expiry job or size cap, and its feed query never joins or filters through task rows. Those deviations let captured labels and product summaries remain readable after a task is soft-deleted or removed from live task storage. The captured body is the plan's product summary (`## What This Delivers`, falling back to `## Before → After Transformation`), never `task.summary`.

Both completion writers insert the entry inside the same transaction that persists the completion-lane move. The occurrence key is that delivery's `columnMovedAt`: the next move overwrites this scalar, changes the lane, and permits later summary edits, so a post-commit or best-effort capture could become unrecoverable immediately. The transactional insert therefore fails the move when it cannot commit; retrying an uncommitted move is safer than silently losing shipped history.

Legacy archive snapshots may preserve deliveries that predate the live completion writer. `reconcilePatchnodeLedger` re-arms every 15 minutes to backfill current completion rows, latest-only legacy revert markers, and historical snapshots whose `preArchiveColumn` proves completion. It also runs two bounded, provenance-proved repair passes over EXISTING rows: the degenerate `title = task_id` label marker, and a body still equal to the live `tasks.summary`, which is the only available proof that it predates the plan-sourced description. It is a backlog convenience, not the live guarantee. A delivery completed and superseded before Patchnode existed left no reliable lane, occurrence, or point-in-time summary evidence and is intentionally not fabricated.

Delivery evidence itself is only ever inserted, never rewritten. The single exception is FN-444's bounded label-repair pass, reported as `labelsRepaired`. `Task.title` is optional and FN-391 removed every title backfill, so the pre-FN-444 capture builder wrote `title = task_id` for each titleless task and the History card showed the identifier twice. The repair pass selects only entries whose stored label is exactly their own task id, joins the still-live (not soft-deleted) task, and rewrites that label to the canonical projection (stored title, else the first 220 description characters exactly, else the id). It creates no entry, occurrence, lane, or date; it never rewrites a point-in-time summary, clearing `body` only when that field too was a copy of the identifier; it leaves entries whose task is gone untouched; and it is idempotent and bounded by the same page size and page cap as the other passes.

- User-initiated `TaskStore.deleteTask` is a **soft delete**: the task row stays in `tasks` and `deletedAt` is set.
- Active task readers (`getTask`, `listTasks`, search, dependency scans, scheduler/watcher reads, mission task aggregations) must filter with `deletedAt IS NULL`.
- Task archiving no longer exists as a live write path. Legacy cold-storage rows and `archive.db` files are migration inputs; store open reintegrates non-deleted historical tasks into their workflow Complete columns.
- ID reservation is unchanged: soft-deleted IDs remain reserved. `distributed-task-id` and `task-id-integrity` intentionally scan all task rows (including soft-deleted rows), and must not filter on `deletedAt`.
- Delete-caller attribution is a contract, not a courtesy. `TaskDeleteAuditContext.taskId` names the CALLER (the task whose agent asked for the delete) and is simultaneously the self-delete guard input — `auditContext.taskId === id` throws `TaskSelfDeleteError` before any mutation or audit in both the SQLite-shape and PostgreSQL guard paths — so it must never carry the target id. The chat lane's `createTaskDeleteTool` (`agentId: "chat"`) has exactly ONE sanctioned writer for the caller slot (RUFU-951): its optional `callerTaskId` factory option, which the chat host (`packages/dashboard/src/chat.ts`) fills only from the session's own bound task (`actionGateContext.taskId`). The declared `id` parameter is the delete TARGET and can never populate the caller slot; a caller equal to the target is forwarded and the STORE refuses (comparing inside the tool and dropping the equal id would launder the guard), while an unbound session omits the key entirely rather than passing `taskId: undefined`, so the persisted `task:deleted` metadata records `callerTaskId: null` — honest absence, and provably never the deleted card — and the operator receives the `agent-tool` mailbox notice. Both lanes declare `callerKind: "agent-tool"`. Omitting `callerKind` is not neutral: `buildDeleteCallerAuditFields` defaults it to `api-unattributed`, which reports "nothing claimed responsibility" for a delete an AI tool performed. Pinned by `packages/engine/src/__tests__/agent-tools-task-delete-caller-attribution.test.ts` (emitted shape and notice copy, caller-option forwarding, absent-key behavior) and `packages/engine/src/__tests__/agent-tools-task-delete-caller-attribution.pg.test.ts` (real-store delete, persisted `callerTaskId: null` for an unbound lane, a bound caller from a different card persisted as caller and never as target, and the caller-equals-target refusal leaving the card live with no delete audit). The chat host boundary is pinned by `packages/dashboard/src/__tests__/chat-toolset-permissions.test.ts` (bound-session caller forwarding; unbound session leaves the key absent).
- The legacy SQLite polling replica for cross-process task lifecycle observation no longer exists. PostgreSQL stores configured with an explicit durable consumer identity use the transactional outbox described in [PostgreSQL cross-process `task:deleted` observation](./solutions/architecture/postgres-cross-process-task-deleted-observation.md); stores without an identity remain observation-disabled. Observers must not recreate writer-owned delete run-audit or mailbox effects.

### Orphaned task-dir reconciliation (FN-6783)

- PostgreSQL-backed `TaskStore` instances reconcile `.fusion/tasks/{ID}/task.json` compatibility artifacts against the PostgreSQL `project.tasks` table on store open and during `SelfHealingManager` Batch 1 maintenance (`reconcile-orphaned-task-dirs`). This closes the visibility gap where a heartbeat-created task could exist on disk but be absent from `getTask`/`listTasks` and the dashboard board.
- The reconcile is non-destructive: when an ID already exists anywhere the create path would reserve it (active task row, soft-deleted row, historical table/archive DB, or tombstone), the scan skips the directory and never overwrites or resurrects that ID. Only a valid live `task.json` with no DB record anywhere is re-imported.
- Recovered rows preserve the on-disk task metadata, including `column`, `status`, dependencies, steps, and log, after the same defensive disk normalization used by task JSON fallback reads. Malformed or unparseable `task.json` files are skipped with a warning instead of failing store open or maintenance.
- Recovery is visible: each inserted orphan emits a store warning, a `task:reconcile-orphaned-task-dir` run-audit event, and a `task:created` lifecycle event so live boards can render the recovered card.
- On-disk retention matters for scan safety. `deleteTask()` leaves `.fusion/tasks/{ID}/task.json` and `agent-log.jsonl` on disk for forensics while marking the row `deletedAt`; the reconcile must skip those soft-deleted IDs. Legacy archive snapshots can also leave a `task.json` behind, so their reserved IDs remain guarded.

### task.json mirror authority (RUFU-997)

<!--
FNXC:MirrorAuthority 2026-12-12-19:10 (RUFU-997):
Measured incident: a one-shot CLI process with DATABASE_URL unset booted the per-user embedded
PostgreSQL, minted ids the production board already used (RUFU-928/RUFU-929), printed `Created …`
plus the production checkout's card path, and overwrote those ids' task.json mirrors with foreign
card bodies while the authoritative production rows stayed intact — the mirror-without-row shape
RUFU-283 reports. The operator's manual remediation was exactly a same-id overwrite of the poisoned
mirrors from the authoritative rows, which is why the core seam converges on a same-id disagreement
instead of refusing it.
-->

PostgreSQL is the sole authority; `.fusion/tasks/{ID}/task.json` is a compatibility mirror written by the store that owns the row it mirrors. The single rename funnel, `writeTaskJsonFileImpl` (the only `task.json` rename in `packages/core/src`, so one guard covers the CLI, engine, dashboard, merger, and agent-tool lanes), enforces two rules before the rename:

- **A foreign body is refused.** When the directory's card id (the directory's last path segment, derived the way `getTaskIdFromDir` does) parses and differs from the task being written, no card's body may be written into another card's folder: the existing mirror stays byte-identical and one warning carries the token `MIRROR-AUTHORITY-REFUSAL` (ids and directory only, never card bodies). A same-id write is never refused.
- **An id-matched disagreement is announced, then converged.** When the ids match but `createdAt` disagrees at whole-second granularity, one warning carries the token `MIRROR-AUTHORITY-DISAGREEMENT` and the mirror is rewritten from the authoritative row. This is deliberately not a refusal: the mirror is repaired best-effort after commit, and refusing would strand a poisoned mirror with no automated remedy while the row is correct — the operator's own recorded remediation of RUFU-928/RUFU-929 was precisely such an overwrite.

An absent mirror, a matching identity, and unparseable existing content all keep the write's existing behaviour. Cost: one extra read and parse per mirror write, beside the existing stringify, write, and rename.

Refusal by tree-versus-database mismatch lives one layer up, where the pairing is known: the CLI write gate refuses a card write against an embedded board when this checkout's newest card mirrors are unanimous-unknown to it (with the `FUSION_ALLOW_FOREIGN_BOARD_TREE=1` override; see [cli-reference.md](cli-reference.md) → Project routing visibility), and the card-minting commands refuse a freshly created card whose own mirror describes a different card — the id-collision report the RUFU-928/929 incident produced.

### Agent log storage + soft-delete visibility (FN-5143 / FN-5911)

- Agent logs are stored outside PostgreSQL. Each task appends newline-delimited JSON records to `<rootDir>/.fusion/tasks/{ID}/agent-log.jsonl`.
- Log reads never write into the polled card (RUFU-204). Before reading, `getAgentLogs`/`getAgentLogCount` flush the process-wide pending buffer, and that flush appends each buffered row only to **its own** card's `agent-log.jsonl` — correct attribution, and the reason a live card's log can grow while it is being polled. A card with no live session cannot be refreshed by being polled, so the newest timestamp in a card's log reflects that card's own activity — the property fleet liveness/stall checks rely on when comparing log freshness against the wall clock.
- An agent-log target id must be a single safe path segment: no `/` or `\`, not absolute, not `.`/`..`, no NUL or other control characters, and at most 255 characters. `assertAgentLogTaskId` refuses anything else **before** the log directory is resolved, on every lane (task-bound tool pre-check, the shared store read ops, and the dashboard log route's 400 mapping). This is path-safety, not the canonical `TASK_ID_PATTERN`: non-canonical ids that a real card directory can hold stay valid.
- Appends inspect the existing tail and insert a separator newline when its final line is unterminated. An interrupted write therefore costs at most its interrupted entry; later rows remain independently parseable and their stored `lineNo` and `agentLog:<taskId>:<lineNo>` source refs remain aligned with physical file lines. Reads retain corrupt historical lines as skipped data and report them once per read with a bounded summary.
- **The append path is bounded in bytes, not in file size (RUFU-208).** A durable JSONL line may exceed the tail window, so `appendAgentLogEntriesSync` never pays for the whole file to number its own rows: it reads a bounded 64 KiB trailing window plus a per-path authoritative **raw newline total** that is fenced on the file's `(dev, ino, size)` and re-seeded by streaming the pre-window prefix in 64 KiB chunks. That fence match is not a validity proof (a rewrite through the same inode at the same byte size would satisfy it); it is the cheap guard that lets a resident total be trusted, and an external writer is covered by re-derivation rather than invariance. Consequences an integrator can rely on: at most one whole-file pass remains per process per file (the first append, or the first append after `pruneAgentLogFiles` or a raw bypassing writer changes the file's facts), every later append reads no more than the window, and residency is bounded so a long-lived server cannot grow it with the number of task directories it has touched; an evicted path costs one recompute and no numbering change.
- **A newline count is not a line count (RUFU-208).** `lineCount` is the raw newline total when the file ends with a newline and that total **plus one** when it does not (the case that also covers a truncated tail with no newline at all), and an empty file numbers at line one. `size === 0 ? 0 : newlineCount + (endsWithNewline ? 0 : 1)` exists in exactly one function, used identically by the window path, the cold recompute, and the post-append advance; the advance moves the raw newline total and the exact UTF-8 byte length of what was written, never a line count. That derivation, the separator newline, and the numbering return are **one unsplit decision**: a reader may not normalize a missing trailing newline and re-add it in a later step, and may not renumber or re-wrap rows. Pinned by `packages/core/src/__tests__/agent-log-file-store.tail-window.test.ts`, which asserts bytes-read-per-append and `lineNo`/`sourceRef` on the same calls so a wrong advance cannot hide behind a silent recompute.
- What RUFU-208 did **not** change: reads (`readAllAgentLogEntries`) and retention rewrites (`pruneAgentLogFiles`) still read whole content, so they stay the remaining whole-file costs; the append remains non-atomic, so a process dying mid-write can still leave a truncated final line, and that truncated tail stays unnumbered, unpruned, and unreadable as an entry, exactly as before.
- **A tool payload is never cut on its way into a row (RUFU-340).** A `detail` longer than the inline bound (`AGENT_LOG_TOOL_DETAIL_LIMIT`, 4 096 UTF-16 code units) is written **out-of-line** into a content-addressed spill pool and the row carries a pointer instead of a slice: `detail` holds the exact first 4 096 characters (no sentence, no marker, no placeholder), and `detailSpill` records `{ body, digest, chars, bytes }` — absolute body path, lowercase hex SHA-256 of the stored bytes, and the whole payload's character and UTF-8 byte counts (so `bytes > chars` is normal for accented prose, not corruption). Pool layout is `<rootDir>/.fusion/agent-log-detail-spill/task/<taskId>/<digest>.txt` for task logs and `…/run/<agentId>/<runId>/<digest>.txt` for run logs; **pointer ownership is per sink**, so a task row can never point at a run body or the reverse, and a pointer naming another producer directory is dropped with a warning rather than honoured. Publication is atomic (unique `.partial` then `rename`), so a file at the digest name always holds complete bytes. Redaction runs inside this one seam, which is what makes the prefix, the body, the byte count, and the digest describe the same bytes. `text` rows are unchanged: they keep their own 64 KiB guard on the run-log lane (below) and are never spilled. Readers (`readAgentLogEntries`, `getAgentLogs*`, `getRunLogs`) resolve the body and strip `detailSpill`, resolving **after** pagination so a bounded page opens only the bodies of the rows it returns; the count path (`getAgentLogCount`) deliberately does not resolve. Pinned by `packages/core/src/__tests__/agent-log-detail-spill.test.ts`, `agent-log-spill-carrier-census.test.ts`, `agent-store-run-log-detail-spill.test.ts`, and `packages/engine/src/__tests__/agent-log-detail-spill-read-surfaces.test.ts`.
- **Spill reclamation is pool-driven and fails closed (RUFU-340).** `pruneAgentLogFiles` sweeps the pool after it rewrites JSONL rows: it enumerates producer directories, derives each one's referencing log by path arithmetic (no reverse index), and deletes a body only when that log was read in this pass and did not name it. A directory whose mtime is younger than the retention window is skipped unseen — one referrer read per aged directory, never one per body — and an unreadable referrer or directory leaves every byte standing. Two further bounds are per FILE, because the pool is shared across processes: only a body whose **own** mtime is past the horizon is a candidate (the directory stamp is captured before the loop runs, and the engine or pi-CLI can be publishing into an old directory while the dashboard sweeps it), and membership in the reference set is tested on the **digest** the file is named for, never on a path string — a symlinked or differently spelled project root makes two `resolve()`d paths of one real directory, which would report every body as unreferenced. A missing referrer is the one readable verdict: a log that is gone references nothing, which is also what a prune that removed the file's last row produces. Aged `.partial` leftovers are collected, young ones are not, and a producer directory is removed once its last body goes. The public signature is unchanged; the result gains additive `spillDirsExamined`, `spillBodiesDeleted`, `spillBytesFreed`, and `spillDirsRemoved`. `scanTaskIds` scopes the task family only, since that is the family whose logs the caller scoped. Covered by `packages/core/src/__tests__/agent-log-detail-spill-ownership.test.ts`.
- **A persisted `text` row is byte-faithful to what the streaming lane handed the logger (RUFU-233).** The writer (`appendAgentLogEntriesSync`), the reader (`readAgentLogEntries`), and the operator-facing renderers (`buildTaskAgentLogReadText` / `renderAgentLogEntries`) may not add, drop, reorder, or re-case a character inside a row's `text`; each row is one whole `JSON.stringify` payload and each read is one `JSON.parse` per line, so no route splits or re-chunks a row's content. The only permitted reductions are documented and never reach into `text`: the whole-payload read budget (12 000 chars) and the `detail` preview (`AGENT_LOG_READ_DETAIL_PREVIEW_MAX`, lifted by `detail: "full"`). The read budget is a **view** bound and RUFU-340 made its shape honest in `detail: "full"`: it withholds whole rows first (and names how many), and only a payload larger than the entire budget is cut, in which case the notice states the withheld character count and that the stored row holds the payload complete. The one permitted difference between the provider's authoritative block text and the stored row is whitespace **insertion** by `normalizeStreamingDelta` — insertion only, never deletion. Consequently a forensics or liveness rule may compare an agent-log `text` row against expected prose byte-for-byte, and a hole inside a stored `text` row names the **capture seam** as its author, not the store. Pinned by `packages/engine/src/__tests__/agent-log-round-trip-fidelity.test.ts` over a real file boundary; see [the falsified append/persistence premise](solutions/logic-errors/agent-log-read-route-is-append-free.md).
- Tool arguments and successful `tool_result` detail persist by default through `persistAgentToolOutput`; failed `tool_error` detail always persists as diagnostic signal so task Activity transcripts can reveal the underlying failure. Set `persistAgentToolOutput: false` explicitly to retain the previous low-volume behavior. Every stored detail is redacted, and an oversized detail is stored out-of-line rather than shortened (see above) — a row's `detail` is bounded, the **payload** is not.
- The engine logger keeps exactly one producer-side size guard, and it is a **memory** guard: `TOOL_RESULT_MEMORY_CEILING` (262 144 code units) bounds what a structured-result preview may materialise before serialisation, so logging cannot build a multi-megabyte string twice. It is deliberately larger than the inline bound so ordinary overflow reaches the spill seam whole. Its structural placeholders (`[N more items truncated]`, `__truncatedKeys`, `[Circular]`) stay — they name the item/key/cycle caps, not a byte cut — but a byte-budget breach no longer writes any prose into `detail`: it is counted (`agentLogMemoryCeilingExceedances()` in `packages/engine/src/agents/agent-logger.ts`) and warned about once. A plain string result is passed through untouched even past the ceiling, because those bytes already exist and the seam can store them.
- Agent run-log JSONL runs the same spill seam at its **own** producer directory (`run/<agentId>/<runId>`), before its existing 64 KiB whole-entry guard on `text`. The durable run row and its live `run:log` event carry the identical normalized detail and pointer, so reload and streaming viewers reconcile without duplicates. Because each sink derives its own pointer from the same entry, the engine's task-log/run-log fan-out produces two bodies with one digest, each owned by the log that points at it.
- Agent-log JSONL rows may include optional numeric timing metadata: `timeToFirstTokenMs` on the first visible model-output row for a request, and `durationMs` on tool/request completion rows such as `tool_result` or `tool_error`. These fields are additive, non-sensitive millisecond values; legacy rows may omit them and readers must continue to treat omission as normal.
- **A row may name the session lane that wrote it (`lane`), and that field is not the row's `agent` (RUFU-215).** `lane` takes exactly the runtime session-purpose vocabulary — `executor | triage | reviewer | merger | heartbeat | validation` (`AgentLogLane` in `packages/core/src/types/task/task-log.ts`, compile-pinned to that set). `agent` records the **logger constructor's role**; a durable agent resolved with a task-lane role that is running a heartbeat poll appends rows whose `agent` names that role, so `agent` cannot answer "which session wrote this?". A heartbeat labels its own rows `heartbeat` at its two construction sites, and lane labeling is never derived from `agent.role` — the roles `engineer`, `scheduler`, and `custom` derive no lane and stay unattributed. Consequences every reader inherits:
  - **Attributed, not muted.** A heartbeat bound to a card keeps appending into that card's `agent-log.jsonl`; the lane makes the rows classifiable, and the card's log is still the complete record.
  - **`excludeLane` is an exclusion, applied before pagination and counting.** `getAgentLogs`, `getAgentLogCount`, and `getAgentLogsByTimeRange` accept `{ excludeLane }`; a page and its own `X-Total-Count`/`X-Has-More`/cursor arithmetic therefore describe one row set. Omitting it omits nothing, so contamination stays visible.
  - **An unattributed row is legacy behavior.** `agentLogRowCreditsForLane` / `agentLogRowCreditsTaskLane` (core) treat a row with no `lane` exactly as they did before attribution, so no historical card loses liveness, freshness, grouping, or a model marker. That fallback clause lives in `task-log.ts` alone; a reader that hand-rolls `entry.agent === "reviewer"` or `entry.lane === "heartbeat"` mis-scores every legacy row.
  - **Liveness reads rows, not the file clock.** `readLatestTaskLaneActivityMs` answers the newest **crediting row's** timestamp from a bounded tail, so an append that lands without a crediting row (a poll, or a buffer flush of one) no longer keeps a dead lane looking alive. The card's own `mtime` is not the answer.
  Pinned by `packages/core/src/__tests__/agent-log-lane-attribution.test.ts`, `agent-log-activity-tail.test.ts`, and `packages/engine/src/__tests__/agent-log-heartbeat-liveness-invariant.test.ts`; `packages/engine/src/__tests__/agent-log-lane-reader-ratchet.test.ts` requires every card-log read in engine/dashboard product code to name its row set or sit in a counted allow-list.
- `TaskStore.deleteTask` keeps that JSONL file on disk for forensics, but all live read APIs (`getAgentLogs*`, `getAgentLogCount`) gate on task liveness and return zero entries once `deletedAt` is set.
- Legacy archive snapshots may contain a capped agent-log copy sourced from JSONL; this is retained solely for migration and forensic reads.
- Retention is independent from PostgreSQL operational-log pruning. `settings.agentLogFileRetentionDays` controls age-based pruning of JSONL entries for soft-deleted and historical task data. Default: `0` (disabled).
- PostgreSQL operational-log pruning is controlled separately by `settings.operationalLogRetentionDays`. It prunes `activityLog`, `runAuditEvents`, `agentHeartbeats`, terminal `agentRuns` rows by `endedAt`, and `agentConfigRevisions` by `createdAt`.
- **`run_audit_events` retention is keyed on the project partition plus timestamp, not task membership (RUFU-576).** The prune deletes aged rows with `project_id = :project AND timestamp < :cutoff`, in bounded batches (`RUN_AUDIT_RETENTION_BATCH_MAX` rows per statement, at most `RUN_AUDIT_RETENTION_MAX_PASSES` passes per invocation, each statement counting through a `count(*)` wrapper that never materializes deleted rows). Task membership no longer participates: taskless rows (`task_id IS NULL` - chat, agent, memory, mission, comment-delivery, and self-healing-sweep events) and rows of hard-purged tasks are now pruned too. The previous task-membership rule spared 910,137 aged taskless rows forever (31 % of a measured 2.9M-row table), so the table grew without bound and every audit INSERT paid for the growth; the operator-visible consequence is that the table stops growing forever. `operationalLogRetentionDays = 0` still disables pruning entirely, the legacy / `__legacy_unscoped__` sentinel handling is unchanged, and the narrow RUFU-344 `store:open` exception is retired because the widened project-partition rule subsumes it. Every statement stays inside its project partition: another project's equally aged rows are never touched. Pinned by `packages/core/src/__tests__/postgres/operational-maintenance.pg.test.ts`.
- `project.agent_activity_events` is a separate 30-day, 50,000-row-per-project durable monitoring outbox. Its `agent_activity_event_seq` companion allocates transactional bigint cursors; `agent_activity_events` uses deterministic `(project_id, event_id)` uniqueness for replay-safe activity delivery.
- Safety invariants for operational pruning: in-flight `agentRuns` (`endedAt IS NULL`) are never deleted, and the most-recent `agentConfigRevisions` row per agent is always preserved even when older than the retention window.

### Completed-task pagination

- `TaskStore.listCompletedTasks({ limit, offset })` resolves all Complete columns for the selected workflows, then returns a project-scoped page plus an exact independent total.
- Pages are ordered by `columnMovedAt`, falling back to `updatedAt` and `createdAt`, descending with task ID as the deterministic tie-break. Adjacent pages therefore contain no duplicate IDs when the underlying snapshot is unchanged.
- `GET /tasks/done?limit=&offset=` validates the bounds and returns `{ tasks, total, hasMore }`; the default page size is 50.
- The dashboard loads the first Done page alongside active tasks and fetches later pages only through the explicit Show more action. The Done header displays the server total, not the number of currently loaded cards.

### Activity-log no-op `task:moved` cleanup (FN-5940)

- `TaskStore` now defends the invariant that `activityLog` never records a `task:moved` row when `metadata.from === metadata.to`.
- Defense is layered: the `task:moved` listener and source emitters skip same-column transitions before subscribers see them.
- Existing junk rows are removed by a one-time init migration guarded by `__meta.noOpTaskMovedActivityCleanupVersion = "1"`.
- The cleanup deletes only rows matching `type = 'task:moved'` where `json_extract(metadata, '$.from') = json_extract(metadata, '$.to')`; legitimate distinct-column moves are preserved.
- Historical migration note: the pre-cutover SQLite cleanup did **not** run `VACUUM` automatically. `fn db --vacuum` applies only while inspecting a retained legacy database and is not part of PostgreSQL operation.

### Dashboard delete-event handling (FN-5135)

- Dashboard clients treat any SSE payload with `deletedAt != null` (`task:created`, `task:updated`, `task:moved`, `task:merged`) as a delete-equivalent and remove/suppress that task locally.
- SSE slim serialization (`stripTaskListHeavyFields`) must preserve `deletedAt`; dropping it can resurrect soft-deleted cards on live boards.
- Client-side SWR cache hydration also filters `deletedAt` rows before normalization as defense-in-depth; REST slim `listTasks` remains server-filtered with `deletedAt IS NULL`.

### Lineage children (FN-5129)

- `deleteTask` enforces lineage integrity for `sourceParentTaskId` links.
- Default behavior: if a task still has **live lineage children** (`deletedAt IS NULL`) that reference it as parent, deletion throws `TaskHasLineageChildrenError`.
- Opt-in unlink behavior: pass `removeLineageReferences: true` to `deleteTask` to clear live children (`sourceParentTaskId = NULL`, `updatedAt` bumped, `task:updated` emitted) before removing the parent.
- Gate boundary: soft-deleted children do **not** block parent removal; only live children block.
- For forensic reads, soft-deleted parents remain accessible through `readTaskFromDb(id, { includeDeleted: true })`.
- Agent-facing tool layer: `fn_task_delete` accepts optional `removeLineageReferences` and forwards it to `store.deleteTask`. This clears incoming lineage-parent references (`sourceParentTaskId`) only after the normal `TaskHasLineageChildrenError` refusal.
- `fn_task_delete` also accepts `removeDependencyReferences`. Normal deletion intentionally refuses live dependents; only an explicit retry with `{ removeDependencyReferences: true }` delegates to `store.deleteTask` to atomically remove incoming dependency edges, clear matching blockers, and return affected dependents to planning. It does not hard-delete the prerequisite or require direct PostgreSQL or `task.json` edits.

### Documents under soft-deleted tasks (FN-5140, FX-005)

- Soft-deleting a task preserves its project-scoped `task_documents` and `task_document_revisions` rows; document storage is not hard-deleted as part of `TaskStore.deleteTask`.
- Editable registries remain live-only: `getAllDocuments`, `getTaskDocuments`, `GET /api/documents`, and `GET /api/tasks/:id/documents` hide rows whose parent is soft-deleted or still carries the historical archive sentinel.
- Direct named evidence reads include retained historical rows: `getTaskDocument` / `GET /api/tasks/:id/documents/:key` return the current document, and `getTaskDocumentRevisions` / `GET .../:key/revisions` return immutable history. Missing parents/keys remain `404` for current and `[]` for history; every predicate includes `project_id`.
- Ordinary writes remain forbidden: `upsertTaskDocument`, `deleteTaskDocument`, comments, artifacts, task moves/updates, and agent `fn_task_document_write` tools cannot mutate a soft-deleted or historical-sentinel parent. There is no archived-document publication route or tool.

### Conditional task-document writes

Current `TaskDocument` responses include `contentHash`, the SHA-256 digest of the exact UTF-8 content formatted as `sha256:<64 lowercase hex>`. Whitespace and line endings are significant; Fusion does not normalize either before hashing.

`TaskDocumentCreateInput`, `PUT /api/tasks/:id/documents/:key`, and the runtime document tools accept optional compare-and-swap expectations:

- omitted expectations preserve legacy unconditional writes;
- `expectedRevision: 0` requires the document not to exist;
- a positive `expectedRevision` requires an existing equal revision;
- `expectedContentHash` requires an existing document with an equal canonical hash;
- when both are present, both must match. Negative/fractional revisions and non-canonical hashes are validation errors.

The PostgreSQL writer locks the active `(project_id, task_id)` parent row before reading `(project_id, task_id, key)`. The comparison, exact prior-snapshot archive, and current-row replacement occur in one transaction. Thus concurrent creates or updates from the same baseline have exactly one conditional winner. A stale writer receives `TASK_DOCUMENT_PRECONDITION_FAILED` with safe identity, supplied expectations, and current revision/hash (or `null` for absence); it creates no revision, current mutation, task event, citation scan, or success response. Document content is never included in conflict details.

### PROMPT.md is the plan, and it is the only step authority (RUFU-536)

`<rootDir>/.fusion/tasks/{ID}/PROMPT.md` is the plan of record. `task.steps` is a derived projection of it, and both derivations read exactly one document:

- **One step source.** `parseStepHeadings` (`packages/core/src/tasks/step-parsers.ts`) parses the document with line endings normalized and the generated `## Original Description` region **masked**. Quoted operator text is therefore never board structure: an operator who pasted an older plan into their request does not get that plan's `### Step N:` headings scheduled. The write path resolves the same registry id (`PROMPT_STEP_PARSER_ID`, `"step-headings"`) that `parseStepsFromPrompt` resolves on the read side, so the board list and the durable document cannot disagree about what a step is.
- **Masked, not stripped, inside the matcher.** `matchStepHeadings` runs over the masked text but returns offsets valid against the caller's raw document, because `step-session-executor.ts`, `reviewer.ts`, and the spec-validation document reader slice the raw prompt with the indices they were handed. `maskGeneratedOriginalDescription` preserves the document's byte length; `stripGeneratedOriginalDescription` (used by the spec lock, which never reports offsets) does not, so the two are not interchangeable.
- **One duplicate-section authority.** `canonicalizePlan` (`packages/core/src/planner/spec-lock.ts`) owns section identity, aliasing (`## Non-Goals` beside `## Do NOT` is ONE section), and duplicate detection. `inspectPromptDocument` (`packages/core/src/tasks/prompt-document-integrity.ts`) is a report **over** it — never a second heading counter — and adds only what the lock deliberately never sees (fence/region geometry).
- **Publication validates and refuses; it never rewrites.** `updateTask({ prompt })` calls `assertPromptDocumentPublishable` in the pre-commit window, before the task row commits, before the task directory is created, and before `writePromptFileAtomic`. A refusal is a total no-op: the previous durable document, its step list, and its approval fingerprint stay byte-identical. Because the submitted string is what lands on disk, the contract stays `submitted == PROMPT.md == getTask().prompt == the plan mirror == the string the spec-lock evidence was hashed from` — which is why the gate validates rather than repairs: half-repaired bytes would break all four readers at once.
- **A resolved write is a proven write (RUFU-1180).** The row commit inside `atomicWriteTaskJsonWithAuditImpl` proves itself against PostgreSQL, never against the caller's in-memory snapshot: a partial `UPDATE` that returns zero rows raises even without a `persistFence` (the new `TaskRowPersistProofError`; the fenced case keeps its existing `TaskAtomicPersistGuardRefusedError`, and the new class deliberately does not extend it because the atomic retry wrapper swallows that one). When the changed-column set comes out empty, the "the row already agrees" claim is verified by rehydrating the freshly read in-transaction row through the real read path and re-serializing it through the descriptors, instead of being trusted. The consequence for callers: a task write that could not persist its row change cannot resolve, so `PATCH /api/tasks/:id` can never answer 200 while the row keeps old values — the response reports only a proven row change. The row commit and the `PROMPT.md` write are deliberately not reorderable (a transaction cannot roll back a file); the honest residue is a propagated failure, never a silent disagreement. See `docs/solutions/database-issues/prompt-composite-patch-answered-200-without-persisting-the-row.md`.
- **A prompt replacement re-derives the persisted step list** through `mergeReDerivedSteps` (`packages/core/src/tasks/step-rederivation.ts`): the document defines which steps exist and in what order, a step that survives by **name** keeps its own status (so re-publishing never resets execution progress), a step the new document no longer declares is dropped and named in a History line, and review remediation steps are kept untouched with their provenance — an edge the drop made unrepresentable is pruned and counted, because `updateStep` and the foreach scheduler validate the whole persisted array. A call that also passes an explicit `steps` array keeps that array: the graph's `parse-steps` node owns wholesale list replacement, and the two policies stay separate on purpose.
- **Hybrid storage still applies.** An empty `steps` array still means "not parsed yet" for rows written before derivation existed, and reads still re-derive in that case. What changed is that after a prompt publication an empty array is the document's own answer — it declares no step headings.
- **Writers that bypass the store gate are a registered classification, not a prose claim (RUFU-948).** Planning finalization writes `PROMPT.md` with a raw `writeFile` (it never goes through `updateTask`), so triage runs the same report on its own **post-hygiene** string via `validateGeneratedPrompt` and skips a rewrite that would violate it, reporting the failure as an ordinary deterministic spec failure that planning refusal recovery already owns. Every other write/delete surface that never passes `assertPromptDocumentPublishable` is registered in the repo-wide inventory ratchet (`packages/core/src/__tests__/prompt-writer-surface-inventory.test.ts`), which scans `packages/core/src`, `packages/engine/src`, and `packages/dashboard/src` and fails on an unregistered site, a drifted count, a stale row, or a class without an on-disk proof. Each registered class carries its own behavioral "cannot splice" assertion driven on the RUFU-519 fixture in `packages/core/src/__tests__/prompt-bypass-writer-splice-guard.test.ts` (core classes) and `packages/engine/src/__tests__/prompt-bypass-writer-splice-guard.test.ts` (engine classes). The `deletion` class is deliberately proof-exempt: deletion composes no bytes, so its ratchet obligation is registration of removal surfaces, not content proof. The one class the classification measured as a genuine splicer is the section injectors: a reviewer finding body carrying its own H2 heading rendered verbatim into the injected section and placed a second copy of a lockable heading outside the resolved region. Both injectors in `packages/engine/src/executor/workflow-step-failure-injection.ts` now validate the composed string through `inspectPromptDocument` and **withhold the write** on a blocking integrity issue, leaving the durable document byte-identical; an already-duplicated source is left unrepaired by them by design, because duplication repair stays the hygiene writer's job.
- **The heading vocabulary has two roles, one ordered source (RUFU-948).** `PROMPT_SECTION_VOCABULARY` (`packages/core/src/tasks/original-description-policy.ts`) is the single ordered list of known section headings, each entry carrying a `terminatesUnmarkedSection` role flag; `PREFERRED_SECTION_TERMINATORS` is derived from it by filter+map and stays byte-identical to the pre-split list. The pure predicates `isKnownPromptSectionHeadingIn` and `findPreferredSectionTerminatorOffsetIn` take the vocabulary explicitly, so a future role can be added without forking the list. Injector-owned headers (`## Review Advisory Notes`, `## Workflow Step Failure`, `## Workflow Revision Instructions`) belong to **neither** role: they are writer-owned sections, not plan structure, and counting them as section terminators would let an injected section truncate region resolution.

### Artifact registry (FN-6777)

- `artifacts` is the first-class PostgreSQL metadata registry for generated or uploaded task artifacts. Rows store ID, `type` (`document`, `image`, `video`, `audio`, or `other`), title/description, MIME type, size, author identity/type, optional task linkage, metadata JSON, textual `content`, a relative `uri`, and timestamps; binary bytes stay on disk.
- `TaskStore.registerArtifact()` writes task-scoped binary payloads under `<rootDir>/.fusion/tasks/{ID}/artifacts/` and task-less registry payloads under `<rootDir>/.fusion/artifacts/`, then records a relative `artifacts/<file>` URI in PostgreSQL. If the DB insert fails after a binary write, the store removes the orphaned file before surfacing the error.
- Image task attachments (`image/png`, `image/jpeg`, `image/gif`, `image/webp`) and video task attachments (`video/mp4`, `video/webm`, `video/quicktime`; 100MB cap vs 5MB for other attachments) are bridged into the artifact registry by `TaskStore.addAttachment()` as `image`/`video` rows with `metadata.source: "attachment"` and a relative `attachments/<file>` URI. This keeps one copy of the bytes under `<rootDir>/.fusion/tasks/{ID}/attachments/` while making the image discoverable through artifact list APIs and the Documents/Task Artifacts galleries. Non-image attachments remain attachment-only. Deleting an attachment also deletes its bridged artifact row before removing the attachment file so `/api/artifacts/:id/media` does not point at a deleted attachment.
- Inline text/document artifacts may store `content` directly in PostgreSQL and therefore have no media file. The dashboard media route streams `GET /api/artifacts/:id/media` from disk when `uri` is present, accepting task-scoped artifact URIs under `artifacts/` and bridged image-attachment URIs under `attachments/`, or returns inline `content` with the persisted MIME type when no `uri` exists.
- `getArtifact(id)` returns metadata by ID, `getArtifacts(taskId)` returns active-task artifacts newest-first, and `listArtifacts(...)` is the cross-agent query path with type/author/task/search filters and pagination. List reads hide artifacts whose parent task is soft-deleted while preserving task-less artifacts.
- `updateArtifact(id, { title?, description?, content? })` powers the dashboard Artifacts view's in-place doc editing (`GET`/`PATCH /api/artifacts/:id`). Content edits are only allowed on inline-content rows (no `uri`); binary-backed rows accept metadata edits only, soft-deleted and historical-sentinel task artifacts stay read-only, and successful updates emit `artifact:updated` for live gallery refresh.
- `fn_artifact_register` accepts a local file `path` (in addition to inline `content`/`dataBase64`): the tool reads the file (50 MB cap), infers the MIME type from the extension when omitted, signature-validates image payloads (PNG/JPEG/GIF/WebP magic bytes, SVG text sniff), video payloads (mp4/mov `ftyp` box, WebM EBML header), and PDF payloads (`%PDF-` prefix), and persists the bytes through `registerArtifact()`'s managed storage path so the registry row keeps a servable URI after worktrees are cleaned up. Executor-lane registrations resolve relative paths against the task worktree and default `taskId` to the executing task. Every `path` is containment-checked before stat/read: the realpath-canonicalized file (symlinks and `../` segments resolved) must remain inside the session's `baseDir` or the OS temp directory; relative paths require a configured `baseDir`, and lanes without one (dashboard chat, no-task heartbeats) accept only absolute paths under the OS temp directory. HTML mockups register as `type="document"` + `mimeType="text/html"` (via `content` or `path`) and render as live sandboxed previews in the Artifacts view.
- `GET /api/artifacts/:id/media` serves HTTP byte ranges (`Accept-Ranges: bytes`, 206 + `Content-Range` for single ranges, 416 for unsatisfiable ranges) so `<video>`/`<audio>` seeking works and Safari plays media at all.
- Task-linked artifact registration requires a live task. Soft-deleted, missing, or historical-sentinel parents are rejected.

### Artifact retraction (tombstone, never delete)

An artifact can be withdrawn without being destroyed. The `artifacts` table carries three additive columns - `retracted_at`, `retracted_by`, `retract_reason` (migration `0097`) - and a retract writes them and nothing else. The payload file, the row, and every foreign key stay exactly where they were, because an artifact may be the background evidence for a review or a merge decision and destroying it would destroy the audit trail along with the falsehood.

- `store.retractArtifact(id, { reason, actorId, actorType })` is the single seam. It owns the tombstone write, the `artifact:retracted` run-audit row, the History line on the card the artifact was attached to, and the `artifact:retracted` live-refresh event; `store.restoreArtifact` runs through the same seam with `action: "restore"`. The agent tool and the HTTP route both go through it and neither duplicates any of those four effects. It refuses a missing artifact, a blank reason, an actor-less call, and a retractor that is not the artifact's own author (unless the caller is an operator), and refuses to edit a retracted row - a tombstone is not editable.
- **Every read path hides a tombstone by default** and shows it only on an explicit `includeRetracted: true`: `listArtifacts`, the per-task artifact reads, `fn_artifact_list`, `GET /api/artifacts`, and the dashboard gallery. The hiding is not a UI filter, so a withdrawn artifact cannot be rediscovered by an ordinary browse from any surface.
- **Reads answer VOID rather than serving content.** `GET /api/artifacts/:id` returns the row with `content: null` and `retracted: true` - the tombstone and its reason come from one response, which is what a VOID tile needs - while `GET /api/artifacts/:id/media` answers `410 Gone` before touching disk. That media route is the load-bearing refusal: an `<img>`/`<video>` `src`, a plain `<a href>`, and a player's `Range` request all arrive without consulting any other surface, and `410` rather than `404` because the resource did exist and was deliberately withdrawn (it also tells a browser to stop revalidating it).
- **Attribution on the operator route is derived server-side.** `POST /api/artifacts/:id/retract` and `POST /api/artifacts/:id/restore` stamp `actorType: "user"` and a daemon-derived `dashboard-operator`; a name supplied in the body is recorded as advisory text only, because the dashboard's bearer token is one shared secret and cannot authenticate which human clicked. A body-supplied `actor` is never the authority on who retracted something.
- **A retract is not a lifecycle event.** It writes no column, status, pause, or gate verdict, and it must never move a card; the test suite enforces this with a tripwire store that throws on any task-mutating call made during a retraction request.
- **There is no agent-facing restore, and none is planned.** An agent able to undo its own retraction could repost a claim after its stated reason had been read, which is the laundering the tombstone exists to prevent. Restore is reachable by the operator route above only.
- Run-audit metadata for a retract is ids/counts/fixed enums only (`artifactId`, `taskId`, `actorType`, `retracted`). The mandatory reason - free text by design - lives on the registry row and on the card's History line, never in audit metadata.
- Retention follows the existing task lifecycle rather than a separate artifact policy: soft-deleted parent tasks keep artifact rows/files for forensics while normal live-reader APIs hide them. Task-less artifacts live under `<rootDir>/.fusion/artifacts/` and are not tied to task lifecycle cleanup.
- Worktree DB hydration copies task-scoped artifact metadata for the current task/dependency graph alongside task rows and `task_documents`. It intentionally does not copy binary payload files, and it intentionally excludes task-less registry artifacts because dependency hydration is scoped to the active task graph.
- **Cross-instance live refresh boundary (FN-8683/FN-8685).** A project can have more than one `TaskStore` instance open against the same PostgreSQL DB. A configured task-deletion consumer replays the durable outbox per identity; other lifecycle events and stores without an explicit identity remain process-local. The outbox is the only approved cross-process delivery path, not a revived `checkForChanges()` loop.
- **Task-deletion consumer storage.** `project.task_lifecycle_consumer_registrations` is the authoritative liveness set (`registered_at`, `last_seen_at`, `active`). Each `(project_id, consumer_id)` has a cursor/lease row containing its acknowledged sequence, retry backoff, fencing token, and expiry; durable receipts suppress already-committed redelivery. Dead letters are unique on `(project_id, consumer_id, event_id)`, so their insert, fenced cursor advance, retry reset, and `task-deleted-outbox:dead-letter` audit record commit as one transaction.
- **Task-deletion outbox retention.** `pruneTaskLifecycleEvents` is the only pruning seam, invoked by the engine self-healing maintenance sweep at most once per project every six hours with a 5,000-row budget. It deletes only 30-day-old rows acknowledged by every live registered consumer; an active registration without a cursor prevents pruning. Stale/inactive registrations do not pin retention. With zero live identities it age-prunes only rows older than 30 days, preserving within-bound restart catch-up; per-project prune failures are non-fatal and retry on the next sweep.

Agent-facing registration tools are documented in [Artifact registry tools](./agents.md#artifact-registry-tools), and the dashboard browsing surface is documented in [Artifacts View](./dashboard-guide.md#artifacts-view).

### Task-ID integrity detection

Fusion runs a read-only task-ID integrity detector at startup and on demand to surface allocator regressions before operators lose track of overwritten cards. A measurement that cannot finish — cancelled by the health session's statement cap, lock-blocked, or otherwise failed — raises `TaskIdIntegrityMeasurementError` instead of resolving an empty report: an unread database is never recorded as a clean one. The detector checks for:

- duplicate task IDs inside `tasks`
- task IDs that exist in both `tasks` and `archivedTasks`
- `distributed_task_id_state.nextSequence` values that point at or below an already-used numeric suffix
- committed reservation rows that still reference existing task IDs
- active task rows whose prefix falls outside the prefixes declared in `distributed_task_id_state`

<!--
FNXC:TaskIdIntegrityCanary 2026-10-18-23:59 (RUFU-333):
The synchronous store-path detector and the async PostgreSQL probe now share one fail-closed contract and
one error class. Documented here because the two halves used to disagree: the async probe raised, the sync
detector answered `status: "ok"`, and that answer was the bug, not a fallback.
-->

Both halves honour the same three outcomes, and a consumer must handle all three:

- **completed and clean** — `status: "ok"`, zero anomalies. Only a measurement that read everything it set out to read may say this, including a scan that legitimately found the tables absent: a successful probe that reports "no tables yet" is a completed measurement, not a failure.
- **completed and anomalous** — `status: "anomaly"` with the anomaly list.
- **not measured** — the measurement did not complete, so it publishes no verdict at all. The synchronous detector *raises* `TaskIdIntegrityMeasurementError`, which carries the driver's own reason as `cause`; the store seam that called it converts that into a cached `status: "error"` report naming the reason. A brand-new store that has not measured anything yet starts on the frozen `TASK_ID_INTEGRITY_NOT_MEASURED` sentinel (`error: "not measured"`) rather than on a healthy report.

`TaskIdIntegrityMeasurementError` is defined once, in `packages/core/src/tasks/task-id-integrity.ts`, and re-exported from `packages/core/src/postgres/async-task-id-integrity.ts` and both core barrels, so `instanceof` holds whichever import path a consumer took. A second definition of the same name would type-check and silently make every guard on the other arm false.

Where the verdict is combined — the store merges the open-time scan with the scan that ran before it — precedence is monotone: a real measurement failure outranks the never-measured sentinel, which outranks any completed scan. `ok` is only ever produced by completed scans, never by an absent, unreadable, or half-finished measurement. This is why an unusable database handle makes the canary loudly unmeasured instead of quietly healthy.

The latest report is exposed in two operator-facing places:

- `GET /api/health` returns a `taskIdIntegrity` object with `status`, `checkedAt`, `anomalies`, and a `recommendedAction` string. Anomalies or an integrity-query `error` degrade the top-level health status; missing PostgreSQL layers and connectivity failures also fail closed rather than reporting the backend-mode healthy sentinel.
- An unmeasured check reports itself as unmeasured, and as nothing else: `taskIdIntegrity.status: "error"` with a `failure` class of `unconfigured`, `unreachable`, or `incomplete`, plus — for `incomplete` — `database.probeMiss` carrying the stage, the reason, and the `elapsedMs`/`budgetMs` numbers that show the miss. `corruptionDetected` reports findings, so a stage that could not be measured publishes `false` beside its own miss record (RUFU-1370). The loud classes are unchanged: a refused connection, a database not accepting connections, or a missing health layer still publishes `corruptionDetected: true`, because those were measured. Before this correction the gate published `corruptionDetected: true` beside ANY blocking error, so a 566 ms overshoot of a probe budget read as corruption over a database with zero anomalies.
- The dashboard renders a non-dismissible task-ID integrity banner for anomalous reports so the operator sees the issue in the same session. An unmeasured report renders its own warning ("Task ID integrity could not be measured") rather than silence or an anomaly headline, and its body names the connectivity truth for its own `failure` class: only `incomplete` may say Fusion reached PostgreSQL, `unreachable` says Fusion could not reach it, and `unconfigured` says no health layer exists to probe. The banner cluster shows exactly one banner per failure: an integrity-only timeout suppresses the generic database banner, while a connectivity or configuration failure keeps it.

### Operator playbook

When the detector reports an anomaly:

1. Pause task delegation and avoid creating new tasks until the state is understood.
2. Inspect the affected task IDs in the dashboard/database and confirm whether any live task content or archived records mismatched their IDs.
3. If the historical allocator audit script is available in your checkout, run it before resuming normal task creation.

### Detecting historical task-ID overwrites

If allocator state drifted before the current guards landed, historical task records may still contain overwrite evidence. Run the audit script from the project root:

```bash
node scripts/audit-task-id-collisions.mjs [--project-root /path/to/project]
```

The script checks for:
- `task.json.history` timestamps older than the active DB row's `createdAt`
- task-title mismatches between PostgreSQL and the first `#` heading in `PROMPT.md`
- task-title mismatches against the latest `Fusion-Task-Id` commit subject on `main`
- active tasks that share an ID with an `archivedTasks` row

Treat flagged candidates as recovery leads, not automatic truth: review the surviving task files, logs, and commit history, then file a follow-up recovery task for any confirmed overwrite.

### Reconciling stale task title/description vs canonical PROMPT.md

Use the one-shot reconciliation script only when the surviving evidence agrees on a single canonical task identity and the ambiguity is limited to stale metadata fields on that same task row:

```bash
node scripts/reconcile-fn-3909-identity.mjs [--project-root /path/to/project] [--apply]
```

The script is intentionally narrow and idempotent:
- dry-run is the default and prints the before/after title + description diff without mutating anything
- `--apply` only updates task `FN-3909` through `TaskStore.updateTask(...)` and appends an audit log entry referencing `FN-4194`
- the script refuses to run if `PROMPT.md` no longer matches the expected canonical heading, if the stale heartbeat-scope row contents are not present, or if the row is already canonical without the reconciliation marker

Use this path for the confirmed FN-3909 mismatch (canonical UI-fix prompt/merge history, stale heartbeat-scope title/description). Do **not** use it for allocator-collision or overwrite incidents that may involve multiple tasks or conflicting survivors; run `scripts/audit-task-id-collisions.mjs` first and treat those cases as recovery/postmortem work instead of automatic metadata repair.

### Forensic / historical-task reconciliation: where to read from

For any audit/forensic/reconciliation task that targets another task ID (for example FN-4194 reconciling FN-3909), source-of-truth locations are always at the project root:

- On-disk task artifacts: `<rootDir>/.fusion/tasks/{ID}/` (`task.json`, `PROMPT.md`, `attachments/`, agent logs)
- Task database row: PostgreSQL `project.tasks` scoped by the project's `.fusion/project.json` identity

Important execution nuance:

- `.fusion/` is gitignored, so worktrees branched from `main` do not contain other tasks' artifact directories or the live DB file.
- The running worktree's own `.fusion/` (when present) is scratch/session state for the running task only; do not treat it as authoritative evidence for historical tasks.
- Triage spec writers inject this guidance via `TRIAGE_SYSTEM_PROMPT` and `FAST_TRIAGE_SYSTEM_PROMPT` in `packages/engine/src/triage.ts`.
- Executor-side path normalization remains consistent with this rule through `scopePromptToWorktree` in `packages/engine/src/step-session-executor.ts`, which rewrites accidental worktree-local `.fusion` references back to project-root `.fusion` paths.

## Executor snapshot vs landed diff (FN-4646)

- `task.modifiedFiles` stores the executor's last captured worktree snapshot. During in-progress/in-review this is the primary fallback and may include files later reverted before merge or changed by verification rebuilds.
- `task.mergeDetails.landedFiles` stores the authoritative landed file list on the merge target:
  - squash path: `git show --name-only --format= <commitSha>`
  - rebase/cherry-pick path: union of files from task-attributable commits returned by `filterFilesToOwnTaskCommits` (`landedFilesAttributionRestricted: true`)
  - attribution fallback path: if commit attribution fails, merger falls back to `git diff --name-only <rebaseBaseSha>..<commitSha>` and sets `landedFilesCaptureFallback: "attribution-failed"`
- `mergeDetails.noOpVerifiedShortCircuit` marks rebase captures where zero commits are attributable to the task (`landedFiles: []`, stats zero); this indicates the branch's work was already on main.
- After merge (and during self-healing reconciliation), Fusion updates `task.modifiedFiles` to match `landedFiles` when the landed set is available and non-empty.
- Consumer guidance:
  - done tasks: prefer `mergeDetails.landedFiles`
  - in-progress/in-review (or legacy pre-FN-4646 tasks): fall back to `task.modifiedFiles`

## Legacy SQLite FTS5 task-index maintenance (historical, FN-5943 / FN-5976)

This section records the pre-PostgreSQL design for migration archaeology. It is not an active runtime architecture or recommendation.

- Live task search uses the `tasks_fts` external-content FTS5 table in `fusion.db`; the archive log uses a separate `archived_tasks_fts` table in `archive.db`.
- `tasks_fts_au` is value-aware and column-scoped. Hot task mutations (`atomicWriteTaskJson` / `atomicWriteTaskJsonWithAudit`) now diff the current row against the incoming task and issue `UPDATE tasks SET <changed cols>, updatedAt = ? WHERE id = ?` instead of rewriting the full task row. Non-text churn (status, steps, leases, scheduler stamps) therefore skips the FTS trigger entirely because those UPDATEs omit the indexed text columns.
- Full-row task persistence is still intentional for create/restore/replication-class paths: `insertTask` / `atomicCreateTaskJson` remain plain `INSERT`, and direct replication-style upserts (`upsertTaskWithFtsRecovery`, for example task-metadata snapshot application) still use the generated full-row `INSERT ... ON CONFLICT DO UPDATE` form.
- After a partial SQLite update, Fusion rewrites compatibility `task.json` from a fresh DB read so the disk mirror stays byte-aligned with the authoritative row even on narrow SQL patches.
- Checkout lease renewal has its own targeted path (`renewCheckoutLease`), updating only `checkoutRunId`, `checkoutLeaseRenewedAt`, and `updatedAt` instead of routing through the broad `updateTask(...)` mutator.
- Both `Database.getFtsIndexBytes()` and `ArchiveDatabase.getFtsIndexBytes()` measure index size via `SELECT SUM(LENGTH(block)) FROM <fts>_data`. Fusion intentionally does **not** rely on `dbstat`, because node:sqlite builds do not guarantee `SQLITE_ENABLE_DBSTAT_VTAB`.
- `SelfHealingManager` Batch 1 runs one `fts-maintenance` step with per-index `fts5Available` guards:
  - `tasks_fts`: every maintenance tick runs incremental `merge`, every 4th tick escalates to `optimize`, and an immediate full `rebuild` fires when the index exceeds either `32 MiB` absolute or `1 MiB × live task count`.
  - `archived_tasks_fts`: because the archive DB is mostly append-only, maintenance runs less often — incremental `merge` every 8th tick, `optimize` every 24th tick, and a full `rebuild` only when the index exceeds either `64 MiB` absolute or `512 KiB × archived row count`.
- Each maintenance pass emits run-audit telemetry with `mutationType: "task:fts-maintenance"`; the live index uses `target: "tasks_fts"`, the archive index uses `target: "archived_tasks_fts"`, and metadata includes the before/after byte counts plus row-count/threshold details for that target.
- `rebuildFts5Index()` and migration 103 also set conservative FTS5 merge policy (`automerge=8`, `crisismerge=16`) so legitimate text edits merge segments sooner without forcing the heaviest optimize path on every write.

### Attached live-FTS DB investigation (FN-5976)

- Recommendation: **defer** moving `tasks_fts*` into a dedicated attached SQLite file.
- The key blocker is architectural, not syntactic:
  - SQLite FTS5 external-content tables require the content table to live in the **same database** (`https://www.sqlite.org/fts5.html`, §4.4.3).
  - SQLite non-TEMP triggers may only query/modify tables in the **same database** as the trigger target (`https://www.sqlite.org/lang_createtrigger.html`, §2.1).
  - So relocating `tasks_fts*` while `tasks` stays in `fusion.db` is **not** a simple shadow-table split. It forces a move away from external-content FTS to a **contentless/standalone** FTS table with manual population and sync.
- Current code paths that would have to change for such a redesign:
  - `packages/core/src/db.ts` — FTS table definition, trigger model, `rebuildFts5Index()`, integrity/maintenance hooks
  - `packages/core/src/store.ts` — `searchTasks()` join shape and FTS corruption-recovery wrappers
  - potentially backup/checkpoint handling for a second live writable DB file
- The existing `archive.db` setup is only a partial precedent: `archived_tasks_fts` lives in a separate file from `fusion.db`, but it still lives in the **same file** as its own content table (`archived_tasks`). It does **not** demonstrate cross-database external-content FTS.
- `DatabaseSync` can execute `ATTACH DATABASE` because the adapter exposes raw SQLite `exec()` / `prepare()`, and an empirical `node:sqlite` probe confirmed that an attached contentless FTS table can participate in a cross-db `JOIN` + `MATCH` query. But that only proves query feasibility after a redesign; it does not preserve today's automatic external-content sync model.

| Dimension | Verdict vs baseline | Why |
| --- | --- | --- |
| Cross-DB search joins | worse | Feasible only after abandoning external-content semantics and rewriting `searchTasks()` around a manually maintained attached FTS table. |
| Transaction / atomicity behavior | blocker | SQLite attached-db docs warn that with `journal_mode=WAL`, crash atomicity is only per file, so `tasks` and attached FTS writes can tear across files (`https://www.sqlite.org/lang_attach.html`). |
| WAL / checkpoint coordination | worse | `walCheckpoint()` / self-healing would need to coordinate two live WAL files instead of one. |
| Backup / restore flow | worse | Operators must back up and restore a consistent multi-file live DB set or treat the FTS file as disposable and rebuild it explicitly. |
| Multi-instance polling | worse | Two writable files widen the lock/busy surface for concurrent Fusion processes over the same project storage. |
| FTS corruption recovery | improves | Best upside: corruption/bloat would be isolated to a disposable FTS file instead of the primary task DB. |

- Why defer now:
  - FN-5943 already landed the lower-risk fix for the observed incident: fewer rewrites, bounded merge/optimize maintenance, and threshold-triggered rebuild.
  - FN-6008 rechecked the post-FN-5943 operational evidence against the live project DB and the defer condition still holds:
    - recent `runAuditEvents` telemetry for `target: "tasks_fts"` shows the live index staying bounded in the **tens to low hundreds of KB**, not MB-scale bloat;
    - sampled maintenance windows showed **0 rebuild events**, with `merge`/`optimize` repeatedly pulling the index back down (for example `141186 → 43990` bytes, `96571 → 40693` bytes, `44076 → 43296` bytes, and `53261 → 40449` bytes);
    - direct `tasks_fts_data` size checks during review were only about **48–50 KB** for the current project DB (including **47884 bytes** in one sample and about **50 KB** for **36** live tasks in another);
    - reviewed logs showed no concrete recurring post-FN-5943 live `tasks_fts` corruption pattern or repeated FTS rebuild failures, though one older merge-agent log did contain a general `database disk image is malformed` crash.
  - The attached-file idea still improves corruption isolation, but it would trade away the current same-file trigger-maintained index for a manual two-file sync architecture with weaker crash atomicity under WAL.
- Revisit only if post-FN-5943 production evidence shows recurring `fusion.db`-coupled FTS corruption or materially persistent live-index bloat significant enough to justify a contentless/manual-sync redesign. Until then, keep the single-file external-content design and existing maintenance path.

## Legacy SQLite write-path lock recovery (historical, FN-4042 / FN-4083)

- Every disk-backed SQLite connection that Fusion opens for project storage (`fusion.db`), the central registry (`fusion-central.db`), archives (`archive.db`), and worktree hydration explicitly sets `PRAGMA busy_timeout = 5000` and `PRAGMA journal_mode = WAL` at connection open time before write work begins.
- Project database transactions now distinguish read and write intent:
  - `Database.transaction()` uses `BEGIN` (DEFERRED) for outermost transactions so read-only callers do not reserve the writer lock up front.
  - `Database.transactionImmediate()` uses `BEGIN IMMEDIATE` for write-heavy paths that must detect writer contention before user code runs.
- The shared task mutation path `atomicWriteTaskJsonWithAudit()` uses `transactionImmediate()`, so the task-row upsert and matching `runAuditEvents` insert still commit or roll back together, while lock contention is detected before the callback mutates in-memory state.
- `CentralDatabase.transaction()` remains `BEGIN IMMEDIATE`-based because its current callers are write-oriented coordination updates; nested transactions still use SQLite `SAVEPOINT` / `ROLLBACK TO` / `RELEASE` semantics in both databases.
- Recovery is intentionally bounded: transient `SQLITE_BUSY` / `SQLITE_LOCKED` failures on outermost `BEGIN IMMEDIATE` and `COMMIT` are retried for a short additional window with small synchronous backoff sleeps. If the lock does not clear, the original write still fails loudly.
- Concurrent-write guarantees are layered:
  - per-task mutations inside one engine process are serialized by `TaskStore.withTaskLock()`
  - cross-task writes rely on WAL mode plus `busy_timeout`
  - write-heavy transactional hot paths acquire `BEGIN IMMEDIATE` before mutating state
  - compatibility `task.json` writes still happen only after the SQLite transaction succeeds
- Direct `recordRunAuditEvent()` writes continue to execute inside the shared transaction helper so they benefit from the same lock recovery and do not duplicate rows during transient contention.

## 1) Summary

- **localStorage keys in runtime dashboard code:** **20**
- **Backend settings keys defined in `@fusion/core`:** **79** total
  - **Global settings:** 17 (`GlobalSettings`)
  - **Project settings:** 62 (`ProjectSettings`)
- **Legacy SQLite tables in the audited pre-cutover project schema (`packages/core/src/db.ts`):** **47** (including migration-created tables; retained here as migration inventory)
- **Issues identified:** **9**
  - High: 2
  - Medium: 5
  - Low: 2

High-level finding: the dashboard currently uses localStorage extensively for UX state and drafts (good for responsiveness), but several keys are **not project-scoped** in a multi-project app and some data has **sync gaps** against backend persistence (notably theme settings).

---

## 2) localStorage Inventory

| Storage Key | Component/Hook | Data Type | Category | Risk Level |
|---|---|---|---|---|
| `kb-dashboard-theme-mode` | `hooks/useTheme.ts` | enum string (`dark`/`light`/`system`) | settings overlap | **Medium** |
| `kb-dashboard-color-theme` | `hooks/useTheme.ts` | enum string (color theme id) | settings overlap | **Medium** |
| `kb-dashboard-current-project` | `hooks/useCurrentProject.ts` | JSON `ProjectInfo` object (includes id/name/path/status/etc.) | project/identity | **Medium** |
| `kb-terminal-tabs` | `hooks/useTerminalSessions.ts` | JSON array of tab objects (`id`, `sessionId`, `title`, active state, timestamp) | UI preference (operational session state) | **High** |
| `fn-agent-tree-expanded` | `hooks/useAgentHierarchy.ts` | JSON string[] of expanded agent ids | UI preference | Low |
| `kb-planning-last-description` | `hooks/modalPersistence.ts` (used by `PlanningModeModal`) | free-text draft (best-effort; 64,000-byte cap) | user draft | Medium |
| `kb-subtask-last-description` | `hooks/modalPersistence.ts` (used by `SubtaskBreakdownModal`) | free-text draft (best-effort; 64,000-byte cap) | user draft | Medium |
| `kb-mission-last-goal` | `hooks/modalPersistence.ts` (used by `MissionInterviewModal`) | free-text draft (best-effort; 64,000-byte cap) | user draft | Medium |
| `kb-dashboard-view-mode` | `App.tsx` | enum string (`overview`/`project`) | UI preference | Low |
| `kb-dashboard-task-view` | `App.tsx` | enum string (`board`/`list`/`agents`) | UI preference | Low |
| `kb-dashboard-list-columns` | `components/ListView.tsx` | JSON array of visible list columns | UI preference | Low |
| `kb-dashboard-hide-done` | `components/ListView.tsx` | boolean string (`"true"`/`"false"`) | UI preference | Low |
| `kb-dashboard-list-collapsed` | `components/ListView.tsx` | JSON array of collapsed column ids | UI preference | Low |
| `kb-dashboard-selected-tasks` | `components/ListView.tsx` | JSON array of selected task IDs | UI preference | **Medium** |
| `kb-quick-entry-text` | `components/QuickEntryBox.tsx` | free-text task draft (best-effort; 64,000-byte cap) | user draft | Medium |
| `kb-quick-entry-expanded` | `components/QuickEntryBox.tsx` (legacy cleanup via `removeItem`) | legacy bool key (no longer used) | UI preference | Low |
| `kb-inline-create-text` | `components/InlineCreateCard.tsx` | free-text task draft (best-effort; 64,000-byte cap) | user draft | Medium |
| `fn-agent-view` | `components/AgentsView.tsx`, `components/AgentListModal.tsx` | enum string (`board`/`list`/`tree` in view; modal supports board/list) | UI preference | Medium |
| `kb-usage-view-mode` | `components/UsageIndicator.tsx` | enum string (`used`/`remaining`) | UI preference | Low |
| `kb-dashboard-recent-projects` | `components/ProjectOverview.tsx` | JSON array of recent project IDs | project/identity | Low |

Notes:
- Search scope: `packages/dashboard/app/**/*.ts(x)` runtime code (tests excluded).
- `useTheme.getThemeInitScript()` also reads the same theme keys before hydration.

---

## 3) Backend Settings Inventory

API endpoints reviewed:
- `GET /api/settings` (merged global + project view)
- `PUT /api/settings` (project updates)
- `GET /api/settings/global`
- `PUT /api/settings/global`
- `GET /api/settings/scopes`

### 3.1 Global settings (`~/.fusion/settings.json`)

| Setting Key | Scope | API Endpoint | Description |
|---|---|---|---|
| `themeMode` | Global | `GET/PUT /api/settings/global` (+ merged via `GET /api/settings`) | Theme mode preference |
| `colorTheme` | Global | `GET/PUT /api/settings/global` | Color/accent theme |
| `dashboardFontScalePct` | Global | `GET/PUT /api/settings/global` | Dashboard Appearance font scale percentage (85–125, default 100) applied before hydration. |
| `chatSnippets` | Global | `GET/PUT /api/settings/global` | Ordered reusable chat prompts (`{ name, prompt }`), normalized and validated atomically; the dashboard inserts `/name` into composers without implicit send and keeps its shared cache memory-only. |
| `defaultProvider` | Global | `GET/PUT /api/settings/global` | Default model provider |
| `defaultModelId` | Global | `GET/PUT /api/settings/global` | Default model id |
| `fallbackProvider` | Global | `GET/PUT /api/settings/global` | Fallback model provider |
| `fallbackModelId` | Global | `GET/PUT /api/settings/global` | Fallback model id |
| `fallbackThinkingLevel` | Global | `GET/PUT /api/settings/global` | Fallback model reasoning effort; unset inherits |
| `defaultThinkingLevel` | Global | `GET/PUT /api/settings/global` | Default reasoning effort |
| `ntfyEnabled` | Global | `GET/PUT /api/settings/global` | Notifications enabled |
| `ntfyTopic` | Global | `GET/PUT /api/settings/global` | Ntfy topic |
| `ntfyBaseUrl` | Global | `GET/PUT /api/settings/global` | Custom ntfy server base URL override |
| `ntfyAccessToken` | Global | `GET/PUT /api/settings/global` | Access token for authenticated ntfy publishes |
| `ntfyEvents` | Global | `GET/PUT /api/settings/global` | Notification event filters (includes opt-in `task-created` for agent-created task notifications) |
| `ntfyDashboardHost` | Global | `GET/PUT /api/settings/global` | Host for deep links |
| `defaultProjectId` | Global | `GET/PUT /api/settings/global` | Boot-time runtime dir; `--project @default` (not an implicit CLI fallback since RUFU-572) |
| `setupComplete` | Global | `GET/PUT /api/settings/global` (internal first-run use) | Setup wizard completion flag |
| `favoriteProviders` | Global | `GET/PUT /api/settings/global` | Favorited providers |
| `favoriteModels` | Global | `GET/PUT /api/settings/global` | Favorited models |
| `openrouterModelSync` | Global | `GET/PUT /api/settings/global` | Startup model sync behavior |
| `orcarouterModelSync` | Global | `GET/PUT /api/settings/global` | OrcaRouter startup model sync behavior |
| `modelOnboardingComplete` | Global | `GET/PUT /api/settings/global` | Onboarding completion flag |
| `executionGlobalProvider` | Global | `GET/PUT /api/settings/global` | Global baseline AI provider for task execution |
| `executionGlobalModelId` | Global | `GET/PUT /api/settings/global` | Global baseline AI model ID for task execution |
| `planningGlobalProvider` | Global | `GET/PUT /api/settings/global` | Global baseline AI provider for planning |
| `planningGlobalModelId` | Global | `GET/PUT /api/settings/global` | Global baseline AI model ID for planning |
| `validatorGlobalProvider` | Global | `GET/PUT /api/settings/global` | Global baseline AI provider for validator/reviewer |
| `validatorGlobalModelId` | Global | `GET/PUT /api/settings/global` | Global baseline AI model ID for validator/reviewer |
| `titleSummarizerGlobalProvider` | Global | `GET/PUT /api/settings/global` | Global baseline AI provider for title summarization |
| `titleSummarizerGlobalModelId` | Global | `GET/PUT /api/settings/global` | Global baseline AI model ID for title summarization |

### 3.2 Project settings (`.fusion/config.json` / `config.settings`)

| Setting Key | Scope | API Endpoint | Description |
|---|---|---|---|
| `globalPause` | Project | `GET/PUT /api/settings` | Hard stop for engine activity |
| `enginePaused` | Project | `GET/PUT /api/settings` | Soft pause for dispatch |
| `maxConcurrent` | Project | `GET/PUT /api/settings` | Max concurrent task-lane agents. Utility AI workflows bypass this limit. |
| `maxWorktrees` | Project | `GET/PUT /api/settings` | Execution-checkout holder cap; does not include planning |
| `pollIntervalMs` | Project | `GET/PUT /api/settings` | Scheduler poll interval |
| `groupOverlappingFiles` | Project | `GET/PUT /api/settings` | Serialize overlapping file work |
| `overlapIgnorePaths` | Project | `GET/PUT /api/settings` | Project-relative file/directory paths ignored by overlap blocking |
| `autoMerge` | Project | `GET/PUT /api/settings` | Enable auto merge |
| `planApprovalMode` | Project | `GET/PUT /api/settings` | Project-wide plan approval override: `workflow`, `auto-approve-all`, or `require-all` |
| `mergeStrategy` | Project | `GET/PUT /api/settings` | Direct vs PR merge strategy |
| `worktreeInitCommand` | Project | `GET/PUT /api/settings` | Command run on worktree init |
| `testCommand` | Project | `GET/PUT /api/settings` | Project test command |
| `buildCommand` | Project | `GET/PUT /api/settings` | Project build command |
| `worktrunk` (`worktrunk.enabled`, `worktrunk.binaryPath`, `worktrunk.onFailure`) | Global + Project | `GET/PUT /api/settings/global` and `GET/PUT /api/settings` | Worktrunk integration settings group. Resolved with field-level project-overrides-global precedence in merged settings. See `docs/settings-reference.md` for key details and defaults. |
| `worktreesDir` | Project | `GET/PUT /api/settings` | Optional worktree container directory (supports absolute/project-relative paths, `~`, `{repo}` token) |
| `taskPrefix` | Project | `GET/PUT /api/settings` | Task ID prefix |
| `includeTaskIdInCommit` | Project | `GET/PUT /api/settings` | Commit scope formatting |
| `defaultProviderOverride` | Project | `GET/PUT /api/settings` | Project-level override for base default provider |
| `defaultModelIdOverride` | Project | `GET/PUT /api/settings` | Project-level override for base default model ID |
| `executionProvider` | Project | `GET/PUT /api/settings` | AI provider for task execution |
| `executionModelId` | Project | `GET/PUT /api/settings` | AI model ID for task execution |
| `planningProvider` | Project | `GET/PUT /api/settings` | Planning model provider |
| `planningModelId` | Project | `GET/PUT /api/settings` | Planning model id |
| `planningFallbackProvider` | Workflow | `fn_workflow_settings` / workflow settings API | Planning fallback provider |
| `planningFallbackModelId` | Workflow | `fn_workflow_settings` / workflow settings API | Planning fallback model id |
| `planningFallbackThinkingLevel` | Workflow | `fn_workflow_settings` / workflow settings API | Planning fallback reasoning effort; unset inherits |
| `validatorProvider` | Project | `GET/PUT /api/settings` | Validator model provider |
| `validatorModelId` | Project | `GET/PUT /api/settings` | Validator model id |
| `validatorFallbackProvider` | Workflow | `fn_workflow_settings` / workflow settings API | Validator fallback provider |
| `validatorFallbackModelId` | Workflow | `fn_workflow_settings` / workflow settings API | Validator fallback model id |
| `validatorFallbackThinkingLevel` | Workflow | `fn_workflow_settings` / workflow settings API | Validator fallback reasoning effort; unset inherits |
| `modelPresets` | Project | `GET/PUT /api/settings` | Reusable model presets |
| `autoSelectModelPreset` | Project | `GET/PUT /api/settings` | Auto-preset by task size |
| `defaultPresetBySize` | Project | `GET/PUT /api/settings` | Size→preset mapping |
| `autoResolveConflicts` | Project | `GET/PUT /api/settings` | Smart conflict auto-resolution |
| `smartConflictResolution` | Project | `GET/PUT /api/settings` | Alias for conflict automation |
| `strictScopeEnforcement` | Project | `GET/PUT /api/settings` | Block out-of-scope file changes |
| `buildRetryCount` | Project | `GET/PUT /api/settings` | Build retry attempts |
| `buildTimeoutMs` | Project | `GET/PUT /api/settings` | Build timeout |
| `requirePlanApproval` | Project | `GET/PUT /api/settings` | Manual plan approval gate |
| `taskStuckTimeoutMs` | Project | `GET/PUT /api/settings` | Stuck task timeout |
| `autoUnpauseEnabled` | Project | `GET/PUT /api/settings` | Auto unpause on rate limits |
| `autoUnpauseBaseDelayMs` | Project | `GET/PUT /api/settings` | Base backoff delay |
| `autoUnpauseMaxDelayMs` | Project | `GET/PUT /api/settings` | Max backoff delay |
| `maxStuckKills` | Project | `GET/PUT /api/settings` | Max detector retries |
| `maxSpawnedAgentsPerParent` | Project | `GET/PUT /api/settings` | Child agents per parent |
| `maxSpawnedAgentsGlobal` | Project | `GET/PUT /api/settings` | Total spawned-agent cap |
| `maintenanceIntervalMs` | Project | `GET/PUT /api/settings` | Maintenance cadence |
| `autoUpdatePrStatus` | Project | `GET/PUT /api/settings` | PR badge polling |
| `autoCreatePr` | Project | `GET/PUT /api/settings` | Automatic PR creation |
| `autoBackupEnabled` | Project | `GET/PUT /api/settings` | Scheduled backup toggle |
| `autoBackupSchedule` | Project | `GET/PUT /api/settings` | Backup cron schedule |
| `autoBackupRetention` | Project | `GET/PUT /api/settings` | Backup retention count |
| `autoBackupDir` | Project | `GET/PUT /api/settings` | Backup directory |
| `autoSummarizeTitles` | Project | `GET/PUT /api/settings` | All-length automatic AI title policy for non-empty untitled task descriptions; default `false`. Explicit titles and manual/force requests are unaffected, and the value is snapshotted per create. |
| `titleSummarizerProvider` | Project | `GET/PUT /api/settings` | Title model provider |
| `titleSummarizerModelId` | Project | `GET/PUT /api/settings` | Title model id |
| `titleSummarizerFallbackProvider` | Project | `GET/PUT /api/settings` | Title fallback provider |
| `titleSummarizerFallbackModelId` | Project | `GET/PUT /api/settings` | Title fallback model id |
| `titleSummarizerFallbackThinkingLevel` | Project | `GET/PUT /api/settings` | Title fallback reasoning effort; unset inherits |
| `scripts` | Project | `GET/PUT /api/settings` | Named script map |
| `setupScript` | Project | `GET/PUT /api/settings` | Named setup script reference |
| `insightExtractionEnabled` | Project | `GET/PUT /api/settings` | Insight extraction toggle |
| `insightExtractionSchedule` | Project | `GET/PUT /api/settings` | Insight extraction schedule |
| `insightExtractionMinIntervalMs` | Project | `GET/PUT /api/settings` | Minimum extraction interval |
| `memoryEnabled` | Project | `GET/PUT /api/settings` | Memory system toggle |
| `tokenCap` | Project | `GET/PUT /api/settings` | Token cap for compacting |
| `runStepsInNewSessions` | Project | `GET/PUT /api/settings` | Step session isolation |
| `maxParallelSteps` | Project | `GET/PUT /api/settings` | Parallel step cap |
| `agentPrompts` | Project | `GET/PUT /api/settings` | Per-role prompt templates |

Additional backend notes:
- `githubTokenConfigured` is returned by `GET /api/settings` but is **computed server-side**, not persisted.
- Non-settings config persisted in backend include `nextId`, `workflowSteps`, and `nextWorkflowStepId` (`config` row / config JSON compatibility path).
- **`*Global*` keys are never persisted in project settings** — these belong exclusively to global settings. Conversely, project-only keys (`defaultProviderOverride`, `executionProvider`, `planningProvider`, etc.) are never persisted in global settings. The two scopes are strictly isolated.

---

### Legacy SQLite backup pairing behavior (migration/history only)

Backups in `.fusion/backups/` now capture the project DB and (when present) the global central DB as a pair using the same timestamp/counter:
- `fusion-<timestamp>(-N).db` (project)
- `fusion-central-<timestamp>(-N).db` (central, from `~/.fusion/fusion-central.db`)

`BackupManager` supports `includeCentralDb` (default `true`). If central DB is missing or disabled, project backup still succeeds and records a skip reason. Retention (`autoBackupRetention`) is still computed from project backups; when an old project backup is pruned, its matching `fusion-central-*` sibling is pruned too. Restoring a project backup also restores the paired central backup when available; restoring a `fusion-central-*` file restores the central DB only. Pre-restore snapshots use `fusion-pre-restore-<timestamp>.db` and `fusion-central-pre-restore-<timestamp>.db`.

Database Backup automation failures are surfaced with DB-qualified detail. Project backup failures include the project DB source path, backup target or backup directory when available, and the underlying cause; central DB sub-failures keep the project backup run successful but include `Central DB backup failed` plus central source/target/cause detail in the run output.

## Durable task queue rank (`project.tasks.queue_boost`, FN-509)

<!-- FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 replaced priority levels with one chronological queue plus an explicit operator Boost. Document the durable rank, its scope, its concurrency authority, and the inert status of the retired column. -->

FN-509 removed task priority levels. An ordinary queue is strictly arrival-ordered (`created_at` ascending, then the id's numeric suffix, then the full id) and the only way to move a card forward is an operator **Boost**, persisted on the task itself so every client and a restarted engine agree.

**Shape.** `project.tasks.queue_boost` is an additive, nullable `jsonb` column (migration `0082_fn_509_task_queue_order.sql`). Absent means ordinary arrival order. When present it records `{ sequence, workflowId, column, columnEntryAt, requestId }`.

**Uniqueness and scoping.** There is no uniqueness constraint, because a Boost is not a slot: many cards may hold a rank and the comparator orders them by `sequence` descending, so the most recently accepted Boost is at the head. Every read and write is `(project_id, id)`-scoped, so two projects reusing the same task id cannot affect each other's queue.

**Concurrency authority.** `sequence` is drawn from the PostgreSQL sequence `project.task_queue_boost_seq` inside the same transaction as the write. A browser clock cannot order two clicks that land in the same millisecond, and a read-modify-write counter would serialize behind the task row. The value is stored as a decimal STRING and compared with arbitrary precision, so a long-lived project does not silently lose ordering past `Number.MAX_SAFE_INTEGER`. A rolled-back boost only burns a value, leaving a gap the comparator does not care about.

**Scope and invalidation.** A Boost belongs to the card's current stay in one column of one workflow. It stays effective across the phases of that stay (planning, then waiting for capacity, in the same Planning column) and becomes inert when the column changes, when `columnMovedAt` changes (so `A → B → A` never resurrects the first stay's rank), when the effective workflow changes, and on Reset or delete. Inertness is evaluated on read, so no sweep has to clean it up.

**Single writer.** `TaskStore.boostTask` is the only writer. Creates, clones, refinements, imports, reverts, restored snapshots, every generic `updateTask`/`updateTaskAtomic` patch, and every self-healing sweep are forbidden from minting one — a rank a sweep can invent is a hidden priority. Nothing backfills the retired `priority` column into it.

**Agent surfaces (RUFU-1089).** The coordination surfaces (pi extension, engine heartbeat/chat, dashboard chat) reach the same writer through one shared service, `applyQueueBoostAsAgent` (`packages/core/src/task-store/queue-boost-service.ts`), which owns the RUFU-281 authorization rule (operator: any eligible card; bound agent: own card, else `foreign-card`; unbound coordination session: any eligible card), the single `TaskStore.boostTask` call, and one `task:queue-boost-attempt` audit row per attempt. The service adds no storage and no second encoding: every row it grants is a row the one writer produced, and every refusal it reports is one of the writer's five reasons. A rank raised through any surface is still a rank, not a permission to start (see `docs/architecture.md` → "Rank is not permission to start").

**Retired column.** `project.tasks.priority` is deliberately not dropped. It remains as inert historical data with no reader and no writer; it must never be re-emitted as a task field, migrated into a Boost, copied onto a new task, or used to sort.

**Merge lease order.** The merge queue applies the same rank. See the `mergeQueue` row in the table below.

## Derived task-log projection columns (`timing_total_ms`, `log_recent`, RUFU-615)

<!-- FNXC:TaskLogProjections 2026-10-10-20:15: RUFU-615 added the two write-time projections that let a board refresh stop reading `tasks.log`. Document the columns, their single maintainer, the write-pairing invariant, the per-caller read shapes, and the settled `slim` answer. -->

`project.tasks.log` was 31.4 MB of the 73.6 MB of live-row bytes measured over 2 417 live rows (42.7 %), and every board refresh selected it because five UI figures were computed **from** it at read time. The fix is not a read-side projection: locating a `[timing]` entry or the maximum timestamp needs per-row `jsonb` expansion, and any per-row touch of `log` decompresses the whole column. A SQL-side derivation was prototyped, proven equivalent over 482 709 log entries, and rejected at 4.5–11.5 s of PostgreSQL CPU per full-board read against a 0.2–0.35 s no-`log` baseline.

**The two columns.** Migration `0092_rufu_615_task_log_projections.sql` adds:

| Column | Type | Answers |
|---|---|---|
| `project.tasks.timing_total_ms` | `double precision` (never `bigint` — the sum is fractional milliseconds) | `timedExecutionMs`, the figure the card's execution-time chip shows |
| `project.tasks.log_recent` | `jsonb`, capped inline at `LOG_RECENT_INLINE_BYTE_BUDGET` (2 040 bytes) | the latest log timestamp, the newest reason-driven stall marker, the two `stalledReview` heuristics' match sets, and the trailing identical-stall run |

`log_recent` is a bounded **signal envelope**, not a slice of the log: it stores the timestamps and identities a reader needs to answer its question, plus `unparseableCount`, which is how the envelope states whether it can prove its answer at all. One decision reads that proof — `taskLogEnvelopeProves()` in `packages/core/src/task-store/task-log-projections.ts` — and exactly two kinds of consumer may ask it: the four resolvers in that module, whose `provablyComplete` is that verdict scoped to the question each one answers, and the two log-free badge sites that hydrate no History at all, `listTasksImpl` and `hydrateSearchTaskRows`. A second sufficiency expression anywhere is the defect this retired, so `scripts/census-log-recent-sufficiency.mjs` imports the shipped helpers instead of restating a rule. Timestamps are parsed by one shared strict ISO-8601 rule (never `Date.parse`, which is implementation-defined), so the TypeScript and PostgreSQL implementations cannot drift on a legitimate date.

**Sufficiency is what the envelope proves, not what it holds** (RUFU-636). The verdict records every unprovable fact it finds, in one fixed order — `no-envelope`, `unknown-envelope-version`, `unparseable-entries`, `dropped-match-in-window`, `unparseable-latest` — and a caller consumes it only through `sufficiencyProves(verdict, scope)`, where the scope names which facts block the question being asked. Three of those facts behave differently under a scope:

- `dropped-match-in-window` depends on the `windowStartMs` the caller passes, because the `…NewestDroppedAt` markers name the *newest* dropped candidate: a marker older than the window start proves nothing inside that hour was lost, while `windowStartMs: null` (the MAX-stamp and trailing-run questions) records the marker as a fact but keeps it out of the headline, and a scope that does not name the window question simply never asked it.
- `unparseable-entries` is **not** window-scoped. `unparseableCount > 0` suppresses every answer at every scope, because an unparseable entry is a line no stored signal ever saw, and "outside the window" is a claim the count cannot support.
- `unknown-envelope-version` comes from the one version rule, which lives in this helper alone: `parseTaskLogRecent` refuses a `v` it cannot name while `parseRollupEnvelope` types any numeric `v` as an envelope, so the rollup author is the only lane that can hand a reader arithmetic this module never authored, and only a reader-side refusal covers both.

A read that loaded `log` consults none of this — it derives from the data, and it never needs the fallback below.

**When the envelope cannot prove, the read repairs or refuses, and never silently under-reports** (RUFU-636). A gated pass repairs from the side table through the shipped `readTaskLogEntriesBatch` reader — never a hand-rolled second one — with **at most one statement per pass** however many rows needed it, and never for more than `LOG_RECENT_SUFFICIENCY_GATE_ROW_CAP` (16) cards at once. Every gated row carries its own bound, built by `taskLogHistoryReadBound` as the horizon instant in ISO text (`task_log_entries.timestamp` is `text`, so its ordering and the reader's `>=` are lexicographic); the horizon duration comes from `horizonFromServedWindows`, the one place that knows which windows the served badges consult — `STALLED_REVIEW_WINDOW_MS` (1 h) against the resolved `settings.inReviewStalledThresholdMs`, which resolves to `DEFAULT_IN_REVIEW_STALLED_THRESHOLD_MS` (24 h) when unset. Per-row transfer is capped at `LOG_RECENT_SUFFICIENCY_READ_ROW_CAP` (256), strictly below the 1 000-entry History retention limit: the bound should make it unreachable, so a row that reaches it is a window the bound cannot describe and the honest answer is "refuse", not a truncated count. A row may ANSWER only when four ground-truth proofs hold — the side table returned entries at all, the returned window was not cap-truncated, the side table is not behind the envelope's author, and the returned window contains **every timestamp the envelope itself names** inside the horizon — because the append path is *additive*: the only path that copies legacy `tasks.log` content across (`catchUpLegacyTaskLogEntries`) excludes lines stamped before its own cutoff, so a card with pre-cutoff lines and few later appends can genuinely lack an entry its envelope names.

A refused proof keeps today's envelope-derived answer verbatim, tallies one reason from the fixed vocabulary (`side-history-absent`, `side-window-truncated`, `side-behind-author`, `side-missing-named-timestamp`, `over-row-cap`), and the whole pass announces itself **once** as a single `storeLog.warn` line prefixed `[log-recent-sufficiency]` — withheld card count plus a count per reason. Never a payload field: an `unknown` would change every consumer's read shape to describe a population the census expects near zero.

Three parts of that rule are load-bearing and cannot be re-read as one another:

- **`side-history-absent` is not an empty answer.** A card with a 200-entry legacy array whose copy never ran would otherwise be "repaired" to `matchCount: 0` — the hydrated-empty `log` and an empty History are different facts, and on a log-free row `task.log` is the first, not the second. A repaired row is derived from the fetched entries alone; it never merges `row.log ?? []`, and the served row still keeps `log: []`.
- **Proof 4's scoping is a conjunction, not an OR.** A named stamp is exempt only when it is provably beyond the reach of *both* the horizon and the text-ordered read bound — so a stamp this module cannot parse always withholds, because "we cannot establish its age" is not "it cannot matter". `tailAt` is required although no badge served at these sites reads it: a History missing a line its own author named is not a proved History.
- **Proof 3 is newest-only and is therefore insufficient alone.** It compares raw text and counts an unparseable side stamp as a stamp (a legacy array of unparseable lines must not read as "the author is older than everything"), but it cannot see an *older* in-window line the author counted. Deriving from such a window yields a `matchCount` **lower** than today's, which is a worse answer than the card already had.

The three traps above, and the measurement pitfall behind the one-statement-per-pass claim, are written up in
[`docs/solutions/logic-errors/a-proof-nobody-reads-and-a-repair-worse-than-the-defect.md`](solutions/logic-errors/a-proof-nobody-reads-and-a-repair-worse-than-the-defect.md).

**What the fallback never serves is `timedExecutionMs`.** That figure is a sum over the WHOLE History and `timing_total_ms` is a stored column, so a horizon-bounded fetch could only produce a smaller wrong number; a gated row keeps the stored expression and no fallback write touches it. A card whose History lives only in the side table is the case this proves is real, not theoretical: its `tasks.log` is `NULL`, so its full hydrating read reports `log: []` and zero timed execution, while its envelope — authored by the rollup over the merged view — answers the badge correctly and needs no fallback at all.

**`entry_count` is never a completeness witness.** It counts rows in the side table while the envelope was authored over the MERGED legacy+side view, so comparing it to an envelope count is wrong in both directions at once: it undercounts during the catch-up window and overstates nothing, and a card can hold unparseable legacy lines with zero side rows. `docs/run-audit.md` carries the same rule for `logEntryCount` for the same reason.

**How many rows actually need the fallback is a measured number, and it is measured by code.** `scripts/census-log-recent-sufficiency.mjs` classifies every live card through the shipped helpers — the same `pickTaskLogEnvelope`, `taskLogEnvelopeProves`, and `withholdReasonForGatedRow` the read path calls — and reports which author wrote each envelope, whether the side table could prove a repair, and which proof refused. An earlier shape of this question was a single SQL line over `tasks.log_recent->>'unparseableCount'`; it is **retired**, because that column is only one of the two envelope authors and `pickTaskLogEnvelope` reads the rollup whenever it is newer, so the query counted the population of one author while the read consulted the other.


**Single maintainer.** `packages/core/src/task-store/task-log-projections.ts` holds the derivation. It is called from the `TASK_COLUMN_DESCRIPTORS` entries used by every full-row write, and through `withTaskLogProjections()` from every targeted `UPDATE` that writes `log` while bypassing the descriptors. `project.fusion_task_log_projections()` in migration 0092 is a transliteration of the same module, used ONLY by the one-time backfill — a read never calls it, because reading is exactly what costs too much.

<!-- FNXC:TaskLogProjections 2026-12-16-22:28 (RUFU-635): envelope v2 — the marker signals beside the figures. -->

**Envelope v2 carries the marker signals beside the figures (RUFU-635).** The same single maintainer derives three more bounded signals into the same envelope, within the same 2 040-byte inline budget: the three surfacing prefixes' newest code+timestamp slots with an explicit truncation flag (a capped code is never silent), the newest exact `Task marked done by agent` timestamp, and the newest verification-buffer failure kind (`test` / `build` / `buffer`). Migration 0105 upgrades both authors' pre-existing envelopes: the row author is recomputed wholesale through the SQL twin over its frozen `log`, the rollup author keeps its order-sensitive v1 fields byte-for-byte and recomputes only the v2 signals from the merged legacy+side candidate set with the merge-order tie-break; neither author's witness is stamped (the pick rule is a pre-existing fact, not something a migration re-decides). `readTaskLogMarkerSignals` is the one batched reader for log-free consumers — exactly two key-range statements per pass, zero for an empty id set — and its status rule is the sufficiency verdict with `windowStartMs: null`: a v1 or malformed envelope answers `unknown`, never "no marker ever existed". The engine's marker sweeps (`alreadySurfaced`, the two done-marker gates, the verification-buffer auto-heal predicate) are signal-first with a raw-scan fallback, so a fake store or a pathological envelope degrades to the pre-flip behavior instead of changing it; the merge-queue drain keeps its single-row hydrated reader. Measured: ~42 ms median for the whole 2 417-row board's signals against the log column's ~31.8 MB of stored bytes (`board-read-shape.bench.pg.test.ts`).

<!--
FNXC:TaskLogSideTable 2026-11-01-22:05 (RUFU-312 step 7):
"Single maintainer" gained a second author when History appends moved to `project.task_log_entries`: a pure
append no longer touches `tasks` at all, so it authors its envelope on the rollup row instead. The pairing
invariant below still holds for every statement that writes the `log` COLUMN; what changed is that most log
writes are no longer statements against that column. `tasks.log_projection_at` / the rollup's own stamp are
what let a reader pick the newer of the two envelopes.
-->

**The invariant.** *No SQL statement may write `log` without writing both derived columns in the same statement.* A half-written pair is a card whose badge disagrees with the history it came from, and no runtime check can tell a fresh envelope from a stale one. `packages/core/src/task-store/__tests__/task-log-projection-pairing.test.ts` enforces it by scanning `packages/core/src` and `packages/engine/src` for `.update(tasks)…set(…)` statements that name `log`, including the `.set(values)` shape whose log assignment is conditional. The guard found five unwrapped writers the first time it ran.

<!--
FNXC:TaskLogSideTable 2026-11-01-22:05 (RUFU-312 step 7):
This paragraph described the pre-RUFU-312 read shapes and is superseded: `log` is no longer in ANY list
projection, so `excludeLog` is now a no-op in the opposite direction (nothing to exclude) and `slim` cannot
starve a sweep of a column no reader selects. The rows in the benchmark table below stay as the measurement of
the shapes that existed when they were taken; the current shape is in the RUFU-312 section that follows.
-->

**`excludeLog` semantics.** `listTasks({ excludeLog: true })` used to be a documented no-op while deriving, because deriving meant reading. It is now effective on its own: the five figures come from the two columns. `slim` alone still does **not** drop `log` while deriving — shared loaders keep their default shape, so an engine sweep that reads `log` markers out of a list-loaded row cannot be starved by a bandwidth flag that was named for something else.

<!--
FNXC:TaskLogSideTable 2026-11-01-22:05 (RUFU-312 step 7):
This paragraph's `slim` answer is superseded: `listTasks` now computes `effectiveExcludeLog = excludeLog === true || slim`,
so the board lane's own shape drops the column and the sentence "`slim` alone still does not drop `log` while
deriving" no longer describes the code. What did NOT change is the reason the shared loader keeps a full default:
`readLiveTaskRows` still selects `log` unless told otherwise, because the lane-role read pattern-matches log
*content* and no bounded envelope carries it. The benchmark rows below stay as the measurement of the shapes
that existed when they were taken.
-->

**Settled `slim` answer.** `slim` stays what it was: a *row-shape* flag that re-parses `PROMPT.md` for cards with empty persisted `steps` and blanks a few fields; it is not a bandwidth flag, and it is not gated on `derive`. A caller that wants badges and no log wants `excludeLog`, not `slim`. Measured on a distribution-matched 2 417-row board (31.8 MB of `log`, envelope 841 KB, 38:1 after TOAST):

(median of 3, `--expose-gc`, heap sampled after an explicit GC; `board-read-shape.bench.pg.test.ts`
under `FUSION_BOARD_BENCH=1` reproduces it)

| Read shape | median | retained heap |
|---|---|---|
| `{}` — today's full-row deriving board read | 910 ms | 190.6 MB |
| `{ derive: false }` | 647 ms | 123.2 MB |
| `{ derive: false, excludeLog: true }` — the RUFU-202 shape | **245 ms** | 88.5 MB |
| `{ slim: true }` | 898 ms | 187.0 MB |
| `{ slim: true, excludeLog: true }` — the board page now | **616 ms** | **60.0 MB** |
| `{ derive: true, excludeLog: true }` — badges from the projections | 489 ms | 129.4 MB |

Two readings of that table matter for how it is used:

- **The 0.2–0.35 s target is met by the shape it was set for.** The prototype's no-`log` baseline was a
  `derive:false` read; that same shape with the column dropped lands at 245 ms, inside the band. A
  badge-deriving board read lands at 489–616 ms because hydrating and deriving 2 417 cards in JavaScript
  is what is left — the column is off the bill, per-row work is not.
- **The PROMPT.md re-read cost is NOT in these numbers.** Every seeded row carries persisted `steps`, so
  `finalizeSlimListTask` never fired and the bench performed zero task-file reads. `slim`'s per-card
  re-parse is documented above from the code path, not measured here; nobody should read 898 → 616 ms as
  the price of dropping `slim`.
- **Write side, from the same run:** the derivation alone over the worst-case log (271 entries, 1.1 MB)
  medians **0.25 ms**; a full `logEntry` append on that row medians 94 ms, which is the pre-existing cost
  of rewriting a megabyte column, and 19 ms on a typical ~5 KB row.

**Per-caller shapes.** Board page and queue page (`listCurrentTasksPageImpl`, `listTaskQueuePageImpl`), `GET /api/tasks`, and the triage/scheduler/gridlock sweeps pass `excludeLog: true`; the hold-release sweep already did. The lane-role read that feeds merge eligibility deliberately does **not**: `hasAutoHealableVerificationBufferFailure` pattern-matches log *content*, which no bounded envelope carries. `packages/engine/src/__tests__/board-read-shape-guard.test.ts` pins both halves, so dropping the column where a consumer reads it fails a test just as keeping it where nobody reads it does.

**Neither field is a `Task` field.** `timingTotalMs`/`logRecent` exist on the row and in the database only, so the dashboard payload and the `.fusion/tasks/<ID>/task.json` mirror are unchanged; `task-log-projections.pg.test.ts` pins the serialized board row and the mirror key set.

## Task History beside the task row (`project.task_log_entries`, RUFU-312)

<!-- FNXC:TaskLogSideTable 2026-11-01-22:05: RUFU-312 merged RUFU-304/309/310/311 — one symptom (a board that slows down and searches empty as cards accumulate) with four causes. Document the new storage shape, which write touches which table, the two-author envelope, the backfill witness, the narrowed search vectors, and the maintenance that stays operator-decided. -->

RUFU-615 above stopped *reading* the log column. The append path kept costing the same, because an append is a
whole-row `UPDATE`: measured on the operator's live board, 25 MB of 55 MB live `project.tasks` bytes sat in
`tasks.log`, and every History line rewrote that row, bumped its `updated_at`, and invalidated whatever had
reasoned from it. RUFU-312 moves the History itself out of the row.

<!-- FNXC:TaskActivityLogRetention 2026-11-15-03:54: RUFU-633 — one-line pointer only; retention policy is decided elsewhere so this section keeps owning shape, backfill, benchmark and maintenance. -->

How many History entries a card keeps, and in which currency, is a separate decision: see
[Task activity-log retention policy](solutions/performance/task-activity-log-retention-policy.md) (RUFU-633). This section owns the storage shape, the backfill and catch-up, the read-shape
benchmark, and the operator-decided maintenance list; that record owns the bound.

### The three tables (migration `0093_rufu_312_task_log_entries.sql`)

| Table | Shape | Answers |
|---|---|---|
| `project.task_log_entries` | append-only, one row per History line, `seq GENERATED ALWAYS AS IDENTITY` | the card's History, in insertion order, without touching the card |
| `project.task_log_rollup` | one row per task: `entry_count`, `timing_total_ms`, `log_recent`, `computed_at` | the derived figures for a card whose History is side-table-only |
| `project.task_log_backfill_marker` | one row per project: `backfilled_at`, `copied_entry_count` | proof for an operator that the legacy arrays were copied, and the answer a later catch-up reads |

### Which write touches what

- **A pure History append** (`logEntry` and every lane that only adds a line) inserts into
  `project.task_log_entries` and updates the rollup. It issues **no write against `project.tasks`** and therefore
  never bumps `updated_at` — a card sitting untouched for six hours stops claiming it moved.
- **A compound writer** (a status change that also logs, a move, a review gate) keeps its own state write on
  `tasks` and sends its entry to the same side table. It is one statement against `tasks` either way, so nothing
  is added to the path that already had to write the row.
- **Envelope authorship is stamped, not assumed.** The row author writes `tasks.log_projection_at`; the rollup
  author writes `task_log_rollup.computed_at`. A reader takes the newer of the two. Each writer stamps last, in
  the same statement that wrote its values, and neither value is caller-supplyable — the witness is only worth
  anything while exactly two writers can set it. Migration 0093 seeds the row author's stamp as
  `coalesce(log_projection_at, updated_at)` for cards whose envelope was already authored, which is the honest
  upper bound for a card nobody has appended to since the cutover.

### What the reads do

- **The board lane no longer requests the column.** `listTasks` computes
  `effectiveExcludeLog = options.excludeLog === true || slim`, so the board's own read shape (`slim: true`)
  leaves `log` out of the SELECT — and the board page, the queue page, and the searched page pass
  `excludeLog: true` explicitly. `list-tasks-derive-optout.pg.test.ts` pins that the parsed board row never
  carries the column, which is the assertion that would fail if it came back.
- **The shared loader keeps its full default on purpose.** `readLiveTaskRows` still selects `log` unless a caller
  passes `excludeLog`, because the lane-role read that feeds merge eligibility pattern-matches log *content*
  (`hasAutoHealableVerificationBufferFailure`), which no bounded envelope carries. A bandwidth decision belongs
  to the lane that has the envelope, not to the loader underneath every lane.
- **A detail read merges**: the legacy `tasks.log` prefix (cards that predate migration 0093) followed by the
  side rows. The merged array is what `task.log` still means on a `Task`/`TaskDetail`, so every consumer, the
  dashboard payload, and the `.fusion/tasks/<ID>/task.json` mirror keep their existing shape.
- **Derived figures come from whichever envelope is newer**, exactly as in the RUFU-615 section above.
- **A post-commit History read may not judge the mutation it follows (RUFU-1005).** The three post-transaction
  hydration sites in `audit-ops.ts` use the tolerant seam (`readTaskLogEntriesTolerant` /
  `hydrateTaskLogEntriesTolerant`): when the side-table `SELECT` fails, the reader keeps the legacy
  `tasks.log` entries it already holds (never an empty array), classifies the failure with the single
  `classifyStoreQueryFailure` vocabulary (`relation-absent` / `permission-refused` / `connection-unavailable` /
  `unknown` — structural fields only, never `params`, never connection material), and attaches it to the
  returned task under a non-enumerable symbol so `JSON.stringify`, `Object.keys`, spreads, the
  `task.json` mirror and the `task:updated` payload stay byte-identical. Only the `SELECT` degrades: a failing
  History `INSERT`/`UPDATE` still throws, and the RUFU-817 append proof still refuses an append that a
  *successful* read disproves. The strict readers stay strict by design — the `getTask`/`listTasks` hydration
  in `reads.ts` (the read *is* the command's purpose), `readTaskJsonImpl`, the in-transaction side reads in
  `task-mutation-ops.ts` (a failure there means the mutation did not commit), and the run/PR projections in
  `branch-and-pr-entities.ts` (no committed mutation behind them). A read that returns **zero rows because
  RLS filtered them** (a missing `fusion.project_id`/`fusion.project_bypass` GUC pair against migration 0093's
  `FORCE ROW LEVEL SECURITY` policy) is a blind-but-green empty History, not a failing read — a different
  condition owned by RUFU-930 (GUC documentation) and RUFU-1001 (read/monitor side); it is never "fixed"
  by the degradation seam.

### Backfill

0093 copies each existing `tasks.log` array into `project.task_log_entries`, derives each card's rollup from the
legacy array with RUFU-615's own projection function, and writes one
`project.task_log_backfill_marker(project_id, backfilled_at, copied_entry_count)` row per project that has any
task — including projects whose arrays were empty, because "no mark" and "mark with zero copied entries" are
different answers to a later catch-up and the migration must not blur them.

Re-run safety is a **per-task probe, not a prefix rule**: the copy pass selects only tasks with
`NOT EXISTS (any row in task_log_entries for that task)`, so a task is copied whole or not at all and a re-run
adds nothing to a task that already has side rows. No row lock is taken (PostgreSQL refuses `FOR UPDATE` inside
a CTE, and the whole migration runs under the store's migration advisory lock).

The marker's second job is the **bounded boot catch-up** (`catchUpLegacyTaskLogEntries`, called from store init
in `lifecycle-ops.ts`). A daemon running the previous build appended to the legacy column until it was replaced,
so a legacy line stamped at or after this project's `backfilled_at` can exist in no other place. The catch-up
copies exactly those lines — never the whole array, which is what made the column expensive — and is a no-op
once every legacy array is older than the mark, which is the ordinary steady-state boot. Candidates are capped
at `TASK_LOG_CATCH_UP_TASK_LIMIT` (200) per pass so a backlog cannot delay readiness; the next boot takes the
rest. A project with no marker returns zero work rather than copying everything.

The exclusion is not a detail a reader may forget (RUFU-636): a card whose pre-cutoff History is the part that
matters can hold legacy lines the side table has never seen. That is why a log-free badge read may only treat a
missing timestamp as evidence after proving the side table is not behind its envelope author and that every
stamp the envelope names is present (`side-missing-named-timestamp`), and why a card with no side rows at all is
refused rather than repaired to zero — see the sufficiency contract above.

### Search vector scope (migration `0094_rufu_312_search_vector_scope.sql`)

Both tables carrying a task search vector — `project.tasks` and the `archive.archived_tasks` mirror — are
normalized to ONE generated expression, `to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(description,''))`:

- `id` left the vector: a UUID contributes hex/numeric lexemes no word query asks for, and id lookup is served
  by the literal substring arm.
- `comments::text` left the vector: a stored-generated column is recomputed whenever a source column is
  touched, so every comment write re-deparsed that card's whole comment history and re-keyed its GIN entries on
  the hottest write path a card has. Comment bodies stay findable — `buildTaskSearchPredicate` (and its archive
  twin `buildArchiveSearchPredicate`) OR a literal ILIKE arm over the raw columns.
- `'simple'` is not incidental: the query path binds `FTS_TS_CONFIG = 'simple'`, and an `english`-built column
  under a `simple` query does not error, it answers "no results". The pairing is asserted on both sides by
  `task-search-vector-dictionary.pg.test.ts`, including a one-sided recall check against raw `ILIKE` for
  inflected words and a probe showing an english-stemmed tsquery under-recalling the shipped column.

The same predicate decides "is this column still non-canonical?" in the migration's own guard and in
`schema-applier.ts`'s staleness probe, so a repaired board does not pay a full-table rewrite on every boot.
Because PostgreSQL has no `ALTER COLUMN ... SET EXPRESSION` for generated columns, the repair is drop-and-re-add
and replays the captured `pg_get_indexdef` statements, which preserves an index's name, access method, and
storage parameters. The migration is silent on success — verify the shape from the catalog rather than from
engine logs:

```sql
SELECT n.nspname, c.relname, pg_get_expr(d.adbin, d.adrelid) AS expression
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE (n.nspname, c.relname) IN (('project','tasks'), ('archive','archived_tasks'))
   AND a.attname = 'search_vector' AND a.attgenerated = 's';

SELECT schemaname, tablename, indexdef
  FROM pg_indexes
 WHERE indexdef ILIKE '%search_vector%';
```

Both expression rows must read `to_tsvector('simple', ...)` over `title` and `description` and nothing else; a
row naming `comments` or `coalesce(id` is a table the staleness guard still considers non-canonical and will
re-repair on the next store open. The index list must contain one GIN per table (`idxTasksSearchVector`,
`idxArchivedTasksSearchVector`), because dropping the generated column drops the indexes on it and the
migration replays the captured definitions.

### Operator-only maintenance — deliberately NOT automated

RUFU-312 never runs any of the following, at boot, in a migration, or from a sweep. All three take an
`ACCESS EXCLUSIVE` lock or rewrite a table; they are scheduled decisions made by a human against a live board.

1. **Measure first.** What the change was worth, and what is left:

   ```sql
   SELECT pg_size_pretty(pg_total_relation_size('project.tasks'))                   AS table_total,
          pg_size_pretty(pg_total_relation_size('project.task_log_entries'))        AS history_table,
          pg_size_pretty(pg_total_relation_size('project.task_log_rollup'))         AS rollup_table;

   SELECT pg_size_pretty(sum(pg_column_size(log))) AS log_payload,
          count(*) FILTER (jsonb_typeof(log) = 'array' AND jsonb_array_length(log) > 0) AS cards_with_legacy_history
     FROM project.tasks
    WHERE deleted_at IS NULL;

   SELECT count(*) AS projects_copied FROM project.task_log_backfill_marker;
   ```

   `cards_with_legacy_history` is the population that still needs the legacy column, and it is the number that
   decides step 3 below — not a maintenance window.

2. **Reclaim the space the old shapes produced.** After 0094 rewrites each task table and rebuilds each GIN,
   the dead tuples and the old expression's toast remain in the heap until the table is rewritten:

   ```sql
   VACUUM (FULL, ANALYZE) project.tasks;          -- ACCESS EXCLUSIVE: nothing reads or writes during it
   VACUUM (FULL, ANALYZE) archive.archived_tasks;
   -- On a board that cannot stop: pg_repack(1) does the same rewrite without the long lock.
   ```

   Re-run 0094's effect before judging it: a table that already carries the canonical expression is skipped
   entirely by the guard, so only the first pass after the upgrade pays the rewrite.

3. **Do NOT drop `project.tasks.log` yet.** This is a *code* prerequisite, not a maintenance window. Detail reads
   still merge the legacy prefix, so dropping the column deletes the History of every card that predates
   0093 — provably, and with no way back. The safe order is: (a) confirm the copy,
   `select count(*) from project.task_log_backfill_marker;` plus a spot-check that a pre-0093 card's earliest
   History line exists in `project.task_log_entries`; (b) ship the change that stops reading the legacy prefix;
   (c) only then `ALTER TABLE project.tasks DROP COLUMN log;` — and expect `task-log-side-table.pg.test.ts`,
   `task-log-projection-pairing.test.ts`, and the `TASK_COLUMN_DESCRIPTORS` entries to name every reader that
   still needs it.

**The storage policy of `project.tasks.log` is settled and is not a maintenance knob.** Measured 2026-11-18
(RUFU-634, on a scratch copy of the reference database): the column ships as **EXTENDED** -
`attstorage = 'x'`, which is also `jsonb`'s own `pg_type.typstorage` default - and its stored values are
pglz-compressed (`pg_column_compression(log) = 'pglz'`; 53.1 MB stored against 189.6 MB of text). Nothing
may add `ALTER TABLE project.tasks ALTER COLUMN log SET STORAGE ...`, to a migration or to the list above,
because the option was priced and rejected on numbers: `SET STORAGE EXTERNAL` costs **+150 % on the
column's TOAST relation** (125 435 904 -> 314 040 320 B) to save 5.6 ms on the one read that still touches
the column; the `ALTER` itself changes **zero** bytes without a value rewrite; and `VACUUM (FULL,
ANALYZE)` - step 2 above - copies the existing chunks **by reference** (identical chunk count, witness
still `pglz`), so a storage-class migration would do nothing on an installed database unless it also
rewrote every card's History. `SET STORAGE PLAIN` is worse than useless: PostgreSQL accepts the `ALTER`
and then refuses every later write to a fat row (`ERROR: row is too big`). The full measurement, the
read-shape table, the recipe, and the priced residual (53 101 171 B = 42.9 % of live-row column payload;
`DROP COLUMN` plus a rewrite returns ~57 MB, 0.8 % of a 7 GB board) are in
[`docs/solutions/performance/task-log-storage-policy-pricing.md`](solutions/performance/task-log-storage-policy-pricing.md).

If the board was restored from a backup taken *before* 0093 ran, the marker is what makes the re-run safe: the
copy pass selects only tasks that have no side rows yet, so a restored copy cannot double-insert a card's
History.

## 4) Legacy SQLite Tables Inventory (`packages/core/src/db.ts`, migration reference)

| Table | Purpose |
|---|---|
| `tasks` | Core task metadata and JSON-backed nested fields (`queueBoost`, dependencies, steps, log, attachments, comments, model overrides, workflow results, merge details, assignment, mission linkage). The legacy `priority` column survives as inert historical data: FN-509 removed every reader and writer, and nothing may re-emit it as a task field, migrate it into a Boost, copy it onto a new task, or sort by it. |
| `branch_groups` | Durable PostgreSQL shared-branch group records keyed by project plus `BG-*` id, with source linkage (`mission`/`planning`/`new-task`), branch/worktree metadata, optional PR tracking fields, lifecycle status, and per-group `autoMerge` override. These rows are authoritative after restart; task `sourceMetadata.fusionBranchContext.groupId` values should point at real `BG-*` rows, and stale references are cleared through `TaskStore.setTaskBranchGroup(taskId, null)` / `POST /api/branch-groups/assign` rather than direct SQL edits. |
| `mergeQueue` | Durable merge handoff queue keyed by `taskId`. Stores enqueue ordering (`enqueuedAt`), single-owner lease state (`leasedBy`, `leasedAt`, `leaseExpiresAt`), and retry diagnostics (`attemptCount`, `lastError`). Leasing uses the shared FN-509 queue order applied to the JOINED task row — an effective Boost first, then task arrival oldest-first — so a manually requested merge keeps its result promise and permissions but no longer overtakes work that has waited longer. Its own `priority` column is inert historical data. Expired leases are recoverable without incrementing attempts. FN-5242 adds the persistence/lease primitive; FN-5241 and FN-5243 wire executor enqueue + merger consumption. |

FN-5240/FN-5241/FN-5242 establish the handoff invariant: the only legal executor/self-healing path into `in-review` after execution finishes is `TaskStore.handoffToReview(...)`. That helper runs the column move, `mergeQueue` insert, and handoff audit fan-out inside one `BEGIN IMMEDIATE` transaction so observers never see `column = "in-review"` without the matching queue row. Direct `moveTask(taskId, "in-review")` writes remain allowed for explicit non-handoff/test paths but emit `task:handoff-invariant-violation` run-audit events unless the caller opts into the narrow allowlist flag.

The `tasks.githubTracking` JSON column stores per-task GitHub tracking state (`enabled`, optional `repoOverride`, linked issue metadata, and `unlinkedAt`). It is additive and default-off; imported-source issue metadata remains in `issueInfo` / `sourceIssue`. Behavior wiring (issue creation/lifecycle sync and UI surfacing) lands in FN-3870/FN-3873/FN-3874.

The `tasks.sourceIssueClosedAt` column (migration 122) backs `TaskSourceIssue.closedAt`, a nullable ISO-8601 timestamp for the originating external issue's real close time. Going forward, the GitHub source-issue reconciler fills it when it closes the linked issue itself or observes GitHub's `closed_at`/`closedAt` value. Historical GitHub-imported Complete rows or cold-archive snapshots that still have `NULL` can be filled retroactively by the optional manual `POST /api/git/github/backfill-source-issue-closed-at` sweep, now exposed as **Backfill exact close times** in the Command Center GitHub area's Fixed by Fusion card. The sweep is idempotent, paginated, writes only real GitHub `closed_at` values, reports `scanned`/`filled`/`skipped`/`errors`, and never overwrites an existing timestamp or runs automatically. Command Center "Fixed by Fusion" analytics read this exact timestamp when available and fall back to `updatedAt` only when it has not been observed.

The `tasks.tokenUsage*` columns store cumulative per-task token usage for analytics. Reuse/resume-capable sessions capture their cumulative-token snapshot when bound to a task and persist only later deltas, so usage from prior tasks never inflates the current task. `tokenUsageModelProvider` and `tokenUsageModelId` are analytics-only snapshots of the actually-used runtime model recorded when usage is accumulated; they let Command Center group and price resolved-via-settings usage by provider/model without writing the task-level `modelProvider` / `modelId` own-model override fields that control future model resolution. Cost attribution reads the snapshot first and falls back to the legacy own-model columns for pre-snapshot rows.

The nullable `tasks.tokenUsagePerModel` JSON column (migration 125) stores the per-task, per-runtime-model breakdown behind those cumulative totals. Each bucket records provider/model, token counts, and first/last use timestamps. Command Center model/provider analytics expand these buckets so multi-model tasks appear under every model they actually used; task-level totals, cost, time series, node grouping, and agent grouping still read the top-level aggregate so grand `nTasks` is not double-counted. Empty, missing, or malformed per-model JSON falls back to the legacy single-snapshot grouping path.

The `task_commit_associations.additions` and `task_commit_associations.deletions` columns (migration 123) store nullable merge-time git shortstat counts for the associated commit. Command Center Productivity uses `SUM(additions + deletions)` as the Lines changed source when at least one in-range association has non-null stats, then derives estimated `hoursSaved` as `round(loc / HUMAN_LINES_PER_HOUR, 1)`. `NULL` means stats were unknown or unavailable for that association, not zero; ranges with no non-null stats keep the unavailable `—` sentinel for both LOC and hours saved instead of reporting `0`. Historical rows created before diff-stat capture can be backfilled from local git with the explicit operator action `POST /api/command-center/productivity/backfill-loc` (dry-run by default). The backfill only updates rows where both columns are `NULL`; it validates commit SHAs before invoking git, leaves malformed or locally unavailable commit objects as `NULL`, and never overwrites already-populated stats.

The `tasks.cumulativeActiveMs` and `tasks.executionCompletedAt` columns are the Command Center Productivity task-duration source. Duration analytics select `column = 'done'` tasks completed in the requested range (`executionCompletedAt`) and include only positive `cumulativeActiveMs` values, then compute completed count, average, median, p90, and total active execution time. Missing, zero, or historical untracked duration values remain unavailable (`—`) rather than being serialized or rendered as `0`.
| `config` | Single-row project configuration (`nextId`, settings payload, workflow step counters). |
| `workflow_steps` | Workflow step definitions (`prompt`/`script`) with phase, template metadata, and model overrides. |
| `activityLog` | Per-project activity/event log with timestamp/type/task indexes. |
| `task_commit_associations` | Commit-to-task-lineage associations for canonical and legacy landed-commit attribution. Includes nullable `additions`/`deletions` diff-stat columns captured at merge time or by the explicit NULL-only local-git backfill for Command Center Productivity LOC and derived estimated `hoursSaved`; `NULL` means stats unknown, not zero. |
| `archivedTasks` | Archived task snapshots (compact JSON payload + archive timestamp). |
| `automations` | Scheduled automation definitions, run state, and run history. |
| `agents` | Agent registry/state/task assignment metadata. |
| `agentHeartbeats` | Heartbeat run events linked to agents (`agentId` FK cascade). |
| `approval_requests` | Durable approval request records: requester actor snapshot, target action payload (category/action/resource/context), lifecycle status (`pending`/`approved`/`denied`/`completed`), optional task/run context, and requested/decided/completed timestamps. |
| `approval_request_audit_events` | Append-only audit trail for approval requests. PostgreSQL uses the physical `(project_id, id)` identity, while public `ApprovalRequestStore.getAuditHistory` scopes bound audit-history reads; Command Center analytics remains intentionally unbound-tolerant. The ownership trigger normalizes only NULL/exact `''`, so a whitespace-only binding is stored literally. IDs are deterministic `aprevt-<eventType>-<requestId>-<createdAt>` values: request identity and lifecycle guards ensure one same-type event per request/timestamp within a partition, while different event types are distinct; history ties use lifecycle rank before ID. Rows store event type (`created`/`approved`/`denied`/`completed`), immutable actor snapshot, and optional note. |
| `secrets` | Encrypted secret KV rows (`key` unique) with raw BLOB `value_ciphertext` + per-row random `nonce` (AES-256-GCM), per-secret `access_policy` CHECK (`auto`/`prompt`/`deny`), env-materialization metadata (`env_exportable`, `env_export_key`), and read-audit fields (`last_read_at`, `last_read_by`). Plaintext is never written to the database. |
| `task_documents` | Task-scoped document metadata/content keyed by `(taskId, key)` with current revision pointer. |
| `task_document_revisions` | Immutable revision history for task documents (content snapshots by revision). |
| `artifacts` | Artifact registry metadata for inline text and on-disk media artifacts. Stores type/title/description, MIME type/size, author identity, optional task linkage, metadata JSON, inline `content`, relative `uri`, and timestamps; binary media bytes live under task or registry `artifacts/` directories instead of SQLite. |
| `__meta` | Schema version + monotonic `lastModified` change detector, plus one-time bootstrap metadata such as `bootstrappedAt` and `projectIdentity`. |
| `goals` | Strategic intent records (`title`, optional `description`, `status`, timestamps) that can outlive mission timelines. |
| `mission_goals` | Many-to-many join between missions and goals with composite PK `(missionId, goalId)`, `createdAt`, and cascade-delete foreign keys to both parents. |
| `missions` | Mission-level planning hierarchy root. |
| `milestones` | Milestones under missions, including dependency lists and validation state. |
| `slices` | Slices under milestones with plan-state/activation metadata. |
| `mission_features` | Features under slices with optional task linkage and execution-loop counters/state. |
| `mission_events` | Mission event log with ordered sequence numbers and metadata payloads. |
| `plugins` | Plugin registry, lifecycle state, dependency metadata, and settings blobs. |
| `routines` | Routine definitions (trigger config, steps/command, catch-up policy, run history, and persisted `agentId` ownership metadata). Legacy databases missing routine fields (including `agentId`) are backfilled during init-time compatibility migration. |
| `roadmaps` | Roadmap plugin metadata (owned/registered by `plugins/fusion-plugin-roadmap`). |
| `roadmap_milestones` | Milestones within roadmaps (`roadmapId` FK), owned/registered by roadmap plugin schema hooks. |
| `roadmap_features` | Features within roadmap milestones (`milestoneId` FK), owned/registered by roadmap plugin schema hooks. |
| `project_insights` | Extracted project insights with fingerprint-based deduplication and provenance metadata. |
| `project_insight_runs` | Insight extraction run history with durable lifecycle metadata (`lifecycle` JSON includes terminalReason/cause, failureClass, retryable flag, cancellationRequestedAt, timeoutAt, retry lineage fields). Terminal rows are immutable for state transitions. |
| `project_insight_run_events` | Append-only per-run lifecycle trail (`seq`, `type`, `message`, optional `status`/`classification`/`metadata`) used by cancel/retry/timeout auditing and API inspection. |
| `todo_lists` | Project-scoped todo list metadata (`projectId`, title, created/updated timestamps). |
| `todo_items` | Todo list items (`listId` FK) with completion state, completion timestamp, and deterministic `sortOrder`. |
| `ai_sessions` *(migration-created)* | Persisted AI interactive sessions (planning/interview/subtask) with status and conversation history. Deletion is final within a bounded tombstone window (FN-7949) — see below. |
| `messages` *(migration-created)* | Inter-agent/user message mailbox storage with an `archived` flag; archived mail is retained for restore but excluded from default mailbox reads and unread counts. |
| `agentRatings` *(migration-created)* | Agent performance ratings (1-5), optional reviewer metadata, and run/task attribution. |
| `chat_sessions` *(migration-created)* | Chat session metadata (agent/project/model/status/title timestamps). |
| `chat_messages` *(migration-created)* | Chat message history per session (`role`, `content`, thinking output, metadata). The `(session_id, created_at DESC, id DESC)` recency index serves sidebar previews as one index-backed `LIMIT 1` lookup per session. Content search likewise returns one projected preview row per matching session; its `ILIKE` filter is not index-assisted, so each session walk remains bounded by that session's messages. |
| `chat_rooms` *(migration-created)* | Room metadata (`name`, `slug`, `description`, `projectId`, `createdBy`, status and timestamps). |
| `chat_room_members` *(migration-created)* | Room membership map with composite PK `(roomId, agentId)` and role (`owner`/`member`). |
| `chat_room_messages` *(migration-created)* | Room message history with `senderAgentId`, JSON `mentions`, attachments/metadata blobs, ordered by `createdAt`. |
| `runAuditEvents` *(migration-created)* | Run audit trail events across database/git/filesystem mutation domains. |
| `mission_contract_assertions` *(migration-created)* | Milestone contract assertions used by mission validator workflows, including nullable `sourceFeatureId` for the store-managed per-feature assertion owner. |
| `mission_feature_assertions` *(migration-created)* | Many-to-many links between mission features and contract assertions. |
| `mission_validator_runs` *(migration-created)* | Validator run records for mission feature loop execution. |
| `mission_validator_failures` *(migration-created)* | Assertion failure records captured during validator runs. |
| `mission_fix_feature_lineage` *(migration-created)* | Source↔fix feature lineage for auto-generated mission fix features. |
| `research_runs` | Research run state (query, topic, status, lifecycle, sources, results, citations, events, exports, token usage). Supports project-scoped active-run uniqueness via `(projectId, trigger, status)` index. Terminal runs are immutable. |
| `research_exports` | Persisted export records for research runs (`runId` FK cascade). Stores format, content, and optional file path. |
| `research_run_events` | Append-only event log for research run lifecycle tracking (`runId` FK cascade, ordered by `seq`). Records status transitions, phase changes, step lifecycle, and failure classifications. |
| `experiment_sessions` | Experiment-loop session envelope for pi-autoresearch parity (`name`, metric definition JSON, status, current segment, baseline/best run pointers, kept run IDs, tags/metadata, timestamps). |
| `experiment_session_records` | Append-only ordered experiment records per session (`config`/`run`/`hook`/`finalize`) with per-session contiguous `seq`, segment number, JSON payload, and cascade delete via `sessionId` FK. |
| `eval_runs` | Eval run lifecycle state (status, trigger, scope, evaluation window boundaries, evaluated task IDs/counts, aggregate scores, provenance). |
| `eval_task_results` | Per-task eval outcomes linked to runs (`runId` FK cascade), including durable task snapshots and structured score payloads. `categoryScores[]` stores canonical per-category fields (`category`, `deterministicScore`, `aiScore`, `finalScore`, `weight`, `band`, `rationale`, `evidence[]`), plus `overallScore` derived from category finals. Also stores deterministic/AI signal payloads, summary rationale, structured follow-up suggestions (`suggestionId`, `dedupeKey`, recommendation, lifecycle state, suppression fields, optional `createdTaskId` linkage), and a bounded `TaskEvaluationEvidenceBundle` (fixed source-order groups, capped entry counts, max 500-char excerpts with truncation marker) embedded in result metadata for backward-compatible persistence. |
| `eval_run_events` | Append-only eval run event trail (`runId` FK cascade, ordered by `seq`) for orchestration/debug auditing and downstream API/UI drill-down. |

### AI session delete tombstones (FN-7949)

/*
FNXC:AiSessionStore 2026-07-13-00:00: Deleting a Planning Mode session while its background generation was still in flight let the session silently reappear moments later. Root cause: `runGenerationWithTimeout`'s `Promise.race` (in `planning.ts`, and the equivalent wrappers in `subtask-breakdown.ts`/`mission-interview.ts`/`milestone-slice-interview.ts`) only stops the *caller* from awaiting the in-flight `session.agent.session.prompt()` call — it does not cancel it. A straggling `persistSession(...)`-style `upsert()` call landing after the row was deleted would silently re-INSERT it and re-broadcast `ai_session:updated`.
*/

`AiSessionStore.delete()` / `deleteByIdAndType()` / the bulk `cleanupOld()` / `cleanupStaleSessions()` paths now record a delete tombstone (`id -> deletion timestamp`) alongside removing the row. `AiSessionStore.upsert()` checks that tombstone first: a write for an id deleted within the last `DELETE_TOMBSTONE_TTL_MS` (10 minutes — generously longer than any realistic straggling generation write) is dropped without touching PostgreSQL and without emitting `ai_session:updated`. This closes the resurrection race for every `AiSessionType` producer that shares the store (`planning`, `subtask`, `mission_interview`, `milestone_interview`, `slice_interview`), not just the originally reported Planning Mode case.

A normal delete with no in-flight generation, and a genuinely new session that reuses a brand-new distinct id, are both unaffected — the guard only applies to writes for the *exact* id that was just deleted. Tombstone entries are pruned lazily (on tombstone check) and piggyback pruning on the existing `cleanupStaleSessions()` cadence, so the in-memory tombstone map cannot grow unbounded on a long-running server. See `packages/dashboard/src/ai-session-store.ts` (`upsert()`, `isTombstoned()`, `pruneExpiredTombstones()`).

### Legacy Central SQLite Tables Inventory (`packages/core/src/central-db.ts`, migration reference)

| Table | Purpose |
|---|---|
| `secrets_global` | Global-scope counterpart of `secrets`, stored in `~/.fusion/fusion-central.db`; encrypted KV rows with BLOB `value_ciphertext` + per-row random `nonce` (AES-256-GCM), `access_policy` CHECK (`auto`/`prompt`/`deny`), env metadata (`env_exportable`, `env_export_key`), read-audit fields (`last_read_at`, `last_read_by`), and unique index on `key` (plaintext is never persisted). |

### Schema self-heal on init

`Database.init()` runs versioned migrations first, then checks `__meta.schemaCompatFingerprint` against a process-local fingerprint derived from `SCHEMA_VERSION` plus the canonicalized table declarations from `SCHEMA_SQL` and `MIGRATION_ONLY_TABLE_SCHEMAS`.

- **Fingerprint match:** skip the expensive column-reconciliation walk, but still run the cheap idempotent side effects that must always happen on open (for example `CREATE INDEX IF NOT EXISTS ...` and routines NULL backfills).
- **Fingerprint absent or mismatched:** run the full schema-compatibility reconciliation pass, unioning table definitions from `SCHEMA_SQL` plus `MIGRATION_ONLY_TABLE_SCHEMAS` and backfilling missing columns on tables that already exist, then persist the new fingerprint.

Invariant: after init, every declared column for covered tables exists regardless of `__meta.schemaVersion` whenever the fingerprint is stale or missing, preventing legacy drift from causing `no such column` regressions on newly added fields while keeping unchanged-schema opens fast.

### Legacy project identity row (`__meta.projectIdentity`, migration reference)

Pre-cutover `.fusion/fusion.db` files stored the canonical central registry identity in `__meta.projectIdentity` as JSON:

```json
{ "id": "proj_0123456789abcdef", "createdAt": "2026-05-21T12:00:00.000Z", "firstSeenPath": "/abs/project/path" }
```

The PostgreSQL-era runtime writes `.fusion/project.json`. Startup reads this legacy SQLite identity only during migration/reattachment, then preserves the same `projectId` instead of minting a new one.

---

### Chat rooms (migration 70)

`ChatStore` now persists room chat data across three tables: `chat_rooms`, `chat_room_members`, and `chat_room_messages`.

- `chat_rooms` stores canonical room identity (`id`, normalized `name`, unique `slug` scoped by `projectId`), metadata (`description`, `createdBy`), lifecycle status, and timestamps.
- `chat_room_members` links agents to rooms via composite primary key `(roomId, agentId)` and tracks `role` plus `addedAt`.
- `chat_room_messages` stores room history with message role/content, optional `thinkingOutput`, JSON `metadata`, JSON `attachments`, optional `senderAgentId`, and JSON `mentions`.
- Foreign keys from members/messages to `chat_rooms(id)` use `ON DELETE CASCADE`, so deleting a room automatically removes memberships and room message history.

## 5) Issues Found

1. **Theme dual-storage sync gap**  
   - **Severity:** High  
   - **Affected:** `hooks/useTheme.ts`, `App.tsx`, `SettingsModal.tsx`, global settings API (`/api/settings/global`)  
   - **Problem:** Theme is persisted in both localStorage (`kb-dashboard-theme-mode`, `kb-dashboard-color-theme`) and backend global settings (`themeMode`, `colorTheme`), but app bootstrap uses localStorage-only theme hydration. If backend and browser cache diverge, cross-device consistency breaks.  
   - **Recommended fix:** Make backend global settings the source of truth (or explicitly define local cache precedence + bidirectional sync strategy and conflict resolution).

2. **Draft persistence quota exhaustion (#3477) — resolved**
   - **Severity:** Medium
   - **Affected:** `kb-quick-entry-text`, `kb-inline-create-text`, `kb-planning-last-description`, `kb-subtask-last-description`, `kb-mission-last-goal`
   - **Resolution:** Scoped writes are throw-safe and retry after exact-key eviction; repeated quota failures reclaim stale other-project volatile drafts and stale dashboard SWR envelopes. Free-text drafts are capped at 64,000 bytes and remain in memory when they cannot be restored, so **Clear local data** is no longer a workaround for draft-driven saturation.

3. **Project-unscoped localStorage keys in multi-project UX state**
   - **Severity:** High  
   - **Affected:** `App.tsx`, `ListView.tsx`, `QuickEntryBox.tsx`, `InlineCreateCard.tsx`, `AgentsView.tsx`, `useTerminalSessions.ts`, `useAgentHierarchy.ts`, `UsageIndicator.tsx`  
   - **Problem:** Many keys are global (`kb-dashboard-task-view`, `kb-dashboard-list-*`, `kb-dashboard-selected-tasks`, `kb-quick-entry-text`, `kb-inline-create-text`, `kb-terminal-tabs`, etc.) and are reused across projects. This can leak preferences/drafts/selections between projects unexpectedly.  
   - **Recommended fix:** Namespace project-specific keys with `projectId` (e.g., `kb:{projectId}:dashboard-list-columns`). Keep only true global prefs unscoped.

4. **`kb-dashboard-selected-tasks` can carry stale selections across projects**
   - **Severity:** Medium  
   - **Affected:** `components/ListView.tsx`  
   - **Problem:** Selected task IDs persist globally. In multi-project setups with overlapping ID patterns, stale selections can reappear and affect bulk operations unexpectedly.  
   - **Recommended fix:** Project-scope this key, and/or treat selection as in-memory/session-only state.

5. **Terminal session persistence stores operational identifiers in localStorage**
   - **Severity:** Medium  
   - **Affected:** `hooks/useTerminalSessions.ts` (`kb-terminal-tabs`)  
   - **Problem:** Session IDs and tab metadata persist client-side and are not project-scoped. This is operational state better owned by backend/session layer; stale tabs also survive cache until cleanup logic runs.  
   - **Recommended fix:** Move terminal tab/session state to server persistence (or at minimum sessionStorage + project scoping + TTL/versioning).

6. **Current project persistence stores full `ProjectInfo` object (includes filesystem path)**
   - **Severity:** Medium  
   - **Affected:** `hooks/useCurrentProject.ts` (`kb-dashboard-current-project`)  
   - **Problem:** Storing full project objects increases drift risk and stores more data than needed (including local path).  
   - **Recommended fix:** Persist only stable `projectId`; resolve current object from backend project list each load.

7. **Draft persistence is local-only (device/browser-bound)**
   - **Severity:** Medium  
   - **Affected:** `modalPersistence.ts`, `QuickEntryBox.tsx`, `InlineCreateCard.tsx`  
   - **Problem:** Planning/subtask/mission/task-entry drafts are lost on storage clear or browser/device switch.  
   - **Recommended fix:** Keep local quick-draft behavior, but add optional server-backed drafts (short TTL) for continuity.

8. **Settings scope key lists drift from interfaces**
   - **Severity:** Medium  
   - **Affected:** `packages/core/src/types.ts`, `store.ts`, `routes.ts`, `SettingsModal.tsx`  
   - **Problem:** `GLOBAL_SETTINGS_KEYS` (14) omits `setupComplete`, `favoriteProviders`, `favoriteModels`; `PROJECT_SETTINGS_KEYS` (52) omits 9 project interface keys (`strictScopeEnforcement`, `buildRetryCount`, `buildTimeoutMs`, `autoUnpause*`, `maintenanceIntervalMs`, `scripts`, `setupScript`). This creates scope-classification and patch-filter inconsistencies.  
   - **Recommended fix:** Generate key lists from schema/interface source (or enforce parity tests) to prevent drift.

9. **`fn-agent-view` shared by two UIs with different supported modes**
   - **Severity:** Low  
   - **Affected:** `AgentsView.tsx`, `AgentListModal.tsx`  
   - **Problem:** Both share the same key, but one surface supports `tree` and the modal supports only `board/list`; behavior remains valid but coupling is implicit.  
   - **Recommended fix:** Decide intentional shared behavior and document it; otherwise split keys by surface.

10. **Workflow steps still persisted in config JSON compatibility path (known in-progress work)**
   - **Severity:** Low  
   - **Affected:** `config.settings/workflowSteps`, `db.ts` config table  
   - **Problem (historical audit):** Workflow step storage was tied to config blob structure; **FN-1201** moved it to a dedicated table before the PostgreSQL cutover.
   - **Recommended fix:** Preserve the dedicated PostgreSQL table and do not reintroduce config-blob coupling.

---

## 6) Recommendations (Prioritized)

### P0 — High impact / should do first

1. **Unify theme persistence contract**
   - Backend global settings should be canonical for multi-device consistency.
   - Keep localStorage only as startup cache, with explicit hydration/sync rules.

2. **Project-scope localStorage keys for project-specific UX state**
   - Scope at least: `kb-dashboard-task-view`, list settings (`columns`, `hide-done`, `collapsed`, `selected-tasks`), drafts, terminal tabs, agent hierarchy.
   - Preserve unscoped behavior only for truly global prefs (e.g., appearance if desired).

3. **Fix settings key parity drift (`*_SETTINGS_KEYS` vs interfaces)**
   - Add tests to fail when interface keys and key arrays diverge.
   - Prevent accidental mis-scoping and patch filtering anomalies.

### P1 — Medium impact

4. **Reduce persisted identity payloads**
   - Store only `projectId` for current project selection, not full object/path.

5. **Rework terminal tab persistence model**
   - Prefer server-managed tab/session restoration or at minimum short-lived, project-scoped client persistence with cleanup/versioning.

6. **Adjust selected-task persistence strategy**
   - Move selection to memory/session scope or project-scoped key with validation on project switch.

### P2 — Lower effort / UX polish

7. **Optional server-backed draft recovery**
   - Keep local fast drafts; add opt-in backend draft sync for cross-browser resilience.

8. **Clarify shared `fn-agent-view` semantics**
   - Either intentionally share and document, or split keys by surface.

9. **Complete FN-1201 workflow-step migration**
   - Keep as tracked in-progress storage hardening item.

---

## 7) Verification Checklist (for this audit)

- [x] All runtime localStorage keys in `packages/dashboard/app` cataloged
- [x] Theme dual-storage gap addressed
- [x] Current-project persistence behavior addressed
- [x] Planning/subtask/mission draft behavior addressed
- [x] ListView state scoping addressed
- [x] Terminal tab persistence addressed (`kb-terminal-tabs`)
- [x] QuickEntry expanded key addressed (`kb-quick-entry-expanded` legacy cleanup)
- [x] Agent hierarchy expand state addressed (`fn-agent-tree-expanded`)
- [x] Backend settings + API route inventory included
- [x] SQLite table inventory included
- [x] Known in-progress FN-1201 called out

## Legacy per-worktree SQLite DB hydration (historical)

The following section documents the retired SQLite runtime. PostgreSQL-backed worktrees do not create or hydrate authoritative `fusion.db` files.

Each git worktree has its own gitignored `.fusion/` directory, so `.fusion/fusion.db` is local scratch state per worktree. That isolation created a cross-task lookup gap: executor prompts that query sibling/dependency rows directly from the worktree DB could see empty results. FN-3840 documented the manual `ATTACH`/`INSERT OR REPLACE` recovery, and FN-3832 was the breaking case that surfaced this in production.

Fusion now auto-hydrates the worktree DB during executor startup at three points:
- after fresh worktree creation (including init/setup commands),
- when reusing an existing on-disk worktree for resume.

Hydration copies only:
- current task row,
- transitive dependency task rows (BFS, depth cap 5, max 50 unique task IDs),
- `task_documents` rows for that same task-id set,
- task-scoped `artifacts` metadata rows for that same task-id set.

Implementation uses in-process SQLite streaming (`DatabaseSync`), source-side `SELECT`, destination-side `INSERT OR REPLACE` inside a destination transaction. Column lists are built from source/destination schema intersection (`PRAGMA table_info`), so schema drift degrades gracefully (dropped columns are logged once, and defaults apply on destination-only columns).

Example shape of the destination write:

```sql
INSERT OR REPLACE INTO tasks (<shared-columns...>) VALUES (<placeholders...>);
INSERT OR REPLACE INTO task_documents (<shared-columns...>) VALUES (<placeholders...>);
INSERT OR REPLACE INTO artifacts (<shared-columns...>) VALUES (<placeholders...>);
```

Expected executor log entry on success:

```text
Hydrated worktree DB: 4 tasks, 12 task_documents, 3 artifacts
```

A concrete recovered failure mode now covered by tests: when a worktree directory exists but its local `.fusion/` scratch state is missing, opening `DatabaseSync(<worktree>/.fusion/fusion.db)` can fail with `unable to open database file`. Hydration now performs destination bootstrap (`mkdir -p .fusion` + schema init) and retries the destination open once before degrading.

Failure policy remains strict non-blocking for genuinely unrecoverable cases: hydration warnings are logged, but worktree creation/execution continues. Examples that still intentionally degrade include source DB missing, destination write-permission failures, and irreconcilable schema/open errors after bootstrap retry. Canonical task data remains the root project TaskStore DB; if an agent needs non-hydrated rows immediately, `fn_task_show` remains the canonical fallback path.

## Silent board-mutation write loss (FN-7730)

**Symptom:** board mutations issued through `fn_task_update` (and other pi-extension write
tools invoked from an executor agent session) appeared to succeed, but the change was never
visible on the project-root `.fusion/fusion.db` that the engine and dashboard read from — with
no error surfaced on any write path.

**Root cause — a DB-path resolution mismatch, not a WAL/durability defect.** Investigation
(see task FN-7730's `research` document for the full trace) disproved the WAL `-shm`-unavailable
and uncheckpointed-WAL/`.recover` hypotheses on a normally-writable POSIX filesystem: both
failure conditions were reproduced directly and confirmed to throw a loud SQLite error rather
than silently drop data with the `node:sqlite` bindings and `sqlite3` CLI version this repo
requires. The real defect was in **project-root resolution** for pi-extension tool calls
(`packages/cli/src/extension.ts`'s `resolveProjectRoot(cwd)` → `getProjectRootFromWorktree`
in `packages/core/src/pi-extensions.ts`):

1. `getProjectRootFromWorktree` matches the standard `.fusion/worktrees/<id>` path shape and the legacy `.worktrees/<id>` shape via hardcoded regex. New worktrees use the former, while the latter remains accepted for pre-existing paths when `worktreesDir` is unset. A project with a non-default `settings.worktreesDir` (an arbitrary relative/absolute location — common in containerized deployments) doesn't match either pattern.
2. The only remaining resolution path, `getProjectRootFromGitLinkedWorktree`, shelled out to
 `git rev-parse --git-common-dir`/`--git-dir` via `spawnSync`. A failing `git` invocation —
 missing binary in a minimal container image, Docker's "detected dubious ownership"
 `safe.directory` refusal on a bind-mounted repo owned by a different UID, or any other
 non-zero exit — returned `null` with **no thrown error** (by design, so a non-worktree `cwd`
 doesn't explode), but with no non-git fallback.
3. `resolveProjectRoot`'s caller then fell back to a naive upward walk for the nearest ancestor
 with a `.fusion` directory. Because the task's own worktree already has a locally-hydrated
 `.fusion/fusion.db` (see "Per-Worktree DB Hydration" above), the walk matched **immediately**
 at the worktree itself, never reaching the true project root.
4. Every subsequent write tool call for that agent session then silently landed in the
 throwaway, one-way-hydrated worktree-local `fusion.db` — never synced back to the project
 root — with zero error surfaced.

**Fix:** `getProjectRootFromGitLinkedWorktree` now resolves the linked-worktree relationship
directly from git's own on-disk metadata first — the worktree's `.git` file (`gitdir: <path>`)
plus its `commondir` sidecar, the same contract `git worktree add` writes — via plain
filesystem reads. This has **no subprocess dependency and is unaffected by the `git` binary's
availability or Docker UID/`safe.directory` permission checks**. The `git rev-parse` CLI path is
kept as a secondary fallback for any layout the filesystem parser can't resolve, preserving
prior behavior for those edge cases.

**Operator guidance:** if you suspect a write went to the wrong file, confirm which path a tool
session resolves by checking `.fusion/fusion.db` for a `mtime` change immediately after the
write in both the project root and (if applicable) the task's worktree directory. A
non-standard `settings.worktreesDir` combined with a broken `git` CLI in the execution
environment (missing binary, or `git config --global --add safe.directory '*'` not set for a
bind-mounted repo owned by a different UID) was the confirmed trigger; setting
`safe.directory` correctly or installing `git` resolves the underlying condition even without
this fix, and this fix additionally removes the dependency on that condition being addressed.
There is no data-recovery step needed once the resolver is fixed — no rows were corrupted, they
were written to (and remain recoverable from) the worktree-local `.fusion/fusion.db` if it still
exists on disk.

## Configuration revision history (FN-8282)

Configuration changes are immutable `project.configuration_revisions` snapshots. Rows are partitioned by `(project_id, id)` and address resources with structured JSON targets plus a canonical JSON target key; history reads are newest-first by owner, kind, and target. A database identity sequence deterministically breaks same-millisecond timestamp ties. Project settings, workflow setting values, routine definitions, and automation definitions record their PostgreSQL mutations within the same transaction, so a failed revision insert rolls back the configuration write. The legacy SQLite writers reject versioned configuration mutations before side effects: accepting a write without an atomically durable revision would violate the rollback contract.

User-global `~/.fusion/settings.json` history uses the reserved `__fusion_global_configuration__` owner identity rather than the project that initiated the write. Filesystem writes are serialized and stage a durable revision-intent file before replacing settings; a later mutation reconciles an interrupted intent by completing its journal append or restoring the old snapshot. When its revision append fails, the store restores the pre-write raw settings file before rejecting. `TaskStore.rollbackConfiguration()` exactly restores project/global/workflow snapshots; `RoutineStore` and `AutomationStore` expose the same rollback action for their stable-ID resources. Each rollback includes deletion/recreation semantics and appends exactly one forward revision marked `source: "rollback"`, rather than modifying history.

### Agent configuration revisions (RUFU-1116)

Agent configuration changes append immutable rows to `project.agent_config_revisions` under the composite key `(project_id, id)`; the whole revision is persisted as the `data` jsonb payload. Since RUFU-1116 the payload also carries:

- an additive `actor` key — a server-derived author with a closed `surface` enum (`dashboard`, `agent-tool`, `engine-heartbeat`, `engine-recovery`, `cli`, `seed`, `core-internal`, `unknown`), the acting `agentId` where one exists, and the `sessionId` where one is in scope. Identifiers only: never prose, names, or credential material.
- a `source` value derived from that surface (`user`/`agent`/`engine`/`system`/`rollback`), so an engine bookkeeping touch no longer persists the human `user` stamp.
- key-level `diffs` inside object-valued columns — a `runtimeConfig` edit yields one entry per changed key (`runtimeConfig.heartbeatIntervalMs`) with scalar values; untouched siblings are absent and a clobbered sibling appears as its own named entry.

No schema migration ships with the actor: both halves are additive jsonb keys inside the existing payload. Rows written before this contract carry `source: "user"` and a whole-object diff entry, and history is never rewritten or backfilled — readers (the `GET /api/agents/:id/config-revisions` routes, `getConfigRevision`, and `rollbackConfig`, which restores the whole `before` snapshot rather than replaying `diffs`) must handle both shapes permanently. Treat a missing `actor` as unknown, never as human.

### Dashboard project-selection restore state (FN-9526)

`dashboardCurrentProjectIdByNode` is persisted in global settings so a dashboard can restore the last project selected for its node. It is browser UI state, not operator configuration: it is excluded from immutable global-settings revision snapshots and diffs and from `settings:updated` Activity Log rows. Operator-configurable global settings retain their normal revision and Activity Log history; a mixed update records only the operator-visible setting change.

#### Historical selection-history remediation

Affected installations retain their existing history until an operator chooses to remediate it. Before any cleanup, take and verify a PostgreSQL backup, schedule a maintenance window, and measure the exact candidate set using structured records: identify `global-settings` revisions whose `diffs` array contains exactly one change with field `dashboardCurrentProjectIdByNode`, and Activity Log `settings:updated` rows whose structured metadata names only that key. Review representative rows and counts before deleting only those exact UI-state-only records. Do not use broad text matching that could remove a mixed operator-setting update.

Deleting rows does not immediately return disk space to the operating system. After validation, an operator must make the PostgreSQL vacuum and space-reclamation decision appropriate for their availability and backup requirements; Fusion never runs a destructive cleanup or `VACUUM FULL` automatically. `operationalLogRetentionDays` is project-scoped and does not safely govern the reserved global configuration owner, so it does not prune global configuration revisions. A general global-history retention or size-cap policy requires separate lifecycle, concurrency, recovery, and audit-retention design.

Direct chat tags are stored in the project PostgreSQL schema as `chat_tags` and `chat_session_tags`. Tags are normalized and project-scoped; assignment cleanup does not delete chat sessions.

## Task deletion lifecycle outbox

`project.task_lifecycle_events` is the write-only durable source for cross-process task lifecycle observation. The delete transaction conditionally claims the first `deleted_at` transition; only its winner writes the audit record and one outbox event. A concurrent loser re-reads the project-scoped deleted task in that transaction and has no writer-side audit, event, emit, or mailbox effect.

`task:entered-review` is the second event type. The store's move transaction records each crossing into the review lane — previous column, target column, entry timestamp, and the `moveSource` that names the path — so engine, scheduler, workflow-graph, completion-handoff, dashboard-drag, and CLI-bundle entries all leave the same committed evidence, because all of them funnel through one move implementation. Pre-existing entries are deliberately not backfilled: absent events mean no record was ever written, not that the card never entered review.

Events use `(project_id, seq)` and a deterministic `evt_` SHA-256 identity over project, event type, task ID, and occurrence timestamp. `project.task_lifecycle_event_seq` allocates that per-project sequence through a transactional counter upsert. Its lock is held until commit, so allocation order equals commit order, committed rows are in-order and gap-free, and rollback reverts the counter without consuming a number. Payloads are a discriminated union keyed on the event type: `task:deleted` carries task IDs, previous lane/status, deletion timestamp, resurrection/issue action, and actor ID fields; `task:entered-review` carries the task ID, previous column, target column, entry timestamp, and move source.

FN-8685 adds `task_lifecycle_consumer_registrations`, `task_lifecycle_consumer_cursors`, `task_lifecycle_consumer_receipts`, and `task_lifecycle_consumer_dead_letters`. Every table is scoped by project and consumer; receipts and dead letters use `(project_id, consumer_id, event_id)` uniqueness. Registrations provide durable liveness for retention. Retention runs from self-healing at most every six hours per project, is bounded to 5,000 rows per sweep, and does not prune rows unacknowledged by live consumers. If no identity is live, it only age-prunes events older than 30 days so a within-bound restart can catch up.

## Mission validator input memoization (FN-8694)

`project.mission_validator_runs.input_fingerprint` stores a nullable SHA-256 content address for eligible automatic validator runs. The address hashes UTF-8 bytes of `JSON.stringify(["mission-validation-input-v1", landedSha, provider, modelId, systemPrompt, userPrompt])`; the versioned array avoids delimiter ambiguity and ordinary prompt-template changes invalidate naturally. The `(project_id, feature_id, input_fingerprint)` index scopes lookup and admission, so history never crosses projects or features.

Automatic admission locks the project-scoped feature row, records a running row only for an admitted dispatch, and writes one `validation memoized` mission activity event for each suppressed running/pass/budget decision. Matching static passes are reused without fabricating a run. Matching failed rows consume the per-fingerprint budget; exhaustion records `loop_state = blocked` plus fingerprint/run/timestamp provenance and emits exactly one additional `validation-stuck` event for that feature/fingerprint. Repeated unchanged suppressions remain individually auditable but do not repeat the stuck event. Reaped `error` and `blocked` runs are transient and do not seed reuse or the failure count.

`project.agents.roles` is a normalized JSONB role-tag array. Migration `0045_fn_8764_multi_role_workflow_agents.sql` backfills it from legacy singular roles. `workflow_work_items` also persist the routed principal fence fields used for recovery and audit.

### Revision heartbeat and paging (FN-8852)

`engineLastActiveAt` is engine liveness bookkeeping, not operator configuration. It is a non-versioned project-settings key: revision diffs and stored snapshots omit it, while the live project setting remains written normally. Project-settings rollback overlays live non-versioned values over both modern stripped snapshots and legacy snapshots, so rollback cannot delete or resurrect a stale heartbeat. `appendConfigurationRevision` deliberately remains an unfiltered raw writer for migrations and legacy fixtures; a heartbeat-only rollback is rejected as already restored without writing.

Revision listing defaults to 100 rows and clamps `limit` to 1–500. The API accepts `limit` and `offset` and returns `hasMore`, determined by fetching `limit + 1` rows rather than a count query. Rows are ordered `createdAt DESC, sequence DESC`. Since history is append-only, rows appended between offset page requests can shift offsets and be observed twice; they are not silently skipped backwards.

### `project.memory_recall_records`

Project-scoped structured recall records for durable decisions, preferences, and solutions. The table uses the composite `(project_id, id)` key, row-level security, created-at indexes, and a named `(project_id, kind, content_hash)` exact-hash backstop. `graph_node_ids` stores graph cross-references; Memory Keeper merges new IDs under a per-record advisory transaction lock, so identifiers only grow and an unchanged union does not update the row.

- Knowledge-graph artifact: `<rootDir>/.fusion-knowledge/graph/` (`nodes.json`, `edges.json`, and `manifest.json`). This is deliberately outside ignored `.fusion` and may be committed at the operator's discretion.

### Embedded PostgreSQL on Windows — antivirus and the runtime-bin payload

If Windows startup reports `unknown error 4551` while loading an embedded PostgreSQL DLL such as `dict_snowball.dll`, antivirus quarantined part of `%USERPROFILE%\\.fusion\\embedded-postgres`. Add that directory as a Windows Security exclusion, restore the file from Protection history, and restart Fusion. Fusion verifies and automatically re-copies the runtime payload; see [Windows antivirus blocks an embedded PostgreSQL DLL](solutions/database-issues/windows-antivirus-blocks-embedded-postgres-dll.md).

### Bounded task-intake lookups

Recommendation proposal claims use the indexed `findTaskByProposalClaimId` read (`uqTasksProjectProposalClaimId`), and same-agent intake reads only matching source lineage (`idxTasksProjectSourceAgentId` and `idxTasksSourceParentTaskId`). Do not replace either read with a `listTasks()` scan. Workflow terminal flags for intake duplicate checks are derived from workflow definitions, not board rows. Guarded-intake near-duplicate checks must remain bounded to their candidates (the fallback is `limit: 50`) and must not hydrate the full board.

### External-block task metadata

Project task rows persist `external_block` as nullable JSONB. A non-null value records the obstacle origin, code, raw message, source, timestamp, and exact resume coordinates. Legacy/null rows hydrate as `externalBlock: undefined`; lifecycle reset clears the column.

Project task rows also persist `planning_failure` as nullable JSONB engine-owned planning retry evidence. It is never validated against workflow `fields`; legacy/null rows hydrate as `planningFailure: undefined`, and lifecycle reset clears the column.

### Database-wide task-ID claims (`central.global_task_id_claim`, RUFU-320)

`project.tasks` is keyed `(project_id, id)`, so one ID string can exist in two project partitions and both rows are live cards. `central.global_task_id_claim` is keyed on the ID string **alone** and records which project owns it, which is the only shape that can prevent the duplicate: a project-schema table must carry `project_id` in its primary key (forced RLS plus the project-key guards), and a composite claim key would permit the very state the table exists to forbid.

- Every task write seam (`insertTaskRow`, `insertTaskRowInTransaction`, `upsertTaskRowInTransaction`) claims the ID in the **same transaction** as the row, so a rolled-back create consumes nothing. A re-claim by the owning project is a legal no-op; a second project's write fails with `task-id-claim-owned-by-another-project` and creates no row.
- The claim's owner is the partition the row will actually land in: when JavaScript names none, the session's own `fusion.project_id` is read, because `fusion_assign_project_id` stamps the row from that GUC. A session naming no partition at all writes unclaimed, like a row that predates the table.
- Minting reads the minting project's **own** `project.config` for its prefix; the merged settings tier (daemon-wide `settings.json` under the project config) may name a namespace only for a store with no partition. A create that names a destination project other than its own partition refuses with `task-id-minting-partition-mismatch` and writes nothing.
- The allocator's floor and reservation loop also read central claims, so a number a sibling project already holds is **skipped, never refused**, serialised by a `pg_advisory_xact_lock` on the prefix namespace. Two-phase reservations hold the claim with `reservation_id` set and clear it on commit; an abort deletes the pending claim only when no row carries the ID.
- Migration `0096_rufu_320_global_task_id_claim` backfills claims for existing live and archived rows (`ON CONFLICT DO NOTHING`, so the first owner keeps the string) and records how many IDs already existed in more than one project in `central.__meta` under `rufu-320:cross-project-duplicate-task-ids`. It never renumbers a card, because an ID may be named in commits, branches, and documents.
- Those pre-existing collisions surface as the `cross_project_duplicate_id` task-ID integrity anomaly, reported from the side that does **not** own the claim, and a bare ID that resolves to live rows in several partitions raises `task-id-ambiguous-across-projects` naming every holder instead of returning whichever copy came first.
