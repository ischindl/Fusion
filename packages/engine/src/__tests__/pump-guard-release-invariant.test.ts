/*
FNXC:PumpGuardOwnership 2026-11-11-14:23 (RUFU-593):
Release-invariant suite for the engine's in-flight markers. Written against the operator's report: a
pass marks itself in-flight, never marks itself finished, and admission has to be pried open by a
watchdog (113 force-opens in one production day, behind 292 queued cards at 0 in progress).

Each case asserts the ORIGINAL failure condition is survivable. Following the FN-519 lesson recorded in
continuation-drain-guard-release-invariant.test.ts, the assertions name "the reset that must not happen"
rather than a specific phase string, so a legitimate change to a pump's phase SEQUENCE cannot redden a
case that exists to prove FENCING.

No case waits on real time: elapsed time comes from a clock injected into BOTH the guard and the pass
runner, because a watchdog that compares a wall clock against another clock's stamp is unreadable.
*/

import { describe, expect, it, vi } from "vitest";
import {
  createSingleFlightGuard,
  GuardSupersededError,
  type GuardHandle,
} from "../util/single-flight-guard.js";
import {
  awaitPriorBodySettle,
  runGuardedPass,
} from "../util/pump-deadline.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  return {
    promise: new Promise<T>((done, fail) => { resolve = done; reject = fail; }),
    resolve,
    reject,
  };
}

/** A clock the test drives, so no case depends on real elapsed time. */
function fakeClock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe("SingleFlightGuard ownership contract", () => {
  it("refuses a second claim while a live owner holds the guard", () => {
    const guard = createSingleFlightGuard();
    const first = guard.claim("triage-poll");
    expect(first).toBeDefined();
    expect(guard.claim("scheduler-pass")).toBeUndefined();
    expect(guard.state.active).toBe(true);
    expect(guard.state.ownerLabel).toBe("triage-poll");
  });

  it("refuses a claim whose pass is still making progress (a slow pass is not a wedged pass)", () => {
    const clock = fakeClock();
    const guard = createSingleFlightGuard(clock.now);
    const first = guard.claim("scheduler-pass")!;
    // Elapsed time ALONE must never make a claim succeed: the pass keeps marking progress.
    clock.advance(10 * 60_000);
    guard.markProgress(first, "hold-release-sweep");
    expect(guard.claim("scheduler-pass")).toBeUndefined();
    expect(guard.state.phase).toBe("hold-release-sweep");
  });

  it("releases only for the owning generation and refuses a superseded pass's late release", () => {
    const guard = createSingleFlightGuard();
    const first = guard.claim("merge-drain")!;
    guard.supersede(first);
    const successor = guard.claim("merge-drain")!;

    // The wedge this exists for: the wedged pass finally unwinds and must NOT clear the successor.
    expect(guard.release(first)).toBe(false);
    expect(guard.state.active).toBe(true);
    expect(guard.state.ownerLabel).toBe("merge-drain");
    expect(guard.state.generation).toBe(successor.generation);

    // A release is not permanently refused, only owner-refused.
    expect(guard.release(successor)).toBe(true);
    expect(guard.state.active).toBe(false);
  });

  it("ignores progress marks from a superseded generation so a late body cannot silence a successor's watchdog", () => {
    const clock = fakeClock();
    const guard = createSingleFlightGuard(clock.now);
    const first = guard.claim("continuation-drain")!;
    guard.supersede(first);
    const successor = guard.claim("continuation-drain")!;
    const successorProgressAt = guard.state.progressAt;

    clock.advance(5_000);
    guard.markProgress(first, "dispatch");
    // The stale mark advanced nothing: the successor's clock, phase and owner are untouched.
    expect(guard.state.progressAt).toBe(successorProgressAt);
    expect(guard.state.phase).not.toBe("dispatch");
    expect(guard.state.generation).toBe(successor.generation);
  });

  it("revokes write authority on supersede: performWrite suppresses and counts, assertSideEffectsOwned throws", async () => {
    const guard = createSingleFlightGuard();
    const handle = guard.claim("scheduler-pass")!;
    const writes: string[] = [];

    await handle.fence.performWrite("lifecycle", () => { writes.push("before"); });
    expect(writes).toEqual(["before"]);

    guard.supersede(handle);

    const suppressed = await handle.fence.performWrite("lifecycle", () => { writes.push("after"); });
    expect(suppressed).toBeUndefined();
    expect(writes).toEqual(["before"]);
    expect(handle.fence.suppressedCount).toBe(1);
    expect(handle.fence.isRevoked()).toBe(true);
    expect(handle.isCancelled()).toBe(true);
    expect(() => handle.fence.assertSideEffectsOwned("dispatch")).toThrow(GuardSupersededError);
  });

  it("revokes authority on a bare cancel WITHOUT clearing ownership (the pass-deadline behaviour)", async () => {
    const guard = createSingleFlightGuard();
    const handle = guard.claim("triage-poll")!;
    guard.cancel(handle);

    expect(handle.isCancelled()).toBe(true);
    // The pass still owns the guard: only its own exit path may release it.
    expect(guard.state.active).toBe(true);
    expect(guard.state.ownerLabel).toBe("triage-poll");
    const writes: string[] = [];
    await handle.fence.performWrite("dispatch", () => { writes.push("stranded"); });
    expect(writes).toEqual([]);
  });

  it("stops recording progress for a cancelled handle so the fuse cannot be silenced", () => {
    const clock = fakeClock();
    const guard = createSingleFlightGuard(clock.now);
    const handle = guard.claim("triage-poll")!;
    const atClaim = guard.state.progressAt;
    guard.cancel(handle);
    clock.advance(30_000);
    guard.markProgress(handle, "still-running");
    expect(guard.state.progressAt).toBe(atClaim);
  });

  it("supersede returns the unsettled body so a successor can bound-wait it, and drops it once settled", async () => {
    const guard = createSingleFlightGuard();
    const handle = guard.claim("merge-drain")!;
    const body = deferred<string>();
    guard.attachBody(handle, body.promise);

    guard.markProgress(handle, "claimed");
    const superseded = guard.supersede(handle);
    expect(superseded?.body).toBe(body.promise);
    expect(superseded?.phase).toBe("claimed");

    // A pass whose body already settled has nothing left for a successor to wait for.
    const second = guard.claim("merge-drain")!;
    const settled = deferred<string>();
    guard.attachBody(second, settled.promise);
    settled.resolve("done");
    await settled.promise;
    await Promise.resolve();
    const supersededSettled = guard.supersede(second);
    expect(supersededSettled?.body).toBeUndefined();
    expect(guard.claim("merge-drain")).toBeDefined();
    body.resolve("late");
  });

  it("reset clears a guard claimed by a pass that never settled, and revokes that pass's authority", async () => {
    const guard = createSingleFlightGuard();
    const wedged = guard.claim("triage-poll")!;
    guard.reset();

    expect(guard.state.active).toBe(false);
    expect(guard.claim("triage-poll")).toBeDefined();

    const writes: string[] = [];
    await wedged.fence.performWrite("lifecycle", () => { writes.push("after-restart"); });
    expect(writes).toEqual([]);
    // A reset must not hand the guard back to the wedged pass either.
    expect(guard.release(wedged)).toBe(false);
  });

  it("keeps generations monotonic across a reset so an orphaned handle can never re-match", () => {
    const guard = createSingleFlightGuard();
    const orphan = guard.claim("scheduler-pass")!;
    const orphanGeneration = orphan.generation;
    guard.reset();
    const after = guard.claim("scheduler-pass")!;
    expect(after.generation).toBeGreaterThan(orphanGeneration);
    expect(guard.release(orphan)).toBe(false);
  });

  it("never admits two live owners across an interleaved claim/release sequence", async () => {
    const guard = createSingleFlightGuard();
    const live = new Set<number>();
    let overlaps = 0;
    const run = async (label: string): Promise<void> => {
      const handle = guard.claim(label);
      if (!handle) return;
      if (live.size > 0) overlaps += 1;
      live.add(handle.generation);
      await Promise.resolve();
      guard.release(handle);
      live.delete(handle.generation);
    };
    await Promise.all([run("a"), run("b"), run("c"), run("d")]);
    expect(overlaps).toBe(0);
    expect(guard.state.active).toBe(false);
  });
});

