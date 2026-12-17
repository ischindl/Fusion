---
title: "A drift probe that names an absent relation in the same statement it guards crashes boot with 42P01"
date: 2026-09-15
category: database_issue
problem_type: database_issue
applies_when: "A schema-applier drift probe or migration reads a relation that a real database may not have yet."
module: "@fusion/core"
component: postgres-schema-applier
tags:
  - postgresql
  - migrations
  - drift-probe
  - to_regclass
  - analysis-time-resolution
  - boot-failure
symptoms:
  - "PostgresError: relation \"project.task_overlap_waits\" does not exist during applySchemaBaseline"
  - "PostgresError: relation \"project.artifacts\" does not exist during applySchemaBaseline, from a probe whose own guard had just answered 'nothing to drift'"
  - "code 42P01 from parse_relation.c / parserOpenTable, raised on a database that never had the relation"
  - "the database bookkeeping already records every migration version, so the failing statement runs only on the drift-probe path"
root_cause: "The probe guarded a read of project.task_overlap_waits with to_regclass('project.task_overlap_waits') inside the SAME statement, but PostgreSQL resolves relation names at analysis time, before any branch is evaluated, so the guard cannot prevent the read from being planned"
resolution_type: code_fix
---

## Problem

`applySchemaBaseline` runs every drift probe even when the version bookkeeping says the baseline is fully
applied. Migration `0078`'s probe asked whether `project.task_overlap_waits` existed and read that same table
in one statement:

```sql
SELECT CASE WHEN to_regclass('project.task_overlap_waits') IS NULL THEN false ELSE
  EXISTS (SELECT 1 FROM project.task_overlap_waits WHERE phase IN ('revalidation-pending', 'repair-required'))
  OR EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ck_task_overlap_wait_phase'
      AND pg_get_constraintdef(oid) LIKE '%revalidation-pending%'
  )
END AS needed
```

The author's intent was "if the table is missing, there is nothing to drain". PostgreSQL does not evaluate
statements that way.

## Symptoms

- `PostgresError: relation "project.task_overlap_waits" does not exist`, `code: '42P01'`,
  `file: 'parse_relation.c'`, `routine: 'parserOpenTable'`.
- Thrown from `packages/core/src/postgres/schema-applier.ts` inside `applySchemaBaseline`, so it is not a
  background job failing quietly — a throw there means the project cannot boot.
- Reproduced by the database shape a fresh three-database topology produces: the ledger rows exist, the
  product relations do not.

## What Didn't Work

Reasoning that the `CASE` short-circuits. PostgreSQL parses and analyzes the whole statement before executing
any of it, so `FROM project.task_overlap_waits` is resolved during analysis and raises `42P01` whether or not
the `WHEN` branch would ever have been taken. No in-statement expression can defer that resolution: the branch
only suppresses the read's *result*, never its *name resolution*.

## Solution

Decide presence in its own statement, then let TypeScript decide whether the reading statement is ever sent.

```ts
// Presence first — catalog-only, safe on any database.
const tablePresent = (await tx.execute(sql`
  SELECT to_regclass('project.task_overlap_waits') IS NOT NULL AS present
`))[0]?.present ?? false;

// The read only reaches the server when it can succeed.
const rowDrift = tablePresent
  ? (await tx.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM project.task_overlap_waits WHERE phase IN ('revalidation-pending', 'repair-required')
      ) AS needed
    `))[0]?.needed ?? true
  : false;

// The constraint half never needed the relation at all — the catalog already knows.
const constraintDrift = tablePresent
  ? (await tx.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'project'
           AND t.relname = 'task_overlap_waits'
           AND c.conname = 'ck_task_overlap_wait_phase'
           AND pg_get_constraintdef(c.oid) LIKE '%revalidation-pending%'
      ) AS needed
    `))[0]?.needed ?? true
  : false;
```

The application block is gated on presence too. Deferring without recording the marker is the correct
disposition: the drain's effect is idempotent, so a later boot that does have the relation applies it as
normally as the first boot would.

Do **not** record the version marker to make the absent case pass. That would report a migration that never
ran and let the retired phases return silently on the next database that gains the relation.

## Why This Works

`to_regclass` is a catalog lookup on a text name, so it never triggers relation analysis. Splitting the
question into two statements moves the branch from SQL (where names are already resolved) into TypeScript
(where the second statement is simply never sent). The constraint half needed no relation at all: reading
through `pg_constraint` joined to `pg_class`/`pg_namespace` answers the same question from the catalog, which
also namespace-qualifies a lookup that had previously matched `conname` cluster-wide.

<!-- FNXC:MigrationProbeAbsentRelation 2026-11-12-23:50 (RUFU-551): this class did not end with 0078. Two later
instances are documented below because each one breaks a different half of the rule: the receipts probe (0086,
2026-10-04) proved a probe whose SELECT can return zero rows answers "missing" when it means "no such table",
and the artifact-retraction step (0097, 2026-11-11/12) proved that a probe which answers absence CORRECTLY is
still defeated by an apply gate that can reach the DDL through its marker branch. Neither is visible to the
Scan A/Scan B ratchet at the bottom of this file. -->

