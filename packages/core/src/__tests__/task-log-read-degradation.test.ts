/*
FNXC:PostCommitReadHonesty 2026-12-18-04:55 (RUFU-1005):
The single-vocabulary contract for store query failures, and the tolerant post-commit read seam
that keeps a committed mutation's exit code away from a failing History SELECT.

Motivating defect (measured on the operator board 2026-11-12): `fn task move <id> <col>` persisted
the column change and `columnMovedAt`, then died on `select ... from "project"."task_log_entries"
... limit 1000` with an unclean return code, so the output was indistinguishable from "the move
failed". Two cards reached Planning through that path and nobody could tell afterwards whether to
repeat the command — which would have been a second write. The rule this file pins:

  a read that runs AFTER a committed mutation may not decide that mutation's exit code; the
  failure is reported as a separately named, classified degradation instead.

Everything below asserts the closed class vocabulary (one classifier, no second vocabulary), the
credential-redaction rule (a planted DSN never leaves the classifier), and the tolerant seam's
guarantee that a degraded read keeps the legacy entries and never blanks the History.
*/
import { describe, expect, it } from "vitest";
import { classifyStoreQueryFailure } from "../db/postgres-errors.js";
import {
  attachTaskLogReadDegradation,
  hydrateTaskLogEntries,
  hydrateTaskLogEntriesTolerant,
  readTaskLogEntries,
  readTaskLogEntriesTolerant,
  readTaskLogReadDegradation,
} from "../task-store/task-log-entries.js";
import type { Task, TaskLogEntry } from "../types.js";

/** The real Drizzle wrapper shape: statement on `query`, driver error under `cause`. */
function drizzleFailure(query: string, cause: { code: string; message?: string }): Error {
  const error = new Error(`Failed query: ${query}`) as Error & { query: string };
  error.query = query;
  error.cause = Object.assign(new Error(cause.message ?? "driver failure"), { code: cause.code });
  return error;
}

describe("classifyStoreQueryFailure owns one closed failure vocabulary (RUFU-1005)", () => {
  it("classifies a Drizzle-wrapped 42P01 as relation-absent", () => {
    const classification = classifyStoreQueryFailure(
      drizzleFailure(
        'select "seq" from "project"."task_log_entries" where task_id = $1 limit 1000',
        { code: "42P01", message: 'relation "project.task_log_entries" does not exist' },
      ),
    );
    expect(classification.class).toBe("relation-absent");
    expect(classification.sqlState).toBe("42P01");
    expect(classification.table).toBe("task_log_entries");
    expect(classification.statement).toBe("select");
  });

  it("classifies the other relation-identity SQLSTATEs the same way", () => {
    for (const code of ["3F000", "42703"]) {
      expect(classifyStoreQueryFailure(drizzleFailure('select 1 from "project"."tasks"', { code })).class)
        .toBe("relation-absent");
    }
  });

  it("classifies 42501 as permission-refused (RLS/role denial class)", () => {
    const classification = classifyStoreQueryFailure(
      drizzleFailure('select "seq" from "project"."task_log_entries"', { code: "42501", message: "permission denied for table task_log_entries" }),
    );
    expect(classification.class).toBe("permission-refused");
    expect(classification.sqlState).toBe("42501");
  });

  it("classifies driver connection codes and SQLSTATE 08* as connection-unavailable", () => {
    for (const code of ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETIMEDOUT", "08006", "08001"]) {
      expect(classifyStoreQueryFailure(drizzleFailure("select 1", { code })).class)
        .toBe("connection-unavailable");
    }
    for (const code of ["53300", "57P01", "57P02", "57P03"]) {
      expect(classifyStoreQueryFailure(drizzleFailure("select 1", { code })).class)
        .toBe("connection-unavailable");
    }
  });

  it("classifies a bare Error as unknown — never guesses a class", () => {
    expect(classifyStoreQueryFailure(new Error("TaskStore boot timed out after 30000ms")).class).toBe("unknown");
    expect(classifyStoreQueryFailure(undefined).class).toBe("unknown");
    expect(classifyStoreQueryFailure("plain string").class).toBe("unknown");
  });

  it("classifies an unmapped SQLSTATE as unknown rather than the nearest class", () => {
    // 23505 (unique_violation) is a real constraint failure, not one of the four classes.
    expect(classifyStoreQueryFailure(drizzleFailure('insert into "project"."tasks" values (1)', { code: "23505" })).class)
      .toBe("unknown");
  });

  it("never carries a connection string, its password, or its host out of the record", () => {
    const planted = "postgresql://user:pa5sword@dbhost.internal:5432/stash";
    const failure = new Error(`connect to ${planted} failed`) as Error & { query: string };
    failure.query = 'select "seq" from "project"."task_log_entries" limit 1000';
    failure.cause = Object.assign(new Error(`connect to ${planted} failed`), { code: "ECONNREFUSED" });

    const serialized = JSON.stringify(classifyStoreQueryFailure(failure));
    expect(serialized).not.toContain("://");
    expect(serialized).not.toContain("pa5sword");
    expect(serialized).not.toContain("dbhost.internal");
    expect(serialized).not.toContain("5432");
    // The structural fields it MAY carry are still there.
    const classification = classifyStoreQueryFailure(failure);
    expect(classification.class).toBe("connection-unavailable");
    expect(classification.table).toBe("task_log_entries");
  });

  it("never reads bound parameters as payload", () => {
    const failure = drizzleFailure('select "seq" from "project"."task_log_entries" where task_id = $1 limit $2', { code: "42P01" });
    (failure as Error & { params: unknown[] }).params = ["STAS-412", 1000];
    const serialized = JSON.stringify(classifyStoreQueryFailure(failure));
    expect(serialized).not.toContain("STAS-412");
  });
});

