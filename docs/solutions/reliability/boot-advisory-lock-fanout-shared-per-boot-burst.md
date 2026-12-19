---
title: "A boot fan-out queued N projects behind one exclusive cluster lock it only needed once"
date: 2026-11-28
category: reliability
problem_type: reliability
module: "@fusion/core, @fusion/engine, @fusion/dashboard"
component: postgres startup-factory / engine boot fan-out
tags:
  - advisory-lock
  - startup
  - multi-project
  - single-flight
  - in-process-memo
  - engine-lanes
  - capacity-probe
symptoms:
  - "after an engine restart, `journalctl --user -u fusion-engine.service` shows `Failed to start engine for project <id>` for most projects and none of them ever emits `ProjectEngine started for <id>` in that boot window"
  - "each of those failures carries `Timed out after 20000ms waiting for the fusion:sqlite-migration-state advisory lock`"
  - "`startup phase backend.applySchema: 20041ms` (or 20036/20535) appears once per losing project, while the winner's line reads a few hundred ms"
  - "`/api/health` answers `status: ok` and `engine.available: true` the entire time, because that key is machine-level truth"
  - "nothing per project says the lanes are down: the board shows the project, and its capacity number silently came from the registry snapshot"
cause: >
  `bootSchemaBackendOnce` called `applySchemaBaseline` on every project's boot, and that
  transaction's first statement takes `pg_advisory_xact_lock` on the migration-state key before it
  re-reads bookkeeping markers, runs the fixed built-in plugin hook set and the ownership audit. The
  payload is a fact about the database, not about the project, so N concurrent boots in one process
  serialized on one exclusive key to re-confirm what the process already knew - and the queue tail
  exceeded the 20 s a waiter is allowed.
resolution: >
  Let at most one boot schema verification per database endpoint run in a process at a time and let
  every boot that overlaps it join that pass (`ensureBootSchemaVerification`: single-flight join, no
  reuse of a completed pass, never a memoized refusal), and make the surviving failures attributable
  per project. A success is NOT cached: `applySchemaBaseline` is also the repair pass, and a boot
  outside the burst has to run it.
applies_when:
  - "a host runs more than one project against one PostgreSQL endpoint"
  - "a boot path takes a cluster-wide exclusive lock to read state that is not per-project"
  - "a startup cost repeats per project for work whose answer is identical across projects"
  - "a process-level memo is proposed for work that also WRITES or repairs, not only reads"
---

> **Update (RUFU-1272, 2026-12-18):** this document describes the per-process boot burst only -
> RUFU-1235 never crossed process boundaries, so a one-shot CLI verb still ran its own exclusive
> pass and always paid the pair. RUFU-1272 made that exclusive pass lazy:
> `applySchemaBaseline` now probes lock-free first and a green boot requests **neither key** of the
> pair (measured 0+0 request delta), so the sentence "a boot outside the burst performs its own
> uncontended exclusive pass" below still holds, but that pass no longer necessarily asks for the
> advisory pair. See `one-shot-cli-boot-asks-no-ddl-advisory-lock-rufu-1272.md`.

# Symptom

Five of seven projects on one production host lost their engine lanes on an engine restart. Measured
over the journal since the `18:20:43 CET` restart on 2026-11-26: **2 projects started, 5 failed**, and
the same refusal also appears four times in the three hours *before* that restart - so it is a boot
fan-out defect, not a release regression.

```
[runtime] Failed to start InProcessRuntime: startup-factory: failed to initialize PostgreSQL
  schema backend: Timed out after 20000ms waiting for the fusion:sqlite-migration-state advisory
  lock - another session is holding it
  <= Failed query: SELECT pg_advisory_xact_lock(hashtext('fusion:sqlite-migration-state'))
[runtime] Failed to start engine for project proj_e70af3a5554a4f03: startup-factory: SQLite ->
  PostgreSQL first-boot auto-migration failed (...): Timed out after 20000ms waiting for the
  fusion:sqlite-migration-state advisory lock
```

A second measurement on 2026-11-27 at `07:46:01 CET` (pid 1007129) put the timings on the record:
`backend.applySchema FAILED after 20041ms / 20036ms / 20535ms` for three projects, `Failed to start
engine for project proj_e70af3a5554a4f03` (a live 456-card board) at `07:46:45`, and no
`ProjectEngine started for proj_e70af3a5554a4f03` line for the following two minutes while its backoff
waited. The engine reported itself healthy throughout.

# How to tell this apart from a lock that is simply too short

The reflex is to raise `SCHEMA_MUTATION_LOCK_TIMEOUT_MS`. Two measurements say that is the wrong knob:

