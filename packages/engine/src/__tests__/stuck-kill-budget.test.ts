/*
FNXC:StuckKillBudget 2026-12-10-01:20 (RUFU-901):
Coverage for the ONE charge seam every detector kill goes through on every lane. The measured incident:
GEDA-1092 was killed 138 times over 6 days while its persisted stuckKillCount stayed 0, because the only
writers of the counter were the planning-lane increments inside triage.ts. These tests pin the restored
invariant: one charge per kill on the canonical card, idempotent per kill id, wall-clock bounded, and a
limit that resolves from settings with the same floor/default rule triage always used.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { STUCK_LOOP_EXHAUSTED_PAUSE_REASON } from "@fusion/core";
import {
  chargeStuckKillBudget,
  applyStuckKillExhaustionPark,
  resolveStuckKillLimit,
  STUCK_KILL_BUDGET_EPISODE_METADATA_KEY,
  STUCK_LOOP_EXHAUSTED_ERROR_PREFIX,
  DEFAULT_STUCK_KILL_LIMIT,
  STUCK_KILL_BUDGET_WRITE_TIMEOUT_MS,
} from "../healing/stuck-kill-budget.js";

/** A row-shaped mutable task the mock store reads and writes. */
function row(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-901",
    stuckKillCount: undefined,
    sourceMetadata: {},
    ...overrides,
  } as unknown as Task;
}

function mockStore(overrides: {
  task?: Task;
  settings?: Record<string, unknown>;
} = {}) {
  const subject = row(overrides.task);
  const store = {
    getSettings: vi.fn(async () => overrides.settings ?? {}),
    getTask: vi.fn(async (id: string) => (id === subject.id ? { ...subject } : undefined)),
    updateTask: vi.fn(async (id: string, patch: Partial<Task>) => {
      // The real store applies sourceMetadataPatch as a key-level merge into sourceMetadata;
      // emulate that so the episode idempotency path reads back what the write recorded.
      const { sourceMetadataPatch, ...rest } = patch;
      Object.assign(subject, rest);
      if (sourceMetadataPatch) {
        subject.sourceMetadata = { ...(subject.sourceMetadata ?? {}), ...sourceMetadataPatch };
      }
      return { ...subject };
    }),
    updateTaskAtomic: vi.fn(async (id: string, updater: (current: Task) => Partial<Task> | null) => {
      const patch = updater({ ...subject });
      if (patch === null) return null;
      Object.assign(subject, patch);
      return { ...subject };
    }),
    logEntry: vi.fn(async () => undefined),
  };
  return { store: store as unknown as TaskStore, subject, raw: store };
}

const chargeInput = (store: TaskStore, overrides: Partial<Parameters<typeof chargeStuckKillBudget>[0]> = {}) => ({
  store,
  taskId: "FN-901",
  lane: "execution" as const,
  reason: "inactivity" as const,
  killId: "kill-1",
  ...overrides,
});

