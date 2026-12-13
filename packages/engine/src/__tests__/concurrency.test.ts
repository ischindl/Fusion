import { describe, it, expect, vi } from "vitest";
import type { Task, WorkflowIrResolverStore } from "@fusion/core";
/*
FNXC:CapacitySlotLeak 2026-09-19-04:07:
The store-backed capacity helpers are the seam that turns a planner liveness proof into a capacity
decision; these tests register probes directly instead of building a whole TriageProcessor.
*/
import { registerPlanningLivenessProbe } from "../agents/planning-liveness.js";
import { CheckoutEmptinessProver } from "../worktree/checkout-emptiness.js";
import {
  AgentSemaphore,
  ProjectAdmissionCoordinator,
  compareAdmissionCandidates,
  formatAdmissionCapacityQueuedReason,
  ScopedAgentSemaphore,
  PRIORITY_MERGE,
  PRIORITY_EXECUTE,
  PRIORITY_SPECIFY,
  clearPreHeldExecutorSlotsForTests,
  computeTopLevelConcurrencyClaimed,
  computeTopLevelConcurrencyClaimedFromStore,
  getPreHeldExecutorSlotsForTests,
  dropPreHeldExecutorSlot,
  hasPreHeldExecutorSlot,
  persistedTopLevelAgentSlots,
  persistedTopLevelAgentTaskIdsFromStore,
  persistedWorktreeHolderTaskIdsFromStore,
  recoverIdleSemaphoreLeakCandidate,
  registerPreHeldExecutorSlot,
  resolveAgentCapacityLimit,
  takePreHeldExecutorSlot,
} from "../concurrency/concurrency.js";

/*
FNXC:PumpGuardOwnership 2026-12-02-10:05 (RUFU-593):
Test seam for the bounded admission wait, mirroring `mergeBodySettleTimeoutMs`. Lowering the bound AFTER
a wedged read has started is what makes the waiter's deadline the one that expires — while the field is
steady, the wedged body's own read bound was armed earlier and always fires first, so the waiter-side
eviction branch Design lock B governs would otherwise be unreachable from a test.
*/
function withAdmissionDrainWait(coordinator: ProjectAdmissionCoordinator, ms: number): void {
  (coordinator as unknown as { admissionDrainWaitTimeoutMs: number }).admissionDrainWaitTimeoutMs = ms;
}

