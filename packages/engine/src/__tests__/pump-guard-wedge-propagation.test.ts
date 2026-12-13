/*
FNXC:PumpGuardOwnership 2026-12-02-09:55 (RUFU-593):
WHAT THIS COVERS, AND WHY THE OTHER FILES DO NOT.

The production fact this task removed is a pump whose in-flight marker stayed set forever because one `await`
in its body never settled, which wedged every later pass of that pump and — through the shared
`ProjectAdmissionCoordinator` — the other three as well (measured: 113 watchdog force-opens in one day). The
fix is a deterministic release plus a generation-owned fence over the body's mutation seams. A test that only
asserts "the marker is cleared" would pass on the OLD watchdog too, because the watchdog also cleared it. So
every case here drives the wedge itself and then RESUMES the abandoned body, asserting the abandoned pass
writes nothing at all.

Boundary with the sibling files, so this file does not re-derive what is already proven:
 - `pump-guard-release-invariant.test.ts` proves the guard/coordinator primitives in isolation (ownership-
   fenced release, supersede revoking write authority, the fuse measuring PROGRESS STALENESS, the settle latch).
 - `merge-single-flight-invariant.test.ts` proves the merge pump still admits exactly one drain.
 - `continuation-drain-guard-release-invariant.test.ts` proves the continuation drain's own generation-owned
   release, which RUFU-593 deliberately left in place.
What is only proven HERE is the fences wired into the REAL pump bodies, and the merge lane's deterministic
lever, which is the part a reviewer must be able to check without reading `project-engine.ts`.
*/

import "./executor-test-helpers.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@fusion/core";

import { ProjectEngine } from "../project-engine.js";
import { Scheduler } from "../scheduler.js";
import { TriageProcessor } from "../triage.js";
import { resetExecutorMocks } from "./executor-test-helpers.js";
import { createSingleFlightGuard } from "../util/single-flight-guard.js";
import { runtimeLog } from "../logger.js";

function heldCard(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-WEDGE-1",
    title: "Held card awaiting release",
    description: "desc",
    column: "hold",
    status: "queued",
    paused: false,
    userPaused: false,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: new Date("2026-12-01T00:00:00.000Z").toISOString(),
    updatedAt: new Date("2026-12-01T00:00:00.000Z").toISOString(),
    ...overrides,
  } as Task;
}

beforeEach(() => {
  resetExecutorMocks();
  vi.clearAllMocks();
});

