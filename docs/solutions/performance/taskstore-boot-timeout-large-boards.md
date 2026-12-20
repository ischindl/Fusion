---
title: TaskStore boot timeout on large boards — light boot for transient CLI/extension opens
date: 2026-09-26
component: packages/core/src/task-store/lifecycle-ops.ts, packages/cli/src/extension.ts
symptoms:
  - "fn extension TaskStore boot timed out after 30000ms"
  - "the agent permission policy could not be resolved … Failing closed — ask the operator to run this tool"
  - every fn_* tool call denied with deniedFor agent-permission-policy-unavailable on large projects
root_cause: store-open backlog hydrates heavy inline task log payloads (archive reintegration live-page read) in every process, including one-shot CLI tools
resolution_type: code-fix
category: performance
module: task-store
tags: [boot, taskstore, cli, extension, archive-reintegration, patchnode, slim-projection, boot-schema-verification]
problem_type: performance
applies_when: a store open exceeds its boot budget on a project with many/large task records
---

# TaskStore boot timeout on large boards (RUFU-275)

## Symptom

On a large board (saneca: 315 `task.json` mirrors / 30.18 MB, largest 1.9 MB, inline `log`
≈ 90–94 % of each card) every fn-extension tool call — including the recovery levers agents
need when a card is wedged (`fn_task_retry`, `fn_task_logs_read`) — failed with
`agent-permission-policy-unavailable`. The same code on a small board boots in 396 ms.

## Root cause (measured, `boot-backlog-attribution.pg.test.ts`)