describe("ScopedAgentSemaphore", () => {
  it("returns only this scope's residual slots without clobbering other scopes", async () => {
    const shared = new AgentSemaphore(3);
    const projectA = new ScopedAgentSemaphore(shared);
    const projectB = new ScopedAgentSemaphore(shared);

    await projectA.acquire(PRIORITY_EXECUTE);
    await projectA.acquire(PRIORITY_MERGE);
    await projectB.acquire(PRIORITY_SPECIFY);

    expect(shared.activeCount).toBe(3);
    expect(projectA.heldCount).toBe(2);
    expect(projectB.heldCount).toBe(1);

    expect(projectA.returnAllHeldSlots()).toBe(2);

    expect(projectA.heldCount).toBe(0);
    expect(projectB.heldCount).toBe(1);
    expect(shared.activeCount).toBe(1);
    expect(shared.availableCount).toBe(2);

    projectB.release();
    expect(shared.activeCount).toBe(0);
  });

  it("is idempotent for zero-held and double residual returns without excess warnings", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const shared = new AgentSemaphore(2);
      const scope = new ScopedAgentSemaphore(shared);

      expect(scope.returnAllHeldSlots()).toBe(0);
      expect(scope.tryAcquire()).toBe(true);
      expect(scope.heldCount).toBe(1);
      expect(scope.returnAllHeldSlots()).toBe(1);
      expect(scope.returnAllHeldSlots()).toBe(0);
      scope.release();

      expect(shared.activeCount).toBe(0);
      expect(shared.availableCount).toBe(2);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("tracks run and runNested slots, and late finally releases are no-ops after residual return", async () => {
    const shared = new AgentSemaphore(4);
    const scope = new ScopedAgentSemaphore(shared);
    let releaseRun!: () => void;
    let releaseNested!: () => void;

    const runPromise = scope.run(
      () => new Promise<void>((resolve) => {
        releaseRun = resolve;
      }),
      PRIORITY_EXECUTE,
    );
    await Promise.resolve();

    const nestedPromise = scope.runNested(
      () => new Promise<void>((resolve) => {
        releaseNested = resolve;
      }),
    );
    await Promise.resolve();

    expect(scope.heldCount).toBe(2);
    expect(shared.activeCount).toBe(2);
    expect(scope.returnAllHeldSlots()).toBe(2);
    expect(shared.activeCount).toBe(0);

    releaseRun();
    releaseNested();
    await Promise.all([runPromise, nestedPromise]);

    expect(scope.heldCount).toBe(0);
    expect(shared.activeCount).toBe(0);
  });

  it("delegates queued acquisition priority through the shared pool", async () => {
    const shared = new AgentSemaphore(1);
    const low = new ScopedAgentSemaphore(shared);
    const high = new ScopedAgentSemaphore(shared);
    const order: string[] = [];

    await low.acquire(PRIORITY_SPECIFY);
    const lowWaiter = low.acquire(PRIORITY_SPECIFY).then(() => order.push("low"));
    const highWaiter = high.acquire(PRIORITY_MERGE).then(() => order.push("high"));
    await Promise.resolve();

    low.release();
    await highWaiter;
    expect(order).toEqual(["high"]);
    expect(high.heldCount).toBe(1);

    high.release();
    await lowWaiter;
    expect(order).toEqual(["high", "low"]);
    low.release();
    expect(shared.activeCount).toBe(0);
  });

  it("honors live global-limit changes across scoped project semaphores on the next acquire", async () => {
    let globalLimit = 2;
    const shared = new AgentSemaphore(() => globalLimit);
    const projectA = new ScopedAgentSemaphore(shared);
    const projectB = new ScopedAgentSemaphore(shared);

    await projectA.acquire(PRIORITY_EXECUTE);
    await projectB.acquire(PRIORITY_MERGE);
    expect(shared.snapshot()).toEqual({ activeCount: 2, waitingCount: 0, availableCount: 0, limit: 2 });

    globalLimit = 1;
    let acquired = false;
    const waiter = projectA.acquire(PRIORITY_EXECUTE).then(() => {
      acquired = true;
    });
    await Promise.resolve();

    expect(acquired).toBe(false);
    expect(shared.snapshot()).toEqual({ activeCount: 2, waitingCount: 1, availableCount: 0, limit: 1 });

    projectA.release();
    await Promise.resolve();
    expect(acquired).toBe(false);
    expect(shared.snapshot()).toEqual({ activeCount: 1, waitingCount: 1, availableCount: 0, limit: 1 });

    globalLimit = 2;
    projectB.release();
    await waiter;

    expect(acquired).toBe(true);
    expect(projectA.heldCount).toBe(1);
    expect(projectB.heldCount).toBe(0);
    expect(shared.snapshot()).toEqual({ activeCount: 1, waitingCount: 0, availableCount: 1, limit: 2 });

    projectA.release();
    expect(shared.activeCount).toBe(0);
  });

  it("reconciles only this scope's slots when another project still holds global capacity", async () => {
    const shared = new AgentSemaphore(3);
    const idleProject = new ScopedAgentSemaphore(shared);
    const activeProject = new ScopedAgentSemaphore(shared);

    await idleProject.acquire(PRIORITY_EXECUTE);
    await idleProject.acquire(PRIORITY_EXECUTE);
    await activeProject.acquire(PRIORITY_MERGE);

    const result = idleProject.reconcileActiveCount(0);

    expect(result).toEqual({ before: 2, after: 0, changed: true });
    expect(idleProject.heldCount).toBe(0);
    expect(activeProject.heldCount).toBe(1);
    expect(shared.activeCount).toBe(1);
    expect(shared.availableCount).toBe(2);

    activeProject.release();
    expect(shared.activeCount).toBe(0);
  });
});

describe("AgentSemaphore", () => {
  it("allows immediate acquire when under limit", async () => {
    const sem = new AgentSemaphore(2);
    await sem.acquire();
    expect(sem.activeCount).toBe(1);
    expect(sem.availableCount).toBe(1);
    sem.release();
    expect(sem.activeCount).toBe(0);
    expect(sem.availableCount).toBe(2);
  });

  it("FN-6423: clamps excess slot returns without breaking future acquires", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const sem = new AgentSemaphore(2);
      await sem.acquire();
      sem.release();
      sem.release();
      sem.release();

      expect(sem.activeCount).toBe(0);
      expect(sem.availableCount).toBe(2);
      expect(sem.snapshot()).toEqual({
        activeCount: 0,
        waitingCount: 0,
        availableCount: 2,
        limit: 2,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("AgentSemaphore excess slot return ignored from release");

      expect(sem.tryAcquire()).toBe(true);
      expect(sem.activeCount).toBe(1);
      sem.release();
      await sem.acquire();
      expect(sem.activeCount).toBe(1);
      sem.release();
      expect(sem.activeCount).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("queues waiters when at capacity and unblocks FIFO", async () => {
    const sem = new AgentSemaphore(1);
    await sem.acquire(); // slot taken

    const order: number[] = [];

    const p1 = sem.acquire().then(() => order.push(1));
    const p2 = sem.acquire().then(() => order.push(2));

    // Both should be waiting
    expect(sem.activeCount).toBe(1);

    // Release — first waiter should be unblocked
    sem.release();
    await p1;
    expect(order).toEqual([1]);
    expect(sem.activeCount).toBe(1);

    // Release again — second waiter
    sem.release();
    await p2;
    expect(order).toEqual([1, 2]);
    expect(sem.activeCount).toBe(1);

    sem.release();
    expect(sem.activeCount).toBe(0);
  });

  it("run() releases on success", async () => {
    const sem = new AgentSemaphore(1);
    const result = await sem.run(async () => {
      expect(sem.activeCount).toBe(1);
      return 42;
    });
    expect(result).toBe(42);
    expect(sem.activeCount).toBe(0);
  });

  it("run() releases on error", async () => {
    const sem = new AgentSemaphore(1);
    await expect(
      sem.run(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(sem.activeCount).toBe(0);
  });

  it("respects dynamic limit changes on next acquire", async () => {
    let limit = 2;
    const sem = new AgentSemaphore(() => limit);

    await sem.acquire();
    await sem.acquire();
    expect(sem.activeCount).toBe(2);
    expect(sem.availableCount).toBe(0);

    // Increase the limit — next acquire should succeed immediately
    limit = 3;
    expect(sem.availableCount).toBe(1);
    await sem.acquire();
    expect(sem.activeCount).toBe(3);

    sem.release();
    sem.release();
    sem.release();
  });

  it("blocks new acquires when limit is reduced below activeCount", async () => {
    let limit = 3;
    const sem = new AgentSemaphore(() => limit);

    await sem.acquire();
    await sem.acquire();
    expect(sem.activeCount).toBe(2);

    // Reduce limit below current active count
    limit = 1;
    expect(sem.availableCount).toBe(0);

    let acquired = false;
    const p = sem.acquire().then(() => {
      acquired = true;
    });

    // Should not have acquired yet
    await Promise.resolve(); // tick
    expect(acquired).toBe(false);

    // Release one slot — active goes from 2 to 1, still >= limit (1), so still blocked
    sem.release();
    await Promise.resolve();
    expect(acquired).toBe(false);

    // Release again — active drops to 0, which is < limit (1), so waiter unblocks
    sem.release();
    await p;
    expect(acquired).toBe(true);
    expect(sem.activeCount).toBe(1);

    sem.release();
  });

  it("activeCount and availableCount are accurate under load", async () => {
    const sem = new AgentSemaphore(3);
    expect(sem.activeCount).toBe(0);
    expect(sem.availableCount).toBe(3);
    expect(sem.limit).toBe(3);

    await sem.acquire();
    expect(sem.activeCount).toBe(1);
    expect(sem.availableCount).toBe(2);

    await sem.acquire();
    await sem.acquire();
    expect(sem.activeCount).toBe(3);
    expect(sem.availableCount).toBe(0);

    sem.release();
    expect(sem.activeCount).toBe(2);
    expect(sem.availableCount).toBe(1);

    sem.release();
    sem.release();
    expect(sem.activeCount).toBe(0);
    expect(sem.availableCount).toBe(3);
  });

  it("reports waitingCount and diagnostic snapshot", async () => {
    const sem = new AgentSemaphore(1);
    await sem.acquire();

    const waiter = sem.acquire();
    await Promise.resolve();

    expect(sem.waitingCount).toBe(1);
    expect(sem.snapshot()).toEqual({
      activeCount: 1,
      waitingCount: 1,
      availableCount: 0,
      limit: 1,
    });

    sem.release();
    await waiter;
    expect(sem.waitingCount).toBe(0);
    sem.release();
  });

  it("reconciles stale active counts down to persisted active work", async () => {
    const sem = new AgentSemaphore(2);
    await sem.acquire();
    await sem.acquire();

    const result = sem.reconcileActiveCount(0);

    expect(result).toEqual({ before: 2, after: 0, changed: true });
    expect(sem.activeCount).toBe(0);
    expect(sem.availableCount).toBe(2);
  });

  it("does not increase active counts during reconciliation", async () => {
    const sem = new AgentSemaphore(2);
    await sem.acquire();

    const result = sem.reconcileActiveCount(3);

    expect(result).toEqual({ before: 1, after: 1, changed: false });
    expect(sem.activeCount).toBe(1);
    sem.release();
  });

  it("counts persisted top-level slots with the shared in-review running-agent predicate", () => {
    const tasks = [
      { column: "in-progress", sessionFile: "/tmp/live" },
      { column: "triage", status: "planning", paused: false },
      { column: "triage", status: "planning", paused: true },
      { column: "in-review", status: "reviewing", paused: false },
      { column: "in-review", status: "merging", paused: false },
      { column: "in-review", status: "merging-pr", paused: false },
      { column: "in-review", status: "merging-fix", paused: false },
      { column: "in-review", status: "fixing", paused: false },
      { column: "in-review", status: "reviewing", paused: true },
      { column: "todo" },
    ] as Task[];

    expect(persistedTopLevelAgentSlots(tasks)).toBe(7);
  });

  it("claims only this project's live agents and pending planners", () => {
    const tasks = [
      { column: "in-progress", sessionFile: "/tmp/live" },
      { column: "triage", status: "planning", paused: false },
      { column: "triage", status: "planning", paused: false },
      { column: "triage", status: "planning", paused: false },
      { column: "triage", status: "planning", paused: false },
      { column: "todo" },
    ] as Task[];

    // 4 planning + 1 in-progress = 5 live holders (the reported over-cap symptom).
    expect(computeTopLevelConcurrencyClaimed({ tasks })).toBe(5);
    // Host semaphore activity belongs to the process-wide pool, not this
    // project's maxConcurrent accounting.
    expect(computeTopLevelConcurrencyClaimed({ tasks, semaphoreActiveCount: 2 })).toBe(5);
    expect(computeTopLevelConcurrencyClaimed({ tasks: [], semaphoreActiveCount: 3, pendingSpecifyCount: 2 })).toBe(2);
    expect(computeTopLevelConcurrencyClaimed({ tasks: [], semaphoreActiveCount: 1, pendingSpecifyCount: 2 })).toBe(2);
  });

  it("hands off pre-held executor slots without double-registering", () => {
    clearPreHeldExecutorSlotsForTests();
    const sem = new AgentSemaphore(2);
    expect(sem.tryAcquire()).toBe(true);
    registerPreHeldExecutorSlot("FN-1");
    expect(hasPreHeldExecutorSlot("FN-1")).toBe(true);

    expect(takePreHeldExecutorSlot("FN-1")).toBe(true);
    expect(hasPreHeldExecutorSlot("FN-1")).toBe(false);
    expect(takePreHeldExecutorSlot("FN-1")).toBe(false);

    /*
    FNXC:CapacityModel 2026-07-29-13:20: the failed-dispatch path releases the
    REGISTRY ENTRY; the semaphore half moved to the call sites that own the
    reference. The surviving contract is that a failed dispatch leaves nothing a
    later pass could "take".
    */
    registerPreHeldExecutorSlot("FN-2");
    dropPreHeldExecutorSlot("FN-2");
    expect(hasPreHeldExecutorSlot("FN-2")).toBe(false);
    sem.release();
    clearPreHeldExecutorSlotsForTests();
  });

  /*
  FNXC:GlobalConcurrencyControls 2026-07-15-02:55:
  Graph fallback re-registers a scheduler pre-held slot for the legacy execute path. That registration must always be either take()n (legacy agent work under runWithExecutorSemaphore) or drop()ped on early exits. A re-register without a subsequent take/drop is the permanent global-capacity leak Greptile P1 (PR #2107) caught: activeCount stays inflated while the task is no longer holding work.
  */
  it("treats graph→legacy re-register as a leak unless take or drop follows", () => {
    clearPreHeldExecutorSlotsForTests();
    const sem = new AgentSemaphore(1);
    expect(sem.tryAcquire()).toBe(true);
    // Scheduler reserved the slot before todo→in-progress.
    registerPreHeldExecutorSlot("FN-LEGACY-HANDOFF");

    // Graph claims then re-registers for legacy (transferPreHeldToLegacy).
    expect(takePreHeldExecutorSlot("FN-LEGACY-HANDOFF")).toBe(true);
    registerPreHeldExecutorSlot("FN-LEGACY-HANDOFF");
    expect(hasPreHeldExecutorSlot("FN-LEGACY-HANDOFF")).toBe(true);
    expect(sem.activeCount).toBe(1);

    // Authoritative / work-engine / heartbeat-defer early returns must drop, not leave the registration.
    dropPreHeldExecutorSlot("FN-LEGACY-HANDOFF");
    expect(hasPreHeldExecutorSlot("FN-LEGACY-HANDOFF")).toBe(false);
    sem.release();
    expect(sem.activeCount).toBe(0);

    // Happy path: re-register then take + release (runWithExecutorSemaphore contract).
    expect(sem.tryAcquire()).toBe(true);
    registerPreHeldExecutorSlot("FN-LEGACY-TAKE");
    expect(takePreHeldExecutorSlot("FN-LEGACY-TAKE")).toBe(true);
    expect(hasPreHeldExecutorSlot("FN-LEGACY-TAKE")).toBe(false);
    sem.release();
    expect(sem.activeCount).toBe(0);
    // Second drop after take is a no-op — safe for execute()'s outer finally belt-and-suspenders.
    dropPreHeldExecutorSlot("FN-LEGACY-TAKE");
    expect(hasPreHeldExecutorSlot("FN-LEGACY-TAKE")).toBe(false);
    clearPreHeldExecutorSlotsForTests();
  });

  /*
  FNXC:GlobalConcurrencyControls 2026-07-15-03:50:
  Scheduler hold/release: tryAcquire + register before the column move; if the move fails the
  prep release() lambda must dropPreHeldExecutorSlot so activeCount returns to zero. Without
  that cleanup a failed dispatch permanently shrinks global capacity.
  */
  it("releases pre-held semaphore when scheduler dispatch prep release() runs (move failure)", () => {
    clearPreHeldExecutorSlotsForTests();
    const sem = new AgentSemaphore(2);
    expect(sem.tryAcquire()).toBe(true);
    registerPreHeldExecutorSlot("FN-MOVE-FAIL");
    expect(hasPreHeldExecutorSlot("FN-MOVE-FAIL")).toBe(true);
    expect(sem.activeCount).toBe(1);

    // Mirrors scheduler.ts prep.release() after a failed/aborted hold release.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      dropPreHeldExecutorSlot("FN-MOVE-FAIL");
    };
    release();
    release(); // idempotent

    expect(hasPreHeldExecutorSlot("FN-MOVE-FAIL")).toBe(false);
    clearPreHeldExecutorSlotsForTests();
  });

  it("recovers idle semaphore leaks only after a stable persisted-idle window", async () => {
    const sem = new AgentSemaphore(2);
    await sem.acquire();
    const tasks: Task[] = [];

    const first = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: null,
      nowMs: 1_000,
    });
    expect(first).toEqual({ candidateSinceMs: 1_000 });
    expect(sem.activeCount).toBe(1);

    const early = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: first.candidateSinceMs,
      nowMs: 5_000,
    });
    expect(early).toEqual({ candidateSinceMs: 1_000 });
    expect(sem.activeCount).toBe(1);

    const repaired = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: early.candidateSinceMs,
      nowMs: 6_001,
    });
    expect(repaired).toEqual({
      candidateSinceMs: null,
      reconciliation: { before: 1, after: 0, changed: true },
    });
    expect(sem.activeCount).toBe(0);
  });

  it("does not recover while callers report in-flight work not yet persisted", async () => {
    const sem = new AgentSemaphore(2);
    await sem.acquire();

    const result = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks: [],
      candidateSinceMs: Date.now() - 6_000,
      inFlightCount: 1,
      nowMs: Date.now(),
    });

    expect(result).toEqual({ candidateSinceMs: null });
    expect(sem.activeCount).toBe(1);
    sem.release();
  });

  /*
  FNXC:GlobalConcurrencyControls 2026-07-16-00:00:
  The idle-only valve never fired when a few zombie in-progress rows kept
  persistedActive nonzero, so slots leaked by abnormal teardown accumulated
  until activeCount pinned the limit and the engine sat idle until restart.
  The generalized valve clamps to the persisted+in-flight bound after the
  (long) stale-excess window while leaving legitimate nested overshoot alone.
  */
  it("recovers stale excess above the persisted bound after the stale-excess window", async () => {
    const sem = new AgentSemaphore(8);
    for (let i = 0; i < 6; i++) await sem.acquire();
    // Two genuinely running tasks persist; four held slots are leaked.
    const tasks = [
      { column: "in-progress", sessionFile: "/tmp/live" },
      { column: "in-progress", sessionFile: "/tmp/live" },
    ] as Task[];

    const first = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: null,
      nowMs: 1_000,
    });
    expect(first).toEqual({ candidateSinceMs: 1_000 });
    expect(sem.activeCount).toBe(6);

    // Idle 5s window elapsed — but bound > 0, so the long window governs.
    const early = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: first.candidateSinceMs,
      nowMs: 6_001,
    });
    expect(early).toEqual({ candidateSinceMs: 1_000 });
    expect(sem.activeCount).toBe(6);

    const repaired = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: early.candidateSinceMs,
      nowMs: 1_000 + 600_001,
    });
    expect(repaired).toEqual({
      candidateSinceMs: null,
      reconciliation: { before: 6, after: 2, changed: true },
    });
    expect(sem.activeCount).toBe(2);
  });

  /*
  FNXC:GlobalConcurrencyControls 2026-07-17-00:00:
  Greptile PR #2265 ("Candidate Outlives Slot Ownership"): a pure nested
  overshoot is legitimate work above the persisted bound and must never become a
  stale-excess candidate. Recovery excludes `nestedActiveCount` from the excess,
  so a nested run — however long it runs — never arms the repair timer.
  */
  it("never treats a pure nested overshoot as a stale-excess candidate", async () => {
    const sem = new AgentSemaphore(4);
    await sem.acquire();
    sem.acquireNestedSlot(); // legitimate nested overshoot: active=2, persisted=1
    const tasks = [{ column: "in-progress", sessionFile: "/tmp/live" }] as Task[];

    const candidate = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: null,
      nowMs: 1_000,
    });
    // active(2) == bound(1) + nested(1) → no reclaimable excess, no candidate.
    expect(candidate).toEqual({ candidateSinceMs: null });

    // Even well past the long stale window the nested slot is untouched.
    const stillClean = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: null,
      nowMs: 1_000 + 600_001,
    });
    expect(stillClean).toEqual({ candidateSinceMs: null });
    expect(sem.activeCount).toBe(2);

    sem.releaseNestedSlot();
    expect(sem.activeCount).toBe(1);
    sem.release();
  });

  /*
  FNXC:GlobalConcurrencyControls 2026-07-17-00:00:
  Greptile PR #2265 ("Candidate Outlives Slot Ownership"): when a leaked slot
  keeps the excess continuously positive, a live nested run that starts mid-window
  must NOT be reclaimed with the leaked slot. Recovery clamps only to
  `bound + nestedActiveCount`, so exactly the leaked slot is removed and the live
  nested run survives.
  */
  it("reclaims only the leaked slot, never a coexisting live nested run", async () => {
    const sem = new AgentSemaphore(8);
    for (let i = 0; i < 5; i++) await sem.acquire(); // 5 persisted running tasks
    await sem.acquire(); // 1 leaked slot (no persisted task backs it)
    sem.acquireNestedSlot(); // live nested run starts: active=7, nested=1
    const tasks = Array.from({ length: 5 }, () => ({ column: "in-progress", sessionFile: "/tmp/live" })) as Task[];

    const first = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: null,
      nowMs: 1_000,
    });
    // active(7) - (bound 5 + nested 1) = 1 leaked → candidate armed.
    expect(first).toEqual({ candidateSinceMs: 1_000 });

    const repaired = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks,
      candidateSinceMs: first.candidateSinceMs,
      nowMs: 1_000 + 600_001,
    });
    // Clamp to bound + nested = 6: the leaked slot is dropped, the nested run kept.
    expect(repaired).toEqual({
      candidateSinceMs: null,
      reconciliation: { before: 7, after: 6, changed: true },
    });
    expect(sem.activeCount).toBe(6);
    expect(sem.nestedActiveCount).toBe(1);

    sem.releaseNestedSlot(); // nested run finishes cleanly → back to the 5 persisted
    expect(sem.activeCount).toBe(5);
    for (let i = 0; i < 5; i++) sem.release();
  });

  it("counts caller in-flight sessions into the stale-excess bound", async () => {
    const sem = new AgentSemaphore(4);
    await sem.acquire();
    await sem.acquire();
    // One persisted running task + one triage in-flight session account for
    // both held slots — no excess, no candidate.
    const result = recoverIdleSemaphoreLeakCandidate({
      semaphore: sem,
      tasks: [{ column: "in-progress", sessionFile: "/tmp/live" }] as Task[],
      candidateSinceMs: 999,
      inFlightCount: 1,
      nowMs: 700_000,
    });
    expect(result).toEqual({ candidateSinceMs: null });
    expect(sem.activeCount).toBe(2);
    sem.release();
    sem.release();
  });

  it("run() gates concurrent calls", async () => {
    const sem = new AgentSemaphore(2);
    let concurrent = 0;
    let maxConcurrent = 0;

    const task = () =>
      sem.run(async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        // Yield to allow other tasks to attempt to run
        await new Promise((r) => setTimeout(r, 10));
        concurrent--;
      });

    await Promise.all([task(), task(), task(), task(), task()]);
    expect(maxConcurrent).toBe(2);
    expect(sem.activeCount).toBe(0);
  });

  it("integration: simulates triage-like usage with semaphore.run()", async () => {
    const sem = new AgentSemaphore(1);
    let concurrent = 0;
    let maxConcurrent = 0;

    // Simulate two specifyTask-like calls that would normally run in parallel
    const specifyTask = async () => {
      const agentWork = async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 10));
        concurrent--;
      };
      await sem.run(agentWork);
    };

    await Promise.all([specifyTask(), specifyTask(), specifyTask()]);
    expect(maxConcurrent).toBe(1);
    expect(sem.activeCount).toBe(0);
  });

  it("integration: simulates merge-like usage with semaphore.run()", async () => {
    const sem = new AgentSemaphore(1);
    let concurrent = 0;
    let maxConcurrent = 0;

    // Simulate serialized merge queue where each merge also goes through semaphore
    const rawMerge = async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 10));
      concurrent--;
    };
    const onMerge = () => sem.run(rawMerge);

    await Promise.all([onMerge(), onMerge(), onMerge()]);
    expect(maxConcurrent).toBe(1);
    expect(sem.activeCount).toBe(0);
  });

  it("keeps executor-style write sections within the configured execute concurrency", async () => {
    const sem = new AgentSemaphore(2);
    let concurrentWrites = 0;
    let maxConcurrentWrites = 0;

    const performWrite = (taskId: string) =>
      sem.run(async () => {
        concurrentWrites += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, concurrentWrites);
        await new Promise((resolve) => setTimeout(resolve, 10));
        concurrentWrites -= 1;
        return taskId;
      }, PRIORITY_EXECUTE);

    const completed = await Promise.all([
      performWrite("FN-1"),
      performWrite("FN-2"),
      performWrite("FN-3"),
      performWrite("FN-4"),
    ]);

    expect(completed).toEqual(["FN-1", "FN-2", "FN-3", "FN-4"]);
    expect(maxConcurrentWrites).toBe(2);
    expect(sem.activeCount).toBe(0);
  });

  it("integration: shared semaphore limits triage + execution + merge together", async () => {
    const sem = new AgentSemaphore(2);
    let concurrent = 0;
    let maxConcurrent = 0;

    const simulateAgent = () =>
      sem.run(async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 10));
        concurrent--;
      });

    // Simulate mixed activity: 2 triage + 2 execution + 2 merge = 6 total
    await Promise.all([
      simulateAgent(), // triage
      simulateAgent(), // triage
      simulateAgent(), // execution
      simulateAgent(), // execution
      simulateAgent(), // merge
      simulateAgent(), // merge
    ]);

    // Should never exceed 2 concurrent despite 6 tasks
    expect(maxConcurrent).toBe(2);
    expect(sem.activeCount).toBe(0);
  });

  it("integration: semaphore is optional (no-op when absent)", async () => {
    const opts: { semaphore?: AgentSemaphore } = {};
    let ran = false;

    const agentWork = async () => {
      ran = true;
    };

    if (opts.semaphore) {
      await opts.semaphore.run(agentWork);
    } else {
      await agentWork();
    }

    expect(ran).toBe(true);
  });

  // ── Priority scheduling tests ──────────────────────────────────────

  it("priority: highest-priority waiter is served first when slot is released", async () => {
    const sem = new AgentSemaphore(1);
    await sem.acquire(); // fill the single slot

    const order: string[] = [];

    // Queue three waiters in non-priority order: specify, merge, execute
    const pSpecify = sem.acquire(PRIORITY_SPECIFY).then(() => order.push("specify"));
    const pMerge = sem.acquire(PRIORITY_MERGE).then(() => order.push("merge"));
    const pExecute = sem.acquire(PRIORITY_EXECUTE).then(() => order.push("execute"));

    // Release slots one at a time and observe drain order
    sem.release();
    await pMerge;
    expect(order).toEqual(["merge"]);

    sem.release();
    await pExecute;
    expect(order).toEqual(["merge", "execute"]);

    sem.release();
    await pSpecify;
    expect(order).toEqual(["merge", "execute", "specify"]);

    sem.release(); // cleanup
    expect(sem.activeCount).toBe(0);
  });

  it("priority: FIFO order is preserved among equal-priority waiters", async () => {
    const sem = new AgentSemaphore(1);
    await sem.acquire(); // fill the slot

    const order: number[] = [];

    const p1 = sem.acquire(PRIORITY_EXECUTE).then(() => order.push(1));
    const p2 = sem.acquire(PRIORITY_EXECUTE).then(() => order.push(2));
    const p3 = sem.acquire(PRIORITY_EXECUTE).then(() => order.push(3));

    sem.release();
    await p1;
    sem.release();
    await p2;
    sem.release();
    await p3;

    expect(order).toEqual([1, 2, 3]);
    sem.release();
  });

  it("priority: run() forwards priority to acquire()", async () => {
    const sem = new AgentSemaphore(1);
    await sem.acquire(); // fill the slot

    const order: string[] = [];

    const pLow = sem.run(async () => { order.push("low"); }, PRIORITY_SPECIFY);
    const pHigh = sem.run(async () => { order.push("high"); }, PRIORITY_MERGE);

    // Release — high priority should go first, then its run() releases the
    // slot automatically, allowing the low-priority waiter to proceed.
    sem.release();
    await pHigh;
    await pLow;
    expect(order).toEqual(["high", "low"]);
    expect(sem.activeCount).toBe(0);
  });

  it("priority: mixed-priority integration — 1 slot, arbitrary enqueue order, correct drain", async () => {
    const sem = new AgentSemaphore(1);
    await sem.acquire(); // hold the single slot

    const order: string[] = [];

    // Enqueue in a scrambled order: execute, specify, merge, specify, execute, merge
    const promises = [
      sem.acquire(PRIORITY_EXECUTE).then(() => { order.push("execute-1"); }),
      sem.acquire(PRIORITY_SPECIFY).then(() => { order.push("specify-1"); }),
      sem.acquire(PRIORITY_MERGE).then(() => { order.push("merge-1"); }),
      sem.acquire(PRIORITY_SPECIFY).then(() => { order.push("specify-2"); }),
      sem.acquire(PRIORITY_EXECUTE).then(() => { order.push("execute-2"); }),
      sem.acquire(PRIORITY_MERGE).then(() => { order.push("merge-2"); }),
    ];

    // Expected drain order:
    // merge-1, merge-2 (highest, FIFO within),
    // execute-1, execute-2 (middle, FIFO within),
    // specify-1, specify-2 (lowest, FIFO within)
    for (let i = 0; i < 6; i++) {
      sem.release();
      // Wait for the next promise to settle
      await Promise.resolve();
      await Promise.resolve();
    }

    await Promise.all(promises);

    expect(order).toEqual([
      "merge-1", "merge-2",
      "execute-1", "execute-2",
      "specify-1", "specify-2",
    ]);

    sem.release(); // cleanup
    expect(sem.activeCount).toBe(0);
  });

  it("priority constants have correct values", () => {
    expect(PRIORITY_MERGE).toBe(2);
    expect(PRIORITY_EXECUTE).toBe(1);
    expect(PRIORITY_SPECIFY).toBe(0);
    expect(PRIORITY_MERGE).toBeGreaterThan(PRIORITY_EXECUTE);
    expect(PRIORITY_EXECUTE).toBeGreaterThan(PRIORITY_SPECIFY);
  });

  it("priority: default priority (no argument) behaves as PRIORITY_SPECIFY (0)", async () => {
    const sem = new AgentSemaphore(1);
    await sem.acquire(); // fill the slot

    const order: string[] = [];

    // acquire() with no priority arg — should be treated as 0
    const pDefault = sem.acquire().then(() => order.push("default"));
    const pMerge = sem.acquire(PRIORITY_MERGE).then(() => order.push("merge"));

    sem.release();
    await pMerge;
    expect(order).toEqual(["merge"]);

    sem.release();
    await pDefault;
    expect(order).toEqual(["merge", "default"]);

    sem.release();
  });
});

