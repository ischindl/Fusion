/**
 * FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
 * Read-only projection over rows the merge lane ALREADY writes. No new event, no new column, no write
 * path: the only I/O in this module is `TaskStore.getRunAuditEventsAsync`, and the only source of truth
 * is `project.run_audit_events`.
 *
 * Why a projection rather than a persisted progress record: the phases already exist as structured
 * rows (`mergeQueue:enqueue`, `merge:ai-clean-room`, `merge:ai-review-verdict`,
 * `merge:ai-tip-advance-rebuild`, `merge:integration-ref-advance`, `merge:ai-landed`,
 * `merge:ai-worktree-cleanup`). Nothing was missing but a reader, and a second durable record of the
 * same merge would be a second truth that can disagree with the merge lane.
 *
 * `projectTaskMergeProgress` is pure so the ordering, duration, and tip-drift rules are testable
 * without a database; `readTaskMergeProgress` is the thin I/O envelope the route calls.
 */
import type {
  MergeProgressLanding,
  MergeProgressPhase,
  MergeProgressPhaseId,
  MergeProgressRebuild,
  MergeProgressTip,
  MergeProgressReviewInvalidation,
  MergeProgressAvailability,
  MergeProgressWindowBasis,
  RunAuditEvent,
  RunAuditEventFilter,
  TaskMergeProgress,
} from "@fusion/core";

/**
 * Closed phase vocabulary. Declared as the literal list the response type uses, and validated on the
 * read side, so a `mutationType` added to the merge lane later cannot widen the API by accident.
 */
const PHASE_IDS: readonly MergeProgressPhaseId[] = [
  "queued",
  "worktree-state",
  "clean-room",
  "deps-sync",
  "local-sync",
  "review",
  "tip-rebuild",
  "ref-advance",
  "landed",
  "cleanup",
];

/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
`merge:post-merge-evidence-contract` is DELIBERATELY absent. Its row is emitted once per
(project root, reason) with no `taskId` — see `emitOnce` in
`packages/engine/src/merge/post-merge-evidence-contract.ts` — so any per-card phase built from it would
be a fabricated attribution. An absent phase reads as "we do not see this step per card", which is the
truth; a rendered dot would not be.
*/
const PHASE_BY_MUTATION_TYPE: Readonly<Record<string, MergeProgressPhaseId>> = {
  "mergeQueue:enqueue": "queued",
  "merge:integration-worktree-state": "worktree-state",
  "merge:ai-clean-room": "clean-room",
  "merge:ai-deps-sync": "deps-sync",
  "merge:ai-local-sync": "local-sync",
  "merge:ai-review-verdict": "review",
  "merge:ai-tip-advance-rebuild": "tip-rebuild",
  "merge:integration-ref-advance": "ref-advance",
  "merge:ai-landed": "landed",
  "merge:ai-worktree-cleanup": "cleanup",
};

/**
 * Rows of these two phases never END a phase. `tip-rebuild` loops back into the review that was
 * carried, and `cleanup` runs after landing in the same pass, so treating either as a terminator would
 * report `landed` as already finished while the card is still in the merge lane.
 */
// retention-allowlist: two members of the closed `MergeProgressPhaseId` vocabulary, written as literals and never grown at runtime
const NON_TERMINATING_PHASES: ReadonlySet<MergeProgressPhaseId> = new Set<MergeProgressPhaseId>([
  "tip-rebuild",
  "cleanup",
]);

/** Window anchor: three enqueue rows is enough to spot a re-enqueue without a second read. */
const ENQUEUE_ROW_LIMIT = 3;
/** Phase rows per card. A merge writes a few dozen; a full page is the "may be trimmed" signal. */
const PHASE_ROW_LIMIT = 200;
/** Review invalidations per card. A reroute is deduped upstream, so ten is a generous ceiling. */
const REVIEW_INVALIDATION_ROW_LIMIT = 10;

/*
FNXC:RunAuditQueryFanout 2026-12-05-12:07 (RUFU-1341):
Exactly THREE reads per card, not one per phase.

`RunAuditEventFilter.mutationType` is ONE value (`packages/core/src/types/audit/run-audit.ts`), not a
field list, so a per-phase read would be ten reads per card — and every read takes a connection from
`DEFAULT_POOL_MAX = 3` for the duration of its scan (the RUFU-453 measurement was 1993 ms of pure
slot-wait for one INSERT racing that pool). Ten readers per card on a board that polls would turn
"where is my merge" into the reason the merge is slow. One read takes the whole `git` domain and the
projection partitions it in memory; the two non-`git` families are each ONE targeted read.
*/
export const MERGE_PROGRESS_QUERY_LIMITS = {
  enqueue: ENQUEUE_ROW_LIMIT,
  phase: PHASE_ROW_LIMIT,
  reviewInvalidation: REVIEW_INVALIDATION_ROW_LIMIT,
} as const;

