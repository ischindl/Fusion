/*
FNXC:GateEvidenceWitness 2026-12-11-06:30 (RUFU-908, Step 5):
PLACEMENT must not advance a card past a required gate whose completion record a reopen move
DESTROYED. Two halves are pinned here:

1. `pinContradictedByGateEvidence` grows ONE narrow witness branch: a gate BEFORE the pinned node with
   no row AND the move seam's durable witness proving prior satisfaction contradicts the pin. A plain
   absence stays unchallenged (the rescue shape RUFU-300 was built for), an archived or remediation-
   archived row is answered by the row branch exactly as before, a gate that legitimately re-ran after
   the wipe is answered by its fresh row, and a witness naming a DIFFERENT gate never transfers.
2. The advanced-triage call site (D4): a witnessed contradiction is neither a silent stand-down nor a
   forward re-home. The sweep writes `status: "needs-replan"` IN PLACE under the planning lifecycle
   lock - no column move - and triage's needs-replan re-admission is the proven claimant:
   `hasAdvancedPastPlanning` gives a durable parked-for-replan status precedence over sticky execution
   stamps, so triage's intake discovery filter re-admits exactly the written shape. The claimant proof
   is a direct assertion on that predicate below, not an assumption.

Everything is in-memory: no real AI, no real worktree, no real network, no timers.
*/
import { describe, expect, it, vi } from "vitest";
import "@fusion/core"; // registers built-in traits into the shared registry
import type { Settings, Task, TaskStore, TaskDetail } from "@fusion/core";
import {
  GATE_EVIDENCE_WITNESS_METADATA_KEY,
  readGateEvidenceWitness,
} from "@fusion/core";

const { resolveWorkflowIrForTaskMock } = vi.hoisted(() => ({
  resolveWorkflowIrForTaskMock: vi.fn(),
}));
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveWorkflowIrForTask: resolveWorkflowIrForTaskMock,
}));

import { activeSessionRegistry } from "../agents/active-session-registry.js";
import { SelfHealingManager } from "../self-healing.js";
import { pinContradictedByGateEvidence } from "../workflows/resume-placement.js";
import { isTaskStillInPlanningStage } from "../execution/replan-target.js";
import { codingIr, rufu292Task } from "./fixtures/resume-placement-harness.js";

const stale = (ms: number) => new Date(Date.now() - ms).toISOString();

/** The structural witness a reopen move writes: `plan-review` completed once, then its row was erased. */
function witnessFor(gateId: string) {
  return {
    [GATE_EVIDENCE_WITNESS_METADATA_KEY]: {
      wipedAt: stale(400_000),
      movedFrom: "in-review",
      movedTo: "todo",
      moveSource: "user",
      priorSatisfied: [{ gateId, status: "passed", verdict: "APPROVE", completedAt: stale(500_000) }],
    },
  };
}

/** A gate row that authorises the position (released). */
function releasedRow(stepId: string) {
  return { workflowStepId: stepId, status: "passed", verdict: "APPROVE_WITH_NOTES", completedAt: stale(120_000) } as never;
}