// ─── Semaphore Resilience Tests (FN-978) ─────────────────────────────────────
describe("AgentSemaphore resilience (FN-978)", () => {
  it("defaults to limit=1 when getter returns undefined", () => {
    const sem = new AgentSemaphore(() => undefined as any);
    // Should use minimum limit of 1
    expect(sem.limit).toBe(1);
    // availableCount returns 0 for invalid limits (defensive)
    expect(sem.availableCount).toBe(0);
  });

  it("defaults to limit=1 when getter returns 0", () => {
    const sem = new AgentSemaphore(0);
    expect(sem.limit).toBe(1);
    expect(sem.availableCount).toBe(0);
  });

  it("defaults to limit=1 when getter returns negative", () => {
    const sem = new AgentSemaphore(-1);
    expect(sem.limit).toBe(1);
    expect(sem.availableCount).toBe(0);
  });

  it("defaults to limit=1 when getter returns NaN", () => {
    const sem = new AgentSemaphore(() => NaN);
    expect(sem.limit).toBe(1);
    expect(sem.availableCount).toBe(0);
  });

  it("allows acquire even when limit getter returns undefined", async () => {
    const sem = new AgentSemaphore(() => undefined as any);
    // Should not block indefinitely
    await sem.acquire();
    expect(sem.activeCount).toBe(1);
    sem.release();
    expect(sem.activeCount).toBe(0);
  });

  it("drains waiters correctly when limit changes from invalid to valid", async () => {
    let limit = 0;
    const sem = new AgentSemaphore(() => limit);

    // With limit=0, availableCount should be 0 (raw limit is invalid)
    expect(sem.limit).toBe(1); // guarded getter returns min 1
    expect(sem.availableCount).toBe(0); // raw limit is 0, so 0

    // But acquire uses the guarded limit (1), so it should work
    await sem.acquire();
    expect(sem.activeCount).toBe(1);
    sem.release();
    expect(sem.activeCount).toBe(0);
  });

  it("handles limit changing dynamically", async () => {
    let limit = 2;
    const sem = new AgentSemaphore(() => limit);

    // Acquire 2 slots
    await sem.acquire();
    await sem.acquire();
    expect(sem.activeCount).toBe(2);

    // Reduce limit to 1
    limit = 1;
    // Available should be 0 (1-2, clamped to 0)
    expect(sem.availableCount).toBe(0);

    // Release one — active goes from 2 to 1, drain checks limit=1, active=1 → no more drain
    sem.release();
    expect(sem.activeCount).toBe(1);

    // Release the second one
    sem.release();
    expect(sem.activeCount).toBe(0);
  });
});


