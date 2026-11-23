---
title: "Board-read column narrowing measured null on the heap: what RUFU-883 changed and what it did not"
problem_type: performance
module: packages/dashboard/src/metrics/domain-sampler.ts, packages/core/src/task-store/async/async-persistence.ts
category: performance
date: 2026-11-23
severity: high
component: task-store
tags:
  - board-read
  - listTasks
  - projection
  - declared-fields
  - heap
  - retainer-chain
  - metrics-sampler
  - measurement-discipline
applies_when:
  - "Someone proposes narrowing a column out of a board read in order to move a heap number"
  - "A heap claim is quoted against the RUFU-883 level-3 baseline of 18 801 `comments` / 18 751 `steeringComments` hydrated-Task properties"
  - "A card's acceptance asks for a retainer-chain re-measure and its instruments are outside the repository"
  - "A reader is added to the 5 s metrics tick and nobody has asked whether it declares a field set"
  - "Someone re-files a board-read card gated on a heap-collapse re-measure, or writes a new measurement lane for one"
---

# Board-read column narrowing measured null on the heap (RUFU-883)

RUFU-883 is the third of four narrowing passes that removed one heavy payload each from the same hot
board read (`log` in RUFU-756, `search_vector` in RUFU-615, the PROMPT.md re-parse in RUFU-495). It is
also the only one of the four whose *stated* acceptance was a heap number, and that number came back
null. This file records which of those two facts is durable and which was refuted, so the next author
does not spend a card re-deriving either.

## What RUFU-883 actually changed on the read

The metrics domain sampler ticks every 5 s per registered project and reads exactly one field of every
card: `packages/dashboard/src/metrics/domain-sampler.ts:139-141` declares
`SlimTaskLike { column: string }`, and the tick reads `task.column` and nothing else.

Before RUFU-883 the read could not declare that, because `comments` and `steeringComments` were not
nameable by any declared field, so they stayed in *every* projection including `fields: []`. The change
added the member and pointed the sampler at it:

- `packages/core/src/task-store/async/async-persistence.ts:219` — `comments: ["comments", "steeringComments"]`.
  One member owns BOTH columns on purpose: `rowToTask` deliberately does not merge the pair, so a reader
  handed only half of it would hold a comment view that is complete only because the other half is
  absent, which is a shape no mapper documents.
- `packages/dashboard/src/metrics/domain-sampler.ts:337` — the sampler now sends
  `listTasks({ slim: true, fields: [] })`. `slim: true` is kept, not replaced: it is what excludes `log`,
  and `fields` cannot buy that column back. The declared set is part of the read-shape key (RUFU-627), so
  this read can never be served a wide row by memo or in-flight coalescing.

The payload the intake measured against this read: a 10.35 GiB production snapshot held 394 503 live
comment-text strings under 18 801 `comments` plus 18 751 `steeringComments` properties of hydrated Tasks,
against 2 766 live cards of which 836 carry any comment at all. Those figures are the intake's offline
measurement, quoted here as the claim under test, not re-measured by this card.

## The guard that holds it

`packages/core/src/__tests__/list-read-comment-projection.test.ts` — 9 cases, run by
`pnpm --filter @fusion/core exec vitest run src/__tests__/list-read-comment-projection.test.ts`. It
asserts the projection the reader SENDS by calling `resolveLiveTaskRowProjection`
(`packages/core/src/task-store/async/async-persistence.ts:277`), the one builder `readLiveTaskRows`
itself calls, which is the same reason that function is exported at all (RUFU-615). Its legs are
deliberately on both sides of the change:

- the undeclared slim read still selects BOTH comment columns, and returns `TASK_SLIM_PROJECTION` by
  reference — that IS the intake's failure condition, pinned as the guard's positive leg, so the ~90 %
  of callers that declare nothing stay byte-identical by assertion;
- the declared-empty shape names neither comment column while keeping `id`, `column`, `status`, `title`,
  `updatedAt`, so the column counts the sampler publishes cannot shift;
- `fields: ["comments"]` returns the pair together and does not smuggle back `description`, `summary`,
  `attachments`, or `workflowStepResults`.

The consumer side is pinned separately: `packages/dashboard/src/metrics/__tests__/domain-sampler.test.ts:559`
asserts the option bag by `toEqual({ slim: true, fields: [] })` — equality, not the presence of a
`fields` key, which is the distinction that matters because `{ slim: true }` alone was the pre-fix shape.
The pair-moves-as-one-member rule has its own leg at
`packages/core/src/task-store/__tests__/read-column-cost.test.ts:132`, and the real-Postgres parity for
that member lives in `packages/core/src/__tests__/postgres/list-read-projection-parity.pg.test.ts`.

