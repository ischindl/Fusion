import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import type { BootStage } from "@fusion/core";
import {
  __applyAgentPolicyGateForTesting,
  __clearExtensionStoreBootStateForTesting,
  __getStoreForTesting,
  __peekCachedStoreForTesting,
  __resolveProjectRootForTesting,
  __setExtensionStoreBootFactoryForTesting,
  buildStoreBootStallResult,
  clearHostTaskStores,
  closeCachedStores,
  isTransientStoreBootFailure,
  setHostTaskStore,
  TaskStoreBootTransientError,
} from "../extension.js";

/*
FNXC:TaskStoreBootWaiterBudget 2026-12-17-21:45 (RUFU-1099):
The measured incident: two calls ~43 s apart answered byte-identically (`fn extension TaskStore boot
timed out after 30000ms`, identical stage timings) with elapsed 30038ms and 73786ms — one boot, two
full budgets, one indistinguishable answer. The second caller joined a boot whose deadline the first
caller had already reported, and nothing in the answer said so. These tests pin the replacement
contract at the shared seam: the budget belongs to the BOOT, so a caller that would join an
already-abandoned attempt is refused at once with the boot's identity, the boot's age, the boot's
budget, and this caller's own (zero) wait — and never with a promise that the next call will be
served while that boot is still running.

The honesty boundary is fixed by the spec: no test here may claim an abandoned boot never completes
or is dead. The refusal may only state that the boot "had not finished" at a named age; the
late-success, late-failure, and host-injection exits below prove the refusal window ends in every
observed direction.

Fake timers only: no PostgreSQL, no wall-clock sleep, no real 5 s cooldown wait, and no boot-time
ratio is asserted anywhere (project rule; see the solutions doc for this symptom).
*/

const PROJECT_ROOT = __resolveProjectRootForTesting(process.cwd());
const BUDGET_MS = 25;
const COOLDOWN_MS = 5_000;

type BootFactoryArg = Parameters<typeof __setExtensionStoreBootFactoryForTesting>[0];

function bootFactory(factory: (options: { onBootStage?: (stage: BootStage) => void }) => Promise<unknown>): BootFactoryArg {
  return factory as unknown as BootFactoryArg;
}

/** Reports two stages, then hangs: the attempt stays in flight for every later caller. */
function stalledAfterStages(options: { onBootStage?: (stage: BootStage) => void }): Promise<never> {
  options.onBootStage?.({ phase: "connect", durationMs: 4, ok: true });
  options.onBootStage?.({ phase: "applySchema", durationMs: 31, ok: true });
  return new Promise<never>(() => {});
}

function makeStore(label: string): TaskStore {
  return { __label: label } as unknown as TaskStore;
}

function bootedStore(label: string) {
  return { taskStore: makeStore(label), shutdown: async () => {} };
}

async function reject(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined).catch((caught: unknown) => caught);
}

/** Caller A: start the boot, let its deadline fire, and return the typed error it received. */
async function abandonFirstCaller() {
  let boots = 0;
  __setExtensionStoreBootFactoryForTesting(
    bootFactory((options) => {
      boots += 1;
      return stalledAfterStages(options);
    }),
  );
  const first = reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS));
  await vi.advanceTimersByTimeAsync(BUDGET_MS);
  const error = (await first) as TaskStoreBootTransientError;
  return { error, boots: () => boots };
}

/** Push the fake clock past the deadline plus the cooldown, leaving the attempt in flight. */
async function pastBudgetAndCooldown(): Promise<void> {
  await vi.advanceTimersByTimeAsync(BUDGET_MS + COOLDOWN_MS + 1_000);
}

afterEach(async () => {
  vi.useRealTimers();
  await closeCachedStores();
  __clearExtensionStoreBootStateForTesting();
  clearHostTaskStores();
  vi.restoreAllMocks();
});

