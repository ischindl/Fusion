/*
FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
The report sweep must produce the SAME verdict as the dispatch seam for the SAME card, and the
verdict for an outstanding remediation obligation must name the obligation and its owning seam
instead of an ownerless `pin-behind-column` complaint.

The sweep stays report-only: no `moveTask`, no status or error write, no lease release, no
`bypassGuards`, no new backward authority. The lane crossing a behind-lane obligation needs belongs
to the sanctioned remediation seams (reason `code-review-revise-remediation`), never to this sweep.

Pattern follows `pin-column-coherence.test.ts`: the real `SelfHealingManager` over a fake store,
with the audit assertion on the real bounded-seam sink (`store.recordRunAuditEvent`), not on a
mocked audit layer.
*/
import { describe, expect, it, vi } from "vitest";
import "@fusion/core";
import type { TaskDetail, TaskStore } from "@fusion/core";
import { computeWorkflowIrPin } from "@fusion/core";

const { recordRunAuditEventMock } = vi.hoisted(() => ({
  recordRunAuditEventMock: vi.fn(async () => undefined),
}));

import { SelfHealingManager } from "../self-healing.js";
import {
  announceResumePlacement,
  resolveResumePlacement,
  resetResumePlacementEpisodeForTesting,
  type ResumePlacementSinks,
} from "../workflows/resume-placement.js";
import { codingIr, remediationObligationTask } from "./fixtures/resume-placement-harness.js";

function coherenceStore(cards: TaskDetail[], over: { recordRunAuditEvent?: unknown; logEntry?: unknown } = {}) {
  const rows = new Map(cards.map((card) => [card.id, card]));
  const logged: Array<{ id: string; message: string }> = [];
  const updateTask = vi.fn(async () => undefined);
  recordRunAuditEventMock.mockClear();
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false })),
    listTasks: vi.fn(async () => [...rows.values()]),
    getTask: vi.fn(async (id: string) => rows.get(id)),
    logEntry: over.logEntry ?? vi.fn(async (id: string, message: string) => { logged.push({ id, message }); }),
    updateTask,
    getRootDir: vi.fn(() => "coherence-project"),
    recordRunAuditEvent: over.recordRunAuditEvent ?? recordRunAuditEventMock,
    // batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded (RUFU-919).
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as unknown as TaskStore;
  return { store, logged, rows, updateTask };
}

function managerFor(store: TaskStore) {
  return new SelfHealingManager(store, { rootDir: "/repo", getExecutingTaskIds: () => new Set<string>() });
}