describe("ProjectAdmissionCoordinator", () => {
  it("clears test-only coordinator and pre-held state across every shared category", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-reset";
    let resolveClaim!: (value: number) => void;
    const pendingClaim = new Promise<number>((resolve) => { resolveClaim = resolve; });

    const drainingReservation = coordinator.reserveIfAvailable({
      projectId,
      taskId: "FN-DRAINING",
      consumesWorktree: false,
      maxConcurrent: 4,
      claimed: () => pendingClaim,
    });
    await Promise.resolve();
    expect(coordinator.inspectProjectStateForTests(projectId).draining).toBe(true);

    resolveClaim(0);
    await drainingReservation;
    expect(coordinator.inspectProjectStateForTests(projectId)).toMatchObject({
      reservedCount: 1,
      draining: false,
    });

    coordinator.registerProvider("specify:project-reset", {
      projectId,
      refresh: async () => [],
    });
    expect(coordinator.inspectProjectStateForTests(projectId).providerIds)
      .toContain("specify:project-reset");

    coordinator.clearReservationsForTests();
    expect(coordinator.inspectProjectStateForTests(projectId)).toEqual({
      reservedCount: 0,
      reservedWorktreeCount: 0,
      draining: false,
      providerIds: [],
    });
    expect(await coordinator.reserveIfAvailable({
      projectId,
      taskId: "FN-AFTER-DRAINING-RESET",
      consumesWorktree: false,
      maxConcurrent: 1,
      claimed: () => 0,
    })).toBe(true);
    coordinator.clearReservationsForTests();
    coordinator.registerProvider("specify:project-reset", {
      projectId,
      refresh: async () => [],
    });
    expect(coordinator.inspectProjectStateForTests(projectId).providerIds)
      .toEqual(["specify:project-reset"]);

    registerPreHeldExecutorSlot("FN-PREHELD-RESET");
    expect(getPreHeldExecutorSlotsForTests()).toContain("FN-PREHELD-RESET");
    clearPreHeldExecutorSlotsForTests();
    expect(getPreHeldExecutorSlotsForTests()).toEqual([]);
  });

  /* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 deleted the review→execute→planning rank, so the
     single remaining slot now goes to the OLDEST waiting card whatever its lane. */
  it("gives the final active-task slot to the oldest candidate across every lane", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const started: string[] = [];
    const activeTaskLimit = resolveAgentCapacityLimit({ maxConcurrent: 12 });

    for (const [lane, taskId, createdAt] of [
      ["planning", "FN-PLANNING", "2026-01-01T00:00:00.000Z"],
      ["execute", "FN-EXECUTE", "2026-01-02T00:00:00.000Z"],
      ["review", "FN-MERGE", "2026-01-03T00:00:00.000Z"],
    ] as const) {
      coordinator.registerProvider(lane, {
        projectId: "project-a",
        refresh: async () => [{
          taskId,
          projectId: "project-a",
          lane,
          consumesWorktree: lane === "execute",
          createdAt,
          start: async () => { started.push(taskId); },
        }],
      });
    }

    expect(await coordinator.admitNext({
      projectId: "project-a",
      maxConcurrent: activeTaskLimit,
      claimed: () => 11,
    })).toBe("FN-PLANNING");
    expect(await coordinator.reserveIfAvailable({
      projectId: "project-a",
      taskId: "FN-DIRECT-SCHEDULER",
      consumesWorktree: true,
      maxConcurrent: activeTaskLimit,
      claimed: () => 11,
    })).toBe(false);
    expect(started).toEqual(["FN-PLANNING"]);

    // Once the selected task is durably live, its matching reservation is the
    // same slot—not a second occupant—so the next real slot remains usable.
    expect(await coordinator.reserveIfAvailable({
      projectId: "project-a",
      taskId: "FN-DIRECT-SCHEDULER",
      consumesWorktree: true,
      maxConcurrent: 13,
      claimed: () => 12,
      claimedTaskIds: () => ["FN-PLANNING"],
    })).toBe(true);

    coordinator.releaseReservation("FN-DIRECT-SCHEDULER");
    coordinator.releaseReservation("FN-PLANNING");
  });

  it("does not lose a holder that transfers from reservation to durable state during a claim read", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    expect(await coordinator.reserveIfAvailable({
      projectId: "project-transfer",
      taskId: "FN-HANDOFF",
      consumesWorktree: false,
      maxConcurrent: 1,
      claimed: () => 0,
    })).toBe(true);

    let finishSnapshot!: () => void;
    const snapshotBlocked = new Promise<void>((resolve) => { finishSnapshot = resolve; });
    let snapshotStarted!: () => void;
    const snapshotDidStart = new Promise<void>((resolve) => { snapshotStarted = resolve; });
    const candidate = coordinator.reserveIfAvailable({
      projectId: "project-transfer",
      taskId: "FN-CANDIDATE",
      consumesWorktree: false,
      maxConcurrent: 1,
      claimed: async () => {
        snapshotStarted();
        await snapshotBlocked;
        // This is the pre-persistence snapshot: the handoff is not durable in it yet.
        return 0;
      },
      claimedTaskIds: () => [],
    });

    await snapshotDidStart;
    // The handoff becomes durable and releases its transient reservation while the stale read is open.
    coordinator.releaseReservation("FN-HANDOFF");
    finishSnapshot();

    expect(await candidate).toBe(false);
    coordinator.releaseReservation("FN-CANDIDATE");
  });

  it("evaluates a waiting admission claim only after the prior project drain finishes", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    let releaseDrain!: () => void;
    const drainBlocked = new Promise<void>((resolve) => { releaseDrain = resolve; });
    let drainStarted!: () => void;
    const drainDidStart = new Promise<void>((resolve) => { drainStarted = resolve; });
    const first = coordinator.reserveIfAvailable({
      projectId: "project-serialized-snapshot",
      taskId: "FN-BLOCKER",
      consumesWorktree: false,
      maxConcurrent: 0,
      claimed: async () => {
        drainStarted();
        await drainBlocked;
        return 0;
      },
    });
    await drainDidStart;

    const freshClaim = vi.fn(() => 1);
    const second = coordinator.reserveIfAvailable({
      projectId: "project-serialized-snapshot",
      taskId: "FN-WAITING",
      consumesWorktree: false,
      maxConcurrent: 1,
      claimed: freshClaim,
    });
    await Promise.resolve();
    expect(freshClaim).not.toHaveBeenCalled();

    releaseDrain();
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(freshClaim).toHaveBeenCalledOnce();
  });

  /*
  FNXC:PumpGuardOwnership 2026-12-02-10:05 (RUFU-593):
  Bound-firing companion for the serialization case above, which proves the WAIT ends when the prior
  drain finishes. This one proves what happens when it never does — the production shape of the 113
  force-opens, where a provider/claim read parked on an exhausted pool held every other lane's next
  pass behind it forever. The bound must release the waiter WITHOUT letting it overtake the
  per-project serialization it was waiting behind: the caller's own claim is still never evaluated,
  and the abandoned body is still incapable of reserving.
  */
  it("releases a waiting compat claim at the bound when the prior drain never finishes, and never past the serialization", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-wedge-compat";
    let drainStarted!: () => void;
    const drainDidStart = new Promise<void>((resolve) => { drainStarted = resolve; });

    // The prior drain's capacity read never settles. Its own read bound is the production 30 s, so the
    // lowered bound below is the WAITER's — the interleaving Design lock B decides.
    const wedged = coordinator.reserveIfAvailable({
      projectId,
      taskId: "FN-BLOCKER",
      consumesWorktree: false,
      maxConcurrent: 1,
      claimed: async () => {
        drainStarted();
        return new Promise<number>(() => {});
      },
    });
    await drainDidStart;
    expect(coordinator.inspectDrainForTests(projectId)).toMatchObject({ phase: "read", abandoned: false });

    withAdmissionDrainWait(coordinator, 2);
    const freshClaim = vi.fn(() => 1);
    const waiting = await coordinator.reserveIfAvailable({
      projectId,
      taskId: "FN-WAITING",
      consumesWorktree: false,
      maxConcurrent: 1,
      claimed: freshClaim,
    });

    // Released — but released as a refusal, with its own claim never read.
    expect(waiting).toBe(false);
    expect(freshClaim).not.toHaveBeenCalled();
    // The read-phase wedge is evicted, so the project is not serialized behind a body that can never finish.
    expect(coordinator.inspectDrainForTests(projectId)).toBeUndefined();
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(0);

    // The queue actually moves: the next call runs its own drain and answers honestly.
    await expect(coordinator.reserveIfAvailable({
      projectId,
      taskId: "FN-NEXT",
      consumesWorktree: false,
      maxConcurrent: 1,
      claimed: () => 0,
    })).resolves.toBe(true);
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(1);
    coordinator.releaseReservation("FN-NEXT");
    // And the evicted body is disarmed: it can never take the reservation it was computing toward.
    expect(await Promise.race([
      wedged.then(() => "settled"),
      Promise.resolve("held"),
    ])).toBe("held");
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(0);
  });

  it("admits the oldest same-project candidate atomically and partitions projects", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const started: string[] = [];
    const candidates = [
      { taskId: "FN-20", projectId: "a", lane: "execute" as const, consumesWorktree: true, createdAt: "2026-01-02T00:00:00.000Z", start: async () => { started.push("new"); } },
      { taskId: "FN-10", projectId: "a", lane: "execute" as const, consumesWorktree: true, createdAt: "2026-01-01T00:00:00.000Z", start: async () => { started.push("old"); } },
      { taskId: "FN-1", projectId: "b", lane: "execute" as const, consumesWorktree: true, createdAt: "2026-01-03T00:00:00.000Z", start: async () => { started.push("other-project"); } },
    ];
    const sem = new AgentSemaphore(2);
    await Promise.all([
      coordinator.admitNext({ projectId: "a", maxConcurrent: 1, claimed: () => 0, refresh: async () => candidates, semaphore: sem }),
      coordinator.admitNext({ projectId: "a", maxConcurrent: 1, claimed: () => started.length, refresh: async () => candidates, semaphore: sem }),
    ]);
    expect(started).toEqual(["old"]);
    sem.release();
    await coordinator.admitNext({ projectId: "b", maxConcurrent: 1, claimed: () => 0, refresh: async () => candidates, semaphore: sem });
    expect(started).toEqual(["old", "other-project"]);
  });

  /*
  FNXC:ConcurrencyAdmission 2026-07-26-09:45:
  Regression for the planning-starvation half of the FN-8600 incident: a card sat "Queued to plan"
  while capacity was free, because admitNext only ever evaluated candidates[0]. When the oldest
  candidate's lane declines the handoff, younger work in another lane must still be admitted.

  Invariant under test (not just the reported repro): a declining candidate is SKIPPED, not
  vetoing; age order is still respected among the candidates that can start; the declined
  candidate's reservation and host slot are fully returned; and a single call still admits at most
  one task.
  */
  it("skips candidates whose lane declines and admits the next oldest instead", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const semaphore = new AgentSemaphore(4);
    const started: string[] = [];

    const admitted = await coordinator.admitNext({
      projectId: "project-a",
      maxConcurrent: 4,
      claimed: () => 0,
      semaphore,
      refresh: async () => [
        // Oldest, but its lane cannot start it (e.g. a merge id no longer queued).
        {
          taskId: "FN-OLDEST", projectId: "project-a", lane: "review", consumesWorktree: false, createdAt: "2026-01-01T00:00:00.000Z",
          start: async () => { started.push("FN-OLDEST"); return false; },
        },
        // Also declines — proves the walk continues past more than one.
        {
          taskId: "FN-MIDDLE", projectId: "project-a", lane: "review", consumesWorktree: false, createdAt: "2026-01-02T00:00:00.000Z",
          start: async () => { started.push("FN-MIDDLE"); return false; },
        },
        // The planning candidate that was starving behind them.
        {
          taskId: "FN-PLANNING", projectId: "project-a", lane: "planning", consumesWorktree: false, createdAt: "2026-01-03T00:00:00.000Z",
          start: async () => { started.push("FN-PLANNING"); },
        },
        // Younger still: must NOT be admitted, so skipping never becomes overtaking.
        {
          taskId: "FN-YOUNGEST", projectId: "project-a", lane: "planning", consumesWorktree: false, createdAt: "2026-01-04T00:00:00.000Z",
          start: async () => { started.push("FN-YOUNGEST"); },
        },
      ],
    });

    expect(admitted).toBe("FN-PLANNING");
    expect(started).toEqual(["FN-OLDEST", "FN-MIDDLE", "FN-PLANNING"]);
    // Exactly one host slot is held — by the admitted task, not the decliners.
    expect(semaphore.activeCount).toBe(1);

    coordinator.releaseReservation("FN-PLANNING");
    semaphore.release();
    expect(semaphore.activeCount).toBe(0);
  });

  /*
  FNXC:ConcurrencyAdmission 2026-07-26-10:35:
  Compatibility shims have no `tryAcquire`, so they never take a host slot. Releasing one anyway
  returns capacity nobody held — `returnSlot` decrements `_active` and drains a waiter regardless.
  Walking past decliners would repeat that once per decliner, so N decliners could free N phantom
  slots and push concurrency past maxConcurrent.
  */
  it("does not release phantom host slots when the semaphore shim cannot reserve", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const releases: number[] = [];
    // A pre-tryAcquire shim: release only, no tryAcquire.
    const shim = { release: () => { releases.push(1); } };

    const admitted = await coordinator.admitNext({
      projectId: "project-shim",
      maxConcurrent: 4,
      claimed: () => 0,
      semaphore: shim as unknown as Parameters<ProjectAdmissionCoordinator["admitNext"]>[0]["semaphore"],
      refresh: async () => [
        { taskId: "FN-A", projectId: "project-shim", lane: "execute", consumesWorktree: true, createdAt: "2026-01-01T00:00:00.000Z", start: async () => false },
        { taskId: "FN-B", projectId: "project-shim", lane: "execute", consumesWorktree: true, createdAt: "2026-01-02T00:00:00.000Z", start: async () => false },
        { taskId: "FN-C", projectId: "project-shim", lane: "execute", consumesWorktree: true, createdAt: "2026-01-03T00:00:00.000Z", start: async () => undefined },
      ],
    });

    expect(admitted).toBe("FN-C");
    // Two decliners must not have produced two unmatched releases.
    expect(releases).toHaveLength(0);
  });

  /*
  FNXC:ConcurrencyAdmission 2026-07-26-11:05:
  The triage and scheduler lanes set `reserve: () => registerPreHeldExecutorSlot(id)`. If a decline
  unwinds the semaphore but not that registration, the id stays in the module-global pre-held set
  with no backing acquire — the next pass's `takePreHeldExecutorSlot` then runs a full top-level
  session without acquiring a slot and releases one it never held, leaving `_active` permanently
  below the live agent count and the global cap silently breached.
  */
  it("drops a declined candidate's pre-held executor slot, not just the semaphore slot", async () => {
    clearPreHeldExecutorSlotsForTests();
    const coordinator = new ProjectAdmissionCoordinator();
    const semaphore = new AgentSemaphore(4);

    const admitted = await coordinator.admitNext({
      projectId: "project-prehold",
      maxConcurrent: 4,
      claimed: () => 0,
      semaphore,
      refresh: async () => [
        {
          taskId: "FN-DECLINE", projectId: "project-prehold", lane: "execute", consumesWorktree: true, createdAt: "2026-01-01T00:00:00.000Z",
          reserve: () => registerPreHeldExecutorSlot("FN-DECLINE"),
          start: async () => false,
        },
        {
          taskId: "FN-TAKES", projectId: "project-prehold", lane: "execute", consumesWorktree: true, createdAt: "2026-01-02T00:00:00.000Z",
          reserve: () => registerPreHeldExecutorSlot("FN-TAKES"),
          start: async () => undefined,
        },
      ],
    });

    expect(admitted).toBe("FN-TAKES");
    // The decliner must leave nothing behind that a later pass could "take".
    expect(hasPreHeldExecutorSlot("FN-DECLINE")).toBe(false);
    // Only the admitted candidate still holds a slot.
    expect(semaphore.activeCount).toBe(1);
    expect(hasPreHeldExecutorSlot("FN-TAKES")).toBe(true);

    dropPreHeldExecutorSlot("FN-TAKES");
    expect(hasPreHeldExecutorSlot("FN-TAKES")).toBe(false);
    // The admitted candidate keeps its host slot until its own lane releases.
    expect(semaphore.activeCount).toBe(1);
    clearPreHeldExecutorSlotsForTests();
  });

  it("returns the reservation and host slot when a candidate's start() throws", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const semaphore = new AgentSemaphore(2);

    await expect(coordinator.admitNext({
      projectId: "project-throw",
      maxConcurrent: 4,
      claimed: () => 0,
      semaphore,
      refresh: async () => [{
        taskId: "FN-BOOM", projectId: "project-throw", lane: "execute", consumesWorktree: true, createdAt: "2026-01-01T00:00:00.000Z",
        start: async () => { throw new Error("lane exploded"); },
      }],
    })).rejects.toThrow("lane exploded");

    // A thrown lane must not strand capacity.
    expect(semaphore.activeCount).toBe(0);
  });

  it("stops the walk when the host semaphore is exhausted rather than spinning candidates", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const semaphore = new AgentSemaphore(1);
    // Exhaust the host semaphore so no candidate can acquire a slot.
    expect(semaphore.tryAcquire()).toBe(true);
    const started: string[] = [];

    const admitted = await coordinator.admitNext({
      projectId: "project-a",
      maxConcurrent: 4,
      claimed: () => 0,
      semaphore,
      refresh: async () => [
        { taskId: "FN-1", projectId: "project-a", lane: "execute", consumesWorktree: true, createdAt: "2026-01-01T00:00:00.000Z", start: async () => { started.push("FN-1"); } },
        { taskId: "FN-2", projectId: "project-a", lane: "execute", consumesWorktree: true, createdAt: "2026-01-02T00:00:00.000Z", start: async () => { started.push("FN-2"); } },
      ],
    });

    expect(admitted).toBeUndefined();
    expect(started).toEqual([]);
    expect(semaphore.activeCount).toBe(1);
    semaphore.release();
  });

  it("releases a rejected handoff and retains an accepted reservation until lane transfer", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const semaphore = new AgentSemaphore(1);
    const rejected = await coordinator.admitNext({
      projectId: "project-a",
      maxConcurrent: 1,
      claimed: () => 0,
      semaphore,
      refresh: async () => [{
        taskId: "FN-1", projectId: "project-a", lane: "execute", consumesWorktree: true, createdAt: "2026-01-01T00:00:00.000Z",
        start: async () => false,
      }],
    });
    expect(rejected).toBeUndefined();
    expect(semaphore.activeCount).toBe(0);

    let releaseStart!: () => void;
    const startBlocked = new Promise<void>((resolve) => { releaseStart = resolve; });
    const first = coordinator.admitNext({
      projectId: "project-a",
      maxConcurrent: 1,
      claimed: () => 0,
      semaphore,
      refresh: async () => [{
        taskId: "FN-2", projectId: "project-a", lane: "execute", consumesWorktree: true, createdAt: "2026-01-01T00:00:00.000Z",
        start: async () => { await startBlocked; },
      }],
    });
    await Promise.resolve();
    const second = coordinator.admitNext({
      projectId: "project-a",
      maxConcurrent: 1,
      claimed: () => 0,
      semaphore,
      refresh: async () => [{
        taskId: "FN-3", projectId: "project-a", lane: "execute", consumesWorktree: true, createdAt: "2026-01-02T00:00:00.000Z",
        start: async () => true,
      }],
    });
    releaseStart();
    expect(await first).toBe("FN-2");
    expect(await second).toBeUndefined();
    coordinator.releaseReservation("FN-2");
    semaphore.release();
  });

  /*
  FNXC:PumpGuardOwnership 2026-12-02-10:05 (RUFU-593):
  Bound-firing companion for the case above, which unblocks by RELEASING the blocked `start()`. This one
  never releases it — the wedged-handoff shape Design lock B refuses to evict. The waiter is still
  released at the bound (that is what lets its pump reach its own finally and drop its in-flight
  marker), but the possibly-accepted handoff, its host slot and its reservation all stay exactly where
  they are, and the waiting call admits nothing.
  */
  it("releases a waiter behind a never-returning start() without evicting the handoff or double-admitting", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const projectId = "project-wedge-start-bound";
    const semaphore = new AgentSemaphore(1);
    const started: string[] = [];
    let releaseStart!: () => void;
    const startBlocked = new Promise<void>((resolve) => { releaseStart = resolve; });

    const first = coordinator.admitNext({
      projectId,
      maxConcurrent: 1,
      claimed: () => 0,
      semaphore,
      refresh: async () => [{
        taskId: "FN-2", projectId, lane: "execute" as const, consumesWorktree: true, createdAt: "2026-01-01T00:00:00.000Z",
        start: async () => { started.push("FN-2"); await startBlocked; },
      }],
    });
    await vi.waitFor(() => expect(started).toEqual(["FN-2"]));
    const wedged = coordinator.inspectDrainForTests(projectId);
    expect(wedged).toMatchObject({ phase: "start", abandoned: false });

    withAdmissionDrainWait(coordinator, 2);
    const second = await coordinator.admitNext({
      projectId,
      maxConcurrent: 1,
      claimed: () => started.length,
      semaphore,
      refresh: async () => [{
        taskId: "FN-3", projectId, lane: "execute" as const, consumesWorktree: true, createdAt: "2026-01-02T00:00:00.000Z",
        start: async () => { started.push("FN-3"); },
      }],
    });

    expect(second).toBeUndefined();
    // No double admission, no phantom release of the slot the wedged handoff is holding.
    expect(started).toEqual(["FN-2"]);
    expect(semaphore.activeCount).toBe(1);
    const stillOwning = coordinator.inspectDrainForTests(projectId);
    expect(stillOwning).toMatchObject({ phase: "start", abandoned: false });
    expect(stillOwning?.generation).toBe(wedged?.generation);
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(1);

    // The handoff is still live: releasing it completes normally and owns its reservation throughout.
    releaseStart();
    expect(await first).toBe("FN-2");
    coordinator.releaseReservation("FN-2");
    semaphore.release();
    expect(coordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(0);
  });

  /* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 — every lane still refreshes, but the winner is
     the oldest candidate; a newer review card no longer overtakes older work. */
  it("refreshes every lane and admits the oldest candidate, not the review lane", async () => {
    const coordinator = new ProjectAdmissionCoordinator();
    const started: string[] = [];
    const register = (lane: "review" | "execute" | "planning", taskId: string, createdAt: string, name: string) => {
      coordinator.registerProvider(name, {
        projectId: "project-a",
        refresh: async () => [{ taskId, projectId: "project-a", lane, consumesWorktree: lane === "execute", createdAt, start: async () => { started.push(name); } }],
      });
    };
    register("planning", "FN-1", "2026-01-01T00:00:00.000Z", "planner");
    register("execute", "FN-2", "2026-01-02T00:00:00.000Z", "executor");
    register("review", "FN-3", "2026-01-03T00:00:00.000Z", "merge");

    await coordinator.admitNext({ projectId: "project-a", maxConcurrent: 1, claimed: () => 0 });
    expect(started).toEqual(["planner"]);
  });

  /* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 — age and task id now order the WHOLE candidate
     list, not just one lane. An older planning card leads a newer execute card, and unparseable
     timestamps still sort last with a deterministic id tiebreak. */
  it("uses oldest valid age then task ID across every lifecycle lane", () => {
    const ordered = [
      { taskId: "bad", lane: "execute" as const, createdAt: "not-a-date" },
      { taskId: "FN-12", lane: "execute" as const, createdAt: "2026-01-01T00:00:00.000Z" },
      { taskId: "FN-2", lane: "execute" as const, createdAt: "2026-01-01T00:00:00.000Z" },
      { taskId: "also-bad", lane: "execute" as const },
      { taskId: "FN-older-planning", lane: "planning" as const, createdAt: "2020-01-01T00:00:00.000Z" },
    ].sort(compareAdmissionCandidates);
    expect(ordered.map((item) => item.taskId)).toEqual(["FN-older-planning", "FN-2", "FN-12", "also-bad", "bad"]);
  });
});