describe("pinContradictedByGateEvidence - the witness branch (RUFU-908)", () => {
  it("contradicts a pin on a WITNESSED absent gate: the row was destroyed, the pin cannot be honored", () => {
    // The base fixture carries a RELEASED plan-review row; the wiped shape destroys it. This is the
    // RUFU-225 shape: no row, but the move seam proved the row existed.
    const task = rufu292Task({ workflowStepResults: [], sourceMetadata: witnessFor("plan-review") } as Partial<TaskDetail>);
    expect(pinContradictedByGateEvidence({ ir: codingIr, task, pinnedNodeId: "parse" })).toBe("plan-review");
  });

  it("stays unchallenged by a PLAIN absence - the rescue shape RUFU-300 was built for is untouched", () => {
    expect(pinContradictedByGateEvidence({ ir: codingIr, task: rufu292Task(), pinnedNodeId: "parse" })).toBeUndefined();
  });

  it("never transfers a witness across gates: a witness naming a gate AFTER the pin does not contradict it", () => {
    // `code-review` sits after `parse` in the forward order, so the loop never reaches it - and even a
    // witness naming an id the loop did visit-but-not-as-gate never fires. The branch reads the SAME
    // gate id the absence check names; there is no cross-gate inference.
    const task = rufu292Task({ workflowStepResults: [], sourceMetadata: witnessFor("code-review") } as Partial<TaskDetail>);
    expect(pinContradictedByGateEvidence({ ir: codingIr, task, pinnedNodeId: "parse" })).toBeUndefined();
  });

  it("defers to a FRESH row when the gate legitimately re-ran after the wipe", () => {
    // The witness is history; the latest row is the truth. A released re-run authorises the pin, and
    // the predicate must not answer "contradicted" off a stale witness.
    const task = rufu292Task({
      sourceMetadata: witnessFor("plan-review") as Partial<TaskDetail>["sourceMetadata"],
      workflowStepResults: [releasedRow("plan-review")],
    } as Partial<TaskDetail>);
    expect(pinContradictedByGateEvidence({ ir: codingIr, task, pinnedNodeId: "parse" })).toBeUndefined();
  });

  it("answers a remediation-archived row through the ROW branch, identically with and without the witness", () => {
    const archived = {
      workflowStepId: "plan-review",
      status: "passed",
      verdict: "APPROVE",
      completedAt: stale(120_000),
      remediationArchivedAt: stale(60_000),
    } as never;
    const without = rufu292Task({ workflowStepResults: [archived] } as Partial<TaskDetail>);
    const withWitness = rufu292Task({
      sourceMetadata: witnessFor("plan-review") as Partial<TaskDetail>["sourceMetadata"],
      workflowStepResults: [archived],
    } as Partial<TaskDetail>);
    // FN-295's class is owned by the restore sweep, never by this branch: the witness changes NOTHING.
    expect(pinContradictedByGateEvidence({ ir: codingIr, task: withWitness, pinnedNodeId: "parse" }))
      .toBe(pinContradictedByGateEvidence({ ir: codingIr, task: without, pinnedNodeId: "parse" }));
  });

  it("degrades a malformed witness to no witness, so a hand-edited payload cannot manufacture a contradiction", () => {
    const task = rufu292Task({
      workflowStepResults: [],
      sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: { wipedAt: 42, priorSatisfied: "nope" } },
    } as Partial<TaskDetail>);
    expect(readGateEvidenceWitness(task)).toBeUndefined();
    expect(pinContradictedByGateEvidence({ ir: codingIr, task, pinnedNodeId: "parse" })).toBeUndefined();
  });

  it("reads key presence only: the witness verdict text is never the deciding input", () => {
    // A witness whose prior-satisfied entries carry no verdict field still contradicts - the branch
    // never reads verdict prose, only the gate id and the fixed status enum inside the captured entry.
    const task = rufu292Task({
      workflowStepResults: [],
      sourceMetadata: {
        [GATE_EVIDENCE_WITNESS_METADATA_KEY]: {
          wipedAt: stale(400_000),
          movedFrom: "in-review",
          movedTo: "todo",
          moveSource: "engine",
          priorSatisfied: [{ gateId: "plan-review", status: "passed", completedAt: stale(500_000) }],
        },
      },
    } as Partial<TaskDetail>);
    expect(pinContradictedByGateEvidence({ ir: codingIr, task, pinnedNodeId: "parse" })).toBe("plan-review");
  });
});

/* ── The advanced-triage D4 branch ─────────────────────────────────────────────── */

function triageStore(task: Task) {
  const rows = new Map([[task.id, task]]);
  const logged: string[] = [];
  const patches: Array<Partial<Task>> = [];
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false }) as Settings),
    listTasks: vi.fn(async () => [...rows.values()]),
    getTask: vi.fn(async (id: string) => rows.get(id)),
    moveTaskIf: vi.fn(async (
      id: string,
      column: Task["column"],
      predicate: (live: Task) => boolean | Promise<boolean>,
    ) => {
      const current = rows.get(id)!;
      if (!await predicate(current)) return { task: current, moved: false };
      const moved = { ...current, column } as Task;
      rows.set(id, moved);
      return { task: moved, moved: true };
    }),
    updateTaskAtomic: vi.fn(async (id: string, reduce: (live: Task) => Partial<Task> | null) => {
      const current = rows.get(id)!;
      const patch = reduce(current);
      if (patch) Object.assign(current, patch);
      return current;
    }),
    withPlanningLifecycleLock: vi.fn(async (_id: string, callback: () => Promise<unknown>) => callback()),
    logEntry: vi.fn(async (_id: string, message: string) => { logged.push(message); }),
    getRootDir: vi.fn(() => "witness-project"),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded.
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as unknown as TaskStore;
  return { store, logged, rows, patches };
}

function strandedPinTask(over: Partial<Task> = {}): Task {
  return {
    ...rufu292Task(),
    id: "RUFU-908-WITNESSED",
    column: "todo",
    status: null,
    paused: false,
    error: undefined,
    worktree: "/worktrees/rufu-908-witnessed",
    workflowIrPinNodeId: "parse",
    workflowIrPinColumnId: "in-progress",
    ...over,
  } as unknown as Task;
}

