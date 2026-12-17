---
category: performance
module: packages/core/src/task-store/reads.ts
date: 2026-09-09
problem_type: performance
severity: high
applies_when:
  - "A heap profile attributes tens or hundreds of MB to `listTasksImpl` over a few minutes"
  - "An engine timer (triage poll, scheduler tick, gridlock sweep, lane-role sweep) re-reads the whole board every few seconds"
  - "`task_workflow_selection` or `workflow_prompt_overrides` dominate `pg_stat_activity` even though the overrides table is empty"
  - "A startup/slim list memo returns correct data but costs a full deep clone on every hit"
  - "A recurring full-board sweep moves megabytes per pass while reading none of the heavy `log` column"
  - "`/api/health` answers in seconds while a board mounts and the log repeats `failed to sync steps from PROMPT.md` for the same cards"
  - "A cached step list appears to change status by itself, or one card's plan serves another card's edits"
component: task-store
tags:
  - performance
  - listtasks
  - derive-optout
  - memo
  - gc-churn
  - board-parity
  - listtasksderiveoptout
  - excludelog
  - listreadpromptparsecache
related_components:
  - task_store
  - engine_scheduler
  - engine_triage
  - engine_gridlock
  - engine_project_engine
  - engine_hold_release
---

# `listTasks` derive opt-out, the shared startup memo, and the `excludeLog` shape (RUFU-201, RUFU-202)

## Symptom

A 240 s heap profile on a live 22-project instance attributed **281.9 MB of 592.9 MB live allocations**
to `listTasksImpl` — roughly 15% of all CPU, with **~19% of CPU inside the GC**. CPU was dominated by
work that no user could see: for every one of ~1313 rows, the read parsed ~30 jsonb columns *and*
computed nine-plus UI-only board signals, and the startup memo deep-cloned the entire array on every
hit via `JSON.parse(JSON.stringify(...))`. The memo's 2.5 s TTL was shorter than the ≥10 s intervals of
the timers that were paying for it, so those callers paid the derivation cost, then paid the clone
cost, and still never got a memo hit.

The same profile showed the two tables only the derivation block touches: `task_workflow_selection` at
**31.8%** and `workflow_prompt_overrides` at **41.7%** of all in-flight statements — and the overrides
table was **empty**. Every engine tick was querying a table with no rows in it to derive a badge nobody
read.

RUFU-202 found the second, dumber half of the same problem: the hold-release sweep read the whole board
once per scheduler pass and measured **avg 10 603 ms / max 159 805 ms** live, with `prefetch` ≈ 100 % of
the sweep and `evaluate` at 0 ms. It was not deriving anything useful at that point — it was transferring
the `log` column (~11 KB/row) for ~1300 rows it never read, which starved dispatch (`todo=11
inProgress=0`) and left 489 passes budget-truncated.

## Root cause

`listTasks` was written for the dashboard board feed, which renders badges, and it grew one derived
signal after another onto that path (10 in total today). Engine timers were calling the same function
— some of them with `slim: true`, which does **not** skip derivation — because it was the only board
read available. The derivation is the only producer of the selection/overrides reads, so the query load
was pure UI-signal work executed on headless paths.

## The three levers

1. **`derive: false` opt-out** (`ListTasksOptions`, `packages/core/src/task-store/reads.ts`). Skips the
   per-row derivation block *and* its pass-level feeders (settings read, merge-queue set, IR cache,
   selection prefetch, page-local column map). Keeps the SQL fetch, row parsing, the slim
   steps-from-PROMPT.md sync, and the `log: []` output shape. **Omitted means `true`** — the opt-out is
   always caller-opt-in, because the board feed must keep every badge it renders today.
2. **Frozen, shared memo entries.** A memo hit hands out the same frozen array and the same frozen row
   objects instead of deep-cloning. A hit performs zero per-task allocation. Callers that need to mutate
   copy locally — the freeze is deliberate and must not be weakened to satisfy a mutating caller.
3. **Mutation invalidation.** A task lifecycle event or a `task.json` write clears the memo, so
   correctness does not depend on the TTL alone.

## The `derive: false` field contract

An opted-out row carries **none** of these fields — not even as an own property with an `undefined`
value, so a consumer can never mistake "derived and found nothing" for "never derived":

`inReviewStall`, `stalePausedReview`, `inReviewStalled`, `stalePausedTodo`, `ageStaleness`,
`stalledReview`, `retrySummary`, `stallReason`, `reviewBypass`, `timedExecutionMs`.

`column` itself is a **persisted** field and stays present, which is why engine sweeps are safe to
convert. Review/WIP/Hold *lanes* on a custom board are lifecycle-resolved, not persisted; a converted
caller must not take a lane from a row field but resolve it by id with `resolveTaskLifecycleColumns`
(the engine sweeps that already do this are exactly the ones converted here).

## Memo semantics and the staleness ceiling

`TaskStore.STARTUP_SLIM_LIST_MEMO_TTL_MS` is **15 s**. Within one process, a mutation invalidates the
memo immediately, so the TTL is the fallback rather than the primary bound, and it takes two seams to
cover every mutation: the store's own `task:created` / `task:updated` / `task:deleted` listeners, plus
the unconditional invalidation inside `writeTaskJsonFileImpl` that every `task.json` write passes
through. The second seam is what covers `moveTask`, because a move emits `task:moved` — an event the
memo does not listen to — so the artifact write is the invalidator there (the complete-lane move arm
emits `task:updated` as well; a same-column handoff changes no row field and needs no invalidator).

The memo key carries every dimension that changes the **result shape** — archive scope (`all`/`active`),
column filter, `columns`, `excludeColumns`, `sort`, derived vs raw (`derive`), and live vs forensic
(`includeDeleted` → `live`/`deleted`). A snapshot is never handed to a caller whose requested shape
differs from the one that filled the entry. Soft deletion stamps the historical `archived` sentinel
column, so an `active`-scope read hides tombstones through the column filter. That was the whole story only
while a forensic read needed `includeArchived: true` to differ at all: `GET /api/tasks?includeDeleted=1` asked
for the tombstones and answered `[]`, because the implicit sentinel-lane exclusion dropped the row before
`includeDeleted` ever reached the live-row filter. RUFU-583 relaxed that exclusion for a forensic read only, so
`includeDeleted` now changes the payload on BOTH scopes: the `active` scope, where the sentinel predicate and the
live-row filter are both in play, and the `includeArchived: true` scope, where only the live-row filter is. That
is why the key keeps carrying the axis - a default-scope board snapshot and a default-scope forensic snapshot are
two different result sets, and sharing one entry between them would hand a board read a tombstone-bearing
snapshot or starve a forensic read of the rows it asked for, for up to one TTL. Both fill orders are pinned, for
both scopes, by
`packages/core/src/__tests__/postgres/list-tasks-derive-optout.pg.test.ts`.

