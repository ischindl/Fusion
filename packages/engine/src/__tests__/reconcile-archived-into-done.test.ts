import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_AUDIT_EMIT_TIMEOUT_MS } from "../util/emit-bounded-run-audit.js";
import { SelfHealingManager } from "../self-healing.js";

function makeStore(recordRunAuditEvent?: (event: unknown) => unknown) {
  return {
    reconcileArchivedTasksIntoDone: vi.fn()
      .mockResolvedValueOnce({
        movedCount: 1,
        restoredCount: 1,
        hasMore: false,
        outcomes: [
          { taskId: "FN-LIVE", source: "live-column", outcome: "moved" },
          { taskId: "FN-COLD", source: "cold-storage", outcome: "restored" },
          { taskId: "FN-PAUSED", source: "live-column", outcome: "retained", reason: "user-paused" },
        ],
      })
      .mockResolvedValue({ movedCount: 0, restoredCount: 0, hasMore: false, outcomes: [] }),
    ...(recordRunAuditEvent ? { recordRunAuditEvent: vi.fn(recordRunAuditEvent) } : {}),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
    workflowDefinitionEpoch: vi.fn(() => 0),
  };
}

/*
FNXC:RunAuditCadence 2026-12-10-16:50 (RUFU-695):
Cadence tests need the SAME outcomes on EVERY invocation of the store pass, because the old double
returned its outcomes once and empty afterwards — a shape that proves nothing about per-pass
re-emission. The measured defect: 264 task:reconcile-archived-into-done rows across 17 distinct
cards in three hours, all `{reason: user-paused, source: cold-storage, outcome: retained,
movedCount: 0, restoredCount: 0}`, one identical row per pass per card.
*/
function makeRepeatStore(
  passResults: Array<{
    movedCount: number;
    restoredCount: number;
    outcomes: Array<{ taskId: string; source: string; outcome: string; reason?: string }>;
  }>,
  recordRunAuditEvent?: (event: unknown) => unknown,
) {
  let call = 0;
  return {
    reconcileArchivedTasksIntoDone: vi.fn(async () => {
      const index = Math.min(call, passResults.length - 1);
      call += 1;
      return { hasMore: false, ...passResults[index] };
    }),
    ...(recordRunAuditEvent ? { recordRunAuditEvent: vi.fn(recordRunAuditEvent) } : {}),
    workflowDefinitionEpoch: vi.fn(() => 0),
  };
}

