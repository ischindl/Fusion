/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
The drain's own sizing constants, in a leaf. They lived in `runtimes/in-process-runtime.ts`, and a
release surface that must answer truthfully about the FIFO window (`execution/hold-release.ts`) cannot
import the runtime: the runtime imports the scheduler, which imports hold-release, so the import would
be a cycle. A leaf is the only shape both sides can reach, and the constants stay ONE cluster because
each is sized RELATIVE to the others — a batch limit without the poll period it rotates over is just a
number. `runtimes/in-process-runtime.ts` re-exports all three so its existing importers are unchanged.

FNXC:ContinuationDrainFairness 2026-10-29-10:55 (RUFU-812):
How long a capacity-refused continuation leaves the due window before it may be tried again.
The batch limit below is deliberately small and the due poll is ordered by task queue rank, so the
only thing that makes the window advance is a refused row leaving the due set. Without a stamp the
refused head is re-listed and re-refused every pass and rows beyond the limit are never read.

FNXC:ContinuationDrainFairness 2026-11-02-19:57 (RUFU-862):
The original 5 s horizon was sized against a wrong rotation model. It cost "ceil(156 / 20) = 8 passes"
of ONE STAMP PER PASS, because the refusal path stamped a single row and stopped; a pass can only
stamp the whole window once the stop becomes a stamp-only continuation (see
`drainDuePlanningContinuations`). With one stamp per pass the window advances one row per poll, so a
full rotation costs `N` polls, not `ceil(N / W)`.

The horizon must outlast one window rotation or the head re-enters before the tail is ever read. One
rotation of a W-wide window at the 2 s continuation poll costs at least W × 2 s = 40 s, so the floor
is 45 s. Measured on the live board the same day: 274 due `kind: "task"` continuations, 256 of them
with a NULL `retryAfter` (never deferred), only ONE row carrying a future one, and RUFU-627 ranked
101st behind a window of 20 — four times outside reach, with `capacity_refused=0` and free executor
capacity. A refused head that stays out for 45 s moves 20 rows per pass instead of one.

The cost is bounded by the wake, not the timer: `dispatch-wakes.ts` treats reservation release as a
wake signal ("returning the last shared slot is the exact moment ANOTHER card becomes runnable"), so
a freed slot re-consults a stamped row immediately. The 2 s interval is a backstop for a lost NOTIFY
(EventDrivenDispatch FN-519), which is why a longer horizon does not become added latency.

FNXC:ContinuationDrainFairness 2026-11-02-20:12 (RUFU-862):
The continuation due poll's own period is named because the horizon above is only correct RELATIVE to
it. Until now it was an inline literal 2 300 lines from the constant that has to outlast it, so the
relationship could not be asserted by anything: a poll that slowed, or a due set that grew, silently
defeated the fairness stamp while every test stayed green.
*/

/**
 * The FIFO due-poll batch size. Named because the starvation the deferral below prevents is a
 * property of this bound, so the two belong in one place. A card ranked past this many rows is
 * `behind-drain-window`: a valid, due, un-deferred row the drain never reads.
 */
export const DUE_PLANNING_CONTINUATION_BATCH_LIMIT = 20;

/** How long a capacity-refused continuation leaves the due window before it may be tried again. */
export const CAPACITY_REFUSAL_DEFER_MS = 45_000;

/** The continuation due poll's own period, which every deferral horizon above is sized against. */
export const WORKFLOW_CONTINUATION_POLL_MS = 2_000;

/*
FNXC:WorkItemNoProgressBackoff 2026-11-19-01:32 (RUFU-642):
The bound for the OTHER repeat shape: a continuation that is CLAIMED, runs, suspends, and is
released back to `runnable` with `retryAfter: null`, so the next 2 s poll claims it again. RUFU-442
bounded the NOTICE of that wait and RUFU-393 the durable park of a `park`-carrying one; nobody
bounded the release itself. Measured on the skeny board: the pair totals 16 239 `runnable -> running` and
16 159 `running -> runnable` rows, every one of them at `attempt` 0, and its biggest single producer (SKEN-007,
a `kind: "task"` continuation at node `parse`) carried 16 154 of those claims over ~40 h, peaking at 1 066 rows
in one hour; the 751 flips/hour the named item was reported at is by that measure an understatement.

The base is the existing capacity-refusal bound rather than a newly sized number, because this is
the same physical condition (a seam that is not free) observed one level up: the drain-stamp and
the release-stamp for one card should not disagree about how long "not yet" means. The ceiling is
what turns a doubling ladder into a rate an operator can bound: at 6 min the saturated steady state
costs 2 durable rows per ceiling interval, i.e. 20 rows/hour/card against the measured 1 066-row peak
hour - a ~53x drop - while a card whose seam frees still re-claims inside one poll, because the stamp is a
`retryAfter` the due gate reads, not a park.

The ceiling is sized STRICTLY UNDER `UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS`
(`workflows/unclaimed-graph-work.ts`, 600 000) so a repeatedly-suspending card never also satisfies
that classifier's repeat window and gets double-stamped by two owners; the two mechanisms stay
disjoint by arithmetic, not by convention. The relationship is asserted in
`__tests__/planning-continuation-no-progress-backoff.test.ts` ("sizes the ladder against the constants
it must not collide with").
*/

/**
 * How long a released work item leaves the due window before a repeated identical no-progress
 * cycle may be claimed again. The ladder's rung 1; the first occurrence of a wait is never
 * stamped at all and keeps today's immediate release.
 */
export const NO_PROGRESS_RELEASE_DEFER_BASE_MS = CAPACITY_REFUSAL_DEFER_MS;

/** The doubling ladder's horizon. At this bound the steady state is 2 durable rows per 6 min, i.e. 20/hour. */
export const NO_PROGRESS_RELEASE_DEFER_CEILING_MS = 6 * 60_000;

/**
 * The release bound for one observed no-progress cycle: `rung` 1 is the second occurrence of the
 * same wait identity, doubling to the ceiling.
 *
 * Pure and exported so the rate a card can generate is computable from the ladder instead of
 * being asserted as a magic number: the saturated bound is `2 * HOUR / CEILING` durable rows.
 */
export function noProgressReleaseDeferralMs(rung: number): number {
  if (rung <= 0) return 0;
  const grown = NO_PROGRESS_RELEASE_DEFER_BASE_MS * 2 ** (rung - 1);
  return Math.min(grown, NO_PROGRESS_RELEASE_DEFER_CEILING_MS);
}