<!-- FNXC:TombstoneLifecycleProjection 2026-11-17-18:10 (RUFU-583): this paragraph stated that the only reads `includeDeleted` changes are `includeArchived: true` ones. That was the retired behavior described as intent, and it is the sentence that made an unreachable forensic flag look designed. -->

**Across processes there are no events** — a second engine/dashboard process writing the same database
can leave this process serving a snapshot up to 15 s stale. That is the accepted trade-off: every
converted caller is a timer that already tolerates a one-tick-old board, and the alternative (a shorter
TTL) reintroduces the miss storm that made the memo useless. A converted caller that cannot tolerate
15 s of staleness must pass `startupMemo: false` and keep its own fresh read.

`startupMemo: false` remains deliberate on the scheduler's two tick reads for exactly that cross-process
reason — not because in-process mutations can go unseen. They cannot: `updateTask` clears the memo through
the `task:updated` listener, and `moveTask` clears it through the `task.json` write seam; both arms are
pinned by tests. What no in-process mechanism can observe is a write from **another** process, and this
tick read gates `todo → in-progress` graduation, where a card a peer process already moved would mean a
double dispatch. That read therefore keeps its guaranteed-fresh read instead of inheriting the ceiling.

## The `excludeLog` read shape (RUFU-202)

`derive: false` removes the derivation and its feeder reads, but it does **not** shrink the SQL
projection: `log` is still selected, and on the live board it is the heaviest column at ~11 KB/row. A
full-board sweep therefore still moved ~14 MB per pass. `ListTasksOptions.excludeLog` drops that column
from the projection for a caller that provably never reads it.

It WAS **only effective alongside `derive: false`**, and that gate is gone. With derivation on, `log`
had been a derivation *input* — `stalledReview`, `inReviewStall(ed)` and `timedExecutionMs` were
computed from log entries before any wire stripping — so `excludeLog` with derivation on was a
documented no-op rather than a silent badge regression (`FNXC:TaskStoreReads 2026-07-05-15:30` is the
incident that restored the log read for exactly that reason). RUFU-615 removed the reason: those five
figures are now maintained at WRITE time into `timing_total_ms` + `log_recent`
(`task-store/task-log-projections.ts`), so a deriving caller can ask for a `log`-free row and keep
byte-identical badges. `task-log-projections.pg.test.ts` proves the identity; `slim` now implies the
drop, and the `slim` veto that used to guard it was protecting a column nothing could read (`task.log`
is assigned `[]` on both slim paths, so no slim consumer could ever have observed an entry).

**Use `excludeLog`, not `slim`, to shed the log column.** `slim` bundles the drop with
`finalizeSlimListTask`, which derives `steps` from `PROMPT.md` for every task whose persisted `steps` is
empty, through `parseStepsFromPrompt`. That funnel is a memo (see the next section): a warm read costs one
`stat` per such task and a real `readFile` + parse at most once per card per process. It still costs the
first pass in a process, and `slim` also blanks
`prInfo`/`prInfos`/`issueInfo`/`sourceIssue`/`attachments`/`review` and can newly populate
`steps`. A bandwidth change must not be able to shift a release decision, and a timer sweep that never
reads `steps` has no business paying for that parse. `fields: [...]` without `steps` is the shape that
pays nothing at all.

## The `PROMPT.md` steps-derivation memo (RUFU-495)

The `slim` path above is the funnel, and it was the actual event-loop stall: `finalizeSlimListTask` ran
`parseStepsFromPrompt` per row per call, so a 454-card board re-read and re-parsed up to 454 files on
every board mount, and re-threw for every malformed one — 572 `failed to sync steps from PROMPT.md`
warnings in 331 s from 9 distinct cards while `GET /api/health` took 2.9–5.6 s.

**What shipped in `117afa5799`** (`packages/core/src/task-store/task-artifacts-ops.ts`, not a new module):
the parse is memoised per `TaskStore` instance through a module-scope `WeakMap`; freshness authority is
the file's `mtime` + `size` re-`stat`-ed on every call, never a TTL; concurrent parses of one cold card
are coalesced; a parse failure is remembered, so a permanently malformed card costs one `stat` per read
instead of a read, a parse and a captured stack trace; and the warning is deduplicated per card.

**What the RUFU-495 residual pass changed** (same module):

| Hazard closed | Rule |
| --- | --- |
| A cache hit handed out the cached array itself, and `updateStep` writes a step's `status` into the array it was given | Every return path (`copyPromptSteps`) hands out a copy; the cached array is the memo's own canonical value and no caller can reach it |
| The failure entry was inserted with no size check, and the warned-key set was cleared wholesale at its cap — silently re-arming every card ever warned about | Both collections share one named bound, `PROMPT_STEPS_CACHE_MAX = 4096` per store, and one insert rule (`makeRoomForBoundedKey`): grow by at most one per key, never grow on a repeat write, drop the OLDEST at the bound |
| The in-flight map was keyed by card id, so a parse started before a `PROMPT.md` rewrite could be served to a reader that had already validated the newer file | The in-flight key is the card id plus the stamp the joining read validated |
| Absence was declared as a `{ kind: "absent" }` cache variant no code path could produce | Absence is a cache delete plus a falsy return; the unreachable variant is gone |
| `updateStep`'s auto-init warning was not behind the gate | `shouldWarnPromptParseFailure` keys on the CARD ID, so one line per card per process across `listTasks`, `searchTasks`, `searchTasksGlobal` and the auto-init, with the reported text byte-identical |
| Nothing could answer what the memo was doing | `getPromptStepsCacheStats(store)` reports `liveEntries`, `liveWarnedKeys`, `bound` and monotonic `hits` / `misses` / `coalescedJoins` / `invalidations` / `evictions` / `warnedCards`; ids and counts only. `__resetPromptStepsCacheForTests` and `__setPromptStepsCacheBoundForTests` are the test seams |

**Retention, per the heap-growth runbook:** the bound is the named 4096 above; a 7-step entry measures
1 466 bytes retained (2 594 bytes at 14 steps) and a warned key 20 bytes, so both collections sitting at
the cap is roughly 6 MB, and an entry carries no `PROMPT.md` text. Nothing is expired on a timer, and
nothing is deleted when a task is deleted — an entry leaves by oldest-first eviction at the bound or when
its store is collected. On restart all counters and entries are simply rebuilt from the files: the loss is
a cold first pass, which is what the product always did. It is not registered with the dashboard retention
census because `@fusion/core` cannot import `@fusion/dashboard`; the in-process stats call above is the
observation surface, and `pnpm check:retention-coverage` still reports `packages/core/src` as a pending
(not yet gated) root.

