/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
ONE exported decision answers "is this claim provably unable to be defending itself?" and it is consumed
at the CLAIM READ, not only by the sweep that eventually resolves the claim.

The delivered half of this card made a lease readable, renewable, and reconcilable
(`executor/work-item-claim-lease.ts`, `workflows/claim-liveness.ts`, `self-healing/expired-claim-reconciliation.ts`),
and the measured population still starved. Re-measured 2026-11-28T07:23Z against the live board: 135
`state='running'` rows carried an already-lapsed lease and 28 more carried none with a row clock past the
90-minute floor, against 2 live claims (and 6 fresh claims whose expiry had simply not been written yet);
121 of the dead ones sat on cards still in `todo`. The recovery that should answer them declined with
`owned-elsewhere, owner=hold-release-sweep` 541 times in two days while that sweep was itself starved —
`task:hold-release-starved` `unevaluatedCount` 372 today and 999 on 2026-11-27, and `scheduler:pass-stalled`
reporting `inFlightMs` 606000 against its 600000 guard. The reason is structural: occupancy answers come
from `ACTIVE_WORKFLOW_WORK_ITEM_STATES`, so a `running` row answers "occupied" forever whatever its lease
says, and the reconciler that could say otherwise is a pass that never reaches the card.

So the belief that a claim is live now lives where the read happens. Three shapes are proven non-live and
they are the SAME three the engine classifier calls `lapsed` / `unattributed`:

1. `state='running'` with a parseable expiry at or before `now - lapseGraceMs`;
2. `state='running'` with no expiry (NULL or blank) and a provable row clock at or before
   `now - unattributedFloorMs`;
3. nothing else. Everything that cannot be proven — a NULL row clock, an unparseable timestamp, a row that
   is not `running`, a read whose backend has no claim columns, a caller that passed no windows — is
   OCCUPYING. Fail-open here is not a preference: a false "unclaimed" costs a card its in-flight work,
   while a false "occupied" costs it a wait (the same asymmetry `wipAdmissionInLaneWork` documents).

OCCUPANCY polarity, deliberately not the due-poll polarity. `listDueWorkflowWorkItems` asks "is this item
ready to run?" and answers yes for `lease_expires_at IS NULL`, which is right for a due read and would be
catastrophic here: every `runnable`/`held` armed row carries no lease at all (leases are written when a
holder claims a `running` row), so copying that `or(IS NULL, lte)` arm would silently un-count the whole
armed front. Here a missing expiry is judged by the ROW'S OWN CLOCK and a missing clock proves nothing.

