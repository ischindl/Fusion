/*
FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
Every board read paid the project's lane vocabulary again, from scratch: `listTasksImpl` awaits
`resolveArchivedLanes(store)` unconditionally, which runs `store.listWorkflowDefinitions()` (a pool
check-out over `project.workflows`, plus `getSettings()` and one `isPluginInstalled()` per plugin-gated
built-in) and then parses and interprets the IR of EVERY custom workflow - for a `Set<string>` that is
identical between calls. Measured on the largest board (RUFU-1359 Step 0): the connection layer held 52
runtime backends against a 10-connection per-store ceiling while the definition-list SQL itself was a
7-row seq scan, and one stranded-hold pass spent 96 916 ms in its pre-loop on exactly this preparation
before reading a single page. This memo removes the per-call cost for the callers whose failure direction
is bounded (a read that filters a query, a sweep that names lanes to scan); it is NOT admissible for any
consumer whose answer decides whether a row moves, is hidden, or is refused - those stay live by design
(see the consumer split in `project-lane-vocabulary.ts` and `lane-vocabulary-consumer-split.test.ts`).

THE STALENESS ENVELOPE, stated honestly on two axes:
1. Workflow-definition writes IN THIS PROCESS are seen immediately: the hit rule compares the entry's
   epoch against `store.workflowDefinitionEpoch()`, which `create/update/deleteWorkflowDefinition` and
   the prompt-override write bump. An in-process edit drops every entry the next time the epoch moves.
2. A workflow-definition write from ANOTHER PROCESS (a second engine, the `fn` CLI) bumps nothing this
   process can see - the epoch counters are process-local instance fields (store.ts RUFU-584 note). That
   blind spot is bounded by the TTL: a foreign change is observed within `LANE_VOCABULARY_MEMO_TTL_MS`
   (5 s), never at commit. 5 s is longer than any request-path burst this memo amortizes and shorter
   than the 45 s engine tick that consumes it, so no loop an operator can observe reads a vocabulary
   this memo served stale. `FUSION_LANE_VOCABULARY_MEMO_MS=0` restores a live read per call.
3. The enabled-builtin axis (`enabledBuiltinWorkflowIds`) is written by the SETTINGS path, which does
   NOT bump `workflowDefinitionEpoch()`. The enabled set genuinely changes the definition list
   (`listWorkflowDefinitionsImpl` filters built-ins by it), so `updateSettingsImpl` bumps the definition
   epoch AFTER its transaction commits, but only when the enabled set actually changed. Without that
   bump this axis would be TTL-only; the bump is the correct seam, not an epoch widening - the epoch
   keeps its meaning "the definition list may have changed".

A process-lifetime snapshot is forbidden here and the reason is the one `readAllWorkflowDefinitionsImpl`
documents: a per-instance snapshot survives commits from other TaskStore instances. The epoch answers
that for in-process writes and the TTL answers it for everyone else; neither is a lifetime snapshot.

Precedents followed, not re-derived: `EpochedWorkflowIrCache` / `EpochedWorkflowSelectionCache`
(`workflows/workflow-ir-resolver.ts`, RUFU-584) for epoch-as-identity, and the RUFU-871 selection memo
(same file) for the epoch+TTL split, the in-flight collapsing, the `=0` kill-switch and the test seams.

Retention note: `scripts/check-retention-coverage.mjs` scans module-scope collections under
`packages/dashboard/src` only, so this core memo needs no census registration - but it carries the
named ceiling (`LANE_VOCABULARY_MEMO_MAX_ENTRIES`) that such a registration would demand, because the
key space is role-combinations x widening variants and must never grow unbounded. The WeakMap key is
the store, so the memo dies with the store and no cross-project bleed is possible.
*/

/*
FNXC:LaneVocabularyMemo 2026-12-15-14:19:
Browser-safe env read - this module is reachable from the dashboard browser graph through the core
public surface, and a bare top-level `process.env` read is a `ReferenceError` in browser ESM (the same
guard RUFU-492 applied to the selection memo TTL; node behavior is byte-identical).
*/
function readLaneVocabularyMemoTtlMs(): number {
  const raw = typeof process !== "undefined" ? process.env?.FUSION_LANE_VOCABULARY_MEMO_MS : undefined;
  if (raw === undefined || raw.trim() === "") return LANE_VOCABULARY_MEMO_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : LANE_VOCABULARY_MEMO_TTL_MS;
}

