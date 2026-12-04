import { describe, expect, it } from "vitest";
import {
  DEFAULT_STAGNATION_ADVANCE_WINDOW_HOURS,
  DEFAULT_STAGNATION_COMPLETE_WINDOW_HOURS,
  MAX_STAGNATION_WINDOW_HOURS,
  MIN_STAGNATION_WINDOW_HOURS,
  resolveBoardStagnationPolicy,
} from "../self-healing/board-stagnation.js";

/*
FNXC:BoardStagnationAlert 2026-12-03-11:05 (RUFU-1203 Step 2):
The resolver is the only place the stagnation settings become numbers, mirroring how
`resolvePlanningRecencyPolicy` owns the RUFU-1168 pair. Each case below is the contract the aggregate sweep
relies on: `null` before evaluation, declared hours honoured, oversized clamped to the ceiling rather than
trusted, an unusable value falling back to the CODE default rather than the widest window (an operator who
typed 0 meant "less", not "never"), and an advance window below the completion window clamped UP so the
completion conjunct cannot be made unreachable by a config pair.
*/

const HOURS = 60 * 60_000;
const on = { boardStagnationAlertingEnabled: true } as const;

describe("resolveBoardStagnationPolicy", () => {
  it("returns null when the alert is off, absent, or anything but exactly true", () => {
    expect(resolveBoardStagnationPolicy(undefined)).toBeNull();
    expect(resolveBoardStagnationPolicy({})).toBeNull();
    expect(resolveBoardStagnationPolicy({ boardStagnationAlertingEnabled: false })).toBeNull();
    expect(resolveBoardStagnationPolicy({ boardStagnationCompleteWindowHours: 24 })).toBeNull();
    expect(resolveBoardStagnationPolicy({ ...on, boardStagnationAlertingEnabled: false as true })).toBeNull();
  });

  it("honours declared hours and keeps the two windows distinct", () => {
    const policy = resolveBoardStagnationPolicy({
      ...on,
      boardStagnationCompleteWindowHours: 6,
      boardStagnationAdvanceWindowHours: 30,
    })!;
    expect(policy.completionMs).toBe(6 * HOURS);
    expect(policy.advanceMs).toBe(30 * HOURS);
    expect(policy.completionHours).toBe(6);
    expect(policy.advanceHours).toBe(30);
  });

  it("clamps an oversized window to the ceiling rather than trusting it", () => {
    const policy = resolveBoardStagnationPolicy({
      ...on,
      boardStagnationCompleteWindowHours: 4000,
      boardStagnationAdvanceWindowHours: 4000,
    })!;
    expect(policy.completionHours).toBe(MAX_STAGNATION_WINDOW_HOURS);
    expect(policy.advanceHours).toBe(MAX_STAGNATION_WINDOW_HOURS);
  });

  it("clamps a sub-hour window up to the floor instead of accepting a sub-poll window", () => {
    const policy = resolveBoardStagnationPolicy({
      ...on,
      boardStagnationCompleteWindowHours: 0.25,
      boardStagnationAdvanceWindowHours: 0.5,
    })!;
    expect(policy.completionHours).toBe(MIN_STAGNATION_WINDOW_HOURS);
    expect(policy.advanceHours).toBe(MIN_STAGNATION_WINDOW_HOURS);
  });

  it("falls back to the code default for an unusable value, never to the widest window", () => {
    for (const unusable of [undefined, 0, -5, Number.NaN, "48"] as const) {
      const policy = resolveBoardStagnationPolicy({
        ...on,
        boardStagnationCompleteWindowHours: unusable as number | undefined,
        boardStagnationAdvanceWindowHours: unusable as number | undefined,
      })!;
      expect(policy.completionHours, `completion for ${String(unusable)}`).toBe(
        DEFAULT_STAGNATION_COMPLETE_WINDOW_HOURS,
      );
      expect(policy.advanceHours, `advance for ${String(unusable)}`).toBe(
        DEFAULT_STAGNATION_ADVANCE_WINDOW_HOURS,
      );
    }
  });

  it("clamps an advance window below the completion window up to it", () => {
    const policy = resolveBoardStagnationPolicy({
      ...on,
      boardStagnationCompleteWindowHours: 48,
      boardStagnationAdvanceWindowHours: 12,
    })!;
    expect(policy.advanceHours).toBe(48);
    expect(policy.advanceMs).toBeGreaterThanOrEqual(policy.completionMs);
  });

  it("ships the documented defaults", () => {
    expect(DEFAULT_STAGNATION_COMPLETE_WINDOW_HOURS).toBe(24);
    expect(DEFAULT_STAGNATION_ADVANCE_WINDOW_HOURS).toBe(72);
  });
});
