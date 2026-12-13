/**
 * FNXC:PumpGuardOwnership 2026-12-02-09:40 (RUFU-593 — Symptom Verification 4/5, coordinator half):
 * `pump-guard-wedge-propagation.test.ts` proves each pump releases its OWN in-flight marker when the
 * pass deadline expires, but every one of those cases hand-builds a guard handle and calls the pump's
 * pass body directly. None of them executes the other half of the production incident: four pumps share
 * ONE `ProjectAdmissionCoordinator`, and the wedge that froze 113 passes in a production day was an
 * unbounded `await existing` on another lane's drain body. This file owns that seam — the bounded
 * admission wait, what an expired bound may and may not take away (Design lock B), and whether an
 * evicted drain is genuinely DISARMED rather than merely unblocked (Design lock C).
 *
 * Design lock B — an expired bound releases the WAITER and never bypasses the per-project serialization
 *   FN-8453 exists for. A read-phase drain is evicted so the wedge cannot outlive the bound; a
 *   `start`-phase drain is left exactly where it stands, because unwinding a possibly-accepted lane
 *   handoff is worse than a slow one.
 * Design lock C — eviction must cost the abandoned body its authority at every mutation seam
 *   (`tryAcquire`, the project reservation, `winner.reserve` = `registerPreHeldExecutorSlot`,
 *   `winner.start()`), not merely its map entry. The disarmament case therefore releases the wedged
 *   read AFTER the eviction and asserts zero calls: a test that only asserted "the successor was not
 *   blocked" would stay green while the abandoned body went on admitting, which is over-admission
 *   wearing a fix.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  ADMISSION_DRAIN_WAIT_TIMEOUT_MS,
  AgentSemaphore,
  ProjectAdmissionCoordinator,
  clearPreHeldExecutorSlotsForTests,
  dropPreHeldExecutorSlot,
  getPreHeldExecutorSlotsForTests,
  hasPreHeldExecutorSlot,
  registerPreHeldExecutorSlot,
  type AdmissionCandidate,
} from "../concurrency/concurrency.js";
import { createSingleFlightGuard } from "../util/single-flight-guard.js";
import { runGuardedPass } from "../util/pump-deadline.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

/*
The bound is the documented test seam (`admissionDrainWaitTimeoutMs` mirrors `mergeBodySettleTimeoutMs`).
Lowering it is ALSO the only way to reach the waiter-side eviction branch deterministically: a drain's
own read bound and a waiter's bound read the same field, so while the field is steady the wedged body's
read — armed earlier — always expires first and abandons itself. Lowering the field AFTER the wedged read
started puts the waiter's deadline ahead of the body's own, which is the interleaving Design lock B
governs and the one the production wedge lived in.
*/
function withAdmissionDrainWait(coordinator: ProjectAdmissionCoordinator, ms: number): void {
  (coordinator as unknown as { admissionDrainWaitTimeoutMs: number }).admissionDrainWaitTimeoutMs = ms;
}

/** One candidate shaped the way the triage and scheduler lanes actually hand it over. */
function candidate(
  taskId: string,
  projectId: string,
  extras: Partial<AdmissionCandidate> = {},
): AdmissionCandidate {
  return {
    taskId,
    projectId,
    lane: "execute",
    consumesWorktree: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    start: async () => {},
    ...extras,
  };
}

function warned(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call) => String(call[0] ?? "")).join("\n");
}