**Rollback boundary now.** The delivered memo and the residual pass are one module and the residual is not
optional on top of it: reverting the residual reintroduces the shared-array mutation (one `updateStep`
can poison a card's plan for the life of the process), the unbounded failure insert, and the wholesale
warn-set clear. Reverting the whole module returns `slim` reads to a per-call, per-card file parse, which
is the stall this card was filed for. Neither half has a keeper flag or a setting; the only supported
state is both halves together.

### Measured before/after (RUFU-495)

| Measurement | Before (production, 454 cards, engine running) | After (measured 2026-11-11, 450-card scratch project, real `fn serve`, free port, engine paused) |
| --- | --- | --- |
| `GET /api/health` during a board mount | 2 918–5 560 ms (5 379 / 4 939 ms quoted in the report) | median 2–6 ms, worst single sample 50 ms, across 72 samples in four passes |
| `GET /api/agents` during the same load | 3 874 ms | median 33–201 ms, worst single sample 293 ms (in the 4-concurrent-read pass) |
| `failed to sync steps from PROMPT.md` | 572 lines in 331 s from 9 distinct cards (~1.7/s) | 10 lines for 10 distinct malformed cards, across 25 board reads, 15 agent reads and 12 forced full invalidations of all 450 files — one line per card per process |
| Engine-stopped floor for reference | 13 ms | not applicable (the scratch server ran with the engine paused) |

Honest limit of that measurement, recorded because it is the part an operator must not over-read: the
synthetic board did NOT reproduce the multi-second stall. Forcing a full re-read and re-parse of all 450
`PROMPT.md` files (450 x 24 KB = 11 MB) before every single list read cost about 20 ms of request time on
this host, and `health` stayed at 6 ms while it ran. The list read's own lifecycle and workflow-IR work
dominates here in a way it did not on the production box, so the elimination of the re-read rests on the
deterministic `readFile`-count tests (`list-tasks-prompt-steps-memo.pg.test.ts`: a second list read costs
0 additional reads against real PG rows and real task directories), and this live run proves only that the
endpoints stay in the millisecond-to-low-hundreds range and that the report fires once per card.

Two rejections worth repeating:

- **`excludeColumns: ["log"]` is not a column projection.** `ListTasksOptions.excludeColumns` filters
  board **lanes**, and setting it also switches off `listTasksImpl`'s `excludeColumn: "archived"`
  narrowing — which puts archived cards back into a release-decision pass.
- **Widening the gate to every opted-out read is wrong too.** `project-engine.ts`'s
  `listTasksInLaneRoles` is deliberately non-slim *and* `derive: false` because `canMergeTask` →
  `hasAutoHealableVerificationBufferFailure` reads `task.log`. The drop must stay per-call-site and
  explicit.
  <!-- FNXC:TaskLogProjections 2026-12-16-22:28 (RUFU-635): the stated reason is a stale claim — corrected in place, not rewritten. -->
  *Correction (RUFU-635, measured):* the reason quoted above has been false ever since RUFU-584 inverted
  the lane-role read's default — `const excludeLog = opts.includeLog !== true;` — and no caller ever
  opted back in, so the predicate already received `log: []` on the merge-enqueue path. RUFU-635 moved
  the predicate's log clause onto the projected verification signal (read once per pass for the
  retry-exhausted subset only), so the clause no longer names `task.log` at all. The per-call-site rule
  itself stands: it is the only door that keeps a retention auditable.

The startup memo needs no key extension for `excludeLog` on its own: it is gated on `slim`, and `slim`
implies the drop, so within the memo's gate the effective decision is constant. It did need the
dimensions RUFU-627 added — see the read-shape key section below.

## Converted call sites and their field-read audit

Every conversion names the fields its consumers read inside its own `FNXC:ListTasksDeriveOptOut` comment.
The rule for accepting a conversion: no field any consumer reads may be one of the ten derived signals.

| Site | Consumers read | Note |
| --- | --- | --- |
| `triage.ts` admission-provider refresh | id, column, status, paused/userPaused, priority, dependencies | planning admission |
| `triage.ts` per-column sweep | id, column, status, priority, createdAt | planning sweep |
| `triage.ts` poll/discovery read | id, column, status, paused, dependencies | `discoverReadyPlanningTasks` |
| `scheduler.ts` both tick reads | id, column, status, paused, priority, dependencies | `startupMemo: false` retained: the graduation gate will not inherit the cross-process ceiling described above |
| `healing/gridlock-detector.ts` sweep | id, column, paused, nextRecoveryAt, sliceId, worktree, workspaceWorktrees, dependencies, deletedAt, noCommitsExpected, sourceMetadata, priority, createdAt | settings come from the sweep's own `getSettings()` call, so the derivation block's internal fast read is not needed |
| `project-engine.ts` `listTasksInLaneRoles` | id, column, status, paused, prInfo, reviewState, steps, workflowStepResults, enabledWorkflowSteps, mergeRetries, mergeDetails, log, autoMerge(+provenance), branchContext, repositoryScope, updatedAt | stays **non-slim** (the shape claim, still true: steps re-sync). Log column: log-free since RUFU-584's default inversion (`excludeLog` defaults true, zero opt-ins) — the original "keeps the log" claim was false and is corrected by RUFU-635; the predicate's log clause now answers from the projected verification signal |
| `execution/hold-release.ts` full-board sweep (RUFU-202) | column, status, paused/userPaused/pausedReason, nextRecoveryAt, columnMovedAt, dependencies, enabledWorkflowSteps, workflowStepResults, approvedPlanFingerprint, prompt, title, description, timestamps | `derive: false` **+** `excludeLog: true`. Reads neither `log` nor `steps`, and none of the 14 `@fusion/core` helpers it calls with a task touches `task.log`, so the log column is pure transfer cost here |

The gridlock sweep additionally resolved every card's lifecycle **twice per pass** (once per
classification loop). Each uncached resolution re-issued a live workflow-selection read and re-ran
non-memoized column resolution, so a pass of N cards cost 2N of them. Both loops now share one eagerly
built, id-keyed map — which also removed a way for the two loops to disagree when a selection write
landed between them.

## Verification