## Another Instance: The Probe Answers Zero Rows When It Means "No Such Table"

The receipts probe beside the 0078 one (FN-9429, slot `0086` — see
[`postgres-migration-number-is-the-identity.md`](postgres-migration-number-is-the-identity.md) for why the
slot number and the file's meaning are separately confusing) failed the same boot in a different way. It
probed through `pg_class`, which is fine as a catalog read, but its `SELECT` had a `FROM`: on the
marker-saturated database a fresh three-database topology produces, the query returned **zero rows**, and the
code's `rows[0]` read made "nothing matched" indistinguishable from "the table is missing". The probe then
reported drift, the applier executed the migration, and that file's own
`CREATE TABLE ... FOREIGN KEY (project_id, task_id) REFERENCES project.tasks(project_id, id)` named an anchor
relation this database did not have — the same 42P01 boot crash, arriving through a probe that had merely
asked its question in a shape that could not answer it.

The fix is to make the probe structurally incapable of returning zero rows: a `FROM`-less `SELECT` of a
single boolean expression, `?? false` on the TypeScript side. Absence becomes a value the probe carries, not
the absence of a value.

Why this table specifically was worth the boot-crash class: its composite task FK is one of the satellites
`rekeyFallbackProjectPartition` walks. An FK that is not `ON UPDATE CASCADE` makes that authority throw
`ProjectPartitionRekeyError: ... (unsafe-fk-update-graph): project.stale_review_callback_waiver_receipts ->
project.tasks`, and both promotion catch sites in `startup-factory.ts` degrade that refusal to "binding
fallback data for this session" — so the operator does not see an error, they see their project merge
silently not happen. A probe that cannot answer is therefore not just a startup hazard; on a satellite table
it is a merge hazard.

## Another Instance: A Correct Guard With A Gate That Ignores It

The 0097 artifact-tombstone step (nullable retraction columns on `project.artifacts`, RUFU-433) learned the
lesson in its probe and then defeated it in its gate:

```ts
// probe: absent relation => "nothing to drift"  (correct answer)
const present = (await tx.execute(sql`
  SELECT (to_regclass('project.artifacts') IS NULL OR (EXISTS (...) AND EXISTS (...))) AS present
`))[0]?.present === true;

// gate: ...but the marker half can still force the DDL through that answer
if (!alreadyApplied || !present) { /* reads 0097's .sql: ALTER TABLE project.artifacts ... */ }
```

A database that had not stamped `0097` and had no `project.artifacts` — a partial legacy shape the pg suite
reproduces exactly — took the `!alreadyApplied` branch, ran the file, and `ALTER TABLE project.artifacts`
raised 42P01 inside `applySchemaBaseline`. The probe's answer was right and irrelevant, because one conflated
boolean carried both "is the anchor there" and "is the shape satisfied", and the gate only needed the second.

So **the anchor has to gate execution, not only the answer**. The probe now returns two columns and the gate
requires both facts:

```ts
const probe = (await tx.execute(sql`
  SELECT (to_regclass('project.artifacts') IS NOT NULL) AS anchor,
         (to_regclass('project.artifacts') IS NOT NULL AND EXISTS (...) AND EXISTS (...)) AS shape
`))[0] ?? { anchor: false, shape: false };
if (probe.anchor && (!alreadyApplied || !probe.shape)) { /* read + run the .sql, record the marker */ }
```

An absent anchor defers with its marker unrecorded — the same disposition documented above, for the same
reason: a marker is a claim that the DDL ran. This instance is the one the Scan A/Scan B ratchet cannot see:
the SQL fragment never names the relation as a range table entry, lint and typecheck and the merge gate all
stay green, and the only thing in the way of a clean boot is a boolean in TypeScript.

## The Same Shape Again: 0098, and the Five Unrepaired Siblings (RUFU-1227)

The 0098 board list-read step (`idxTasksProjectLiveCreatedId`, slot owner RUFU-585) carried the identical
shape one block later: its probe folded "anchor absent" and "shape satisfied" into one `present` boolean and
its gate `if (!tasksListReadIndexAlreadyApplied || !tasksListReadIndexExists)` let the marker half reach
`CREATE INDEX ... ON project.tasks`, so an anchorless database answered "nothing to drift" and then died with
42P01 inside `applySchemaBaseline` anyway. RUFU-1227 repaired it with the same two-answer
`tasksListReadIndexProbe` shape and added the blocking pg canary
`packages/core/src/__tests__/postgres/tasks-list-read-index-anchor.pg.test.ts` — the wide
`schema-applier.test.ts` file is deliberately NOT wired into the blocking `test:pg-gate` lane (it is a broad
applier matrix, not a narrow real-backend canary; see docs/testing.md, PostgreSQL and unit gate policy), so
without a dedicated canary the 0098 invariant would again be protected by nothing that blocks a merge.

A census at the same HEAD (`grep -n "AlreadyApplied || !"` over `schema-applier.ts`) found FIVE more blocks
carrying the defeated marker-half gate — each folds an absent-relation clause into one boolean feeding an
`!alreadyApplied || !exists` gate, and each block's own comment claims to carry the absent-relation guard
while the gate defeats it. They are follow-up work, one card naming all five, and none is repaired by 0097 or
RUFU-1227:

| Slot | Symbol | Anchor |
|------|--------|--------|
| 0089 | `fileScopeLeaseReleaseExists` | `project.tasks` |
| 0095 | `workflowDeferredSinceExists` | `project.workflow_work_items` |
| 0099 | `replanCapColumnDrop` | `project.tasks` |
| 0100 | `reviewerRunAttributionExists` | `project.task_reviewer_runs` |
| 0101 | `agentBuiltinOwnershipExists` | `project.agents` |

Each sibling is its own behavior change owning its own marker-deferral tests; a marker-only gate
(`if (!xAlreadyApplied)`) is an accepted different shape because its `.sql` is idempotent and creates its own
object — what disqualifies these five is the marker half of an `!alreadyApplied || !exists` gate.

## Prevention

- **The anchor gates execution, not just the answer.** A probe that correctly replies "nothing to drift" to an
  absent relation is defeated by any apply gate that can reach the DDL through another branch. Keep the
  "anchor exists" fact in its own column and `&&` it in front of the block that reads the `.sql`; never fold it
  into the same boolean as "the shape is satisfied". `if (probe.anchor && (!alreadyApplied || !probe.shape))`
  is the shape; `if (!alreadyApplied || !present)` is the boot crash. The ratchets below cannot catch this
  one — the SQL is clean, so it is pinned by pg coverage instead: the wide cases in `schema-applier.test.ts`
  (non-blocking) plus, for 0098, the dedicated `tasks-list-read-index-anchor.pg.test.ts` canary on the
  blocking `test:pg-gate` lane.
- **A `SELECT` that can return zero rows is not answering the question.** A drift probe must return exactly
  one row carrying its verdict: no `FROM` over a catalog view, or an aggregate guaranteeing one row. `rows[0]`
  reading "no rows" as "the object is missing" is how a probe forces migration SQL onto a database that has no
  product relations at all.
- **Pin the consequence, not only the DDL.** The receipts FK's real symptom is a refused project-partition
  promotion, so `schema-applier.test.ts` scans the live catalog for any foreign key into `project.tasks`
  outside the rekey authority's update-safe graph (parent key carries `project_id`, constraint not deferrable,
  `confupdtype <> 'c'`) and asserts the set is empty — while also asserting the receipts FK itself is present
  and cascading, so a scan broken into emptiness cannot pass as a clean graph.
