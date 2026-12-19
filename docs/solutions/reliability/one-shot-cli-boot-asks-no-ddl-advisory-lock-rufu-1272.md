---
title: "A one-shot CLI verb no longer pays the cluster DDL advisory pair on a healthy boot"
date: 2026-12-18
category: reliability
problem_type: reliability
module: "@fusion/core, @runfusion/fusion"
component: postgres schema-applier / startup-factory / advisory-locks
tags:
  - advisory-lock
  - startup
  - cli
  - lazy-acquisition
  - schema-probe
symptoms:
  - "`fn task comment <id> <text> --project <name>` exits non-zero with `startup-factory: backend.applySchema FAILED after 20068ms: Timed out after 20000ms waiting for the fusion:sqlite-migration-state advisory lock` and writes nothing, while the same command succeeds minutes later with no change except the lock holder"
  - "every one-shot `fn` CLI verb is a fresh process, so the per-process boot Verification dedup of RUFU-1235 never engages for it: each verb runs its own exclusive pass and always requests the pair"
cause: >
  `applySchemaBaseline` requested the cluster-wide advisory pair
  `fusion:sqlite-migration-state` + `fusion:schema-applier` as the FIRST statement of its
  transaction, before it was even allowed to read the record of what has already been applied.
  A verb that needs no structural change therefore paid a bounded 20 s wait for a lock it does
  not need, and losing that wait threw the whole boot.
resolution: >
  Candidate (c) of the CEO decision: `applySchemaBaseline` now runs a lock-free probe pass first
  (the same baseline body over a probe-mode handle whose execute whitelists read-only statements),
  and requests the advisory pair only when that pass found a gap. A healthy boot requests neither
  key - measured as a request-count delta of 0+0, not asserted. The locked pass re-runs the whole
  body under the pair, so a discovered gap is re-verified before anything is repaired.
applies_when:
  - "a one-shot CLI process boots against a database whose structure is already complete"
  - "a boot path takes a cluster-wide exclusive lock before reading state that turn out to be current"
  - "a skip decision is proposed that trusts a recorded marker set or hash instead of this run's live probes"
---

# Symptom

Production, 2026-11-30: `fn task comment <id> <text> --project <name>` failed twice in a row with
`startup-factory: backend.applySchema FAILED after 20068ms: Timed out after 20000ms waiting for the
fusion:sqlite-migration-state advisory lock - another session is holding it`, non-zero exit, nothing
written. The same command succeeded about five minutes later with no change except the holder.
Observed holder, twice: a session with `application_name=fusion-migration`, `idle in transaction`,
holding `SELECT pg_advisory_xact_lock(hashtext('fusion:sqlite-migration-state'))`. Version skew and
the planning-lane holders were excluded by the operator (different `hashtext` keys).

The structural cause: every `fn` CLI verb is a fresh process. RUFU-1235's
`ensureBootSchemaVerification` joins only *concurrently overlapping* boots inside one process and
deliberately remembers neither a success nor a refusal, so a one-shot verb always runs its own
exclusive pass - and that pass's first statement was the advisory pair, before any read.

# The fix (candidate (c): lazy pair acquisition)

`packages/core/src/postgres/schema-applier.ts` now splits `applySchemaBaseline` into two passes over
ONE body function (`runBaselineBody`) - no second copy of any marker read, compound probe, or
ownership audit:

1. **Probe pass, no lock at all.** `probeSchemaBaselineGap` (`schema-gap-probe.ts`) runs the body
   over a probe-mode handle. The handle's `execute` whitelists provably-read-only statements
   (normalized text must start with `SELECT` and carry no lock/session/row-lock/INTO/sequence
   tokens); anything else is refused as a write and recorded as a gap, so a misclassification can
   only over-request the lock, never unlock a write. The probe holds no transaction: every statement
   autocommits on the migration connection, whose pool is `max: 1` and has to hold the pair itself
   later.
2. **Locked pass, only on a gap.** The existing transactional body runs unchanged under
   `acquireSchemaMutationLocks`, re-verifying the whole body under the pair before any DDL. The
   marker reads re-run there - that re-run IS the second verification.

The probe's closed reason enum: `bookkeeping-table-absent`, `application-schema-absent` (any of
`project`/`central`/`archive` missing), `marker-set-incomplete`, `hook-predicate-red`,
`probe-unreadable`. **An unreadable probe is a gap, never "current"** - a probe that throws must
over-request the lock, and the locked pass surfaces the real error there. Absence of the bookkeeping
table is a gap (`to_regclass` catalog probe), never an equal head; the lock-free marker read
(`readAppliedMarkersLockFree`) never calls `ensureBookkeepingTable`, so no DDL rides the lock-free
path.

A healthy probe-skip boot returns `{ applied: false, pluginHooksRun: 0 }` - honest statements: no
structure was applied and no plugin DDL ran (the hooks' live predicates verified their effect
instead). `assertBinaryNotOlderThanDatabase(applied)` still runs over the probe's marker set, so the
stale-binary guard keeps firing in exactly today's situations. No cache, no memo, no recorded-head
comparison anywhere: the skip decision is this run's live probe verdict only (AGENTS.md RUFU-565).

## Refusal stays fatal, and now names the gap

A probe-found gap whose repair lock is then refused still fails the boot (rejected candidate (b)
must not reappear as an accidental non-fatal path). The same
`SchemaMutationLockTimeoutError` instance is re-thrown - `instanceof`, name, lockKey and the 55P03
cause chain all survive - with the probe's closed gap reasons appended to the message
(`... — schema repair needed (<reasons>); repair lock refused`) and exposed as a `schemaGaps` field
for the boot-stage payload. The gap reasons come from the probe's closed enum, never from error
prose.

## Measured request counts

