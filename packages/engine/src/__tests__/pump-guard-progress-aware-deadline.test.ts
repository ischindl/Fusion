/**
 * FNXC:PumpGuardOwnership 2026-12-15-10:44 (RUFU-1481):
 * The progress-aware deadline mode of `runGuardedPass`. An ABSOLUTE deadline conflates "the pass ran
 * long" with "the pass is stuck" (measured on RUFU-847: three aborts of an actively merging card
 * inside one window). This file pins both arms of the opt-in:
 *   - the flag UNSET keeps today's one-shot absolute timer byte-identically (case a) — every other
 *     pump (triage poll, scheduler pass) inherits that shape and must never change;
 *   - the flag SET defers a pass that keeps marking progress and aborts a pass silent for the full
 *     window, with the same cancel-before-lever ordering, the same revocation-safe marks, and the
 *     same release-only-through-the-body's-own-exit property (cases b–f).
 *
 * The fake clock is injected into BOTH `createSingleFlightGuard(clock)` and
 * `runGuardedPass({ clock })` — the same discipline the RUFU-593 fuse tests use, because a mixed
 * clock would compare a wall reading against a different clock's stamp.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createSingleFlightGuard } from "../util/single-flight-guard.js";
import { runGuardedPass } from "../util/pump-deadline.js";

const T0 = 1_700_000_000_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferredVoid() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

function harness(opts: {
  deadlineMs: number;
  deadlineProgressAware?: boolean;
  progressAwareDeadlineTickMs?: number;
}) {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  const clock = () => Date.now();
  const guard = createSingleFlightGuard(clock);
  const onDeadline = vi.fn();
  const warn = vi.fn();
  const parked = deferredVoid();
  let handleRef: ReturnType<typeof guard.activeHandle> = undefined;

  const running = runGuardedPass<void>({
    guard,
    ownerLabel: "test-pump",
    deadlineMs: opts.deadlineMs,
    deadlineProgressAware: opts.deadlineProgressAware,
    progressAwareDeadlineTickMs: opts.progressAwareDeadlineTickMs,
    onDeadline,
    warn,
    clock,
    body: async (handle) => {
      handleRef = handle;
      await parked.promise;
    },
  });
  handleRef = guard.activeHandle();
  return { guard, onDeadline, warn, parked, running, handle: () => handleRef! };
}

describe("runGuardedPass deadline modes (RUFU-1481)", () => {
  it("(a) absolute mode unchanged: a pass marking progress every minute is STILL aborted at deadlineMs when the option is unset", async () => {
    const h = harness({ deadlineMs: 1_000 });

    // Mark progress repeatedly inside the window, exactly what a live seam would do.
    await vi.advanceTimersByTimeAsync(300);
    h.guard.markProgress(h.handle(), "work");
    await vi.advanceTimersByTimeAsync(300);
    h.guard.markProgress(h.handle(), "work");
    await vi.advanceTimersByTimeAsync(300);
    h.guard.markProgress(h.handle(), "work");

    await vi.advanceTimersByTimeAsync(101);
    expect(h.onDeadline).toHaveBeenCalledTimes(1);
    expect(h.handle().isCancelled()).toBe(true);
    // Guard state untouched by the deadline: released only by the body's own exit.
    expect(h.guard.state.active).toBe(true);
    h.parked.resolve();
    await h.running;
    expect(h.guard.state.active).toBe(false);
  });

  it("(b) progress-aware silent pass: no marks → cancel + onDeadline fire at the window, exactly once, guard held until the body settles", async () => {
    const h = harness({ deadlineMs: 1_000, deadlineProgressAware: true, progressAwareDeadlineTickMs: 250 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.onDeadline).toHaveBeenCalledTimes(1);
    expect(h.handle().isCancelled()).toBe(true);
    // The abort is the lever, not the release: the guard stays held until the body settles.
    expect(h.guard.state.active).toBe(true);
    // No deferral line for a pass that never marked progress.
    expect(h.warn).not.toHaveBeenCalled();

    h.parked.resolve();
    await h.running;
    expect(h.guard.state.active).toBe(false);
    expect(h.guard.claim("next-pass")).toBeDefined();
  });

  it("(c) progress-aware active pass: marks inside the window → no cancel past deadlineMs, no onDeadline, body completes and the guard releases through its own exit", async () => {
    const h = harness({ deadlineMs: 1_000, deadlineProgressAware: true, progressAwareDeadlineTickMs: 250 });

    // Keep marking every tick well past the nominal deadline.
    for (let i = 0; i < 12; i += 1) {
      await vi.advanceTimersByTimeAsync(250);
      h.guard.markProgress(h.handle(), "merge-activity");
    }
    expect(h.onDeadline).not.toHaveBeenCalled();
    expect(h.handle().isCancelled()).toBe(false);

    h.parked.resolve();
    await h.running;
    expect(h.guard.state.active).toBe(false);
  });

  it("(d) active-then-silent: the fire happens deadlineMs after the LAST mark, not after claim", async () => {
    const h = harness({ deadlineMs: 1_000, deadlineProgressAware: true, progressAwareDeadlineTickMs: 250 });

    // Two marks, then silence. Last mark at t=500; nominal deadline at t=1000.
    await vi.advanceTimersByTimeAsync(250);
    h.guard.markProgress(h.handle(), "merge-activity");
    await vi.advanceTimersByTimeAsync(250);
    h.guard.markProgress(h.handle(), "merge-activity");

    // Past the nominal deadline but within the staleness window: deferred, not fired.
    await vi.advanceTimersByTimeAsync(501);
    expect(h.onDeadline).not.toHaveBeenCalled();
    expect(h.handle().isCancelled()).toBe(false);

    // Fire at lastMark + deadlineMs = 1500, tick-aligned (tick at 1500).
    await vi.advanceTimersByTimeAsync(500);
    expect(h.onDeadline).toHaveBeenCalledTimes(1);
    expect(h.handle().isCancelled()).toBe(true);

    h.parked.resolve();
    await h.running;
  });

  it("(e) exactly ONE deferral warn per pass, on the first tick past the nominal deadline", async () => {
    const h = harness({ deadlineMs: 1_000, deadlineProgressAware: true, progressAwareDeadlineTickMs: 250 });

    // Mark past the nominal deadline so deferral ticks keep coming.
    for (let i = 0; i < 10; i += 1) {
      await vi.advanceTimersByTimeAsync(250);
      h.guard.markProgress(h.handle(), "merge-activity");
    }
    const deferrals = h.warn.mock.calls.filter((c) => String(c[0]).includes("pass deadline deferred"));
    expect(deferrals).toHaveLength(1);
    expect(String(deferrals[0][0])).toContain("test-pump");

    h.parked.resolve();
    await h.running;
  });

  it("(f) a revoked handle's late markProgress cannot defer: the fired deadline is not silenced by post-revocation marks", async () => {
    const h = harness({ deadlineMs: 1_000, deadlineProgressAware: true, progressAwareDeadlineTickMs: 250 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.onDeadline).toHaveBeenCalledTimes(1);

    // A dead body's late mark must be ignored by the guard's revocation check; the deadline already
    // fired and its interval is cleared, so nothing can un-fire or defer it.
    h.guard.markProgress(h.handle(), "late-mark");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.onDeadline).toHaveBeenCalledTimes(1);
    expect(h.guard.state.progressAt).toBe(T0);

    h.parked.resolve();
    await h.running;
  });

  it("(g) the lever-throw warn is preserved in progress-aware mode (abort-before-lever ordering kept verbatim)", async () => {
    const clock = () => Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const guard = createSingleFlightGuard(clock);
    const warn = vi.fn();
    const parked = deferredVoid();
    const onDeadline = vi.fn(() => { throw new Error("lever down"); });

    const running = runGuardedPass<void>({
      guard,
      ownerLabel: "test-pump",
      deadlineMs: 1_000,
      deadlineProgressAware: true,
      progressAwareDeadlineTickMs: 250,
      onDeadline,
      warn,
      clock,
      body: async () => { await parked.promise; },
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("pass-deadline lever threw"));

    parked.resolve();
    await running;
  });
});