// @vitest-environment node
/*
FNXC:DashboardCrashHistory 2026-12-08-18:13 (RUFU-460):
Behavioral coverage for the bounded crash history /api/health reads, the child's rolling self-sample
writer, and the additive `crashes` health field. The history must stay bounded under a crash loop, the
writer must measure through the single ceiling resolver and never hold the process open, and `crashes`
must never feed `status`.
*/

import { describe, it, expect, vi } from "vitest";
import {
  DASHBOARD_CRASH_HISTORY_LIMIT,
  createDashboardCrashHistory,
  measureDashboardChildSelfSample,
  startDashboardChildSelfSampleWriter,
  type DashboardCrashHistorySnapshot,
} from "../dashboard-crash-history.js";
import { buildHealthPayload } from "../server.js";
import type { DashboardDatabaseHealth, DashboardTaskIdIntegrityHealth } from "../dashboard-postgres-health.js";
import type { DashboardChildExitRecord } from "@fusion/core";

function record(overrides: Partial<DashboardChildExitRecord> = {}): DashboardChildExitRecord {
  return {
    schema: 1,
    recordedAt: "2026-12-08T12:00:00.000Z",
    pid: 4242,
    exitCode: 1,
    signal: null,
    uptimeMs: 1000,
    restartCount: 0,
    wasStopping: false,
    cause: "crash",
    episodeId: "ep-1",
    childSample: null,
    sampleRejection: "no-sample",
    host: { memAvailableBytes: null, swapFreeBytes: null, oomKills: null },
    ...overrides,
  };
}

describe("bounded crash history ring", () => {
  it("publishes the stable empty snapshot when nothing has been recorded", () => {
    const history = createDashboardCrashHistory();
    expect(history.snapshot()).toEqual({ count: 0, lastExitCode: null, recent: [] });
  });

  it("keeps only the newest N entries under a crash loop (bounded by construction)", () => {
    const history = createDashboardCrashHistory();
    const records = Array.from({ length: DASHBOARD_CRASH_HISTORY_LIMIT + 10 }, (_, i) =>
      record({ recordedAt: new Date(1_733_668_800_000 + i * 1000).toISOString(), pid: 1000 + i, exitCode: i }),
    );
    history.seed(records);
    const snapshot = history.snapshot();
    expect(snapshot.count).toBe(DASHBOARD_CRASH_HISTORY_LIMIT);
    expect(snapshot.recent).toHaveLength(DASHBOARD_CRASH_HISTORY_LIMIT);
    // The newest entries survive; the oldest are dropped.
    expect(snapshot.recent[snapshot.recent.length - 1].pid).toBe(1000 + records.length - 1);
    expect(snapshot.recent[0].pid).toBe(1000 + 10);
    expect(snapshot.lastExitCode).toBe(records.length - 1);
  });

  it("names the sample source only when a pid-matched sample was measured", () => {
    const history = createDashboardCrashHistory();
    history.seed([
      record({ childSample: null, sampleRejection: "pid-mismatch" }),
      record({
        childSample: { pid: 4242, heapUsedBytes: 10, heapLimitBytes: 20, rssBytes: 30, source: "child-self-report", ageMs: 5 },
        sampleRejection: null,
      }),
    ]);
    const recent = history.snapshot().recent;
    expect(recent[0].childSampleSource).toBeNull();
    expect(recent[1].childSampleSource).toBe("child-self-report");
  });
});

describe("measureDashboardChildSelfSample", () => {
  it("measures this process through the single ceiling resolver and stamps the pid", () => {
    const sample = measureDashboardChildSelfSample();
    expect(sample.pid).toBe(process.pid);
    expect(sample.source).toBe("child-self-report");
    expect(sample.heapUsedBytes).toBeTypeOf("number");
    expect((sample.heapUsedBytes ?? 0) > 0).toBe(true);
    expect(sample.rssBytes).toBeTypeOf("number");
    // The ceiling comes from heap-ceiling.ts (the ONE resolver), never re-derived here.
    expect(sample.heapLimitBytes).toBeTypeOf("number");
    expect(Math.abs(sample.atMs - Date.now())).toBeLessThan(5_000);
  });
});

