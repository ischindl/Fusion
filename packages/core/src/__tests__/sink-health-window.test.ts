import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CORE_RUN_AUDIT_EMIT_TIMEOUT_MS } from "../run-audit/emit-bounded-run-audit.js";
import { RUN_AUDIT_SINK_WRITE_BOUND_MS } from "../run-audit/audit-sink-writer.js";
import {
  SINK_HEALTH_WINDOW_MS,
  flushSinkHealthWindow,
  peekSinkHealthWindow,
  recordSinkHealthDegradation,
  resetSinkHealthWindow,
} from "../run-audit/sink-health-window.js";

/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12:
RUFU-576 step 2 acceptance. The operator's requirement is ONE `audit sink degraded` line per window that
carries how many writes stalled, how many failed, and how slow the worst one was - counts and latency only,
never payload text - and that the per-event detail cannot return at warn. These tests pin exactly that.
The clock is injected (`nowMs`), so no fake timers and no real waits are needed.

FNXC:RunAuditSinkHealth 2026-12-17-12:32 (RUFU-576):
Review remediation. The approved contract requires "the first degraded event is reported without waiting
out the window", so the window now emits its single summary AT ITS FIRST EVENT instead of trailing the
window by one event. The earlier revision pinned the trailing shape ("opens a window on the first event
without emitting a summary yet"); that shape was the P0 - a lone awaited-lane degradation (e.g. the
one-shot `fn` CLI `store:open` stamp) counted silently and the process exited with no warn line at all,
because `flushSinkHealthWindow` has no production caller. The updated tests below pin the onset report,
the one-aggregate-per-window invariant (roll-over never re-emits), and the untouched emit/write budgets.
*/

function spyLogger() {
  return { warn: vi.fn<(message: string) => void>(), lines: [] as string[] };
}

beforeEach(() => {
  resetSinkHealthWindow();
});

afterEach(() => {
  resetSinkHealthWindow();
});

describe("recordSinkHealthDegradation", () => {
  /*
  FNXC:RunAuditSinkHealth 2026-12-17-12:32 (RUFU-576):
  The P0 contract: the window's FIRST degradation is reported immediately. This replaces the earlier
  revision's "opens a window on the first event without emitting a summary yet" pin, which encoded the
  trailing-summary shape the review rejected.
  */
  it("reports the window's first degradation immediately, without waiting out the window", () => {
    const log = spyLogger();
    recordSinkHealthDegradation("stalled", { log, nowMs: 1_000 });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toBe("[run-audit] audit sink degraded stalled=1 failed=0 queued=0 worstLatencyMs=0");
    expect(peekSinkHealthWindow()).toEqual({ stalled: 1, failed: 0, queued: 0, worstLatencyMs: 0 });
  });

  it("emits one summary per window and counts later events of the same window silently", () => {
    const log = spyLogger();
    // Three degradations inside one window: the first reports, the rest count silently.
    recordSinkHealthDegradation("stalled", { log, nowMs: 1_000 });
    recordSinkHealthDegradation("stalled", { log, nowMs: 2_000 });
    recordSinkHealthDegradation("failed", { log, nowMs: 3_000 });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toBe("[run-audit] audit sink degraded stalled=1 failed=0 queued=0 worstLatencyMs=0");

    /*
    The first event after the window elapses rolls it. The rolled window ALREADY reported at its first
    event, so it is dropped without a second summary; the triggering event opens - and reports - the new
    window. One aggregate per window is the invariant the log-volume requirement rests on.
    */
    recordSinkHealthDegradation("queued", { log, nowMs: 1_000 + SINK_HEALTH_WINDOW_MS });
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls[1]?.[0]).toBe("[run-audit] audit sink degraded stalled=0 failed=0 queued=1 worstLatencyMs=0");
    expect(peekSinkHealthWindow()).toEqual({ stalled: 0, failed: 0, queued: 1, worstLatencyMs: 0 });
  });

  it("never re-emits a rolled window's summary", () => {
    const log = spyLogger();
    recordSinkHealthDegradation("stalled", { log, nowMs: 1_000 });
    // Roll-over: the old window (already reported) is dropped silently; the new window reports its onset.
    recordSinkHealthDegradation("failed", { log, nowMs: 1_000 + SINK_HEALTH_WINDOW_MS });
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls[1]?.[0]).toContain("failed=1");
    // A third event inside the new window stays silent: that window already reported.
    recordSinkHealthDegradation("queued", { log, nowMs: 2_000 + SINK_HEALTH_WINDOW_MS });
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("carries counts and worst latency only - never a mutation type, target, or payload", () => {
    const log = spyLogger();
    recordSinkHealthDegradation("stalled", { log, latencyMs: 2_000, nowMs: 1_000 });
    recordSinkHealthDegradation("failed", { log, latencyMs: 5_500, nowMs: 2_000 });
    recordSinkHealthDegradation("stalled", { log, latencyMs: 300, nowMs: 3_000 });
    recordSinkHealthDegradation("queued", { log, nowMs: 1_000 + SINK_HEALTH_WINDOW_MS });

    // Both the onset summary and the successor window's onset summary are counts/latency only.
    const first = log.warn.mock.calls[0]?.[0] ?? "";
    expect(first).toContain("stalled=1");
    expect(first).toContain("worstLatencyMs=2000");
    const second = log.warn.mock.calls[1]?.[0] ?? "";
    expect(second).toContain("queued=1");
    for (const call of log.warn.mock.calls) {
      expect(call[0]).not.toMatch(/mutationType|target|task|error/i);
    }
  });

  it("tracks the worst latency across the whole window, not per signal", () => {
    const log = spyLogger();
    recordSinkHealthDegradation("stalled", { log, latencyMs: 1_200, nowMs: 1_000 });
    recordSinkHealthDegradation("failed", { log, latencyMs: 9_000, nowMs: 2_000 });
    recordSinkHealthDegradation("stalled", { log, latencyMs: 400, nowMs: 3_000 });
    // The onset line carried the first event's latency; the WINDOW tally still tracks the worst observed.
    expect(peekSinkHealthWindow()?.worstLatencyMs).toBe(9_000);
  });

  /*
  FNXC:RunAuditSinkHealth 2026-12-17-12:40 (RUFU-576):
  The operator ruled raising or lowering any emit, write, or batch bound out of contract (RUFU-576 Do-NOT
  list), so a silent bounds change must fail a TEST, not survive in a diff. The engine mirror
  RUN_AUDIT_EMIT_TIMEOUT_MS is pinned in the engine's own seam test; this file pins the core-side pair.
  */
  it("keeps the emit and write budgets at the operator-ruled 2 000 ms", () => {
    expect(CORE_RUN_AUDIT_EMIT_TIMEOUT_MS).toBe(2_000);
    expect(RUN_AUDIT_SINK_WRITE_BOUND_MS).toBe(2_000);
  });
});