describe("triage poll: a resumed abandoned pass writes nothing", () => {
  function triageStore(overrides: Record<string, unknown> = {}) {
    return {
      getSettings: vi.fn().mockResolvedValue({
        pollIntervalMs: 600_000,
        maxConcurrent: 4,
        maxWorktrees: 4,
        autoMerge: true,
      }),
      listTasks: vi.fn().mockResolvedValue([]),
      updateTask: vi.fn().mockResolvedValue(undefined),
      moveTask: vi.fn().mockResolvedValue(undefined),
      logEntry: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      off: vi.fn(),
      ...overrides,
    } as any;
  }

  /*
  The seam under test is the planning-admission throttle episode write: it is the first fenced mutation a
  triage pass performs, and it fires deterministically when the project cap is already consumed. The board
  below therefore carries one running card (which consumes the single slot) plus one unplanned todo card, so
  the pass always walks into the throttle branch rather than admitting anything.
  */
  async function throttledTriageRig(label: string) {
    const root = await mkdtemp(join(tmpdir(), `wedge-triage-${label}-`));
    const runner = heldCard({ id: "FN-WEDGE-RUNNER", column: "in-progress", status: null });
    const eligible = heldCard({
      id: "FN-WEDGE-PLAN",
      column: "todo",
      status: null,
      title: "Idea card",
      description: "desc",
      createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    await mkdir(join(root, ".fusion", "tasks", eligible.id), { recursive: true });
    const store = triageStore({
      listTasks: vi.fn().mockResolvedValue([runner, eligible]),
      // One slot, already consumed by the running card, so the pass lands in the throttle branch.
      getSettings: vi.fn().mockResolvedValue({
        pollIntervalMs: 600_000,
        maxConcurrent: 1,
        maxWorktrees: 4,
        autoMerge: true,
      }),
    });
    const processor = new TriageProcessor(store, root);
    processor.start();
    const guard = (processor as unknown as { pollGuard: ReturnType<typeof createSingleFlightGuard> }).pollGuard;
    guard.reset();
    return { root, store, processor, guard, eligible };
  }

  it("performs no capacity-reason mirror and no lifecycle write once a successor has superseded it", async () => {
    const { root, store, processor, guard, eligible } = await throttledTriageRig("revoked");
    const abandoned = guard.claim("triage-poll")!;
    expect(abandoned).toBeDefined();
    // The wedge: the fuse force-opened a successor, which supersedes this pass's authority.
    guard.supersede(abandoned);
    const successor = guard.claim("triage-poll-successor")!;
    expect(successor).toBeDefined();

    // Resume the abandoned body AFTER it lost ownership. It runs its real code path to completion.
    await (processor as unknown as { runPollPass(handle: unknown): Promise<void> }).runPollPass(abandoned);

    // Every fenced seam refused: no episode stamp, no capacity mirror, no admission audit write.
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalled();
    expect(eligible).toBeDefined();
    // The abandoned body's late exit must not release the successor's ownership either.
    expect(guard.state.active).toBe(true);
    expect(guard.activeHandle()?.generation).toBe(successor.generation);
    expect((abandoned.fence as { suppressedCount: number }).suppressedCount).toBeGreaterThan(0);
    await rm(root, { recursive: true, force: true });
    processor.stop();
  });

  it("does reach those seams when it still owns the guard, so the case above is not vacuous", async () => {
    const { root, store, processor, guard } = await throttledTriageRig("owning");
    const live = guard.claim("triage-poll")!;
    expect(live).toBeDefined();
    await (processor as unknown as { runPollPass(handle: unknown): Promise<void> }).runPollPass(live);

    // The same pass, same board, same code — the only difference is ownership. If this assertion ever goes
    // red while the case above stays green, the fences are refusing unconditionally and the pump is dead.
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-WEDGE-PLAN",
      expect.objectContaining({ sourceMetadataPatch: expect.any(Object) }),
    );
    expect((live.fence as { suppressedCount: number }).suppressedCount).toBe(0);
    await rm(root, { recursive: true, force: true });
    processor.stop();
  });

  /*
  FNXC:PumpGuardOwnership 2026-12-02-11:20 (RUFU-593 review, P2):
  `reset()` had a documented reason to exist — "the stale-claim-across-restart case reset() exists for" —
  and no production path called it, so a pass that never settled held `polling`/`scheduling` through a
  stop()/start() cycle and every pass after the restart was silently dropped by an owner that stop() had
  already abandoned. This is the second wedge surface: the pump-level fuse recovers a stuck pass while the
  engine keeps running, and the lifecycle boundary is what recovers it across a restart.
  */
  it("drops a wedged pass's claim at stop(), so the first pass after a restart actually runs", async () => {
    const { root, store, processor, guard } = await throttledTriageRig("restart");
    const wedged = guard.claim("triage-poll")!;
    expect(guard.state.active).toBe(true);

    processor.stop();

    // The claim does not survive the boundary…
    expect(guard.state.active).toBe(false);
    // …and the abandoned pass loses its write authority with it, so a body that later wakes cannot write.
    expect(wedged.isCancelled()).toBe(true);

    // The pass the restart fires is admitted rather than dropped: `start()` polls immediately, and its
    // first act is the settings read. If `stop()` left the claim standing, this count would never move.
    const settingsReadsBefore = store.getSettings.mock.calls.length;
    processor.start();
    await vi.waitFor(
      () => expect(store.getSettings.mock.calls.length).toBeGreaterThan(settingsReadsBefore),
      { timeout: 4_000, interval: 25 },
    );

    await rm(root, { recursive: true, force: true });
    processor.stop();
  });

  it("keeps a wedged claim standing while no stop() happens, so the reset above is the load-bearing call", async () => {
    const { root, processor, guard } = await throttledTriageRig("no-restart");
    const wedged = guard.claim("triage-poll")!;

    // Same rig, same wedged claim, no lifecycle boundary: the next poll is refused for real. Without this
    // control the restart case could pass because the guard is simply always free.
    await (processor as unknown as { poll(): Promise<void> }).poll();
    expect(guard.state.active).toBe(true);
    expect(guard.activeHandle()?.generation).toBe(wedged.generation);

    await rm(root, { recursive: true, force: true });
    processor.stop();
    expect(guard.state.active).toBe(false);
  });
});

describe("scheduler hold-release sweep: a revoked pass cannot stamp, reserve, or lock", () => {
  function sweepStore(tasks: Task[]) {
    return {
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true, maxConcurrent: 4 }),
      listTasks: vi.fn().mockResolvedValue(tasks),
      getTaskWorkflowSelectionsAsync: vi.fn().mockResolvedValue(new Map()),
      getTaskWorkflowSelectionAsync: vi.fn().mockResolvedValue(undefined),
      updateTask: vi.fn().mockResolvedValue(undefined),
      moveTask: vi.fn().mockResolvedValue(undefined),
      acquireSymbolLocks: vi.fn().mockResolvedValue({ ok: true, acquired: [], held: [] }),
      logEntry: vi.fn().mockResolvedValue(undefined),
      getRootDir: vi.fn(() => "/tmp/wedge-root"),
      on: vi.fn(),
      off: vi.fn(),
    } as any;
  }

  const authorityFor = (handle: { fence: unknown; isCancelled(): boolean } | undefined) =>
    ({ fence: handle!.fence, markProgress: () => {} }) as never;

  it("writes no status, queue stamp, or symbol lock once a successor owns the pass", async () => {
    const store = sweepStore([heldCard()]);
    const scheduler = new Scheduler(store);
    const guard = createSingleFlightGuard();
    const abandoned = guard.claim("schedule-pass")!;
    guard.supersede(abandoned);

    await (scheduler as unknown as {
      runHoldReleaseSweepPass(tasks: Task[], settings: Record<string, unknown>, authority: unknown): Promise<void>;
    }).runHoldReleaseSweepPass([heldCard()], { autoMerge: true }, authorityFor(abandoned));

    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.acquireSymbolLocks).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("refuses a superseded pass's phase relabel so it cannot disarm its successor's watchdog", () => {
    const store = sweepStore([]);
    const scheduler = new Scheduler(store);
    const guard = (scheduler as unknown as { passGuard: ReturnType<typeof createSingleFlightGuard> }).passGuard;
    const abandoned = guard.claim("schedule-pass")!;
    guard.supersede(abandoned);
    const successor = guard.claim("schedule-pass")!;

    // A late progress mark from the orphan must not move the operator-visible leg label.
    const phaseBefore = (scheduler as unknown as { schedulingPhase: string }).schedulingPhase;
    (scheduler as unknown as { markPassPhase(handle: unknown, phase: string): void })
      .markPassPhase(abandoned, "hold-release-sweep");

    expect((scheduler as unknown as { schedulingPhase: string }).schedulingPhase).toBe(phaseBefore);
    // The successor's own mark still lands, so the refusal is targeted at the orphan, not blanket.
    (scheduler as unknown as { markPassPhase(handle: unknown, phase: string): void })
      .markPassPhase(successor, "hold-release-sweep");
    expect((scheduler as unknown as { schedulingPhase: string }).schedulingPhase).toBe("hold-release-sweep");
    scheduler.stop();
  });

  it("drops a wedged pass's claim at stop(), so a restarted scheduler is not dark", () => {
    const store = sweepStore([]);
    const scheduler = new Scheduler(store);
    const guard = (scheduler as unknown as { passGuard: ReturnType<typeof createSingleFlightGuard> }).passGuard;
    const wedged = guard.claim("schedule-pass")!;
    expect(guard.state.active).toBe(true);

    scheduler.stop();

    // Same boundary contract as the triage poll: the claim dies with the lifecycle, and the abandoned
    // pass's authority dies with it.
    expect(guard.state.active).toBe(false);
    expect(wedged.isCancelled()).toBe(true);
  });
});

