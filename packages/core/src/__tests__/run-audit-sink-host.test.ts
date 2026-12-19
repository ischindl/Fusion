/**
 * RUFU-1093 — the shutdown hook's exit observability. `drainRunAuditSinkForClose` is the last thing a
 * store does before it releases its pool, so the disposition a process ended with has to be named through
 * it. Two paths exist and the exit line must be reachable from BOTH:
 *   1. normal close — `stop()` settles and prints its own line; the hook must NOT report a second time;
 *   2. abandoned stop — the outer deadline wins a `stop()` that never settled, so the hook names the
 *      disposition itself rather than letting the process exit silent.
 *
 * The writer is installed through the test-only registry seam so the case never needs a real database;
 * the deadline is raced under fake timers so the abandoned case costs no wall-clock seconds.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createRunAuditSinkWriter,
  RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS,
  type RunAuditSinkDeadLetter,
  type RunAuditSinkRow,
  type RunAuditSinkWriter,
} from "../run-audit/audit-sink-writer.js";
import {
  __setRunAuditSinkWriterForTests,
  drainRunAuditSinkForClose,
} from "../run-audit/sink-host.js";

function fakeStore(): object {
  return { asyncLayer: null, getRootDir: () => "/tmp" };
}

function realWriterHarness(opts: { hangAppend?: boolean } = {}) {
  const env = {
    FUSION_RUN_AUDIT_SINK_BATCH_MAX: "2",
    FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000",
    FUSION_RUN_AUDIT_SINK_WRITE_BOUND_MS: "1000",
  };
  const appended: { row: RunAuditSinkRow; reason: string }[] = [];
  const deadLetter: RunAuditSinkDeadLetter = {
    async append(row, reason) {
      appended.push({ row, reason });
      if (opts.hangAppend) await new Promise<never>(() => {});
      return { written: true, suppressed: false };
    },
    stats: () => ({ path: "/tmp/dead-letter.jsonl", bytes: 0, rows: appended.length }),
  };
  const write = vi.fn(() => new Promise<never>(() => {}));
  const warnings: string[] = [];
  const writer = createRunAuditSinkWriter({
    write,
    deadLetter,
    env,
    now: () => Date.now(),
    log: { warn: (message) => warnings.push(message), debug: () => {} },
  });
  return { writer, appended, write, warnings, env };
}

function submitRows(writer: RunAuditSinkWriter, count: number): void {
  for (let index = 0; index < count; index += 1) {
    writer.submit({
      agentId: "executor",
      runId: `run-${index}`,
      domain: "database" as const,
      mutationType: "task:updated",
      target: "FN-1",
      metadata: { index },
    });
  }
}

function fakeWriter(overrides: Partial<RunAuditSinkWriter> = {}): RunAuditSinkWriter {
  const base = {
    submit: () => ({ accepted: true, queued: true, spilled: false, queueDepth: 0 }),
    flush: async () => {},
    stats: () => ({}),
    deadLetterStats: () => null,
    stop: async () => {},
    reportExit: () => {},
  };
  return { ...base, ...overrides } as unknown as RunAuditSinkWriter;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("drainRunAuditSinkForClose exit disposition", () => {
  it("lets the writer own the line on a normal close and does not report a second disposition", async () => {
    const reportExit = vi.fn();
    const stop = vi.fn(async () => {});
    const store = fakeStore();
    __setRunAuditSinkWriterForTests(store, fakeWriter({ stop, reportExit }));

    await drainRunAuditSinkForClose(store, process.env);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith({ timeoutMs: RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS });
    // The writer prints its own `reason=close` line from stop(); the hook stays silent so the line is once.
    expect(reportExit).not.toHaveBeenCalled();
  });

  it("names the disposition itself when the deadline abandons a stop that never settled", async () => {
    vi.useFakeTimers();
    const reportExit = vi.fn();
    // A stop that never resolves stands in for a wedged database the deadline must not wait on.
    const stop = vi.fn(() => new Promise<void>(() => {}));
    const store = fakeStore();
    __setRunAuditSinkWriterForTests(store, fakeWriter({ stop, reportExit }));

    const draining = drainRunAuditSinkForClose(store, process.env);
    await vi.advanceTimersByTimeAsync(RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS + 500 + 10);
    await draining;

    expect(stop).toHaveBeenCalledWith({ timeoutMs: RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS });
    expect(reportExit).toHaveBeenCalledTimes(1);
    expect(reportExit).toHaveBeenCalledWith("shutdown-deadline");
  });

  it("lets a real writer finish a multi-batch close inside the host race", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const before = Date.now();
    await vi.advanceTimersByTimeAsync(10);
    expect(Date.now()).toBeGreaterThan(before);

    const { writer, appended, write, warnings, env } = realWriterHarness();
    const store = fakeStore();
    __setRunAuditSinkWriterForTests(store, writer);
    submitRows(writer, 12);

    const draining = drainRunAuditSinkForClose(store, env);
    await vi.advanceTimersByTimeAsync(RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS + 500 + 10);
    await draining;

    const exit = warnings.find((line) => line.includes("[run-audit] sink exit"));
    expect(exit).toBeDefined();
    expect(exit).toContain("reason=close");
    expect(warnings.some((line) => line.includes("reason=shutdown-deadline"))).toBe(false);
    expect(appended).toHaveLength(12);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("prints a non-zero queued leftover and LOSSY when a spill append outruns its ceiling", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const before = Date.now();
    await vi.advanceTimersByTimeAsync(10);
    expect(Date.now()).toBeGreaterThan(before);

    const { writer, warnings, env } = realWriterHarness({ hangAppend: true });
    const store = fakeStore();
    __setRunAuditSinkWriterForTests(store, writer);
    submitRows(writer, 12);

    const draining = drainRunAuditSinkForClose(store, env);
    await vi.advanceTimersByTimeAsync(RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS + 500 + 10);
    await draining;

    const exit = warnings.find((line) => line.includes("[run-audit] sink exit"));
    expect(exit).toBeDefined();
    expect(exit).toContain("status=LOSSY");
    expect(warnings.some((line) => line.includes("reason=shutdown-deadline"))).toBe(false);
    const queued = Number(exit?.match(/queued=(\d+)/)?.[1]);
    expect(queued).toBeGreaterThan(0);
    const stats = writer.stats();
    expect(stats.accepted - stats.written - stats.spilledToDeadLetter - stats.deadLetterSuppressed).toBe(queued);
  });
});
