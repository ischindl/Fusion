---
category: performance
module: packages/engine/src/agent-tools.ts
date: 2026-12-05
problem_type: performance
severity: high
applies_when:
  - "`fn_task_list` or `fn_task_search` in a planning pass takes minutes and the card is killed for inactivity"
  - "An agent-facing board read issues one `task_workflow_selection` SELECT per card"
  - "A board read reads one `PROMPT.md` per card even though the listing prints no steps"
  - "A new agent read surface is being written and nobody has said which columns it needs"
  - "Two copies of a board reader exist and a fix has to be applied twice"
tags: [list-tasks, search-tasks, workflow-selection, prompt-md, n-plus-1, field-declaration, counted-fake]
---

# An agent board read must be flat in the number of cards

## The symptom

`fn_task_list` called in a planning pass returned after **16–25 minutes** and the card was killed as
inactive while it was alive and merely slow. Measured production `durationMs` at ~400 non-archived cards:
**960 595 / 1 068 189 / 1 485 897 ms** (RUFU-799 rev3, `diag-report-rev3`). Corroborating measurements
already on record: `fn_task_search` at `limit <= 50` measured **20 371–60 663 ms** (RUFU-801), which is
0.4–1.2 s per card; RUFU-588 recorded **~4 000 hung async frames** on this read with heap 914 MB → 2.4 GB;
RUFU-756 recorded **46 117 index scans of `task_workflow_selection` in 75 s**.

## The two independent per-card stages

One call paid twice over, and neither number existed anywhere, so the two could not be told apart even
from a 20-minute log.

**Stage 1 — one workflow-selection SELECT per card.** `resolveTerminalColumnsForTasks`
(`packages/engine/src/agent-tools.ts`) looped the cards serially and passed
`resolveWorkflowIrForTask(store, task.id, cache)`. The third argument is the **IR cache, keyed by workflow
id**, so it never answers the *selection* lookup. With no fourth argument the resolver fell through to
`readSelectionWithCoalescing` — one SELECT per card, awaited one after another, each behind the 16-slot
`SELECTION_READ_CONCURRENCY` semaphore with no timeout. The batch primitive already existed
(`prefetchWorkflowSelections`, RUFU-312) and `listTasks` already honoured a caller-owned
`selectionCache`; the tool simply never passed one, so it threw the warmth away.

**Stage 2 — one `PROMPT.md` read per card.** `finalizeSlimListTask` syncs steps from `PROMPT.md` for a
slim read whose field declaration names `steps`, and *an absent declaration means "all wide fields"*.
So `slim: true` with no `fields` read and parsed every card whose persisted `steps` was empty. RUFU-627
had already built the gate; nobody at the agent call site had ever used it. The same tail existed **twice**
in the search path — in `hydrateSearchTaskRows` and again inline in `searchTasksImpl` — so gating one arm
would have left the other paying.

## Why a renamed terminal lane forces a workflow resolution on every board read

`fn_task_list` promises *active* tasks. Filtering with `task.column !== "done"` is a string literal, so on
a board whose Complete lane is renamed, a **finished card is reported to an agent as outstanding work** and
the agent reasons and acts on it. The filter therefore has to ask the card's own workflow which lanes
carry the `complete` trait — a workflow resolution on every board read, unavoidable, and the reason stage 1
existed at all. The union with the legacy `"done"` fallback and the `catch { degraded: Done only }` branch
are load-bearing: `resolveWorkflowIrForTask` *degrades* to the built-in IR instead of throwing, so a
degraded renamed board would otherwise resolve a terminal set that excludes its own terminal lane and the
filter would silently go inert. Speed is never worth that trade.

## `slim` already implies `excludeLog` — that is NOT a divergence

The two board copies differed in whether they passed `excludeLog`. They did not read different columns:
`listTasksImpl` computes `effectiveExcludeLog = options?.excludeLog === true || slim`. Describe it as a
divergence and the next person "fixes" a difference that never existed.

## The fix

1. `resolveTerminalColumnsForTasks` takes optional pass-scoped `selectionCache` / `selectionReadTally` /
   `definitionReadTally`, issues exactly **one** `prefetchWorkflowSelections` before the loop, and passes
   the warm cache into `resolveWorkflowIrForTask`. Optional, so every existing call site keeps compiling
   and behaving unchanged.
2. Both board tools declare `fields: ["description"]` — the one wide field their printed row consumes;
   `id`, `column`, `title`, `dependencies` are always-selected and not declarable. `stepsDeclared` goes
   false and the parse count goes zero. The search chain (`TaskStore.searchTasks` → `searchTasksImpl` →
   both hydrator arms → `searchTasksLike` / `searchTasksTsvector`) learned the same declaration, reusing
   `resolveLiveTaskRowProjection` rather than growing a second vocabulary.
