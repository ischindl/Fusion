---
title: The taskStore.construct window is concentration-amplified and dominated by the log catch-up pass (RUFU-1284)
date: 2026-12-20
component: TaskStore construction / light boot (packages/core/src/task-store/lifecycle-ops.ts, packages/core/src/postgres/startup-factory.ts)
category: performance
module: packages/core/src/task-store/lifecycle-ops.ts, packages/core/src/task-store/task-log-entries.ts, packages/core/src/__tests__/postgres/store-open-window.pg.test.ts, packages/core/src/__tests__/postgres/boot-backlog-attribution.pg.test.ts
tags: [store-boot, construct-window, light-boot, task-log-catch-up, concentration, RUFU-1284, RUFU-275]
problem_type: performance
applies_when: A one-shot `fn` process (or N of them at once) takes 152-203 s to open the task store on a board whose inline task logs are large, while an uncontended open of the same board takes ~2.4 s
symptoms:
  - `taskStore.construct` stage in the startup log at 152-203 s under boot concentration vs 2.4 s uncontended
  - waiters on one shared boot report identical stage numbers (they are joining, not re-booting)
  - the task-log side-table catch-up logs `examinedTaskCount: 200` on every open (the cap, never shrinking)
root_cause: Every store open — light or full — runs the same unconditional init passes, and two of them touch the heavy inline `log` column on every project row: the raw-SQL double-encoded-shape repair scan (`jsonb_typeof(log)` over the whole tasks table) and the task-log side-table catch-up (an EXISTS candidate scan plus a per-candidate read loop capped at 200). Under concentration those passes serialize on shared database resources, and each waiting one-shot process pays the full pass cost again.
resolution_type: measurement-then-deferral (RUFU-1284 Steps 2-3, deferral landed)
---

# The taskStore.construct window is concentration-amplified and dominated by the log catch-up pass (RUFU-1284)

## Field sightings this measures

- 2026-12-11 window (pid 1137784): 11 records, identical stage numbers across waiters — one shared
  boot being joined by several one-shot processes; late successes construct at 164-190 s.
- 2026-12-12 (pid 468436): `applySchema` 16-21 s and `projectIdentity` 28-44 s before construct
  even reports, then `taskStore.init` growing in-flight at 127-190 s.
- Full evidence capture: task document `field-evidence` on RUFU-1284.

## Method

`packages/core/src/__tests__/postgres/store-open-window.pg.test.ts` seeds the RUFU-275 calibre
board (310 live cards ≈32 MB inline log, one 1.9 MB card, 25 archived-lane cards, 60 cold archive
snapshots) **plus the fielded shape** the RUFU-275 fixture never carried: the
`task_log_backfill_marker` row present with a mark older than every seeded entry, and the side
table mirrored from the legacy arrays. Arms on one seeded board:

- **(a) BEFORE shape** — the two shipped RUFU-275 light flags: per-pass attribution through the
  `onInitPass` hook plus the issued SQL captured on the wire;
- **(a2) AFTER shape** — the transient seam (all three flags, Step 3 landed): the deferred pass
  never reports, its raw statement is absent from the wire, and the open drops by a named floor
  tied to the deferred pass's own measured cost;
- **(b) concentration** — median of isolated transient opens vs median of N concurrent transient
  opens (what N one-shot `fn` processes do to one database), measured on both shapes;
- **(owner)** — a default open re-runs the deferred pass (the named owner) and the deferred
  pass's rows stay correct through the merged read view;
- **(wire truth)** — the corrected log-column matcher (quoted OR bare `log`) plus the raw
  statement patterns, before and after the deferral.

## Measured (disposable pg cluster, localhost, 2026-12-20)

- Board: 310 live + 25 archived-lane cards, ≈32.4 MB inline log, side table 15,320 rows.
- Arm (a) BEFORE shape (the two shipped RUFU-275 light flags), one light open, **224 ms total**:
  `init:async-allocator-reconcile`=34 ms, `init:task-log-shape-repair`=16 ms,
  `init:legacy-adoption`=1 ms, **`init:task-log-catch-up`=168 ms (75 %)**.
  (First run of the same shape: 151 ms total with the catch-up at 115 ms / 76 % — the pass is
  consistently the dominant item, 75-76 %.)
- Arm (b) BEFORE shape: isolated median **217 ms**; concurrent median (4 at a time) **538 ms** —
  **2.48x** per-open wall time under concentration.
- Wire truth BEFORE: the light capture holds the catch-up's raw `jsonb_array_elements` statement
  and the repair scan's `jsonb_typeof(log)` statement. The RUFU-275 quoted-only matcher
  (`/"log"/`) sees neither bare-`log` raw statement, which is why its light-boot absence pin was
  vacuous against exactly these passes. The file now carries two matchers: the quoted projection
  contract (census / cold-init / archived-lane pins, unchanged) and the corrected wire-truth
  matcher (quoted OR bare `log`).
