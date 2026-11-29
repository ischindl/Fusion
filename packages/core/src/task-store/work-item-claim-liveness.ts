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
