import { beforeEach, describe, expect, it, vi } from "vitest";
import { peekSinkHealthWindow, resetSinkHealthWindow } from "@fusion/core";
import { EXECUTOR_RUN_AUDIT_EMIT_TIMEOUT_MS, emitBoundedRunAudit } from "../executor/emit-bounded-run-audit.js";
import { RUN_AUDIT_EMIT_TIMEOUT_MS } from "../util/emit-bounded-run-audit.js";

const event = { taskId: "FN-9172", agentId: "executor", runId: "run", domain: "database", mutationType: "task:execution-blocked-parked", target: "FN-9172", metadata: { taskId: "FN-9172", outcome: "parked" } } as any;

describe("emitBoundedRunAudit", () => {
  // RUFU-576: the degraded-sink window is a process-wide singleton shared with core's seam; isolate each case.
  beforeEach(() => resetSinkHealthWindow());
  it.each([undefined, null, {}])("ignores an absent or non-function sink", async (store) => {
    await expect(emitBoundedRunAudit(store as any, event)).resolves.toBeUndefined();
  });

  it("forwards the event unchanged to a healthy structural sink host", async () => {
    const recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
    await emitBoundedRunAudit({ recordRunAuditEvent }, event);
    expect(recordRunAuditEvent).toHaveBeenCalledOnce();
    expect(recordRunAuditEvent).toHaveBeenCalledWith(event);
    expect(EXECUTOR_RUN_AUDIT_EMIT_TIMEOUT_MS).toBe(RUN_AUDIT_EMIT_TIMEOUT_MS);
    /*
    FNXC:RunAuditSinkHealth 2026-12-17-12:40 (RUFU-576):
    The operator ruled raising or lowering any emit/write bound out of contract (RUFU-576 Do-NOT list);
    pin the literal value here so a silent bounds change fails a test, not just a diff. The core-side
    constants are pinned in packages/core/src/__tests__/sink-health-window.test.ts.
    */
    expect(RUN_AUDIT_EMIT_TIMEOUT_MS).toBe(2_000);
  });

  it("counts a rejecting sink in the degraded window instead of warning per event", async () => {
    const log = { warn: vi.fn() };
    await emitBoundedRunAudit(
      { recordRunAuditEvent: vi.fn().mockRejectedValue(new Error("boom")) },
      event,
      { log },
    );
    /*
    FNXC:RunAuditSinkHealth 2026-12-12-23:29 (RUFU-576):
    The per-event `failed to record` line is demoted out of warn into the windowed `audit sink degraded`
    aggregate, so it can never return at warn, and the rejection is counted in the shared window.

    FNXC:RunAuditSinkHealth 2026-12-17-12:32 (RUFU-576):
    Review remediation: the window reports at its FIRST event, so the single aggregate warn line is
    emitted immediately with the counts known at onset - an isolated degradation is never left invisible
    waiting for a roll-over or a flush that production never calls.
    */
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toBe("[run-audit] audit sink degraded stalled=0 failed=1 queued=0 worstLatencyMs=0");
    expect(peekSinkHealthWindow()?.failed).toBe(1);
  });

  it("uses the default run-audit logger when no logger is injected", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await emitBoundedRunAudit(
        { recordRunAuditEvent: vi.fn(() => { throw new Error("boom"); }) },
        event,
      );
      /*
      FNXC:RunAuditSinkHealth 2026-12-12-23:29 (RUFU-576):
      The default logger path still runs. The per-event sentence is demoted to debug (off by default), so
      only the aggregate `audit sink degraded` line reaches console.warn through the logger, and the
      synchronous throw is counted in the degraded window.

      FNXC:RunAuditSinkHealth 2026-12-17-12:32 (RUFU-576):
      Review remediation: with the onset report, the aggregate line is now observable through the default
      logger - which is the point. The per-event sentence must still never reach console.warn.
      */
      const calls = warn.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(calls).toContain("audit sink degraded");
      expect(calls).not.toContain("failed to record");
      expect(peekSinkHealthWindow()?.failed).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["throws synchronously", vi.fn(() => { throw new Error("boom"); })],
    ["rejects", vi.fn().mockRejectedValue(new Error("boom"))],
  ])("contains a sink that %s", async (_name, recordRunAuditEvent) => {
    await expect(emitBoundedRunAudit({ recordRunAuditEvent } as any, event)).resolves.toBeUndefined();
  });

  it("honors an override when a sink never settles", async () => {
    vi.useFakeTimers();
    try {
      const pending = emitBoundedRunAudit({ recordRunAuditEvent: vi.fn(() => new Promise<void>(() => {})) }, event, { timeoutMs: 7, log: { warn: vi.fn() } });
      await vi.advanceTimersByTimeAsync(6);
      let settled = false;
      void pending.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it.each(["resolve", "reject"])("pre-observes a late %s after the default bound", async (outcome) => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let settle!: () => void;
      let reject!: (error: Error) => void;
      const sinkPromise = new Promise<void>((resolve, rejectPromise) => { settle = resolve; reject = rejectPromise; });
      const pending = emitBoundedRunAudit({ recordRunAuditEvent: vi.fn(() => sinkPromise) } as any, event);
      await vi.advanceTimersByTimeAsync(EXECUTOR_RUN_AUDIT_EMIT_TIMEOUT_MS);
      await pending;
      if (outcome === "resolve") settle(); else reject(new Error("late"));
      await Promise.resolve();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      vi.useRealTimers();
    }
  });
});
