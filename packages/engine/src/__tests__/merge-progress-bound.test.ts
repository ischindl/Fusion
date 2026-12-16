/*
FNXC:MergeNoProgressBound 2026-12-16-11:40 (RUFU-1289):
The merge lane had no progress ceiling: RUFU-864 spent 50 minutes merging with zero queryable
evidence and a repeat-forever merge was indistinguishable from a long verification. These tests pin
the bounded verdict — the FN-7863 analogue for merges: the work signature anchors on monotonic
terminal-step progress (status oscillation never resets the streak, real progress does), the ceiling
terminalizes exactly once at the boundary, the four structural exemptions neither count nor reset, and
the episode register reads malformed values as absent.
*/
import { describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import {
  evaluateMergeNoProgress,
  classifyMergeNoProgressExemption,
  buildMergeWorkSignature,
  buildMergeWorkHighWaterSignature,
  readMergeNoProgressEpisode,
  buildMergeNoProgressExhaustedError,
  MergeNoProgressExhaustedError,
  MAX_MERGE_NO_PROGRESS_CYCLES,
  MERGE_NO_PROGRESS_EXHAUSTED_PREFIX,
  type MergeNoProgressEpisode,
} from "../merge/merge-progress.js";
import { MERGE_NO_PROGRESS_METADATA_KEY } from "@fusion/core";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1289",
    autoMerge: true,
    steps: [
      { id: "s1", title: "plan", status: "done" },
      { id: "s2", title: "execute", status: "pending" },
    ],
    ...overrides,
  } as unknown as Task;
}

function withEpisode(task: Task, episode: MergeNoProgressEpisode): Task {
  return { ...task, sourceMetadata: { ...(task.sourceMetadata ?? {}), [MERGE_NO_PROGRESS_METADATA_KEY]: episode } } as Task;
}

describe("merge work signature (RUFU-1289)", () => {
  it("anchors on monotonic terminal-step progress, not on oscillation (the FN-7941 lesson)", () => {
    const base = makeTask();
    const oscillated = makeTask({
      steps: [
        { id: "s1", title: "plan", status: "done" },
        { id: "s2", title: "execute", status: "in-progress" },
      ],
      currentStep: 2,
    } as unknown as Partial<Task>);
    // Same terminal-step count despite different status/currentStep: the signature is identical.
    expect(buildMergeWorkSignature(oscillated)).toBe(buildMergeWorkSignature(base));

    const advanced = makeTask({
      steps: [
        { id: "s1", title: "plan", status: "done" },
        { id: "s2", title: "execute", status: "done" },
        { id: "s3", title: "review", status: "pending" },
      ],
    } as unknown as Partial<Task>);
    expect(buildMergeWorkSignature(advanced)).not.toBe(buildMergeWorkSignature(base));
    const high = buildMergeWorkHighWaterSignature(advanced, buildMergeWorkSignature(base));
    expect(high.madeForwardProgress).toBe(true);
    // A regression never lowers the stored high-water terminal-step count (the FN-7941 shape: totalSteps
    // tracks the current sample, the streak anchors on the monotonic terminal-step count).
    const regression = buildMergeWorkHighWaterSignature(base, buildMergeWorkSignature(advanced));
    expect(regression.madeForwardProgress).toBe(false);
    expect(JSON.parse(regression.signature).terminalStepCount).toBe(2);
  });
});

