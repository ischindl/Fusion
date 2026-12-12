import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_SETTINGS } from "../types.js";
import {
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_PLANNING_CONCURRENCY,
  DEFAULT_MAX_WORKTREES,
  resolveEffectiveConcurrency,
  resolveMaxConcurrentSetting,
  resolveMaxPlanningConcurrencySetting,
} from "../workflows/workflow-capacity.js";

/*
FNXC:CapacityModel 2026-08-22-00:09:
FN-9189's surface audit requires invalid persisted maxConcurrent values to resolve identically through both exported entry points. Production callers use the agent ceiling, so this shared matrix protects it from leaking an invalid scalar after the fallback resolver sanitizes it.
*/
const INVALID_MAX_CONCURRENT_CASES = [
  ["zero", 0],
  ["negative", -3],
  ["NaN", Number.NaN],
  ["Infinity", Infinity],
  ["-Infinity", -Infinity],
  ["numeric string", "2"],
  ["null", null],
  ["undefined", undefined],
  ["missing key", {}],
] as const;

function invalidMaxConcurrentSettings(value: unknown) {
  return (value !== null && typeof value === "object" ? value : { maxConcurrent: value }) as never;
}

describe("resolveEffectiveConcurrency", () => {
  /*
  FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
  Every whole-object assertion below now carries `maxPlanningConcurrency`: the resolver gained a third
  dimension, so a test that pins the OLD two-key shape would assert the behavior this change removed.
  */
  it("uses shipped defaults for absent values", () => {
    expect(resolveEffectiveConcurrency(undefined)).toEqual({
      maxConcurrent: DEFAULT_PROJECT_SETTINGS.maxConcurrent,
      worktreeLimit: DEFAULT_PROJECT_SETTINGS.maxWorktrees,
      maxPlanningConcurrency: DEFAULT_MAX_PLANNING_CONCURRENCY,
    });
  });

  it.each(INVALID_MAX_CONCURRENT_CASES)("falls back for invalid maxConcurrent: %s", (_label, value) => {
    expect(resolveMaxConcurrentSetting(invalidMaxConcurrentSettings(value))).toBe(DEFAULT_PROJECT_SETTINGS.maxConcurrent);
  });

  it.each(INVALID_MAX_CONCURRENT_CASES)("returns a finite default agent ceiling for invalid maxConcurrent: %s", (_label, value) => {
    const resolved = resolveEffectiveConcurrency(invalidMaxConcurrentSettings(value));

    expect(resolved).toEqual({
      maxConcurrent: DEFAULT_PROJECT_SETTINGS.maxConcurrent,
      worktreeLimit: DEFAULT_PROJECT_SETTINGS.maxWorktrees,
      maxPlanningConcurrency: DEFAULT_MAX_PLANNING_CONCURRENCY,
    });
    expect(Number.isFinite(resolved.maxConcurrent)).toBe(true);
    expect(resolved.maxConcurrent).toBeGreaterThan(0);
  });

  it.each(INVALID_MAX_CONCURRENT_CASES)("keeps the worktree dimension independent for invalid maxConcurrent: %s", (_label, value) => {
    expect(resolveEffectiveConcurrency({
      ...invalidMaxConcurrentSettings(value),
      maxWorktrees: 1,
      worktreeLimitEnabled: true,
    })).toEqual({
      maxConcurrent: DEFAULT_PROJECT_SETTINGS.maxConcurrent,
      worktreeLimit: 1,
      maxPlanningConcurrency: DEFAULT_MAX_PLANNING_CONCURRENCY,
    });
  });

  it.each(INVALID_MAX_CONCURRENT_CASES)("removes the worktree dimension when disabled for invalid maxConcurrent: %s", (_label, value) => {
    expect(resolveEffectiveConcurrency({
      ...invalidMaxConcurrentSettings(value),
      worktreeLimitEnabled: false,
    })).toEqual({
      maxConcurrent: DEFAULT_PROJECT_SETTINGS.maxConcurrent,
      worktreeLimit: null,
      maxPlanningConcurrency: DEFAULT_MAX_PLANNING_CONCURRENCY,
    });
  });

  it("keeps maxConcurrent 30 independent from maxWorktrees 3", () => {
    expect(resolveEffectiveConcurrency({ maxConcurrent: 30, maxWorktrees: 3, worktreeLimitEnabled: true })).toEqual({
      maxConcurrent: 30,
      worktreeLimit: 3,
      maxPlanningConcurrency: DEFAULT_MAX_PLANNING_CONCURRENCY,
    });
  });

  it("makes the worktree dimension structurally absent when disabled", () => {
    expect(resolveEffectiveConcurrency({ maxConcurrent: 8, maxWorktrees: 4, worktreeLimitEnabled: false })).toEqual({
      maxConcurrent: 8,
      worktreeLimit: null,
      maxPlanningConcurrency: DEFAULT_MAX_PLANNING_CONCURRENCY,
    });
  });

  /*
  FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
  The planning dimension is a POSITIVE-FINITE scalar only: there is deliberately no "disable" sentinel
  (0/Infinity/"8" all fall back to the default), because a cap that an operator can accidentally turn
  off is a cap that stops bounding the planning front.
  */
  it("resolves a valid persisted maxPlanningConcurrency", () => {
    expect(resolveMaxPlanningConcurrencySetting({ maxPlanningConcurrency: 12 })).toBe(12);
  });

  it.each(INVALID_MAX_CONCURRENT_CASES)("falls back for invalid maxPlanningConcurrency: %s", (_label, value) => {
    const settings = (value !== null && typeof value === "object"
      ? { ...value, maxPlanningConcurrency: value }
      : { maxPlanningConcurrency: value }) as never;
    expect(resolveMaxPlanningConcurrencySetting(settings)).toBe(DEFAULT_MAX_PLANNING_CONCURRENCY);
  });

  it("treats zero, negatives, and non-finite planning caps as absent", () => {
    expect(resolveMaxPlanningConcurrencySetting({ maxPlanningConcurrency: 0 })).toBe(DEFAULT_MAX_PLANNING_CONCURRENCY);
    expect(resolveMaxPlanningConcurrencySetting({ maxPlanningConcurrency: -5 })).toBe(DEFAULT_MAX_PLANNING_CONCURRENCY);
    expect(resolveMaxPlanningConcurrencySetting({ maxPlanningConcurrency: Number.POSITIVE_INFINITY })).toBe(DEFAULT_MAX_PLANNING_CONCURRENCY);
  });

  it("ships the planning default at 10 (operator decision 2026-12-12)", () => {
    expect(DEFAULT_MAX_PLANNING_CONCURRENCY).toBe(10);
    expect(DEFAULT_PROJECT_SETTINGS.maxPlanningConcurrency).toBe(10);
  });

  it("keeps exported capacity defaults aligned with shipped settings", () => {
    expect(DEFAULT_MAX_CONCURRENT).toBe(DEFAULT_PROJECT_SETTINGS.maxConcurrent);
    expect(DEFAULT_MAX_WORKTREES).toBe(DEFAULT_PROJECT_SETTINGS.maxWorktrees);
  });
});