1. **The winners finish in a few hundred milliseconds.** The 20 s bound only binds the *queue*, and the
   queue exists because the process asked the same question N times. A raised bound converts this bug
   into a slower boot and hides every future genuinely stalled holder, which is the thing the bound
   exists to make loud.
2. **The loser and the holder are not the only shape.** One engine process reaches
   `createTaskStoreForBackend` per project from at least five places (engine capacity probe, in-process
   runtime store, hybrid executor, project manager, dashboard store resolver), so the fan-out is
   `projects x call sites`, not `projects`. A longer bound scales the same way.

Say "the bound is too short" only when a *single* acquirer legitimately needs more than 20 s of hold
time. That case is real here too - a first-boot `migrateSqliteToPostgres` on a sibling project can hold
the key for minutes - and it is *not* fixed by the memo. It is a genuine queue, and the honest answer is
the manager's existing bounded re-attempt plus a per-project state that names it.

# The fix

**Share the pass across the boot burst; never cache its result.** `packages/core/src/postgres/boot-schema-verification.ts`
owns `ensureBootSchemaVerification({ endpointKey, verify })`: it registers a pass for the endpoint *before*
running it, so every boot that arrives while it runs joins it instead of starting its own advisory-lock
wait, and it forgets the pass the moment it settles, so a boot outside the burst performs its own
uncontended exclusive pass. Nothing is remembered about a success and nothing about a refusal. `startup-factory.ts`
wraps only its boot call site, so every other `applySchemaBaseline` caller (the SQLite migrator, restore
reconcile, the pg test harness, and every `*.pg.test.ts`) still runs the full exclusive path
unshared. The exclusive applier remains the only writer of schema DDL, the plugin hooks and ownership
audit stay inside `acquireSchemaMutationLocks`, and the 20 s bound is untouched - the unit file
ratchets that constant so "raise it" cannot quietly become the fix.

Why joining is enough, and why caching is not: the 20 s bound binds a *wait*, and a wait inside one
process needs two passes alive at once. Registering the pass before it runs makes that impossible for
one endpoint, so no boot here can queue behind its own fan-out whatever the arrival schedule is - while
the boot that arrives alone still pays the (uncontended, sub-second) exclusive pass and therefore still
gets the applier's repair half.

The memo rules that kept this honest, from
`docs/solutions/reliability/in-process-memo-bounded-a-durable-invariant-rufu-547.md`:

- **Do not bound a memo wider than the invariant it protects.** The first cut of this seam cached a
  completed verification for the life of the process, and code review caught it. `applySchemaBaseline`
  is not just a read of database state: a version whose bookkeeping marker is missing is re-run, its
  GRANTs re-issued, drifted schema re-added. Caching the success deleted that repair for every boot after
  the first one in the process, so drift appearing later - an operator/DBA `REVOKE`, a
  `restore-migration-reconcile` un-stamp, a sibling process's migration, a manual `ALTER` - was never
  fixed by a boot hours into a long-lived engine's life. It also turned an existing pg test red: the
  restricted-runtime-role case in `startup-factory-integration.test.ts` boots one endpoint twice with a
  deliberate `REVOKE` plus a marker delete between the boots, both boots derive one endpoint key
  (`resolveBackend` sets `migrationUrl = runtimeUrl` unless `DATABASE_MIGRATION_URL` is set), and the
  second boot answered from the cache so the `GRANT` that lives in migration `0030` was never re-issued.
- **Key on the identity that does not churn.** The key is the credential-free endpoint identity
  (`deriveBootSchemaEndpointKey`: protocol-less `host:port/database`, unix-socket endpoints digested),
  never a project id, `rootDir`, or a raw connection string. Two roles against one database are one
  schema; a password must never become a map key or reach a log.
- **Never cache a refusal.** A lost race deletes its entry, so the next boot re-attempts. Caching a
  failure would have reproduced the original bug with a new name.
- **Model a restart as a genuinely fresh holder in tests.** The sharing is per process, so a supervisor
  restart re-verifies from scratch and cross-process contention still fails loudly. That is also why
  this is not a substitute for the exclusive path anywhere else.
- **An endpoint we cannot name is verified unshared** (`unresolved-endpoint:<uuid>`) rather than folded
  onto a default key, which would silently merge two databases.

**Make the survivors visible.** The re-attempt machinery already existed (RUFU-496: `recordStartFailure`,
`startBackoffDelayMs`, `isStartEligibleAfterBackoff`, `reconcile`). Three gaps stayed:

- the capacity probe swallowed its whole boot failure in an empty `catch`, so a project could spend 20 s
  failing to open its scoped store, run on a stale capacity number, and leave no trace at all;
- the consecutive failure count and the next-eligible instant were computed and exposed nowhere;
- no surface could say which named project has no engine.