## The measurement that refutes the heap criterion (RUFU-584)

The intake's third acceptance item asked for a level-3 retainer re-measure: the hydrated-Task count
dropping from 18 801. That criterion was already refuted on `main`, in a comment block sitting in the
engine's own review sweep. `packages/engine/src/scheduling/review-dispatch-sweep.ts:670`, heading
`FNXC:ReviewSweepResolutionReuse 2026-11-05-22:33 (RUFU-584, last hot sweep left behind by it)`, states
at `:679-681`:

> That is also why the two heap fixes that narrowed what a read SELECTS (RUFU-883, RUFU-756) measured
> null: the retained mass is not the row bodies, it is the locals of ~thousands of `await` frames pinned
> while they wait

and closes at `:683-684`:

> Cutting the number of awaits per pass is therefore the lever; cutting columns was not.

So the level-3 collapse is **REFUTED, not merely unmeasured.** A null is only weak evidence when the
instrument cannot see the quantity; here the instrument saw the quantity and reported it unchanged, and
the mechanism explains why: a suspended `async` frame is a `Generator` in a snapshot, and the retainer
path of a sampled board string ends in `Array < Array Iterator < Generator`. Narrowing the SELECT changes
what one row contains; it does not change how many frames are parked waiting for rows. The criterion is
additionally not executor-verifiable at all: its instruments (`~/heap-dumps/*.heapsnapshot`, a retainer
script) are outside the repository, so no session in this tree can run them.

The lever RUFU-584 names instead is **fewer awaits per pass**, and it already has landed instances at its
own sites: the IR cache reuse that same block describes, the batched `IN (...)` selection prefetch at
`packages/dashboard/src/project-store-resolver.ts:363` (measured there as 78 % of all active PostgreSQL
time before it was batched), and `:732` of the review sweep, which declares
`fields: ["workflowStepResults"]`. Those sites own awaits. This card has none of that work.

## The in-repo lanes a future author can actually run

Both are real and both are bounded; neither is the refuted measurement.

| Lane | What it can support | What it cannot support |
| --- | --- | --- |
| `pnpm heap:floor` (`scripts/lib/heap-floor-probe.mjs`, wired at `package.json:44`) | That N genuinely-overlapping same-shape whole-board reads cost ONE underlying fetch, and that `coalesce: false` costs one per reader | Any slope, headroom, or "the floor stopped rising" claim. Its own runbook says so twice: `docs/solutions/performance/heap-floor-probe-runbook.md:15` ("needs hours and nothing shorter can support it") and `:89` ("Nothing in this file, and nothing from this probe, supports a slope or headroom claim"). Its peak rule does not even discriminate at its own calibration; the sanctioned sentence is "four overlapping same-shape board reads now cost one fetch instead of four." |
| The read-attribution seam (`recordReadCall`, `packages/core/src/task-store/read-attribution.ts:205`, called for this read at `packages/core/src/task-store/reads.ts:1290`) | Which call site produces the reads: calls per seam plus sampled caller stacks. This is what named the review sweep as the dominant producer of workflow-selection reads | Anything about WHICH COLUMNS a read selects. The seam records no declared field set, which is exactly why the census below was taken from call sites and not from `snapshotReadAttribution()`. A reader census read off this snapshot is silently blind to the thing being censused. |

A third limit, cheap and repeatedly paid for: never take a heap number at ~10 GiB. Serializing a snapshot
makes V8 raise RSS to roughly twice the live set, which trips the watchdog, and the restart is then
indistinguishable from the incident being measured.

## Census: readers on the 5 s tick, and what this card deliberately does NOT narrow

Measured on this tree by scanning every `.listTasks(` call and bracket-balancing its argument list, so
option order cannot hide a site (the literal grep this card was handed, `listTasks({ slim: true`, sees
104 of them and silently misses 58 whose `slim` is not the first option, including
`packages/dashboard/src/routes/register-command-center-routes.ts:709` — a grep whose pattern is a fixed
option order undercounts a census, which is the reason the numbers below are bracket-balanced):