3. `readBoardTaskRowsForAgent(store, { includeDone })` is the ONE board reader both copies call, and both
   tools publish `selectionReads {batched, singles}` + `definitionReads` in `details`. Each surface keeps
   its own clamp and formatter.

## The proof technique: a counted fake, not a timer

The discriminating measurement was already on record, so re-running a 20-minute board is explicitly not
wanted — and a wall-clock assertion in CI would be unrepeatable noise. `packages/engine/src/__tests__/
agent-tools-board-read-read-shape.test.ts` drives the real tool against a fake `TaskStore` that keeps
**separate counters** for single selection reads, batch selection reads, and `parseStepsFromPrompt` calls,
seeded over two workflow definitions with `complete`-flagged lanes:

| | single selects | batched | parses | malformed parses | definition reads |
|---|---|---|---|---|---|
| N = 50 before | 50 | 0 | 50 | 10 | 2 |
| N = 200 before | 200 | 0 | 200 | 40 | 2 |
| N = 50 after | **0** | **1** | **0** | **0** | 2 |
| N = 200 after | **0** | **1** | **0** | **0** | 2 |

`expect(at200).toEqual(at50)` is the flatness claim. The same test asserts the tally in `details` **equals**
the fake's counted tally — a self-report the store never performed would be worse than none, because it is
the surface an operator trusts.

The red state was committed **before** the production edit, with the counts recorded in the test file's own
header. A test written after the fix proves nothing about the failure it was supposed to prevent.

## Measured A/B against a real PostgreSQL (N cards, warm local server)

| stage | N | before | after |
|---|---|---|---|
| 1 — selection resolution | 40 | 16 ms, 40 singles | 2 ms, 0 singles, 1 batch |
| 1 — selection resolution | 200 | 106 ms, 200 singles | **5 ms**, 0 singles, 1 batch |
| 2 — slim board read | 40 | 70 ms, 40 parses | 38 ms, 0 parses |
| 2 — slim board read | 200 | 287 ms, 200 parses | 207 ms, 0 parses |

Read the two rows differently, because they are two different claims. **Stage 1 is now flat**: the old shape
grew 16 → 106 ms across a 5× board, the new one moved 2 → 5 ms and its read count does not move at all.
**Stage 2 got cheaper but is not flat**: its remaining growth is per-row hydration and derivation, which is
honest O(cards) CPU, not a per-card round-trip. The invariant this note states is about round-trips and
file reads. Do not sell "wall time no longer grows with board size" on the strength of stage 2's row.

A local warm server at N=200 is also not production at ~400 cards behind a contended remote pool — the
absolute production figures are the recorded incident, not this table.

## The rule for new agent board reads

- **Declare your fields.** `fields: []` means "no wide column at all"; absent means "wide". A board
  listing that prints `id`, a label, and dependencies declares `["description"]` and parses nothing.
- **Report your read shape** in counted reads, and assert an instrumented test against **counted reads and
  counted parses — never cache size**. `packages/engine/src/execution/hold-release.ts` states it: cache-size
  growth is not evidence. `{ batched: 1 }` and `{ singles: N }` are invisible from a cache length.
- **Own one reader.** A second copy of the option bag is how this card's fix would have rotted back.
- **Keep an undeclared caller on the old SQL.** `searchTasksLike` / `searchTasksTsvector` route only the
  declared branch through `resolveLiveTaskRowProjection`; the list projections omit `searchVector` and the
  slim one omits `log`, and `log` is what a searched card's `timedExecutionMs` is computed from today.

## Where the pieces live

- `packages/engine/src/agent-tools.ts` — `resolveTerminalColumnsForTasks`, `readBoardTaskRowsForAgent`,
  `createTaskListTool`, `createTaskSearchTool`
- `packages/engine/src/triage.ts` — the second `fn_task_list` / `fn_task_search` copy, now on the shared reader
- `packages/core/src/task-store/reads.ts` — `stepsDeclared`, `finalizeSlimListTask`, `hydrateSearchTaskRows`,
  `searchTasksImpl`
- `packages/core/src/task-store/async/async-search.ts` — `declaredSearchProjection`
- `packages/core/src/workflows/workflow-ir-resolver.ts` — `prefetchWorkflowSelections`, the `{batched, singles}` tally
- Tests: `agent-tools-board-read-read-shape`, `triage-board-read-shared-reader`,
  `search-read-field-declaration`, `postgres/search-tasks-field-declaration.pg`,
  `postgres/list-tasks-selection-batching.pg`

Related: `list-tasks-derive-optout-and-memo.md` (the derive/memo layer),
`board-read-column-narrowing-measured-null-on-heap.md` (why the transfer is the bill),
`idle-board-read-cost-and-poll-discipline.md`.
