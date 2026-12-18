import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Task, TaskDetail } from "@fusion/core";
import { OVERLAP_DELIVERY_UNAVAILABLE_ERROR } from "@fusion/core";
import { OverlapResumeSynchronizationError } from "../executor/overlap-resume-gate.js";
import {
  __resetOverlapAcquisitionParkDedup,
  holdRefusedAcquisition,
  OVERLAP_REGISTRATION_RELEASE_CODES,
  recordOverlapAcquisitionPark,
  releaseRefusedAcquisitionRegistration,
} from "../executor/overlap-acquisition-park.js";
import * as worktreeBackend from "../worktree/worktree-backend.js";
import { activeSessionRegistry } from "../agents/active-session-registry.js";

/*
FNXC:OverlapAcquisitionPark 2026-11-14-15:50 (RUFU-1040):
RUFU-896 taught the HEARTBEAT lane to hold instead of fail. This file pins the executor lane's half: the same
refusal must cost a checkout nothing and a budget nothing.

The retain decision is the part a reader will be tempted to "clean up" later, so it is pinned explicitly:
`classifyFileScopeLease` answers `kind:"active"` for a WIP column unconditionally, so releasing the refused
checkout there buys zero wedge relief and converts the next attempt into a fresh `worktree:create` — the churn
this card exists to delete. The heartbeat's release stays the default, unchanged, and this file proves it.

Scope note, stated rather than hidden: this exercises the shared seams (the park helper, the hold writer, the
classifier and the graph-failure router in `overlap-wait-graph-routing.test.ts`) rather than driving all of
`runImplementation`, whose dependency bag is a fixture farm rather than a test. The refusal's full walk is
covered at every seam it changes.
*/

const CHECKOUT = "/repo/.fusion/worktrees/fn-1";

function taskShape(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1", title: "t", description: "d", column: "in-progress", dependencies: [], steps: [], log: [],
    worktree: CHECKOUT, branch: "fusion/fn-1", baseCommitSha: "aaaa1111",
    ...overrides,
  } as Task;
}

function refusal(overrides: Partial<{ episodeIds: string[]; blockerTaskIds: string[] }> = {}) {
  return new OverlapResumeSynchronizationError("delivery-unavailable", OVERLAP_DELIVERY_UNAVAILABLE_ERROR, {
    episodeIds: overrides.episodeIds ?? ["ep-1"],
    blockerTaskIds: overrides.blockerTaskIds ?? ["FN-A"],
    repositories: ["repo-a"],
    missingEvidence: "delivery-evidence-unavailable",
  });
}

function storeShape(task: Task) {
  const row = { ...task } as Record<string, unknown>;
  return {
    row,
    getSettings: vi.fn(async () => ({})),
    getTask: vi.fn(async () => row as TaskDetail),
    updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(row, patch);
    }),
    logEntry: vi.fn(async () => undefined),
    transitionQueuedEpisode: vi.fn(async (_id: string, transition: Record<string, unknown>) => {
      row.status = "queued";
      row.overlapBlockedBy = transition.overlapBlockedBy ?? null;
      return { appended: true, task: row as TaskDetail };
    }),
    recordRunAuditEvent: vi.fn(async () => undefined),
  };
}