`advisory-locks.ts` counts every `pg_advisory_xact_lock` request per key of the pair at the single
point `acquireBoundedAdvisoryXactLock` issues it (granted or timed out alike). `startup-factory.ts`
carries the per-boot delta into the existing phase attribution:

```
startup phase backend.applySchema: <N>ms (advisory lock requests: sqlite-migration-state=<a>, schema-applier=<b>)
```

and the `onBootStage({ phase: "applySchema" })` payload gains the same `advisoryLockRequests` field.

# Measured before/after (phase attribution, real startup path)

Measured 2026-12-18 through the real startup path (`createTaskStoreForBackend` with `onBootStage`
capture) against a fresh database on the provisioned disposable cluster at
`postgresql://localhost:25432`, booting twice per run (first boot = gapped database, second boot =
the same database now healthy). Before = base commit `e2d4529151` with the card's source files
temporarily reverted; after = delivered tree. Both runs executed in-turn; the scratch measurement
file was deleted before commit.

| Boot | Before (base) | After (RUFU-1272) |
|---|---|---|
| First boot, gapped database | applySchema 1466ms, pair always requested (no counter existed) | applySchema 1548ms, requests sqlite-migration-state=1, schema-applier=1 |
| Second boot, healthy database | applySchema 167ms, pair always requested | applySchema 155ms, requests sqlite-migration-state=0, schema-applier=0 |

On an uncontended local cluster the phase duration barely moves - the fix is not a faster healthy
boot but that a healthy boot no longer *requests* the contended pair at all (measured 0+0), so
engine load can no longer turn a DDL-free verb into a 20 s lock-timeout failure. The request count,
not the millisecond delta, is the AC2 evidence.

# Count baseline (AC1) - unchanged

Measured on the base commit `e2d4529151` and re-measured on the delivered tree - identical:

- marker reads (`= applied.includes(`): **105**
- compound live probes (`AlreadyApplied ||`): **35**
- the single `} else {` ownership audit block: **1**
- `assertBinaryNotOlderThanDatabase(applied)` call sites: **1**

The card's spec quoted 104/32 from its writing tree; the drift to 105/35 predates this card (other
cards landed on `main` between the spec and the base commit) and is not caused by this change.

# The class of verbs that still needs the DDL lock (AC1)

- the first boot of a never-migrated database (bookkeeping table absent = gap),
- any boot whose live probe found a gap (marker-set-incomplete, application-schema-absent,
  hook-predicate-red, probe-unreadable),
- the SQLite cutover path (`sqlite-migrator.ts`, which takes `fusion:sqlite-migration-state` as a
  session lock beforehand),
- the restore reconcile path (`restore-migration-reconcile.ts`, nested in an outer transaction).

Anything else that still requests the pair on a healthy boot is a finding, not a footnote.

# Per-hook live gap predicate contract and its ratchet

The 7 default plugin hooks (`roadmap`, `ce`, `whatsapp`, `evenRealities`, `reports`, `cliPress`,
`telegram`) are unconditional DDL that must stay behind the lock, so the healthy path can only skip
them if a live predicate proves their effect is already present. `PluginSchemaInitHook` now declares
an optional `requiresSchemaRepair?(db): Promise<boolean>`:

- catalog reads only, derived from the hook's own SQL statement class by statement class: created
  tables and indexes exist, and every non-`IF NOT EXISTS` statement is covered by a predicate over
  what it changes - the CE hook's `ALTER TABLE project.ce_sessions ALTER COLUMN last_activity_at
  TYPE bigint;` needs a column-data-type predicate, which is why a bare existence check is not
  enough;
- **a hook WITHOUT a predicate means "repair may be needed" and always forces the lock** - the
  fail-closed default that keeps every existing test passing its own hook object behaving exactly
  as today;
- the drift ratchet in `packages/core/src/__tests__/postgres/plugin-schema-hook.test.ts`
  (`plugin schema gap predicate drift ratchet`) parses every object each hook's `init` SQL creates
  or alters and asserts the predicate body covers each one by name - a future author who adds a
  table to a hook and forgets the predicate goes red instead of the deployed database losing a
  table. This is a code-construct assertion, never an assertion on a comment.

The runtime plugin reload path in `plugin-schema-hook.ts` keeps taking the pair; a probe-mode handle
is structurally unable to run it (nested `transaction(...)` and advisory-lock calls are refused in
probe mode and reported as gaps).

# Rejected candidates

- **Candidate (a) - skip when the recorded head equals the expected head.** Rejected twice over:
  (1) a marker-set skip deletes the compound live probes and the ownership audit that own the
  "marker recorded, column actually missing" repair (the RUFU-1264 class) - those branches must
  keep running on every boot, only their position relative to the lock may move; (2) there is no
  expected-head source at runtime - migrations are not read from disk at runtime, and the only
  other enumeration is a textual scraper (`scripts/lib/dist-migration-assets.mjs`), so a duplicated
  list would be a silent schema-gap generator (AGENTS.md RUFU-565 forbids a skip that trusts only a
  record).
- **Candidate (b) - make the DDL refusal non-fatal for verbs that need no DDL.** Not a standing fix:
  after (c) it would mean a write verb whose probe found a gap writes into an unmigrated structure.
  It survives only as the honest half: a read verb that found a gap and lost the lock is reported
  with the gap named, and no path boots an unverified structure.
- **Raising the 20 s bound is not a fix** - it converts the refusal into a longer stall.

# Relation to RUFU-1235

RUFU-1235 (`ensureBootSchemaVerification`) shares the boot burst inside one process and deliberately
remembers nothing; this card changes what a single exclusive pass does: it may now skip the pair
entirely when its live probes are green. The two compose - a burst of healthy boots joins one pass
that requests zero locks, and a lone one-shot verb requests zero locks of its own.
