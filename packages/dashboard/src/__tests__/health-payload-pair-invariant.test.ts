/**
 * RUFU-301: `/api/health` may never publish "no corruption" about a check that
 * produced blocking evidence — and RUFU-1370: it may never publish CORRUPTION about
 * a check that produced no evidence at all.
 *
 * FNXC:TaskIdIntegrityCanary 2026-09-26-02:13 (RUFU-301):
 * The canary's blindness lived at the publication seam: `corruptionDetected:
 * false` was forwarded unchanged even when the same payload carried a blocking
 * error and `taskIdIntegrity.status: "error"`, so every boolean consumer read a
 * completed-clean verdict out of a measurement that never finished. These tests
 * pin the gate itself — including a deliberately contradictory upstream input —
 * and keep the anomaly case's pre-existing contract (the anomaly banner owns that
 * state, the generic corruption canary stays false) visible rather than accidental.
 *
 * FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
 * RUFU-301's one-arm gate then failed in the other direction: it folded "the stage
 * never finished" into the same fail-closed `true` as "the backend is down", so a
 * 566 ms overshoot of a task-ID budget published CORRUPTION over a database with
 * zero anomalies (measured 2026-12-05 and 2026-12-06T09:49:43Z). The gate now
 * decides three ways — measured corruption → true, an explicit `probeMiss` → false,
 * any other integrity error → true — and the three states must stay distinguishable
 * at this seam, which is where they are published.
 */

import { describe, expect, expectTypeOf, it } from "vitest";
import type { HealthProbeMiss } from "@fusion/core";
import { buildHealthPayload } from "../server.js";
import type {
  DashboardDatabaseHealth,
  DashboardTaskIdIntegrityHealth,
} from "../dashboard-postgres-health.js";

const CHECKED_AT = new Date("2026-09-26T02:13:00.000Z");

function database(overrides: Partial<DashboardDatabaseHealth> = {}): DashboardDatabaseHealth {
  return {
    healthy: true,
    corruptionDetected: false,
    corruptionErrors: [],
    probeMiss: null,
    lastCheckedAt: CHECKED_AT,
    ...overrides,
  };
}

/** The evidence a missed stage carries: which stage, how long, against what budget. */
const BUDGET_MISS: HealthProbeMiss = {
  stage: "task-id-integrity",
  reason: "stage-budget",
  elapsedMs: 4122,
  budgetMs: 3556,
  probeBudgetMs: 5000,
};

const MISS_SENTENCE =
  "PostgreSQL task-ID integrity probe did not complete within its 3556ms stage budget (4122ms elapsed of a 5000ms probe)";

const CLEAN_INTEGRITY: DashboardTaskIdIntegrityHealth = {
  status: "ok",
  checkedAt: CHECKED_AT.toISOString(),
  anomalies: [],
};

function errorIntegrity(
  failure: "unconfigured" | "unreachable" | "incomplete",
  error: string,
): DashboardTaskIdIntegrityHealth {
  return { status: "error", checkedAt: CHECKED_AT.toISOString(), anomalies: [], error, failure };
}

function payload(
  databaseHealth: DashboardDatabaseHealth,
  integrity: DashboardTaskIdIntegrityHealth,
) {
  return buildHealthPayload({
    database: databaseHealth,
    taskIdIntegrityReport: integrity,
    cliPackageVersion: "0.0.0-test",
    enginePresence: { available: true, reason: "in-process" },
  });
}

