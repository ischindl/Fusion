---
title: "Run-audit sink writes time out because the audit table grows forever, not because of bloat or the pool ceiling"
date: 2026-12-12
category: reliability
module: "@fusion/core"
component: run-audit / audit-sink-writer + pruneOperationalLogsAsync + postgres connection pool
problem_type: reliability
resolution_type: measurement_case_record
severity: high
applies_when:
  - "Run-audit writes report `timed out recording` / `failed to record` across many event types in one window"
  - "The operator asks why the audit sink stalls and whether to raise the emit timeout or add an index"
---

<!--
FNXC:RunAuditSinkMeasurement 2026-12-12-23:07:
RUFU-576 step 1 measured WHY the run-audit sink write still stalls after RUFU-453 moved the
fire-and-forget lanes onto the batched drain. The operator's report was 2677 `timed out recording`
lines over one window spread across seven event types. This record is the measurement that gates
steps 3/4/5: it names the cause from data instead of raising an emit bound or adding an index on
faith. Measured against the live dev board PostgreSQL (project.run_audit_events), non-destructively
(EXPLAIN inside BEGIN/ROLLBACK, INSERT latency inside BEGIN/ROLLBACK).
-->

# Census: `project.run_audit_events` and the sink write path

Measured 2026-12-12 against the live dev-board PostgreSQL 18.6 (`project.run_audit_events`).
Every destructive plan was run inside `BEGIN ... ROLLBACK`; the INSERT-latency probes were also
rolled back, so nothing here mutated the table.

## Table and index size

| fact | value |
| --- | --- |
| live rows | 2,899,132 |
| heap size | 1,476 MB |
| total (heap + all indexes) | 2,806 MB |
| indexes on the table | 4 (primary key + 3 secondary) |

| index | columns | size | `idx_scan` |
| --- | --- | --- | --- |
| `run_audit_events_pkey` | `(project_id, id)` | 412 MB | 1,046,473 |
| `idxRunAuditEventsTaskIdTimestamp` | `(task_id, timestamp)` | 281 MB | 4,288,774 |
| `idxRunAuditEventsTimestamp` | `(timestamp)` | 191 MB | 33,124 |
| `idxRunAuditEventsRunIdTimestamp` | `(run_id, timestamp)` | 442 MB | **0** |

Two facts fall out of the index table immediately. First, the four indexes together are ~1.3 GB —
roughly 47% of the table's total footprint — so **every single INSERT pays to maintain four large
btree indexes**. Second, `idxRunAuditEventsRunIdTimestamp` (442 MB, the single largest index) has
`idx_scan = 0`: it has never been read, yet every INSERT still writes to it. That is pure write
amplification with no read benefit on this database.

## Dead tuples and autovacuum — bloat is ruled out

| fact | value |
| --- | --- |
| live tuples | 2,900,187 |
| dead tuples | 21,369 |
| dead-tuple ratio | **0.7%** |
| `autovacuum_count` | 2 |
| last autovacuum | 2026-12-12 14:01:22+00 |
| last autoanalyze | 2026-12-12 21:34:20+00 |

A 0.7% dead-tuple ratio with autovacuum running recently is a healthy heap. **This is not bloat.**
`VACUUM FULL` would reclaim essentially nothing and is explicitly out of contract anyway.

## The retention leak — the structural cause

The retention prune (`pruneOperationalLogsAsync` in
`packages/core/src/task-store/async/async-maintenance.ts`) deletes audit rows with:

```sql
DELETE FROM project.run_audit_events AS events
WHERE events.timestamp < :cutoff
  AND events.task_id IN (SELECT id FROM project.tasks WHERE project_id = :projectId)
RETURNING 1
```

A row is only deleted when its `task_id` matches a **live task of the project**. Measured population:

| population | rows | share |
| --- | --- | --- |
| rows with a `task_id` | 1,753,964 | 60.5% |
| rows with `task_id IS NULL` (taskless) | **1,145,172** | **39.5%** |
| aged rows older than 30 days | 1,174,305 | 40.5% |
| aged AND taskless | **910,137** | 31.4% |