describe("a repeat waiter learns which boot it joined and pays no second budget (RUFU-1099)", () => {
  it("T1: the second caller names the SAME boot, its age, and a zero wait; the factory ran once", async () => {
    vi.useFakeTimers();
    const { error: errorA, boots } = await abandonFirstCaller();

    expect(errorA).toBeInstanceOf(TaskStoreBootTransientError);
    expect(errorA.bootProvenance).toBeDefined();
    expect(errorA.bootProvenance!.bootId).toMatch(/^boot#\d+$/);
    /* Caller A STARTED this boot — it did not join one. */
    expect(errorA.bootProvenance!.joinedExistingBoot).toBe(false);
    /* No deadline had been reported before A arrived; A's own race reports it. */
    expect(errorA.bootProvenance!.bootDeadlineReported).toBe(false);

    await pastBudgetAndCooldown();
    expect(__peekCachedStoreForTesting(PROJECT_ROOT)).toBeUndefined();

    /* Caller B arrives after the cooldown expired while the attempt is still in flight. The refusal
       must be synchronous: no timer is scheduled, i.e. no budget is paid. */
    const timersBefore = vi.getTimerCount();
    const second = __getStoreForTesting(PROJECT_ROOT, BUDGET_MS);
    expect(vi.getTimerCount()).toBe(timersBefore);
    const errorB = (await reject(second)) as TaskStoreBootTransientError;

    expect(errorB).toBeInstanceOf(TaskStoreBootTransientError);
    expect(errorB.bootProvenance).toBeDefined();
    /* The SAME boot A waited on — one boot, honestly named. */
    expect(errorB.bootProvenance!.bootId).toBe(errorA.bootProvenance!.bootId);
    expect(errorB.bootProvenance!.joinedExistingBoot).toBe(true);
    expect(errorB.bootProvenance!.bootDeadlineReported).toBe(true);
    /* The boot had been going for at least budget + cooldown before B was refused. */
    expect(errorB.bootProvenance!.bootAgeMs).toBeGreaterThanOrEqual(BUDGET_MS + COOLDOWN_MS);
    /* B paid nothing: it waited zero milliseconds. */
    expect(errorB.bootProvenance!.callerWaitMs).toBe(0);
    /* One factory invocation for both callers — no new boot. */
    expect(boots()).toBe(1);
    expect(errorB.elapsedMs).toBe(errorB.bootProvenance!.bootAgeMs);
  });

  it("T2: the rendered answer names the boot, its clocks, and never promises service while it runs", async () => {
    vi.useFakeTimers();
    const { error: errorA } = await abandonFirstCaller();
    await pastBudgetAndCooldown();
    const errorB = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;

    const result = buildStoreBootStallResult("fn_task_update", errorB);
    const text = String(result.content[0]?.text);

    /* The boot identity, the boot's age and budget, and this call's own wait are all named. */
    expect(text).toContain(errorB.bootProvenance!.bootId);
    expect(text).toMatch(/age \d+ms of its \d+ms budget/);
    expect(text).toMatch(/waited \d+ms/);
    /* The honesty boundary: "had not finished" at a named age — never "never finishes" or "dead". */
    expect(text).toMatch(/had not finished/);
    expect(text).not.toMatch(/never (finishes|completes)|is dead|stuck forever/i);
    /* The retry stays a retry, qualified by waiting for that boot. */
    expect(text).toContain("Retry this same call");
    expect(text).toContain("Nothing was denied on policy grounds and nothing was lost; do not ask the operator.");
    /* The lie this card removes: no promise that the next call is served while the boot runs. */
    expect(text).not.toContain("the next call is served from it");
    /* The stall is never answered as a denial. */
    expect(result.isError).toBe(true);
    expect(text).not.toMatch(/denied:/i);
    expect(text).not.toMatch(/failing closed/i);
    expect(result.details.deniedFor).toBeUndefined();
    expect(result.details).toMatchObject({ transient: "taskstore-boot-timeout", retryable: true });
    /* The additive provenance fields ride in details. */
    expect(result.details.bootId).toBe(errorB.bootProvenance!.bootId);
    expect(result.details.bootAgeMs).toBe(errorB.bootProvenance!.bootAgeMs);
    expect(result.details.bootBudgetMs).toBe(errorB.bootProvenance!.bootBudgetMs);
    expect(result.details.callerWaitMs).toBe(0);
    expect(result.details.joinedExistingBoot).toBe(true);
    expect(result.details.bootDeadlineReported).toBe(true);
    expect(errorA.bootProvenance!.bootId).toMatch(/^boot#\d+$/);
  });

  it("T3: the joined answer never bills the completed-stage list for the whole budget", async () => {
    vi.useFakeTimers();
    const { error: errorA } = await abandonFirstCaller();
    await pastBudgetAndCooldown();
    const errorB = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;

    const result = buildStoreBootStallResult("fn_task_update", errorB);
    const text = String(result.content[0]?.text);

    /* The single-clock parenthetical is gone from the joined/abandoned answer. */
    expect(text).not.toMatch(/elapsed \d+ms of the \d+ms budget/);
    /* The stages still appear — as the completed stages of the boot, nothing more. */
    expect(text).toContain("connect=4ms applySchema=31ms");
    /* The RUFU-988 closed account still sums against the BOOT's own elapsed, never a caller budget. */
    expect(result.details.coveredMs + result.details.unattributedMs).toBe(result.details.elapsedMs);
  });

  it("T4: three further repeat callers are refused immediately against one boot total", async () => {
    vi.useFakeTimers();
    const { error: errorA, boots } = await abandonFirstCaller();
    await pastBudgetAndCooldown();

    for (let i = 0; i < 3; i += 1) {
      const timersBefore = vi.getTimerCount();
      const err = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;
      expect(vi.getTimerCount()).toBe(timersBefore);
      expect(err).toBeInstanceOf(TaskStoreBootTransientError);
      expect(err.bootProvenance!.bootId).toBe(errorA.bootProvenance!.bootId);
      expect(err.bootProvenance!.callerWaitMs).toBe(0);
    }
    expect(boots()).toBe(1);
  });
});

describe("the refusal window ends the moment the boot settles in any direction", () => {
  it("T5: a late-landing boot ends the refusal — the next call is served, still one boot", async () => {
    vi.useFakeTimers();
    let resolveBoot: ((boot: { taskStore: TaskStore; shutdown: () => Promise<void> }) => void) | undefined;
    let boots = 0;
    __setExtensionStoreBootFactoryForTesting(
      bootFactory(() => {
        boots += 1;
        return new Promise((resolve) => {
          resolveBoot = resolve;
        });
      }),
    );

    /* Caller A abandons the never-settling boot. */
    const first = reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS));
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    const errorA = (await first) as TaskStoreBootTransientError;
    expect(errorA).toBeInstanceOf(TaskStoreBootTransientError);

    await pastBudgetAndCooldown();
    /* Caller B is refused against the still-running attempt. */
    const errorB = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;
    expect(errorB.bootProvenance!.bootDeadlineReported).toBe(true);

    /* The boot lands late: the refusal window must end with it. */
    resolveBoot!(bootedStore("late-landing"));
    await vi.advanceTimersByTimeAsync(10);

    const served = await __getStoreForTesting(PROJECT_ROOT, 5_000);
    expect(served).toBeDefined();
    expect(boots).toBe(1);
    /* No claim about the abandoned boot's terminal state was ever made: the refusal only said the
       boot had not finished at a named age, and here it finished. */
  });

  it("T6: a late-failing boot ends the refusal with its named real cause, non-transient", async () => {
    vi.useFakeTimers();
    let rejectBoot: ((error: Error) => void) | undefined;
    __setExtensionStoreBootFactoryForTesting(
      bootFactory(() => {
        return new Promise((_resolve, reject) => {
          rejectBoot = reject;
        });
      }),
    );

    const first = reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS));
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    await first;

    await pastBudgetAndCooldown();
    const errorB = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;
    expect(errorB.bootProvenance!.bootDeadlineReported).toBe(true);

    /* The boot fails for a real, named reason: the refusal ends and the cause is served. */
    rejectBoot!(new Error("database is unreachable"));
    await vi.advanceTimersByTimeAsync(10);

    const errorC = await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS));
    expect(errorC).toBeInstanceOf(Error);
    expect((errorC as Error).message).toContain("database is unreachable");
    /* A real boot failure is NOT the stall class — the refusal did not launder it into a retry. */
    expect(isTransientStoreBootFailure(errorC)).toBe(false);
  });

  it("T7: setHostTaskStore mid-refusal clears the refusal window", async () => {
    vi.useFakeTimers();
    const { boots } = await abandonFirstCaller();
    await pastBudgetAndCooldown();

    /* A repeat waiter is refused while the orphan is in flight. */
    const errorB = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;
    expect(errorB.bootProvenance!.bootDeadlineReported).toBe(true);

    /* The host injects its own store: inflight and cooldown are cleared with it. */
    const host = makeStore("host-injected");
    setHostTaskStore(PROJECT_ROOT, host);

    const served = await __getStoreForTesting(PROJECT_ROOT, 5_000);
    expect(served).toBe(host);
    expect(boots()).toBe(1);
  });
});

