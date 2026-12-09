/**
 * FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
 * Bounded-readers tests for the three audit readers (queryRunAuditEvents, getActivityLog,
 * getInReviewDurationEvents) and the once-per-window crash-audit-row invariant.
 *
 * Why a fake Drizzle builder instead of PostgreSQL: the invariant under test is what the READER sends
 * (the SQL limit it applies) and what it RETURNS (the bounded peak, the marker). A fake chainable
 * builder records the applied limit exactly, keeps the suite deterministic and fast (no database),
 * and needs no `.pg.test.ts` lane. The fake is structurally minimal: select/from/where/orderBy/limit
 * are chainable and the builder is awaitable, which is the whole surface these readers use.
 *
 * The "once-per-window" section asserts the completion criterion "each window yields one crash audit
 * row" in its bounded reading: one drain window over one crash episode yields exactly one audit row
 * per death (bounded by the give-up at restartCount 4, so at most 5 rows per episode, forever) and
 * exactly one delivered mailbox notice per episode via the one-shot seam's key dedupe. The intake's
 * "Symptom Verification" section did not survive into the final PROMPT.md, so this is the reading
 * pinned by the committed Step 2 behavior ("every child exit yields exactly one dashboard:child-exit
 * audit row") plus the drain's episode-deduped notice.
 */
import { describe, expect, it } from "vitest";

import {
  AUDIT_READER_ROW_CAP,
  getActivityLog,
  getInReviewDurationEvents,
  queryRunAuditEvents,
  resolveAuditRowCap,
} from "../async/async-audit.js";
import * as schema from "../../postgres/schema/index.js";
import {
  DASHBOARD_CHILD_EXIT_MUTATION_TYPE,
  DASHBOARD_CHILD_EXIT_RECORD_SCHEMA,
  drainPendingDashboardChildExits,
  type DashboardChildExitRecord,
} from "../../process/dashboard-child-exit-record.js";
import type { RunAuditSinkHost } from "../../run-audit/emit-bounded-run-audit.js";
import type { AuditReadPartialMarker } from "../../types.js";

// ── Fake Drizzle builder ─────────────────────────────────────────────

interface FakeDbState {
  /** The limit the reader actually applied in SQL (undefined = no limit applied). */
  appliedLimit: number | undefined;
}

function tableLabel(table: unknown): string {
  if (table === schema.project.activityLog) return "activity";
  if (table === schema.project.runAuditEvents) return "runAudit";
  return "unknown";
}

/**
 * A structurally minimal fake of the Drizzle query surface these readers use: every method is
 * chainable, the builder is awaitable, and `limit()` records the number the reader sent.
 */
function fakeDb(rows: unknown[], state: FakeDbState): Parameters<typeof queryRunAuditEvents>[0] {
  const makeBuilder = (): Record<string, unknown> => {
    const self = { limit: undefined as number | undefined, table: undefined as string | undefined };
    const b: Record<string, unknown> = {};
    b.select = () => b;
    b.from = (table: unknown) => {
      self.table = tableLabel(table);
      return b;
    };
    b.where = () => b;
    b.orderBy = () => b;
    b.limit = (n: number) => {
      self.limit = n;
      return b;
    };
    b.then = (
      resolve: (value: unknown) => void,
      reject: (reason: unknown) => void,
    ) => {
      try {
        state.appliedLimit = self.limit;
        const limited = self.limit !== undefined ? rows.slice(0, self.limit) : rows;
        return Promise.resolve(limited).then(resolve, reject);
      } catch (error) {
        return Promise.reject(error);
      }
    };
    return b;
  };
  return { select: makeBuilder } as unknown as Parameters<typeof queryRunAuditEvents>[0];
}

// ── Row factories ────────────────────────────────────────────────────

function auditRows(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    id: `evt-${i}`,
    timestamp: new Date(1_733_668_800_000 + i).toISOString(),
    taskId: null,
    agentId: "agent-x",
    runId: `run-${i}`,
    domain: "database",
    mutationType: "task:moved",
    target: "task:RUFU-1",
    metadata: null,
  }));
}