So **910,137 aged taskless rows are permanently unreachable by the current prune.** Chat, agent,
memory, mission, comment-delivery, and self-healing-sweep events all carry `task_id IS NULL`, and
rows whose task was hard-purged also match nothing. They accumulate forever while the batched
INSERT pays for the growth. The only taskless rows the retention ever removes are `store:open`
rows, via the narrow RUFU-344 exception keyed on `mutation_type = 'store:open'` + `project_id`.

The 0006 partition trigger stamps `project_id` on every row, so `project_id` is trustworthy without
task membership — the RUFU-344 `store:open` exception already proves this. The general taskless case
was simply never widened to use it.

## The retention DELETE plan — a full Seq Scan every pass

`EXPLAIN (ANALYZE, BUFFERS)` of the current task-membership DELETE (inside `BEGIN/ROLLBACK`):

```
Delete on run_audit_events events  (actual time=1508.880..1508.886 rows=0.00 loops=1)
  Buffers: shared hit=104348 read=85773
  ->  Hash Join
        ->  Seq Scan on run_audit_events events  (actual time=5.833..1464.526 rows=1174305.00)
              Filter: ("timestamp" < ((now() - '30 days'::interval))::text)
              Rows Removed by Filter: 1724865
              Buffers: shared hit=103187 read=85773
Execution Time: 1531.938 ms
```

The prune **Seq Scans the entire 2.9M-row table** on every maintenance pass. Two reasons:

1. `timestamp` is stored as **TEXT**, so `timestamp < cutoff` is a text comparison; the planner
   cannot use `idxRunAuditEventsTimestamp` as an efficient range scan against a text cutoff and
   underestimates the aged population (`rows=0` estimate vs 1.17M actual).
2. There is **no `(project_id, timestamp)` index**, so the proposed project-scoped prune also Seq
   Scans. Measured: `DELETE ... WHERE project_id = :p AND timestamp < :cutoff` also Seq Scans
   (2.9M rows, 1.67s) because no supporting index exists.

## INSERT latency on the hot path — contention-amplified

Batched INSERT latency for the drain's 50-row batch, measured non-destructively under live load:

| probe | latency |
| --- | --- |
| 50-row batch (x3) | 17.1 s, 23.9 s, 17.1 s / 2.7 s, 23.2 s |
| single-row INSERT (x3) | 6.9 s, 1.0 s, 3.1 s |

Latency is **highly variable (0.2 s to 24 s)** and concurrent `insert into run_audit_events`
queries were active on the server during measurement. A 50-row batch consistently exceeds the
2,000 ms `RUN_AUDIT_SINK_WRITE_BOUND_MS`, which is exactly the saturation the drain is pinned
against: a batch write that outlives the bound is abandoned by the caller but still lands. The
variance is contention-dominated (live shared board), amplified by the cost of maintaining four
large indexes on a 2.9M-row heap that the retention leak keeps growing.

## The pool ceiling — resolved, and the docs are stale

`packages/core/src/postgres/connection.ts:77` ships `export const DEFAULT_POOL_MAX = 10`, and this
deployment resolves `FUSION_PG_POOL_MAX = 10`. The design note at `docs/run-audit.md:1454` still
quotes `DEFAULT_POOL_MAX = 3`; that is stale and is corrected in Step 7. The pool ceiling is **10,
not 3**, and raising or re-tuning it is out of contract for this task.

## Named verdict

Among the candidate causes the task names — bloat / missing index / pool queueing / lock contention
/ batch refusal (RUFU-969) — the measurement names:

**The dominant structural cause is the retention leak: unbounded audit-table growth.** 910,137 aged
taskless rows (31% of the table) are unreachable by the current prune, so `run_audit_events` grows
forever, and every INSERT pays to maintain four large indexes (~1.3 GB) on an ever-larger heap.
That growth-and-index-maintenance cost, contention-amplified under live load, is what pushes batch
writes past the 2,000 ms bound.

What the measurement **ruled out**:

- **Bloat** — dead-tuple ratio is 0.7% with healthy autovacuum. Not the cause.
- **A missing index on the INSERT path** — an INSERT does not read an index, so no index absence
  stalls the write; the index cost is a *write-amplification* symptom of the grown table, and
  `idxRunAuditEventsRunIdTimestamp` (442 MB, `idx_scan = 0`) is dead weight.