/**
 * Cross-process staleness bound. 5 s: longer than any request-path burst the memo amortizes, shorter
 * than the 45 s engine tick. A foreign workflow-definition write is observed within this window.
 */
export const LANE_VOCABULARY_MEMO_TTL_MS = 5_000;

/**
 * Named ceiling on distinct (roles, widening) answers held per store. The key space is role
 * combinations x the `untraitedProject` variant - a handful per board, never per card - so normal
 * fan-out cannot reach it; a pathologically key-diverse caller loses the OLDEST entry by `at`, never
 * the whole memo and never an unbounded collection.
 */
export const LANE_VOCABULARY_MEMO_MAX_ENTRIES = 64;

let currentLaneVocabularyMemoTtlMs = readLaneVocabularyMemoTtlMs();

/** Test seam for the TTL; production never calls this. Passing 0 restores a live read per call. */
export function setLaneVocabularyMemoTtlMsForTests(ms: number): void {
  currentLaneVocabularyMemoTtlMs = Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : 0;
}

/** Current TTL in force (0 = memo disabled, every read goes to the store). */
export function laneVocabularyMemoTtlMs(): number {
  return currentLaneVocabularyMemoTtlMs;
}

/**
 * Reset the memo state between tests: TTL back to the default and the counters zeroed. The entry and
 * in-flight maps are WeakMaps keyed by store, so a fresh fake store in each test is already isolated;
 * this seam exists for the counters and the TTL.
 */
export function resetLaneVocabularyMemoForTests(): void {
  currentLaneVocabularyMemoTtlMs = LANE_VOCABULARY_MEMO_TTL_MS;
  for (const key of Object.keys(laneVocabularyMemoCounters) as Array<keyof typeof laneVocabularyMemoCounters>) {
    laneVocabularyMemoCounters[key] = 0;
  }
}

/** The store surface the memo needs: the definition read it wraps, and the epoch seam it validates. */
export interface LaneVocabularyMemoStore {
  listWorkflowDefinitions?: () => Promise<ReadonlyArray<{ ir?: unknown }>>;
  /** Duck-typed exactly like the selection memo's epoch read: a store without it stays TTL-only. */
  workflowDefinitionEpoch?: () => number;
}

/** -1 means the store exposes no epoch, so entries are bounded by TTL alone (never a permanent hit). */
function laneVocabularyEpochOf(store: LaneVocabularyMemoStore): number {
  const epoch = store.workflowDefinitionEpoch?.();
  return typeof epoch === "number" ? epoch : -1;
}

/**
 * Key builder. The roles half is SORTED so `["review","wip"]` and `["wip","review"]` cannot hold two
 * entries for one answer - the union a resolver returns is commutative (legacy ids plus
 * `columnsWithFlag` per role), so ordering only changes Set iteration, never membership, and no caller
 * depends on iteration order for a membership answer. (`resolveProjectLaneColumns` upstream sorts roles
 * through `roleToTrait` before this seam ever sees them; sorting here keeps the guarantee even for
 * direct callers that do not.) The widening variant is part of the key because it changes the answer.
 */
export function buildLaneVocabularyMemoKey(
  roles: ReadonlyArray<string>,
  options: { untraitedProject?: string },
): string {
  return `${[...roles].sort().join(",")}|${options.untraitedProject ?? ""}`;
}

interface LaneVocabularyMemoEntry {
  columns: ReadonlySet<string>;
  /** The definition epoch the value was read under; an in-process definition write makes it a miss. */
  epoch: number;
  at: number;
}

/* Weak key = store: a per-test fake store can never read another store's vocabulary, and the memo dies
   with the store, so there is no process-lifetime retention and no cross-project bleed. */
const laneVocabularyMemo = new WeakMap<LaneVocabularyMemoStore, Map<string, LaneVocabularyMemoEntry>>();
const inflightLaneVocabularyReads = new WeakMap<LaneVocabularyMemoStore, Map<string, Promise<ReadonlySet<string>>>>();