`packages/core/src/__tests__/postgres/list-tasks-derive-optout.pg.test.ts` pins the contract against a
seeded PostgreSQL store: zero derivation-boundary calls and zero selection reads under
`derive: false`, non-zero and unchanged under the default options, reference-identical frozen rows on a
memo hit that additionally issues zero further derivation reads, and memo invalidation inside the TTL by
both arms — the `task:updated` event and a lane move — so neither the TTL nor a single invalidation seam
is load-bearing on its own. The tests assert state changes within the TTL window and never sleep or
poll, so the whole file runs in seconds.

The same file pins the `excludeLog` shape: the seeded row's SQL projection genuinely lacks the column
(checked on the parsed row keys, not just the `log: []` output), a non-slim `excludeLog` read performs
**zero** `parseStepsFromPrompt` calls even though the card has empty persisted `steps` and a parseable
`PROMPT.md` (the parse count is asserted against a control call that proves the file resolves),
`excludeLog` alongside derivation keeps the log column so no badge can break, and archived cards stay
off a lane-filterless `excludeLog` read.

### Measured before/after (RUFU-202)

`packages/engine/src/__tests__/hold-release-sweep-bench.pg.test.ts` (opt-in: `FUSION_HOLD_RELEASE_BENCH=1`)
seeds the deploy's shape — **4,791 cards**, ~11 KB of activity log per row, 2,911 held candidates covering
every release strategy — and measures the two shapes 20 times each against a PostgreSQL 16 server
(2026-09-09):

| Read shape | avg | p50 | p95 |
| --- | --- | --- | --- |
| pre-change (`derive` on, `log` fetched) | 2 121 ms | 2 050 ms | 2 761 ms |
| `derive: false` alone (the RUFU-201 half) | 514 ms | 502 ms | 656 ms |
| **shipped** (`derive: false` + `excludeLog: true`) | **252 ms** | 247 ms | 271 ms |

**8.4x on the read**, against a 2x acceptance gate, and the log drop is worth slightly more than the
derivation opt-out — which is what the live attribution said (`prefetch` ≈ 100 % of the sweep). Whole-sweep
medians moved **4 795 ms → 2 741 ms**, with release decisions byte-identical on all 30 passes (the bench
gates on that equivalence, plus canaries that assert each release strategy still refuses for its real
reason — otherwise an all-releases board would make equivalence trivially true).

Two honesty notes, both encoded in the bench:

- Whole-sweep wall time is **not** the ratio gate. Most of a pass is per-candidate evaluation that both
  read shapes pay identically, and on a container its spread (p50 2 741 ms / max 10 131 ms) is wider than
  the difference being measured. Gate the read; report the sweep.
- The container's sweep never reached the deploy's 10 s budget, so the bench asserts the budget claim as
  **read headroom**: the slowest shipped read (p95 271 ms) costs less than a typical pre-change read
  (p50 2 050 ms). The production-budget pass stays in the report and fires on any host that does
  reproduce deploy-scale latency (`FUSION_HOLD_RELEASE_ROWS`).

Reset discipline matters more than it looks: the per-pass board reset has to be written as
`... WHERE id IN (...) AND ("column" IS DISTINCT FROM '<lane>' OR ...)`. Rewriting all ~4 800 rows back to
their seeded lane every pass leaves that many dead row versions behind, the next pass's board scan then
reads mostly dead tuples, and the measurement becomes a function of autovacuum timing — an earlier draft
of this bench reported the pre-change and shipped sweeps as equal on a board whose reads differed by 1.7 s.

Local run (the harness needs a PostgreSQL it may create databases in — the dev box's `localhost:5432`
role is `admin-ddl-denied`, so use the dedicated test server):

```bash
export FUSION_PG_TEST_URL_BASE=postgresql://localhost:25432
pnpm pg:test:up -- --port 25432
pnpm --filter @fusion/core exec vitest run \
  src/__tests__/postgres/list-tasks-derive-optout.pg.test.ts --silent=passed-only --reporter=dot
pnpm pg:test:down -- --port 25432
```

Note: a skipped `pgDescribe` block is **not** PostgreSQL verification evidence — see `docs/testing.md`.

## In-flight coalescing of identical board reads (RUFU-627)

The memo answers one process shape: a short-lived CLI that reads the board a few times at startup
(`!store.isWatching && slim`). The production growth is the opposite shape — a long-lived server whose
`isWatching` is true, where scheduler sweeps, admission snapshots and board polling each parse the whole
board, ~0.58 GiB per parsed 2 417-row board. RUFU-627 adds the mechanism that gate cannot reach.

| Mechanism | Lives for | Gate | Consults `isWatching` | Invalidation |
| --- | --- | --- | --- | --- |
| `startupSlimListMemo` | one TTL (15 s) | `!isWatching && slim`, non-paginated | yes | TTL + `clearListReadCaches()` |
| `listReadInFlight` | exactly as long as the fetch | non-paginated, slim or full | **no** | `clearListReadCaches()`, entry dropped in `finally` |

Both build their key from the same helper, `listReadShapeKey`. Its first six dimensions are the memo's:
`includeArchived`, `column`, `columns`, `excludeColumns`, `sort`, `derive`, `includeDeleted`. That
shared helper is the point — a key built twice is how the RUFU-201 tombstone collision happened.

**The six were the memo's complete set, not the map's.** The memo's gate pins `slim` and it never sees
`compactBoardFeed`, so those two could not diverge inside it. The in-flight map has no such gate: it
coalesces slim and full reads alike, so the memo's key let an overlapping `{slim: true}` and
`{slim: false}` read share one promise and hand the joiner a row of the wrong shape (a `slim: false`
joiner of a `slim: true` fetch received `log: []` plus a `timedExecutionMs` it never asked for).
RUFU-627 found that while adding the `fields` dimension and fixed it in the same change: the key now
carries `slim`, the EFFECTIVE log decision (`excludeLog || slim`), `compactBoardFeed`, and the
canonical spelling of `fields`. The rule is now stated over the key itself instead of inherited from
the memo — **every dimension that changes the result shape is a dimension of this key** — and the memo
merely gains segments it cannot vary within its own gate. Paginated and keyset reads stay excluded by
the gate rather than becoming dimensions: a shape key cannot describe which page a promise holds.

**Why there is no TTL on the in-flight map.** A TTL makes a shared read serve stale state. An entry lives
exactly as long as the fetch it represents, so a joiner gets the same bytes the starter was already
going to get. `clearListReadCaches()` (which `clearStartupSlimListMemo()` now delegates to) drops the
entry on every `task:created|updated|deleted`, and dropping an entry never cancels the fetch — it only
stops *later* callers from joining. That is the whole correctness argument and it is the mutation test:
a caller that starts after a committed write re-issues and sees the write, while a caller already joined
resolves with the snapshot it joined.