function activityRows(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    id: `act-${i}`,
    timestamp: new Date(1_733_668_800_000 + i).toISOString(),
    type: "task:moved",
    taskId: `RUFU-${i}`,
    taskTitle: null,
    details: "moved",
    metadata: null,
  }));
}

/** A host that records every row it is handed and answers `recorded`. */
function recordingHost(rows: Array<Record<string, unknown>>): RunAuditSinkHost {
  return {
    recordRunAuditEvent: async (event: Record<string, unknown>) => {
      rows.push(event);
    },
  } as unknown as RunAuditSinkHost;
}

function collector(): { markers: AuditReadPartialMarker[]; listener: (m: AuditReadPartialMarker) => void } {
  const markers: AuditReadPartialMarker[] = [];
  return { markers, listener: (m) => markers.push(m) };
}

// ── resolveAuditRowCap (the pure decision) ───────────────────────────

describe("resolveAuditRowCap", () => {
  it("caps an absent request at cap+1 (the +1 proves truncation in the same SELECT)", () => {
    expect(resolveAuditRowCap(undefined)).toEqual({ sqlLimit: AUDIT_READER_ROW_CAP + 1, capped: true });
  });

  it("caps zero, negative, and non-finite requests (they meant 'no limit', which is now the cap)", () => {
    expect(resolveAuditRowCap(0).capped).toBe(true);
    expect(resolveAuditRowCap(-5).capped).toBe(true);
    expect(resolveAuditRowCap(Number.NaN).capped).toBe(true);
  });

  it("honors a request below the cap exactly", () => {
    expect(resolveAuditRowCap(100)).toEqual({ sqlLimit: 100, capped: false });
    expect(resolveAuditRowCap(AUDIT_READER_ROW_CAP)).toEqual({
      sqlLimit: AUDIT_READER_ROW_CAP,
      capped: false,
    });
  });

  it("caps a request above the cap", () => {
    expect(resolveAuditRowCap(AUDIT_READER_ROW_CAP + 1)).toEqual({
      sqlLimit: AUDIT_READER_ROW_CAP + 1,
      capped: true,
    });
  });
});

// ── queryRunAuditEvents ──────────────────────────────────────────────

describe("queryRunAuditEvents bounded peak", () => {
  it("caps an unbounded request in SQL and reports a truncated marker", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(auditRows(AUDIT_READER_ROW_CAP + 100), state);
    const { markers, listener } = collector();
    const events = await queryRunAuditEvents(db, { partialResultListener: listener }, "proj-1");

    expect(state.appliedLimit).toBe(AUDIT_READER_ROW_CAP + 1);
    expect(events.length).toBe(AUDIT_READER_ROW_CAP);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toEqual({
      capped: true,
      truncated: true,
      cap: AUDIT_READER_ROW_CAP,
      rowCount: AUDIT_READER_ROW_CAP,
    });
  });

  it("honors a caller limit below the cap exactly and fires no marker", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(auditRows(AUDIT_READER_ROW_CAP + 100), state);
    const { markers, listener } = collector();
    const events = await queryRunAuditEvents(db, { limit: 100, partialResultListener: listener }, "proj-1");

    expect(state.appliedLimit).toBe(100);
    expect(events.length).toBe(100);
    expect(markers).toHaveLength(0);
  });

  it("caps an over-cap request and marks it truncated", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(auditRows(AUDIT_READER_ROW_CAP + 100), state);
    const { markers, listener } = collector();
    const events = await queryRunAuditEvents(db, { limit: AUDIT_READER_ROW_CAP * 2, partialResultListener: listener }, "proj-1");

    expect(state.appliedLimit).toBe(AUDIT_READER_ROW_CAP + 1);
    expect(events.length).toBe(AUDIT_READER_ROW_CAP);
    expect(markers[0]?.truncated).toBe(true);
  });

  it("reports truncated:false when the capped fetch found no extra rows", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(auditRows(10), state);
    const { markers, listener } = collector();
    const events = await queryRunAuditEvents(db, { partialResultListener: listener }, "proj-1");

    expect(state.appliedLimit).toBe(AUDIT_READER_ROW_CAP + 1);
    expect(events.length).toBe(10);
    expect(markers[0]).toEqual({
      capped: true,
      truncated: false,
      cap: AUDIT_READER_ROW_CAP,
      rowCount: 10,
    });
  });

  it("keeps the result when the listener throws (the marker is a side channel, not the contract)", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(auditRows(AUDIT_READER_ROW_CAP + 100), state);
    const events = await queryRunAuditEvents(
      db,
      { partialResultListener: () => { throw new Error("listener down"); } },
      "proj-1",
    );
    expect(events.length).toBe(AUDIT_READER_ROW_CAP);
  });
});

