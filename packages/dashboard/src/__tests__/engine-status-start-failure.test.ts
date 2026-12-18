/**
 * RUFU-1268 — the pure demotion helper and its best-effort durable read.
 *
 * One helper owns what a recorded engine-start failure does to the `/api/engine/status` payload so
 * the manager-backed arm and the `--no-engine` board cannot drift into two opinions. These cases
 * pin the ladder itself; the arm-level wiring (leftover lane rows, RUFU-938 refusals) is pinned in
 * `engine-status-payload.test.ts` and `ui-only-engine-liveness.test.ts`.
 */
// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { CentralCore } from "@fusion/core";
import type { EngineStartFailureRecord } from "@fusion/core";
import {
  applyEngineStartFailure,
  readEngineStartFailure,
  type NormalizedEngineStartFailure,
} from "../engine-status-start-failure.js";
import type { EngineStatusPayload } from "../server.js";

function failure(overrides: Partial<NormalizedEngineStartFailure> = {}): NormalizedEngineStartFailure {
  return {
    at: new Date(Date.now() - 20_000).toISOString(),
    stage: "runtime-start",
    message: "Engine start did not settle within its deadline",
    timedOut: true,
    failureCount: 2,
    ...overrides,
  };
}

function payload(overrides: Partial<EngineStatusPayload> = {}): EngineStatusPayload {
  return {
    connected: true,
    starting: false,
    canStart: false,
    canResume: false,
    reason: "live-without-handle",
    ...overrides,
  };
}

describe("applyEngineStartFailure", () => {
  it("returns the payload unchanged when no failure is recorded", () => {
    const base = payload();
    expect(applyEngineStartFailure(base, null)).toBe(base);
  });

  it("keeps a held engine handle's verdict and shows no record", () => {
    const base = payload({ connected: true, engineHandle: true, reason: undefined });
    const out = applyEngineStartFailure(base, failure());
    expect(out).toBe(base);
    expect(out.lastStartFailure).toBeUndefined();
  });

  it("keeps a live engine singleton's verdict and shows no record", () => {
    const base = payload({ connected: true, externallyOwned: true, reason: "externally-owned" });
    const out = applyEngineStartFailure(base, failure());
    expect(out).toBe(base);
    expect(out.lastStartFailure).toBeUndefined();
  });

  it("keeps a paused project's verdict: an intentional stop is never relabelled an outage", () => {
    const base = payload({ connected: false, canResume: true, reason: "paused" });
    const out = applyEngineStartFailure(base, failure());
    expect(out).toBe(base);
  });

  it("an in-flight attempt keeps its verdict and the record rides as context", () => {
    const base = payload({ connected: false, starting: true, reason: "starting" });
    const out = applyEngineStartFailure(base, failure());
    expect(out.connected).toBe(false);
    expect(out.reason).toBe("starting");
    expect(out.lastStartFailure).toMatchObject({ stage: "runtime-start", timedOut: true });
  });

  it("an in-flight attempt already carrying a failure field is untouched", () => {
    const base = payload({ starting: true, reason: "starting", lastStartFailure: { at: "x", stage: "runtime-start", message: "m", timedOut: false } });
    expect(applyEngineStartFailure(base, failure())).toBe(base);
  });

  it("otherwise forces connected:false, reason start-failed, and attaches the record", () => {
    const f = failure();
    const base = payload({ connected: true, runningAgentCount: 1 });
    const out = applyEngineStartFailure(base, f);
    expect(out.connected).toBe(false);
    expect(out.reason).toBe("start-failed");
    expect(out.lastStartFailure).toEqual({
      at: f.at,
      stage: "runtime-start",
      message: f.message,
      timedOut: true,
    });
    // runningAgentCount stays reported honestly: the record removes the liveness CLAIM, not the count.
    expect(out.runningAgentCount).toBe(1);
  });
});

describe("readEngineStartFailure", () => {
  function coreWith(record: EngineStartFailureRecord | null | (() => Promise<EngineStartFailureRecord | null>)) {
    return {
      getEngineStartFailure: vi.fn(async () => (typeof record === "function" ? record() : record)),
    } as unknown as Pick<CentralCore, "getEngineStartFailure">;
  }

  const record: EngineStartFailureRecord = {
    projectId: "proj_aaa",
    at: "2026-12-18T00:00:00.000Z",
    firstFailedAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    stage: "runtime-start",
    message: "boom",
    timedOut: true,
    failureCount: 3,
    host: "h1",
    pid: 42,
  };

  it("normalizes a durable record to the wire shape", async () => {
    const out = await readEngineStartFailure(coreWith(record), "proj_aaa");
    expect(out).toMatchObject({ at: record.at, stage: "runtime-start", message: "boom", timedOut: true, failureCount: 3 });
  });

  it("returns null when the record is absent", async () => {
    expect(await readEngineStartFailure(coreWith(null), "proj_aaa")).toBeNull();
  });

  it("returns null without a central core, without a project id, or without the method", async () => {
    expect(await readEngineStartFailure(undefined, "proj_aaa")).toBeNull();
    expect(await readEngineStartFailure(coreWith(record), undefined)).toBeNull();
    expect(await readEngineStartFailure({} as CentralCore, "proj_aaa")).toBeNull();
  });

  it("a read that rejects is null: absence of evidence is never a claim", async () => {
    const out = await readEngineStartFailure(coreWith(() => Promise.reject(new Error("central down"))), "proj_aaa");
    expect(out).toBeNull();
  });

  it("an empty stored message normalizes to an empty string, never a null on the wire", async () => {
    const out = await readEngineStartFailure(coreWith({ ...record, message: null }), "proj_aaa");
    expect(out!.message).toBe("");
  });
});