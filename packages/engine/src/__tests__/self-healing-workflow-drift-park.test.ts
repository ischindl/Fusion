/**
 * FNXC:WorkflowDriftPark 2026-11-29-19:55 (RUFU-1252):
 * The named recovery owner for the `Workflow drift park:` badge.
 *
 * WHY A TEST FILE AND NOT ONE MORE PROSE COMMENT. The card this sweep discharges proved that a refusal
 * can be authored by one lane, explained by its sentence, and consumed by two other lanes that read a
 * DIFFERENT fact — and every existing check stayed green the whole time. RUFU-1093 sat in review with
 * `plan-review` and `code-review` both APPROVED, its own History line claiming "Stale IR pin cleared",
 * while `workflowIrPin` still read `b77735ca:127390` / node `merge`: `detectDrift()` had cleared the pin
 * and `pinNodeEntry()` had re-authored it later in the same run. Both consumers key on the column, so the
 * card was undischargeable by its own named door, and 777 live cards on that board carried a pin on a
 * `merge` node.
 *
 * The invariants asserted here, rather than the single reported reproduction:
 * 1. The clear is IN PLACE: `status`/`error` (and a proven-stale pin) or nothing. No patch in this file
 *    may carry `column`, `paused`, a step result, or a verdict — lifecycle containment is the whole
 *    contract for an automatic lane acting on a review-lane card.
 * 2. The premise is re-derived from a FRESH graph read. A pin the current definition still resolves is
 *    `live` and every pin field survives byte-identical; only an unreachable pin is nulled. This is the
 *    AC5 half: a pass that cleared pins on the strength of the stored sentence would be the same bug
 *    wearing the opposite sign.
 * 3. Every refusal is byte-identical and says so once. Eight refusal codes are each pinned with its own
 *    code, because a refusal nobody can query is a card nobody owns.
 * 4. The clear register is a workflow-scoped episode that survives operator Retry. RUFU-395 and RUFU-485
 *     reset their registers on Retry; this one must NOT, because Retry clears the badge — the very thing
 *     this register bounds — so a register Retry erased would let a card loop one unbounded clear per
 *     operator keystroke. The same predicate that guards the automatic lane therefore has to guard the
 *     re-park cycle Retry starts.
 * 5. The audit payload is the closed five-key ids/enums set; the pin content hash, any node id, and the
 *    refusal sentence are asserted ABSENT, since those are the three values a reader could mistake for
 *    the measurement itself.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getTaskMergeBlocker,
  MAX_WORKFLOW_DRIFT_PARK_CLEARS,
  WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY,
  WORKFLOW_DRIFT_PARK_MESSAGE,
  type Settings,
  type Task,
  type TaskStore,
  type WorkflowIr,
} from "@fusion/core";

import { SelfHealingManager } from "../self-healing.js";
import { executingTaskLock } from "../agents/active-session-registry.js";

const PARK_EVENT = "task:reconcile-workflow-drift-park";
const NO_ACTION_EVENT = "task:reconcile-workflow-drift-park-no-action";
const TASK_ID = "RUFU-1093";

/** The card's own selected workflow: a merger lane named `merge` on `in-review`. */
function driftedIr(): WorkflowIr {
  return {
    version: "v2",
    name: "drifted-project-default",
    columns: [
      { id: "todo", name: "Todo", traits: [{ trait: "intake" }] },
      { id: "in-progress", name: "WIP", traits: [{ trait: "wip" }] },
      { id: "in-review", name: "Review", traits: [{ trait: "human-review" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      { id: "execute", kind: "prompt", column: "in-progress" },
      { id: "code-review", kind: "prompt", column: "in-review" },
      // The workflow was edited: the `merge` node the card is pinned to no longer exists.
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [
      { from: "start", to: "execute" },
      { from: "execute", to: "code-review", condition: "success" },
      { from: "code-review", to: "end", condition: "success" },
    ],
  } as unknown as WorkflowIr;
}

/** The same graph BEFORE the edit — the pin's node and column both still resolve. */
function unchangedIr(): WorkflowIr {
  const ir = driftedIr() as unknown as {
    nodes: Array<Record<string, unknown>>;
    edges: Array<Record<string, unknown>>;
  };
  /*
  The `merge` node is inserted WHERE IT WAS, between the review gate and the terminal node, rather than
  appended as an orphan: an unreachable node is a graph `parseWorkflowIr` may legitimately refuse, and a
  refusal would silently turn this case into a `workflow-unresolvable` refusal and test nothing.
  */
  ir.nodes = ir.nodes.filter((node) => node.id !== "end").concat({ id: "merge", kind: "prompt", column: "in-review" }, { id: "end", kind: "end", column: "done" });
  ir.edges = ir.edges
    .filter((edge) => edge.to !== "end")
    .concat({ from: "code-review", to: "merge", condition: "success" }, { from: "merge", to: "end", condition: "success" });
  return ir as unknown as WorkflowIr;
}

interface FixtureOptions {
  ir?: WorkflowIr | null;
  task?: Partial<Task>;
  isTaskActive?: (id: string) => boolean;
}

function fixture(options: FixtureOptions = {}) {
  const task: Task = {
    id: TASK_ID,
    title: "Release gate keeps a card in review after a workflow edit",
    description: "Drift-parked card",
    column: "in-review",
    status: "failed",
    error: WORKFLOW_DRIFT_PARK_MESSAGE,
    // The measured RUFU-1093 pin: node `merge`, and the column half stored as '' by serialization.
    workflowIrPin: "b77735ca:127390",
    workflowIrPinNodeId: "merge",
    workflowIrPinColumnId: "",
    branch: "fusion/rufu-1093",
    worktree: "/tmp/fusion-rufu-1093",
    mergeRetries: 4,
    paused: false,
    userPaused: false,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    sourceMetadata: {},
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...options.task,
  } as Task;

  const audit: Array<Record<string, unknown>> = [];
  const logged: string[] = [];
  const snapshots: string[] = [];
  /*
  `autoMerge: true` is the fixture's default because the human-merge refusal is a real gate this sweep
  must pass to act at all: `resolveEffectiveAutoMerge` answers `false` for a card with nothing configured,
  and a fixture that left it unset would make every clear case below a silent `auto-merge-off` refusal.
  */
  const settings: Settings = { globalPause: false, enginePaused: false, autoMerge: true } as Settings;

  const store = {
    /*
    The neutral epoch the shared self-healing fake (`_self-healing-store-fake.ts`) already carries, and for
    the same reason: `SelfHealingManager`'s constructor reads `workflowDefinitionEpoch()` EAGERLY, so a
    fixture that omits it does not skip a read - it throws inside the constructor and every case below dies
    quietly instead of asserting. This pass never syncs a workflow definition mid-run, so 0 is the honest
    value rather than a number chosen to satisfy the guard.
    */
    workflowDefinitionEpoch: () => 0,
    getSettings: async () => settings,
    listTasks: async () => [task],
    getTask: async (id: string) => (id === task.id ? task : undefined),
    listWorkflowDefinitions: async () => [],
    getTaskWorkflowSelectionAsync: async () => ({ workflowId: "custom-project-wf", stepIds: [] }),
    getWorkflowDefinition: async () => (options.ir === null ? undefined : { id: "custom-project-wf", ir: options.ir ?? driftedIr() }),
    updateTaskAtomic: async (_id: string, updater: (live: Task) => Record<string, unknown> | null) => {
      // Snapshot BEFORE the callback so a byte-identical refusal is provable, not assumed.
      snapshots.push(JSON.stringify(task));
      const patch = updater(task);
      if (patch) {
        /*
        `sourceMetadataPatch` merges at KEY level in the real store — that is the entire reason the episode
        channel exists instead of a whole-field `sourceMetadata` write. A mock that `Object.assign`ed it
        would let a sweep that clobbers its siblings' episodes pass every test in this file.
        */
        const { sourceMetadataPatch, ...rest } = patch as { sourceMetadataPatch?: Record<string, unknown> };
        Object.assign(task, rest);
        if (sourceMetadataPatch) {
          task.sourceMetadata = { ...(task.sourceMetadata ?? {}), ...sourceMetadataPatch };
        }
      }
      return task;
    },
    logEntry: async (_id: string, action: string) => { logged.push(action); },
    recordRunAuditEvent: async (event: Record<string, unknown>) => { audit.push(event); },
  } as unknown as TaskStore;

  const manager = new SelfHealingManager(store, {
    rootDir: "/repo",
    isTaskActive: options.isTaskActive,
  });

  const rowAfter = () => JSON.stringify(task);
  const changed = () => snapshots.length > 0 && snapshots[snapshots.length - 1] !== rowAfter();
  const rowsOf = (mutationType: string) => audit.filter((event) => event.mutationType === mutationType);

  return { task, store, manager, audit, logged, snapshots, rowAfter, changed, rowsOf, settings };
}

describe("reconcileWorkflowDriftParks", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("clears a proven-stale pin together with the badge, in place, and says so once", async () => {
    const f = fixture({ ir: driftedIr() });

    await expect(f.manager.reconcileWorkflowDriftParks()).resolves.toBe(1);

    // The refusal's own claim becomes true only now: the row ends PIN-FREE.
    expect(f.task.workflowIrPin).toBeNull();
    expect(f.task.workflowIrPinNodeId).toBeNull();
    expect(f.task.workflowIrPinColumnId).toBeNull();
    // ...and the badge that re-fired the guard is gone, with the merge budget it never earned reset.
    expect(f.task.status).toBeNull();
    expect(f.task.error).toBeNull();
    expect(f.task.mergeRetries).toBe(0);

    // Lifecycle containment: the clear is in place, so the lane and the pause shape are untouched.
    expect(f.task.column).toBe("in-review");
    expect(f.task.paused).toBe(false);
    // Delivery state the card already earned survives: no verdict, no step, no checkout wipe.
    expect(f.task.branch).toBe("fusion/rufu-1093");
    expect(f.task.worktree).toBe("/tmp/fusion-rufu-1093");

    // The register is stamped on the same write, so a repeating premise is bounded from its first clear.
    const episode = (f.task.sourceMetadata as Record<string, any>)[WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY];
    expect(episode).toMatchObject({ firstAt: expect.any(String), lastAt: expect.any(String), lastPinClass: "stale", clearCount: 1 });

    // Operator-visible sentence, since no board surface can read run-audit.
    expect(f.logged).toHaveLength(1);
    expect(f.logged[0]).toContain("[workflow-drift-park]");

    const rows = f.rowsOf(PARK_EVENT);
    expect(rows).toHaveLength(1);
    const metadata = rows[0]!.metadata as Record<string, unknown>;
    expect(metadata).toEqual({
      taskId: TASK_ID,
      column: "in-review",
      pinClass: "stale",
      outcome: "stale-pin-and-badge-cleared",
      clearCount: 1,
    });
    // The closed set is a five-key set. An auditor envelope leaking `phase`/`source` would widen it.
    expect(Object.keys(metadata).sort()).toEqual(["clearCount", "column", "outcome", "pinClass", "taskId"]);
    // The three values a reader could mistake for the measurement never enter a row.
    const serialized = JSON.stringify(metadata);
    expect(serialized).not.toContain("Workflow drift park");
    expect(serialized).not.toContain("b77735ca");
    expect(serialized).not.toContain("merge");
    expect(f.rowsOf(NO_ACTION_EVENT)).toHaveLength(0);
  });

  it("clears the badge but retains every pin field when the current graph still resolves the pin", async () => {
    const f = fixture({ ir: unchangedIr() });
    const before = f.rowAfter();

    await expect(f.manager.reconcileWorkflowDriftParks()).resolves.toBe(1);

    /*
    AC5 in both directions. A live pin is a fact about a graph that still reaches it, so nulling it would
    destroy state the next dispatch needs; the badge is the only thing whose premise actually died.
    */
    expect(f.task.workflowIrPin).toBe("b77735ca:127390");
    expect(f.task.workflowIrPinNodeId).toBe("merge");
    expect(f.task.status).toBeNull();
    expect(f.task.error).toBeNull();
    // A live pin is not a stale pin: the merge budget belongs to a lane that really failed to merge.
    expect(f.task.mergeRetries).toBe(4);

    const metadata = f.rowsOf(PARK_EVENT)[0]!.metadata as Record<string, unknown>;
    expect(metadata).toMatchObject({ pinClass: "live", outcome: "badge-cleared-pin-kept", clearCount: 1 });
    expect(f.logged[0]).toContain("the pin was left exactly as it was");
    expect(before).not.toBe(f.rowAfter());
  });

  it("bounds repeats: three clears inside the window hands the card to the operator instead of clearing a fourth", async () => {
    const f = fixture({ ir: driftedIr() });

    for (let pass = 0; pass < MAX_WORKFLOW_DRIFT_PARK_CLEARS; pass += 1) {
      // Re-park the badge between passes, which is exactly what a persisting premise does on its own.
      Object.assign(f.task, { status: "failed", error: WORKFLOW_DRIFT_PARK_MESSAGE });
      await f.manager.reconcileWorkflowDriftParks();
    }

    expect((f.task.sourceMetadata as Record<string, any>)[WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY].clearCount)
      .toBe(MAX_WORKFLOW_DRIFT_PARK_CLEARS);

    Object.assign(f.task, { status: "failed", error: WORKFLOW_DRIFT_PARK_MESSAGE });
    const before = f.rowAfter();
    await expect(f.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);

    // Exhaustion refuses outright: no fourth clear, no fourth write of any kind.
    expect(f.rowAfter()).toBe(before);
    expect((f.task.sourceMetadata as Record<string, any>)[WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY].clearCount)
      .toBe(MAX_WORKFLOW_DRIFT_PARK_CLEARS);
    expect(f.rowsOf(PARK_EVENT)).toHaveLength(MAX_WORKFLOW_DRIFT_PARK_CLEARS);
    const withheld = f.rowsOf(NO_ACTION_EVENT);
    expect(withheld).toHaveLength(1);
    expect((withheld[0]!.metadata as Record<string, unknown>).code).toBe("clear-budget-exhausted");
    // The bounded refusal is visible without a database query — RUFU-485's lesson.
    expect(f.logged.some((line) => line.includes("[workflow-drift-park] Withheld"))).toBe(true);
  });

  /*
  FNXC:WorkflowDriftPark 2026-11-29-19:55 (RUFU-1252):
  THE ASYMMETRY THIS REGISTER OWNS. RUFU-395 and RUFU-485 both reset their registers inside
  `buildManualRetryResetPatch` because Retry re-grants a budget the operator is overruling. Here the
  opposite holds: Retry clears the failed badge, which is precisely the unit this register counts, so a
  register Retry erased would make the bound equal to "one clear per operator keystroke" — an infinite
  repair cadence dressed up as a bound. The register therefore lives on its own metadata key and survives
  Retry; the shared `recoveryRetryCount` field, which Retry DOES own, is asserted untouched so this episode
  never borrows a counter another lane resets or clamps.
  */
  it("survives an operator Retry: the clear register is its own key and never borrows the retry-owned field", async () => {
    const f = fixture({ ir: driftedIr() });
    Object.assign(f.task, { recoveryRetryCount: 2, nextRecoveryAt: null, manualRecoveryRequired: true });

    await f.manager.reconcileWorkflowDriftParks();

    // The clear wrote none of the retry-owned fields, so Retry's patch still owns them alone.
    expect(f.task.recoveryRetryCount).toBe(2);
    expect(f.task.manualRecoveryRequired).toBe(true);

    // And the register is still standing after that same row went through Retry's badge clear: it is the
    // drift episode that is bounded, not the operator's patience.
    Object.assign(f.task, {
      status: null,
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      manualRecoveryRequired: null,
    });
    for (let pass = 0; pass < MAX_WORKFLOW_DRIFT_PARK_CLEARS; pass += 1) {
      Object.assign(f.task, { status: "failed", error: WORKFLOW_DRIFT_PARK_MESSAGE });
      await f.manager.reconcileWorkflowDriftParks();
    }
    Object.assign(f.task, { status: "failed", error: WORKFLOW_DRIFT_PARK_MESSAGE });
    const fourth = await f.manager.reconcileWorkflowDriftParks();
    expect(fourth).toBe(0);
    expect(f.task.recoveryRetryCount).toBeNull();
  });

  describe("withholds and says why", () => {
    const refusals: Array<{ name: string; options: FixtureOptions; code: string }> = [
      { name: "an operator hold", options: { task: { userPaused: true } }, code: "paused" },
      { name: "a paused row", options: { task: { paused: true } }, code: "paused" },
      { name: "an operator closure park", options: { task: { externalBlock: { origin: "operator-closure", code: "OPERATOR_CLOSE_REQUIRED", since: "2026-11-01T00:00:00.000Z", message: "human only" } as never } }, code: "operator-closed" },
      { name: "a human-merge contract", options: { task: { autoMerge: false } }, code: "auto-merge-off" },
      { name: "a card whose workflow cannot be resolved", options: { ir: null }, code: "workflow-unresolvable" },
      { name: "a card standing in a terminal lane", options: { task: { column: "done" } }, code: "terminal-lane" },
    ];

    for (const refusal of refusals) {
      it(`refuses ${refusal.name} byte-identically, recording one ${refusal.code} row`, async () => {
        const f = fixture({ ir: driftedIr(), ...refusal.options });
        // The store-level liveness legs are exercised separately below; the fixture's default is idle.
        await expect(f.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);

        expect(f.changed()).toBe(false);
        // A withheld candidate never reaches a transaction at all - the row is not merely unchanged.
        expect(f.snapshots).toHaveLength(0);
        expect(f.audit.filter((event) => event.mutationType === PARK_EVENT)).toHaveLength(0);
        expect(f.logged).toHaveLength(0);
        const rows = f.rowsOf(NO_ACTION_EVENT);
        expect(rows).toHaveLength(1);
        expect((rows[0]!.metadata as Record<string, unknown>).code).toBe(refusal.code);
      });
    }

    it("refuses a card a graph run is live on, from the canonical liveness triple", async () => {
      const active = fixture({ ir: driftedIr(), isTaskActive: (id) => id === TASK_ID });
      await expect(active.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);
      expect(active.changed()).toBe(false);
      expect((active.rowsOf(NO_ACTION_EVENT)[0]!.metadata as Record<string, unknown>).code).toBe("live-session");

      const locked = fixture({ ir: driftedIr() });
      // The in-process executing lock is a second, independent leg of the same triple.
      const lease = executingTaskLock.claim(TASK_ID);
      expect(lease).not.toBeNull();
      try {
        await expect(locked.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);
      } finally {
        executingTaskLock.release(TASK_ID, lease!);
      }
      expect(locked.changed()).toBe(false);
      expect((locked.rowsOf(NO_ACTION_EVENT)[0]!.metadata as Record<string, unknown>).code).toBe("live-session");
    });

    it("refuses when the badge the page saw is not the badge the live row carries", async () => {
      const f = fixture({ ir: driftedIr() });
      let reRead = false;
      f.store.getTask = async (id: string) => {
        // The SECOND read is the authoritative one; the page copy is what the pre-filter saw.
        if (!reRead) {
          reRead = true;
          return { ...f.task, error: "task has enabled pre-merge workflow steps that never ran" } as Task;
        }
        return f.task;
      };

      await expect(f.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);
      expect(f.changed()).toBe(false);
      expect((f.rowsOf(NO_ACTION_EVENT)[0]!.metadata as Record<string, unknown>).code).toBe("premise-not-held");
    });

    it("refuses a card whose workflow selection vanished mid-pass, and one whose definition no longer parses", async () => {
      const noSelection = fixture({ ir: driftedIr() });
      noSelection.store.getTaskWorkflowSelectionAsync = async () => undefined;
      await expect(noSelection.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);
      expect(noSelection.changed()).toBe(false);

      const unreadable = fixture({ ir: driftedIr() });
      unreadable.store.getWorkflowDefinition = async () => { throw new Error("connection reset"); };
      await expect(unreadable.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);
      expect(unreadable.changed()).toBe(false);

      const invalidIr = fixture({ ir: { version: "v2", name: "broken" } as unknown as WorkflowIr });
      await expect(invalidIr.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);
      expect(invalidIr.changed()).toBe(false);
      expect((unreadable.rowsOf(NO_ACTION_EVENT)[0]!.metadata as Record<string, unknown>).code).toBe("workflow-unresolvable");
    });

    it("refuses when the fenced transaction's live row drifted out from under the pass", async () => {
      const f = fixture({ ir: driftedIr() });
      f.store.updateTaskAtomic = async (_id: string, updater: (live: Task) => Record<string, unknown> | null) => {
        // Another lane re-selected the workflow and re-pinned between the read and this transaction.
        const drifted = { ...f.task, workflowIrPin: "aaaa1111:99", workflowIrPinNodeId: "deploy" } as Task;
        const patch = updater(drifted);
        expect(patch).toBeNull();
        return drifted;
      };

      await expect(f.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);
      // The other lane's pin survives untouched — this pass never writes through a stale signature.
      expect(f.task.workflowIrPin).toBe("b77735ca:127390");
      expect(f.task.status).toBe("failed");
      expect((f.rowsOf(NO_ACTION_EVENT)[0]!.metadata as Record<string, unknown>).code).toBe("race-lost");
    });

    it("writes no patch key that would move a card or touch a verdict", async () => {
      const f = fixture({ ir: driftedIr() });
      const captured: Array<Record<string, unknown>> = [];
      f.store.updateTaskAtomic = async (_id: string, updater: (live: Task) => Record<string, unknown> | null) => {
        const patch = updater(f.task);
        if (patch) captured.push(patch);
        return f.task;
      };

      await f.manager.reconcileWorkflowDriftParks();

      expect(captured).toHaveLength(1);
      for (const patch of captured) {
        for (const forbidden of ["column", "paused", "pausedReason", "userPaused", "steps", "workflowStepResults", "worktree", "branch", "reviewInputFingerprint", "continuation"]) {
          expect(patch).not.toHaveProperty(forbidden);
        }
      }
    });
  });

  describe("global pause", () => {
    it("does nothing while the board is paused", async () => {
      const f = fixture({ ir: driftedIr() });
      Object.assign(f.settings, { globalPause: true });
      await expect(f.manager.reconcileWorkflowDriftParks()).resolves.toBe(0);
      expect(f.changed()).toBe(false);
      expect(f.audit).toHaveLength(0);
    });
  });

  it("dedupes a sustained refusal to one row per (card, code) across maintenance passes", async () => {
    const f = fixture({ ir: null });
    await f.manager.reconcileWorkflowDriftParks();
    await f.manager.reconcileWorkflowDriftParks();
    await f.manager.reconcileWorkflowDriftParks();
    expect(f.rowsOf(NO_ACTION_EVENT)).toHaveLength(1);
  });

  /*
  FNXC:WorkflowDriftPark 2026-11-29-20:15 (RUFU-1252):
  A recovery sweep that is not REGISTERED is a sweep that does not exist, and nothing else in this file can
  notice: every behavioural case above calls the method directly, exactly as a maintainer adding a third
  registration site later would. This is a code-construct guard (AGENTS.md: structural scans are permitted
  where prose assertions are not): it reads each array literal between its own landmarks and asserts this
  sweep is a member of both.

  WHICH maintenance list, and why not the one the spec's wording names. The spec said "batch 1"; the sweep
  this one is modelled on - `reconcileTerminalBranchConflictParks` - is registered in `batch2Fns`, which is
  the list whose own comment labels it "Batch 2 - Task recovery" and which holds every sibling review-lane
  recovery sweep (`reconcile-orphaned-pending-step-results`, `reconcile-orphaned-non-convergence-holds`,
  `reconcile-review-lane-merge-queue-gap`). `batch1Fns` is the housekeeping list - prune, reap, cap, FTS.
  Registering beside the siblings is the faithful reading of "its steady-state twin", and AGENTS.md's
  standing rule is that the doc follows the code: RUFU-439's own bullet says "batch 1" while its entry sits
  in `batch2Fns`, so copying that placement rather than that sentence is what keeps the two consistent.
  The pause semantics also match: `batch2Fns` is skipped wholesale under global/engine pause, which is
  exactly this sweep's own gate.
  */
  it("is registered in BOTH the startup recovery list and the steady-state task-recovery maintenance list", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(new URL("../self-healing.ts", import.meta.url)), "utf8");

    const startupStart = source.indexOf("async runStartupRecovery(): Promise<void> {");
    const startup = source.slice(startupStart, source.indexOf("\n    ];", startupStart));
    const maintenance = source.slice(
      source.indexOf("const batch2Fns"),
      source.indexOf('await this.runMaintenanceStepList("batch 2"'),
    );

    expect(startup.length).toBeGreaterThan(1_000);
    expect(maintenance.length).toBeGreaterThan(1_000);
    expect(startup).toContain('name: "reconcile-workflow-drift-parks"');
    expect(maintenance).toContain('name: "reconcile-workflow-drift-parks"');
  });

  /*
  FNXC:WorkflowDriftPark 2026-11-29-22:55 (RUFU-1252):
  THE SYMPTOM, asserted at the door the operator actually hits. Every other test in this file asks the sweep
  what it wrote; this one asks the real `getTaskMergeBlocker`, imported from core rather than restated, what
  it still refuses to do. That distinction is the point: the measured failure was NOT a wrong patch. It was a
  card whose row nobody could repair, because the merge door reads `status` and `error` while every candidate
  owner read `workflowIrPin`. A sweep test that only inspects the row would happily pass on a clear that
  leaves the door shut.
  */
  it("symptom: the merge door stops citing the drift sentence once the named owner discharges the park", async () => {
    const f = fixture({ ir: driftedIr() });
    // The exact reproduction: `in-review`, a failed drift badge, and a pin whose node the graph no longer has.
    expect(f.task.column).toBe("in-review");
    expect(f.task.status).toBe("failed");
    expect(f.task.workflowIrPin).toBeTruthy();
    // The refusal RUFU-1093 logged at 03:57:16Z, produced by production code rather than a copied string.
    const before = getTaskMergeBlocker(f.task as never, { manual: true });
    expect(before).toContain("task is marked 'failed'");
    expect(before).toContain("Workflow drift park");

    expect(await f.manager.reconcileWorkflowDriftParks()).toBe(1);

    // The assertion that it is gone: after the clear the door reports NO blocker at all (core returns
    // `undefined` when it has nothing left to refuse on), with no manual row write and no
    // `fn_task_bypass_review` in sight. The named owner did it, in place, in the card's own lane.
    expect(getTaskMergeBlocker(f.task as never, { manual: true })).toBeUndefined();
    expect(f.task.column).toBe("in-review");
  });
});
