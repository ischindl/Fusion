/*
FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
The spawn ceiling and the planned-recycle exit contract, proven through the module's public surface.

The ceiling bound (Step 4): the supervisor's registry is the set of live supervised children, and an
unbounded spawn loop would grow it without limit. The bound must refuse a spawn BEFORE anything is
created — through the existing error path (a synchronous throw from superviseSpawn), spawn nothing,
leave the registry size unchanged, and count the refusal so the bound firing is observable instead of
guessed. The count bound is deliberately independent of the per-child maxLifetimeMs kill: one bounds
the registry's size, the other bounds a single child's age.

The recycle contract: FUSION_RECYCLE_EXIT_CODE is the code a child exits with for a planned,
supervisor-requested swap, and FUSION_RECYCLE_RESTART_ENV is the one-shot marker the parent sets on the
replacement so the child's engine skips the full batch-1 startup recovery sweep. A recycle is never a
crash and never consumes the crash budget; the external watchdog and deploy script that deliberately
kill the process write no exit code at all and stay outside this contract.
*/
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  __getProcessSupervisorStateForTests,
  __resetProcessSupervisorForTests,
  __setSupervisedSpawnCeilingForTests,
  __terminateSupervisedChildrenForTests,
  releaseSupervisedChild,
  superviseSpawn,
  FUSION_RECYCLE_EXIT_CODE,
  FUSION_RECYCLE_RESTART_ENV,
  isRecycleReattachEnv,
} from "../process-supervisor.js";

/** Minimal supervised-child double: a pid, a close channel nobody fires, and a kill sink. */
class FakeChild extends EventEmitter {
  readonly killedSignals: Array<NodeJS.Signals | string> = [];

  constructor(public pid: number) {
    super();
  }

  kill(signal?: NodeJS.Signals | string): boolean {
    this.killedSignals.push(signal ?? "SIGTERM");
    return true;
  }
}

type SpawnImplFn = NonNullable<Parameters<typeof superviseSpawn>[2]["spawnImpl"]>;

function makeFakeSpawnImpl() {
  const spawned: FakeChild[] = [];
  let nextPid = 910_001;
  const impl = ((_command: string, _args: readonly string[], _options: unknown) => {
    const child = new FakeChild(nextPid++);
    spawned.push(child);
    return child as unknown as ChildProcess;
  }) as unknown as SpawnImplFn;
  return { impl, spawned };
}

function spawnFake(impl: ReturnType<typeof makeFakeSpawnImpl>["impl"]) {
  return superviseSpawn("fake-dashboard", [], { spawnImpl: impl, maxLifetimeMs: Number.POSITIVE_INFINITY });
}

describe("supervised spawn ceiling (RUFU-460 Step 4)", () => {
  afterEach(async () => {
    await __terminateSupervisedChildrenForTests("afterEach");
    __resetProcessSupervisorForTests();
  });

  it("starts at the default ceiling with zero refusals", () => {
    const state = __getProcessSupervisorStateForTests();
    expect(state.spawnCeiling).toBe(64);
    expect(state.spawnRefusalCount).toBe(0);
    expect(state.registrySize).toBe(0);
  });

  it("refuses the spawn that crosses the ceiling, spawns nothing, and counts the refusal", () => {
    const { impl, spawned } = makeFakeSpawnImpl();
    __setSupervisedSpawnCeilingForTests(3);

    spawnFake(impl);
    spawnFake(impl);
    spawnFake(impl);
    expect(__getProcessSupervisorStateForTests().registrySize).toBe(3);

    expect(() => spawnFake(impl)).toThrow(/Supervised spawn ceiling reached: 3\/3/);

    // Nothing was created for the refused request, and the bound is observable.
    expect(spawned).toHaveLength(3);
    const state = __getProcessSupervisorStateForTests();
    expect(state.registrySize).toBe(3);
    expect(state.spawnRefusalCount).toBe(1);
  });

  it("accumulates refusals while the registry stays at the ceiling", () => {
    const { impl, spawned } = makeFakeSpawnImpl();
    __setSupervisedSpawnCeilingForTests(2);

    spawnFake(impl);
    spawnFake(impl);
    expect(() => spawnFake(impl)).toThrow(/ceiling reached/);
    expect(() => spawnFake(impl)).toThrow(/ceiling reached/);

    expect(spawned).toHaveLength(2);
    const state = __getProcessSupervisorStateForTests();
    expect(state.registrySize).toBe(2);
    expect(state.spawnRefusalCount).toBe(2);
  });

  it("re-admits a spawn once a release drops the registry below the ceiling", () => {
    const { impl, spawned } = makeFakeSpawnImpl();
    __setSupervisedSpawnCeilingForTests(2);

    const first = spawnFake(impl);
    const second = spawnFake(impl);
    expect(() => spawnFake(impl)).toThrow(/ceiling reached/);

    // The bound never permanently locks a legitimate caller out: releasing one child re-admits the next.
    expect(releaseSupervisedChild(first.pid)).toBe(true);
    expect(releaseSupervisedChild(second.pid)).toBe(true);
    expect(spawnFake(impl)).toBeDefined();

    expect(spawned).toHaveLength(3);
    const state = __getProcessSupervisorStateForTests();
    expect(state.registrySize).toBe(1);
    // The refusal count is a cumulative episode fact, not cleared by a later success.
    expect(state.spawnRefusalCount).toBe(1);
  });

  it("refuses every spawn when the ceiling is 0", () => {
    const { impl, spawned } = makeFakeSpawnImpl();
    __setSupervisedSpawnCeilingForTests(0);

    expect(() => spawnFake(impl)).toThrow(/Supervised spawn ceiling reached: 0\/0/);
    expect(spawned).toHaveLength(0);
    expect(__getProcessSupervisorStateForTests().registrySize).toBe(0);
    expect(__getProcessSupervisorStateForTests().spawnRefusalCount).toBe(1);
  });

  it("restores the default ceiling and clears the refusal count on reset", () => {
    const { impl } = makeFakeSpawnImpl();
    __setSupervisedSpawnCeilingForTests(1);
    // Fill the registry to the ceiling first: with an empty registry the first spawn is admitted.
    spawnFake(impl);
    expect(() => spawnFake(impl)).toThrow(/ceiling reached/);
    expect(__getProcessSupervisorStateForTests().spawnRefusalCount).toBe(1);

    __resetProcessSupervisorForTests();

    const state = __getProcessSupervisorStateForTests();
    expect(state.spawnCeiling).toBe(64);
    expect(state.spawnRefusalCount).toBe(0);
    expect(state.registrySize).toBe(0);
  });
});

describe("planned-recycle exit contract (RUFU-460 Step 4)", () => {
  it("keeps the recycle exit code distinct from the restart and non-retryable codes", () => {
    // A planned recycle must never be filed as a crash (87 = startup error) nor read as an operator
    // restart (86), because the supervisor classifies all three differently.
    expect(FUSION_RECYCLE_EXIT_CODE).toBe(88);
  });

  it("reads the re-attach marker as an explicit one-shot env fact", () => {
    expect(isRecycleReattachEnv({})).toBe(false);
    expect(isRecycleReattachEnv({ [FUSION_RECYCLE_RESTART_ENV]: "1" })).toBe(true);
    expect(isRecycleReattachEnv({ [FUSION_RECYCLE_RESTART_ENV]: "0" })).toBe(false);
    expect(isRecycleReattachEnv({ [FUSION_RECYCLE_RESTART_ENV]: "true" })).toBe(false);
    expect(FUSION_RECYCLE_RESTART_ENV).toBe("FUSION_RECYCLE_RESTART");
  });
});