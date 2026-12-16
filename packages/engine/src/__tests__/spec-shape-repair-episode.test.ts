/*
FNXC:SpecShapeRepair 2026-12-16-18:20 (RUFU-752):
Unit coverage for the spec-shape repair episode leaf: the ladder (increment over one fingerprint,
fresh budget over a changed one, cap at three), the key-level patch, the park discriminator, and the
bounded audit emitter's hostile-sink absorption. The lane half (Site A / Site B wiring, the park
write, the History line) lives in `triage-spec-shape-repair-loop.test.ts` (Steps 4-6).
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SPEC_SHAPE_REPAIR_METADATA_KEY,
} from "@fusion/core";
import {
  SPEC_SHAPE_REPAIR_CAP,
  SPEC_SHAPE_REPAIR_EXHAUSTED,
  advanceSpecShapeRepairEpisode,
  buildSpecShapeRepairExhaustedError,
  emitSpecShapeRepairAudit,
  isRepairEpisodeExhausted,
  isSpecShapeRepairPark,
  readSpecShapeRepairEpisode,
  specShapeRepairEpisodePatch,
} from "../healing/spec-shape-repair-episode.js";

const SPEC_A = "# Task: X\n\n## Mission\n\nBuild a widget.\n\n## File Scope\n\n- a.ts\n";
const SPEC_B = "# Task: X\n\n## Mission\n\nBuild a gizmo.\n\n## File Scope\n\n- b.ts\n";

function taskWith(episode: unknown, extraMeta: Record<string, unknown> = {}): { sourceMetadata: Record<string, unknown> } {
  return { sourceMetadata: { [SPEC_SHAPE_REPAIR_METADATA_KEY]: episode, ...extraMeta } };
}

describe("readSpecShapeRepairEpisode", () => {
  it("reads an absent or malformed episode as null (fail-open)", () => {
    expect(readSpecShapeRepairEpisode({ sourceMetadata: {} })).toBeNull();
    expect(readSpecShapeRepairEpisode(undefined)).toBeNull();
    expect(readSpecShapeRepairEpisode(taskWith({ repairCount: "three" }))).toBeNull();
    expect(readSpecShapeRepairEpisode(taskWith({ specFingerprint: "x", repairCount: 1.5, escalation: "hold", firstAt: "a", lastAt: "b" }))).toBeNull();
  });

  it("reads a well-formed episode back", () => {
    const episode = { specFingerprint: "x", repairCount: 1, escalation: "hold" as const, firstAt: "a", lastAt: "b" };
    expect(readSpecShapeRepairEpisode(taskWith(episode))).toEqual(episode);
  });
});

describe("advanceSpecShapeRepairEpisode", () => {
  it("holds on the first granted repair and records one count", () => {
    const step = advanceSpecShapeRepairEpisode({ sourceMetadata: {} }, { specContent: SPEC_A, now: () => new Date("2026-12-16T00:00:00.000Z") });
    expect(step.episode.repairCount).toBe(1);
    expect(step.episode.escalation).toBe("hold");
    expect(step.capReached).toBe(false);
    expect(step.resetReason).toBeUndefined();
  });

  it("increments over the same fingerprint and spends the cap on the third", () => {
    let task: { sourceMetadata: Record<string, unknown> } = { sourceMetadata: {} };
    const now = () => new Date("2026-12-16T00:00:00.000Z");

    const first = advanceSpecShapeRepairEpisode(task, { specContent: SPEC_A, now });
    task = { sourceMetadata: specShapeRepairEpisodePatch(first.episode).sourceMetadataPatch as Record<string, unknown> };
    expect(first.episode.repairCount).toBe(1);

    const second = advanceSpecShapeRepairEpisode(task, { specContent: SPEC_A, now });
    task = { sourceMetadata: specShapeRepairEpisodePatch(second.episode).sourceMetadataPatch as Record<string, unknown> };
    expect(second.episode.repairCount).toBe(2);
    expect(second.episode.escalation).toBe("hold");
    expect(second.capReached).toBe(false);

    const third = advanceSpecShapeRepairEpisode(task, { specContent: SPEC_A, now });
    expect(third.episode.repairCount).toBe(SPEC_SHAPE_REPAIR_CAP);
    expect(third.episode.escalation).toBe("park");
    expect(third.capReached).toBe(true);
    expect(third.episode.parkedAt).toBe("2026-12-16T00:00:00.000Z");
  });

  it("earns a fresh budget over a genuinely different spec (the operator's fix is the door)", () => {
    let task = { sourceMetadata: {} as Record<string, unknown> };
    const now = () => new Date("2026-12-16T00:00:00.000Z");
    // Spend the cap on SPEC_A.
    for (let i = 0; i < SPEC_SHAPE_REPAIR_CAP; i += 1) {
      const step = advanceSpecShapeRepairEpisode(task, { specContent: SPEC_A, now });
      task = { sourceMetadata: specShapeRepairEpisodePatch(step.episode).sourceMetadataPatch as Record<string, unknown> };
    }
    expect(readSpecShapeRepairEpisode(task)?.escalation).toBe("park");

    // A different spec (the duplicate fixed at its source) resets to a full budget.
    const reset = advanceSpecShapeRepairEpisode(task, { specContent: SPEC_B, now });
    expect(reset.episode.repairCount).toBe(1);
    expect(reset.episode.escalation).toBe("hold");
    expect(reset.capReached).toBe(false);
    expect(reset.resetReason).toBe("input-changed");
  });

  it("read and patch never advance: only advanceSpecShapeRepairEpisode increments", () => {
    const episode = { specFingerprint: "x", repairCount: 2, escalation: "hold" as const, firstAt: "a", lastAt: "b" };
    const task = taskWith(episode);
    // Reading and recording the same episode leaves the count untouched.
    expect(readSpecShapeRepairEpisode(task)?.repairCount).toBe(2);
    const patch = specShapeRepairEpisodePatch(readSpecShapeRepairEpisode(task)!);
    expect((patch.sourceMetadataPatch[SPEC_SHAPE_REPAIR_METADATA_KEY] as { repairCount: number }).repairCount).toBe(2);
  });
});

describe("isRepairEpisodeExhausted", () => {
  it("is false without an episode, and false below the cap", () => {
    expect(isRepairEpisodeExhausted({ sourceMetadata: {} }, SPEC_A)).toBe(false);
    const below = { specFingerprint: "", repairCount: SPEC_SHAPE_REPAIR_CAP - 1, escalation: "hold" as const, firstAt: "a", lastAt: "b" };
    // Compute the episode against SPEC_A so the fingerprint matches.
    const advanced = advanceSpecShapeRepairEpisode({ sourceMetadata: {} }, { specContent: SPEC_A });
    below.specFingerprint = advanced.episode.specFingerprint;
    expect(isRepairEpisodeExhausted(taskWith(below), SPEC_A)).toBe(false);
  });

  it("is true at the cap over the SAME fingerprint only", () => {
    const advanced = advanceSpecShapeRepairEpisode({ sourceMetadata: {} }, { specContent: SPEC_A });
    let task = { sourceMetadata: {} as Record<string, unknown> };
    for (let i = 0; i < SPEC_SHAPE_REPAIR_CAP; i += 1) {
      const step = advanceSpecShapeRepairEpisode(task, { specContent: SPEC_A });
      task = { sourceMetadata: specShapeRepairEpisodePatch(step.episode).sourceMetadataPatch as Record<string, unknown> };
    }
    expect(readSpecShapeRepairEpisode(task)?.repairCount).toBe(advanced.episode.repairCount + SPEC_SHAPE_REPAIR_CAP - 1);
    expect(isRepairEpisodeExhausted(task, SPEC_A)).toBe(true);
    // A different spec is not exhausted on this episode's count (the door).
    expect(isRepairEpisodeExhausted(task, SPEC_B)).toBe(false);
  });
});

describe("isSpecShapeRepairPark", () => {
  it("matches only its own error prefix", () => {
    expect(isSpecShapeRepairPark(`${SPEC_SHAPE_REPAIR_EXHAUSTED} repaired on 3 passes`)).toBe(true);
    expect(isSpecShapeRepairPark(SPEC_SHAPE_REPAIR_EXHAUSTED)).toBe(true);
    expect(isSpecShapeRepairPark("DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED: something")).toBe(false);
    expect(isSpecShapeRepairPark("PLANNING_RESEED_CYCLE_EXHAUSTED: something")).toBe(false);
    expect(isSpecShapeRepairPark(null)).toBe(false);
    expect(isSpecShapeRepairPark(undefined)).toBe(false);
    expect(isSpecShapeRepairPark("")).toBe(false);
    // A bare mention without the colon-terminated prefix is not the park.
    expect(isSpecShapeRepairPark("some prose about SPEC_SHAPE_REPAIR_EXHAUSTED here")).toBe(false);
  });
});

describe("buildSpecShapeRepairExhaustedError", () => {
  it("names the sentinel and an operator-performable remedy", () => {
    const error = buildSpecShapeRepairExhaustedError({ attempts: 3 });
    expect(error.startsWith(SPEC_SHAPE_REPAIR_EXHAUSTED)).toBe(true);
    expect(error).toContain("3");
    // The remedy must be reachable: edit the source / fix the template / Retry.
    expect(error).toContain("PROMPT.md");
    expect(error).toContain("Retry");
  });
});

describe("specShapeRepairEpisodePatch", () => {
  it("is KEY-level: it never clobbers a sibling sourceMetadata key", () => {
    const episode = { specFingerprint: "x", repairCount: 1, escalation: "hold" as const, firstAt: "a", lastAt: "b" };
    const patch = specShapeRepairEpisodePatch(episode);
    expect(Object.keys(patch.sourceMetadataPatch)).toEqual([SPEC_SHAPE_REPAIR_METADATA_KEY]);
    // Two cards' episodes live under the same key but are separate objects; recording one does not
    // touch the other's value.
    const cardA = { ...patch.sourceMetadataPatch };
    const cardB = { ...patch.sourceMetadataPatch, [SPEC_SHAPE_REPAIR_METADATA_KEY]: { ...episode, repairCount: 2 } };
    expect((cardA[SPEC_SHAPE_REPAIR_METADATA_KEY] as { repairCount: number }).repairCount).toBe(1);
    expect((cardB[SPEC_SHAPE_REPAIR_METADATA_KEY] as { repairCount: number }).repairCount).toBe(2);
  });
});

describe("emitSpecShapeRepairAudit (bounded seam)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const baseInput = {
    taskId: "RUFU-752",
    site: "lock-catch" as const,
    outcome: "repaired" as const,
    mergedSectionCount: 1,
    mergedSectionNames: ["file-scope" as const],
    regionRebound: false,
    episodeCount: 1,
  };

  it("records through a healthy sink", async () => {
    const events: Array<Record<string, unknown>> = [];
    await emitSpecShapeRepairAudit({ recordRunAuditEvent: async (e) => { events.push(e as Record<string, unknown>); } }, baseInput);
    expect(events).toHaveLength(1);
    expect(events[0].mutationType).toBe("task:planning-spec-shape-repaired");
    expect(events[0].target).toBe("RUFU-752");
    const meta = events[0].metadata as Record<string, unknown>;
    expect(meta.site).toBe("lock-catch");
    expect(meta.outcome).toBe("repaired");
    expect(meta.episodeCount).toBe(1);
  });

  it("absorbs an absent sink without throwing", async () => {
    await expect(emitSpecShapeRepairAudit(undefined, baseInput)).resolves.toBeUndefined();
    await expect(emitSpecShapeRepairAudit({}, baseInput)).resolves.toBeUndefined();
  });

  it("absorbs a synchronously throwing sink", async () => {
    await expect(emitSpecShapeRepairAudit({
      recordRunAuditEvent: () => { throw new Error("sink exploded"); },
    }, baseInput)).resolves.toBeUndefined();
  });

  it("produces no unhandled rejection when the sink rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await emitSpecShapeRepairAudit({
        recordRunAuditEvent: () => Promise.reject(new Error("sink rejected")),
      }, baseInput);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("resolves when the sink hangs (bounded, never waits forever)", async () => {
    vi.useFakeTimers();
    const pending = emitSpecShapeRepairAudit({
      recordRunAuditEvent: () => new Promise(() => undefined),
    }, baseInput);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(2_000 + 50);
    expect(settled).toBe(true);
  });

  it("absorbs a sink that settles long after the emit returned", async () => {
    let settle!: () => void;
    const pending = emitSpecShapeRepairAudit({
      recordRunAuditEvent: () => new Promise<void>((resolve) => { settle = resolve; }),
    }, baseInput);
    await Promise.resolve();
    settle();
    await expect(pending).resolves.toBeUndefined();
  });

  it("caps mergedSectionNames in the row", async () => {
    const events: Array<Record<string, unknown>> = [];
    await emitSpecShapeRepairAudit({ recordRunAuditEvent: async (e) => { events.push(e as Record<string, unknown>); } }, {
      ...baseInput,
      mergedSectionCount: 12,
      mergedSectionNames: ["mission", "file-scope", "steps", "acceptance-criteria", "non-goals", "dependencies", "lineage", "mission", "file-scope", "steps", "acceptance-criteria", "non-goals"],
    });
    const meta = events[0].metadata as Record<string, unknown>;
    expect((meta.mergedSectionNames as unknown[]).length).toBeLessThanOrEqual(8);
  });
});