/** The store surface this projection needs; kept structural so a route can pass its scoped store. */
export interface MergeProgressAuditReader {
  getRunAuditEventsAsync?: (filter: RunAuditEventFilter) => Promise<RunAuditEvent[]>;
}

function toPhaseId(value: unknown): MergeProgressPhaseId | null {
  if (typeof value !== "string") return null;
  const mapped = PHASE_BY_MUTATION_TYPE[value];
  if (!mapped) return null;
  return PHASE_IDS.includes(mapped) ? mapped : null;
}

function parseMs(timestamp: unknown): number | null {
  if (typeof timestamp !== "string") return null;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : null;
}

function isoString(timestamp: unknown): string | null {
  const ms = parseMs(timestamp);
  return ms === null ? null : new Date(ms).toISOString();
}

function stringField(metadata: unknown, key: string): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberField(metadata: unknown, key: string): number | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Ascending by timestamp; rows with an unreadable timestamp are dropped rather than invented. */
function sortRowsAscending(rows: RunAuditEvent[]): RunAuditEvent[] {
  const timed: Array<{ row: RunAuditEvent; ms: number }> = [];
  for (const row of rows) {
    const ms = parseMs(row.timestamp);
    if (ms === null) continue;
    timed.push({ row, ms });
  }
  return timed.sort((a, b) => a.ms - b.ms).map((entry) => entry.row);
}

function buildPhases(phaseRows: Array<{ phaseId: MergeProgressPhaseId; at: string }>): MergeProgressPhase[] {
  interface Accumulator {
    firstMs: number;
    lastMs: number;
    firstAt: string;
    lastAt: string;
    rowCount: number;
  }
  const byPhase = new Map<MergeProgressPhaseId, Accumulator>();
  for (const row of phaseRows) {
    const ms = parseMs(row.at);
    if (ms === null) continue;
    const existing = byPhase.get(row.phaseId);
    if (!existing) {
      byPhase.set(row.phaseId, { firstMs: ms, lastMs: ms, firstAt: row.at, lastAt: row.at, rowCount: 1 });
      continue;
    }
    if (ms < existing.firstMs) {
      existing.firstMs = ms;
      existing.firstAt = row.at;
    }
    if (ms > existing.lastMs) {
      existing.lastMs = ms;
      existing.lastAt = row.at;
    }
    existing.rowCount += 1;
  }

  const phases = [...byPhase.entries()].sort((a, b) => a[1].firstMs - b[1].firstMs);
  return phases.map(([phaseId, accumulator]) => {
    /*
    `endedAt` is the START of the earliest following phase, not this phase's own last row: a gate that
    re-ran at 13:18 and then sat is still running, and the phase that follows it is what proves it
    ended. `tip-rebuild` and `cleanup` never terminate anything, which is what keeps a card that
    rebuilt at 13:18 inside the review phase instead of jumping to a phase it never reached.
    */
    let endedAt: string | null = null;
    let endedMs = Number.POSITIVE_INFINITY;
    for (const [candidateId, candidate] of phases) {
      if (candidateId === phaseId) continue;
      if (NON_TERMINATING_PHASES.has(candidateId)) continue;
      if (candidate.firstMs <= accumulator.firstMs) continue;
      if (candidate.firstMs < endedMs) {
        endedMs = candidate.firstMs;
        endedAt = candidate.firstAt;
      }
    }
    return {
      phaseId,
      firstAt: accumulator.firstAt,
      lastAt: accumulator.lastAt,
      endedAt,
      rowCount: accumulator.rowCount,
    };
  });
}