// ── getActivityLog ───────────────────────────────────────────────────

describe("getActivityLog bounded peak", () => {
  it("caps an unbounded request in SQL and reports a truncated marker", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(activityRows(AUDIT_READER_ROW_CAP + 100), state);
    const { markers, listener } = collector();
    const entries = await getActivityLog(db, "proj-1", { partialResultListener: listener });

    expect(state.appliedLimit).toBe(AUDIT_READER_ROW_CAP + 1);
    expect(entries.length).toBe(AUDIT_READER_ROW_CAP);
    expect(markers[0]).toEqual({
      capped: true,
      truncated: true,
      cap: AUDIT_READER_ROW_CAP,
      rowCount: AUDIT_READER_ROW_CAP,
    });
  });

  it("honors a caller limit below the cap exactly and fires no marker", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(activityRows(AUDIT_READER_ROW_CAP + 100), state);
    const { markers, listener } = collector();
    const entries = await getActivityLog(db, "proj-1", { limit: 50, partialResultListener: listener });

    expect(state.appliedLimit).toBe(50);
    expect(entries.length).toBe(50);
    expect(markers).toHaveLength(0);
  });

  it("caps an over-cap request and marks it truncated", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(activityRows(AUDIT_READER_ROW_CAP + 100), state);
    const { markers, listener } = collector();
    const entries = await getActivityLog(db, "proj-1", { limit: 999_999, partialResultListener: listener });

    expect(state.appliedLimit).toBe(AUDIT_READER_ROW_CAP + 1);
    expect(entries.length).toBe(AUDIT_READER_ROW_CAP);
    expect(markers[0]?.truncated).toBe(true);
  });
});

// ── getInReviewDurationEvents ────────────────────────────────────────

describe("getInReviewDurationEvents bounded peak", () => {
  it("replaces the former hard-coded 200k fetch with the shared cap and marks truncation", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(activityRows(AUDIT_READER_ROW_CAP + 100), state);
    const { markers, listener } = collector();
    const entries = await getInReviewDurationEvents(
      db,
      "proj-1",
      { since: "2026-12-01T00:00:00.000Z", until: "2026-12-08T00:00:00.000Z", partialResultListener: listener },
    );

    expect(state.appliedLimit).toBe(AUDIT_READER_ROW_CAP + 1);
    expect(entries.length).toBe(AUDIT_READER_ROW_CAP);
    expect(markers[0]).toEqual({
      capped: true,
      truncated: true,
      cap: AUDIT_READER_ROW_CAP,
      rowCount: AUDIT_READER_ROW_CAP,
    });
  });

  it("returns a clean window (fewer rows than the cap) without truncation", async () => {
    const state: FakeDbState = { appliedLimit: undefined };
    const db = fakeDb(activityRows(7), state);
    const { markers, listener } = collector();
    const entries = await getInReviewDurationEvents(db, "proj-1", {
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-08T00:00:00.000Z",
      partialResultListener: listener,
    });

    expect(entries.length).toBe(7);
    expect(markers[0]?.truncated).toBe(false);
  });
});