describe("chargeStuckKillBudget", () => {
  it("charges an unset counter to 1 on the canonical card", async () => {
    const { store, raw } = mockStore({ task: row({ stuckKillCount: undefined }) });
    const result = await chargeStuckKillBudget(chargeInput(store));
    expect(result).toMatchObject({ outcome: "charged", count: 1, limit: DEFAULT_STUCK_KILL_LIMIT, exhausted: false });
    expect(raw.updateTask).toHaveBeenCalledWith(
      "FN-901",
      expect.objectContaining({ stuckKillCount: 1 }),
    );
  });

  it("charges a null-equivalent (0) counter to 1", async () => {
    const { store } = mockStore({ task: row({ stuckKillCount: 0 }) });
    const result = await chargeStuckKillBudget(chargeInput(store));
    expect(result).toMatchObject({ outcome: "charged", count: 1 });
  });

  it("advances a populated counter (the executor-lane streak continues the shared budget)", async () => {
    const { store } = mockStore({ task: row({ stuckKillCount: 4 }) });
    const result = await chargeStuckKillBudget(chargeInput(store));
    expect(result).toMatchObject({ outcome: "charged", count: 5, exhausted: false });
  });

  it("is idempotent per kill id: a duplicate delivery replays without a second increment", async () => {
    const { store, raw } = mockStore({ task: row({ stuckKillCount: 2 }) });
    const first = await chargeStuckKillBudget(chargeInput(store, { killId: "kill-7" }));
    const second = await chargeStuckKillBudget(chargeInput(store, { killId: "kill-7" }));
    expect(first).toMatchObject({ outcome: "charged", count: 3 });
    expect(second).toMatchObject({ outcome: "idempotent-replay", count: 3 });
    expect(raw.updateTask).toHaveBeenCalledTimes(1);
  });

  it("a different kill id charges again", async () => {
    const { store } = mockStore({ task: row({ stuckKillCount: 2 }) });
    await chargeStuckKillBudget(chargeInput(store, { killId: "kill-7" }));
    const second = await chargeStuckKillBudget(chargeInput(store, { killId: "kill-8" }));
    expect(second).toMatchObject({ outcome: "charged", count: 4 });
  });

  it("records the episode as a key-level sourceMetadataPatch carrying the kill id, lane, reason and count", async () => {
    const { store, raw } = mockStore({ task: row({ sourceMetadata: { unrelated: true } }) });
    await chargeStuckKillBudget(chargeInput(store, { lane: "execution", reason: "loop", killId: "kill-9" }));
    const patch = raw.updateTask.mock.calls[0][1];
    const episode = (patch.sourceMetadataPatch as Record<string, unknown>)[STUCK_KILL_BUDGET_EPISODE_METADATA_KEY];
    expect(episode).toMatchObject({ lastKillId: "kill-9", count: 1, lane: "execution", reason: "loop" });
    expect(typeof episode.at).toBe("string");
  });

  it("resolves the limit from maxStuckKills with a floor of 1", async () => {
    const { store } = mockStore({ settings: { maxStuckKills: 1 } });
    expect(await resolveStuckKillLimit(store)).toBe(1);
    const { store: store2 } = mockStore({ settings: { maxStuckKills: 0 } });
    expect(await resolveStuckKillLimit(store2)).toBe(1);
    const { store: store3 } = mockStore({ settings: {} });
    expect(await resolveStuckKillLimit(store3)).toBe(DEFAULT_STUCK_KILL_LIMIT);
  });

  it("falls back to the default limit when the settings read rejects", async () => {
    const { store } = mockStore();
    (store.getSettings as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("settings down"));
    expect(await resolveStuckKillLimit(store)).toBe(DEFAULT_STUCK_KILL_LIMIT);
  });

  it("exhausts at the configured limit and reports it", async () => {
    const { store } = mockStore({ task: row({ stuckKillCount: 4 }), settings: { maxStuckKills: 5 } });
    const result = await chargeStuckKillBudget(chargeInput(store));
    expect(result).toMatchObject({ outcome: "charged", count: 5, limit: 5, exhausted: true });
  });

  it("a rejecting row read degrades to charge-failed and never throws into the kill path", async () => {
    const { store } = mockStore();
    (store.getTask as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("db down"));
    const result = await chargeStuckKillBudget(chargeInput(store));
    expect(result).toMatchObject({ outcome: "charge-failed", count: 0 });
  });

  it("a rejecting write degrades to charge-failed and never throws into the kill path", async () => {
    const { store } = mockStore();
    (store.updateTask as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("db down"));
    const result = await chargeStuckKillBudget(chargeInput(store));
    expect(result.outcome).toBe("charge-failed");
  });

  it("a hanging write is bounded by the wall clock and reports charge-failed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store } = mockStore();
      (store.updateTask as ReturnType<typeof vi.fn>).mockReturnValue(new Promise(() => {}));
      let settled: "charge-failed" | "charged" | undefined;
      const pending = chargeStuckKillBudget(chargeInput(store)).then((result) => {
        settled = result.outcome;
      });
      await vi.advanceTimersByTimeAsync(STUCK_KILL_BUDGET_WRITE_TIMEOUT_MS + 100);
      await pending;
      expect(settled).toBe("charge-failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a store without getTask (or a missing row) degrades to charge-failed", async () => {
    const bare = {} as unknown as TaskStore;
    expect((await chargeStuckKillBudget(chargeInput(bare))).outcome).toBe("charge-failed");
    const { store } = mockStore();
    (store.getTask as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    expect((await chargeStuckKillBudget(chargeInput(store))).outcome).toBe("charge-failed");
  });
});

describe("applyStuckKillExhaustionPark", () => {
  it("parks in place with the shared vocabulary: failed status, STUCK_LOOP_EXHAUSTED error, paused, reason, writer", async () => {
    const { store, subject, raw } = mockStore({
      task: row({ column: "in-progress", worktree: "/tmp/wt", branch: "fusion/fn-901" }),
    });
    const outcome = await applyStuckKillExhaustionPark({ store, taskId: "FN-901", count: 6, limit: 6 });
    expect(outcome).toBe("parked");
    expect(raw.updateTaskAtomic).toHaveBeenCalledTimes(1);
    expect(subject.status).toBe("failed");
    expect(String(subject.error).startsWith(STUCK_LOOP_EXHAUSTED_ERROR_PREFIX)).toBe(true);
    expect(String(subject.error)).toContain("6/6");
    expect(subject.paused).toBe(true);
    expect(subject.pausedReason).toBe(STUCK_LOOP_EXHAUSTED_PAUSE_REASON);
    expect(subject.pausedByAgentId).toBe("stuck-detector");
    // Lifecycle containment: the park writes no column and touches no worktree or branch metadata.
    expect(subject.column).toBe("in-progress");
    expect(subject.worktree).toBe("/tmp/wt");
    expect(subject.branch).toBe("fusion/fn-901");
  });

  it("an already-parked card stays byte-identical and reports already-parked without a second write", async () => {
    const { store, raw } = mockStore({
      task: row({
        status: "failed",
        paused: true,
        pausedReason: STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
        error: `${STUCK_LOOP_EXHAUSTED_ERROR_PREFIX} earlier`,
      }),
    });
    const outcome = await applyStuckKillExhaustionPark({ store, taskId: "FN-901", count: 6, limit: 6 });
    expect(outcome).toBe("already-parked");
    expect(raw.updateTaskAtomic).not.toHaveBeenCalled();
  });

  it("a rejecting fenced write degrades to park-failed and never throws", async () => {
    const { store } = mockStore();
    (store.updateTaskAtomic as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("db down"));
    expect(await applyStuckKillExhaustionPark({ store, taskId: "FN-901", count: 6, limit: 6 })).toBe("park-failed");
  });

  it("a store without updateTaskAtomic refuses the park", async () => {
    const bare = {} as unknown as TaskStore;
    expect(await applyStuckKillExhaustionPark({ store: bare, taskId: "FN-901", count: 6, limit: 6 })).toBe("park-failed");
  });
});