/*
FNXC:CapacitySlotLeak 2026-09-19-04:07:
Requisito (relato do operador): "um card sem sessão viva não pode segurar vaga de capacidade; caso
contrário o planejador se auto-bloqueia e o board inteiro congela".

Store-backed capacity must distinguish a live planning claim from the durable remains of a dead one.
Regression here is the whole-board freeze of 2026-09-18 (`claimed=2, processing=0`), so both directions
are pinned: the orphan must NOT hold a slot, and a claim whose planner is live MUST still hold one.
*/
describe("store-backed planning capacity", () => {
  const planningRow = (id: string): Task => ({
    id,
    column: "todo",
    status: "planning",
    dependencies: [],
    steps: [],
  } as unknown as Task);
  const tasks = [planningRow("FN-CAP-ORPHAN"), planningRow("FN-CAP-LIVE"), { id: "FN-CAP-WAITING", column: "todo", dependencies: [], steps: [] } as unknown as Task];
  const store = {} as unknown as WorkflowIrResolverStore;

  it("counts a planning claim only while a planner probe reports it live", async () => {
    const unregister = registerPlanningLivenessProbe((taskId) => taskId === "FN-CAP-LIVE");
    try {
      expect(await persistedTopLevelAgentTaskIdsFromStore(store, tasks)).toEqual(["FN-CAP-LIVE"]);
      // The live claim stays a real holder, and pre-planning claims stay additive on top of it.
      expect(await computeTopLevelConcurrencyClaimedFromStore({ store, tasks, pendingSpecifyCount: 1 })).toBe(2);
      expect(await computeTopLevelConcurrencyClaimedFromStore({ store, tasks })).toBe(1);
    } finally {
      unregister();
    }
  });

  it("releases an orphaned planning claim from both the project cap and the worktree gate", async () => {
    // No probe registered: no planner exists in this process, so no planning status may hold capacity.
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, tasks)).toEqual([]);
    expect(await persistedWorktreeHolderTaskIdsFromStore(store, tasks)).toEqual([]);
    expect(await computeTopLevelConcurrencyClaimedFromStore({ store, tasks })).toBe(0);
  });
});

