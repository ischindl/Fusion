import { existsSync } from "node:fs";
import {
  createTaskStoreForBackend,
  resolveEffectiveConcurrency,
  type BootStage,
  type RegisteredProject,
  type TaskStore,
} from "@fusion/core";
import { settleWithin } from "../util/settle-within.js";

/*
FNXC:EngineStartBounds 2026-12-22-02:24:
RUFU-1324 measured a legitimate contended schema pass holding the global boot lock for 7-22 s.
The manager's default is therefore 45 s: far below the 600 s attempt ceiling, but above a healthy
cold boot. HybridExecutor deliberately keeps its own 2 500 ms default; only the mechanism is shared.
*/
export const DEFAULT_STARTUP_CAPACITY_PROBE_TIMEOUT_MS = 45_000;

/** The awaited leg that can prevent a settings-only startup probe from settling. */
export type StartupCapacityBoundary =
  | "shared-store-settings"
  | "store-boot"
  | "settings-read"
  | "store-shutdown";

export interface StartupCapacityProbeTimings {
  sharedStoreSettingsMs?: number;
  storeBootMs?: number;
  settingsReadMs?: number;
  storeShutdownMs?: number;
}

export type StartupCapacity = ReturnType<typeof resolveEffectiveConcurrency>;
type StartupCapacitySettings = Parameters<typeof resolveEffectiveConcurrency>[0];

export interface StartupCapacityProbeValue {
  kind: "settings" | "snapshot";
  settings?: StartupCapacitySettings;
}

export interface StartupCapacityProbeOptions {
  project: RegisteredProject;
  workingDirectory: string;
  /** A same-root external store is read directly; no second store is booted for it. */
  externalTaskStore?: TaskStore;
  onBootStage?: (stage: BootStage) => void;
  /** Optional settings-read phase notification; boot-stage events are forwarded unchanged. */
  onSettingsRead?: (event: { durationMs: number; ok: boolean }) => void;
}

export interface StartupCapacityProbeExecution {
  promise: Promise<StartupCapacityProbeValue>;
  currentBoundary: () => StartupCapacityBoundary | undefined;
  failureBoundary: () => StartupCapacityBoundary | undefined;
  timings: () => StartupCapacityProbeTimings;
}

export interface StartupCapacityProbeResult {
  capacity: StartupCapacity;
  source: "project-settings" | "registry-snapshot";
  boundary?: StartupCapacityBoundary;
  timedOut?: boolean;
  message?: string;
  /** The original refusal, when the probe rejected rather than timed out. */
  error?: unknown;
  timings: StartupCapacityProbeTimings;
}