function buildTip(rows: RunAuditEvent[]): MergeProgressTip {
  const cleanRoomRows = rows.filter((row) => row.mutationType === "merge:ai-clean-room");
  const verdictRows = rows.filter((row) => row.mutationType === "merge:ai-review-verdict");
  const rebuildRows = rows.filter((row) => row.mutationType === "merge:ai-tip-advance-rebuild");

  const newestCleanRoom = cleanRoomRows[cleanRoomRows.length - 1];
  const newestVerdict = verdictRows[verdictRows.length - 1];
  const newestRebuild = rebuildRows[rebuildRows.length - 1];

  const reviewRanAgainstSha = newestCleanRoom ? stringField(newestCleanRoom.metadata, "tipSha") : null;
  const reviewedCandidateSha = newestVerdict ? stringField(newestVerdict.metadata, "squashSha") : null;

  /*
  FNXC:MergePhasePoints 2026-12-07-01:26 (RUFU-1341, found on RUFU-1380):
  "no verdict row" and "no merge rows at all" were the same value. A pass that died in clean-room has
  phase evidence and a recorded tip but no verdict, and it was reported with the word that means "nothing
  was read" — which then suppressed the very SHA its own row carried. Ask the rows whether any of them is
  phase-bearing before reaching for the empty answer.
  */
  const hasPhaseRow = rows.some((row) => toPhaseId(row.mutationType) !== null);

  let basis: MergeProgressTip["basis"];
  if (verdictRows.length === 0) {
    if (rebuildRows.length > 0) basis = "no-verdict-row";
    else basis = hasPhaseRow ? "phase-rows-only" : "no-merge-rows";
  } else {
    basis = rebuildRows.length === 0 ? "no-tip-advance-row" : "verdict-and-tip-advance-row";
  }

  /*
  "The tip was caught" means the review ran against a tip that is no longer the tip, and it is read off
  two rows only: a `merge:ai-tip-advance-rebuild` NEWER than the newest `merge:ai-review-verdict`. With
  no verdict row there is nothing to compare against, so the answer is false BY DECLARATION and `basis`
  says so out loud rather than letting `false` read as "checked and clear".
  */
  let tipMovedAfterReview = false;
  if (newestVerdict && rebuildRows.length > 0) {
    const verdictMs = parseMs(newestVerdict.timestamp) ?? Number.NEGATIVE_INFINITY;
    tipMovedAfterReview = rebuildRows.some((row) => (parseMs(row.timestamp) ?? Number.NEGATIVE_INFINITY) > verdictMs);
  }

  return {
    basis,
    reviewRanAgainstSha,
    reviewedCandidateSha,
    priorTipSha: newestRebuild ? stringField(newestRebuild.metadata, "priorTipSha") : null,
    liveTipSha: newestRebuild ? stringField(newestRebuild.metadata, "liveTipSha") : null,
    tipMovedAfterReview,
  };
}

function buildRebuilds(rows: RunAuditEvent[]): TaskMergeProgress["rebuilds"] {
  const entries: MergeProgressRebuild[] = [];
  for (const row of rows) {
    if (row.mutationType !== "merge:ai-tip-advance-rebuild") continue;
    const at = isoString(row.timestamp);
    if (!at) continue;
    entries.push({
      at,
      priorTipSha: stringField(row.metadata, "priorTipSha"),
      liveTipSha: stringField(row.metadata, "liveTipSha"),
      rebuildCount: numberField(row.metadata, "rebuildCount"),
      reason: stringField(row.metadata, "reason"),
      outcome: stringField(row.metadata, "outcome"),
    });
  }
  return { count: entries.length, entries };
}

function buildReviewInvalidations(rows: RunAuditEvent[]): MergeProgressReviewInvalidation[] {
  const invalidations: MergeProgressReviewInvalidation[] = [];
  for (const row of rows) {
    if (row.mutationType !== "task:merge-stale-content-review-rerouted") continue;
    const at = isoString(row.timestamp);
    if (!at) continue;
    invalidations.push({
      at,
      reason: stringField(row.metadata, "reason"),
      workflowStepId: stringField(row.metadata, "workflowStepId"),
      nodeId: stringField(row.metadata, "nodeId"),
    });
  }
  return invalidations;
}

function buildLanding(rows: RunAuditEvent[]): MergeProgressLanding | null {
  const landedRows = rows.filter((row) => row.mutationType === "merge:ai-landed");
  const newest = landedRows[landedRows.length - 1];
  if (!newest) return null;
  const at = isoString(newest.timestamp);
  if (!at) return null;
  return { at, landedSha: stringField(newest.metadata, "landedSha") };
}

function emptyProgress(taskId: string, availability: MergeProgressAvailability): TaskMergeProgress {
  return {
    taskId,
    availability,
    windowBasis: "row-limit",
    windowStartedAt: null,
    phases: [],
    currentPhaseId: null,
    tip: {
      basis: "no-merge-rows",
      reviewRanAgainstSha: null,
      reviewedCandidateSha: null,
      priorTipSha: null,
      liveTipSha: null,
      tipMovedAfterReview: false,
    },
    rebuilds: { count: 0, entries: [] },
    reviewInvalidations: [],
    landed: null,
  };
}

export interface ProjectTaskMergeProgressOptions {
  /** Stamped onto the response so a card with no rows is still attributable. */
  taskId?: string;
  /** Set by the I/O envelope when the phase read returned a full page. */
  phaseRowsTruncated?: boolean;
}

