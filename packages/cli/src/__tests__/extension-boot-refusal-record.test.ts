import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __clearExtensionStoreBootStateForTesting,
  __getStoreForTesting,
  __resolveProjectRootForTesting,
  __setExtensionStoreBootFactoryForTesting,
  buildStoreBootStallResult,
  clearHostTaskStores,
  closeCachedStores,
  formatBootStages,
  TaskStoreBootTransientError,
} from "../extension.js";
import type { BootStage, TaskStore } from "@fusion/core";

/*
FNXC:ExtensionBootRefusalRecord 2026-12-15-08:00:
RUFU-1398 — the STAS-549 field evidence (RUFU-988 evidence pack, measured 2026-12-07) left two
refusal-record facts encoded nowhere: the stage record is a PER-ATTEMPT FROZEN SNAPSHOT (phase
numbers stayed byte-identical across refusals while elapsed grew 30,164 -> 66,083 -> 309,904 ms),
and the phase line can be ABSENT ENTIRELY while the breach is real (connect-only regime out of
one process). These tests pin both shapes through the same testing seams the sibling
extension-boot-stage-attribution.test.ts drives, so a later change that recomputes stage numbers
from elapsed or fabricates a phase line turns this file red.
*/

const PROJECT_ROOT = __resolveProjectRootForTesting(process.cwd());
const TINY_BUDGET_MS = 20;
const GROWN_BUDGET_MS = 200;

type BootFactoryArg = Parameters<typeof __setExtensionStoreBootFactoryForTesting>[0];

function bootFactory(factory: (options: { onBootStage?: (stage: BootStage) => void }) => Promise<unknown>): BootFactoryArg {
  return factory as unknown as BootFactoryArg;
}

/** Reports FIXED stage numbers, then hangs: the stage record must stay frozen per attempt. */
function fixedStallFactory(options: { onBootStage?: (stage: BootStage) => void }): Promise<never> {
  options.onBootStage?.({ phase: "connect", durationMs: 4, ok: true });
  options.onBootStage?.({ phase: "applySchema", durationMs: 31, ok: true });
  return new Promise<never>(() => {});
}

/** Reports ONLY connect, then hangs: the connect-only regime the field refusal showed. */
function connectOnlyStallFactory(options: { onBootStage?: (stage: BootStage) => void }): Promise<never> {
  options.onBootStage?.({ phase: "connect", durationMs: 4, ok: true });
  return new Promise<never>(() => {});
}

/** Reports nothing at all, then hangs: the zero-phase regime (no line, real breach). */
function silentStallFactory(_options: { onBootStage?: (stage: BootStage) => void }): Promise<never> {
  return new Promise<never>(() => {});
}

async function reject(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined).catch((caught: unknown) => caught);
}

/** The `Boot attribution: …` line out of a stall result's rendered text. */
function attributionLine(text: string): string {
  const match = text.match(/^Boot attribution: .*$/m);
  expect(match, "tool result carries a Boot attribution line").toBeTruthy();
  return match![0];
}

/**
 * The frozen stage-number prefix of an attribution line: the part that must not move with
 * elapsed. The elapsed-derived account terms (`unattributed=…`, `… IN-FLIGHT`, the parenthetical)
 * are stripped, because they legitimately grow with elapsed while the stage record stays frozen.
 */
function frozenAttributionPart(line: string): string {
  return line.split(" unattributed=")[0]!.split(" (elapsed ")[0]!;
}

afterEach(async () => {
  vi.useRealTimers();
  await closeCachedStores();
  __clearExtensionStoreBootStateForTesting();
  clearHostTaskStores();
  vi.restoreAllMocks();
});

