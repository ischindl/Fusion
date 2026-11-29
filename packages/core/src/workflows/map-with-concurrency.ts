/*
FNXC:BoundedFanout 2026-11-29-19:35 (RUFU-588):
WHY THIS EXISTS AS A SHARED HELPER RATHER THAN A LOOP PER FILE.

Two live heapsnapshots of the production dashboard (RUFU-588) measured 486 MB self at 1 minute of life
and 2.4 GB at 28 minutes, and a forward pass over the outgoing edges of the suspended Generator nodes
named the pending functions: `resolveWorkflowIrForTask*` ~4 000 frames, `queryWithCache` 1 963 with
1 963 `PostgresJsPreparedQuery`. Each parked frame pins the batch of materialized tasks it closed over
(~26 cards each) together with those cards' `comments`/`steeringComments` arrays. So the heap cost of a
fan-out loop is (pending frames) x (batch size) x (comments per card) — and the RETENTION UNIT IS THE
FRAME, not the query. That is why RUFU-577's in-flight cancellation did not help and why enlarging the
pool cannot: the overflow just moves from JS frames into driver-queue frames holding the same closures.

Batching the reads (see `createWorkflowResolutionPass` in `workflow-ir-resolver.ts`) removes most of the
awaits. This is the bound for the item-shaped awaits that genuinely remain: never more than `limit`
workers in flight, so a slow pool bounds the number of parked frames instead of the number of cards.

Two file-local copies already existed in `packages/dashboard/src` (`runWithConcurrencyLimit` in
`github-tracking-reconciler.ts`, `mapWithConcurrency` in `routes/register-session-diff-routes.ts`).
Both now call this one; each call site keeps its own limit constant, because the limit is the
caller's policy and the bound's shape is the project's.
*/

/**
 * Map over `items` with at most `limit` workers in flight, preserving input order in the result.
 *
 * Semantics, each pinned by `src/__tests__/map-with-concurrency.test.ts`:
 * - never more than `limit` workers running at once (`limit < 1` degrades to sequential, never to
 *   unbounded — an unbounded fallback would reintroduce exactly what this exists to prevent);
 * - the result array is ordered by INPUT position, not completion order;
 * - empty input starts no worker;
 * - the FIRST rejection is the one propagated, and it is propagated only after every worker that was
 *   started has settled — abandoning started workers would leave a caller's side effect half-applied
 *   while its own promise had already resolved.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  const maxParallel = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;

  // ONE SHARED CURSOR, not a per-slot slice. A slot that fails stops pulling, and its items are still
  // available to the surviving slots — a partition-per-slot would strand the tail of a failed slot's
  // range behind an error that has nothing to do with those items.
  let nextIndex = 0;
  const runSlot = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index]!, index);
    }
  };

  const slots: Array<Promise<void>> = [];
  for (let slot = 0; slot < maxParallel; slot += 1) slots.push(runSlot());

  /*
  Settle every started slot before deciding the outcome, then surface the FIRST rejection. Awaiting a
  rejection out of a pool is where unhandled-rejection crashes usually come from, so `allSettled` is
  load-bearing rather than tidy: a slot that failed while its sibling was still running has its reason
  held here instead of escaping as an unhandled rejection on a tick nobody is awaiting.
  */
  const settled = await Promise.allSettled(slots);
  const failure = settled.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
  if (failure) throw failure.reason;
  return results;
}