/*
FNXC:LaneVocabularyMemo 2026-12-15-14:19:
Counters, not timing. "Is the memo actually answering?" is a COUNT question (how many definition reads
per epoch window), and a re-read is only evidence of a cross-process miss when the epoch says so - the
same contract `selectionMemoStats()` (RUFU-871) carries. Deliberately NOT registered as a retention
source and kept out of `/metrics`: no consumer needs it yet, and the summary line plus this accessor
are the surfaces this card introduces.
*/
const laneVocabularyMemoCounters = {
  live: 0,
  memoHit: 0,
  epochMiss: 0,
  ttlMiss: 0,
  inFlightCoalesced: 0,
  evictions: 0,
};

/** Memo decisions taken so far. `live` counts reads that actually reached the store. */
export function laneVocabularyMemoStats(): {
  live: number; memoHit: number; epochMiss: number; ttlMiss: number; inFlightCoalesced: number; evictions: number;
} {
  return { ...laneVocabularyMemoCounters };
}

function rememberLaneVocabulary(store: LaneVocabularyMemoStore, key: string, entry: LaneVocabularyMemoEntry): void {
  let memo = laneVocabularyMemo.get(store);
  if (!memo) {
    memo = new Map<string, LaneVocabularyMemoEntry>();
    laneVocabularyMemo.set(store, memo);
  }
  memo.set(key, entry);
  // Insertion-then-age eviction: the oldest by `at` goes, never the whole memo.
  while (memo.size > LANE_VOCABULARY_MEMO_MAX_ENTRIES) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [candidate, candidateEntry] of memo) {
      if (candidateEntry.at < oldestAt) { oldestAt = candidateEntry.at; oldestKey = candidate; }
    }
    if (oldestKey === null) break;
    memo.delete(oldestKey);
    laneVocabularyMemoCounters.evictions += 1;
  }
}

/**
 * Run `compute` behind the epoch+TTL memo for one (roles, widening) key.
 *
 * Contract the caller must not re-derive:
 * - a HIT requires the same key AND a matching epoch (when the store exposes one) AND `Date.now() - at`
 *   inside the TTL; a duck-typed epoch of -1 (fake or narrowed store) keeps entries TTL-bounded only;
 * - concurrent cold misses for one key COALESCE onto the single in-flight promise - a board fan-out of
 *   N requests performs ONE definition-list read, not N - and the in-flight entry is cleared in
 *   `finally`, so it can never outlive the query it represents;
 * - a REJECTED or THROWING resolution stores NOTHING: the next caller retries. Serving a degraded or
 *   failed answer for the whole TTL is the poisoning this rule exists to prevent;
 * - TTL 0 (env kill-switch or test seam) bypasses the memo entirely: live read, every call.
 */
export async function resolveWithLaneVocabularyMemo(
  store: LaneVocabularyMemoStore,
  key: string,
  compute: () => Promise<ReadonlySet<string>>,
): Promise<ReadonlySet<string>> {
  if (currentLaneVocabularyMemoTtlMs <= 0) {
    laneVocabularyMemoCounters.live += 1;
    return compute();
  }
  const epoch = laneVocabularyEpochOf(store);
  const memo = laneVocabularyMemo.get(store);
  const hit = memo?.get(key);
  if (hit) {
    const staleEpoch = epoch >= 0 && hit.epoch !== epoch;
    if (!staleEpoch && Date.now() - hit.at < currentLaneVocabularyMemoTtlMs) {
      laneVocabularyMemoCounters.memoHit += 1;
      return hit.columns;
    }
    if (staleEpoch) laneVocabularyMemoCounters.epochMiss += 1;
    else laneVocabularyMemoCounters.ttlMiss += 1;
    memo!.delete(key);
  }
  let pending = inflightLaneVocabularyReads.get(store);
  if (!pending) {
    pending = new Map<string, Promise<ReadonlySet<string>>>();
    inflightLaneVocabularyReads.set(store, pending);
  }
  const existing = pending.get(key);
  if (existing) {
    laneVocabularyMemoCounters.inFlightCoalesced += 1;
    return existing;
  }
  laneVocabularyMemoCounters.live += 1;
  const inFlight = (async (): Promise<ReadonlySet<string>> => {
    try {
      const columns = await compute();
      // Only a resolution that actually succeeded is remembered; a rejection propagates and stores nothing.
      if (currentLaneVocabularyMemoTtlMs > 0) {
        rememberLaneVocabulary(store, key, { columns, epoch, at: Date.now() });
      }
      return columns;
    } finally {
      pending!.delete(key);
    }
  })();
  pending.set(key, inFlight);
  return inFlight;
}