- The catch-up reports `examinedTaskCount: 200` — the cap — on **every** open, matching the field
  log line; the candidate set never shrinks while every legacy entry is newer than the mark.

## Measured AFTER Step 3 (same fixture, transient seam shape = three flags)

- Arm (a2): the transient open is **56 ms total** (was 224 ms) — the deferred catch-up pass never
  reports and its `jsonb_array_elements` statement is **absent** from the wire capture; the
  shape-repair `jsonb_typeof(log)` scan stays present by design.
- Arm (b) AFTER shape: isolated median **56 ms**; concurrent median (4 at a time) **67.5 ms** —
  **1.21x**, down from 2.48x. Deferring the catch-up removed not only the dominant cost but most
  of the concentration amplifier: the 200 per-candidate round-trips per open were the contention
  the N simultaneous one-shot processes multiplied.

## Verdict

**Concentration-amplified, not universally slow — and the dominant pass is the task-log catch-up.**
At this calibre an isolated light open is ~0.2 s; the 152-203 s window is the same pass structure
on a much larger board behind a remote database, multiplied by N simultaneous one-shot processes
joining or contending on shared boot work. Two mechanisms, both addressed by RUFU-1284:

1. **Dominant pass**: the task-log catch-up's per-candidate loop (200 indexed round-trips per
   open, 75-76 % of the light open) — deferred on the transient path in Step 3. Second among the
   log-column touches: the whole-table `jsonb_typeof(log)` repair scan (7 %), deliberately NOT
   deferred — see below.
2. **Amplifier**: concentration — 4 concurrent opens cost 2.48x each BEFORE the deferral, 1.21x
   AFTER. The allocator reconcile's immediate transaction remains the serialization point but is
   no longer the amplifier once the catch-up round-trips are gone.

## What the measurement could NOT answer

- The absolute prod seconds. The fixture board is ≈32 MB of inline log on a local database; prod
  carries a much larger board behind a remote one. The fixture proves the pass structure and the
  concentration multiplier, not prod's absolute 152-203 s decomposition — no claim in this card
  rests on reproducing those seconds in the fixture.
- Which pass dominated prod's window specifically: the field log names
  `init:task-log-catch-up` with `examinedTaskCount=200` inside the construct window (2026-12-11
  re-sighting), consistent with the fixture's dominance finding, but the prod stage split does not
  give each init pass its own duration.

## Step 3 decision (what was deferred, what was refuted, and the owners)

Deferred on the transient path (opt-in flag `skipTaskLogCatchUpOnInit`, default false so every
long-lived host still runs the full backlog):

- **`init:task-log-catch-up`** — the measured dominant pass (75-76 %). Safe to defer: reads merge
  the legacy array with the side table (`hydrateTaskLogEntries`), so an uncopied entry stays
  visible; the pass is a storage reconciliation, not a read prerequisite. **Owner, from the
  code**: every long-lived host open — engine (`project-engine-manager.ts`, `project-manager.ts`,
  `hybrid-executor.ts`, `in-process-runtime.ts`), dashboard (`project-store-resolver.ts`,
  `commands/dashboard.ts`), daemon/serve (`commands/serve.ts`), desktop (`local-server.ts`,
  `local-runtime.ts`) — calls `createTaskStoreForBackend` without the light flags and runs
  `initImpl` with default flags, re-running the pass. The deferral is logged at the pass site;
  `TASK_LOG_CATCH_UP_TASK_LIMIT = 200` is byte-identical.

Deliberately NOT deferred, with the measurement's reason:

- **`init:task-log-shape-repair`** (`repairDoubleEncodedTaskLogsAsync`) — measured 7 % at calibre
  (not dominant), and its own FNXC contract makes it a read-correctness guard: a poisoned `log`
  row (jsonb scalar) throws every project-wide read, and the pass must run before the first
  project-wide read of the process. Deferring it would weaken a correctness pass to shave the
  timer — the Mission's broader two-pass hypothesis is refuted by the numbers for this pass.
- **`init:async-allocator-reconcile`** (`reconcileTaskIdStateAsync`) — measured 13 %, remains the
  concentration serialization point, and deferring it risks ID-allocation correctness.

Distinct finding (recorded, not changed in this card): the catch-up candidate set never shrinks —
`examinedTaskCount=200` (the cap) on every open, before and after the deferral, because the pass
writes no marker of its own and the per-project mark never advances. Follow-up recommended
(completion recommendation; task creation disabled this session).