describe("evaluateMergeNoProgress (RUFU-1289)", () => {
  it("starts a fresh episode at zero when none is stored", () => {
    const decision = evaluateMergeNoProgress(makeTask(), { liveSession: false, now: "2026-12-16T11:00:00.000Z" });
    expect(decision.action).toBe("reset");
  });

  it("counts an unchanged signature and terminalizes exactly at the ceiling", () => {
    const task = makeTask();
    // First attempt seeds the episode (reset); every later identical attempt counts.
    const seed = evaluateMergeNoProgress(task, { liveSession: false, now: "2026-12-16T10:59:00.000Z" });
    expect(seed.action).toBe("reset");
    let current = withEpisode(task, {
      signature: seed.action === "reset" ? seed.signature : "",
      cycleCount: 0,
      firstAt: "2026-12-16T10:59:00.000Z",
      lastAt: "2026-12-16T10:59:00.000Z",
    });
    let terminalizedAt: number | null = null;
    for (let cycle = 1; cycle <= MAX_MERGE_NO_PROGRESS_CYCLES; cycle += 1) {
      const decision = evaluateMergeNoProgress(current, { liveSession: false, now: `2026-12-16T11:00:0${cycle}.000Z` });
      if (decision.action !== "count") throw new Error(`expected count, got ${decision.action}`);
      expect(decision.cycleCount).toBe(cycle);
      expect(decision.terminalize).toBe(cycle === MAX_MERGE_NO_PROGRESS_CYCLES);
      if (decision.terminalize) terminalizedAt = cycle;
      current = withEpisode(current, decision.episode);
    }
    expect(terminalizedAt).toBe(MAX_MERGE_NO_PROGRESS_CYCLES);
    // One more attempt past the ceiling still terminalizes (idempotent park shape) — never resets.
    const past = evaluateMergeNoProgress(current, { liveSession: false });
    expect(past.action).toBe("count");
    if (past.action === "count") expect(past.terminalize).toBe(true);
  });

  it("resets the streak when the plan advanced between attempts", () => {
    const base = makeTask();
    let current = withEpisode(base, {
      signature: buildMergeWorkSignature(base),
      cycleCount: MAX_MERGE_NO_PROGRESS_CYCLES - 1,
      firstAt: "2026-12-16T10:00:00.000Z",
      lastAt: "2026-12-16T10:50:00.000Z",
    });
    const advanced = makeTask({
      steps: [
        { id: "s1", title: "plan", status: "done" },
        { id: "s2", title: "execute", status: "done" },
        { id: "s3", title: "review", status: "pending" },
      ],
    } as unknown as Partial<Task>);
    const decision = evaluateMergeNoProgress(
      { ...current, steps: advanced.steps } as Task,
      { liveSession: false, now: "2026-12-16T11:00:00.000Z" },
    );
    expect(decision.action).toBe("reset");
  });

  it("exempts the four structural states — each neither counts nor resets", () => {
    const episode: MergeNoProgressEpisode = {
      signature: buildMergeWorkSignature(makeTask()),
      cycleCount: 2,
      firstAt: "2026-12-16T10:00:00.000Z",
      lastAt: "2026-12-16T10:50:00.000Z",
    };
    const cases: Array<[Task, Parameters<typeof classifyMergeNoProgressExemption>[1], string]> = [
      [makeTask({ autoMerge: false } as unknown as Partial<Task>), { liveSession: false }, "auto-merge-off"],
      [makeTask({ paused: true } as unknown as Partial<Task>), { liveSession: false }, "task-paused"],
      [makeTask({ userPaused: true } as unknown as Partial<Task>), { liveSession: false }, "task-paused"],
      [makeTask({ branchContext: { assignmentMode: "shared" } } as unknown as Partial<Task>), { liveSession: false }, "shared-branch-group"],
      [makeTask(), { liveSession: true }, "live-session"],
    ];
    for (const [task, options, reason] of cases) {
      expect(classifyMergeNoProgressExemption(task, options), reason).toBe(reason);
      const decision = evaluateMergeNoProgress(withEpisode(task, episode), options);
      expect(decision.action, reason).toBe("exempt");
      if (decision.action === "exempt") expect(decision.reason).toBe(reason);
    }
  });

  it("reads a malformed register as absent (fail-open to a fresh episode)", () => {
    const malformed = [
      { signature: 42, cycleCount: 1, firstAt: "x", lastAt: "y" },
      { signature: "{}", cycleCount: -1, firstAt: "x", lastAt: "y" },
      { signature: "{}", cycleCount: 1.5, firstAt: "x", lastAt: "y" },
      { cycleCount: 1, firstAt: "x", lastAt: "y" },
      "not-an-object",
    ];
    for (const value of malformed) {
      const task = { ...makeTask(), sourceMetadata: { [MERGE_NO_PROGRESS_METADATA_KEY]: value } } as Task;
      expect(readMergeNoProgressEpisode(task)).toBeNull();
      expect(evaluateMergeNoProgress(task, { liveSession: false }).action).toBe("reset");
    }
  });
});

describe("terminal park vocabulary (RUFU-1289)", () => {
  it("names the prefix, the cycle count, and the remedy in the error sentence", () => {
    const sentence = buildMergeNoProgressExhaustedError(MAX_MERGE_NO_PROGRESS_CYCLES, "{\"terminalStepCount\":1,\"totalSteps\":2}");
    expect(sentence.startsWith(MERGE_NO_PROGRESS_EXHAUSTED_PREFIX)).toBe(true);
    expect(sentence).toContain(String(MAX_MERGE_NO_PROGRESS_CYCLES));
    expect(sentence).toContain("Manually retry");
    const error = new MergeNoProgressExhaustedError(sentence);
    expect(error.name).toBe("MergeNoProgressExhaustedError");
    expect(error).toBeInstanceOf(Error);
  });
});