Core holds no policy constant: the windows arrive as parameters, and the engine's
`workflows/claim-liveness.ts` is what supplies the numbers. That keeps the SQL and the row predicate
mechanically identical to the classifier, which `work-item-claim-read-predicate-drift.test.ts` enforces
over one matrix — three consumers, one decision (RUFU-466's "the matcher consumes the SAME literal the
producer writes", applied to a predicate instead of a string).

What this decision is NOT: it is not a verdict. An "unclaimed" answer is permission to stop waiting; it
closes nothing, records no disposition, and claims no delivery. The three verified verdicts stay with
`reconcileExpiredWorkItemClaims`, and any read that must INSTALL work disposes of the excluded row through
the writer that already owns retirement, in its own transaction.
*/
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { ACTIVE_WORKFLOW_WORK_ITEM_STATES } from "../types.js";
import type { WorkItemClaimLapseWindows } from "../types.js";

/** The state whose rows assert liveness at all. Non-running active rows are due-poll candidates or
 * capacity holds; they occupy regardless of a lease they were never given, and saying otherwise would
 * un-count the entire armed front. */
const CLAIM_LIVENESS_STATE = "running";

/** A column reference as the fragment sees it: a real schema column or an already-built SQL expression. */
type SqlColumnRef = SQL | PgColumn;

/** The claim columns a lease-aware read must expose to the shared fragment. `createdAt` is optional
 * because a projection may not carry it; the row predicate then falls back exactly as the classifier does. */
export interface WorkItemClaimOccupancySqlColumns {
  state: SqlColumnRef;
  leaseExpiresAt: SqlColumnRef;
  updatedAt: SqlColumnRef;
  createdAt?: SqlColumnRef;
}

/** The minimum the row predicate reads; a full `WorkflowWorkItem` satisfies it. */
export interface WorkItemClaimOccupancyRow {
  state: string;
  leaseExpiresAt: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

/** Resolved, clamped windows. `null` means "no lease filtering" — the opt-in was absent or unusable. */
export interface ResolvedWorkItemClaimLapseWindows {
  readonly nowMs: number;
  readonly graceMs: number;
  readonly floorMs: number;
  /** Pre-computed bounds so the SQL fragment carries two literals and no arithmetic. */
  readonly expiredBefore: string;
  readonly unattributedBefore: string;
}

function isoOrUndefined(ms: number): string | undefined {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * Resolve the caller's windows, or answer `null` to mean "do not filter".
 *
 * An absent option is today's behaviour and is the DEFAULT — no read becomes lease-aware by accident.
 * An unparseable `now` is also `null` rather than a guess: a read that cannot locate itself in time
 * cannot prove anything about a lease, and "cannot prove" means occupying, not unclaimed.
 */
export function resolveWorkItemClaimLapseWindows(
  windows: WorkItemClaimLapseWindows | null | undefined,
): ResolvedWorkItemClaimLapseWindows | null {
  if (!windows) return null;
  const nowMs = Date.parse(windows.now ?? "");
  if (!Number.isFinite(nowMs)) return null;
  const graceMs = Number.isFinite(windows.lapseGraceMs) ? Math.max(0, windows.lapseGraceMs) : 0;
  const floorMs = Number.isFinite(windows.unattributedFloorMs) ? Math.max(0, windows.unattributedFloorMs) : 0;
  const expiredBefore = isoOrUndefined(nowMs - graceMs);
  const unattributedBefore = isoOrUndefined(nowMs - floorMs);
  if (!expiredBefore || !unattributedBefore) return null;
  return { nowMs, graceMs, floorMs, expiredBefore, unattributedBefore };
}

/**
 * TRUE only for a claim that is PROVABLY non-live. Absent or unusable windows return `undefined` so the
 * caller adds nothing to its WHERE clause — the same opt-in shape `WorkflowWorkItemDueFilter` uses.
 *
 * Every arm is written so it can only be TRUE or FALSE, never NULL, because the consumer negates this to
 * keep occupying rows and `NOT (NULL)` is NULL, which a WHERE would drop: an unprovable row would then
 * vanish from an admission read, which is the exact inversion of the fail-open rule. Hence the explicit
 * `IS NOT NULL` / blank-normalised guards in front of each comparison instead of a bare `lte`, and the
 * `COALESCE(..., TRUE)` on the negation.
 *
 * The comparisons are text comparisons over ISO-8601 UTC, which is how every time column on this table is
 * stored. That is sound in the safe direction: digits sort below letters, so an unparseable value is never
 * `<=` a real bound and therefore never proves anything.
 */
export function workItemClaimProvenNonLiveSql(
  columns: WorkItemClaimOccupancySqlColumns,
  windows: WorkItemClaimLapseWindows | null | undefined,
): SQL | undefined {
  const resolved = resolveWorkItemClaimLapseWindows(windows);
  if (!resolved) return undefined;
  const blankExpiry = sql`COALESCE(${columns.leaseExpiresAt}, '')`;
  const rowClock = columns.createdAt
    ? sql`COALESCE(${columns.updatedAt}, ${columns.createdAt})`
    : sql`${columns.updatedAt}`;
  return sql`(
    ${columns.state} = ${CLAIM_LIVENESS_STATE}
    AND (
      (${blankExpiry} <> '' AND ${columns.leaseExpiresAt} <= ${resolved.expiredBefore})
      OR (${blankExpiry} = '' AND ${rowClock} IS NOT NULL AND ${rowClock} <= ${resolved.unattributedBefore})
    )
  )`;
}

/**
 * The occupancy form: the WHERE fragment a read adds to keep everything that is NOT a proven-dead claim.
 * `undefined` = the read stays lease-blind exactly as it is today.
 */
export function workItemClaimOccupancyKeepSql(
  columns: WorkItemClaimOccupancySqlColumns,
  windows: WorkItemClaimLapseWindows | null | undefined,
): SQL | undefined {
  const nonLive = workItemClaimProvenNonLiveSql(columns, windows);
  if (!nonLive) return undefined;
  return sql`COALESCE(NOT (${nonLive}), TRUE)`;
}

/**
 * The row-predicate consumption, for a consumer that already holds rows in memory. Decides one matrix
 * with {@link workItemClaimProvenNonLiveSql} and the engine's `classifyWorkItemClaimLiveness`; the drift
 * guard test fails if the three ever disagree.
 */
export function isWorkItemClaimProvenNonLive(
  row: WorkItemClaimOccupancyRow,
  windows: WorkItemClaimLapseWindows | null | undefined,
): boolean {
  const resolved = resolveWorkItemClaimLapseWindows(windows);
  if (!resolved) return false;
  if (row.state !== CLAIM_LIVENESS_STATE) return false;

  const expiryText = (row.leaseExpiresAt ?? "").trim();
  if (expiryText !== "") {
    const expiryMs = Date.parse(expiryText);
    if (!Number.isFinite(expiryMs)) return false;
    return expiryMs <= resolved.nowMs - resolved.graceMs;
  }

  const clockText = (row.updatedAt || row.createdAt || "").trim();
  if (clockText === "") return false;
  const touchedMs = Date.parse(clockText);
  if (!Number.isFinite(touchedMs)) return false;
  return resolved.nowMs - touchedMs >= resolved.floorMs;
}

/*
FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315):
"Is a continuation already occupying this task?" was answered from `ACTIVE_WORKFLOW_WORK_ITEM_STATES`
alone — a STATE scope, while the durable constraint that makes the answer matter is a KIND-and-state scope:

    idx_workflow_work_items_one_active_task_continuation
      ON workflow_work_items(project_id, task_id)
      WHERE kind = 'task' AND state IN ('runnable','running','held','retrying')

(migrations/0031_workflow_task_continuations.sql). Every conditional seed exists to avoid colliding with
that index, so the index is the literal the matcher must consume. It did not: the seed's advisory pre-check,
the store's in-transaction idle check, and `evaluateStrandedHoldContinuation` all counted ANY active row of
ANY kind (`task`, `merge`, `retry`, `manual-hold`, `recovery`) as live work.

Measured 2026-12-03T04:00Z on STAS-511 (project stash): one row — `kind='merge'`, `state='runnable'`,
`run_id = completion-handoff:STAS-511:…`, `lease_owner` / `lease_expires_at` / `retry_after` all NULL and
`created_at = updated_at = 2026-12-01T11:16:57Z` — held that card for ~40 h. Seven successful `planning`
runs installed no successor because the seed bailed `active-continuation`, so Plan Review could never be
armed and every release surface refused `plan-review-pending` (59 stalled passes). No lease ever existed to
expire, and `isWorkItemClaimProvenNonLive` can only ever judge `running` rows, so no bound on this wait was
reachable: an unleased foreign-kind row occupied a slot it can never occupy at the database level.

The fix is scope, not polarity. A `runnable` TASK row still occupies exactly as before — the armed front
stays counted, which is the failure mode the comment above this function refuses to open. A row of another
kind is simply not this slot: it neither blocks a `kind='task'` continuation nor becomes eligible for
retirement here (retiring it stays the job of the seam that owns that kind, and
`cancelActiveWorkflowWorkItemsForTask` already clears stale merge rows at the next hand-off). Callers that
must know about foreign rows — a merge seam asking about its own kind — keep their own reads.
*/

/** The `kind` whose active rows the single-active-task-continuation index constrains. */
const TASK_CONTINUATION_KIND = "task";

/** Mirrors the `state IN (...)` list of the index predicate; built from the shared vocabulary so the two
 * cannot drift the way two spelled-out literals did. */
const TASK_CONTINUATION_STATES: ReadonlySet<string> = new Set(ACTIVE_WORKFLOW_WORK_ITEM_STATES);

/**
 * One row answers "does this row occupy the task-continuation slot?" — the SAME predicate
 * `idx_workflow_work_items_one_active_task_continuation` enforces in SQL. Proven by
 * `task-continuation-slot-scope.test.ts` against the migration's own predicate text, so the row predicate
 * and the durable constraint cannot drift apart the way the string-literal matchers in RUFU-466 did.
 *
 * `kind` is typed as `string` because the store's projections read the column as text; a value outside
 * `WORKFLOW_WORK_ITEM_KINDS` answers false for the same reason a `merge` row does — no kind other than
 * `'task'` can collide with an index whose predicate is `kind = 'task'`.
 */
export function occupiesTaskContinuationSlot(row: { kind: string; state: string }): boolean {
  return row.kind === TASK_CONTINUATION_KIND && TASK_CONTINUATION_STATES.has(row.state);
}

/*
FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315), second clause — the live-claim exception:
kind scope alone was too wide. Measured against the live board (2026-12-03T12:15Z, both projects):
38 `merge|runnable` rows, every one of them with `lease_owner` and `retry_after` NULL and the oldest 143 d —
the dust class STAS-511 belongs to — and `task|running` rows all carrying leases (0 of 43 unheld). So the
foreign population that must stop blocking is precisely the unleased one, and a foreign row that IS `running`
must keep blocking: `post-merge-continuation-snapshot`/RUFU-772 clause 6 prove a seed that stepped over a
`merge` occupant with a live lease dispossession a claim while the merge lane is mid-flight.

So a foreign row is counted by the ONE polarity this module already owns: `running` is "the state whose rows
assert liveness at all". A `running` foreign row defends the slot (and, if `isWorkItemClaimProvenNonLive`
then proves its lease cannot be defending it, it is retired by the seed exactly as RUFU-772 delivered).
A `runnable`/`held`/`retrying` foreign row asserts nothing, carries no lease that could ever lapse, and
therefore cannot hold a slot its own kind is excluded from.
*/

/**
 * "Does this row defend the task-continuation slot against a conditional seed?" — the question the seed
 * pre-check, the store's in-transaction idle check, and `evaluateStrandedHoldContinuation` all ask.
 * Two clauses, one polarity each: a task row in an active state (the index's own scope), or any row that is
 * asserting a claim right now (`running`). Consumers still apply {@link isWorkItemClaimProvenNonLive} after
 * this, which is what turns a dead-lease `running` row into the RUFU-772 dispossession rather than a refusal.
 */
export function defendsTaskContinuationSlot(row: { kind: string; state: string }): boolean {
  return occupiesTaskContinuationSlot(row) || row.state === CLAIM_LIVENESS_STATE;
}

/**
 * The `last_error` token a widened read writes when it disposes of a proven-dead claim in order to
 * install its own successor. Deliberately NOT the reconciler's `claim-reconciled:` prefix: that one names
 * a VERIFIED verdict reached against reality, and this one names only "this read stopped counting the
 * row", which is not a delivery proof. Keeping the two literals distinct is what lets a reader tell a
 * resolved claim from an excluded one.
 */
export const WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX = "claim-read-unclaimed:";

export function workItemClaimReadExclusionError(readId: string): string {
  return `${WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX}${readId}`;
}

export function parseWorkItemClaimReadExclusion(
  lastError: string | null | undefined,
): { readId: string } | null {
  if (!lastError || !lastError.startsWith(WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX)) return null;
  const readId = lastError.slice(WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX.length).trim();
  return readId ? { readId } : null;
}