afterEach(() => {
  clearPreHeldExecutorSlotsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RUFU-593 shared coordinator: bounded admission wait, eviction, and disarmament", () => {
  it("evicts a wedged read-phase drain so a waiting lane is released instead of held forever", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-wedge-read";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const readBlocked = deferred<AdmissionCandidate[]>();
    const readStarted = deferred<void>();

    // Lane 1 is the wedge: a provider refresh that never settles — the production shape of a read
    // parked on an exhausted Postgres pool.
    coordinator.registerProvider("merge", {
      projectId,
      refresh: async () => {
        readStarted.resolve();
        return readBlocked.promise;
      },
    });
    const wedged = coordinator.admitNext({ projectId, maxConcurrent: 2, claimed: () => 0 });
    await readStarted.promise;
    expect(coordinator.inspectDrainForTests(projectId)).toMatchObject({ lane: "merge", phase: "read", abandoned: false });

    // Lane 2 waits behind it. Its bound must be the thing that expires.
    withAdmissionDrainWait(coordinator, 2);
    const waiting = await coordinator.admitNext({
      projectId,
      maxConcurrent: 2,
      claimed: () => 0,
      refresh: async () => [candidate("FN-SUCCESSOR", projectId)],
    });

    // Released, and admitting nothing: the bound removes the hang, not the serialization.
    expect(waiting).toBeUndefined();
    // A read-phase wedge IS evicted — the queue must not stay stuck behind a body that can never finish.
    expect(coordinator.inspectDrainForTests(projectId)).toBeUndefined();
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(0);
    const logged = warned(warnSpy);
    expect(logged).toContain("Admission drain abandoned");
    expect(logged).toContain("lane=merge");
    expect(logged).toContain("phase=read");

    // The abandoned body, once its read finally lands, still cannot admit anything.
    readBlocked.resolve([]);
    await expect(wedged).resolves.toBeUndefined();
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(0);
  });

  it("never evicts a start-phase drain, and the waiting call admits nothing", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-wedge-start";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const startBlocked = deferred<void>();
    const started: string[] = [];

    const first = coordinator.admitNext({
      projectId,
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [
        candidate("FN-IN-FLIGHT", projectId, {
          start: async () => {
            started.push("FN-IN-FLIGHT");
            await startBlocked.promise;
          },
        }),
      ],
    });
    await vi.waitFor(() => expect(started).toEqual(["FN-IN-FLIGHT"]));
    const inFlight = coordinator.inspectDrainForTests(projectId);
    expect(inFlight).toMatchObject({ phase: "start", abandoned: false });

    withAdmissionDrainWait(coordinator, 2);
    const second = await coordinator.admitNext({
      projectId,
      maxConcurrent: 1,
      claimed: () => started.length,
      refresh: async () => [
        candidate("FN-YOUNGER", projectId, { createdAt: "2026-01-02T00:00:00.000Z", start: async () => { started.push("FN-YOUNGER"); } }),
      ],
    });

    // Released, admits nothing, and leaves the possibly-accepted handoff standing untouched.
    expect(second).toBeUndefined();
    expect(started).toEqual(["FN-IN-FLIGHT"]);
    const stillThere = coordinator.inspectDrainForTests(projectId);
    expect(stillThere).toMatchObject({ phase: "start", abandoned: false });
    expect(stillThere?.generation).toBe(inFlight?.generation);
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(1);
    const logged = warned(warnSpy);
    expect(logged).toContain("not evicting a possible in-flight handoff");
    // The two dispositions stay distinct: a start-phase release is never an abandonment.
    expect(logged).not.toContain("Admission drain abandoned");

    startBlocked.resolve();
    await expect(first).resolves.toBe("FN-IN-FLIGHT");
    coordinator.releaseReservation("FN-IN-FLIGHT");
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(0);
  });

  it("disarms an evicted drain: the resumed body acquires nothing, reserves nothing, starts nothing", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-wedge-disarmed";
    const semaphore = new AgentSemaphore(4);
    const tryAcquire = vi.spyOn(semaphore, "tryAcquire");
    const reserve = vi.fn(() => registerPreHeldExecutorSlot("FN-STALE"));
    const start = vi.fn(async () => {});
    const claimRead = deferred<number>();
    const claimStarted = deferred<void>();

    // The wedged drain gets PAST its candidate refresh and parks on the capacity read — the last await
    // before the mutation seams, so the eviction lands with a candidate already selected and capacity
    // about to be read as free.
    const stale = coordinator.admitNext({
      projectId,
      maxConcurrent: 4,
      claimed: async () => {
        claimStarted.resolve();
        return claimRead.promise;
      },
      semaphore,
      refresh: async () => [
        candidate("FN-STALE", projectId, {
          consumesWorktree: true,
          reserve: () => { reserve(); registerPreHeldExecutorSlot("FN-STALE"); },
          start,
        }),
      ],
    });
    await claimStarted.promise;
    expect(coordinator.inspectDrainForTests(projectId)).toMatchObject({ phase: "read", abandoned: false });

    withAdmissionDrainWait(coordinator, 2);
    await expect(
      coordinator.admitNext({ projectId, maxConcurrent: 4, claimed: () => 0, refresh: async () => [] }),
    ).resolves.toBeUndefined();
    expect(coordinator.inspectDrainForTests(projectId)).toBeUndefined();

    // Release the wedged capacity read AFTER the eviction. The body walks on into the seams holding a
    // selected candidate and a `0 occupied / 4 allowed` reading — exactly the state that would
    // over-admit if eviction only removed a map entry.
    claimRead.resolve(0);
    await expect(stale).resolves.toBeUndefined();

    expect(tryAcquire).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(semaphore.activeCount).toBe(0);
    expect(hasPreHeldExecutorSlot("FN-STALE")).toBe(false);
    expect(getPreHeldExecutorSlotsForTests()).toEqual([]);
    // The capacity bound the whole fix exists to preserve.
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(0);
  });

  it("keeps capacity arithmetic honest: a successor still refuses at the limit rather than over-admitting", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-wedge-limit";
    const started: string[] = [];
    const readBlocked = deferred<void>();
    const readStarted = deferred<void>();

    coordinator.registerProvider("execute", {
      projectId,
      refresh: async () => {
        readStarted.resolve();
        await readBlocked.promise;
        return [];
      },
    });
    const wedged = coordinator.admitNext({ projectId, maxConcurrent: 1, claimed: () => 0 });
    await readStarted.promise;

    withAdmissionDrainWait(coordinator, 2);
    // The project already holds its full budget: the successor must still refuse once the wedge is gone.
    const admitted = await coordinator.admitNext({
      projectId,
      maxConcurrent: 1,
      claimed: () => 1,
      refresh: async () => [candidate("FN-OVER", projectId, { start: async () => { started.push("FN-OVER"); } })],
    });

    expect(admitted).toBeUndefined();
    expect(started).toEqual([]);
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBeLessThanOrEqual(1);
    readBlocked.resolve();
    await expect(wedged).resolves.toBeUndefined();
  });

  it("does not hold the other three lanes behind one wedged lane past the admission wait", async () => {
    /*
    Symptom Verification 4's cross-lane claim, measured against the PRODUCTION constant: fake timers
    advance `ADMISSION_DRAIN_WAIT_TIMEOUT_MS` itself rather than a test-sized stand-in, so this case is
    only green while that constant is genuinely what bounds the hang.
    */
    vi.useFakeTimers();
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-wedge-four-lanes";
    const wedgedRead = deferred<void>();
    const started: string[] = [];
    coordinator.registerProvider("merge", {
      projectId,
      refresh: async () => {
        await wedgedRead.promise;
        return [];
      },
    });
    const wedged = coordinator.admitNext({ projectId, maxConcurrent: 1, claimed: () => 0 });

    // The three other pumps — planning (triage), execute (scheduler), review (merge drain) — each open
    // an admission pass while the fourth lane's drain is frozen.
    const lanes = (["planning", "execute", "review"] as const).map((lane, index) => coordinator.admitNext({
      projectId,
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [
        candidate(`FN-${lane}`, projectId, {
          lane,
          createdAt: `2026-01-0${index + 1}T00:00:00.000Z`,
          start: async () => { started.push(`FN-${lane}`); },
        }),
      ],
    }));
    let released = false;
    const watch = Promise.all(lanes).then(() => { released = true; });

    await vi.advanceTimersByTimeAsync(ADMISSION_DRAIN_WAIT_TIMEOUT_MS * 4);

    // THE symptom: no lane is still parked on the wedged drain once the bound has passed. Before the
    // fix none of these three ever settled, which is how one hung provider read froze four pumps.
    expect(released).toBe(true);
    // Release did not buy anyone a bypass: still at most one admission against a one-slot budget.
    expect(started.length).toBeLessThanOrEqual(1);
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBeLessThanOrEqual(1);
    await expect(wedged).resolves.toBeUndefined();
    for (const taskId of started) coordinator.releaseReservation(taskId);
    await watch;

    // And the wedge is CLEARED, not merely stepped around: once the frozen read lands, the very next
    // pass refreshes the same provider set and admits.
    wedgedRead.resolve();
    const unstuck = await coordinator.admitNext({
      projectId,
      maxConcurrent: 1,
      claimed: () => 0,
      refresh: async () => [candidate("FN-UNSTUCK", projectId, { lane: "planning", start: async () => { started.push("FN-UNSTUCK"); } })],
    });
    expect(unstuck).toBe("FN-UNSTUCK");
    expect(started).toContain("FN-UNSTUCK");
    coordinator.releaseReservation("FN-UNSTUCK");
  });

  it("lets a guarded pump reach its own finally on the coordinator bound alone, with no watchdog", async () => {
    /*
    The claim under test: a wedged coordinator await is what left `polling`/`active` set forever. Here
    nothing in the pump is overridden — the pump awaits the REAL coordinator, whose bound is small, and
    the pass deadline and watchdog both sit far above it. If the coordinator could still hang, this pass
    would never reach its `finally` and the guard would stay claimed, so a watchdog-driven release is
    impossible by construction rather than by assertion.
    */
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-pump-behind-wedge";
    const wedgedRead = deferred<void>();
    coordinator.registerProvider("execute", {
      projectId,
      refresh: async () => {
        await wedgedRead.promise;
        return [];
      },
    });
    const wedged = coordinator.admitNext({ projectId, maxConcurrent: 4, claimed: () => 0 });
    withAdmissionDrainWait(coordinator, 5);

    const guard = createSingleFlightGuard();
    const warnSpy = vi.fn();
    const fuseSpy = vi.fn();
    let reachedFinally = false;

    await runGuardedPass<void>({
      guard,
      ownerLabel: "pump-behind-coordinator-wedge",
      deadlineMs: 10_000,
      watchdogMs: 60_000,
      onFuse: fuseSpy,
      warn: warnSpy,
      body: async () => {
        try {
          await coordinator.admitNext({ projectId, maxConcurrent: 4, claimed: () => 0, refresh: async () => [] });
        } finally {
          reachedFinally = true;
        }
      },
    });

    expect(reachedFinally).toBe(true);
    expect(guard.state.active).toBe(false);
    expect(fuseSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    wedgedRead.resolve();
    await expect(wedged).resolves.toBeUndefined();
  });

  it("proves the disarm assertions are not vacuous: the same rig admits with no wedge standing", async () => {
    // Non-vacuity control for the disarmament case: the identical candidate rig, with no evicted drain,
    // MUST acquire, reserve, register its pre-held slot, and start. Without this, "never called" would
    // only prove the candidate walk was broken.
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-wedge-control";
    const semaphore = new AgentSemaphore(4);
    const tryAcquire = vi.spyOn(semaphore, "tryAcquire");
    const reserve = vi.fn(() => registerPreHeldExecutorSlot("FN-ADMIT"));
    const start = vi.fn(async () => {});

    const admitted = await coordinator.admitNext({
      projectId,
      maxConcurrent: 4,
      claimed: () => 0,
      semaphore,
      refresh: async () => [
        candidate("FN-ADMIT", projectId, {
          consumesWorktree: true,
          reserve: () => { reserve(); registerPreHeldExecutorSlot("FN-ADMIT"); },
          start,
        }),
      ],
    });

    expect(admitted).toBe("FN-ADMIT");
    expect(tryAcquire).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(semaphore.activeCount).toBe(1);
    expect(hasPreHeldExecutorSlot("FN-ADMIT")).toBe(true);
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(1);

    // Clean up through the real unwind path so no global pre-held registration leaks into the next
    // case. `dropPreHeldExecutorSlot` returns the GLOBAL registration and releases the reservation on
    // the shared singleton, so this instance's own reservation is returned explicitly beside it.
    expect(dropPreHeldExecutorSlot("FN-ADMIT")).toBe(true);
    coordinator.releaseReservation("FN-ADMIT");
    semaphore.release();
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(0);
  });
});