// ── Once-per-window: the crash audit row invariant ───────────────────

function exitRecord(overrides: Partial<DashboardChildExitRecord> = {}): DashboardChildExitRecord {
  return {
    schema: DASHBOARD_CHILD_EXIT_RECORD_SCHEMA,
    recordedAt: "2026-12-08T12:00:00.000Z",
    pid: 4242,
    exitCode: 1,
    signal: null,
    uptimeMs: 12_345,
    restartCount: 0,
    wasStopping: false,
    cause: "crash",
    episodeId: "crash-1733668800000-4242",
    childSample: null,
    sampleRejection: "no-sample",
    host: { memAvailableBytes: 1_000_000, swapFreeBytes: null, oomKills: 0 },
    ...overrides,
  };
}

describe("once-per-window crash audit rows (drain seam)", () => {
  it("yields one audit row per death and one delivered notice per episode per drain window", async () => {
    const episodeA = "crash-1733668800000-4242";
    const episodeB = "crash-1733669100000-4343";
    const files: Record<string, string> = {
      "/fake/pending/a1.json": JSON.stringify(exitRecord({ episodeId: episodeA })),
      "/fake/pending/a2.json": JSON.stringify(exitRecord({ episodeId: episodeA, cause: "crash-loop-give-up", restartCount: 4 })),
      "/fake/pending/b1.json": JSON.stringify(exitRecord({ episodeId: episodeB, pid: 4343 })),
    };
    const removed = new Set<string>();
    const rows: Array<Record<string, unknown>> = [];
    // A fake mailbox that mirrors the real one-shot seam's dedupe: the second call with the same
    // key inserts nothing, exactly like the database conflict target.
    const seenKeys = new Set<string>();
    let delivered = 0;

    const first = await drainPendingDashboardChildExits({
      fusionDir: "/fake",
      auditHost: recordingHost(rows),
      listPaths: () => Object.keys(files).filter((p) => !removed.has(p)),
      readFile: (p) => files[p] ?? "",
      removeFile: (p) => {
        removed.add(p);
        return true;
      },
      resolveMailbox: () => ({
        sendMessageOnce: async (_input: Record<string, unknown>, key: string) => {
          if (seenKeys.has(key)) return { inserted: false };
          seenKeys.add(key);
          delivered += 1;
          return { inserted: true };
        },
      }),
    });

    // One audit row per death: three deaths, three rows (bounded - the give-up caps an episode's
    // deaths, so the row count per episode is bounded forever, not per poll).
    expect(first.drained).toBe(3);
    expect(first.emitted).toBe(3);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.mutationType === DASHBOARD_CHILD_EXIT_MUTATION_TYPE)).toBe(true);
    // One delivered notice per episode: two episodes, two deliveries, five notice calls deduped.
    expect(delivered).toBe(2);
    expect(first.notices).toBe(3);
    // Every pending file was consumed: a second drain of the same window finds nothing.
    expect(removed.size).toBe(3);

    const second = await drainPendingDashboardChildExits({
      fusionDir: "/fake",
      auditHost: recordingHost(rows),
      listPaths: () => Object.keys(files).filter((p) => !removed.has(p)),
      readFile: (p) => files[p] ?? "",
      removeFile: (p) => {
        removed.add(p);
        return true;
      },
      resolveMailbox: () => ({
        sendMessageOnce: async (_input: Record<string, unknown>, key: string) => {
          if (seenKeys.has(key)) return { inserted: false };
          seenKeys.add(key);
          delivered += 1;
          return { inserted: true };
        },
      }),
    });
    expect(second.drained).toBe(0);
    expect(second.emitted).toBe(0);
    expect(second.notices).toBe(0);
    expect(rows).toHaveLength(3);
    expect(delivered).toBe(2);
  });
});