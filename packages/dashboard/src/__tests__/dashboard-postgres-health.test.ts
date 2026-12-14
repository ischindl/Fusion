import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AsyncDataLayer, TaskStore } from "@fusion/core";

const healthMocks = vi.hoisted(() => ({
  checkPostgresHealth: vi.fn(),
  detectTaskIdIntegrityAnomaliesAsync: vi.fn(),
  getSqliteMigrationState: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  checkPostgresHealth: healthMocks.checkPostgresHealth,
  detectTaskIdIntegrityAnomaliesAsync: healthMocks.detectTaskIdIntegrityAnomaliesAsync,
  getSqliteMigrationState: healthMocks.getSqliteMigrationState,
}));

import {
  evaluateDashboardPostgresHealth,
  resolveDashboardPostgresLayer,
} from "../dashboard-postgres-health.js";

/*
FNXC:PostgresHealth 2026-07-14-23:45:
Dashboard health must derive the live PostgreSQL layer from TaskStore, fail closed when that layer is unavailable, and surface task-ID detector failures instead of converting them into an "ok" report.
*/
describe("evaluateDashboardPostgresHealth", () => {
  const layer = { db: {}, healthDb: {} } as AsyncDataLayer;

  /**
   * The published sentence for an unfinished measurement. RUFU-1370: a stage may
   * name itself exactly ONCE in it — production read
   * `PostgreSQL task-ID integrity probe PostgreSQL task-ID integrity probe did not
   * complete …` because the stage-runner and its call site each prepended the label.
   */
  function publishedError(
    result: Awaited<ReturnType<typeof evaluateDashboardPostgresHealth>>,
  ): string {
    const integrity = result.taskIdIntegrity;
    if (integrity.status !== "error") {
      throw new Error(`expected an error verdict from this probe, got status "${integrity.status}"`);
    }
    return integrity.error;
  }

  function labelCount(sentence: string, label: string): number {
    return sentence.split(label).length - 1;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    healthMocks.checkPostgresHealth.mockResolvedValue({ findings: [], miss: null });
    healthMocks.detectTaskIdIntegrityAnomaliesAsync.mockResolvedValue({
      status: "ok",
      checkedAt: "2026-07-14T23:45:00.000Z",
      anomalies: [],
    });
    healthMocks.getSqliteMigrationState.mockResolvedValue(null);
  });

  it("derives and probes the PostgreSQL layer owned by TaskStore", async () => {
    const store = { getAsyncLayer: () => layer } as TaskStore;

    const result = await evaluateDashboardPostgresHealth(store);

    expect(healthMocks.checkPostgresHealth).toHaveBeenCalledWith(layer);
    expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).toHaveBeenCalledWith(layer.healthDb, { projectId: undefined, declaredTaskPrefix: undefined });
    expect(result.database.healthy).toBe(true);
    expect(result.taskIdIntegrity.status).toBe("ok");
  });

  /*
  FNXC:PostgresHealth 2026-10-15-13:28 (RUFU-302):
  The healthy producer must publish ONLY the measured fields. `isRunning` used to
  be a hardcoded `false` here (a store snapshot member that leaked through the
  old `ReturnType<TaskStore["getDatabaseHealth"]>` derivation) and was read as
  DB-liveness proof it never was. Pin the closed key set so neither that flag nor
  any future store member can reappear on the produced health object.

  FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
  `probeMiss` joins the closed set: it is a measurement record (which stage
  produced no verdict, with its numbers), published on every payload — `null` when
  nothing missed — so the key set stays stable and absent never has to be interpreted.
  */
  it("produces only the measured database fields from the healthy path (no isRunning)", async () => {
    const store = { getAsyncLayer: () => layer } as TaskStore;

    const result = await evaluateDashboardPostgresHealth(store);

    expect(result.database).not.toHaveProperty("isRunning");
    expect(result.database.probeMiss).toBeNull();
    expect(Object.keys(result.database).sort()).toEqual([
      "corruptionDetected",
      "corruptionErrors",
      "healthy",
      "lastCheckedAt",
      "probeMiss",
    ]);
  });

  it("prefers the engine project context for task-ID integrity partitioning", async () => {
    const boundLayer = { ...layer, projectId: "layer-project" } as AsyncDataLayer;
    const store = { getAsyncLayer: () => boundLayer } as TaskStore;

    await evaluateDashboardPostgresHealth(store, undefined, { projectId: " daemon-project " });

    expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).toHaveBeenCalledWith(boundLayer.healthDb, {
      projectId: "daemon-project",
      declaredTaskPrefix: undefined,
    });
  });

  it("uses the bound data-layer partition when engine context is absent", async () => {
    const boundLayer = { ...layer, projectId: "layer-project" } as AsyncDataLayer;
    const store = { getAsyncLayer: () => boundLayer } as TaskStore;

    await evaluateDashboardPostgresHealth(store);

    expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).toHaveBeenCalledWith(boundLayer.healthDb, {
      projectId: "layer-project",
      declaredTaskPrefix: undefined,
    });
  });

  /*
  FNXC:TaskPrefixCorpusCoherence 2026-12-06-13:10 (RUFU-582):
  Threading the DECLARED prefix into the detector is the only thing that lets it report
  `declared_prefix_conflicts_with_corpus` at all, so the seam that reads the setting is worth pinning on its
  own. The three cases below are the three answers the detector can be handed, and the third is the one that
  must not be silently upgraded into a declaration: `saneca` never chose `RUFU` per-project, it INHERITED it,
  so a read that only saw project-scoped settings would have called that project undeclared and reported
  nothing about the exact fault this exists to catch.
  */
  it("passes the project's effective declared prefix to the detector", async () => {
    const store = {
      getAsyncLayer: () => layer,
      getSettings: async () => ({ taskPrefix: "RUFU" }),
    } as unknown as TaskStore;

    await evaluateDashboardPostgresHealth(store);

    expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).toHaveBeenCalledWith(layer.healthDb, {
      projectId: undefined,
      declaredTaskPrefix: "RUFU",
    });
  });

  it("normalizes a stored prefix of any case, and treats a blank one as 'not declared'", async () => {
    for (const [stored, expected] of [[" sane ", "SANE"], ["   ", undefined], ["", undefined], [undefined, undefined]] as const) {
      healthMocks.detectTaskIdIntegrityAnomaliesAsync.mockClear();
      const store = {
        getAsyncLayer: () => layer,
        getSettings: async () => ({ taskPrefix: stored }),
      } as unknown as TaskStore;

      await evaluateDashboardPostgresHealth(store);

      expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).toHaveBeenCalledWith(layer.healthDb, {
        projectId: undefined,
        declaredTaskPrefix: expected,
      });
    }
  });

  it("a settings read that fails still measures the four pre-existing checks instead of dropping the stage", async () => {
    const store = {
      getAsyncLayer: () => layer,
      getSettings: async () => { throw new Error("settings unreadable"); },
    } as unknown as TaskStore;

    const result = await evaluateDashboardPostgresHealth(store);

    expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).toHaveBeenCalledWith(layer.healthDb, {
      projectId: undefined,
      declaredTaskPrefix: undefined,
    });
    expect(result.taskIdIntegrity.status).toBe("ok");
  });

  it("a malformed stored prefix is not a declaration the detector should try to contradict", async () => {
    // `normalizeTaskPrefix` refuses rather than repairs, so `SANE-BOARD` never reaches the detector as a
    // repaired `SANE`. Passing it through would manufacture a contradiction out of a typo.
    const store = {
      getAsyncLayer: () => layer,
      getSettings: async () => ({ taskPrefix: "SANE-BOARD" }),
    } as unknown as TaskStore;

    await evaluateDashboardPostgresHealth(store);

    expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).toHaveBeenCalledWith(layer.healthDb, {
      projectId: undefined,
      declaredTaskPrefix: undefined,
    });
  });

  it("surfaces durable failed and running cutovers without an age threshold", async () => {
    const store = { getAsyncLayer: () => layer, getRootDir: () => "/repo" } as TaskStore;
    for (const status of ["failed", "running"] as const) {
      healthMocks.getSqliteMigrationState.mockResolvedValueOnce({
        migrationKey: "project:/repo",
        projectId: null,
        status,
        lastError: status === "failed" ? "copy failed" : null,
        updatedAt: "2000-01-01T00:00:00.000Z",
      });
      const result = await evaluateDashboardPostgresHealth(store);
      expect(result.migration).toMatchObject({ active: false, durableStatus: status, phase: status });
      expect(result.migration?.label).toBeTruthy();
    }
  });

  it("uses the typed bound project id before the root-directory fallback", async () => {
    const store = { getAsyncLayer: () => layer, getRootDir: () => "/repo" } as TaskStore;
    healthMocks.getSqliteMigrationState.mockResolvedValue({
      migrationKey: "project:daemon-project",
      projectId: "daemon-project",
      status: "failed",
      lastError: "copy failed",
      updatedAt: "2000-01-01T00:00:00.000Z",
    });

    const result = await evaluateDashboardPostgresHealth(store, undefined, {
      projectId: "daemon-project",
    });

    expect(healthMocks.getSqliteMigrationState).toHaveBeenCalledWith(layer.db, "project:daemon-project");
    expect(result.migration).toMatchObject({ migrationKey: "project:daemon-project", durableStatus: "failed" });
  });

  it("omits migration chrome for a complete marker", async () => {
    const store = { getAsyncLayer: () => layer, getRootDir: () => "/repo" } as TaskStore;
    healthMocks.getSqliteMigrationState.mockResolvedValue({
      migrationKey: "project:/repo", projectId: null, status: "complete", lastError: null, updatedAt: new Date(),
    });
    expect((await evaluateDashboardPostgresHealth(store)).migration).toBeUndefined();
  });

  it("uses an explicit integration layer for health and compaction without consulting TaskStore", () => {
    const getAsyncLayer = vi.fn(() => null);
    const store = { getAsyncLayer } as unknown as TaskStore;

    expect(resolveDashboardPostgresLayer(store, layer)).toBe(layer);
    expect(getAsyncLayer).not.toHaveBeenCalled();
  });

  it("fails closed when no PostgreSQL layer is available", async () => {
    const store = { getAsyncLayer: () => null } as TaskStore;

    const result = await evaluateDashboardPostgresHealth(store);

    expect(healthMocks.checkPostgresHealth).not.toHaveBeenCalled();
    expect(result.database).toMatchObject({
      healthy: false,
      // FNXC:TaskIdIntegrityCanary 2026-09-26-02:08 (RUFU-301): a probe that could
      // not run at all is a blocking condition, not a clean canary, so it stays loud.
      corruptionDetected: true,
      corruptionErrors: ["PostgreSQL health layer unavailable"],
      // RUFU-1370: this is not a missed measurement — there was no stage to miss —
      // so it owns no miss record.
      probeMiss: null,
    });
    expect(result.taskIdIntegrity).toMatchObject({
      status: "error",
      error: "PostgreSQL health layer unavailable",
      // The evidence class rides the measurement it describes, which is what the
      // banner and the recommended action read.
      failure: "unconfigured",
    });
    // RUFU-302: the failed producer publishes the same closed key set — no isRunning.
    expect(result.database).not.toHaveProperty("isRunning");
    expect(Object.keys(result.database).sort()).toEqual([
      "corruptionDetected",
      "corruptionErrors",
      "healthy",
      "lastCheckedAt",
      "probeMiss",
    ]);
  });

  /*
  FNXC:TaskIdIntegrityCanary 2026-09-26-04:35 (RUFU-301):
  Code-review P0. `checkPostgresHealth` never rejects for a dead backend: it
  RESOLVES a non-empty verdict list naming the connection failure, and its contract
  obliges the caller to surface the DB-corruption banner on a non-empty list. That
  list used to be discarded (`.then(() => null)`), so a downed PostgreSQL fell
  through into the integrity stage and was published as `failure: "incomplete"` —
  "PostgreSQL answered, … rather than assuming the database is down" — with the
  ECONNREFUSED evidence nowhere and the generic banner suppressed. Assert the real
  seam: the resolved verdict decides the class, the original sentence survives
  verbatim in `corruptionErrors`, and the integrity detector is never reached.
  */
  it("classifies a resolved unreachable verdict as a connectivity failure, not an unfinished measurement", async () => {
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.checkPostgresHealth.mockResolvedValue({
      findings: ["PostgreSQL backend unreachable: connect ECONNREFUSED 127.0.0.1:5432"],
      miss: null,
    });

    const result = await evaluateDashboardPostgresHealth(store);

    expect(result.taskIdIntegrity).toMatchObject({
      status: "error",
      failure: "unreachable",
      error: "PostgreSQL backend unreachable: connect ECONNREFUSED 127.0.0.1:5432",
    });
    expect(result.database).toMatchObject({
      healthy: false,
      // Pair invariant: a measured blocking finding never travels with a
      // clean-canary claim. This is the loud path and it stays loud.
      corruptionDetected: true,
      corruptionErrors: ["PostgreSQL backend unreachable: connect ECONNREFUSED 127.0.0.1:5432"],
      probeMiss: null,
    });
    // Connectivity failed, so the integrity stage must not pretend to have run.
    expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).not.toHaveBeenCalled();
  });

  it("classifies a reachable server that refuses the database as unreachable", async () => {
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.checkPostgresHealth.mockResolvedValue({
      findings: ["PostgreSQL database is not accepting connections (datallowconn = false)"],
      miss: null,
    });

    const result = await evaluateDashboardPostgresHealth(store);

    expect(result.taskIdIntegrity).toMatchObject({ status: "error", failure: "unreachable" });
    expect(result.database.corruptionDetected).toBe(true);
    expect(result.database.corruptionErrors).toEqual([
      "PostgreSQL database is not accepting connections (datallowconn = false)",
    ]);
    expect(healthMocks.detectTaskIdIntegrityAnomaliesAsync).not.toHaveBeenCalled();
  });

  /*
  FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
  RUFU-301 is kept where it was right — an expired connectivity deadline is NOT
  reported as "the server is down" — and corrected where it was wrong: the stall no
  longer borrows the corruption boolean. The numbers (elapsed against the stage
  budget, inside the probe budget) are published, because 2026-12-05's operator had
  to read a sentence to get them.
  */
  it("reports a stalled connectivity stage as not-measured, never as corruption", async () => {
    vi.useFakeTimers();
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.checkPostgresHealth.mockImplementation(() => new Promise(() => {}));

    const pending = evaluateDashboardPostgresHealth(store, undefined, { probeTimeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;

    // No corruption was measured, so the corruption banner list stays empty.
    expect(result.database.corruptionErrors).toEqual([]);
    expect(result.database).toMatchObject({
      healthy: true,
      corruptionDetected: false,
      probeMiss: { stage: "connectivity", reason: "stage-budget", budgetMs: 25, probeBudgetMs: 25 },
    });
    expect(result.database.probeMiss?.elapsedMs).toBeGreaterThanOrEqual(25);
    expect(result.taskIdIntegrity).toMatchObject({ status: "error", failure: "incomplete" });
    const error = publishedError(result);
    expect(error).toContain("did not complete within its 25ms stage budget");
    expect(labelCount(error, "PostgreSQL health probe")).toBe(1);
    vi.useRealTimers();
  });

  it("reports a timed-out task-ID integrity probe as not-measured, never as corruption", async () => {
    vi.useFakeTimers();
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.detectTaskIdIntegrityAnomaliesAsync.mockImplementation(() => new Promise(() => {}));

    const pending = evaluateDashboardPostgresHealth(store, undefined, { probeTimeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;

    expect(result.database).toMatchObject({
      healthy: true,
      corruptionDetected: false,
      corruptionErrors: [],
      probeMiss: { stage: "task-id-integrity", reason: "stage-budget", budgetMs: 25, probeBudgetMs: 25 },
    });
    expect(result.database.probeMiss?.elapsedMs).toBeGreaterThanOrEqual(25);
    expect(result.taskIdIntegrity).toMatchObject({ status: "error", failure: "incomplete" });
    // The composed sentence names the stage exactly once (the duplicated-prefix fix).
    const error = publishedError(result);
    expect(error).toContain("did not complete within its 25ms stage budget");
    expect(labelCount(error, "PostgreSQL task-ID integrity probe")).toBe(1);
    vi.useRealTimers();
  });

  /*
  FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
  The measured shape was a stage that finished just LATE (4030 ms of a 5000 ms probe,
  4122 ms of a 3556 ms stage budget), not one that never finished: the client gave up
  while PostgreSQL kept executing. A late answer is still no answer, so the verdict is
  the third state — and the eventual value must not overwrite it.
  */
  it("reports a probe that settles after its stage budget as not-measured", async () => {
    vi.useFakeTimers();
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.detectTaskIdIntegrityAnomaliesAsync.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve({ status: "ok", checkedAt: "2026-12-06T09:49:43.000Z", anomalies: [] }), 40);
    }));

    const pending = evaluateDashboardPostgresHealth(store, undefined, { probeTimeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;

    expect(result.database).toMatchObject({
      healthy: true,
      corruptionDetected: false,
      corruptionErrors: [],
      probeMiss: { stage: "task-id-integrity", reason: "stage-budget", budgetMs: 25 },
    });
    expect(result.taskIdIntegrity).toMatchObject({ status: "error", failure: "incomplete", anomalies: [] });
    // The late "ok" answer never reaches the payload: it cannot retroactively claim clean.
    await vi.advanceTimersByTimeAsync(40);
    expect(result.taskIdIntegrity.status).toBe("error");
    vi.useRealTimers();
  });

  it("keeps a timed-out migration probe advisory", async () => {
    vi.useFakeTimers();
    const store = { getAsyncLayer: () => layer, getRootDir: () => "/repo" } as TaskStore;
    healthMocks.getSqliteMigrationState.mockImplementation(() => new Promise(() => {}));

    const pending = evaluateDashboardPostgresHealth(store, undefined, { probeTimeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;

    expect(result.database.healthy).toBe(true);
    expect(result.database.probeMiss).toBeNull();
    expect(result.taskIdIntegrity.status).toBe("ok");
    expect(result.migration).toBeUndefined();
    vi.useRealTimers();
  });

  it("keeps a slow probe that finishes within its shared budget healthy", async () => {
    vi.useFakeTimers();
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.checkPostgresHealth.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve({ findings: [], miss: null }), 10);
    }));

    const pending = evaluateDashboardPostgresHealth(store, undefined, { probeTimeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;

    expect(result.database.healthy).toBe(true);
    expect(result.taskIdIntegrity.status).toBe("ok");
    vi.useRealTimers();
  });

  it("applies the default deadline when no context is supplied", async () => {
    vi.useFakeTimers();
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.checkPostgresHealth.mockImplementation(() => new Promise(() => {}));

    const pending = evaluateDashboardPostgresHealth(store);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(result.database).toMatchObject({
      healthy: true,
      corruptionDetected: false,
      corruptionErrors: [],
      probeMiss: { stage: "connectivity", reason: "stage-budget", budgetMs: 5_000, probeBudgetMs: 5_000 },
    });
    expect(result.taskIdIntegrity).toMatchObject({ status: "error", failure: "incomplete" });
    const error = publishedError(result);
    expect(error).toContain("did not complete within its 5000ms stage budget");
    expect(labelCount(error, "PostgreSQL health probe")).toBe(1);
    vi.useRealTimers();
  });

  /*
  FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
  A probe double that REJECTS is the other half of "could not complete": the read
  died rather than the clock running out. It is still not a corruption finding — the
  stage records what it learned (elapsed time against the budget in force) and claims
  nothing about the data.
  */
  it("reports a task-ID integrity probe that rejects as not-measured, never as corruption", async () => {
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.detectTaskIdIntegrityAnomaliesAsync.mockRejectedValue(new Error("integrity query timed out"));

    const result = await evaluateDashboardPostgresHealth(store);

    expect(result.database).toMatchObject({
      healthy: true,
      corruptionDetected: false,
      corruptionErrors: [],
      probeMiss: { stage: "task-id-integrity", reason: "probe-aborted", probeBudgetMs: 5_000 },
    });
    expect(typeof result.database.probeMiss?.elapsedMs).toBe("number");
    expect(typeof result.database.probeMiss?.budgetMs).toBe("number");
    expect(result.taskIdIntegrity).toMatchObject({
      status: "error",
      failure: "incomplete",
      error: expect.stringContaining("integrity query timed out"),
    });
    const error = publishedError(result);
    expect(labelCount(error, "PostgreSQL task-ID integrity probe")).toBe(1);
  });

  /*
  FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
  The loud class reached through a THROWN error, kept explicit so the third state
  cannot quietly swallow it: a driver that reports the connection itself failed owns
  the corruption banner exactly as a resolved unreachable verdict does.
  */
  it("keeps a thrown connection refusal loud", async () => {
    const store = { getAsyncLayer: () => layer } as TaskStore;
    healthMocks.checkPostgresHealth.mockRejectedValue(new Error("connection terminated unexpectedly"));

    const result = await evaluateDashboardPostgresHealth(store);

    expect(result.database).toMatchObject({
      healthy: false,
      corruptionDetected: true,
      probeMiss: null,
    });
    expect(result.taskIdIntegrity).toMatchObject({
      status: "error",
      failure: "unreachable",
      error: expect.stringContaining("connection terminated unexpectedly"),
    });
  });

  it("keeps advisory migration-status failures from degrading proven database health", async () => {
    const store = { getAsyncLayer: () => layer, getRootDir: () => "/repo" } as TaskStore;
    healthMocks.getSqliteMigrationState.mockRejectedValue(
      new Error("Failed query: SELECT migration marker", { cause: new Error("permission denied") }),
    );

    const result = await evaluateDashboardPostgresHealth(store);

    expect(result.database).toMatchObject({
      healthy: true,
      corruptionDetected: false,
      corruptionErrors: [],
    });
    expect(result.taskIdIntegrity).toMatchObject({ status: "ok", anomalies: [] });
    expect(result.migration).toBeUndefined();
  });
});