**Read shapes that must not share.** Paginated and keyset reads (`limit`, `offset`, `afterCreatedAt`,
`afterId`, `afterQueueKey`, `afterIntakeKey`) are excluded by the gate, not by becoming key dimensions —
the shape key does not describe a page, so a promise keyed by it would serve one page to a caller that
asked for another. Callers that must observe their own just-committed write pass `coalesce: false`:
the planning claim-recovery lookups (`planning.ts`, `register-planning-subtask-routes.ts`), signal-delivery
dedupe (`register-signal-routes.ts`), and the GitHub import dedupe probes.

**A shared board is frozen.** One array is handed to N consumers, so it is `Object.freeze`d at fill, like
the memo's snapshots. A caller that wants to sort, reverse or splice copies first
(`[...rows].sort(...)`); it must not be served by unfreezing the shared rows.

## Declared field sets (`fields`) — RUFU-627

Coalescing removes duplicate parses; it does not shrink one parse. The measured cost was in the decode:
~240 KB of heap per `Task` against ~30 KB of stored row, in a path where `rowToTask`, `DataRow` and
`fromJson` held 1.327 GiB of the production process's still-live samples. `ListTasksOptions.fields` is
the second lever: a caller names the wide fields it reads, and the SELECT stops carrying the ones it
does not.

**The rules that make it safe** (`ListTasksOptions.fields` in `reads.ts`, `TaskListReadField` in
`async/async-persistence.ts`):

- The union is **closed** — `log | description | summary | steps | attachments | workflowStepResults |
  source`. `source` is a FAMILY (`sourceType`, `sourceAgentId`, `sourceRunId`, `sourceSessionId`,
  `sourceMessageId`, `sourceParentTaskId`, `sourceMetadata`, plus the six `sourceIssue*` columns the
  `Task.sourceIssue` object is assembled from). `acceptanceCriteria` is NOT in it: there is no such
  column on `tasks` — it exists only on the archive tables — so no live list row can source it.
- Everything the union does not name stays selected: identity, lane, status, timestamps, `queueBoost`,
  `nextRecoveryAt`, `dependencies`, `timing_total_ms`, `log_recent`. A declared read is therefore a
  strict **subset** of today's row, never a different row, and absent `fields` returns the pre-existing
  projection objects by reference (`list-tasks-field-declaration.pg.test.ts` asserts `toBe`).
- A declaration also suppresses **enrichment** for an undeclared field. `slim` re-parses `PROMPT.md`
  for every card with empty persisted `steps`; a read that does not declare `steps` must not pay one
  file read per card for a value it said it does not read, so the sync is skipped and `steps` stays `[]`.
  Leaving that sync in place would have made the flag able to *add* an unbounded per-pass fan-out.
- Declaring a field set is a **read shape**, so it is a key dimension and a projection-cache key built
  from one shared spelling helper. Two overlapping reads with different sets never share a fetch.
- Column-level, not post-parse: the claim is about the executed SELECT. `log` and
  `workflow_step_results` are jsonb stored out of line and compressed (`pg_column_size` vs
  `octet_length(...::text)` in the same test), so a client-side strip would still transfer and decode
  all of it. Only the SELECT can prevent that.
- It is NOT a licence to narrow a SHARED loader. `log`, `workflow_step_results` and `source_metadata`
  stay in every undeclared projection (RUFU-615's constraint: engine self-healing reads `task.log`
  markers off list-loaded rows). Only a call site with a written field-read audit may declare.

### Sites converted to declared fields, and the rest of the `slim` census

Converted in this change, each with its audit in its own FNXC comment at the call site:

| Site | Declared | Why that set |
| --- | --- | --- |
| `triage.ts` import near-duplicate comparator | `description` | maps `id`/`title`/`description`/`column`/`createdAt` into `NearDuplicateCandidate`; `resolveTerminalColumnsForTasks` adds `id`/`column` only |
| `triage.ts` FN-5152 planning near-duplicate comparator | `description`, `source` | same candidate shape **plus** `sourceMetadata.fileScope`; `source` is declared whole because `rowToTask` also derives `Task.branchContext` from that column |
| `scheduling/auto-claim-snapshot.ts` `resolveFreshAutoClaimCandidates` | `description` | candidacy reads `column`/`status`/`paused`/`userPaused`/`assignedAgentId`/`checkedOutBy`/`deletedAt`/`dependencies` (all narrow) + `id`/`title`/`description`/`createdAt`/`columnMovedAt`/`queueBoost`; `AutoClaimCandidate` has no `steps` field, so today's PROMPT.md parse produced a value `toAutoClaimCandidate` discards |
| `scheduling/auto-claim-snapshot.ts` `rebuild` | **`[]` — zero wide fields** | Step 5 moved this one. The retained snapshot record no longer owns card text (`RetainedAutoClaimCandidate`), so this pass reads only `isRunnableAutoClaimCandidate` + queue-order + lifecycle-role columns and can declare nothing. Before Step 5 it declared `description` for the body and first line the record used to keep. |

Not converted, recorded so the decision is written down rather than re-litigated per site:

| Census group (measured on this tree) | Count | Decision |
| --- | --- | --- |
| `slim` + `excludeLog`, derivation ON (RUFU-615 tranches 3-7: `self-healing.ts`, `merger.ts`, `executor/*`, `merge/*`, `worktree/*`, `agent-heartbeat.ts`, `agent-tools.ts`, `usage-limit-detector.ts`, `eval/*`, `backlog-pressure-reporter.ts`, `plugin-trait-adapter.ts`) | ~100 | `excludeLog` already took the heaviest column. `fields` needs a per-site field audit that none of them has yet, and the remaining wide fields (`steps`, `workflowStepResults`, `attachments`, `source`) are read by some of them — converting in bulk is how RUFU-201's `description`/`attachments` loss happened. Next tranche: per-file, with the count in this table lowered as each lands. |
| `slim` + `derive: false` + `excludeLog` (`triage.ts` 1069 / 1447 / 2713, `scheduler.ts` 2576 / 2658 / 2659, `healing/gridlock-detector.ts`, `scheduling/review-dispatch-sweep.ts`, `project-engine.ts`, `task-store/lifecycle-ops.ts`) | 10 | Cheapest next conversions, but NOT mechanical: 1069/2713 feed `discoverReadyPlanningTasks`, which reads `steps` (`isTaskStillInPlanningStage`) and — at 2713 — `workflowStepResults` as the only live-agent signal, so their declared set is `description, steps, source` (plus `workflowStepResults` at 2713), not the minimal one. `gridlock-detector` names `sourceMetadata` in its own audit. Declaring them is a per-site edit with its own count line here. (`execution/hold-release.ts` is the same read WITHOUT `slim`, so it is not in this census at all — RUFU-201 converted its `derive`/`excludeLog` half.) |
| `slim` with neither `excludeLog` nor `derive: false` (`triage.ts` 5211 `fn_task_list`, `scheduler.ts` 2040, `agents/agent-reflection.ts`) | 3 | These are the sites the `list-tasks-slim-excludes-log.test.ts` ratchet is for; `excludeLog` first, `fields` after. **Ratchet status:** the census in this change measures 3 and `MAX_UNCONVERTED_SLIM_SCANS` is 2, so that test is red on `main` independently of this change — a deterministic pre-existing failure, recorded here rather than quietly widened. |
| CLI / dashboard / core non-engine `slim` reads (`cli/src/*`, `dashboard/src/*`, `core/src/*`) | ~35 | Out of RUFU-627's scope: mostly one-shot CLI reads (the memo already serves them) or single-card lookups, where a declaration costs a reviewer more attention than it saves bytes. |