describe("an executor-lane overlap refusal retains its checkout", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __resetOverlapAcquisitionParkDedup();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports `retained-wip-lease` and removes nothing when the caller declines the release", async () => {
    const remove = vi.spyOn(worktreeBackend, "removeWorktree").mockResolvedValue({
      removed: true, classification: "removed",
    } as any);
    const store = storeShape(taskShape());

    const outcome = await recordOverlapAcquisitionPark({
      store: store as never,
      rootDir: "/repo",
      task: store.row as Task,
      agentId: "executor",
      error: refusal(),
      releaseRegistration: false,
    });

    expect(outcome.registrationRelease).toBe("retained-wip-lease");
    // The churn itself: a WIP-lane refusal must not reach removal at all.
    expect(remove).not.toHaveBeenCalled();
    // Pointers survive, so the next attempt is a reuse rather than a rebuild.
    expect(store.updateTask).not.toHaveBeenCalledWith("FN-1", expect.objectContaining({ worktree: null }));
    expect(store.row.worktree).toBe(CHECKOUT);
    expect(store.row.branch).toBe("fusion/fn-1");
  });

  it("keeps the heartbeat's release as the unchanged default so that lane stays byte-identical", async () => {
    const remove = vi.spyOn(worktreeBackend, "removeWorktree").mockResolvedValue({
      removed: true, classification: "removed",
    } as any);
    const store = storeShape(taskShape());

    const outcome = await recordOverlapAcquisitionPark({
      store: store as never,
      rootDir: "/repo",
      task: store.row as Task,
      agentId: "agent-1",
      error: refusal(),
    });

    expect(outcome.registrationRelease).toBe("removed");
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ worktreePath: CHECKOUT, taskId: "FN-1" }));
    expect(store.row.worktree).toBeNull();
  });

  it("records one bounded row per episode naming the executor as the producing agent", async () => {
    vi.spyOn(worktreeBackend, "removeWorktree").mockResolvedValue({ removed: true, classification: "removed" } as any);
    const store = storeShape(taskShape());
    const input = {
      store: store as never,
      rootDir: "/repo",
      task: store.row as Task,
      agentId: "executor",
      error: refusal(),
      releaseRegistration: false,
    } as const;

    await recordOverlapAcquisitionPark(input);
    await recordOverlapAcquisitionPark(input);

    const rows = store.recordRunAuditEvent.mock.calls
      .map((call: any[]) => call[0])
      .filter((entry: any) => entry.mutationType === "task:overlap-acquisition-parked");
    expect(rows).toHaveLength(1);
    expect(rows[0].agentId).toBe("executor");
    expect(rows[0].metadata).toMatchObject({
      reason: "delivery-unavailable",
      blockerTaskIds: ["FN-A"],
      strikeBudgetConsumed: 0,
      registrationRelease: "retained-wip-lease",
    });
  });

  it("writes the wait as a hold naming exactly one sorted predecessor and no error prose", async () => {
    const store = storeShape(taskShape());

    const write = await holdRefusedAcquisition({
      store: store as never,
      task: store.row as Task,
      blockers: ["FN-B", "FN-A"],
      episodeIds: ["ep-9"],
      reason: "typed-refusal",
    });

    expect(write).toBe("held");
    expect(store.transitionQueuedEpisode).toHaveBeenCalledWith("FN-1", expect.objectContaining({
      // Every live value is a single id, so the deterministic first (sorted) is the name that must not
      // oscillate between two predecessors across retries.
      overlapBlockedBy: "FN-A",
      signature: "overlap-acquisition:typed-refusal:ep-9",
    }));
    expect(store.transitionQueuedEpisode).not.toHaveBeenCalledWith("FN-1", expect.objectContaining({
      error: expect.anything(),
    }));
    expect(store.row.status).toBe("queued");
    expect(store.row.error).toBeUndefined();
    // No strike, no terminal write, no column move anywhere on this path.
    expect(store.updateTask).not.toHaveBeenCalledWith("FN-1", expect.objectContaining({ recoveryRetryCount: expect.anything() }));
    expect(store.updateTask).not.toHaveBeenCalledWith("FN-1", expect.objectContaining({ status: "failed" }));
  });
});