/*
FNXC:PostCommitReadHonesty 2026-12-18-04:55 (RUFU-1005):
The tolerant seam's contract, asserted at the seam itself (the Drizzle chain below is stubbed at
the terminal `.limit()` call, which is where a real query resolves or rejects). The boundary that
keeps this from being a blanket error swallow is asserted in the same file: the STRICT readers
still throw on the identical failure.
*/

/** The reported statement shape, verbatim from the operator's 2026-11-12 report. */
const REPORTED_QUERY = 'select "seq","action" from "project"."task_log_entries" where "project_id" = $1 and "task_id" = $2 order by "seq" desc limit 1000';

function reportedReadFailure(): Error {
  const error = new Error(`Failed query: ${REPORTED_QUERY}`) as Error & { query: string };
  error.query = REPORTED_QUERY;
  error.cause = Object.assign(new Error('relation "project.task_log_entries" does not exist'), { code: "42P01" });
  return error;
}

/**
 * A TaskLogClient stub whose terminal `.limit()` resolves with `rows` or rejects with `failure`.
 * Only the chain shape `readTaskLogEntries` walks is stubbed; nothing else about the client matters.
 */
function fakeLogClient(rows: Array<Record<string, unknown>>, failure?: Error) {
  const builder: Record<string, unknown> = {};
  for (const step of ["from", "where", "orderBy"]) {
    builder[step] = () => builder;
  }
  // Lazy on purpose: a client whose terminal is never reached (the side-entries short-circuit)
  // must not create a rejected promise nobody awaits.
  builder.limit = () => (failure ? Promise.reject(failure) : Promise.resolve(rows));
  return {
    select: () => builder,
  } as unknown as Parameters<typeof readTaskLogEntries>[0];
}

const SAMPLE_ROWS = [
  { seq: 2, action: "later", outcome: null, timestamp: "2026-11-12T23:21:00.000Z", runContext: null, dedupeKey: null },
  { seq: 1, action: "earlier", outcome: null, timestamp: "2026-11-12T23:20:00.000Z", runContext: null, dedupeKey: null },
];

const LEGACY_ENTRIES: TaskLogEntry[] = [
  { timestamp: "2026-11-12T23:00:00.000Z", action: "legacy line one" },
  { timestamp: "2026-11-12T23:10:00.000Z", action: "legacy line two", outcome: "kept" },
];