describe("the refusal is credential-safe, gated-surface honest, and fingerprint-distinct", () => {
  it("T8: bootId is boot#N and no rendered text or detail carries connection material", async () => {
    vi.useFakeTimers();
    await abandonFirstCaller();
    await pastBudgetAndCooldown();
    const errorB = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;

    expect(errorB.bootProvenance!.bootId).toMatch(/^boot#\d+$/);
    const result = buildStoreBootStallResult("fn_agent_show", errorB);
    const text = String(result.content[0]?.text);
    const detailsJson = JSON.stringify(result.details);
    for (const surface of [text, detailsJson]) {
      expect(surface).not.toMatch(/postgres:\/\/|s3cret|db\.internal/);
      /* The project root is a path fragment; the answer names an id, never a path. */
      expect(surface).not.toContain(PROJECT_ROOT);
    }
  });

  it("T9: the policy-gated surface answers the new class as retryable, never as a denial", async () => {
    vi.useFakeTimers();
    await abandonFirstCaller();
    await pastBudgetAndCooldown();

    const gated = await __applyAgentPolicyGateForTesting(
      "fn_task_retry",
      { id: "RUFU-1099" },
      { cwd: PROJECT_ROOT, agentId: "agent-boot-waiter" } as never,
    );

    expect(gated).not.toBeNull();
    expect(gated?.isError).toBe(true);
    expect(gated?.details?.deniedFor).toBeUndefined();
    expect(gated?.details).toMatchObject({ transient: "taskstore-boot-timeout", retryable: true });
    expect(String(gated?.content[0]?.text)).toContain("Retry this same call");
    expect(String(gated?.content[0]?.text)).toContain("had not finished");
  });

  it("T10: the three rejection fingerprints are mutually exclusive and all transient", async () => {
    vi.useFakeTimers();
    const { error: errorDeadline } = await abandonFirstCaller();

    /* Shape 2: a caller arriving INSIDE the cooldown window while the orphan is in flight. */
    await vi.advanceTimersByTimeAsync(1);
    const errorCooldown = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;

    /* Shape 3: a caller arriving after the cooldown expired while the same attempt is in flight. */
    await pastBudgetAndCooldown();
    const errorRepeat = (await reject(__getStoreForTesting(PROJECT_ROOT, BUDGET_MS))) as TaskStoreBootTransientError;

    const m1 = errorDeadline.message;
    const m2 = errorCooldown.message;
    const m3 = errorRepeat.message;

    /* All three are the stall class — never a denial, never a real failure. */
    for (const error of [errorDeadline, errorCooldown, errorRepeat]) {
      expect(error).toBeInstanceOf(TaskStoreBootTransientError);
      expect(isTransientStoreBootFailure(error)).toBe(true);
    }

    const DEADLINE_FINGERPRINT = /timed out after \d+ms/;
    /* Shape 1 is the only bare-budget sentence; shapes 2 and 3 never wear it. */
    expect(m1).toMatch(DEADLINE_FINGERPRINT);
    expect(m2).not.toMatch(DEADLINE_FINGERPRINT);
    expect(m3).not.toMatch(DEADLINE_FINGERPRINT);
    /* Shape 2 names the cooldown; shape 3 never borrows it. */
    expect(m2).toContain("recently failed (cooldown 5000ms)");
    expect(m3).not.toContain("recently failed (cooldown");
    /* Shape 3 names the boot and the honest boundary; it never claims the boot never finishes. */
    expect(m3).toMatch(/had not finished/);
    expect(m3).toMatch(/boot#\d+/);
    expect(m3).not.toMatch(/never (finishes|completes)|is dead|stuck forever/i);
    /* No shape is a policy denial. */
    for (const message of [m1, m2, m3]) {
      expect(message).not.toMatch(/denied:/i);
      expect(message).not.toMatch(/failing closed/i);
    }
  });
});