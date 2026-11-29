/*
Canonical claim-liveness shapes (RUFU-1222 clause 6).

ONE matrix for every consumption of the claim-lapse decision — the engine classifier, the core row
predicate, the core SQL fragment, and the executed pg-lane check. The shapes are deliberately the awkward
ones: an expired lease inside its grace window, a corrupt expiry paired with an OLD row clock (the shape a
second, sloppier implementation would resolve from the clock), a row with no clock at all, and the
non-running states an occupancy read must never touch. Duplicating this list per file is how three consumers
drift apart while every file stays green, so the list has exactly one owner.

The windows below are this fixture's OWN numbers — core holds no lease policy, so it must not import the
engine's constants here. `work-item-claim-read-predicate-drift.test.ts` (engine) pins this pair against the
production pair, so a policy change forces a deliberate edit to this file instead of a silent disagreement.
*/
import { type SQL } from "drizzle-orm";
import { PgDialect, type PgColumn } from "drizzle-orm/pg-core";
import type { WorkItemClaimLapseWindows, WorkItemClaimOccupancySqlColumns } from "../types.js";

export const CLAIM_MATRIX_NOW_TEXT = "2026-11-28T00:00:00.000Z";
export const CLAIM_MATRIX_NOW = Date.parse(CLAIM_MATRIX_NOW_TEXT);
export const CLAIM_MATRIX_MINUTE_MS = 60_000;
export const isoMatrix = (ms: number): string => new Date(ms).toISOString();

/** Fixture grace window, chosen to equal the production pair; the engine drift guard pins that equality. */
export const CLAIM_MATRIX_GRACE_MS = 5 * CLAIM_MATRIX_MINUTE_MS;
/** Fixture floor for a claim that never carried an expiry. */
export const CLAIM_MATRIX_FLOOR_MS = 90 * CLAIM_MATRIX_MINUTE_MS;

export const CLAIM_MATRIX_WINDOWS: WorkItemClaimLapseWindows = {
  now: CLAIM_MATRIX_NOW_TEXT,
  lapseGraceMs: CLAIM_MATRIX_GRACE_MS,
  unattributedFloorMs: CLAIM_MATRIX_FLOOR_MS,
};

/** The bound the grace arm compares against; the fragment must carry this value, never a literal of its own. */
export const CLAIM_MATRIX_EXPIRED_BOUND = isoMatrix(CLAIM_MATRIX_NOW - CLAIM_MATRIX_GRACE_MS);
/** The bound the unattributed arm compares against. */
export const CLAIM_MATRIX_UNATTRIBUTED_BOUND = isoMatrix(CLAIM_MATRIX_NOW - CLAIM_MATRIX_FLOOR_MS);

export interface ClaimLivenessShape {
  /** Human-readable shape name; it becomes the test case title. */
  name: string;
  state: string;
  leaseExpiresAt: string | null;
  updatedAt: string | null;
  createdAt: string | null;
  leaseOwner: string | null;
  /** The verdict every consumer must agree on: `live` occupies, the other two are proven non-live. */
  expected: "live" | "lapsed" | "unattributed";
}

const runningShape = (
  name: string,
  expected: ClaimLivenessShape["expected"],
  fields: Partial<ClaimLivenessShape>,
): ClaimLivenessShape => ({
  name,
  state: "running",
  leaseExpiresAt: null,
  updatedAt: null,
  createdAt: null,
  leaseOwner: "executor:card-a",
  expected,
  ...fields,
});