describe("pass deadline contract", () => {
  it("does NOT touch guard state when the deadline fires; the body's own exit releases the guard", async () => {
    vi.useFakeTimers();
    const guard = createSingleFlightGuard();
    const inside = deferred<string>();
    let seenHandle: GuardHandle | undefined;

    const running = runGuardedPass({
      guard,
      ownerLabel: "triage-poll",
      deadlineMs: 5_000,
      watchdogMs: 120_000,
      settleTimeoutMs: 1_000,
      body: async (handle) => {
        seenHandle = handle;
        return inside.promise;
      },
    });

    await Promise.resolve();
    expect(guard.state.active).toBe(true);
    expect(seenHandle?.isCancelled()).toBe(false);

    vi.advanceTimersByTime(5_000);
    await Promise.resolve();
    // The fence is raised, but the pass still owns the guard: the deadline never pries it open.
    expect(seenHandle?.isCancelled()).toBe(true);
    expect(guard.state.active).toBe(true);
    expect(guard.state.ownerLabel).toBe("triage-poll");

    inside.resolve("settled");
    const outcome = await running;
    expect(outcome).toEqual({ ran: true, value: "settled" });
    expect(guard.state.active).toBe(false);
    vi.useRealTimers();
  });

  it("drops a call while a fresh pass holds the guard, matching the old guard's observable behaviour", async () => {
    const guard = createSingleFlightGuard();
    const held = guard.claim("scheduler-pass")!;
    const outcome = await runGuardedPass({
      guard,
      ownerLabel: "scheduler-pass",
      deadlineMs: 1_000,
      watchdogMs: 600_000,
      body: async () => "should not run",
    });
    expect(outcome).toEqual({ ran: false, reason: "held" });
    guard.release(held);
  });

  it("lets the successor proceed after the fuse fires, and reports the force-open exactly once", async () => {
    const onFuse = vi.fn();
    const warn = vi.fn();
    const clock = fakeClock();
    const guard = createSingleFlightGuard(clock.now);
    const wedged = deferred<string>();
    let firstHandle: GuardHandle | undefined;
    const first = runGuardedPass({
      guard,
      ownerLabel: "triage-poll",
      deadlineMs: 0,
      watchdogMs: 1_000,
      settleTimeoutMs: 10,
      clock: clock.now,
      warn,
      onFuse,
      body: async (handle) => { firstHandle = handle; return wedged.promise; },
    });
    await Promise.resolve();

    clock.advance(1_001);

    const second = runGuardedPass({
      guard,
      ownerLabel: "triage-poll",
      deadlineMs: 0,
      watchdogMs: 1_000,
      settleTimeoutMs: 10,
      clock: clock.now,
      warn,
      onFuse,
      body: async () => "successor ran",
    });

    const secondOutcome = await second;

    expect(onFuse).toHaveBeenCalledTimes(1);
    expect(onFuse).toHaveBeenCalledWith(expect.objectContaining({ stuckMs: 1_001 }));
    expect(secondOutcome).toEqual({ ran: true, value: "successor ran" });
    // The superseded pass lost its authority the moment the fuse fired.
    expect(firstHandle?.isCancelled()).toBe(true);
    /*
    The orphan never settled inside the latch, so the latch expired and said so. This is the point of
    Design lock A: the successor still proceeded, and could do so honestly, because the orphan's write
    authority was already revoked rather than merely awaited.
    */
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("proceeding on the revoked-authority fence"));

    wedged.resolve("late");
    await first;
    // The late pass must not have cleared the guard, and it already released its own on exit.
    expect(guard.state.active).toBe(false);
  });

  it("waits the superseded body before the successor starts, and warns when the latch expires", async () => {
    vi.useFakeTimers();
    const clock = fakeClock();
    const guard = createSingleFlightGuard(clock.now);
    const order: string[] = [];
    const orphan = deferred<string>();

    const first = runGuardedPass({
      guard,
      ownerLabel: "merge-drain",
      deadlineMs: 0,
      watchdogMs: 1_000,
      clock: clock.now,
      body: async () => { order.push("orphan-start"); return orphan.promise; },
    });
    await Promise.resolve();
    expect(order).toEqual(["orphan-start"]);

    // Age the pass beyond the fuse so the successor force-opens it.
    clock.advance(1_001);

    const second = runGuardedPass({
      guard,
      ownerLabel: "merge-drain",
      deadlineMs: 0,
      watchdogMs: 1_000,
      settleTimeoutMs: 50,
      clock: clock.now,
      warn: (message) => order.push(`warn:${message.includes("did not settle") ? "latch-timeout" : "other"}`),
      body: async () => { order.push("successor-start"); return "ok"; },
    });

    await vi.advanceTimersByTimeAsync(50);
    const outcome = await second;

    // The successor's first side effect happened only AFTER the latch expired, and it was announced.
    expect(order).toEqual(["orphan-start", "warn:latch-timeout", "successor-start"]);
    expect(outcome).toEqual({ ran: true, value: "ok" });
    orphan.resolve("late");
    await first;
    vi.useRealTimers();
  });

  /*
  FNXC:PumpGuardOwnership 2026-12-02-09:45 (RUFU-593):
  The contract this case guards is "a failing pass must not be invisible, and must not keep the guard".
  `runGuardedPass` now RE-THROWS rather than returning the error, because the four pumps disagree about what
  a failed pass means and the merge lane's two call sites each log their own operator-facing sentence from a
  `.catch` — a swallowed error deleted both. Asserting the rejection is therefore a stronger form of the same
  claim: the error really reaches the caller, and the guard is still released by the failed pass.
  */
  it("surfaces a body error to the caller while still releasing the guard", async () => {
    const guard = createSingleFlightGuard();
    await expect(runGuardedPass({
      guard,
      ownerLabel: "scheduler-pass",
      deadlineMs: 1_000,
      body: async () => { throw new Error("pass failed"); },
    })).rejects.toThrow("pass failed");
    expect(guard.state.active).toBe(false);
    // A released guard admits the next pass, so a thrown pass cannot wedge the pump behind itself.
    expect(guard.claim("successor")).toBeDefined();
  });

  it("awaitPriorBodySettle resolves true for a settled or absent body and false on timeout", async () => {
    await expect(awaitPriorBodySettle(undefined, 10)).resolves.toBe(true);
    await expect(awaitPriorBodySettle(Promise.reject(new Error("boom")), 10)).resolves.toBe(true);
    vi.useFakeTimers();
    const pending = deferred<string>();
    const onTimeout = vi.fn();
    const waiting = awaitPriorBodySettle(pending.promise, 25, onTimeout);
    const settled = awaitPriorBodySettle(Promise.resolve("x"), 5_000);
    await Promise.resolve();
    void vi.advanceTimersByTime(25);
    await expect(waiting).resolves.toBe(false);
    await expect(settled).resolves.toBe(true);
    expect(onTimeout).toHaveBeenCalledWith(25);
    pending.resolve("late");
    vi.useRealTimers();
  });
});