### The retained auto-claim snapshot is a second shape (`RetainedAutoClaimCandidate`) — RUFU-627 Step 5

`fields` narrows what a READ carries. A cache that holds the result narrows nothing, so Step 5 gave the
auto-claim snapshot its own record type, because the two shapes answer different questions:

| Shape | Owned by | Carries card text? | Why |
| --- | --- | --- | --- |
| `AutoClaimCandidate` | a consumer, after `resolveFreshAutoClaimCandidates` | yes: `title`, `description`, `descriptionFirstLine` | `agent-heartbeat.ts:3527` scores role + soul words against `title` + full `description`, and 4763 renders `title ?? descriptionFirstLine` into the prompt |
| `RetainedAutoClaimCandidate` = `Omit<…, "title" \| "description" \| "descriptionFirstLine">` | `AutoClaimSnapshot.tasks` (30 s cache) | **no** | both consumers (`agent-heartbeat.ts:3498`, `heartbeat-wake-signals.ts:269`) hand the array to `resolveFreshAutoClaimCandidates`, which reads `id` and rebuilds the rest from the canonical row |

**Why the cache must not hold the text, not merely "does not need" it.** FN-6850 exists because a
superseded triage task reached a heartbeat prompt from this 30-second cache with its old identity text
(FN-6812). Its rule is: never render a cached card's identity text without re-resolving it. The old
shape retained exactly that text — up to 50 full card bodies, since the snapshot is bounded at 50 rows
and was measured at that bound on the live board — so the cache was storage for the one thing its own
governing rule forbids displaying. Making the cache incapable of holding it converts "I grepped, nobody
reads it" into a compile error at the field access, which is the only form of that claim that survives
the next consumer.

Dropping the three text members is also what let the **hottest** read in the file — `rebuild`, fired on
the TTL *and* on every auto-claim fingerprint invalidation — declare `fields: []`. The two auto-claim
reads still disagree about `description` on purpose: the fresh one produces the resolved candidate that
the prompt and the relevance score consume, so it must keep carrying the body.

What stays retained and why: `id`, `createdAt`, `columnMovedAt`, `baseScore`, `column`. Those are the
queue-order and lane scalars the snapshot exists to compute, and FN-509 ranks BEFORE the 50-row bound,
so removing them would change which 50 cards a snapshot may contain to save five scalars per row.

Pinned by `packages/engine/src/__tests__/auto-claim-snapshot-retention.test.ts`: the retained record's
own key set asserted on a populated board (a long `description` plus populated `workflowStepResults`),
the two reads' declarations asserted from the option bags they actually received (`[]` vs
`["description"]`), the resolved candidate still delivering body and first line, one read per TTL window
and zero reads for an empty candidate set, plus the duplicate-id and undefined-optional boards. Whether
`fields: []` removes columns from the executed SELECT is proven one layer down in
`list-tasks-field-declaration.pg.test.ts`, which reads rendered SQL; this file asserts the declaration,
and neither claim is load-bearing alone. Control run: mapping the rebuild back to the full candidate and
restoring `fields: ["description"]` reddens three of its five legs.

### Verification

- `packages/core/src/__tests__/postgres/list-tasks-field-declaration.pg.test.ts` — the SELECT-level
difference (rendered SQL text plus the returned row key set, so the reader cannot be accused of a
client-side strip), the reference-identity of the undeclared projections, TOAST evidence, the
non-coalescing pair in both directions, the `slim` / `compactBoardFeed` / `excludeLog` shape guards, and
the zero-`parseStepsFromPrompt` leg with its control.
- `packages/core/src/__tests__/postgres/list-read-projection-parity.pg.test.ts` — for every member of
the union, the declared row carries exactly that member's columns and none of any other member's, while
the narrow columns survive even `fields: []`; the assembled `Task` stops carrying the undeclared fields;
and reading a declared shape between two reads of the two board feeds' own option bags leaves those
reads byte-equal (the shared projection cache and shape key cannot leak a narrow row onto a board read).
- `packages/dashboard/src/routes/__tests__/task-list-wire-shape-never-declares-fields.test.ts` — the
HTTP boundary: `GET /tasks` (plain, lane-scoped, searched) and `GET /tasks/page` never pass a declared
set, and every field the store returned reaches the wire.

The file this task's spec named, `packages/core/src/__tests__/task-store-list-read-parity.test.ts`, does
not exist on this tree; the field-parity contract it is described as carrying lives in
`list-read-projection-parity.pg.test.ts`, which is what the first bullet above extends.

## Do not

- Do not default `derive` to `false`, and do not convert a dashboard/API board-feed caller. Board parity
  is the hard constraint.
- Do not unfreeze memo or coalesced rows to silence a `TypeError` from a mutating caller — copy the array.
- Do not give `listReadInFlight` a TTL, and do not coalesce a paginated or keyset read.
- Do not add a caller to the converted set without writing its field-read audit in its own FNXC comment.
- Do not pass `excludeLog` hoping to shed the log column while a badge still computes FROM it. That was
  the pre-RUFU-615 rule and it was right then: the five log-derived figures were computed from the
  column. They now read `timing_total_ms` + `log_recent`, so the drop is safe — but a NEW signal that
  derives from `log` must be wired to those projections too, or `excludeLog` blanks it silently.
- Do not drop `log`, `workflow_step_results` or `source_metadata` from an undeclared (shared)
  projection, and do not add a new member to `TaskListReadField` without naming the columns it owns
  and the test that proves the omission is observable only to a caller that asked for it.