describe("merge drain: the pass deadline reaches the lane's own deterministic release", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts the in-flight merge and releases the guard for the next drain", async () => {
    const warnSpy = vi.spyOn(runtimeLog, "warn").mockImplementation(() => {});
    let releaseBody!: () => void;
    const bodyParked = new Promise<void>((resolve) => { releaseBody = resolve; });
    const abortActiveMerge = vi.fn();

    /*
    The synthetic lane stands in for everything BEYOND the lever: the body is a promise that parks exactly
    where a real land parks on git, which is the state the deadline exists to escape. What is real here is
    `drainMergeQueue` itself — the wrapper, the deadline, the lever call, and the release-on-exit.

    The two bounds are read through a cast rather than widened to `public static` for the test's convenience:
    they are operational constants, and a test reaching a private static at runtime is cheaper than an
    operator-visible API that exists only for assertions.
    */
    const passDeadlineMs = (ProjectEngine as unknown as { MERGE_DRAIN_PASS_DEADLINE_MS: number })
      .MERGE_DRAIN_PASS_DEADLINE_MS;
    const mergeDrainGuard = createSingleFlightGuard();
    const self = {
      activeMergeTaskId: "FN-MERGE-WEDGE",
      mergeDrainGuard,
      abortActiveMerge,
      runMergeDrainPass: async () => { await bodyParked; },
    };
    const drain = (ProjectEngine.prototype as unknown as {
      drainMergeQueue: (this: unknown) => Promise<void>;
    }).drainMergeQueue;

    const running = drain.call(self);
    await Promise.resolve();
    expect(abortActiveMerge).not.toHaveBeenCalled();
    expect(mergeDrainGuard.state.active).toBe(true);

    await vi.advanceTimersByTimeAsync(passDeadlineMs + 1);

    expect(abortActiveMerge).toHaveBeenCalledWith("FN-MERGE-WEDGE", "merge-drain-pass-deadline");
    // The abort is the lever, not the release: the guard stays held until the body itself settles, so a
    // deadline can never fabricate an idle lane while a land is still running.
    expect(mergeDrainGuard.state.active).toBe(true);

    releaseBody();
    await running;

    // Now the drain's own exit released it, and the next drain can own the lane.
    expect(mergeDrainGuard.state.active).toBe(false);
    expect(mergeDrainGuard.claim("next-drain")).toBeDefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("merge-queue pass deadline"));
    vi.mocked(runtimeLog.warn).mockRestore?.();
  });
});