/*
FNXC:ExternalBlock 2026-10-19-22:35 (RUFU-374):
The store-backed seam that earns the downgrade-only `checkoutProvenEmpty` flag for the AGENT
dimension. RUFU-200 built this proof for `maxWorktrees`; RUFU-374 extends the same question to
`maxConcurrent`, because a classified external block froze its slot unconditionally. The 2026-09-27
episode held two `maxConcurrent` slots with four cards queued behind them while every frozen card had
already released its worktree and worktree admission had zero demand; the operator watched
`claimed=2/2, processing=0` repeat for six hours.

Every arm uses a real `CheckoutEmptinessProver` with an injected git runner, so a mock-the-world fake
cannot be what releases a slot: the release must come from the same clean-and-zero-commits-ahead git
evidence the lease classifier and the worktree gate already read.
*/
describe("persistedTopLevelAgentTaskIdsFromStore external-block checkout proof", () => {
  const GIT_ROOT = "/main-checkout";
  /*
  An empty resolver store: no workflow IR means no derived trait fields, so the shapes below exercise
  the same column-fallback enrichment a legacy caller sees. The blocked arm of the predicate is
  reached before any WIP/review arm, so the proof verdict — not the IR — is what these tests measure.
  */
  const store = {} as unknown as WorkflowIrResolverStore;

  interface FakeGit {
    /** `git status --porcelain` stdout for the entry path (default clean). */
    status?: string;
    /** Throw to simulate a dead/unregistered path. */
    statusFails?: boolean;
    /** `rev-list --count base..HEAD` stdout (default "0"). */
    ahead?: string;
    /** Throw to simulate an unresolvable base/branch ref. */
    aheadFails?: boolean;
  }

  function fakeProver(table: Record<string, FakeGit>) {
    const calls: string[] = [];
    const prover = new CheckoutEmptinessProver({
      rootDir: GIT_ROOT,
      integrationBranch: "main",
      execImpl: async (command, options) => {
        calls.push(`${options.cwd} ${command}`);
        const entry = table[options.cwd] ?? {};
        if (command.startsWith("git status")) {
          if (entry.statusFails) throw new Error("fatal: not a worktree");
          return { stdout: entry.status ?? "" };
        }
        if (entry.aheadFails) throw new Error("fatal: ambiguous argument");
        return { stdout: `${entry.ahead ?? "0"}\n` };
      },
    });
    return { prover, calls };
  }

  const proof = (prover: CheckoutEmptinessProver) => ({
    rootDir: GIT_ROOT,
    settings: { integrationBranch: "main" },
    prover,
  });

  /** The FN-209 freeze shape: column/steps/worktree/branch retained, paused with a resume point. */
  function frozen(id: string, overrides: Record<string, unknown> = {}): Task {
    return {
      id,
      description: "external obstacle",
      column: "in-progress",
      status: "blocked",
      paused: true,
      dependencies: [],
      steps: [{ name: "Testing & Verification", status: "in-progress" }],
      currentStep: 0,
      worktree: `/worktrees/${id.toLowerCase()}`,
      branch: `fusion/${id.toLowerCase()}`,
      baseCommitSha: "B",
      fileScope: ["packages/core/**"],
      externalBlock: {
        origin: "host-environment",
        code: "ENOSPC",
        message: "no space left on device, write",
        source: "agent-declaration",
        blockedAt: "2026-10-17T23:10:00.000Z",
        resume: {
          column: "in-progress",
          nodeId: "steps#0:step-execute",
          currentStep: 0,
          worktree: `/worktrees/${id.toLowerCase()}`,
          branch: `fusion/${id.toLowerCase()}`,
        },
      },
      ...overrides,
    } as unknown as Task;
  }

  /** A checkout-free waiting card — the work the frozen slots were starving. */
  function waiting(id: string): Task {
    return {
      id,
      description: "queued work",
      column: "todo",
      status: null,
      dependencies: [],
      steps: [],
    } as unknown as Task;
  }

  it("SYMPTOM ARM — two frozen cards with no proof freeze a two-slot project", async () => {
    // The pre-RUFU-374 behavior, pinned: no proof requested (a legacy/flagless caller) means both hold.
    const twoSlot = [frozen("FN-A"), frozen("FN-B")];
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, twoSlot)).toEqual(["FN-A", "FN-B"]);
    expect(await computeTopLevelConcurrencyClaimedFromStore({ store, tasks: twoSlot })).toBe(2);
    // ...which is the exact arithmetic that starves a queue at maxConcurrent=2.
    expect(computeTopLevelConcurrencyClaimed({ tasks: [...twoSlot, waiting("FN-C")] })).toBeGreaterThanOrEqual(2);
  });

  it("keeps a frozen card with a live, dirty checkout holding its slot", async () => {
    // FNXC:ExternalBlock 2026-08-28-04:01 — Retry must resume into the checkout, so a real one holds.
    const { prover } = fakeProver({ "/worktrees/fn-a": { status: " M work in progress", ahead: "0" } });
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, [frozen("FN-A")], undefined, proof(prover)))
      .toEqual(["FN-A"]);
  });

  it("keeps a frozen card holding when its checkout is ahead of base (unmerged commits)", async () => {
    const { prover } = fakeProver({ "/worktrees/fn-a": { status: "", ahead: "3" } });
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, [frozen("FN-A")], undefined, proof(prover)))
      .toEqual(["FN-A"]);
  });

  it("releases a frozen card whose checkout is proven clean and zero commits ahead", async () => {
    // RUFU-374: the checkout protects nothing, so the slot is charged for nobody.
    const { prover } = fakeProver({ "/worktrees/fn-a": { status: "", ahead: "0" } });
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, [frozen("FN-A")], undefined, proof(prover)))
      .toEqual([]);
    expect(await computeTopLevelConcurrencyClaimedFromStore({
      store,
      tasks: [frozen("FN-A")],
      emptinessProof: proof(prover),
    })).toBe(0);
  });

  it("releases a frozen card that retained no checkout path at all", async () => {
    /* The RUFU-200 absence proof: a hydrated store row can distinguish "no checkout" from "column
       not fetched", which is why this conclusion is earned in this layer and never in core. */
    const { prover, calls } = fakeProver({});
    const ids = await persistedTopLevelAgentTaskIdsFromStore(
      store,
      [frozen("FN-A", { worktree: undefined, branch: undefined, workspaceWorktrees: undefined })],
      undefined,
      proof(prover),
    );
    expect(ids).toEqual([]);
    // Absence needs no git: the fan-out stayed empty.
    expect(calls).toEqual([]);
  });

  it.each([
    ["no proof requested at all", undefined],
    ["a dirty tree", { "/worktrees/fn-a": { status: "?? scratch.txt", ahead: "0" } }],
    ["one commit ahead", { "/worktrees/fn-a": { status: "", ahead: "1" } }],
    /* A dead path falls back to ref-only mode, which probes the branch ref in the main checkout, so
       the arm that means "nothing could be read" must fail the ref probe there too — otherwise the
       ref-only mode legitimately proves emptiness and the card is released for real. */
    ["an unreadable checkout and an unreadable branch ref", {
      "/worktrees/fn-a": { statusFails: true, aheadFails: true },
      [GIT_ROOT]: { aheadFails: true },
    }],
    ["an unresolvable base ref", { "/worktrees/fn-a": { status: "", aheadFails: true }, [GIT_ROOT]: { aheadFails: true } }],
  ] as const)("fails closed for a frozen card: %s", async (_label, table) => {
    const proofArg = table ? proof(fakeProver(table).prover) : undefined;
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, [frozen("FN-A")], undefined, proofArg))
      .toEqual(["FN-A"]);
  });

  it("fails closed when the proof answers with no verdict for the card", async () => {
    // The mapping seam, not a git failure: a prover that returns no row must not release anything.
    const silent = { proveTasks: async () => new Map() } as unknown as CheckoutEmptinessProver;
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, [frozen("FN-A")], undefined, proof(silent)))
      .toEqual(["FN-A"]);
  });

  it("fails closed when the prover itself rejects — nobody is downgraded", async () => {
    /* The acceptance criterion names a throwing prover explicitly. `proveTasks` is fail-closed per
       entry by design, so the injectable seam is what proves the CALLER also degrades to the
       conservative count rather than crashing admission or releasing unmerged work. */
    const rejecting = {
      proveTasks: async () => { throw new Error("prover sink exploded"); },
    } as unknown as CheckoutEmptinessProver;
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, [frozen("FN-A")], undefined, proof(rejecting)))
      .toEqual(["FN-A"]);
  });

  it("per repository: one unproven sub-repo keeps a frozen workspace card holding", async () => {
    const { prover } = fakeProver({
      "/wt/a": { status: "", ahead: "0" },
      "/wt/b": { status: "?? dirty", ahead: "0" },
    });
    const card = frozen("FN-A", {
      worktree: undefined,
      workspaceWorktrees: {
        "packages/core": { worktreePath: "/wt/a", branch: "fusion/fn-a-core" },
        "packages/engine": { worktreePath: "/wt/b", branch: "fusion/fn-a-engine" },
      },
    });
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, [card], undefined, proof(prover))).toEqual(["FN-A"]);
  });

  it("releases a frozen workspace card only when every retained repository is proven empty", async () => {
    const { prover } = fakeProver({
      "/wt/a": { status: "", ahead: "0" },
      "/wt/b": { status: "", ahead: "0" },
    });
    const card = frozen("FN-A", {
      worktree: undefined,
      workspaceWorktrees: {
        "packages/core": { worktreePath: "/wt/a", branch: "fusion/fn-a-core" },
        "packages/engine": { worktreePath: "/wt/b", branch: "fusion/fn-a-engine" },
      },
    });
    expect(await persistedTopLevelAgentTaskIdsFromStore(store, [card], undefined, proof(prover))).toEqual([]);
  });

  it("releases only the frozen card: an ordinary live card is untouched by the proof", async () => {
    const { prover } = fakeProver({ "/worktrees/fn-b": { status: "", ahead: "0" } });
    const live = {
      ...waiting("FN-B"),
      column: "in-progress",
      status: "in-progress",
      worktree: "/worktrees/fn-b",
    } as unknown as Task;
    const ids = await persistedTopLevelAgentTaskIdsFromStore(
      store,
      [frozen("FN-A", { worktree: undefined }), live],
      undefined,
      proof(prover),
    );
    // The proof releases the frozen card's slot and cannot release an executing card's.
    expect(ids).toEqual(["FN-B"]);
  });

  it("the throttle line and the claimed number answer with one voice", async () => {
    /*
    FNXC:CapacitySlotLeak 2026-10-19-22:35 (RUFU-374, the RUFU-207 lesson):
    The operator reads `used=N/limit; holders=...` as the explanation of a stall. If the proof released
    a card from `claimed` but the holder list still named it, the line would blame a card that is not
    consuming anything — the exact disagreement RUFU-207 had to fix. Both halves come from the same
    proof object, so a checkout-free frozen card appears in NEITHER.
    */
    const { prover } = fakeProver({ "/worktrees/fn-a": { status: "", ahead: "0" } });
    const shared = proof(prover);
    const cards = [frozen("FN-A")];
    const claimed = await computeTopLevelConcurrencyClaimedFromStore({ store, tasks: cards, emptinessProof: shared });
    const holders = await persistedTopLevelAgentTaskIdsFromStore(store, cards, undefined, shared);
    expect(claimed).toBe(0);
    expect(holders).toEqual([]);
    expect(formatAdmissionCapacityQueuedReason({ gate: "maxConcurrent", limit: 2, claimed, holderTaskIds: holders }))
      .toContain("used=0/2; gate=maxConcurrent; holders=none");

    // And the unproven arm keeps blaming the right card: the number and the list move together.
    const unproven = await persistedTopLevelAgentTaskIdsFromStore(store, cards, undefined, proof(fakeProver({
      "/worktrees/fn-a": { status: " M uncommitted", ahead: "0" },
    }).prover));
    const unprovenClaimed = await computeTopLevelConcurrencyClaimedFromStore({ store, tasks: cards });
    expect(unproven).toEqual(["FN-A"]);
    expect(unprovenClaimed).toBe(1);
    expect(formatAdmissionCapacityQueuedReason({
      gate: "maxConcurrent", limit: 2, claimed: unprovenClaimed, holderTaskIds: unproven,
    })).toContain("used=1/2; gate=maxConcurrent; holders=FN-A");
  });

  it("one shared proof object answers both dimensions from one git fan-out", async () => {
    /*
    FNXC:ExternalBlock 2026-10-19-22:35 (RUFU-374): the scheduler builds ONE proof per evaluation and
    hands it to the agent holder set and the worktree holder set. The prover keys its cache by
    (path, baseRef), so one checkout is git-probed once and the two gates cannot disagree about the
    same card.
    */
    const { prover, calls } = fakeProver({ "/worktrees/fn-a": { status: "", ahead: "0" } });
    const shared = proof(prover);
    const card = frozen("FN-A");
    /** Probes aimed at THIS checkout — base-ref discovery in the main checkout is a separate ledger. */
    const checkoutProbes = () => calls.filter((call) => call.startsWith("/worktrees/fn-a "));
    const agentIds = await persistedTopLevelAgentTaskIdsFromStore(store, [card], undefined, shared);
    const probesAfterAgentPass = checkoutProbes().length;
    const worktreeIds = await persistedWorktreeHolderTaskIdsFromStore(store, [card], shared);
    // A frozen card is paused, so it never held a worktree slot; its agent slot releases on proof.
    expect(agentIds).toEqual([]);
    expect(worktreeIds).toEqual([]);
    expect(probesAfterAgentPass).toBeGreaterThan(0);
    // The second dimension reuses the cached verdict: no additional git work on this checkout.
    expect(checkoutProbes().length).toBe(probesAfterAgentPass);
  });
});