- Do not declare a field set on a read whose consumers include a derivation you still need: `fields`
  narrows what the derivation sees, so `retrySummary` and `reviewBypass` come out empty when
  `workflowStepResults` is undeclared. Either declare the input or opt out of deriving — quietly
  serving a badge computed from nothing is the failure mode to avoid.
- Do not treat `ListTasksOptions.excludeColumns` as a column projection. It is a lane filter, and it
  disables the `archived` narrowing.
- Do not reach for `slim: true` when all you want is the log column dropped — `slim` bundles the drop
  with the PROMPT.md steps sync and the `timedExecutionMs` figure, and it blanks `log` on the way out.
  `excludeLog` is the narrow flag; `fields: ["description"]` is the one that also sheds the rest.
- Do not return the memo's own array from `parseStepsFromPrompt`, and do not add a second PROMPT.md read
  or an ungated `storeLog.warn` for this failure outside `shouldWarnPromptParseFailure`. The copy is the
  only thing standing between one in-place `updateStep` write and a poisoned plan for every later reader
  of that card, and the gate is the only reason the warning is one line per card rather than 572 lines
  per five minutes.

## Extended by RUFU-479 (the board is the consumer, and defaults are a decision)

- `resolveBoardFeedProjection(TASK_SLIM_PROJECTION, ...)` is **default ON** as of this card; the rollback is
  one statement, `FUSION_BOARD_FEED_PROJECTION=0`, and an unrecognised value keeps the default so a typo
  cannot silently disable the projection.
- The remaining cost was not the whole-board page. It was two readers that had never been offered the
  mechanism: `listTaskQueuePageImpl` (per-lane) and the board-workflows internal `Done` read, neither
  compacted nor projected.
- Measured live, first 100 cards: 6 187 083 B whole-row (61 871 B/card) -> 2 228 327 B slim -> 1 666 134 B
  projected (16 661 B/card), 36 ms -> 11 ms of SQL. A replication that subtracts only `log` overstates the
  shipped cost, because `search_vector` is already omitted by `LIST_READ_OMITTED_COLUMNS`.
- The `source_metadata` key-projection costs PostgreSQL +1.49 ms per 100-card page (2.83 -> 4.316 ms) against
  a page the node answers in seconds: the opposite sign to the rejected `log` key-projection, because
  `source_metadata` is kilobytes and `log` is megabytes of toast.
- The per-card byte ceilings and the parity contract live in
  `packages/core/src/__tests__/postgres/lane-read-projection-parity.pg.test.ts`; see
  `idle-board-read-cost-and-poll-discipline.md`.

## Extended by RUFU-635 (log-marker consumers and the board-read registry)

<!--
FNXC:BoardReadRegistry 2026-12-16-18:52 (RUFU-635):
RUFU-615 made `log` excludable from a list read and RUFU-636 made a deriving read prove sufficiency,
but three engine marker consumers still forced whole-board reads because the marker they gate on was
only visible inside the raw `log` array. This registry is the classification that lets those reads flip:
every engine list-shaped read is named with its decision (flip / migrate predicate / retain-with-reason /
already-log-free), every log-content consumer of a list-loaded row is named with its destination
(projected signal / single-row re-fetch / retained full read), and the marker literals themselves are
recorded so the projection, the SQL twin, and the consumers cannot drift. Two premise corrections are
recorded below because the card's Original Description stated them and grep proved otherwise.
-->

### Premise corrections (measured on this tree)

- **There is no `MAX_LIST_READ_TASKS`.** The Original Description describes an off-SQL N-read cliff at a
  fixed task-count cap; grep finds zero matches for that symbol repo-wide. The real cost is the per-card
  `log` payload the three flip-target reads carry, not a page ceiling.
- **`slim: true` already implies log exclusion** (`reads.ts`: `const effectiveExcludeLog = options?.excludeLog === true || slim;`).
  The reads the card names are full (`slim: false`) reads, so the flip is `excludeLog: true` on a
  non-slim read — not "add excludeLog to an already-slim read".

### Engine board-shaped reads — the registry

`FLIP` = the read flips to `excludeLog: true` in this card (Step 6). Every field the consumers read on
the row was audited before the flip.

<!-- FNXC:TaskLogProjections 2026-12-16-22:28 (RUFU-635): the registry's decisions, recorded as landed. -->

**Status after Step 6 (commit `1b87ac6d6c`): all three FLIP rows landed**, signal-first with a raw-scan
fallback, each backed by the behavioral tests in
`packages/engine/src/__tests__/log-marker-signal-consumers.test.ts` and the pg parity proof in
`packages/core/src/__tests__/postgres/board-read-shape.pg.test.ts`. The bench measured the replaced
shape: batched marker-signal read ~42 ms median over a 2 417-row board; the flipped column-scoped read
239 ms median for 403 rows.