describe("flushSinkHealthWindow", () => {
  /*
  FNXC:RunAuditSinkHealth 2026-12-17-12:32 (RUFU-576):
  Flush is an EXPLICIT force-report boundary with no production caller today: it reports the open
  window's full tally (including events counted after the onset line) and closes it. The onset report is
  what keeps an isolated degradation from going unreported; flush is never the automatic channel.
  */
  it("reports the open window's full tally on explicit flush and closes it", () => {
    const log = spyLogger();
    recordSinkHealthDegradation("stalled", { log, latencyMs: 2_500, nowMs: 1_000 });
    recordSinkHealthDegradation("failed", { log, nowMs: 2_000 });

    flushSinkHealthWindow({ log, nowMs: 3_000 });
    // Warn #1 is the window's onset report; warn #2 is the explicit flush carrying the full tally.
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls[1]?.[0]).toBe("[run-audit] audit sink degraded stalled=1 failed=1 queued=0 worstLatencyMs=2500");
    expect(peekSinkHealthWindow()).toBeNull();
  });

  it("is silent when the open window counted nothing", () => {
    const log = spyLogger();
    flushSinkHealthWindow({ log, nowMs: 1_000 });
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("quiet period after a degraded window", () => {
  /*
  FNXC:RunAuditSinkHealth 2026-12-12-24:02 (RUFU-576):
  The silence after a degraded summary IS the recovery signal. A window only opens on a degradation
  event, so a "clean window close" is unrepresentable in this module and no recovery note is shipped;
  what IS pinned is that quiet traffic produces neither a summary nor any health claim.
  */
  it("emits nothing further while the sink stays quiet after one degraded window", () => {
    const log = spyLogger();
    recordSinkHealthDegradation("stalled", { log, nowMs: 1_000 });
    // The next window's first event rolls over and reports its own onset...
    recordSinkHealthDegradation("failed", { log, nowMs: 1_000 + SINK_HEALTH_WINDOW_MS });
    expect(log.warn).toHaveBeenCalledTimes(2);
    // ...and every subsequent event in that window counts silently: it already reported.
    recordSinkHealthDegradation("queued", { log, nowMs: 1_000 + SINK_HEALTH_WINDOW_MS + 5_000 });
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(peekSinkHealthWindow()?.queued).toBe(1);
  });

  it("never emits a health claim for traffic that only ever degrades", () => {
    const log = spyLogger();
    recordSinkHealthDegradation("queued", { log, nowMs: 0 });
    recordSinkHealthDegradation("queued", { log, nowMs: SINK_HEALTH_WINDOW_MS });
    recordSinkHealthDegradation("queued", { log, nowMs: 2 * SINK_HEALTH_WINDOW_MS });
    // Each window reported its onset (queued counts), never a recovery-style claim.
    expect(log.warn).toHaveBeenCalledTimes(3);
    for (const call of log.warn.mock.calls) {
      expect(call[0]).toContain("audit sink degraded");
    }
  });
});

describe("resetSinkHealthWindow", () => {
  it("drops open state without emitting", () => {
    const log = spyLogger();
    recordSinkHealthDegradation("stalled", { log, nowMs: 1_000 });
    resetSinkHealthWindow();
    expect(peekSinkHealthWindow()).toBeNull();
    // The discarded window is never re-emitted; a fresh logger's first event opens and reports its own window.
    const log2 = spyLogger();
    recordSinkHealthDegradation("failed", { log: log2, nowMs: 2_000 });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log2.warn).toHaveBeenCalledTimes(1);
    expect(log2.warn.mock.calls[0]?.[0]).toContain("failed=1");
    expect(peekSinkHealthWindow()).toEqual({ stalled: 0, failed: 1, queued: 0, worstLatencyMs: 0 });
  });
});