describe("advanced-triage D4 - a witnessed contradiction replans in place, never re-homes forward", () => {
  it("writes needs-replan in place with a bounded, class-named announcement and never moves the card", async () => {
    activeSessionRegistry.clear();
    const task = strandedPinTask({ workflowStepResults: [], sourceMetadata: witnessFor("plan-review") });
    const { store, logged, rows } = triageStore(task);
    resolveWorkflowIrForTaskMock.mockResolvedValue(codingIr);
    const manager = new SelfHealingManager(store, { rootDir: "/repo", getExecutingTaskIds: () => new Set<string>() });

    expect(await manager.recoverAdvancedTriageTasks()).toBe(0);
    // The card NEVER leaves the planning lane: no forward re-home past the destroyed gate.
    expect(store.moveTaskIf).not.toHaveBeenCalled();
    expect(rows.get(task.id)!.column).toBe("todo");
    // The replan signal landed in place, under the planning lifecycle lock.
    expect(rows.get(task.id)!.status).toBe("needs-replan");
    expect(store.withPlanningLifecycleLock).toHaveBeenCalled();
    // One announcement naming the class, the owning gate, and the claimant - never the "stood down"
    // sentence and never a claim that the gate never ran.
    const replanLines = logged.filter((line) => line.includes("advanced-triage recovery signalled a replan"));
    expect(replanLines).toHaveLength(1);
    expect(replanLines[0]).toContain("evidence-wiped");
    expect(replanLines[0]).toContain("plan-review");
    expect(replanLines[0]).toContain("needs-replan");
    expect(replanLines[0]).toContain("triage's needs-replan re-admission owns the replan");
    expect(logged.some((line) => line.includes("stood down"))).toBe(false);

    // The same card announced twice in one episode yields ONE line: the status write removes the card
    // from candidacy AND the signature map would bound it even if it stayed eligible.
    await manager.recoverAdvancedTriageTasks();
    expect(logged.filter((line) => line.includes("advanced-triage recovery signalled a replan"))).toHaveLength(1);
    manager.stop?.();
  });

  it("proves the claimant: the written shape is re-admitted by triage's planning-stage discovery predicate", () => {
    // D4's claimant is not assumed. `hasAdvancedPastPlanning` (which `isTaskStillInPlanningStage`
    // inverts) gives a durable parked-for-replan status precedence over sticky execution stamps, so
    // triage's intake discovery filter (intake column AND isTaskStillInPlanningStage) re-admits
    // exactly the shape the sweep just wrote - even though the card carries a worktree.
    const written = strandedPinTask({ sourceMetadata: witnessFor("plan-review") });
    written.status = "needs-replan";
    expect(isTaskStillInPlanningStage(written)).toBe(true);
  });

  it("re-homes an un-witnessed card byte-identically: absence alone is never a contradiction", async () => {
    activeSessionRegistry.clear();
    const task = strandedPinTask();
    const { store, logged, rows } = triageStore(task);
    resolveWorkflowIrForTaskMock.mockResolvedValue(codingIr);
    const manager = new SelfHealingManager(store, { rootDir: "/repo", getExecutingTaskIds: () => new Set<string>() });

    expect(await manager.recoverAdvancedTriageTasks()).toBe(1);
    expect(rows.get(task.id)!.column).toBe("in-progress");
    expect(rows.get(task.id)!.status).toBeNull();
    expect(logged.some((line) => line.includes("signalled a replan"))).toBe(false);
    manager.stop?.();
  });

  it("re-homes a card whose witness proves the gate never actually completed (different-gate witness)", async () => {
    activeSessionRegistry.clear();
    const task = strandedPinTask({ workflowStepResults: [], sourceMetadata: witnessFor("code-review") });
    const { store, logged, rows } = triageStore(task);
    resolveWorkflowIrForTaskMock.mockResolvedValue(codingIr);
    const manager = new SelfHealingManager(store, { rootDir: "/repo", getExecutingTaskIds: () => new Set<string>() });

    // The witness names a gate the pin never claimed to have passed; the pin is unchallenged and the
    // card moves exactly as an un-witnessed card does.
    expect(await manager.recoverAdvancedTriageTasks()).toBe(1);
    expect(rows.get(task.id)!.column).toBe("in-progress");
    expect(logged.some((line) => line.includes("signalled a replan"))).toBe(false);
    manager.stop?.();
  });

  it("keeps a positive-evidence stand-down byte-identical (no witness, refused row)", async () => {
    activeSessionRegistry.clear();
    const refused = { workflowStepId: "plan-review", status: "failed", completedAt: stale(60_000) } as never;
    const task = strandedPinTask({ workflowStepResults: [refused] });
    const { store, logged, rows } = triageStore(task);
    resolveWorkflowIrForTaskMock.mockResolvedValue(codingIr);
    const manager = new SelfHealingManager(store, { rootDir: "/repo", getExecutingTaskIds: () => new Set<string>() });

    expect(await manager.recoverAdvancedTriageTasks()).toBe(0);
    expect(store.moveTaskIf).not.toHaveBeenCalled();
    expect(rows.get(task.id)!.status).toBeNull();
    const standDown = logged.filter((line) => line.includes("advanced-triage recovery stood down"));
    expect(standDown).toHaveLength(1);
    expect(standDown[0]).toContain("plan-review");
    expect(logged.some((line) => line.includes("signalled a replan"))).toBe(false);
    manager.stop?.();
  });
});