const TIMING_KEY: Record<StartupCapacityBoundary, keyof StartupCapacityProbeTimings> = {
  "shared-store-settings": "sharedStoreSettingsMs",
  "store-boot": "storeBootMs",
  "settings-read": "settingsReadMs",
  "store-shutdown": "storeShutdownMs",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/*
FNXC:EngineStartBounds 2026-12-22-02:24:
The execution keeps the probe chain alive after a caller takes the fallback. Its finally-style
shutdown path belongs to the chain, so a late boot is closed exactly once and a late rejection is
handled by the caller's catch before settleWithin can report the timeout.
*/
export function createStartupCapacityProbe(
  options: StartupCapacityProbeOptions,
): StartupCapacityProbeExecution {
  let lastBoundary: StartupCapacityBoundary | undefined;
  let failedBoundary: StartupCapacityBoundary | undefined;
  let active: { boundary: StartupCapacityBoundary; startedAt: number } | undefined;
  const durations: StartupCapacityProbeTimings = {};

  const finish = (): void => {
    if (!active) return;
    durations[TIMING_KEY[active.boundary]] = Math.max(0, Date.now() - active.startedAt);
    active = undefined;
  };
  const begin = (boundary: StartupCapacityBoundary): number => {
    finish();
    lastBoundary = boundary;
    active = { boundary, startedAt: Date.now() };
    return active.startedAt;
  };
  const currentBoundary = (): StartupCapacityBoundary | undefined => active?.boundary ?? lastBoundary;
  const timings = (): StartupCapacityProbeTimings => {
    const snapshot = { ...durations };
    if (active) {
      snapshot[TIMING_KEY[active.boundary]] = Math.max(0, Date.now() - active.startedAt);
    }
    return snapshot;
  };
  const notifySettingsRead = (durationMs: number, ok: boolean): void => {
    try {
      options.onSettingsRead?.({ durationMs, ok });
    } catch {
      // Observers are diagnostics, never a reason to fail a capacity read.
    }
  };

  const run = async (): Promise<StartupCapacityProbeValue> => {
    const externalStore = options.externalTaskStore;
    if (externalStore) {
      begin("shared-store-settings");
      try {
        const settings = await externalStore.getSettingsFast.call(externalStore);
        finish();
        return { kind: "settings", settings };
      } catch (error) {
        finish();
        failedBoundary = "shared-store-settings";
        throw error;
      }
    }

    // A missing root cannot host a project-scoped store (notably a stale registry row).
    if (!existsSync(options.workingDirectory)) return { kind: "snapshot" };

    begin("store-boot");
    let boot: Awaited<ReturnType<typeof createTaskStoreForBackend>>;
    try {
      boot = await createTaskStoreForBackend({
        rootDir: options.workingDirectory,
        projectId: options.project.id,
        onBootStage: options.onBootStage,
      });
    } catch (error) {
      finish();
      failedBoundary = "store-boot";
      throw error;
    }
    finish();

    const settingsStartedAt = begin("settings-read");
    let settings: StartupCapacitySettings;
    try {
      settings = await boot.taskStore.getSettingsFast();
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - settingsStartedAt);
      finish();
      notifySettingsRead(durationMs, false);
      failedBoundary = "settings-read";
      // The store still has to close even when the settings read refused. Preserve the primary
      // refusal if shutdown also refuses; the boundary still names the leg that was open.
      begin("store-shutdown");
      try {
        await boot.shutdown();
      } catch {
        // The settings refusal remains the attributable failure.
      } finally {
        finish();
      }
      throw error;
    }
    const settingsDurationMs = Math.max(0, Date.now() - settingsStartedAt);
    finish();
    notifySettingsRead(settingsDurationMs, true);

    begin("store-shutdown");
    try {
      await boot.shutdown();
    } catch (error) {
      finish();
      failedBoundary = "store-shutdown";
      throw error;
    }
    finish();
    return { kind: "settings", settings };
  };

  return {
    promise: run(),
    currentBoundary,
    failureBoundary: () => failedBoundary ?? currentBoundary(),
    timings,
  };
}

/**
 * Read live startup capacity inside one named bound. A refusal and a timeout both return the
 * registry snapshot, but carry different `timedOut` and `boundary` evidence for the host adapter.
 */
export async function probeStartupCapacity(
  options: StartupCapacityProbeOptions & { timeoutMs?: number },
): Promise<StartupCapacityProbeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_STARTUP_CAPACITY_PROBE_TIMEOUT_MS;
  const execution = createStartupCapacityProbe(options);
  // The chain owns its late teardown; this handler prevents a late refusal becoming unhandled.
  execution.promise.catch(() => {});
  const settled = await settleWithin(execution.promise, timeoutMs);
  const registryCapacity = (): StartupCapacity => resolveEffectiveConcurrency(options.project.settings);

  if (settled.status === "value") {
    if (settled.value.kind === "snapshot") {
      return {
        capacity: registryCapacity(),
        source: "registry-snapshot",
        timings: execution.timings(),
      };
    }
    return {
      capacity: resolveEffectiveConcurrency(settled.value.settings),
      source: "project-settings",
      timings: execution.timings(),
    };
  }

  const boundary = settled.status === "rejected"
    ? execution.failureBoundary() ?? "store-boot"
    : execution.currentBoundary() ?? "store-boot";
  if (settled.status === "rejected") {
    return {
      capacity: registryCapacity(),
      source: "registry-snapshot",
      boundary,
      timedOut: false,
      message: errorMessage(settled.error),
      error: settled.error,
      timings: execution.timings(),
    };
  }
  return {
    capacity: registryCapacity(),
    source: "registry-snapshot",
    boundary,
    timedOut: true,
    message: `Startup capacity probe exceeded ${timeoutMs}ms at ${boundary}`,
    timings: execution.timings(),
  };
}