describe("the tolerant post-commit read seam never throws over a committed write (RUFU-1005)", () => {
  it("returns the entries plus a relation-absent degradation where the strict reader throws", async () => {
    const client = fakeLogClient([], reportedReadFailure());
    await expect(readTaskLogEntries(client, "stash", "STAS-412")).rejects.toThrow();

    const result = await readTaskLogEntriesTolerant(client, "stash", "STAS-412");
    expect(result.degradation?.class).toBe("relation-absent");
    expect(result.degradation?.sqlState).toBe("42P01");
    expect(result.degradation?.table).toBe("task_log_entries");
    expect(result.entries).toEqual([]);
  });

  it("hydration keeps the legacy entries — a degraded read never blanks the History", async () => {
    const client = fakeLogClient([], reportedReadFailure());
    const result = await hydrateTaskLogEntriesTolerant({
      client,
      projectId: "stash",
      taskId: "STAS-412",
      legacyLog: LEGACY_ENTRIES,
    });
    expect(result.degradation?.class).toBe("relation-absent");
    expect(result.entries).toEqual(LEGACY_ENTRIES);
  });

  it("merges side entries with the legacy view when the read answers cleanly", async () => {
    const client = fakeLogClient(SAMPLE_ROWS);
    const result = await hydrateTaskLogEntriesTolerant({
      client,
      projectId: "stash",
      taskId: "STAS-412",
      legacyLog: LEGACY_ENTRIES,
    });
    expect(result.degradation).toBeNull();
    expect(result.entries.map((entry) => entry.action)).toEqual([
      "legacy line one",
      "legacy line two",
      "earlier",
      "later",
    ]);
  });

  it("the strict readers still throw on the identical failure (the boundary against a blanket swallow)", async () => {
    const client = fakeLogClient([], reportedReadFailure());
    await expect(hydrateTaskLogEntries({
      client,
      projectId: "stash",
      taskId: "STAS-412",
      legacyLog: LEGACY_ENTRIES,
    })).rejects.toThrow();
  });

  it("carries the degradation invisibly: JSON, keys, spreads and mirror shape stay byte-identical", async () => {
    const clean = { id: "STAS-412", column: "planning", log: LEGACY_ENTRIES } as unknown as Task;
    const degraded = { id: "STAS-412", column: "planning", log: LEGACY_ENTRIES } as unknown as Task;
    attachTaskLogReadDegradation(degraded, { class: "relation-absent", sqlState: "42P01", table: "task_log_entries" });

    expect(JSON.stringify(degraded)).toBe(JSON.stringify(clean));
    expect(Object.keys(degraded)).toEqual(Object.keys(clean));
    expect({ ...degraded }).toEqual({ ...clean });
    expect(readTaskLogReadDegradation(degraded)?.class).toBe("relation-absent");
    expect(readTaskLogReadDegradation(clean)).toBeNull();
  });

  it("two calls on one store stay independent — no cross-call bleed, no module-scope cache", async () => {
    const failing = fakeLogClient([], reportedReadFailure());
    const healthy = fakeLogClient(SAMPLE_ROWS);

    const first = await hydrateTaskLogEntriesTolerant({ client: failing, projectId: "stash", taskId: "A", legacyLog: [] });
    const second = await hydrateTaskLogEntriesTolerant({ client: healthy, projectId: "stash", taskId: "B", legacyLog: [] });
    const firstAgain = await hydrateTaskLogEntriesTolerant({ client: failing, projectId: "stash", taskId: "A", legacyLog: [] });

    expect(first.degradation?.class).toBe("relation-absent");
    expect(second.degradation).toBeNull();
    expect(firstAgain.degradation?.class).toBe("relation-absent");
    expect(second.entries).not.toBe(first.entries);
  });

  it("a caller holding side entries never touches the database and can never degrade", async () => {
    const client = fakeLogClient([], reportedReadFailure());
    const result = await hydrateTaskLogEntriesTolerant({
      client,
      projectId: "stash",
      taskId: "STAS-412",
      legacyLog: [],
      sideEntries: SAMPLE_ROWS.map((row) => ({ timestamp: String(row.timestamp), action: String(row.action) })),
    });
    expect(result.degradation).toBeNull();
    expect(result.entries).toHaveLength(2);
  });
});