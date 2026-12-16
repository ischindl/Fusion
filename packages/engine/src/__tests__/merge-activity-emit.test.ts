/*
FNXC:MergeLaneEvidence 2026-12-16-10:40 (RUFU-1289):
The merge lane wrote ZERO rows to the canonical activity stream while consuming 50-minute budgets.
These tests pin the recorder at its seam: one `merge:step` row per executed step with the expected
closed-enum metadata, attribution falling back to the `merger` lane sentinel when no roster agent id
exists, and — the contract that makes monitoring safe inside the merge — a throwing store write and
a never-settling store write both leave the merge result unchanged.
*/
import { describe, expect, it, vi } from "vitest";
import type { AgentActivityEventInput, TaskStore } from "@fusion/core";
import { recordMergeStep, withMergeStepActivity, mapDependencySyncActivity, buildMergeStepDiscriminator, type MergeStepContext } from "../merge/merge-activity.js";

function makeFakeStore(rows: AgentActivityEventInput[]) {
  return {
    recordAgentActivity: vi.fn(async (input: AgentActivityEventInput) => {
      rows.push(input);
      return null;
    }),
  } as unknown as TaskStore;
}

function baseCtx(store: TaskStore, overrides: Partial<MergeStepContext> = {}): MergeStepContext {
  return { store, taskId: "RUFU-1289", step: "clean-room", outcome: "started", ...overrides };
}

describe("merge step activity recorder (RUFU-1289)", () => {
  it("records one row per executed step with the expected step and outcome metadata", async () => {
    const rows: AgentActivityEventInput[] = [];
    const store = makeFakeStore(rows);
    await recordMergeStep(baseCtx(store, { step: "clean-room", outcome: "started" }));
    await recordMergeStep(baseCtx(store, { step: "clean-room", outcome: "passed", attempt: 0 }));
    await recordMergeStep(baseCtx(store, { step: "dependency-sync", outcome: "unavailable" }));
    await recordMergeStep(baseCtx(store, { step: "apply", outcome: "started", attempt: 1 }));
    await recordMergeStep(baseCtx(store, { step: "conflict-arbitration", outcome: "failed", attempt: 1 }));
    await recordMergeStep(baseCtx(store, { step: "land-proof", outcome: "passed", landed: true, sha: "abc1234def" }));

    expect(rows).toHaveLength(6);
    expect(rows.map((row) => row.type)).toEqual(Array(6).fill("merge:step"));
    expect(rows.map((row) => row.metadata)).toEqual([
      { step: "clean-room", outcome: "started" },
      { step: "clean-room", outcome: "passed", attempt: 0 },
      { step: "dependency-sync", outcome: "unavailable" },
      { step: "apply", outcome: "started", attempt: 1 },
      { step: "conflict-arbitration", outcome: "failed", attempt: 1 },
      { step: "land-proof", outcome: "passed", landed: true, sha: "abc1234def" },
    ]);
    // The discriminator combines step + outcome + attempt so a started row and its terminal row
    // can never collide on the derived event id.
    const discriminators = rows.map((row) => row.discriminator);
    expect(new Set(discriminators).size).toBe(6);
    expect(buildMergeStepDiscriminator(baseCtx(store, { step: "land-proof", outcome: "passed", landed: true, sha: "abc1234def" })))
      .toContain("land-proof:passed:0:abc1234def");
  });

  it("attributes a merge lane with no roster agent id to the merger lane sentinel instead of throwing", async () => {
    const rows: AgentActivityEventInput[] = [];
    const store = makeFakeStore(rows);
    await recordMergeStep(baseCtx(store, { assignedAgentId: undefined }));
    expect(rows[0]?.attributionClaim.agentId).toBe("merger");
    expect(rows[0]?.attributionClaim.claimedAttribution).toBe("lane");

    await recordMergeStep(baseCtx(store, { assignedAgentId: "agent-abc123" }));
    expect(rows[1]?.attributionClaim.agentId).toBe("agent-abc123");
    expect(rows[1]?.attributionClaim.claimedAttribution).toBe("agent");
  });

  it("keeps a workspace repository distinguishable by the discriminator, not by a path in metadata", async () => {
    const rows: AgentActivityEventInput[] = [];
    const store = makeFakeStore(rows);
    await recordMergeStep(baseCtx(store, { repoKey: "packages/app" }));
    expect(rows[0]?.metadata).toEqual({ step: "clean-room", outcome: "started" });
    expect(rows[0]?.discriminator).toContain("packages/app");
    // No path-shaped key may ride the metadata: the schema has no key for it and the sanitizer drops unknowns.
    expect(Object.keys(rows[0]?.metadata ?? {})).toEqual(["step", "outcome"]);
  });

  it("leaves the merge result unchanged when the store write throws", async () => {
    const store = {
      recordAgentActivity: vi.fn(async () => { throw new Error("store down"); }),
    } as unknown as TaskStore;
    await expect(recordMergeStep(baseCtx(store))).resolves.toBeUndefined();
    // The wrapper around a merge agent must still complete and return normally.
    const agent = vi.fn(async () => {});
    const wrapped = withMergeStepActivity(agent, { store, taskId: "RUFU-1289", step: "apply" });
    await expect(wrapped("/tmp/room", "prompt")).resolves.toBeUndefined();
    expect(agent).toHaveBeenCalledOnce();
  });

  it("leaves the merge result unchanged when the store write never settles", async () => {
    vi.useFakeTimers();
    try {
      const store = {
        recordAgentActivity: vi.fn(() => new Promise(() => {})), // never settles
      } as unknown as TaskStore;
      const pending = recordMergeStep(baseCtx(store));
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toBeUndefined();
      // The agent wrapper survives the abandoned emit and still runs the agent.
      const agent = vi.fn(async () => {});
      const wrapped = withMergeStepActivity(agent, { store, taskId: "RUFU-1289", step: "apply" });
      const run = wrapped("/tmp/room", "prompt");
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(run).resolves.toBeUndefined();
      expect(agent).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a corrective pass as the same step at a higher attempt, and rethrows agent failure", async () => {
    const rows: AgentActivityEventInput[] = [];
    const store = makeFakeStore(rows);
    let calls = 0;
    const agent = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("merge agent failed");
    });
    const wrapped = withMergeStepActivity(agent, { store, taskId: "RUFU-1289", step: "apply" });
    await expect(wrapped("/tmp/room", "first")).rejects.toThrow("merge agent failed");
    await wrapped("/tmp/room", "second");
    // attempt 0: started + failed; attempt 1: started + passed. Same step, higher attempt.
    expect(rows.map((row) => row.metadata)).toEqual([
      { step: "apply", outcome: "started", attempt: 0 },
      { step: "apply", outcome: "failed", attempt: 0 },
      { step: "apply", outcome: "started", attempt: 1 },
      { step: "apply", outcome: "passed", attempt: 1 },
    ]);
  });

  it("maps dependency-sync decisions so a skipped stage is distinguishable from a passed one", () => {
    expect(mapDependencySyncActivity({ installCommand: "pnpm install" })).toEqual({ outcome: "passed", attempt: 0 });
    expect(mapDependencySyncActivity({ installCommand: "pnpm install", healed: true })).toEqual({ outcome: "passed", attempt: 1 });
    expect(mapDependencySyncActivity({ installCommand: null })).toEqual({ outcome: "unavailable", attempt: 0 });
    expect(mapDependencySyncActivity({ installCommand: "pnpm install", skipped: true, skipReason: "lockfile-marker-match" })).toEqual({ outcome: "unavailable", attempt: 0 });
  });
});