describe("buildHealthPayload pair invariant", () => {
  it("publishes false only for a completed clean measurement", () => {
    const result = payload(database(), CLEAN_INTEGRITY);

    expect(result.database.corruptionDetected).toBe(false);
    expect(result.database.corruptionErrors).toEqual([]);
    expect(result.taskIdIntegrity.status).toBe("ok");
    expect(result.status).toBe("ok");
  });

  it("never publishes a blocking error alongside a false-clean canary", () => {
    const cases: Array<{ name: string; database: DashboardDatabaseHealth; integrity: DashboardTaskIdIntegrityHealth }> = [
      {
        name: "integrity stage stopped but published no miss evidence",
        database: database({
          healthy: false,
          corruptionDetected: false,
          corruptionErrors: [MISS_SENTENCE],
        }),
        integrity: errorIntegrity("incomplete", MISS_SENTENCE),
      },
      {
        name: "integrity errored with no miss record while the database object claims clean",
        database: database(),
        integrity: errorIntegrity("incomplete", MISS_SENTENCE),
      },
      {
        name: "no layer configured",
        database: database({
          healthy: false,
          corruptionDetected: false,
          corruptionErrors: ["PostgreSQL health layer unavailable"],
        }),
        integrity: errorIntegrity("unconfigured", "PostgreSQL health layer unavailable"),
      },
      {
        name: "server unreachable",
        database: database({
          healthy: false,
          corruptionDetected: false,
          corruptionErrors: ["PostgreSQL health check failed: connect ECONNREFUSED 127.0.0.1:5432"],
        }),
        integrity: errorIntegrity("unreachable", "PostgreSQL health check failed: connect ECONNREFUSED"),
      },
      {
        name: "upstream builder drift: errors present but the boolean says clean",
        database: database({ corruptionErrors: ["corruptionDetails: duplicate task id FN-1"] }),
        integrity: CLEAN_INTEGRITY,
      },
    ];

    for (const testCase of cases) {
      const result = payload(testCase.database, testCase.integrity);

      expect(result.database.corruptionDetected, testCase.name).toBe(true);
      expect(result.status, testCase.name).toBe("degraded");
    }
  });

  /*
  FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
  The state this card exists for. A stage that could not be measured publishes
  `corruptionDetected: false` beside its own numeric record — the exact payload that
  reported `corruptionDetected: true` on 2026-12-05 with zero anomalies — and stays
  `degraded`, so the miss is never presented as a healthy board either.
  */
  it("publishes a missed probe stage as not-measured, not as corruption", () => {
    const result = payload(
      database({ probeMiss: BUDGET_MISS }),
      errorIntegrity("incomplete", MISS_SENTENCE),
    );

    expect(result.database.corruptionDetected).toBe(false);
    expect(result.database.corruptionErrors).toEqual([]);
    expect(result.database.probeMiss).toEqual(BUDGET_MISS);
    // The numbers survive onto the wire as numbers, not only inside the sentence.
    expect(result.database.probeMiss).toMatchObject({ elapsedMs: 4122, budgetMs: 3556, probeBudgetMs: 5000 });
    expect(result.taskIdIntegrity).toMatchObject({ status: "error", failure: "incomplete" });
    expect(result.status).toBe("degraded");
  });

  it("lets a measured finding outrank a miss, so absence of evidence never erases evidence", () => {
    // A probe that found corruption AND had a stage stall must stay loud: the miss
    // explains what is unknown, it cannot cancel what was measured.
    const result = payload(
      database({ corruptionDetected: true, corruptionErrors: ["corruptionDetails: duplicate task id FN-1"], probeMiss: BUDGET_MISS }),
      errorIntegrity("incomplete", MISS_SENTENCE),
    );

    expect(result.database.corruptionDetected).toBe(true);
    expect(result.status).toBe("degraded");
  });

  it("publishes clean, corrupt, and not-measured as three distinct states", () => {
    const clean = payload(database(), CLEAN_INTEGRITY);
    const corrupt = payload(
      database({ healthy: false, corruptionDetected: true, corruptionErrors: ["PostgreSQL backend unreachable"] }),
      errorIntegrity("unreachable", "PostgreSQL backend unreachable"),
    );
    const notMeasured = payload(
      database({ probeMiss: BUDGET_MISS }),
      errorIntegrity("incomplete", MISS_SENTENCE),
    );

    // No two outcomes may share the published triple that a consumer reads.
    const published = (payloadValue: typeof clean) =>
      JSON.stringify([payloadValue.database.corruptionDetected, payloadValue.database.probeMiss, payloadValue.taskIdIntegrity.status]);
    expect(new Set([published(clean), published(corrupt), published(notMeasured)]).size).toBe(3);

    expect(clean.status).toBe("ok");
    expect(corrupt.status).toBe("degraded");
    expect(notMeasured.status).toBe("degraded");
    // Corrupt and not-measured both degrade, so the fields — not `status` — are what
    // tell them apart. That is the invariant this card was filed for.
    expect(corrupt.database.corruptionDetected).toBe(true);
    expect(notMeasured.database.corruptionDetected).toBe(false);
    expect(clean.database.probeMiss).toBeNull();
    expect(notMeasured.database.probeMiss).not.toBeNull();
  });

  it("keeps a measured anomaly on the integrity banner without flipping the generic canary", () => {
    // Pre-existing contract, made explicit: `corruptionDetected` reports storage
    // corruption evidence, while a measured ID-allocator anomaly is carried by
    // `taskIdIntegrity.status` and its own banner/recommended action.
    const result = payload(database(), {
      status: "anomaly",
      checkedAt: CHECKED_AT.toISOString(),
      anomalies: [{ kind: "duplicate_active_id", prefix: "FN", affectedIds: ["FN-1"], details: "duplicate" }],
    });

    expect(result.taskIdIntegrity.status).toBe("anomaly");
    expect(result.status).toBe("degraded");
    expect(result.taskIdIntegrity.recommendedAction).toContain("Pause task delegation");
  });

  /*
  FNXC:TaskPrefixCorpusCoherence 2026-12-06-13:10 (RUFU-582):
  The recommended action is the operator's only instruction on the banner, and one sentence for two fault
  classes instructed the wrong repair for one of them: "pause task delegation and run the allocator audit"
  over a contradicted project prefix asks for a halt and an audit when the ids are intact and the fix is one
  settings field. The two directions are now distinguishable, and an allocator-class anomaly alongside one
  still yields the emergency sentence -- understating that class is the failure this file already guards.
  */
  it("recommends correcting the project setting for a contradicted declared prefix, with no pause", () => {
    const result = payload(database(), {
      status: "anomaly",
      checkedAt: CHECKED_AT.toISOString(),
      anomalies: [
        { kind: "declared_prefix_conflicts_with_corpus", prefix: "RUFU", affectedIds: ["SANE-576"], details: "own cards use SANE" },
      ],
    });

    expect(result.taskIdIntegrity.recommendedAction).toContain("settings");
    expect(result.taskIdIntegrity.recommendedAction).not.toContain("Pause task delegation");
    expect(result.taskIdIntegrity.recommendedAction).not.toContain("allocator audit before");
  });

  it("keeps the allocator emergency sentence when an allocator-class anomaly is present alongside one", () => {
    const result = payload(database(), {
      status: "anomaly",
      checkedAt: CHECKED_AT.toISOString(),
      anomalies: [
        { kind: "declared_prefix_conflicts_with_corpus", prefix: "RUFU", affectedIds: ["SANE-576"], details: "own cards use SANE" },
        { kind: "duplicate_active_id", prefix: "FN", affectedIds: ["FN-1"], details: "duplicate" },
      ],
    });

    expect(result.taskIdIntegrity.recommendedAction).toContain("Pause task delegation");
  });

  it("names the evidence class it has in the recommended action", () => {
    const action = (failure: "unconfigured" | "unreachable" | "incomplete") =>
      payload(
        database({ healthy: false, corruptionErrors: [`stage ${failure} failed`] }),
        errorIntegrity(failure, `stage ${failure} failed`),
      ).taskIdIntegrity.recommendedAction;

    expect(action("unreachable")).toContain("Restore PostgreSQL connectivity");
    expect(action("unconfigured")).toContain("database configuration");
    // The measured wedge case must NOT send the operator to restore connectivity.
    const incomplete = action("incomplete");
    expect(incomplete).toContain("did not finish");
    expect(incomplete).not.toContain("Restore PostgreSQL connectivity");
  });

  it("carries the fields that let the UI tell unmeasured apart from clean and corrupt", () => {
    // RUFU-301 acceptance: three states must be distinguishable even though the
    // canary boolean only has two values. Measured-clean and unmeasured share
    // `status: "degraded"`-free or degraded wording, so the machine-readable pair
    // (`status` + `failure`) is what the banner keys on.
    //
    // FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370): the unmeasured
    // fixture now carries the shape the producer actually publishes — a `probeMiss`
    // record, no corruption sentence in `corruptionErrors`, and `healthy` un-flipped.
    const clean = payload(database(), CLEAN_INTEGRITY);
    const unmeasured = payload(
      database({ probeMiss: BUDGET_MISS }),
      errorIntegrity("incomplete", MISS_SENTENCE),
    );
    const corrupt = payload(database(), {
      status: "anomaly",
      checkedAt: CHECKED_AT.toISOString(),
      anomalies: [{ kind: "duplicate_active_id", prefix: "FN", affectedIds: ["FN-1"], details: "duplicate" }],
    });

    expect(clean.taskIdIntegrity).not.toHaveProperty("failure");
    expect(clean.taskIdIntegrity.status).toBe("ok");
    expect(clean.database.probeMiss).toBeNull();
    expect(unmeasured.taskIdIntegrity).toMatchObject({ status: "error", failure: "incomplete" });
    expect(unmeasured.database.probeMiss).not.toBeNull();
    expect(corrupt.taskIdIntegrity.status).toBe("anomaly");
    expect(corrupt.taskIdIntegrity).not.toHaveProperty("failure");
  });

  it("keeps the published canary a non-nullable boolean so unmeasured cannot read as clean", () => {
    /*
    FNXC:TaskIdIntegrityCanary 2026-09-26-02:14 (RUFU-301):
    The tri-state option (`corruptionDetected: null`) was rejected deliberately:
    every consumer truthiness-checks a corruption canary, so `null` would read as
    falsy-clean and relocate the blindness instead of removing it. Compile-time
    pin — a nullable wire field fails typecheck, not this test body.

    FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
    That rejection still holds, and it is why RUFU-1370 does not widen this field.
    The third state gets its OWN field (`probeMiss`), so `if (corruptionDetected)`
    consumers keep working while a careful reader can still tell "verified clean"
    from "not measured".
    */
    const published = payload(database(), CLEAN_INTEGRITY);

    expectTypeOf(published.database.corruptionDetected).toEqualTypeOf<boolean>();
    expectTypeOf<DashboardDatabaseHealth["corruptionDetected"]>().toEqualTypeOf<boolean>();
    expect(typeof published.database.corruptionDetected).toBe("boolean");
  });

  it("publishes only the measured database fields and cannot carry isRunning", () => {
    /*
    FNXC:PostgresHealth 2026-10-15-13:28 (RUFU-302):
    The published shape used to be `ReturnType<TaskStore["getDatabaseHealth"]>`, so
    the store snapshot's transient `isRunning` probe-in-progress flag rode into an
    operator-facing API and was misread (RUFU-301) as proof the database was dead.
    `isRunning` is now absent from the shape entirely, so the guard is a `keyof`
    closure, not a `.not.toHaveProperty("isRunning")` over one literal — that would
    pin a single removed member while the open-derivation leak stayed open. Adding
    any store member to `DashboardDatabaseHealth` fails typecheck here; the
    runtime assertion is the belt-and-suspenders over the served payload.

    FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
    `probeMiss` is the one member this card added, and it is a measurement record
    (stage, elapsed, budget) rather than store bookkeeping — which is what keeps it
    inside the closed set RUFU-302 enumerated instead of reopening that leak.
    */
    const published = payload(database(), CLEAN_INTEGRITY);

    expectTypeOf<keyof DashboardDatabaseHealth>().toEqualTypeOf<
      "healthy" | "corruptionDetected" | "corruptionErrors" | "probeMiss" | "lastCheckedAt"
    >();
    expect(published.database).not.toHaveProperty("isRunning");
    expect(Object.keys(published.database).sort()).toEqual([
      "corruptionDetected",
      "corruptionErrors",
      "healthy",
      "lastCheckedAt",
      "probeMiss",
    ]);
  });
});