const retainedRows = (store: { recordRunAuditEvent: ReturnType<typeof vi.fn> }) =>
  (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls
    .map(([event]) => event as { mutationType: string; metadata: Record<string, unknown> })
    .filter((event) => event.mutationType === "task:reconcile-archived-into-done")
    .map((event) => event.metadata);

describe("SelfHealingManager archived-to-Done reconciliation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs a bounded pass, audits both legacy sources, and is idempotent", async () => {
    const store = makeStore(() => Promise.resolve());
    const manager = new SelfHealingManager(store as never, { rootDir: "/repo" });

    await expect(manager.reconcileArchivedTasksIntoDone()).resolves.toBe(2);
    await expect(manager.reconcileArchivedTasksIntoDone()).resolves.toBe(0);

    expect(store.reconcileArchivedTasksIntoDone).toHaveBeenNthCalledWith(1, {
      limit: 200,
      maxFailureAttempts: 3,
    });
    expect(store.recordRunAuditEvent).toHaveBeenCalledTimes(3);
    expect(store.recordRunAuditEvent).toHaveBeenNthCalledWith(1, expect.objectContaining({
      mutationType: "task:reconcile-archived-into-done",
      taskId: "FN-LIVE",
      metadata: {
        taskId: "FN-LIVE",
        source: "live-column",
        movedCount: 1,
        restoredCount: 0,
        outcome: "moved",
      },
    }));
    expect(store.recordRunAuditEvent).toHaveBeenNthCalledWith(2, expect.objectContaining({
      mutationType: "task:reconcile-archived-into-done",
      taskId: "FN-COLD",
      metadata: {
        taskId: "FN-COLD",
        source: "cold-storage",
        movedCount: 0,
        restoredCount: 1,
        outcome: "restored",
      },
    }));
    expect(store.recordRunAuditEvent).toHaveBeenNthCalledWith(3, expect.objectContaining({
      taskId: "FN-PAUSED",
      metadata: expect.objectContaining({ outcome: "retained", reason: "user-paused" }),
    }));
  });

  it.each([
    ["absent", undefined],
    ["throwing", () => { throw new Error("sink failed"); }],
    ["rejecting", () => Promise.reject(new Error("sink rejected"))],
  ])("completes when the audit sink is %s", async (_name, sink) => {
    const store = makeStore(sink);
    const manager = new SelfHealingManager(store as never, { rootDir: "/repo" });

    await expect(manager.reconcileArchivedTasksIntoDone()).resolves.toBe(2);
  });

  it("completes when the audit sink never settles", async () => {
    vi.useFakeTimers();
    const store = makeStore(() => new Promise(() => undefined));
    const manager = new SelfHealingManager(store as never, { rootDir: "/repo" });

    const reconciliation = manager.reconcileArchivedTasksIntoDone();
    await vi.advanceTimersByTimeAsync(RUN_AUDIT_EMIT_TIMEOUT_MS * 4);

    await expect(reconciliation).resolves.toBe(2);
  });

  // FNXC:RunAuditCadence 2026-12-10-16:50 (RUFU-695): transition-only re-announcement for the
  // retained no-op shape. An unchanged retained decision produces exactly one row per (source, taskId)
  // episode; anything that changes the card's state still produces a row.
  describe("retained no-op decision cadence", () => {
    const coldUserPaused = {
      movedCount: 0,
      restoredCount: 0,
      outcomes: [
        { taskId: "GEDA-992", source: "cold-storage", outcome: "retained", reason: "user-paused" },
      ],
    };

    it("reports an unchanged retained no-op decision once per episode, not once per pass", async () => {
      const store = makeRepeatStore([coldUserPaused], () => Promise.resolve());
      const manager = new SelfHealingManager(store as never, { rootDir: "/repo" });

      await expect(manager.reconcileArchivedTasksIntoDone()).resolves.toBe(0);
      await expect(manager.reconcileArchivedTasksIntoDone()).resolves.toBe(0);
      await expect(manager.reconcileArchivedTasksIntoDone()).resolves.toBe(0);

      const rows = retainedRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(expect.objectContaining({
        taskId: "GEDA-992",
        source: "cold-storage",
        movedCount: 0,
        restoredCount: 0,
        outcome: "retained",
        reason: "user-paused",
      }));
      expect(store.reconcileArchivedTasksIntoDone).toHaveBeenCalledTimes(3);
    });

    it("re-announces once when the retained reason changes", async () => {
      const store = makeRepeatStore([
        coldUserPaused,
        {
          movedCount: 0,
          restoredCount: 0,
          outcomes: [
            { taskId: "GEDA-992", source: "cold-storage", outcome: "retained", reason: "malformed-snapshot" },
          ],
        },
      ], () => Promise.resolve());
      const manager = new SelfHealingManager(store as never, { rootDir: "/repo" });

      await manager.reconcileArchivedTasksIntoDone();
      await manager.reconcileArchivedTasksIntoDone();
      await manager.reconcileArchivedTasksIntoDone();

      const rows = retainedRows(store);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual(expect.objectContaining({ outcome: "retained", reason: "user-paused" }));
      expect(rows[1]).toEqual(expect.objectContaining({ outcome: "retained", reason: "malformed-snapshot" }));
    });

    it("reports a state change even after a suppressed run", async () => {
      const store = makeRepeatStore([
        coldUserPaused,
        {
          movedCount: 1,
          restoredCount: 0,
          outcomes: [
            { taskId: "GEDA-992", source: "cold-storage", outcome: "restored" },
          ],
        },
        coldUserPaused,
      ], () => Promise.resolve());
      const manager = new SelfHealingManager(store as never, { rootDir: "/repo" });

      await manager.reconcileArchivedTasksIntoDone();
      await manager.reconcileArchivedTasksIntoDone();
      await manager.reconcileArchivedTasksIntoDone();
      await manager.reconcileArchivedTasksIntoDone();

      const rows = retainedRows(store);
      // Pass 1: retained (first sighting). Pass 2: suppressed. Pass 3: restored (state change).
      // Pass 4: retained again — the move cleared the episode, so it announces afresh.
      expect(rows).toHaveLength(3);
      expect(rows[0]).toEqual(expect.objectContaining({ outcome: "retained", reason: "user-paused" }));
      expect(rows[1]).toEqual(expect.objectContaining({ outcome: "restored" }));
      expect(rows[2]).toEqual(expect.objectContaining({ outcome: "retained", reason: "user-paused" }));
    });

    it("keeps per-carrier decisions independent", async () => {
      const twoCarriers = {
        movedCount: 0,
        restoredCount: 0,
        outcomes: [
          { taskId: "GEDA-992", source: "live-column", outcome: "retained", reason: "user-paused" },
          { taskId: "GEDA-992", source: "cold-storage", outcome: "retained", reason: "malformed-snapshot" },
        ],
      };
      const store = makeRepeatStore([twoCarriers], () => Promise.resolve());
      const manager = new SelfHealingManager(store as never, { rootDir: "/repo" });

      await manager.reconcileArchivedTasksIntoDone();
      await manager.reconcileArchivedTasksIntoDone();
      await manager.reconcileArchivedTasksIntoDone();

      const rows = retainedRows(store);
      // Two distinct carriers, one stable row each — never 6, never an alternating stream.
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ source: "live-column", reason: "user-paused" }),
        expect.objectContaining({ source: "cold-storage", reason: "malformed-snapshot" }),
      ]));
    });

    it("does not silence a later attempt when a retained row failed to land", async () => {
      let calls = 0;
      const store = makeRepeatStore([coldUserPaused], () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("sink rejected")) : Promise.resolve();
      });
      const manager = new SelfHealingManager(store as never, { rootDir: "/repo" });

      await manager.reconcileArchivedTasksIntoDone();
      await manager.reconcileArchivedTasksIntoDone();

      // The write was attempted on both passes (an unwritten row is never treated as delivered,
      // FN-9182), and the episode is re-armed only once the row actually landed: a third unchanged
      // pass adds no attempt.
      expect(store.recordRunAuditEvent).toHaveBeenCalledTimes(2);
      await manager.reconcileArchivedTasksIntoDone();
      expect(store.recordRunAuditEvent).toHaveBeenCalledTimes(2);
    });
  });
});
