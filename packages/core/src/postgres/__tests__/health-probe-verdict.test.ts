/**
 * RUFU-1370: the PostgreSQL health probe's three outcomes are three states.
 *
 * FNXC:PostgresHealthProbeTriState 2026-12-06-11:35:
 * Measured 2026-12-05, `/api/health` answered `corruptionDetected: true` with
 * `… did not complete within its 3954ms stage budget (4030ms elapsed of a 5000ms
 * probe)` while a second board on the SAME database answered `status: "ok"` in the
 * same minute; again 2026-12-06T09:49:43Z with `anomalies: []` and a 4122 ms miss of
 * a 3556 ms stage budget. Nothing was corrupted — a stage on a loaded host ran out of
 * budget, and `corruptionDetected: errors.length > 0` could not tell that read from a
 * real inconsistency because both arrived in one string array.
 *
 * These tests pin the replacement contract without a database: a cancelled/stalled
 * stage produces a `miss` and NO finding, a real refusal still produces a finding, and
 * the store snapshot that the engine's `db-corruption-detected` alert reads keeps its
 * loud verdict for the second case only. The budget itself is deliberately untouched
 * (raising it moves the cliff and leaves the semantics wrong).
 */

import { describe, expect, it } from "vitest";
import type { AsyncDataLayer } from "../data-layer.js";
import { checkPostgresHealth } from "../postgres-health.js";
import { healthSessionStatementTimeoutMs } from "../health-probe-budget.js";
import { refreshDatabaseHealthAsyncImpl } from "../../task-store/task-store-helpers.js";
import type { TaskStore } from "../../store.js";

/**
 * Minimal `AsyncDataLayer` double: `checkPostgresHealth` performs exactly two reads —
 * the `ping()` round-trip and one `pg_stat_database` query — so each one is scripted.
 */
function fakeLayer(script: {
  pingError?: unknown;
  healthError?: unknown;
  healthRows?: Array<{ datallowconn: boolean }>;
} = {}): AsyncDataLayer {
  return {
    projectId: "proj-under-test",
    async ping() {
      if (script.pingError !== undefined) throw script.pingError;
    },
    healthDb: {
      async execute() {
        if (script.healthError !== undefined) throw script.healthError;
        return script.healthRows ?? [{ datallowconn: true }];
      },
    },
  } as unknown as AsyncDataLayer;
}

/** The driver error a health-session read carries when the server cancels it. */
function statementCancellation(): unknown {
  return Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
}

/**
 * The same cancellation with a server message that does not match the English
 * sentence. Classifying this proves the decision comes from the SQLSTATE the driver
 * reported, not from a substring of prose.
 */
function statementCancellationWithoutEnglishMessage(): unknown {
  return Object.assign(new Error("Abbruch: Statement-Timeout erreicht"), { code: "57014" });
}

function connectionRefusal(): unknown {
  return Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
}

/** A store double exposing only what `refreshDatabaseHealthAsyncImpl` touches. */
function fakeStore(layer: AsyncDataLayer): TaskStore {
  return { asyncLayer: layer } as unknown as TaskStore;
}

describe("checkPostgresHealth verdict (RUFU-1370)", () => {
  it("reports a clean probe as no findings and no miss", async () => {
    const verdict = await checkPostgresHealth(fakeLayer());

    expect(verdict).toEqual({ findings: [], miss: null });
  });

  it("reports a cancelled connectivity read as a miss with its own numbers, not a finding", async () => {
    const verdict = await checkPostgresHealth(fakeLayer({ pingError: statementCancellation() }));

    expect(verdict.findings).toEqual([]);
    expect(verdict.miss).toMatchObject({
      stage: "connectivity",
      reason: "probe-aborted",
      budgetMs: healthSessionStatementTimeoutMs(),
    });
    expect(verdict.miss?.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("classifies a cancellation by its SQLSTATE, not by the wording of its message", async () => {
    const verdict = await checkPostgresHealth(
      fakeLayer({ pingError: statementCancellationWithoutEnglishMessage() }),
    );

    expect(verdict.findings).toEqual([]);
    expect(verdict.miss?.reason).toBe("probe-aborted");
  });

  it("reports a cancelled server-health read as a miss on that stage, leaving connectivity measured", async () => {
    const verdict = await checkPostgresHealth(fakeLayer({ healthError: statementCancellation() }));

    expect(verdict.findings).toEqual([]);
    expect(verdict.miss).toMatchObject({ stage: "server-health", reason: "probe-aborted" });
  });

  it("keeps a refused connection a finding with no miss", async () => {
    const verdict = await checkPostgresHealth(fakeLayer({ pingError: connectionRefusal() }));

    expect(verdict.miss).toBeNull();
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.findings[0]).toContain("unreachable");
  });

  it("keeps a database that is not accepting connections a finding", async () => {
    const verdict = await checkPostgresHealth(fakeLayer({ healthRows: [{ datallowconn: false }] }));

    expect(verdict.miss).toBeNull();
    expect(verdict.findings).toEqual([
      "PostgreSQL database is not accepting connections (datallowconn = false)",
    ]);
  });
});

describe("TaskStore health snapshot keeps a miss out of the corruption verdict (RUFU-1370)", () => {
  it("publishes three distinct states for clean, corrupt, and not-measured", async () => {
    const clean = await refreshDatabaseHealthAsyncImpl(fakeStore(fakeLayer()));
    const corrupt = await refreshDatabaseHealthAsyncImpl(fakeStore(fakeLayer({ pingError: connectionRefusal() })));
    const notMeasured = await refreshDatabaseHealthAsyncImpl(
      fakeStore(fakeLayer({ healthError: statementCancellation() })),
    );

    // 1. Corruption stays loud.
    expect(corrupt).toMatchObject({ healthy: false, corruptionDetected: true, probeMiss: null });
    expect(corrupt.corruptionErrors.length).toBeGreaterThan(0);

    // 2. Clean is clean.
    expect(clean).toMatchObject({ healthy: true, corruptionDetected: false, corruptionErrors: [], probeMiss: null });

    // 3. A miss claims neither: no corruption verdict, no negative finding, numbers present.
    expect(notMeasured).toMatchObject({
      healthy: true,
      corruptionDetected: false,
      corruptionErrors: [],
      probeMiss: { stage: "server-health", reason: "probe-aborted" },
    });
    expect(typeof notMeasured.probeMiss?.elapsedMs).toBe("number");
    expect(typeof notMeasured.probeMiss?.budgetMs).toBe("number");

    // The invariant, stated as three states rather than three assertions: no two of
    // these outcomes may share the (healthy, corruptionDetected, probeMiss) triple,
    // which is what lets any consumer tell them apart without reading prose.
    const state = (snapshot: typeof clean) =>
      JSON.stringify([snapshot.healthy, snapshot.corruptionDetected, snapshot.probeMiss]);
    expect(new Set([state(clean), state(corrupt), state(notMeasured)]).size).toBe(3);
  });
});