/*
FNXC:OverlapReleaseRefusalCode 2026-11-15-02:40 (RUFU-1044 item A):
The registration release used to answer only `failed`; the cause died in an `executorLog.warn` the agent
lane cannot read (the `fusion-global-dir` boundary). These tests pin the closed code vocabulary at the
release seam and the park seam: the code derives from the error's CLASS and SHAPE (RUFU-356's rule that a
decision made from prose is the defect), never its message text; `preserved` and every never-attempted
verdict grow no code key (absence is the "not applicable" answer); the failed arm always carries one.
*/
describe("overlap registration release names WHY it failed (RUFU-1044 item A)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __resetOverlapAcquisitionParkDedup();
  });

  function releaseInput() {
    const shape = taskShape();
    const store = storeShape(shape);
    return { store, input: { store: store as never, rootDir: "/repo", task: shape } };
  }

  it("classifies the whole WorktrunkOperationError code domain 1:1, never its message", async () => {
    const cases: Array<[worktreeBackend.WorktrunkOperationCode, string]> = [
      ["worktrunk_operation_failed", "worktrunk-operation-failed"],
      ["worktrunk_binary_missing", "worktrunk-binary-missing"],
      ["worktrunk_timeout", "worktrunk-timeout"],
      ["worktrunk_sync_conflict", "worktrunk-sync-conflict"],
      ["worktrunk_unsupported_operation", "worktrunk-unsupported-operation"],
    ];
    for (const [code, expected] of cases) {
      __resetOverlapAcquisitionParkDedup();
      vi.spyOn(worktreeBackend, "removeWorktree").mockRejectedValue(
        new worktreeBackend.WorktrunkOperationError({ operation: "remove", code }),
      );
      const { input } = releaseInput();
      const outcome = await releaseRefusedAcquisitionRegistration(input);
      expect(outcome).toEqual({ release: "failed", code: expected });
    }
  });

  it("derives path refusal codes from the errno SHAPE, not from prose", async () => {
    for (const [errno, expected] of [["ENOENT", "checkout-path-missing"], ["EACCES", "checkout-path-denied"], ["EPERM", "checkout-path-denied"]] as const) {
      __resetOverlapAcquisitionParkDedup();
      vi.spyOn(worktreeBackend, "removeWorktree").mockRejectedValue(Object.assign(new Error(`some vendor sentence for ${errno}`), { code: errno }));
      const { input } = releaseInput();
      expect(await releaseRefusedAcquisitionRegistration(input)).toEqual({ release: "failed", code: expected });
    }
  });

  it("answers `unknown` for a failed arm with no recognizable class or shape", async () => {
    vi.spyOn(worktreeBackend, "removeWorktree").mockRejectedValue(new Error("git died weirdly"));
    const { input } = releaseInput();
    expect(await releaseRefusedAcquisitionRegistration(input)).toEqual({ release: "failed", code: "unknown" });
  });

  it("names the settings seam when getSettings rejects, without reaching removal", async () => {
    const remove = vi.spyOn(worktreeBackend, "removeWorktree").mockResolvedValue({ removed: true, classification: "removed" } as any);
    const shape = taskShape();
    const store = storeShape(shape);
    store.getSettings.mockRejectedValue(new Error("db unreachable"));

    const outcome = await releaseRefusedAcquisitionRegistration({ store: store as never, rootDir: "/repo", task: shape });
    expect(outcome).toEqual({ release: "failed", code: "settings-read-failed" });
    expect(remove).not.toHaveBeenCalled();
  });

  it("names an incomplete release when the pointer-clear store seam rejects", async () => {
    vi.spyOn(worktreeBackend, "removeWorktree").mockResolvedValue({ removed: true, classification: "removed" } as any);
    const shape = taskShape();
    const store = storeShape(shape);
    store.updateTask.mockRejectedValue(new Error("db write refused"));

    const outcome = await releaseRefusedAcquisitionRegistration({ store: store as never, rootDir: "/repo", task: shape });
    expect(outcome).toEqual({ release: "failed", code: "pointer-clear-failed" });
  });

  it("classifies what escapes the classifier as `release-raised`, distinct from `unknown`", async () => {
    // The outer guard is reached only through the park seam — the direct seam is deliberately unguarded.
    const store = storeShape(taskShape());
    const remove = vi.spyOn(worktreeBackend, "removeWorktree").mockResolvedValue({ removed: true, classification: "removed" } as any);
    const spy = vi.spyOn(activeSessionRegistry, "isPathActive").mockImplementation(() => { throw new Error("registry exploded"); });
    try {
      const outcome = await recordOverlapAcquisitionPark({
        store: store as never,
        rootDir: "/repo",
        task: store.row as Task,
        agentId: "agent-1",
        error: refusal(),
      });
      expect(outcome).toMatchObject({ registrationRelease: "failed", registrationReleaseCode: "release-raised" });
      expect(remove).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("census: `preserved` never carries a code, and every failed arm carries one", async () => {
    vi.spyOn(worktreeBackend, "removeWorktree").mockRejectedValue(new worktreeBackend.WorktreeContentPreservationError(CHECKOUT));
    const preserved = await releaseRefusedAcquisitionRegistration({ store: storeShape(taskShape()) as never, rootDir: "/repo", task: taskShape() });
    expect(preserved).toEqual({ release: "preserved" });
    expect(preserved.code).toBeUndefined();

    // The closed vocabulary is the census: every arm the ladder can answer with `failed` names one member.
    expect([...OVERLAP_REGISTRATION_RELEASE_CODES].sort()).toEqual([
      "checkout-path-denied",
      "checkout-path-missing",
      "pointer-clear-failed",
      "release-raised",
      "settings-read-failed",
      "unknown",
      "worktrunk-binary-missing",
      "worktrunk-operation-failed",
      "worktrunk-sync-conflict",
      "worktrunk-timeout",
      "worktrunk-unsupported-operation",
    ]);
  });

  it("puts the code in run-audit metadata AND in one card History line, only when a release failed", async () => {
    vi.spyOn(worktreeBackend, "removeWorktree").mockRejectedValue(Object.assign(new Error("permission denied by host"), { code: "EACCES" }));
    const store = storeShape(taskShape());

    const outcome = await recordOverlapAcquisitionPark({
      store: store as never,
      rootDir: "/repo",
      task: store.row as Task,
      agentId: "agent-1",
      error: refusal(),
    });

    expect(outcome).toMatchObject({ registrationRelease: "failed", registrationReleaseCode: "checkout-path-denied" });
    const rows = store.recordRunAuditEvent.mock.calls.map((call: any[]) => call[0]).filter((e: any) => e.mutationType === "task:overlap-acquisition-parked");
    expect(rows).toHaveLength(1);
    // run-audit keeps the enum only; the daemon log keeps the text.
    expect(rows[0].metadata).toMatchObject({ registrationRelease: "failed", registrationReleaseCode: "checkout-path-denied" });
    expect(JSON.stringify(rows[0].metadata)).not.toContain("permission denied by host");
    // One extra History sentence names the code where the lane and the operator both read it.
    const codeLines = store.logEntry.mock.calls.filter((call: any[]) => typeof call[1] === "string" && call[1].includes("checkout-path-denied"));
    expect(codeLines).toHaveLength(1);
  });

  it("fabricates nothing for the verdicts that never attempted a release", async () => {
    const store = storeShape(taskShape());
    const outcome = await recordOverlapAcquisitionPark({
      store: store as never,
      rootDir: "/repo",
      task: store.row as Task,
      agentId: "executor",
      error: refusal(),
      releaseRegistration: false,
    });

    expect(outcome.registrationRelease).toBe("retained-wip-lease");
    expect(outcome.registrationReleaseCode).toBeUndefined();
    const rows = store.recordRunAuditEvent.mock.calls.map((call: any[]) => call[0]).filter((e: any) => e.mutationType === "task:overlap-acquisition-parked");
    expect(rows[0].metadata.registrationReleaseCode).toBeUndefined();
    expect("registrationReleaseCode" in rows[0].metadata).toBe(false);
    // The code sentence is absent, so the predecessor line stays the only History write.
    expect(store.logEntry).toHaveBeenCalledTimes(1);
  });

  it("collapses identical repeats and re-announces when the code CHANGES (code is state, not a counter)", async () => {
    vi.spyOn(worktreeBackend, "removeWorktree").mockRejectedValue(new Error("git died weirdly"));
    const store = storeShape(taskShape());
    const input = {
      store: store as never,
      rootDir: "/repo",
      task: store.row as Task,
      agentId: "agent-1",
      error: refusal(),
    } as const;

    await recordOverlapAcquisitionPark(input);
    await recordOverlapAcquisitionPark(input);
    expect(store.recordRunAuditEvent.mock.calls.filter((c: any[]) => c[0]?.mutationType === "task:overlap-acquisition-parked")).toHaveLength(1);

    // A NEW cause is new information and must re-announce (RUFU-442 excludes counters, not changed conditions).
    vi.mocked(worktreeBackend.removeWorktree).mockRejectedValue(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await recordOverlapAcquisitionPark(input);
    expect(store.recordRunAuditEvent.mock.calls.filter((c: any[]) => c[0]?.mutationType === "task:overlap-acquisition-parked")).toHaveLength(2);
  });
});