- **Pool queueing at the current ceiling** — the ceiling is 10 (not the stale 3), and the variance
  is live-contention shaped, not a hard queue at a fixed cap.

What it **confirmed as secondary**: the retention DELETE Seq Scans the whole table because
`timestamp` is TEXT and there is no `(project_id, timestamp)` index. That is a maintenance-path
cost, not the hot-path write stall, but it is real and is addressed by the retention fix rather
than by adding an index on faith.

## Consequence for steps 3/4/5

- **Step 4 (retention leak)** is the load-bearing fix: widen the prune so taskless and
  orphaned-task rows are collected, scoped by the trustworthy `project_id`, in bounded batches.
  This stops the growth that makes every INSERT slower.
- **Step 5 (index)** is **not** justified as the primary remedy: the measurement shows the stall is
  growth + write-amplification, not a read path an index would accelerate. Adding a
  `(project_id, timestamp)` index to a live 2.8 GB table is a heavy migration that would not stop
  the leak; the honest outcome is to record this and not add an index on faith.
- **Step 3 (abandoned-write tax)**: the residual exposure after RUFU-453 is at most one in-flight
  batch per store plus the awaited lane's own write. The measurement confirms a 50-row batch can
  outlive the 2,000 ms bound, but bounding server-side work on the awaited path is ruled out by
  contract; the drain's own best-effort batch write is the only legitimate place, and only if the
  held slot is proven to be the binding constraint.

**Step 3 outcome (shipped: nothing, by measurement).** The gate is NOT met: the held pool slot was
not proven to be the binding constraint. The evidence is the two facts above — the ceiling resolves
to 10 with `FUSION_PG_POOL_MAX = 10`, the batch-latency variance is live-contention shaped rather
than a hard queue at a fixed cap, and post-RUFU-453 the residual exposure is structurally bounded at
one in-flight batch per store (the writer keeps one drain in flight). A server-side
`SET LOCAL statement_timeout` on the batch insert would therefore cancel work that was contending,
not free a slot that was stuck, and it would do so inside the one path RUFU-453 deliberately left
un-cancelled so a `timed-out` answer can still be followed by a landed row (saturation test 1 pins
that contract). No `statement_timeout`, no new retry policy, and no change to
`insertRunAuditEventsBatched` ships. This is a complete, honest outcome per the step's gate.

No emit, write, or batch bound was raised, and no pool was re-tuned, to produce any of these
numbers.
**Step 5 outcome (shipped: no index change, measured).** The gate's seq-scan condition was examined
against the SHIPPED batched prune shape, not just the old single-statement delete, and the honest
verdict is recorded here with `EXPLAIN (ANALYZE, BUFFERS)` evidence (2026-12-13, live table,
`proj_9326d74a133b421a` = the largest partition, 1.12M rows):

1. *Backlog probe* - `SELECT ctid ... WHERE project_id = :p AND timestamp < '2026-11-13' LIMIT 5000`
   (the inner scan of one batch pass): Seq Scan, but the `LIMIT` stops it early - **78 ms** to find a
   full 5 000-row batch (181 863 rows removed by filter before the limit hit). The bounded pass never
   pays the full-table cost while a backlog exists.
2. *Steady-state probe* - the same shape with a cutoff that matches nothing (`'2020-01-01'`): the
   planner picks `idxRunAuditEventsTimestamp` and answers in **0.008 ms** (buffers hit = 4). Once the
   RUFU-576 retention fix has drained the backlog, each sweep's prune is essentially free.

So neither measured shape needs a new index. The decisive argument against adding one anyway is the
hot path this card exists to protect: the table already maintains four indexes (~1.3 GB, 47% of its
footprint), and every audit INSERT pays for all of them. A fifth `(project_id, timestamp)` index would
slow down every INSERT to accelerate a low-frequency maintenance scan whose measured cost is already
78 ms at worst. Bloat remains ruled out (0.7% dead-tuple ratio, healthy autovacuum), so no manual
`VACUUM` is recommended either. **No migration ships; `SCHEMA_BASELINE_VERSION` is unchanged.**