- **162** production `slim: true` `listTasks` call sites; **6** declare a field set, **156** declare nothing.
- The 6 declarers: `packages/engine/src/scheduling/auto-claim-snapshot.ts:237` and `:335`,
  `packages/dashboard/src/metrics/domain-sampler.ts:337`,
  `packages/dashboard/src/project-store-resolver.ts:363`,
  `packages/dashboard/src/routes/register-task-workflow-routes.ts:2064`,
  `packages/engine/src/scheduling/review-dispatch-sweep.ts:732`.
- **The tick itself performs exactly two task-table reads**, and both declare: `defaultListTasks`
  (`fields: []`) and `countRunningAgentsInStore` (`fields: ["workflowStepResults"]`). The tick's other
  legs are not task reads at all: the pool gauge reads `pg_stat_activity` on a dedicated one-connection
  health session, the rate gauge reads `pg_stat_database`, and the project census reads the registry.
  **No reader on the 5 s tick hydrates the comment pair**, which is the narrow claim this card owns.

Non-goals, named so they read as decisions rather than gaps:

- **The 156 undeclared slim readers stay undeclared.** They are not on this card's subject path, each has
  its own consumer contract, and RUFU-584 measured column narrowing on this heap as null, so narrowing
  them could not pay the debt this card was filed against. Representative sites, all unmodified:
  `packages/dashboard/src/github-tracking-reconciler.ts:128`,
  `packages/dashboard/src/provider-health-monitor.ts:138`,
  `packages/dashboard/src/planning-board-tools.ts:72`,
  `packages/engine/src/scheduling/backlog-pressure-reporter.ts:114`,
  `packages/engine/src/eval/eval-followups.ts:125`, `packages/engine/src/merger.ts:4985`,
  `packages/dashboard/src/routes/register-system-maintenance-routes.ts:144`,
  `packages/dashboard/src/routes/register-signal-routes.ts:119`,
  `packages/dashboard/src/routes/register-command-center-routes.ts:709`, and 74 more in
  `packages/engine/src/self-healing.ts` alone.
- **The legacy over-cap steering arrays stay.** `MAX_STEERING_COMMENTS = 200`
  (`packages/core/src/task-store/task-artifacts-ops.ts:869`) trims only inside `addSteeringCommentImpl`
  (`:902-903`), so an existing array is trimmed when the NEXT steering write lands and not otherwise.
  The 6 cards the intake counted at 206-681 entries are therefore untouched by design; a backfill
  migration would be its own decision, not a side effect of a read projection.
- **The levels 7-8 await-frame mass stays open, owned by RUFU-584's lever.** Nothing in this card touches
  awaits per pass, and nothing here claims the heap residue is gone. It is not gone; it was never a
  column problem.

## What "done" meant for this card

The two read-shape guards were already green on `main` and were re-executed rather than assumed
(9 of 9 and 31 of 31, zero skipped). The delivered delta is this record plus that execution. The
acceptance ledger's disposition, item by item, is on the card as task document `disposition`.

<!--
FNXC:BoardReadColumnNarrowing 2026-11-23-10:04 (RUFU-883):
A board-read heap claim must name which instrument produced it, because the two instruments in this
repo answer different questions and only one of them can see a projection. The retainer chain that
filed RUFU-883 identified holders by PROPERTY NAME and never by call site, so "which reader hydrates
this payload" had to be settled from declared projections at call sites; the read-attribution seam
counts calls and samples stacks but records no declared field set, so it cannot answer a projection
question either. The narrowing this card delivered is real and guard-held at
list-read-comment-projection.test.ts, and the heap collapse it was expected to produce was measured
null by RUFU-584 at review-dispatch-sweep.ts:679-684, which names awaits per pass as the lever.
Therefore: a future board-read card may be gated on a fetch-count, a projection assertion, or a
hours-long operator soak, and may NOT be gated on a short-lane heap collapse or on any quantity whose
instruments live outside this repository.
-->

## Siblings this defers to rather than duplicates

- `docs/solutions/performance/heap-floor-probe-runbook.md` — what the seconds-long lane asserts and the sentence it licenses.
- `docs/solutions/performance/idle-board-read-cost-and-poll-discipline.md` — where board-read bytes actually go, measured live
  (`workflow_step_results` 49 %, `description` 13 %); it makes no claim that column narrowing moved heap
  mass, so nothing there needs correcting.
- `docs/solutions/performance/dashboard-heap-growth-runbook.md` — snapshot feasibility and the ~2x RSS cost of taking one.
