---
category: architecture-patterns
module: packages/engine/src/scheduler.ts
date: 2026-08-12
problem_type: performance
severity: high
applies_when:
  - "Looping a per-task store read inside a scheduler/engine pass that visits the same task multiple times"
  - "Seeing Drizzle buildQueryFromSourceParams dominate a CPU profile (~70%) or runaway pg_stat idx_scan counts on a selection/config table"
  - "Adding any caller-owned per-pass cache to a hot engine loop"
  - "A dashboard or engine process grows its heap while latency stays fine, and the growth follows board size"
  - "A read-only board consumer re-resolving the project lane vocabulary (or any epoch-invalidatable project answer) on every call"
  - "A hot store read seam with no caller-owned cache, where sampled attribution must name the caller and the window row must carry the seam's cost"
component: scheduler
tags:
  - performance
  - query-storm
  - workflow-selection
  - drizzle
  - per-pass-cache
  - fnxc-workflowscheduling
related_components:
  - development_workflow
  - scheduler
  - workflow_resolution
---

# Workflow selection read-once-per-tick in the scheduler (the RUFU-073 query storm)

## Symptom

Production CPU sat at 62–70% and the health API took 0.77–2.0s. A `cpuprofile` showed **70.6% of the
node event loop inside Drizzle's `buildQueryFromSourceParams`** (the SQL-string compiler) — the engine
was *building* identical SQL statements nonstop, not waiting on the database. `pg_stat_user_tables`
confirmed the loop was a **cache-miss loop on reads**:

- `project.task_workflow_selection.idx_scan` grew ~232 q/s nonstop (121M cumulative index-scans, only
  281 inserts).
- `project.config` `workflow_prompt_overrides` ~108 q/s (127M scans, 0 inserts).

The DB was not the bottleneck (PG did 5 selects in 46ms, no locks, ~15 connections) — the node process
was flooded by per-read Drizzle SQL-string construction.

## Root cause

`resolveTaskParkedColumns(store, taskId)` resolved the task's workflow IR via
`resolveWorkflowIrForTask(store, taskId)` **without a selection cache**. That is a separate
PostgreSQL select of `task_workflow_selection` (plus a Drizzle SQL build) per *call*. In a single
scheduler event the SAME task is parked-resolved up to ~6×:

`task:moved` merge reconciliation, `task:updated` unpause wake, planning-finished wake, approval-cleared
wake, `task:deleted` dependency reconciliation, and the agent-link rollback path. With 22 active
projects that composed to ~340 q/s of Drizzle SQL building.

## The fix: a caller-owned per-tick selection cache

`resolveWorkflowIrForTask(store, taskId, irCache?, selectionCache?)` and its
`resolveWorkflowIrForTaskWithProvenance(..., selectionCache?)` already accept a
`WorkflowSelectionCache = Map<taskId, WorkflowSelection | undefined>`. The scheduler now creates a
**fresh** selection cache at the top of each event/loop scope and threads it through every
`resolveTaskParkedColumns(store, taskId, selectionCache?)` call. Note the argument positions differ:
the selection cache is the **3rd argument** of `resolveTaskParkedColumns`, whereas it is the
**4th argument** (after the optional `irCache`) of `resolveWorkflowIrForTask(store, taskId,
irCache?, selectionCache?)`. It is also threaded through the `emitHighOverlapFanoutWarnings` escalation
sweep and the PR-hydration sweep:

- Each task's selection is read **at most once per tick** (not once per park-resolution).
- The cache is **strictly per-call/per-pass**: a fresh Map per event/sweep, discarded at scope end.
- A selection WRITE by a later pass is always observed, because the next pass creates a fresh Map.

### In-flight read coalescing (race the first cut hit)

The first iteration put the coalescer only in the sync fallback, and concurrent wake closures sharing
one cache could each see the cache still-empty (the `.has` check runs before the first `await`
resolves) and all hit the DB. The fix tracks an in-flight promise per caller-owned cache object in a
`WeakMap<WorkflowSelectionCache, Map<taskId, Promise>>`: only the first closure performs the read;
later concurrent closures `await` the same promise. The weak key binds it to that pass, so it is NOT a
global/infinite cache and auto-releases when the pass cache is GC'd.

## Invariant (FNXC:WorkflowScheduling)

Selection caches are **per-call/per-scheduler-pass only** and are **strictly invalidated next poll** —
never a global/infinite LRU. A throwing read is deliberately **not** cached so transient PostgreSQL
failures are retried next pass; therefore **instrumentation must count reads, not infer them from
cache-key presence**.