/*
Structural guard, deliberately a source scan: the behaviour tests above prove the fences work. This proves the
older failure cannot come back unnoticed — a pump may not hold a bare boolean it flips off from a `finally`,
because that is precisely the marker any late-exiting body could clear from someone else's pass.

FNXC:PumpGuardOwnership 2026-12-02-10:20 (RUFU-593): the scan strips comments and looks for the CODE shapes
that would resurrect the bug (a field declaration or an assignment). FNXC prose deliberately keeps naming the
old fields — that is how a later reader learns what was replaced and why — so a naive substring scan would
flag the documentation of the fix as the bug.
*/
describe("in-flight markers stay generation-owned", () => {
  /** Strip block and line comments so the scan measures code, not the notes that explain the change. */
  function stripComments(source: string): string {
    return source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
  }

  /**
   * Return the brace-balanced body of a top-level class method, so an assertion about a lifecycle
   * method cannot be satisfied by a call that happens to sit in a different method. Anchored to a
   * line-initial declaration, which is what makes `stop(): void {` match and `timer.stop();` not.
   */
  function extractMethodBody(source: string, method: string): string {
    const declaration = new RegExp(`(?:^|\\n)\\s*(?:private\\s+|public\\s+|async\\s+)*${method}\\s*\\(`);
    const found = declaration.exec(source);
    if (!found) throw new Error(`method ${method}() not found in source`);
    const open = source.indexOf("{", found.index + found[0].length);
    if (open < 0) throw new Error(`method ${method}() has no body`);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) return source.slice(open, i);
      }
    }
    throw new Error(`unbalanced body for ${method}()`);
  }

  it.each([
    ["triage.ts", "polling", "pollGuard"],
    ["scheduler.ts", "scheduling", "passGuard"],
    ["project-engine.ts", "mergeRunning", "mergeDrainGuard"],
  ])("%s declares no bare %s marker and routes through %s", async (file, marker, guardField) => {
    const { readFile } = await import("node:fs/promises");
    const source = stripComments(await readFile(new URL(`../${file}`, import.meta.url), "utf8"));
    expect(source).not.toMatch(new RegExp(`(?:this\\.${marker}\\s*=|private\\s+(?:readonly\\s+)?${marker}\\b)`));
    expect(source).toContain(guardField);
  });

  /*
  FNXC:PumpGuardOwnership 2026-12-02-11:20 (RUFU-593 review, P2):
  `reset()` shipped with a documented reason (a claim must not survive a stop()/start() cycle) and no
  production caller, which is a whole wedge surface wearing a finished feature. The behaviour cases above
  prove the reset works for the two pumps whose lifecycle is cheap to drive; this scan is what keeps the
  class from coming back for ANY of the three, including the merge drain whose full `stop()` needs a real
  engine. It is a code-construct guard, not a comment assertion: it measures that the call exists inside
  the lifecycle method, so deleting the call turns it red while editing its prose does not.
  */
  it.each([
    ["triage.ts", "stop", "pollGuard"],
    ["scheduler.ts", "stop", "passGuard"],
    ["project-engine.ts", "stop", "mergeDrainGuard"],
  ])("%s drops its %s guard claim from its stop() lifecycle method", async (file, method, guardField) => {
    const { readFile } = await import("node:fs/promises");
    const source = stripComments(await readFile(new URL(`../${file}`, import.meta.url), "utf8"));
    const body = extractMethodBody(source, method);
    expect(body).toContain(`this.${guardField}.reset()`);
  });
});