export const CLAIM_LIVENESS_MATRIX: ClaimLivenessShape[] = [
  runningShape("a lease being renewed", "live", {
    leaseExpiresAt: isoMatrix(CLAIM_MATRIX_NOW + 10 * CLAIM_MATRIX_MINUTE_MS),
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - 200 * CLAIM_MATRIX_MINUTE_MS),
  }),
  runningShape("a lease past its grace window", "lapsed", {
    leaseExpiresAt: isoMatrix(CLAIM_MATRIX_NOW - 10 * CLAIM_MATRIX_MINUTE_MS),
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW),
  }),
  runningShape("a lease expired but still inside the grace window", "live", {
    leaseExpiresAt: isoMatrix(CLAIM_MATRIX_NOW - 2 * CLAIM_MATRIX_MINUTE_MS),
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - 200 * CLAIM_MATRIX_MINUTE_MS),
  }),
  runningShape("a lease exactly at the grace boundary", "lapsed", {
    leaseExpiresAt: isoMatrix(CLAIM_MATRIX_NOW - CLAIM_MATRIX_GRACE_MS),
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW),
  }),
  runningShape("no expiry, row clock past the floor", "unattributed", {
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - 100 * CLAIM_MATRIX_MINUTE_MS),
  }),
  runningShape("no expiry, row clock inside the floor", "live", {
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - CLAIM_MATRIX_MINUTE_MS),
  }),
  runningShape("no expiry and no row clock at all", "live", {}),
  runningShape("no expiry, no updatedAt, an old createdAt", "unattributed", {
    createdAt: isoMatrix(CLAIM_MATRIX_NOW - 100 * CLAIM_MATRIX_MINUTE_MS),
  }),
  runningShape("a corrupt expiry paired with an old row clock", "live", {
    leaseExpiresAt: "not-a-timestamp",
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - 500 * CLAIM_MATRIX_MINUTE_MS),
  }),
  runningShape("a corrupt expiry paired with a fresh row clock", "live", {
    leaseExpiresAt: "0000-00-00 00:00:00",
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - CLAIM_MATRIX_MINUTE_MS),
  }),
  runningShape("a blank expiry paired with an old row clock", "unattributed", {
    leaseExpiresAt: "   ",
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - 100 * CLAIM_MATRIX_MINUTE_MS),
  }),
  runningShape("an ownerless lapsed lease", "lapsed", {
    leaseExpiresAt: isoMatrix(CLAIM_MATRIX_NOW - 10 * CLAIM_MATRIX_MINUTE_MS),
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW),
    leaseOwner: null,
  }),
  runningShape("an ownerless fresh row", "live", {
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - CLAIM_MATRIX_MINUTE_MS),
    leaseOwner: null,
  }),
  {
    name: "a due-poll candidate with an old clock",
    state: "runnable",
    leaseExpiresAt: null,
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - 500 * CLAIM_MATRIX_MINUTE_MS),
    createdAt: null,
    leaseOwner: null,
    expected: "live",
  },
  {
    name: "a capacity-held row whose lease text lapsed",
    state: "held",
    leaseExpiresAt: isoMatrix(CLAIM_MATRIX_NOW - 10 * CLAIM_MATRIX_MINUTE_MS),
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW),
    createdAt: null,
    leaseOwner: "executor:card-a",
    expected: "live",
  },
  {
    name: "a terminal row that kept its lease text",
    state: "failed",
    leaseExpiresAt: isoMatrix(CLAIM_MATRIX_NOW - 500 * CLAIM_MATRIX_MINUTE_MS),
    updatedAt: isoMatrix(CLAIM_MATRIX_NOW - 500 * CLAIM_MATRIX_MINUTE_MS),
    createdAt: null,
    leaseOwner: "executor:card-a",
    expected: "live",
  },
];

/**
 * Renders an `SQL` chunk through the same dialect the store's driver uses. A fragment carries no `toSQL()`
 * of its own, so the dialect is the only honest way to see the bytes that would go over the wire — the
 * pattern the neighbouring queue-order guard already uses.
 */
export function renderClaimSql(fragment: SQL | SQL[] | undefined): { sql: string; params: unknown[] } {
  if (!fragment) return { sql: "", params: [] };
  const dialect = new PgDialect();
  const parts = Array.isArray(fragment) ? fragment : [fragment];
  const rendered = parts.map((part) => dialect.sqlToQuery(part as never));
  return {
    sql: rendered.map((part) => part.sql).join(" , "),
    params: rendered.flatMap((part) => [...part.params]),
  };
}

/** Placeholder- and layout-insensitive form, so embedding artifacts are not read as differences. */
export function flattenClaimSql(text: string): string {
  return text.replace(/\$\d+/g, "?").replace(/[\s()]/g, "");
}

export type ClaimMatrixSqlColumns = WorkItemClaimOccupancySqlColumns;
export type ClaimMatrixColumnRef = SQL | PgColumn;