## Verification contract

- A regression test drives one scheduler tick that clears unpause + planning + approval wakes for the
  same task and asserts the selection is read exactly once (not 3×), that N distinct tasks read ≤ N
  selections, that an empty task set reads zero, and that a **second** tick re-reads (proving the
  cache is pass-scoped, so a selection write between ticks is observed).
- The existing resolver contract tests (`workflow-ir-selection-cache`, `workflow-ir-resolution-provenance`)
  pin the per-call caching semantics; the sync-only store path dedups the same way.
- Production verification: `task_workflow_selection` idx_scan growth rate must drop from ~232 q/s to
  below ~30 q/s, health API < 0.5s, CPU < 40%.

## Read-path hydration: prefetch, never resolve per row (FN-9261)

The same resolver is used by task-store hydration. `listTasks`, `searchTasks`, and
`listTasksModifiedSince` used to resolve every row independently, turning one board read into one
selection query per card (and two or three per card for incremental hydration). On an idle board of
about 107 live tasks, hold-release prefetch alone took 1.7–3.2 seconds and regularly exceeded its
10-second budget.

Use `prefetchWorkflowSelections(store, taskIds, cache)` at the start of every multi-row hydration
pass. It deduplicates ids, reads missing selections once through the batch reader, and writes every
requested id to the pass cache. Missing persisted selections are deliberately stored as `undefined`:
cache membership then prevents a second query while the normal resolver still selects
`builtin:coding`. A failed or unavailable batch reader leaves missing keys untouched so existing
individual resolution remains the safe fallback.

`listTasks` additionally accepts optional caller-owned `selectionCache` and mutable
`selectionReadTally` options. The tally reports actual `{ batched, singles }` work performed by the
store; consumers such as hold-release must fold it into diagnostics rather than infer reads from
cache size. Both a successful batch and a degraded sequence of individual reads populate identical
cache entries, so size growth cannot truthfully distinguish them.

**Rule:** every new multi-row task hydration pass prefetches selections once before per-row workflow
resolution. Single-row `getTask` remains deliberately unbatched because it has no N+1.

## Workflow IR coalescing and observed-read accounting (FN-9274)

A caller-owned IR cache is sufficient only when concurrent misses coalesce. `inflightIrReads` mirrors
`inflightSelectionReads`: a `WeakMap` keyed by the pass cache stores pending promises by effective
workflow key, so concurrent rows join one definition read and parse. The weak key keeps this strictly
pass-scoped; missing or throwing definitions still do not enter the result cache and remain retryable.

When a cache is shared across passes, report reads with an observed-read tally incremented exactly at
the `getWorkflowDefinition` call site. Do not derive it from distinct ids, cache entries, or prefetch
attempts: those report nonexistent reads for built-ins, absent selections, and warm caches while hiding
retryable fallback reads. Each read has one accounting mechanism only: a counting proxy or an
observed-read tally, never both.

## Batched resolution passes: the heap axis the query storm never had (RUFU-588)

Everything above bounds **how many queries** a pass issues. RUFU-588 is the same resolver costing a
dashboard process its heap, and no number of coalesced queries prevents that, because the retention unit
is not the query — it is the **await**.

A per-card `await` inside a loop over a whole board is a suspended frame. The card it is waiting on is its
local, so the frame keeps a materialized board batch alive until the database answers, and its own
continuation keeps the list that produced it alive. A health route that walks the board twice therefore
parks roughly two frames per card, per refresh, and a poller refreshes faster than those complete. The
route answered correctly and in reasonable time the whole time: the heap grew while the latency stayed
fine, which is why a query-count reading of this resolver missed it.

### The seam

`createWorkflowResolutionPass(store, taskIds, options?)` in `@fusion/core` resolves an **explicit set of
cards** through the batch readers first, then hands out answers synchronously:

```ts
const pass = createWorkflowResolutionPass(store, tasks.map((t) => t.id));
for (const task of tasks) if (pass.lanesFor(task.id).countsTowardWip) active += 1;
```

- `irFor` / `provenanceFor` / `lanesFor` never await and never issue a read: a miss is `undefined`, which
  is the same thing a missing or unparseable selection means to the singular resolver. So the pass answer
  is not "absent work", it is "no verdict" — the caller leaves the card alone, as the failure path always
  did.