`TaskStore.init()` runs a full backlog at every open (`initImpl`,
`packages/core/src/task-store/lifecycle-ops.ts`): id-reservation reconcile → legacy-adoption
census → archive reintegration → forced Patchnode ledger reconcile. The dominant byte cost is
**archive reintegration**: its live-column page reads tasks with `slim: false`, so every SELECT
names the heavy `log` jsonb column (wire-captured via the postgres-js `debug` hook), and the cold
page parses every `archived_tasks.task_json` snapshot in full (25 MB board: 10 197 024 B pulled,
25 ms for the cold page alone on a fast machine; ~2.4 s total on the fixture's ~1/3 scale —
slower host hardware multiplies this past the extension's 30 s budget). The census is a cost in
BOTH currencies, and `slim:true` is not what bounds it: with the derive pass still on, the issued
SELECT enumerates every task column including `log`, so the census pulls the heavy column too and
then pays the per-row UI-signal derivation on top. `derive:false` removes both — 213 ms → 30 ms on
the calibrated fixture, and the wire capture shows the fix-shape SELECT no longer names `log`. The
hydrated rows cannot reveal this: the slim row mapper restores `log` to `[]` in either shape, so
only the issued-SQL capture distinguishes them. The 30 s denial then blamed the permission layer,
not the store open.

## Fix

1. **Light boot** — `initImpl`/`store.init`/`createTaskStoreForBackend` accept
   `skipArchiveReintegrationOnInit` / `skipPatchnodeReconcileOnInit` (defaults false: long-lived
   host boots keep the complete backlog). The transient fn-extension boot and one-shot `fn task`
   commands (which own no host process) boot light; skipped passes self-heal via engine
   maintenance and completion-time writers.
2. **Census shape** — the legacy-adoption census reads `listTasks({slim:true, derive:false,
   includeArchived:false})`; consumers use persisted columns only.
3. **Honest denial** — a store that cannot boot denies agent tools under its own
   `deniedFor: "taskstore-boot-unavailable"` carrying the concrete boot error;
   `agent-permission-policy-unavailable` is reserved for genuine policy-resolution failures.
   Fail-closed semantics are unchanged.

## Boundaries

- `derive:false` is what drops `"log"` from the census SELECT; `slim:true` alone does NOT — with
  derivation on, the statement still enumerates the column. A full-init host boot legitimately keeps
  naming it — the PG fixture pins all four directions (derive-on census names `"log"`, derive-off
  census must not, cold init names `"log"`, light init must not, light boot < 20 s absolute ceiling).
- Light boot is not a migration: reintegrating an archived card on a light-booted CLI still
  runs the same restore path with full hydration for that one card.
- Never assert boot-time ratios in tests — absolute ceilings plus wire-shape assertions only;
  timing ratios are flakes.

## Extension-path attribution (RUFU-1398, carried from STAS-549)

The 2026-12-07 breach window (measured 15:14–15:20 UTC; evidence pack on the RUFU-988 thread) moved
the ceiling breach off the init backlog and onto the schema phases. Three attributions a reader needs
before comparing field numbers against trunk source:

1. **The phase that broke the ceiling is `applySchema`** — the un-memoized exclusive schema
   verification/repair pass. Per the RUFU-1235 design
   (`packages/core/src/postgres/boot-schema-verification.ts`), `ensureBootSchemaVerification` joins
   an in-flight verification but NEVER caches success, so a staggered isolated boot performs its own
   exclusive pass over the cluster-wide advisory lock — the applier's payload is also the repair
   pass, and a process-lifetime success memo would have deleted that half. `SCHEMA_MUTATION_LOCK_TIMEOUT_MS`
   stays 20_000 (ratcheted by the `keeps the loud 20 s advisory-lock bound rather than raising it away`
   case in `packages/core/src/__tests__/boot-schema-verification.test.ts`). Emit sites in
   `packages/core/src/postgres/startup-factory.ts`: `applySchema` (the `ensureBootSchemaVerification`
   wrapper around `applySchemaBaseline`, currently ~:851–867) and `schemaBackend` (~:1291, which
   encloses `applySchema` — `schemaT0` precedes `bootSchemaBackendOnce`). The same phase read
   31,948 ms at ~08:32Z and 54,486 ms at 11:44Z three hours apart, which is why the pinned
   ceilings in `boot-backlog-attribution.pg.test.ts` (`SCHEMA_PHASE_CEILING_MS = 20_000`) are derived
   from the 30 s budget and never lifted from one observed sample. Companion refusal-record facts
   (frozen per-attempt stage snapshot; phase line absent while the breach is real) are pinned by
   `packages/cli/src/__tests__/extension-boot-refusal-record.test.ts`.
2. **The light-boot flags bound only the init backlog.** `skipArchiveReintegrationOnInit` /
   `skipPatchnodeReconcileOnInit` (set by the extension boot, `packages/cli/src/extension.ts`
   ~:925–926, verified present in the served bundle) reach `TaskStore.init` only
   (`startup-factory.ts` → `lifecycle-ops.ts` `initImpl`): they skip archive reintegration and the
   forced Patchnode reconcile. `applySchemaBaseline` runs unconditionally inside
   `bootSchemaBackendOnce`, before `store.init` is ever reached — the light-boot flags do not cover
   the schema phase.
3. **Served-bundle identity caveat.** At measurement time the running serve bundle lagged trunk by
   18 commits, so "same build" was false for the process serving the refusals. A reader comparing
   the measured numbers above against trunk source must not assume build identity.

The `## Boundaries` rules above govern this section unchanged: absolute ceilings plus wire-shape
assertions only; timing ratios remain forbidden.

## Repeat waiters share one budget (RUFU-1099)

Two measured windows produced the same misleading pair of answers, and both are cited here because
this is where operators land for the symptom:

- **2026-11-20 (reviewer tick, two surfaces ~43 s apart).** `fn_agent_show` and `fn_task_logs_read`
  both answered `fn extension TaskStore boot timed out after 30000ms` with IDENTICAL stage timings
  (`connect=1ms applySchema=4482ms schemaBackend=4483ms`) but `elapsed 30038ms` and `elapsed 73786ms`.
  One boot, two full budgets, one indistinguishable answer: the second caller joined a boot whose
  deadline the first caller had already reported and paid a second budget against it.
- **2026-12-03 (production, 13:00-13:52Z, one project root).** Eleven `deadline` outcomes in one
  hour (16 of 17 rows on that root), `durationMs` reaching 135542 - over four times the 30 000 ms
  constant this family names - with the waiting caller receiving nothing but the cooldown notice. A
  claimed planning card was stranded until the abandoned-planning sweep's 45 min claim / 40 min
  silence thresholds elapsed; that day the sweep wrote 352 `-no-action` lines and zero repairs.

The contract now: **the budget belongs to the boot, not to the waiter who happens to arrive.** A
caller that would join an attempt whose deadline was already reported is refused at once - no second
race, no new boot, no deadline re-arm - with an answer that names the boot (`boot#N`), its age, its
budget, and the caller's own zero wait, and says only that the boot "had not finished" at a named
age. No completion claim is ever made about an abandoned boot: no surface measured a terminal
state, and a later call is documented to have been served. The refusal window ends the moment the
boot settles in either direction (late-success serves from the cache, late-failure serves its named
cause), a cache hit outranks it, and host injection clears it. Pinned by
`packages/cli/src/__tests__/extension-boot-waiter-attribution.test.ts` (fake timers only; no
boot-time ratio is asserted, per the Boundaries rules above).

## Addendum 2026-12-20 — RUFU-1284 re-sighting and what the shipped fix did not cover

The class re-sighted three times after RUFU-275/RUFU-377 closed it: 2026-11-30 (prod build
ae62b1c4ae, `taskStore.construct` 152-203 s, 28 `outcome=deadline` records in 5 h), 2026-12-11
(new projectRoot `/home/schindler/git/stash`, construct 164-166 s), 2026-12-12 (new stage shape:
`projectIdentity` + `applySchema` consumed the budget before construct reported). The shipped
light boot (archive reintegration + patchnode reconcile skipped) did not cover the task-log
side-table catch-up pass, which runs unconditionally on every open and measured 75-76 % of the
light open at board calibre.

The fixture blind spot: `boot-backlog-attribution.pg.test.ts`'s light-boot wire proof filtered
issued statements with `/FROM\s+"?project"?\."?tasks"?/i` and then matched only the quoted
drizzle projection token `/"log"/`. The two heaviest passes a light open still performed —
`repairDoubleEncodedTaskLogsAsync` and `catchUpLegacyTaskLogEntries` — issue RAW SQL naming the
`log` column unquoted (`jsonb_typeof(log)`, `jsonb_array_elements(log)`), which the matcher could
never see. The matcher now carries two patterns: the quoted projection contract (unchanged) and
a wire-truth matcher (quoted OR bare `log`).

RUFU-1284's remedy: the transient seam defers the catch-up via `skipTaskLogCatchUpOnInit`, and an
abandoned boot stops starting new backlog passes after the caller's deadline (the orphan still
caches and serves later callers). The 30 s budget and 5 s cooldown are unchanged. Full attribution:
`docs/solutions/performance/taskstore-construct-window-attribution.md`.