| Site | Shape today | Consumers' field needs | Log-content consumers | Decision |
| --- | --- | --- | --- | --- |
| `self-healing.ts` `openSurfacingCycle` | `listTasks({ slim: false })` | row scalars; `steps` not read by the three surfacing specs; badges derived by the store | `alreadySurfaced` (per-prefix code match, `surfacing-sweeps.ts`); `getInReviewStalledSignal` log reads (suppression window + latest-log timestamp) | **FLIP** — both consumers move onto the projected surfacing signal and the projected envelope (the stalled-signal helper already has a `logLoaded: false` + projection path) |
| `self-healing.ts` post-done non-continuable wedge sweep | per-column `listTasks({ column, slim: false })` | row scalars incl. `status`, `error`, `mergeRetries`, `steps`, `workflowStepResults`, `mergeDetails`, `completionHandoffLimboRecoveryCount`, `column`, `createdAt` | done-marker reverse scan (wedge); `getPostDoneNonContinuableEvidence` (arbitrary outcome/action match — NOT one of the three signals) | **FLIP** — done-marker gate answers from the projected done signal; the evidence scan re-fetches the single row for cards that pass the gate (rare subset), so its verdict is byte-identical |
| `self-healing.ts` completion-handoff limbo sweep | per-column `listTasks({ column, slim: false })` | same scalar set as the wedge sweep | done-marker reverse scan (limbo); `recoverApprovedStrandedAiMergeCommit` → `hasApprovedAiMergeReview` / `getApprovedAiMergeReviewShas` (matches `AI merge review (pass N): approved` — NOT one of the three signals) | **FLIP** — done-marker gate answers from the projected done signal; the stranded-recovery check re-fetches the single row for cards that pass the gate |
| `project-engine.ts` `listTasksInLaneRoles` (merge enqueue) | per-column `listTasks({ column, derive: false, excludeLog, fields })`, `excludeLog` defaults true, zero call sites opt in | row scalars (`error`, `mergeRetries`, `status`, `column`, `paused`, `autoMerge`, `updatedAt`, `workflowStepResults`, `mergeDetails`, `steps`) | `hasAutoHealableVerificationBufferFailure` log clause — answers `false` on this path today because the rows carry `log: []` | **NOT a read flip** (already log-free) — the predicate's log clause migrates onto the projected verification signal, read once per pass for the retry-exhausted subset only (usually zero ids → zero statements) |
| `healing/stale-task-reporter.ts` `collectAllStaleTasks` | per-column `listTasks({ column, slim: false })` | row scalars; `STALE_LOG_RE` dedup scans the log for `Stale task age threshold crossed [warning\|critical]` | yes — the stale-marker dedup family | **RETAIN with reason** — that marker family is deliberately NOT one of this card's three signals; the same file already records a REJECTED `excludeLog` attempt (`FNXC:AdmissionClaimReadLogFree` sibling note) because the dedup needs the log. Follow-up candidate, out of scope here |
| `notification/complete-lane-evidence-detection.ts` | `listTasks({ column })` | `enabledWorkflowSteps`, `workflowStepResults`, `executionMode`, `humanPlanApproval`, `workspaceWorktrees` | none — the classifier never inspects the log (the site's own comment says so) | **CONVERTED in Step 6** — the full-hydration ratchet charged this zero-log-reference read; `excludeLog: true` added (verified behavior-preserving: the classifier reads no log field, only writes log entries) |
| `execution/hold-release.ts`, `scheduler.ts` (`schedulerBoardRead`), `triage.ts`, `executor/*` reads, `project-engine.ts` (`:1799`, `:6024`), `self-healing.ts` (`:17998` stranded-hold scan, `:27711` deleted-task forensic), `scheduling/review-dispatch-sweep.ts`, `scheduling/auto-claim-snapshot.ts`, `scheduling/backlog-pressure-reporter.ts`, `execution/list-wip-lane-tasks.ts`, `execution/unpause-resume.ts`, `execution/file-scope-lease-dispatch-gate.ts` | `slim: true` / `derive: false` / `excludeLog: true` with declared field sets | none of them read log content | none | **ALREADY LOG-FREE — retention proofs.** The RUFU-615 tranches converted these; the pg read-shape test must keep asserting their statements stay log-free |

### Log-content consumers of list-loaded rows — classification

Every `.log` array read in the engine was re-grepped and classified (the card's list was NOT trusted):

- **Migrates to a projected signal:** `alreadySurfaced` (surfacing prefixes), the two done-marker reverse
  scans (done marker), `hasAutoHealableVerificationBufferFailure`'s log clause (verification buffer).
- **Migrates to an existing projection path:** `getInReviewStalledSignal`'s two log reads — the helper
  already accepts `logLoaded: false` + `projection` and reads `stallSurfacedAt` / `latestAt` from the
  envelope; the surfacing runner must thread the batched envelope into the stalled spec's evaluate.
- **Single-row re-fetch (hidden consumers on flip-target rows):** `getPostDoneNonContinuableEvidence`
  (wedge) and `hasApprovedAiMergeReview` / `getApprovedAiMergeReviewShas` (limbo) match arbitrary log
  patterns that no signal expresses; they run only on cards that passed the done-marker gate, so a
  per-candidate `getTask` re-fetch keeps their verdicts byte-identical while the board read stays log-free.
- **Single-row readers — RETAIN (their rows come from `getTask`/single-row fetches, never a board read):**
  `self-healing.ts` fenced in-review-stall observer (row from `readTaskRowInTransaction`),
  `logMergeConfirmedReconcileRefusal` (prefers the durable `getTask` row), the merge-queue drain's
  auto-heal write site (hydrated per task), `evaluateCompletedPromotionFailureProvenance` (documented
  full fetch), `notification/notification-service.ts`, `agents/agent-reflection.ts`,
  `eval/evaluator-evidence.ts`, `missions/mission-execution-loop.ts`,
  `missions/mission-validation-evidence.ts`, `workflows/workflow-graph-executor.ts`, and the `executor/*`
  + `merge/*` readers (`reconcile-steps-from-git-history`, `recover-approved-steps-on-resume`,
  `optional-step-revision`, `reopen-last-step-for-revision`, `prompt-derived-eligibility`,
  `append-review-remediation-steps`, `workflow-step-satisfaction`, `handle-graph-failure`,
  `claim-review-remediation-attempt`, `pending-review-block`, `graph-resume-predicates`,
  `self-healing-optional-step-revision`, `pre-merge-gate-reseed`, `post-merge-gate-reseed`,
  `gate-reseed-budget-park`, `merger-ai`).
- **Dashboard/CLI — RETAIN:** task detail/search feed (`routes.ts`), `findInReviewStallLogEntry.ts`,
  `github-tracking-comments.ts`, `register-task-workflow-routes.ts`, `task-planner-chat-metrics.ts`,
  CLI `extension.ts` / `dashboard.ts` — these read from feeds that still select the log by design.

### Marker literals (one source of truth each)

| Marker | Literal | Writer | Readers |
| --- | --- | --- | --- |
| Surfacing prefixes | `Stale paused todo surfaced`, `Stale paused review surfaced`, `In-review stalled surfaced` (engine surfacing specs) | the surfacing sweep runner itself (`surfacing-sweeps.ts` writes `"${logPrefix} [${code}]: …"`) | `alreadySurfaced` → projected per-prefix code+timestamp signal |
| Done marker | exact action `Task marked done by agent` | `plan-review-no-op.ts`, `create-task-done-tool.ts` | wedge + limbo done-marker gates → projected done-marker timestamp signal |
| Verification buffer | log-side `[verification] test command failed (exit 0)`, `[verification] build command failed (exit 0)`, `output exceeded buffer` | `verification-utils.ts` / `run-implementation.ts` | `hasAutoHealableVerificationBufferFailure` log clause → projected bounded marker; the error-side substrings (`Deterministic test verification failed`, `Deterministic build verification failed`, `Build verification failed`, `Test verification failed`) stay on row scalars |

The core `IN_REVIEW_STALL_LOG_PREFIX = "In-review stall surfaced ["` is a DIFFERENT string from the
surfacing spec's `In-review stalled surfaced` and is consumed only by the fenced single-row observer —
it is not a flip-target marker and must not be conflated with the surfacing prefix.