- **Pin the post-renumber state too.** A slot recorded for one migration whose file later moves is a database
  that stamped `0086` while a different migration owned it. The marker alone therefore cannot decide; the
  probe's "relation gone while `project.tasks` exists" condition is what makes the marker's meaning provable,
  and the pg case `recreates the receipts table when the slot it stamped means a different migration after the
  re-stack` holds that shape (marker present, relation absent, anchor present) against the shipped gate.
- **Structural ratchet** in `packages/core/src/__tests__/migration-wiring-integrity.test.ts`, the DB-free file
  that already reads the applier source and runs in `test:unit-gate`. Comments are stripped first, so prose
  cannot satisfy it:
  - Scan A rejects any SQL fragment that both `to_regclass`-tests a relation and references that same relation
    as a range table entry.
  - Scan B requires every schema-qualified range reference in the applier to appear in an explicit allowlist,
    seeded with the single deliberately two-step-gated read. An unlisted new reference fails, and so does a
    stale allowlist entry.
  - Both scans assert their own patterns still match, so a broken regular expression cannot report a clean
    repository.
- **Never guard a range-table reference inside its own statement.** Either test presence in a separate round
  trip, or express the question so it never names the relation at all — `pg_class`/`pg_namespace`/`pg_constraint`
  lookups are the cheaper default for "does this object have this shape?" probes.
- **A probe's job is to answer, not to succeed.** When a probe cannot answer because the object is absent, the
  honest answer is "defer, marker unrecorded".
- **Migration `.sql` files are outside the ratchet's reach.** Files under
  `packages/core/src/postgres/migrations/` name their relations bare by design; what makes that safe is the
  applier block that reads them. A migration whose target relation may be absent needs its applier block
  presence-gated, and that gate is what Scan B watches.
- **Pin both detection halves, independently.** A probe that is always false is indistinguishable from a
  working probe on a healthy database. Each half is covered by a case that goes red when that half is disabled:
  a stale 0077-era eight-phase `CHECK` for the constraint half, and a retired-phase row whose constraint
  already reads clean (installed `NOT VALID`, so the row survives) for the row half.
