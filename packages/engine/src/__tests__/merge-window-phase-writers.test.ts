/*
FNXC:MergeWindowPhase 2026-12-09-11:00 (RUFU-1392):
Writers-side proof for the merge-window phase episode. The read side (derivation, reaping, chip
copy) is pinned by the core tests; this file pins the ENGINE contract every producer obeys:

1. Each producer authors its code from its measured inputs (the module contract the five sites
   share: one observation in, one key-level episode out).
2. A producer authors ONCE per episode: the refresh floor bounds an unchanged phase, a code change
   overwrites, and a second observation inside the floor performs ZERO writes — the bound that
   keeps poll arms from re-bumping `updatedAt` (which `isRetryCooldownElapsed` measures from).
3. The live-cooldown read guard skips a `merge-cooldown-hold` refresh ENTIRELY while `untilAt` is
   in the future, because every accepted write would restart the cooldown it describes.
4. The self-healing stale-merge producer authors `merge-pass-abandoned` in the same write that
   clears the stamp, on BOTH the atomic and the compatibility path.

Fake-store note: `updateTask` mirrors core's `sourceMetadataPatch` semantics (key-level merge over
the existing metadata) so sibling-provenance survival is a real assertion, not a mock artifact.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MERGE_WINDOW_PHASE_METADATA_KEY,
  MERGE_WINDOW_REFRESH_FLOOR_MS,
  mergeWindowPhaseAgeMs,
  readMergeWindowPhase,
  type Settings,
  type Task,
  type TaskMergeWindowPhaseEpisode,
  type TaskStore,
} from "@fusion/core";
import {
  authorMergeWindowPhase,
  mergeWindowPhaseHistoryLine,
} from "../merge/merge-window-phase.js";
import { SelfHealingManager } from "../self-healing.js";

const T0 = Date.parse("2026-12-10T10:00:00.000Z");

interface RecordedUpdate {
  id: string;
  patch: Record<string, unknown>;
}

interface RecordedAnnounce {
  id: string;
  input: { action: string; outcome?: string; dedupeKey: string; windowMs: number };
}

function createFakeStore(initial: Record<string, unknown>[] = []) {
  const tasks = new Map<string, Record<string, unknown>>();
  for (const row of initial) tasks.set(String(row.id), row);
  const updates: RecordedUpdate[] = [];
  const announces: RecordedAnnounce[] = [];
  const plainLogs: Array<{ id: string; action: string; outcome?: string }> = [];

  const store = {
    getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      updates.push({ id, patch });
      const current = tasks.get(id);
      if (!current) throw new Error(`Task ${id} missing`);
      const next: Record<string, unknown> = { ...current, ...patch };
      const patchMeta = patch.sourceMetadataPatch as Record<string, unknown> | undefined;
      if (patchMeta) {
        // Mirror core's key-level merge: sibling provenance keys survive, a null value retires.
        next.sourceMetadata = { ...(current.sourceMetadata as Record<string, unknown> | undefined), ...patchMeta };
        for (const [key, value] of Object.entries(patchMeta)) {
          if (value === null) delete next.sourceMetadata[key];
        }
      }
      tasks.set(id, next);
    }),
    logEntryOnce: vi.fn(async (id: string, input: RecordedAnnounce["input"]) => {
      announces.push({ id, input });
      return true;
    }),
    logEntry: vi.fn(async (id: string, action: string, outcome?: string) => {
      plainLogs.push({ id, action, outcome });
    }),
  } as unknown as TaskStore & {
    getTask: ReturnType<typeof vi.fn>;
    updateTask: ReturnType<typeof vi.fn>;
    logEntryOnce: ReturnType<typeof vi.fn>;
    logEntry: ReturnType<typeof vi.fn>;
  };

  return { store, tasks, updates, announces, plainLogs };
}

function episodeOf(store: ReturnType<typeof createFakeStore>, id: string): TaskMergeWindowPhaseEpisode | undefined {
  const row = store.tasks.get(id);
  return readMergeWindowPhase(row?.sourceMetadata as Record<string, unknown> | undefined);
}

describe("authorMergeWindowPhase — module contract (RUFU-1392)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("authors the first episode as a key-level patch with no lifecycle keys", async () => {
    const fx = createFakeStore([{
      id: "RUFU-1392-A",
      column: "in-review",
      status: "merging",
      sourceMetadata: { someOtherProvenance: { kept: true } },
    }]);

    const result = await authorMergeWindowPhase(
      fx.store,
      { id: "RUFU-1392-A", sourceMetadata: { someOtherProvenance: { kept: true } } },
      { code: "merge-pass-running", provenance: "merge-pass-entry" },
      { now: T0 },
    );

    expect(result.accepted).toBe(true);
    expect(result.episode).toMatchObject({ code: "merge-pass-running", provenance: "merge-pass-entry" });
    // One write, key-level only: no status, error, pausedReason, column, or counter in the patch.
    expect(fx.updates).toHaveLength(1);
    expect(Object.keys(fx.updates[0]!.patch)).toEqual(["sourceMetadataPatch"]);
    // Sibling provenance keys survive the key-level patch.
    expect(episodeOf(fx, "RUFU-1392-A")?.code).toBe("merge-pass-running");
    expect((fx.tasks.get("RUFU-1392-A")!.sourceMetadata as Record<string, unknown>).someOtherProvenance).toEqual({ kept: true });
    // Exactly one History mirror with the episode-specific dedupe key.
    expect(fx.announces).toHaveLength(1);
    expect(fx.announces[0]!.input.outcome).toBe("MergeWindowPhase");
    expect(fx.announces[0]!.input.dedupeKey).toBe(`merge-window-phase:merge-pass-running:${new Date(T0).toISOString()}`);
  });

  it("performs ZERO writes for an unchanged observation inside the refresh floor", async () => {
    const fx = createFakeStore([{ id: "RUFU-1392-B", column: "in-review" }]);
    const first = await authorMergeWindowPhase(fx.store, "RUFU-1392-B", { code: "merge-pass-running", provenance: "merge-pass-entry" }, { now: T0 });
    expect(first.accepted).toBe(true);
    const updatesAfterFirst = fx.updates.length;
    const announcesAfterFirst = fx.announces.length;

    // Same phase observed one minute later: the floor says record nothing.
    const second = await authorMergeWindowPhase(fx.store, "RUFU-1392-B", { code: "merge-pass-running", provenance: "merge-pass-entry" }, { now: T0 + 60_000 });
    expect(second.accepted).toBe(false);
    expect(fx.updates).toHaveLength(updatesAfterFirst);
    expect(fx.announces).toHaveLength(announcesAfterFirst);
  });

  it("refreshes past the floor, preserving firstAt so the age claim survives", async () => {
    const fx = createFakeStore([{ id: "RUFU-1392-C", column: "in-review" }]);
    await authorMergeWindowPhase(fx.store, "RUFU-1392-C", { code: "merge-land-claim-queued", provenance: "land-claim-contention", holderTaskId: "RUFU-1111" }, { now: T0 });
    const firstAt = episodeOf(fx, "RUFU-1392-C")!.firstAt;

    // Past the floor: accepted, firstAt preserved, lastAt re-stamped, holder forensics sharpened.
    const later = T0 + MERGE_WINDOW_REFRESH_FLOOR_MS + 1_000;
    const refreshed = await authorMergeWindowPhase(
      fx.store,
      "RUFU-1392-C",
      { code: "merge-land-claim-queued", provenance: "land-claim-contention", holderTaskId: "RUFU-2222" },
      { now: later },
    );
    expect(refreshed.accepted).toBe(true);
    const episode = episodeOf(fx, "RUFU-1392-C")!;
    expect(episode.firstAt).toBe(firstAt);
    expect(episode.lastAt).toBe(new Date(later).toISOString());
    expect(episode.holderTaskId).toBe("RUFU-2222");
    // The age is measured from firstAt, never from the row clock.
    expect(mergeWindowPhaseAgeMs(episode, later)).toBe(MERGE_WINDOW_REFRESH_FLOOR_MS + 1_000);
  });

  it("a code change always overwrites, resetting the clock because the fact did", async () => {
    const fx = createFakeStore([{ id: "RUFU-1392-D", column: "in-review" }]);
    await authorMergeWindowPhase(fx.store, "RUFU-1392-D", { code: "merge-pass-running", provenance: "merge-pass-entry" }, { now: T0 });
    // Thirty seconds later the phase changes — the floor must NOT hold it back.
    const changed = await authorMergeWindowPhase(
      fx.store,
      "RUFU-1392-D",
      { code: "merge-tip-rebuilding", provenance: "tip-advance-rebuild", rebuildCount: 2, maxRebuilds: 5 },
      { now: T0 + 30_000 },
    );
    expect(changed.accepted).toBe(true);
    const episode = episodeOf(fx, "RUFU-1392-D")!;
    expect(episode.code).toBe("merge-tip-rebuilding");
    expect(episode.firstAt).toBe(new Date(T0 + 30_000).toISOString());
    expect(episode.rebuildCount).toBe(2);
    expect(episode.maxRebuilds).toBe(5);
  });

  it("skips a live merge-cooldown-hold refresh ENTIRELY — the write would restart the cooldown", async () => {
    const untilAt = new Date(T0 + 20 * 60_000).toISOString();
    const fx = createFakeStore([{
      id: "RUFU-1392-E",
      column: "in-review",
      sourceMetadata: {
        [MERGE_WINDOW_PHASE_METADATA_KEY]: {
          code: "merge-cooldown-hold",
          provenance: "retry-cooldown",
          firstAt: new Date(T0 - 5 * 60_000).toISOString(),
          lastAt: new Date(T0 - 5 * 60_000).toISOString(),
          untilAt,
        },
      },
    }]);

    // Past the refresh floor BUT the cooldown is still live: zero writes, zero History.
    const skipped = await authorMergeWindowPhase(
      fx.store,
      "RUFU-1392-E",
      { code: "merge-cooldown-hold", provenance: "retry-cooldown", untilAt },
      { now: T0 + 10 * 60_000 },
    );
    expect(skipped.accepted).toBe(false);
    expect(fx.updates).toHaveLength(0);
    expect(fx.announces).toHaveLength(0);

    // Once the cooldown has expired the guard lifts and authoring proceeds.
    const after = await authorMergeWindowPhase(
      fx.store,
      "RUFU-1392-E",
      { code: "merge-cooldown-hold", provenance: "retry-cooldown", untilAt },
      { now: Date.parse(untilAt) + 1_000 },
    );
    expect(after.accepted).toBe(true);
    expect(fx.updates).toHaveLength(1);
  });

  it("honours announce:false and the caller's own dedupe key/window", async () => {
    const fx = createFakeStore([{ id: "RUFU-1392-F", column: "in-review" }]);
    const quiet = await authorMergeWindowPhase(
      fx.store,
      "RUFU-1392-F",
      { code: "merge-tip-rebuilding", provenance: "tip-advance-exhausted", rebuildCount: 5, maxRebuilds: 5 },
      { now: T0, announce: false },
    );
    expect(quiet.accepted).toBe(true);
    expect(fx.announces).toHaveLength(0);

    // A caller that keeps its own History line reuses its once-seam key.
    const fx2 = createFakeStore([{ id: "RUFU-1392-G", column: "in-review" }]);
    await authorMergeWindowPhase(
      fx2.store,
      "RUFU-1392-G",
      { code: "merge-land-claim-queued", provenance: "land-claim-contention", holderTaskId: "RUFU-3333" },
      { now: T0, dedupeKey: "integration-land-wait:RUFU-3333:lease-1", announceWindowMs: 5 * 60_000 },
    );
    expect(fx2.announces).toHaveLength(1);
    expect(fx2.announces[0]!.input.dedupeKey).toBe("integration-land-wait:RUFU-3333:lease-1");
    expect(fx2.announces[0]!.input.windowMs).toBe(5 * 60_000);
  });

  it("falls back to logEntry when the store has no once-seam", async () => {
    const fx = createFakeStore([{ id: "RUFU-1392-H", column: "in-review" }]);
    const storeWithoutOnce = { ...fx.store } as unknown as TaskStore;
    delete (storeWithoutOnce as Record<string, unknown>).logEntryOnce;
    const result = await authorMergeWindowPhase(
      storeWithoutOnce,
      "RUFU-1392-H",
      { code: "merge-pass-running", provenance: "merge-pass-entry" },
      { now: T0 },
    );
    expect(result.accepted).toBe(true);
    expect(fx.plainLogs).toHaveLength(1);
    expect(fx.plainLogs[0]!.outcome).toBe("MergeWindowPhase");
  });

  it("never throws into the caller: a refused store write degrades to accepted:false", async () => {
    const fx = createFakeStore([{ id: "RUFU-1392-I", column: "in-review" }]);
    fx.store.updateTask.mockRejectedValueOnce(new Error("disk on fire"));
    const result = await authorMergeWindowPhase(
      fx.store,
      "RUFU-1392-I",
      { code: "merge-pass-running", provenance: "merge-pass-entry" },
      { now: T0 },
    );
    expect(result.accepted).toBe(false);
    expect(fx.announces).toHaveLength(0);
  });

  it("degrades to no write when the task id cannot be resolved", async () => {
    const fx = createFakeStore([]);
    fx.store.getTask.mockResolvedValueOnce(null);
    const missing = await authorMergeWindowPhase(
      fx.store,
      "RUFU-9999",
      { code: "merge-pass-running", provenance: "merge-pass-entry" },
      { now: T0 },
    );
    expect(missing.accepted).toBe(false);
    expect(fx.updates).toHaveLength(0);

    fx.store.getTask.mockRejectedValueOnce(new Error("store unreadable"));
    const unreadable = await authorMergeWindowPhase(
      fx.store,
      "RUFU-9999",
      { code: "merge-pass-running", provenance: "merge-pass-entry" },
      { now: T0 },
    );
    expect(unreadable.accepted).toBe(false);
    expect(fx.updates).toHaveLength(0);
  });
});

describe("mergeWindowPhaseHistoryLine — measured forensics ride the fixed sentence", () => {
  it("names holder, hold expiry, rebuild count, and the age from firstAt", () => {
    const line = mergeWindowPhaseHistoryLine(
      {
        code: "merge-land-claim-queued",
        provenance: "land-claim-contention",
        firstAt: new Date(T0 - 10 * 60_000).toISOString(),
        lastAt: new Date(T0 - 60_000).toISOString(),
        holderTaskId: "RUFU-4444",
        untilAt: new Date(T0 + 20 * 60_000).toISOString(),
      },
      T0,
    );
    expect(line).toContain("holder RUFU-4444");
    expect(line).toContain(`until ${new Date(T0 + 20 * 60_000).toISOString()}`);
    expect(line).toContain("open for 10m");

    const rebuild = mergeWindowPhaseHistoryLine(
      {
        code: "merge-tip-rebuilding",
        provenance: "tip-advance-rebuild",
        firstAt: new Date(T0).toISOString(),
        lastAt: new Date(T0).toISOString(),
        rebuildCount: 2,
        maxRebuilds: 5,
      },
      T0,
    );
    expect(rebuild).toContain("rebuild 2/5");
  });
});

describe("recoverStaleMergingStatus authors merge-pass-abandoned (RUFU-1392)", () => {
  function createHealingStore(initial: Record<string, unknown>[], options: { atomic: boolean }) {
    const fx = createFakeStore(initial);
    const store = {
      ...fx.store,
      getSettings: vi.fn(async () => ({
        globalPause: false,
        enginePaused: false,
        autoUnpauseEnabled: false,
        maintenanceIntervalMs: 0,
      } as unknown as Settings)),
      listTasks: vi.fn(async (opts?: { column?: string }) => {
        const all = Array.from(fx.tasks.values());
        if (!opts?.column) return all;
        return all.filter((task) => task.column === opts.column);
      }),
      workflowDefinitionEpoch: vi.fn(() => 0),
      parseFileScopeFromPrompt: vi.fn(async () => []),
      getCompletionHandoffAcceptedMarker: vi.fn(() => null),
    } as unknown as TaskStore;
    if (options.atomic) {
      (store as unknown as Record<string, unknown>).updateTaskAtomic = vi.fn(
        async (id: string, updater: (live: Task) => Record<string, unknown> | null) => {
          const live = fx.tasks.get(id) as unknown as Task;
          const patch = updater(live);
          if (patch) {
            await (fx.store.updateTask as ReturnType<typeof vi.fn>)(id, patch);
          }
          return { ...live, ...(patch ?? {}) } as Task;
        },
      );
    }
    return { store, fx };
  }

  function staleMergingRow(id: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      title: id,
      description: id,
      column: "in-review",
      status: "merging",
      paused: false,
      blockedBy: null,
      dependencies: [],
      steps: [],
      log: [],
      updatedAt: new Date(T0 - 60 * 60_000).toISOString(),
      ...overrides,
    };
  }

  function runSweep(row: Record<string, unknown>, atomic: boolean) {
    const { store, fx } = createHealingStore([row], { atomic });
    const manager = new SelfHealingManager(store, {
      rootDir: "/tmp/rufu-1392-test",
      staleMergingStatusMinAgeMs: 5 * 60_000,
      staleMergingFanoutMinAgeMs: 15 * 60_000,
      getActiveMergeTaskId: () => null,
    });
    return { manager, fx };
  }

  it("atomic path: the abandoned episode lands IN the same write that clears the stamp", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0));
    try {
      const { manager, fx } = runSweep(staleMergingRow("RUFU-1392-J"), true);
      const recovered = await manager.recoverStaleMergingStatus();
      expect(recovered).toBe(1);

      // One write carrying BOTH the clear and the episode.
      expect(fx.updates).toHaveLength(1);
      const patch = fx.updates[0]!.patch;
      expect(patch.status).toBeNull();
      const episode = (patch.sourceMetadataPatch as Record<string, unknown>)[MERGE_WINDOW_PHASE_METADATA_KEY] as TaskMergeWindowPhaseEpisode;
      expect(episode.code).toBe("merge-pass-abandoned");
      expect(episode.provenance).toBe("stale-merge-status");
      // The derivation reads the episode WITHOUT a merge-active status: the cleaned-up card is
      // exactly the card that still owes the operator the explanation.
      expect(readMergeWindowPhase(fx.tasks.get("RUFU-1392-J")!.sourceMetadata as Record<string, unknown>)?.code)
        .toBe("merge-pass-abandoned");

      // A second pass finds no stale stamp and writes nothing more.
      const updatesAfterFirst = fx.updates.length;
      const recoveredAgain = await manager.recoverStaleMergingStatus();
      expect(recoveredAgain).toBe(0);
      expect(fx.updates).toHaveLength(updatesAfterFirst);
      manager.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("compatibility path: the non-atomic store mirrors the same episode", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0));
    try {
      const { manager, fx } = runSweep(staleMergingRow("RUFU-1392-K"), false);
      const recovered = await manager.recoverStaleMergingStatus();
      expect(recovered).toBe(1);
      expect(fx.updates).toHaveLength(1);
      expect(fx.updates[0]!.patch.status).toBeNull();
      expect((fx.updates[0]!.patch.sourceMetadataPatch as Record<string, unknown>)[MERGE_WINDOW_PHASE_METADATA_KEY]).toMatchObject({
        code: "merge-pass-abandoned",
        provenance: "stale-merge-status",
      });
      manager.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the episode untouched for a card that is NOT stale", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0));
    try {
      const row = staleMergingRow("RUFU-1392-L", { updatedAt: new Date(T0 - 10_000).toISOString() });
      const { manager, fx } = runSweep(row, true);
      const recovered = await manager.recoverStaleMergingStatus();
      expect(recovered).toBe(0);
      expect(fx.updates).toHaveLength(0);
      manager.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});