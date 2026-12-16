/**
 * FNXC:MergeWindowPhase 2026-12-09-18:10 (RUFU-1392):
 * Pure-unit coverage for the merge-window phase episode module: the write decision (undefined when a
 * write would add no information), the refresh floor, `firstAt` rotation vs preservation, and the
 * fail-open read contract. This module is read on every task hydration, so every malformed shape must
 * degrade to `undefined` rather than throw or surface a code the dashboard has no copy for.
 */
import { describe, expect, it } from "vitest";
import {
  clearMergeWindowPhasePatch,
  isMergeWindowPhaseCode,
  mergeWindowPhaseAgeMs,
  mergeWindowPhaseIsReapable,
  mergeWindowPhaseWrite,
  readMergeWindowPhase,
  MERGE_WINDOW_PHASE_CODES,
  MERGE_WINDOW_REFRESH_FLOOR_MS,
  type MergeWindowPhaseObservation,
} from "../tasks/merge-window-phase.js";
import { MERGE_WINDOW_PHASE_METADATA_KEY, type TaskMergeWindowPhaseEpisode } from "../types.js";

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function observation(overrides: Partial<MergeWindowPhaseObservation> = {}): MergeWindowPhaseObservation {
  return {
    code: "merge-pass-running",
    provenance: "merge-pass-entry",
    ...overrides,
  };
}

function episode(overrides: Partial<TaskMergeWindowPhaseEpisode> = {}): TaskMergeWindowPhaseEpisode {
  return {
    code: "merge-pass-running",
    provenance: "merge-pass-entry",
    firstAt: iso(NOW - 10 * 60_000),
    lastAt: iso(NOW - 60_000),
    ...overrides,
  };
}

function wrapped(e: TaskMergeWindowPhaseEpisode): Record<string, unknown> {
  return { [MERGE_WINDOW_PHASE_METADATA_KEY]: e };
}

describe("merge-window phase registry", () => {
  it("holds exactly the five spec codes", () => {
    expect([...MERGE_WINDOW_PHASE_CODES].sort()).toEqual([
      "merge-cooldown-hold",
      "merge-land-claim-queued",
      "merge-pass-abandoned",
      "merge-pass-running",
      "merge-tip-rebuilding",
    ]);
  });

  it("guards the vocabulary and rejects unknown codes", () => {
    expect(isMergeWindowPhaseCode("merge-pass-running")).toBe(true);
    expect(isMergeWindowPhaseCode("merge-blocker")).toBe(false);
    expect(isMergeWindowPhaseCode(undefined)).toBe(false);
    expect(isMergeWindowPhaseCode(42)).toBe(false);
  });

  it("reaps writer-driven codes but never the bounded cooldown or the terminal abandoned record", () => {
    expect(mergeWindowPhaseIsReapable("merge-pass-running")).toBe(true);
    expect(mergeWindowPhaseIsReapable("merge-land-claim-queued")).toBe(true);
    expect(mergeWindowPhaseIsReapable("merge-tip-rebuilding")).toBe(true);
    expect(mergeWindowPhaseIsReapable("merge-cooldown-hold")).toBe(false);
    expect(mergeWindowPhaseIsReapable("merge-pass-abandoned")).toBe(false);
  });
});

describe("mergeWindowPhaseWrite", () => {
  it("authors a fresh episode when none exists, stamping firstAt = lastAt = now", () => {
    const written = mergeWindowPhaseWrite(undefined, observation(), NOW);
    expect(written).toEqual({
      code: "merge-pass-running",
      provenance: "merge-pass-entry",
      firstAt: iso(NOW),
      lastAt: iso(NOW),
    });
  });

  it("returns undefined when the same episode is refreshed inside the refresh floor (no write, no bump)", () => {
    const existing = episode();
    const written = mergeWindowPhaseWrite(existing, observation(), NOW);
    expect(written).toBeUndefined();
  });

  it("preserves firstAt and re-stamps lastAt once past the floor", () => {
    const existing = episode();
    const later = Date.parse(existing.lastAt) + MERGE_WINDOW_REFRESH_FLOOR_MS + 1;
    const written = mergeWindowPhaseWrite(existing, observation(), later);
    expect(written).toBeDefined();
    expect(written!.firstAt).toBe(existing.firstAt);
    expect(written!.lastAt).toBe(iso(later));
  });

  it("rotates firstAt on a code CHANGE even inside the floor — a new phase is new information", () => {
    const existing = episode();
    const written = mergeWindowPhaseWrite(
      existing,
      observation({ code: "merge-land-claim-queued", provenance: "land-claim-contention" }),
      NOW,
    );
    expect(written).toBeDefined();
    expect(written!.code).toBe("merge-land-claim-queued");
    expect(written!.provenance).toBe("land-claim-contention");
    expect(written!.firstAt).toBe(iso(NOW));
    expect(written!.lastAt).toBe(iso(NOW));
  });

  it("sharpens optional forensics in place on a past-floor refresh without touching the clock identity", () => {
    const existing = episode();
    const later = Date.parse(existing.lastAt) + MERGE_WINDOW_REFRESH_FLOOR_MS + 1;
    const written = mergeWindowPhaseWrite(
      existing,
      observation({ holderTaskId: "RUFU-999" }),
      later,
    );
    expect(written).toBeDefined();
    expect(written!.firstAt).toBe(existing.firstAt);
    expect(written!.holderTaskId).toBe("RUFU-999");
  });

  it("carries cooldown and rebuild forensics onto a fresh episode", () => {
    const written = mergeWindowPhaseWrite(
      undefined,
      observation({
        code: "merge-cooldown-hold",
        provenance: "retry-cooldown",
        untilAt: iso(NOW + 30 * 60_000),
      }),
      NOW,
    );
    expect(written!.untilAt).toBe(iso(NOW + 30 * 60_000));

    const rebuilt = mergeWindowPhaseWrite(
      undefined,
      observation({
        code: "merge-tip-rebuilding",
        provenance: "tip-advance-rebuild",
        rebuildCount: 2,
        maxRebuilds: 5,
      }),
      NOW,
    );
    expect(rebuilt!.rebuildCount).toBe(2);
    expect(rebuilt!.maxRebuilds).toBe(5);
  });
});