describe("RUFU-1157 — the coherence sweep reports the obligation, identically to the dispatch seam", () => {
  it("reports a behind-lane obligation once, with the obligation ids, its owning seam's reason named on the card, and never re-announces", async () => {
    resetResumePlacementEpisodeForTesting();
    const task = remediationObligationTask();
    const { store, logged } = coherenceStore([task]);
    const manager = managerFor(store);

    expect(await manager.reconcilePinColumnCoherence()).toBe(1);
    const obligationLines = logged.filter((entry) => entry.message.includes("outstanding remediation obligation"));
    expect(obligationLines).toHaveLength(1);
    expect(obligationLines[0]!.message).toContain("code-review-remediation");
    expect(obligationLines[0]!.message).toContain("code-review");
    expect(obligationLines[0]!.message).toContain("code-review-revise-remediation");
    // The ownerless incoherence vocabulary is suppressed for exactly this card.
    expect(logged.some((entry) => entry.message.includes("pin/column incoherence"))).toBe(false);

    const row = recordRunAuditEventMock.mock.calls
      .map((call) => call[0] as { mutationType?: string; metadata?: Record<string, unknown> })
      .find((call) => call.mutationType === "task:resume-placement-mismatch");
    expect(row?.metadata).toMatchObject({
      taskId: task.id,
      mismatchKind: "pin-behind-column",
      placementSource: "column",
      obligationNodeId: "code-review-remediation",
      obligationColumnId: "in-progress",
      obligationGateStepId: "code-review",
      outcome: "obligation-reported",
      source: "coherence-sweep",
    });
    // ids and fixed enums only: no metadata value carries prose longer than an id/enum can be.
    for (const value of Object.values(row?.metadata ?? {})) {
      expect(typeof value === "string" ? value.length <= 80 : true).toBe(true);
    }

    // The episode bound holds across passes.
    expect(await manager.reconcilePinColumnCoherence()).toBe(0);
    expect(await manager.reconcilePinColumnCoherence()).toBe(0);
    expect(logged.filter((entry) => entry.message.includes("outstanding remediation obligation"))).toHaveLength(1);
  });

  it("produces the SAME verdict as the dispatch seam for the SAME card", async () => {
    resetResumePlacementEpisodeForTesting();
    const task = remediationObligationTask();

    // Dispatch seam: resolver + announce through a recorder.
    const logs: string[] = [];
    const audits: Array<Record<string, unknown>> = [];
    const dispatchSinks: ResumePlacementSinks = {
      logEntry: async (_id: string, message: string) => { logs.push(message); },
      emitAudit: (event: Record<string, unknown>) => { audits.push(event); },
    };
    const placement = resolveResumePlacement({ ir: codingIr, task });
    await announceResumePlacement(dispatchSinks, { taskId: task.id, ir: codingIr, task, placement });

    // Report sweep: the real manager over the same card.
    resetResumePlacementEpisodeForTesting();
    const { store, logged } = coherenceStore([task]);
    expect(await managerFor(store).reconcilePinColumnCoherence()).toBe(1);

    // Same verdict: one obligation line each, same outcome enum, same obligation ids.
    const dispatchLine = logs.find((line) => line.includes("outstanding remediation obligation"));
    const sweepLine = logged.find((entry) => entry.message.includes("outstanding remediation obligation"));
    expect(dispatchLine).toBeDefined();
    expect(sweepLine).toBeDefined();
    expect(sweepLine!.message).toBe(dispatchLine);
    const dispatchRow = audits.find((event) => event.outcome === "obligation-reported");
    const sweepRow = recordRunAuditEventMock.mock.calls
      .map((call) => call[0] as { metadata?: Record<string, unknown> })
      .find((call) => call.metadata?.outcome === "obligation-reported")?.metadata;
    expect(dispatchRow).toMatchObject({
      obligationNodeId: sweepRow?.obligationNodeId,
      obligationColumnId: sweepRow?.obligationColumnId,
      obligationGateStepId: sweepRow?.obligationGateStepId,
      mismatchKind: sweepRow?.mismatchKind,
      placementSource: sweepRow?.placementSource,
    });
  });

  it("stays report-only: no lifecycle write, no card mutation, no move", async () => {
    resetResumePlacementEpisodeForTesting();
    const task = remediationObligationTask();
    const { store, updateTask, rows } = coherenceStore([task]);
    await managerFor(store).reconcilePinColumnCoherence();

    expect(updateTask).not.toHaveBeenCalled();
    const row = rows.get(task.id)!;
    expect(row.column).toBe("in-review");
    expect(row.status).toBeUndefined();
    expect(row.error).toBeUndefined();
    expect(row.workflowIrPinNodeId).toBe("code-review-remediation");
    expect(row.workflowIrPinColumnId).toBe("in-progress");
  });

  it("survives hostile, rejecting, and hanging audit sinks without changing the verdict or hanging", async () => {
    resetResumePlacementEpisodeForTesting();
    const task = remediationObligationTask();

    // Hostile: both sinks throw synchronously — absorbed, the sweep still reports the episode.
    const hostile = coherenceStore([task], {
      recordRunAuditEvent: vi.fn(() => { throw new Error("audit sink exploded"); }),
      logEntry: vi.fn(() => { throw new Error("log sink exploded"); }),
    });
    expect(await managerFor(hostile.store).reconcilePinColumnCoherence()).toBe(1);

    // Hanging: the bounded FN-9175 seam absorbs a sink that never settles, so the sweep resolves.
    resetResumePlacementEpisodeForTesting();
    const hanging = coherenceStore([task], {
      recordRunAuditEvent: vi.fn(() => new Promise(() => undefined)),
    });
    const settled = await Promise.race([
      managerFor(hanging.store).reconcilePinColumnCoherence().then((count) => `count:${count}`),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 5000)),
    ]);
    expect(settled).not.toBe("hung");
    expect(settled).toBe("count:1");
  });

  it("leaves cards that owe nothing exactly as they were classified before RUFU-1157", async () => {
    resetResumePlacementEpisodeForTesting();
    // The pre-existing incoherence shape (pin ahead, no gate rows): still `announced`, no obligation keys.
    const stale = {
      ...remediationObligationTask({
        column: "todo",
        workflowIrPin: computeWorkflowIrPin(codingIr, "browser-verification").irHash,
        workflowIrPinNodeId: "browser-verification",
        workflowIrPinColumnId: "in-review",
      }),
      id: "RUFU-1157-PLAIN",
      workflowStepResults: [],
    } as TaskDetail;
    const { store, logged } = coherenceStore([stale]);
    expect(await managerFor(store).reconcilePinColumnCoherence()).toBe(1);
    expect(logged.some((entry) => entry.message.includes("pin/column incoherence"))).toBe(true);
    expect(logged.some((entry) => entry.message.includes("outstanding remediation obligation"))).toBe(false);
    const row = recordRunAuditEventMock.mock.calls
      .map((call) => call[0] as { metadata?: Record<string, unknown> })
      .find((call) => call.metadata?.taskId === "RUFU-1157-PLAIN")?.metadata;
    expect(row).toMatchObject({ outcome: "announced", mismatchKind: "pin-ahead-of-column" });
    expect(row?.obligationNodeId ?? null).toBeNull();
    expect(row?.obligationGateStepId ?? null).toBeNull();
  });
});