/**
 * Pure projection over the rows the three reads return. `rows` may arrive in any order —
 * `queryRunAuditEvents` answers `ORDER BY timestamp DESC`, so ascending order is this function's job,
 * never the caller's.
 */
export function projectTaskMergeProgress(
  rows: RunAuditEvent[],
  opts: ProjectTaskMergeProgressOptions = {},
): TaskMergeProgress {
  const ordered = sortRowsAscending(rows);
  const rowTaskId = ordered.find((row) => typeof row.taskId === "string" && row.taskId.length > 0)?.taskId;
  const taskId = opts.taskId ?? rowTaskId ?? "";
  /*
  Empty rows and a store that could not be asked are two different answers and must never share one.
  "No merge rows" renders nothing at all; `audit-store-unavailable` renders "I cannot read this", which
  is the only sentence that keeps a stalled board from reading as an idle card.
  */
  if (ordered.length === 0) return emptyProgress(taskId, "available");

  const enqueueRows = ordered.filter((row) => row.mutationType === "mergeQueue:enqueue");
  const newestEnqueue = enqueueRows[enqueueRows.length - 1];
  const windowStartedAt = newestEnqueue ? isoString(newestEnqueue.timestamp) : null;
  const windowBasis: MergeProgressWindowBasis = newestEnqueue && !opts.phaseRowsTruncated ? "enqueue-row" : "row-limit";

  const phaseRows: Array<{ phaseId: MergeProgressPhaseId; at: string }> = [];
  for (const row of ordered) {
    const phaseId = toPhaseId(row.mutationType);
    if (!phaseId) continue;
    const at = isoString(row.timestamp);
    if (!at) continue;
    phaseRows.push({ phaseId, at });
  }

  const phases = buildPhases(phaseRows);
  /*
  The card sits in the phase of its NEWEST row, not in the last row of the ordered list: `landed` and
  `cleanup` rows can both exist while nothing after them has started, and `phases` is keyed by FIRST
  appearance. Deriving from the newest phase-bearing row is the only reading that never claims a card
  is further along than its own last write.
  */
  const newestPhaseRow = [...phaseRows].sort((a, b) => (parseMs(a.at) ?? 0) - (parseMs(b.at) ?? 0)).at(-1);

  return {
    taskId,
    availability: "available",
    windowBasis,
    windowStartedAt,
    phases,
    currentPhaseId: newestPhaseRow?.phaseId ?? null,
    tip: buildTip(ordered),
    rebuilds: buildRebuilds(ordered),
    reviewInvalidations: buildReviewInvalidations(ordered),
    landed: buildLanding(ordered),
  };
}

/**
 * The I/O envelope. Three reads, no writes, and a store that cannot answer becomes
 * `availability: "audit-store-unavailable"` rather than an empty list — "no rows" and "could not look"
 * are different answers to the operator's question.
 */
export async function readTaskMergeProgress(
  store: MergeProgressAuditReader,
  taskId: string,
): Promise<TaskMergeProgress> {
  const read = store?.getRunAuditEventsAsync;
  if (typeof read !== "function") return emptyProgress(taskId, "audit-store-unavailable");

  const anchorRows = await read.call(store, {
    taskId,
    mutationType: "mergeQueue:enqueue",
    limit: ENQUEUE_ROW_LIMIT,
  }).catch(() => null);

  if (anchorRows === null) return emptyProgress(taskId, "audit-store-unavailable");

  /*
  The window starts at the newest enqueue row so an earlier, already-landed attempt is not folded into
  this one. With no anchor the read runs unbounded-from-below and `windowBasis` says the front may be
  trimmed — the honest alternative would be silence about a window that was never actually chosen.
  */
  const startTime = sortRowsAscending(anchorRows).at(-1)?.timestamp;

  const phaseRows = await read.call(store, {
    taskId,
    domain: "git",
    limit: PHASE_ROW_LIMIT,
    ...(startTime ? { startTime } : {}),
  }).catch(() => null);
  if (phaseRows === null) return emptyProgress(taskId, "audit-store-unavailable");

  const invalidationRows = await read.call(store, {
    taskId,
    mutationType: "task:merge-stale-content-review-rerouted",
    limit: REVIEW_INVALIDATION_ROW_LIMIT,
  }).catch(() => null);
  if (invalidationRows === null) return emptyProgress(taskId, "audit-store-unavailable");

  return projectTaskMergeProgress([...anchorRows, ...phaseRows, ...invalidationRows], {
    taskId,
    phaseRowsTruncated: phaseRows.length >= PHASE_ROW_LIMIT,
  });
}