describe("readMergeWindowPhase — fail-open contract", () => {
  it("reads a well-formed episode back verbatim", () => {
    const e = episode({ code: "merge-cooldown-hold", untilAt: iso(NOW + 60_000) });
    expect(readMergeWindowPhase(wrapped(e))).toEqual(e);
  });

  it("degrades to undefined for missing metadata, non-objects, and arrays", () => {
    expect(readMergeWindowPhase(undefined)).toBeUndefined();
    expect(readMergeWindowPhase({})).toBeUndefined();
    expect(readMergeWindowPhase({ [MERGE_WINDOW_PHASE_METADATA_KEY]: "merge-pass-running" })).toBeUndefined();
    expect(readMergeWindowPhase({ [MERGE_WINDOW_PHASE_METADATA_KEY]: [] })).toBeUndefined();
  });

  it("degrades to undefined on an unknown code — never a code the dashboard has no copy for", () => {
    expect(
      readMergeWindowPhase(wrapped(episode({ code: "merge-blocker" as TaskMergeWindowPhaseEpisode["code"] }))),
    ).toBeUndefined();
  });

  it("degrades to undefined on non-ISO instants", () => {
    expect(
      readMergeWindowPhase(wrapped(episode({ firstAt: "not-a-date" }))),
    ).toBeUndefined();
    expect(
      readMergeWindowPhase(wrapped(episode({ lastAt: "yesterday-ish" }))),
    ).toBeUndefined();
  });

  it("degrades the optional forensics as FIELDS, never as the whole episode", () => {
    const e = readMergeWindowPhase(
      wrapped({
        ...episode(),
        holderTaskId: 42,
        untilAt: "whenever",
        rebuildCount: "two",
        maxRebuilds: null,
      } as unknown as TaskMergeWindowPhaseEpisode),
    );
    expect(e).toBeDefined();
    expect(e!.code).toBe("merge-pass-running");
    expect(e!.holderTaskId).toBeUndefined();
    expect(e!.untilAt).toBeUndefined();
    expect(e!.rebuildCount).toBeUndefined();
    expect(e!.maxRebuilds).toBeUndefined();
  });

  it("degrades a missing provenance to the default authorship rather than throwing", () => {
    const { provenance: _provenance, ...rest } = episode();
    const e = readMergeWindowPhase(wrapped(rest));
    expect(e).toBeDefined();
    expect(e!.provenance).toBe("merge-pass-entry");
  });
});

describe("clearMergeWindowPhasePatch", () => {
  it("nulls exactly the episode key and nothing else (sibling provenance keys survive)", () => {
    const patch = clearMergeWindowPhasePatch();
    expect(patch).toEqual({ [MERGE_WINDOW_PHASE_METADATA_KEY]: null });
  });
});

describe("mergeWindowPhaseAgeMs", () => {
  it("measures from firstAt, never from any row clock", () => {
    expect(mergeWindowPhaseAgeMs(episode(), NOW)).toBe(10 * 60_000);
  });

  it("clamps a future firstAt to zero and returns undefined on an unreadable clock", () => {
    expect(mergeWindowPhaseAgeMs(episode({ firstAt: iso(NOW + 60_000) }), NOW)).toBe(0);
    expect(mergeWindowPhaseAgeMs(episode({ firstAt: "broken" }), NOW)).toBeUndefined();
  });
});