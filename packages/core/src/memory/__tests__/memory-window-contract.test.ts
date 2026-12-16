import { describe, expect, it } from "vitest";

/*
FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346):
The window rule's contract table. `resolveMemoryWindow` is the ONE authority the file lane
(`getMemoryFile`) and the agent lane (`getAgentMemoryWindow`) call, so the ask-to-served mapping is
pinned here once instead of re-derived per consumer. The two-barrel equality block pins the value
parity between `index.ts` and `index.gate.ts`: the engine-core merge-gate project aliases `@fusion/core`
to the gate barrel, and a name added only to the full barrel binds `undefined` there, where an
`undefined === undefined` assertion passes for free (the RUFU-453 family).
*/

import {
  DEFAULT_MEMORY_GET_LINES,
  MAX_MEMORY_GET_LINES,
  formatMemoryWindowNotice,
  resolveMemoryWindow,
} from "../memory-backend.js";
import * as fullBarrel from "../../index.js";
import * as gateBarrel from "../../index.gate.js";

describe("resolveMemoryWindow ask-to-served table (RUFU-1346)", () => {
  it("an omitted ask serves the published default and is not a clamp", () => {
    const resolution = resolveMemoryWindow(undefined);
    expect(resolution.effectiveLines).toBe(DEFAULT_MEMORY_GET_LINES);
    expect(resolution.usedDefault).toBe(true);
    expect(resolution.windowClamped).toBe(false);
    expect(resolution.requestedLines).toBeUndefined();
  });

  it("a usable ask at or below the cap is served unchanged and unannounced", () => {
    for (const ask of [1, 40, 120, 399, 400]) {
      const resolution = resolveMemoryWindow(ask);
      expect(resolution.effectiveLines).toBe(ask);
      expect(resolution.windowClamped).toBe(false);
      expect(resolution.usedDefault).toBe(false);
      expect(resolution.requestedLines).toBe(ask);
    }
  });

  it("an above-cap ask is served at the published maximum and announced as clamped", () => {
    for (const ask of [401, 500, 1_000_000]) {
      const resolution = resolveMemoryWindow(ask);
      expect(resolution.effectiveLines).toBe(MAX_MEMORY_GET_LINES);
      expect(resolution.requestedLines).toBe(ask);
      expect(resolution.windowClamped).toBe(true);
      expect(resolution.usedDefault).toBe(false);
    }
  });

  it("a sub-floor ask is raised to one line and the raise is announced, never silent", () => {
    for (const ask of [0, -5]) {
      const resolution = resolveMemoryWindow(ask);
      expect(resolution.effectiveLines).toBe(1);
      expect(resolution.windowClamped).toBe(true);
    }
  });

  it("a fractional ask is floored to whole lines without being called a clamp", () => {
    const resolution = resolveMemoryWindow(1.7);
    expect(resolution.effectiveLines).toBe(1);
    expect(resolution.requestedLines).toBe(1);
    expect(resolution.windowClamped).toBe(false);
  });

  it("an unusable ask (NaN, Infinity, a non-number) serves the published default, never an empty window", () => {
    for (const ask of [NaN, Infinity, -Infinity]) {
      const resolution = resolveMemoryWindow(ask);
      expect(resolution.effectiveLines).toBe(DEFAULT_MEMORY_GET_LINES);
      expect(resolution.usedDefault).toBe(true);
      expect(resolution.windowClamped).toBe(false);
      expect(resolution.requestedLines).toBeUndefined();
    }
    // A non-number is typed away at the tool schema, but the rule must not trust that: the pre-fix
    // `Math.floor(NaN)` arithmetic on the agent lane produced a silent empty window (RUFU-1346).
    const asUnknown = "500" as unknown as number;
    const resolution = resolveMemoryWindow(asUnknown);
    expect(resolution.effectiveLines).toBe(DEFAULT_MEMORY_GET_LINES);
    expect(resolution.usedDefault).toBe(true);
  });
});

describe("formatMemoryWindowNotice (RUFU-1346)", () => {
  it("states both numbers and the continuation for a clamped ask", () => {
    const notice = formatMemoryWindowNotice(resolveMemoryWindow(500));
    expect(notice).not.toBeNull();
    expect(notice).toContain(`[window clamped to ${MAX_MEMORY_GET_LINES} lines]`);
    expect(notice).toContain("asked for 500");
    expect(notice).toContain(`default ${DEFAULT_MEMORY_GET_LINES} lines, max ${MAX_MEMORY_GET_LINES}`);
    expect(notice).toContain("startLine");
  });

  it("announces a sub-floor raise too", () => {
    const notice = formatMemoryWindowNotice(resolveMemoryWindow(0));
    expect(notice).toContain(`[window clamped to 1 lines]`);
    expect(notice).toContain("asked for 0");
  });

  it("is silent for an omitted count and an untouched ask", () => {
    expect(formatMemoryWindowNotice(resolveMemoryWindow(undefined))).toBeNull();
    expect(formatMemoryWindowNotice(resolveMemoryWindow(120))).toBeNull();
    expect(formatMemoryWindowNotice(resolveMemoryWindow(400))).toBeNull();
    expect(formatMemoryWindowNotice(resolveMemoryWindow(NaN))).toBeNull();
  });
});

describe("two-barrel value parity (RUFU-1346)", () => {
  it("both barrels carry the same DEFAULT_MEMORY_GET_LINES, MAX_MEMORY_GET_LINES, resolveMemoryWindow and formatMemoryWindowNotice", () => {
    expect((fullBarrel as Record<string, unknown>).DEFAULT_MEMORY_GET_LINES).toBe(DEFAULT_MEMORY_GET_LINES);
    expect((gateBarrel as Record<string, unknown>).DEFAULT_MEMORY_GET_LINES).toBe(DEFAULT_MEMORY_GET_LINES);
    expect((fullBarrel as Record<string, unknown>).MAX_MEMORY_GET_LINES).toBe(MAX_MEMORY_GET_LINES);
    expect((gateBarrel as Record<string, unknown>).MAX_MEMORY_GET_LINES).toBe(MAX_MEMORY_GET_LINES);
    expect((fullBarrel as Record<string, unknown>).resolveMemoryWindow).toBe(resolveMemoryWindow);
    expect((gateBarrel as Record<string, unknown>).resolveMemoryWindow).toBe(resolveMemoryWindow);
    expect((fullBarrel as Record<string, unknown>).formatMemoryWindowNotice).toBe(formatMemoryWindowNotice);
    expect((gateBarrel as Record<string, unknown>).formatMemoryWindowNotice).toBe(formatMemoryWindowNotice);
  });
});