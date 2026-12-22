import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegisteredProject } from "@fusion/core";

const { createTaskStoreForBackendMock } = vi.hoisted(() => ({
  createTaskStoreForBackendMock: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fusion/core")>();
  return { ...actual, createTaskStoreForBackend: createTaskStoreForBackendMock };
});

import {
  DEFAULT_STARTUP_CAPACITY_PROBE_TIMEOUT_MS,
  probeStartupCapacity,
} from "../startup-capacity-probe.js";
import { DEFAULT_STARTUP_CAPACITY_PROBE_TIMEOUT_MS as HYBRID_PROBE_TIMEOUT_MS } from "../../concurrency/hybrid-executor.js";

interface BootedStore {
  taskStore: { getSettingsFast: ReturnType<typeof vi.fn> };
  shutdown: ReturnType<typeof vi.fn>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function bootedStore(settings: Record<string, unknown> = { maxConcurrent: 7 }): BootedStore {
  return {
    taskStore: { getSettingsFast: vi.fn().mockResolvedValue(settings) },
    shutdown: vi.fn().mockResolvedValue(undefined),
  };
}

describe("startup capacity probe", () => {
  let dir: string;
  let project: RegisteredProject;

  beforeEach(async () => {
    vi.clearAllMocks();
    createTaskStoreForBackendMock.mockReset();
    dir = await mkdtemp(join(tmpdir(), "startup-capacity-probe-"));
    project = {
      id: "proj_probe",
      settings: { maxConcurrent: 3, maxWorktrees: 4 },
    } as RegisteredProject;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps the manager and hybrid host defaults intentionally different", () => {
    expect(DEFAULT_STARTUP_CAPACITY_PROBE_TIMEOUT_MS).toBe(45_000);
    expect(HYBRID_PROBE_TIMEOUT_MS).toBe(2_500);
    expect(DEFAULT_STARTUP_CAPACITY_PROBE_TIMEOUT_MS).not.toBe(HYBRID_PROBE_TIMEOUT_MS);
  });

  it("uses a live read and names no failed boundary", async () => {
    const boot = bootedStore();
    createTaskStoreForBackendMock.mockResolvedValue(boot);

    const result = await probeStartupCapacity({ project, workingDirectory: dir });

    expect(result.source).toBe("project-settings");
    expect(result.capacity.maxConcurrent).toBe(7);
    expect(result.boundary).toBeUndefined();
    expect(result.timedOut).toBeUndefined();
    expect(boot.shutdown).toHaveBeenCalledTimes(1);
    expect(result.timings.settingsReadMs).toBeGreaterThanOrEqual(0);
    expect(result.timings.storeShutdownMs).toBeGreaterThanOrEqual(0);
  });

  it("names the boot leg on a refusal without calling it a timeout", async () => {
    createTaskStoreForBackendMock.mockRejectedValue(new Error("boot refused"));

    const result = await probeStartupCapacity({ project, workingDirectory: dir });

    expect(result.source).toBe("registry-snapshot");
    expect(result.capacity.maxConcurrent).toBe(3);
    expect(result.boundary).toBe("store-boot");
    expect(result.timedOut).toBe(false);
    expect(result.message).toBe("boot refused");
  });

  it("names the settings-read leg when that read refuses", async () => {
    const boot = bootedStore();
    boot.taskStore.getSettingsFast.mockRejectedValue(new Error("settings refused"));
    createTaskStoreForBackendMock.mockResolvedValue(boot);

    const result = await probeStartupCapacity({ project, workingDirectory: dir });

    expect(result.boundary).toBe("settings-read");
    expect(result.timedOut).toBe(false);
    expect(boot.shutdown).toHaveBeenCalledTimes(1);
  });

  it("names the shutdown leg when teardown refuses", async () => {
    const boot = bootedStore();
    boot.shutdown.mockRejectedValue(new Error("shutdown refused"));
    createTaskStoreForBackendMock.mockResolvedValue(boot);

    const result = await probeStartupCapacity({ project, workingDirectory: dir });

    expect(result.boundary).toBe("store-shutdown");
    expect(result.timedOut).toBe(false);
  });

  it("returns at the bound for a never-settling boot and names the bound in ms", async () => {
    vi.useFakeTimers();
    createTaskStoreForBackendMock.mockReturnValue(new Promise(() => {}));

    const resultPromise = probeStartupCapacity({ project, workingDirectory: dir, timeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    const result = await resultPromise;

    expect(result.source).toBe("registry-snapshot");
    expect(result.boundary).toBe("store-boot");
    expect(result.timedOut).toBe(true);
    expect(result.message).toContain("25ms");
    expect(result.message).toContain("store-boot");
    expect(result.timings.storeBootMs).toBeGreaterThanOrEqual(25);
  });

  it("closes a late store exactly once after the fallback was taken", async () => {
    vi.useFakeTimers();
    const pendingBoot = deferred<BootedStore>();
    const boot = bootedStore({ maxConcurrent: 9 });
    createTaskStoreForBackendMock.mockReturnValue(pendingBoot.promise);

    const resultPromise = probeStartupCapacity({ project, workingDirectory: dir, timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    await expect(resultPromise).resolves.toMatchObject({ source: "registry-snapshot", timedOut: true });

    pendingBoot.resolve(boot);
    await vi.advanceTimersByTimeAsync(0);
    expect(boot.shutdown).toHaveBeenCalledTimes(1);
  });

  it("swallows a late refusal while still closing the late store", async () => {
    vi.useFakeTimers();
    const pendingBoot = deferred<BootedStore>();
    const boot = bootedStore();
    boot.taskStore.getSettingsFast.mockRejectedValue(new Error("late settings refusal"));
    createTaskStoreForBackendMock.mockReturnValue(pendingBoot.promise);

    const resultPromise = probeStartupCapacity({ project, workingDirectory: dir, timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    await resultPromise;

    pendingBoot.resolve(boot);
    await vi.advanceTimersByTimeAsync(0);
    expect(boot.shutdown).toHaveBeenCalledTimes(1);
  });

  it("does not call the store factory for a missing working directory", async () => {
    const result = await probeStartupCapacity({
      project,
      workingDirectory: join(dir, "missing"),
    });

    expect(result.source).toBe("registry-snapshot");
    expect(result.boundary).toBeUndefined();
    expect(createTaskStoreForBackendMock).not.toHaveBeenCalled();
  });
});
