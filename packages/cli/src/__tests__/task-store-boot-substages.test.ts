import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootStage, TaskStore } from "@fusion/core";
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

/*
FNXC:TaskStoreConstructSubstages 2026-12-20-05:12 (RUFU-1284):
RUFU-1284 Step 1 pins that the construct window's sub-items — taskStore.constructor and the
store-open backlog taskStore.init — are reported through the boot-stage channel and survive the
real getStore wrapper onto the transient error an agent tool actually reads. Every case here
drives __getStoreForTesting (the real wrapper) with an injected factory; helper-only assertions
against hand-built rows do not count as reachability.
*/

const PROJECT_ROOT = __resolveProjectRootForTesting(process.cwd());
const TINY_BUDGET_MS = 20;

type BootFactoryArg = Parameters<typeof __setExtensionStoreBootFactoryForTesting>[0];

function bootFactory(factory: (options: { onBootStage?: (stage: BootStage) => void }) => Promise<unknown>): BootFactoryArg {
  return factory as unknown as BootFactoryArg;
}

function fakeStore(): TaskStore {
  return { id: "fake-store" } as unknown as TaskStore;
}

async function reject(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined).catch((caught: unknown) => caught);
}

afterEach(async () => {
  await closeCachedStores();
  __clearExtensionStoreBootStateForTesting();
  clearHostTaskStores();
  vi.restoreAllMocks();
});

describe("construct-window sub-stages survive the real getStore wrapper (RUFU-1284 Step 1)", () => {
  it("names taskStore.init IN-FLIGHT when the budget expires inside the store-open backlog", async () => {
    __setExtensionStoreBootFactoryForTesting(bootFactory((options) => {
      options.onBootStage?.({ phase: "taskStore.construct", durationMs: 0, ok: true, state: "started" });
      options.onBootStage?.({ phase: "taskStore.constructor", durationMs: 0, ok: true, state: "started" });
      options.onBootStage?.({ phase: "taskStore.constructor", durationMs: 5, ok: true });
      options.onBootStage?.({ phase: "taskStore.init", durationMs: 0, ok: true, state: "started" });
      return new Promise<never>(() => {});
    }));

    const error = await reject(__getStoreForTesting(PROJECT_ROOT, TINY_BUDGET_MS)) as TaskStoreBootTransientError;

    expect(error).toBeInstanceOf(TaskStoreBootTransientError);
    /* The wrapper stamped observedAtMs on every row and carried them onto the typed error. */
    expect(error.stages.map((stage) => stage.phase)).toEqual([
      "taskStore.construct",
      "taskStore.constructor",
      "taskStore.constructor",
      "taskStore.init",
    ]);
    expect(error.stages.every((stage) => Number.isFinite(stage.observedAtMs))).toBe(true);

    const result = buildStoreBootStallResult("fn_task_show", error);
    expect(result.details.inFlightPhase).toBe("taskStore.init");
    expect(result.details.coveredMs + result.details.unattributedMs).toBe(result.details.elapsedMs);
    const text = String(result.content[0]?.text);
    expect(text).toContain("taskStore.constructor=5ms");
    expect(text).toContain("taskStore.init=");
    expect(text).toContain("IN-FLIGHT");

    const attribution = formatBootStages(error.stages, error.elapsedMs);
    expect(attribution).toContain("taskStore.init=");
    expect(attribution).toContain("IN-FLIGHT");
    /* Credential safety is inherited: phase names carry no connection material. */
    expect(attribution).not.toMatch(/postgres:\/\/|db\.internal/);
  });

  it("names taskStore.constructor IN-FLIGHT when the budget expires inside construction", async () => {
    __setExtensionStoreBootFactoryForTesting(bootFactory((options) => {
      options.onBootStage?.({ phase: "taskStore.construct", durationMs: 0, ok: true, state: "started" });
      options.onBootStage?.({ phase: "taskStore.constructor", durationMs: 0, ok: true, state: "started" });
      return new Promise<never>(() => {});
    }));

    const error = await reject(__getStoreForTesting(PROJECT_ROOT, TINY_BUDGET_MS)) as TaskStoreBootTransientError;

    expect(error).toBeInstanceOf(TaskStoreBootTransientError);
    const result = buildStoreBootStallResult("fn_task_update", error);
    expect(result.details.inFlightPhase).toBe("taskStore.constructor");
    expect(result.details.coveredMs + result.details.unattributedMs).toBe(result.details.elapsedMs);
    expect(String(result.content[0]?.text)).toContain("taskStore.constructor=");
  });

  it("records both sub-stages on the console terminal line of a completed boot", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    __setExtensionStoreBootFactoryForTesting(bootFactory((options) => {
      options.onBootStage?.({ phase: "taskStore.construct", durationMs: 0, ok: true, state: "started" });
      options.onBootStage?.({ phase: "taskStore.constructor", durationMs: 0, ok: true, state: "started" });
      options.onBootStage?.({ phase: "taskStore.constructor", durationMs: 3, ok: true });
      options.onBootStage?.({ phase: "taskStore.init", durationMs: 0, ok: true, state: "started" });
      options.onBootStage?.({ phase: "taskStore.init", durationMs: 7, ok: true });
      options.onBootStage?.({ phase: "taskStore.construct", durationMs: 10, ok: true });
      return Promise.resolve({ taskStore: fakeStore(), shutdown: async () => {} });
    }));

    const served = await __getStoreForTesting(PROJECT_ROOT, 5_000);
    expect(served).toBeDefined();

    const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("taskstore-boot"));
    const terminal = lines.find((line) => line.includes('"outcome":"ok"'));
    expect(terminal).toBeDefined();
    expect(terminal).toContain("taskStore.constructor");
    expect(terminal).toContain("taskStore.init");
  });
});