- `lanesFor` is `resolveLifecycleColumns` over the same IR, so batch and per-card callers cannot disagree
  about a card's lanes. A pass that changed which lane a card is in would be an outage dressed as a
  performance win.
- A pass **does not** replace the singular resolver, which is correct for one card: a single card costs
  one read either way, and batch plumbing buys nothing. A sweep that resolves only *some* of the cards it
  walked can still use the same pass.
- Caches default to plain `Map`s — pass lifetime. Sharing across passes goes through
  `EpochedWorkflowSelectionCache` / `EpochedWorkflowIrCache`, never a fresh cache hoisted out of a loop,
  which is an unbounded cache with a name that promises the opposite.
- `mapWithConcurrency(items, limit, fn)` is the shared fan-out for what cannot be batched (a classify step
  that runs git, parses, or arbitrates). It keeps a shared cursor rather than a per-worker range, so a
  rejection strands no range, and it waits for started workers before rejecting. A fan-out with a cursor
  bug reproduces the frame pile this replaced, which is why the helper is shared and tested rather than
  written per sweep.

### Why an IR cache is not coverage

Every site this task converted already passed an `irCache`. That bounds `workflow_definitions` reads and
**nothing else** — the per-card `task_workflow_selection` reads were untouched and uncounted. A cache
threading test that injects only an IR cache therefore certifies a half-threaded call site.

**Rule:** when a test or a caller threads caches, thread both, and assert the read shape by **counting at
the store seam** (`{ singles, batched }` plus definition reads). A cache's size can never distinguish a
batch from N singles — both leave the same entries behind.

### Deliberate residue

- `detectGridlock`, hold-release, list hydration, and the board-workflows route already batched; the
  guards that pinned them (`scheduler-workflow-selection-read-once-per-tick`,
  `self-healing-selection-read-shape`, `auto-claim-snapshot-bounded-db-work`) stay green and act as
  exemplars.
- Sites resolving **one** card (a tool handler, a move seam) stay singular. Converting them would add a
  batch query and a promise to a path that needs neither.
- Some loops must stay sequential for ordering (triage dispatch, auto-claim). Those got a batch pass and
  kept their sequential decision loop — batching the reads and racing the decisions are separate changes,
  and only the first is a read-shape fix.

## Uncached reads: the 500 ms memo and the pass-view miss-fill (RUFU-871, RUFU-889)

Everything above bounds reads **inside a pass that owns a cache**. The RUFU-889 census measured the
population the census found uncovered: 790,346,822 reads of the `workflowSelection` seam over 14.8 days
(worst window 170,100 reads in 5 minutes, ~567 reads/s), of which 77 resolver call sites thread a
selection cache, ~50 sequential sweep/sweep-adjacent sites thread nothing, and a short tail of
single-card dispatch/move paths read the store directly.

Two shipped bounds cover the uncached population, and they guard different shapes:

- **The uncached-selection memo** (`readSelectionMemoTtlMs` in
  `packages/core/src/workflows/workflow-ir-resolver.ts`): a process-scoped, per-store `WeakMap` keyed by
  `(taskId)`, holding each selection — **including an absent selection**, the N+1 the memo exists for —
  under a 500 ms TTL (`FUSION_WORKFLOW_SELECTION_MEMO_MS`, `0` disables) plus a named entry cap with
  oldest-eviction. Per-entry epoch invalidation: a selection write made **through this process** drops
  the affected entries immediately; a write made by **another process** against the shared central
  PostgreSQL is observed within the TTL, because the epoch is process-local. Hit/miss counters are
  published as retention sources (`fusion_retention_source_entries{source="selection_memo_*"}`) so the
  bound is falsifiable from `/metrics`, not just from code. This is a TTL-bounded process memo, not a
cache that escapes the invariant below: it holds no pass's identity, is evicted by cap, and never
  outlives the shapes it serves by more than the TTL.
- **The pass-view miss-fill** (RUFU-889): the scheduler's `selectionCachedStore` and the capacity
  prefill ladder's `cachedStore` (`packages/engine/src/concurrency/capacity-admission-snapshot.ts`)
  answer a cache miss from the live reader **and record the fulfilled answer into the pass's own
  selection cache — including a successful "no selection row" answer**. The batch prefill deliberately
  never seeds absence (RUFU-312: a batch may not infer absence for an id it did not read), so before
  this fill every sequential read of an absent-selection id re-issued a singles query forever,
  bypassing coalescing and the memo alike. A throwing read records nothing and stays retryable, the
  fill lives in the pass's own `Map`, and a second pass re-reads, so the pinned per-pass invariant and
  the observation of between-pass writes are unchanged. The bound is now the **pass lifetime**, not a
  TTL window owned by a different mechanism.