describe("rolling self-sample writer", () => {
  it("writes immediately, on the interval, and on the observable shutdown paths; stop halts the interval", () => {
    const measure = vi.fn(() => ({
      pid: 777,
      heapUsedBytes: 1,
      heapLimitBytes: 2,
      rssBytes: 3,
      source: "child-self-report" as const,
      atMs: 1_733_668_800_000,
    }));
    let intervalFn: (() => void) | undefined;
    const unref = vi.fn();
    const handlers = new Map<string, () => void>();
    const writer = startDashboardChildSelfSampleWriter({
      fusionDir: "/does/not/matter",
      measure,
      intervalMs: 60_000,
      registerInterval: (fn) => {
        intervalFn = fn;
        return { unref };
      },
      registerSignal: (signal, handler) => {
        handlers.set(signal, handler);
      },
    });

    // Immediate first sample: a child that dies minutes in still carries a recent sample.
    expect(measure).toHaveBeenCalledTimes(1);
    // The timer is unref'd: a sample write must never hold the process open.
    expect(unref).toHaveBeenCalled();
    // Interval and signal paths write again.
    intervalFn!();
    expect(measure).toHaveBeenCalledTimes(2);
    handlers.get("SIGTERM")!();
    expect(measure).toHaveBeenCalledTimes(3);
    handlers.get("SIGINT")!();
    expect(measure).toHaveBeenCalledTimes(4);
    // stop() clears the interval handle it was given.
    writer.stop();
    expect(measure).toHaveBeenCalledTimes(4);
  });

  it("a hostile measure never escapes the writer", () => {
    const writer = startDashboardChildSelfSampleWriter({
      fusionDir: "/does/not/matter",
      measure: () => {
        throw new Error("measurement exploded");
      },
      registerInterval: () => ({ unref: () => undefined }),
      registerSignal: () => undefined,
    });
    expect(() => writer.stop()).not.toThrow();
  });
});

describe("additive /api/health crashes field", () => {
  const database: DashboardDatabaseHealth = {
    healthy: true,
    corruptionDetected: false,
    corruptionErrors: [],
    probeMiss: null,
    lastCheckedAt: new Date("2026-12-08T12:00:00.000Z"),
  };
  const integrity: DashboardTaskIdIntegrityHealth = {
    status: "ok",
    checkedAt: "2026-12-08T12:00:00.000Z",
    anomalies: [],
  };

  function payload(crashes?: DashboardCrashHistorySnapshot) {
    return buildHealthPayload({
      database,
      taskIdIntegrityReport: integrity,
      cliPackageVersion: "0.0.0-test",
      enginePresence: { available: true, reason: "in-process" },
      ...(crashes ? { crashes } : {}),
    });
  }

  it("publishes the stable empty key set when no crash is known", () => {
    const body = payload();
    expect(body.crashes).toEqual({ count: 0, lastExitCode: null, recent: [] });
  });

  it("publishes the seeded snapshot verbatim", () => {
    const history = createDashboardCrashHistory();
    history.seed([record({ exitCode: 134, signal: null })]);
    const body = payload(history.snapshot());
    expect(body.crashes?.count).toBe(1);
    expect(body.crashes?.lastExitCode).toBe(134);
    expect(body.crashes?.recent[0]).toMatchObject({ pid: 4242, cause: "crash" });
  });

  it("never feeds crashes into status: a recorded death does not degrade a healthy payload", () => {
    const history = createDashboardCrashHistory();
    history.seed([record(), record({ cause: "crash-loop-give-up" })]);
    const body = payload(history.snapshot());
    expect(body.status).toBe("ok");
  });
});