All three are closed, and `/api/engine/status?projectId=...` now answers `reason: "start-failed"` with
`failureCount`, `nextAttemptAt`, and a `capacityProbe` block naming where a stale limit came from.
`/api/health` is deliberately unchanged: its `engine.available` is machine-level truth by contract, and
a project-level reading there would report every project dead on a `--no-engine` host.

# Verification

- `packages/core/src/__tests__/boot-schema-verification.test.ts` - single-flight join, **no reuse of a
  completed verification** (the code-review P0 guard), a refusal never remembered, the
  never-two-passes-at-once invariant under both the burst and the staggered arrival schedule, endpoint
  identity, and a **call-site guard** that reads `startup-factory.ts` and fails when its boot path stops
  routing through the seam. This file is the enforcing surface in CI: the pg gate names exactly three pg
  files, so the `.pg` file runs only in the non-blocking shards.
- `packages/core/src/__tests__/postgres/boot-schema-verification.pg.test.ts` - holder, loser, four
  concurrent boots sharing one pass, a later isolated boot still walking into the lock (the repair pass
  is not skipped), release. Run it wherever a PostgreSQL this process can authenticate to exists; a host
  whose port-5432 provenance it cannot prove skips it by design.
- `packages/core/src/__tests__/schema-mutation-lock-timeout.test.ts` - all three loud-rejection cases stay
  byte-identical. They are the proof that a stalled holder still fails loudly, and the sharing must not
  weaken that: each of the three acquires on its own with nothing else in flight, so it runs its own
  verification and still meets the holder. The unit file also ratchets the 20 s bound itself.
- Falsification, not just green: reverting the boot wiring turns exactly the two call-site guard cases
  red; removing the in-flight registration turns exactly the join cases red; reintroducing the success
  cache turns exactly the "remembers NOTHING about a completed verification" case red - which is the
  assertion that keeps this defect from coming back as an optimization.

# Why a probe-only skip was rejected

The tempting cheaper fix was to replace the exclusive verification with a lock-free "is the bookkeeping
table current?" read. `packages/core/src/__tests__/postgres/human-merge-approval.pg.test.ts` states the
rule that forbids it: *a stale bookkeeping marker must never be trusted alone*, because a delivery door
reading a column the database lacks would fail every merge, so the applier re-adds it on a missing
column - a marker-only skip would pass on a database whose marker is recorded and whose column has since
been dropped, and would thus skip the very self-heal the applier exists to perform. The shared
verification therefore stays an exclusive pass; only its concurrent repetition is removed, and the
self-heal a boot outside the burst performs is the reason the repetition is bounded to the burst rather
than eliminated for the life of the process.

# How the boot picks its endpoint key (RUFU-1251)

The boot call site does not choose its endpoint identity inline anymore. `deriveBootSchemaEndpointKeyForBackend`
(`packages/core/src/postgres/boot-schema-verification.ts`, the module that already owns endpoint identity)
encodes two rules the boot consumes as one expression:

- **The migration endpoint wins** (`migrationUrl ?? runtimeUrl`). This mirrors the pool construction in
  `connection.ts` (`const migrationUrl = backend.migrationUrl ?? runtimeUrl;`), and that coupling is the
  reason: the key must name the database the verification pass's `verify` closure actually walks. A host
  that points its migration and runtime connections at different databases is therefore verified against
  its schema database and never joins a runtime-only project's shared pass.
- **An endpoint that cannot be named gets a fresh key per boot** (`unresolved-endpoint:<uuid>`), so it
  verifies unshared instead of folding onto a default key. Two unnameable boots can never join each
  other's pass. Measured on the current tree the branch is defensive-only - the embedded lifecycle always
  supplies a `runtimeUrl` and external mode requires `DATABASE_URL` - and it is kept deliberately: the
  cost of folding would be a silently shared pass between boots whose endpoints are unknown to be equal.

What pins the rule is behavior, not source text. `boot-schema-verification.test.ts` exercises the function
directly - split-endpoint, runtime-only, migration-only, credential-variant siblings collapsing to one
key, and unnameable backends producing fresh keys that run their own `verify` with `hits` staying 0 under
both sequential and concurrent schedules - and a structural call-site ratchet still proves the boot
consumes the function (and that the `endpointKey` expression names no project or `rootDir` identity).
The two source-text regexes that used to match the old `schemaEndpointUrl` local were deleted on purpose:
they matched text, not behavior - a rename that changed nothing turned them red, and the precedence rule
they happened to pin was observable only as a literal match, never as a test outcome about which database
the boot verifies. Mutation proof
(RUFU-1251): flipping the precedence inside the function reddens exactly the two split-endpoint cases, and
replacing the unique fallback with a constant reddens exactly the three fallback cases.