describe("the refusal stage record is a frozen per-attempt snapshot, never recomputed from elapsed (RUFU-1398)", () => {
  it("keeps byte-identical stage numbers across refusals while elapsed grows", async () => {
    /*
    Fake timers make the two attempts' elapsed figures deterministic: each attempt's elapsedMs is
    Date.now() minus that attempt's own start, so a growing budget (20ms then 200ms) yields a
    growing elapsed WITHOUT any wall-clock wait, and the factory emits its fixed rows at the
    attempt's first tick (observedAtMs = 0 in both attempts).
    */
    vi.useFakeTimers();
    __setExtensionStoreBootFactoryForTesting(bootFactory(fixedStallFactory));

    /* The rejection handler attaches BEFORE the clock advances: under fake timers the deadline
       fires inside advanceTimersByTimeAsync, and a promise that rejects unhandled would fail the
       run even though every assertion below passes. */
    const first = reject(__getStoreForTesting(PROJECT_ROOT, TINY_BUDGET_MS));
    await vi.advanceTimersByTimeAsync(TINY_BUDGET_MS);
    const error1 = (await first) as TaskStoreBootTransientError;

    /* Between attempts the way the existing pattern does: boot state is cleared (which also
       resets the factory seam), so the factory must be re-injected before the second refusal. */
    __clearExtensionStoreBootStateForTesting();
    __setExtensionStoreBootFactoryForTesting(bootFactory(fixedStallFactory));

    const second = reject(__getStoreForTesting(PROJECT_ROOT, GROWN_BUDGET_MS));
    await vi.advanceTimersByTimeAsync(GROWN_BUDGET_MS);
    const error2 = (await second) as TaskStoreBootTransientError;

    expect(error1).toBeInstanceOf(TaskStoreBootTransientError);
    expect(error2).toBeInstanceOf(TaskStoreBootTransientError);

    // Elapsed grows deterministically between the two refusals…
    expect(error1.elapsedMs).toBeGreaterThanOrEqual(TINY_BUDGET_MS);
    expect(error2.elapsedMs).toBeGreaterThan(error1.elapsedMs);

    // …while the stage numbers are a frozen per-attempt snapshot: byte-identical, never
    // recomputed as elapsed grows (the measured 30,164 -> 66,083 -> 309,904 ms growth ran
    // against byte-identical phase numbers).
    expect(JSON.stringify(error2.stages)).toBe(JSON.stringify(error1.stages));

    // The rendered refusal agrees: identical frozen attribution substring, differing elapsed.
    const result1 = buildStoreBootStallResult("fn_task_update", error1);
    const result2 = buildStoreBootStallResult("fn_task_update", error2);
    const line1 = attributionLine(String(result1.content[0]?.text));
    const line2 = attributionLine(String(result2.content[0]?.text));
    expect(frozenAttributionPart(line2)).toBe(frozenAttributionPart(line1));
    expect(line2).not.toBe(line1);
    expect(result2.details.elapsedMs).toBeGreaterThan(result1.details.elapsedMs);
    expect(result1.details.attribution).toContain("connect=4ms applySchema=31ms");
    expect(result2.details.attribution).toContain("connect=4ms applySchema=31ms");
  });
});

describe("the phase line can be absent entirely while the breach is real (RUFU-1398)", () => {
  it("connect-only regime: the refusal breaches the budget and never fabricates a missing phase line", async () => {
    __setExtensionStoreBootFactoryForTesting(bootFactory(connectOnlyStallFactory));

    const error = (await reject(__getStoreForTesting(PROJECT_ROOT, TINY_BUDGET_MS))) as TaskStoreBootTransientError;

    expect(error).toBeInstanceOf(TaskStoreBootTransientError);
    expect(error.elapsedMs).toBeGreaterThanOrEqual(TINY_BUDGET_MS);

    // The renderer names exactly what emitted: no applySchema/schemaBackend line is invented.
    expect(formatBootStages(error.stages)).toBe("connect=4ms");
    const result = buildStoreBootStallResult("fn_task_update", error);
    const text = String(result.content[0]?.text);
    expect(text).toContain("connect=4ms");
    expect(text).not.toContain("applySchema");
    expect(text).not.toContain("schemaBackend");
  });

  it("zero-phase regime: the empty sentence still carries the real budget breach", async () => {
    __setExtensionStoreBootFactoryForTesting(bootFactory(silentStallFactory));

    const error = (await reject(__getStoreForTesting(PROJECT_ROOT, TINY_BUDGET_MS))) as TaskStoreBootTransientError;

    expect(error).toBeInstanceOf(TaskStoreBootTransientError);
    expect(error.elapsedMs).toBeGreaterThanOrEqual(TINY_BUDGET_MS);

    // The pure renderer's empty-list sentence, verbatim.
    expect(formatBootStages([])).toBe("no boot stage completed before the deadline");
    const result = buildStoreBootStallResult("fn_task_update", error);
    const text = String(result.content[0]?.text);
    // The tool result still names the budget breach even with no phase line at all.
    expect(text).toMatch(new RegExp(`fn_task_update failed: fn extension TaskStore boot timed out after ${TINY_BUDGET_MS}ms\\n`));
    expect(text).toContain("no boot stage completed before the deadline");
  });
});