### Which bound covers which caller shape (RUFU-889 census)

| Caller shape | Bound |
|---|---|
| Resolver call threading `selectionCache` (77 sites) | pass cache + resolver cache fill + in-flight coalescing |
| Multi-row hydration passes | `prefetchWorkflowSelections` batch (RUFU-312): one batched read per id set, absent rows cached as `undefined` |
| Capacity/scheduler pass store views | pass prefill + **pass-view miss-fill** (RUFU-889) |
| Sequential no-cache resolver calls (sweeps, heartbeat, merger) | 500 ms memo (epoch-invalidated on in-process writes) + coalescer for concurrent duplicates |
| Direct single-card readers (move seams, dispatch paths, dashboard routes) | none by design — distinct and sequential, one read each; converting them would add machinery a single card does not need |

The census also refuted the card's per-node hypothesis: `WorkflowGraphTaskRunner.run` resolves the
selection once per run and interprets every node against the validated IR, and `WorkflowTaskRuntime`
thheads the resolved IR into `WorkflowGraphExecutor`. The confirmed per-dispatch duplication (three
selection reads per executor graph dispatch) lives in `execute-workflow-graph.ts`, outside the census
fix; see the RUFU-889 census task document.

## The lane-vocabulary memo: the same shape, one axis out (RUFU-1359)

Everything above caches answers whose lifetime is a **pass**. The project lane vocabulary — which columns
carry which lifecycle trait — has a different lifetime: it changes only when a workflow definition changes,
so a process-scoped memo bounded by the existing `workflowDefinitionEpoch()` seam is admissible where a
per-pass cache would be thrown away every tick. Measured on this host's largest board, the per-call cost was
three pool check-outs plus a full IR parse per definition, paid by EVERY `listTasks` and by every recovery
sweep's pre-loop; a stranded-hold pass spent its entire 70 s wall bound on that bookkeeping and printed
`pages=0 readWithheld=true scanMs=96916` — for three cards, read as "one expensive page".

`packages/core/src/lane-vocabulary-memo.ts` is the memo: key = canonicalized roles × board-scoped variant,
value = the resolved set plus `epoch` and `at`; hit rule = same key AND epoch unchanged AND within the 5 s
TTL (`FUSION_LANE_VOCABULARY_MEMO_MS=0` is the kill-switch); named ceiling with oldest-`at` eviction;
in-flight coalescing so a cold board fan-out performs ONE definition read; a rejected read is never stored.
The epoch/TTL split is the honest envelope: an in-process definition write is seen at once (every write seam
bumps the epoch, including the settings path that writes `enabledBuiltinWorkflowIds`); a write from ANOTHER
process is seen within the TTL, because the epoch is process-local. The TTL is longer than any request-path
burst it amortizes and shorter than the 45 s engine tick that consumes it.

**The rule this card exists to make structural: a memoized vocabulary may never decide a row move.** The
memo is opt-in (`{ memo: "epoch-bound" }`) and the split is enumerated on BOTH sides in code and pinned by
`packages/core/src/__tests__/lane-vocabulary-consumer-split.test.ts`:

- **Memo side** — consumers whose answer only filters a query or names lanes to scan, where staleness costs
  one request hiding/scanning one lane too many or too few for ≤ 5 s: `listTasksImpl`'s hidden-lane filter,
  the page/search/queue/completed/modified-since filters, the stranded-hold and planning-admission sweep
  scopes, and `listTasksInLaneRoles`.
- **Live side** — every guard whose answer decides whether a row moves, is hidden, or is refused:
  `resolveDeclaredArchivedLanes` (RUFU-564: err toward "don't move"; it has no memo parameter at all),
  the capacity/hold/move guards, the archive/delete/lifecycle surfaces, and the aggregators and
  notification/action surfaces. A fourth file opting in without being classified fails the ratchet.

The companion diagnostics half is in `docs/diagnostics.md` → Stranded-hold sweep counters: `preLoopMs=`
names the wait before the first page on every pass, and `carriedPageMs=` names the page read that carried
the pass across its wall bound (explicitly empty when none), so "the page is expensive" and "I never reached
the page" can never again be confused from one printed line.
