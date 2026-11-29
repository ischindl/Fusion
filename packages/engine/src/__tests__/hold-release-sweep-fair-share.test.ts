/*
FNXC:HoldReleaseFairShare 2026-11-29-22:30 (release-sweep fairness):
A pass that defers a card must reach it on a later pass, and the release sweep's two deferred front streams
(armed continuation-backed cards, and the non-armed fairness queue) must therefore SHARE each pass's reach
instead of one sitting strictly ahead of the other.

Measured need (RunFusion proj_9326d74a133b421a, one day): `task:hold-release-starved` fired 4 970 times with
`unevaluatedCount` 1 025 → 1 028 and `oldestDeferredAgeMs` 12 079 190 876 (~140 days), while the board
reported `moves/30m=0` and `live_exec=0` with cards sitting in a hold lane on a scheduled `retry_after`.
RUFU-1067 is the named example: stallCount 1 → 2 between 16:56Z and 18:00Z while unevaluatedCount moved
1 025 → 1 028. `docs/architecture.md` already described the mechanism — an armed front that eats the whole
budget, under which `fairness-advanced=0` — but shipped it as a REPORTED standstill. A queue that never
advances is not a fairness memory, so the armed partition no longer precedes the queue's head window; the
two are woven one slot apiece (`weaveDeferredFronts` in `hold-release.ts`).

Every case here changes only the ORDER, and the budget is never raised: `budgetMs` and the per-reservation
charge are fixed, so the number of candidates a pass reaches is a measured constant (`K`) across passes and
"was this card reached?" is arithmetic rather than a race. No real timers: the clock advances only inside
the scheduler-injected `reserveSlot`.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { PLAN_REVIEW_GROUP_ID } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:fair-share-wf";
const PROJECT_ID = "proj-fair-share-test";

/**
 * Armed continuation-backed cards. The population deliberately EXCEEDS one pass's reach: that is the
 * precondition the field board had, and the precondition the pin needs — while the armed stream is bigger
 * than `budgetMs / RESERVE_CHARGE_MS`, the strict armed-first precedence spent every evaluation slot inside
 * the armed stream and the fairness queue advanced by nothing.
 */
const ARMED_IDS = Array.from({ length: 12 }, (_unused, index) => `A-${String(index).padStart(3, "0")}`);
/** Non-armed hold-lane cards, older than every armed card so plain arrival order would prefer them. */
const PLAIN_COUNT = 12;
const plainId = (index: number): string => `C-${String(index).padStart(3, "0")}`;
const PLAIN_IDS = Array.from({ length: PLAIN_COUNT }, (_unused, index) => plainId(index));

/** One reservation costs more than half the pass budget, so a pass reaches exactly K = 2 candidates. */
const RESERVE_CHARGE_MS = 10;
const BUDGET_MS = 20;
/** A realistic epoch so `oldestDeferredAgeMs` measures a card's age instead of going negative. */
const CLOCK_START = Date.parse("2026-03-01T00:00:00.000Z");

function card(id: string, createdAt: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "",
    column: "todo",
    status: null,
    projectId: PROJECT_ID,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt,
    updatedAt: createdAt,
    columnMovedAt: createdAt,
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
    ...over,
  } as Task;
}

function ir(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    name: "Fair share sweep",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      {
        id: PLAN_REVIEW_GROUP_ID,
        name: "Plan Review",
        kind: "optional-group",
        column: "todo",
        config: { defaultOn: false, template: { nodes: [], edges: [] } },
      },
      { id: "execute", kind: "prompt", column: "in-progress", config: { prompt: "execute" } },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [],
    artifacts: [],
  } as unknown as WorkflowIr;
}

/** The passing Plan Review verdict that arms a card. */
const SATISFIED_REVIEW = [{
  workflowStepId: PLAN_REVIEW_GROUP_ID,
  workflowStepName: "Plan Review",
  status: "passed" as const,
  completedAt: "2026-01-05T00:00:00.000Z",
}];

function board(): Task[] {
  // Plain cards are OLDER: queue order alone would evaluate them first, so any of them reaching the front
  // is evidence the queue advanced rather than that it happened to sort early.
  const plain = PLAIN_IDS.map((id) => card(id, "2026-01-01T00:00:00.000Z"));
  const armed = ARMED_IDS.map((id, index) => card(id, `2026-02-${String((index % 26) + 1).padStart(2, "0")}T00:00:00.000Z`, {
    approvedPlanFingerprint: `fp-${id}`,
    enabledWorkflowSteps: [PLAN_REVIEW_GROUP_ID],
    workflowStepResults: SATISFIED_REVIEW,
  }));
  return [...plain, ...armed];
}

function storeFor(tasks: Task[]): TaskStore {
  const selection = { workflowId: WF, stepIds: [] };
  return {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => ({ maxConcurrent: 10 })),
    listTasks: vi.fn(async () => tasks),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const current = tasks.find((candidate) => candidate.id === id)!;
      current.column = column;
      return { task: current, moved: true };
    }),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => true),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const current = tasks.find((candidate) => candidate.id === id);
      if (!current) return null;
      if (patch.sourceMetadataPatch) {
        current.sourceMetadata = {
          ...(current.sourceMetadata ?? {}),
          ...(patch.sourceMetadataPatch as Record<string, unknown>),
        };
      }
      return current;
    }),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: ir() })),
    listActiveTaskContinuationTaskIds: vi.fn(async () => new Set(ARMED_IDS)),
  } as unknown as TaskStore;
}

/**
 * Every candidate is refused admission, so nothing releases and the board never drains: `result.held`,
 * appended in evaluation order, IS the order the sweep walked, and the pass's reach K is fixed by
 * `budgetMs / RESERVE_CHARGE_MS` for every pass.
 */
function sweepDeps(clock: { t: number }) {
  return {
    now: () => clock.t,
    budgetMs: BUDGET_MS,
    reserveSlot: async () => {
      clock.t += RESERVE_CHARGE_MS;
      return null;
    },
  };
}

const heldOrder = (result: { held: { taskId: string }[] }): string[] => result.held.map((entry) => entry.taskId);

describe("hold/release sweep: the two deferred front streams share each pass's reach", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "debug").mockImplementation(() => {});
  });

  it("AC1 reaches every deferred card at an unchanged budget, and the fairness queue advances every truncated pass", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };
    const deps = sweepDeps(clock);

    const first = await runHoldReleaseSweep(store, deps);
    const k = first.held.length;
    // The precondition: the pass is budget-truncated and its reach is smaller than the armed population,
    // which is exactly the shape under which the armed partition used to consume the whole pass.
    expect(first.budgetTruncated).toBe(true);
    expect(k).toBeGreaterThan(0);
    // The pin's precondition: one pass cannot even walk the armed stream, let alone reach the queue behind it.
    expect(k).toBeLessThan(ARMED_IDS.length);
    // RUFU-807 is not weakened: an armed card still leads the order.
    expect(ARMED_IDS).toContain(heldOrder(first)[0]);
    // Nothing was queued when this pass began, so this pass legitimately advances nothing.
    expect(first.fairnessAdvancedCount ?? 0).toBe(0);

    const reached = new Set<string>(heldOrder(first));
    /*
    Pass 2 is where the old order livelocked: the queue held every deferred card, the armed front held the
    whole budget, and `consume(evaluatedTaskIds)` therefore drained zero on pass 2, pass 3, and every later
    pass — the head window was re-derived identical each time and the deep entries never rose into it. The
    bound is one full round of the board plus the passes that drain it: a pass which stops truncating has
    examined every card by definition, so it ends the episode honestly rather than failing the test.
    */
    const bound = PLAIN_COUNT + ARMED_IDS.length;
    let lastPass = 1;
    let previousPassAdvanced = false;
    for (let pass = 2; pass <= bound; pass += 1) {
      const result = await runHoldReleaseSweep(store, deps);
      lastPass = pass;
      for (const id of heldOrder(result)) reached.add(id);
      if (!result.budgetTruncated) break;
      // THE anti-standstill invariant: while cards stand in the queue, the queue may not fail to advance
      // on two consecutive truncated passes. Pre-fix it advanced by nothing on EVERY pass, forever. An
      // empty queue is a served queue, so it is not a stall and it resets the witness.
      if ((result.fairnessQueueCount ?? 0) > 0) {
        const advanced = (result.fairnessAdvancedCount ?? 0) > 0;
        expect(previousPassAdvanced || advanced).toBe(true);
        previousPassAdvanced = advanced;
      } else {
        previousPassAdvanced = true;
      }
      if (PLAIN_IDS.every((id) => reached.has(id))) break;
    }

    expect([...PLAIN_IDS].filter((id) => !reached.has(id))).toEqual([]);
    expect([...ARMED_IDS].filter((id) => !reached.has(id))).toEqual([]);
    expect(lastPass).toBeLessThanOrEqual(bound);
  });

  it("AC2 still reports the deferred population honestly on the pass result and the starvation row", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };
    const deps = sweepDeps(clock);

    const first = await runHoldReleaseSweep(store, deps);
    const totalCandidates = tasks.length;
    // Every card stands in the hold lane, so the evaluated ones are exactly the `held` entries and the
    // honest remainder is the rest of the evaluation order — the weave may move who is evaluated, never
    // make the count describe a different population than the one the pass deferred.
    expect(first.unevaluatedCount).toBe(totalCandidates - first.held.length);
    expect(first.unevaluatedCount! + first.held.length).toBe(totalCandidates);
    // An armed card sits behind the break, so the pass names the starved class and reports its age.
    expect(first.starvedArmedCount).toBeGreaterThan(0);
    expect(first.oldestDeferredAgeMs).toBeGreaterThan(0);

    const second = await runHoldReleaseSweep(store, deps);
    expect(second.budgetTruncated).toBe(true);
    expect(second.unevaluatedCount).toBe(totalCandidates - second.held.length);

    // The audit row carries the same pass-scope number the result reports, not a second opinion.
    await vi.waitFor(() => expect(starvedRows(store).length).toBeGreaterThan(0), { timeout: 2_000 });
    const row = starvedRows(store)[0]!;
    expect((row.metadata as Record<string, unknown>).unevaluatedCount).toBe(first.unevaluatedCount);
  });

  /*
  FNXC:HoldReleaseFairShare 2026-11-29-22:30 (release-sweep fairness, AC3 — the one-candidate pass):
  The strongest shape of the same defect: a pass whose reach is a SINGLE candidate. Weaving alone does not
  close it (an armed card would still take that one slot on every pass); the leading stream has to
  alternate, which is the per-pass cursor `weaveDeferredFronts` documents. Under the old order the armed
  partition walked one card per pass and the queue behind it never moved at all.
  */
  it("AC3 advances the queue even when a pass can afford exactly one candidate", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };
    const deps = {
      now: () => clock.t,
      budgetMs: RESERVE_CHARGE_MS,
      reserveSlot: async () => {
        clock.t += RESERVE_CHARGE_MS;
        return null;
      },
    };

    let previousPassAdvanced = false;
    const first = await runHoldReleaseSweep(store, deps);
    expect(first.held).toHaveLength(1);
    expect(ARMED_IDS).toContain(heldOrder(first)[0]);

    const reached = new Set<string>(heldOrder(first));
    const bound = PLAIN_COUNT + ARMED_IDS.length;
    for (let pass = 2; pass <= bound; pass += 1) {
      const result = await runHoldReleaseSweep(store, deps);
      for (const id of heldOrder(result)) reached.add(id);
      if (!result.budgetTruncated) break;
      if ((result.fairnessQueueCount ?? 0) > 0) {
        const advanced = (result.fairnessAdvancedCount ?? 0) > 0;
        expect(previousPassAdvanced || advanced).toBe(true);
        previousPassAdvanced = advanced;
      } else {
        previousPassAdvanced = true;
      }
      if (PLAIN_IDS.every((id) => reached.has(id))) break;
    }

    expect([...PLAIN_IDS].filter((id) => !reached.has(id))).toEqual([]);
  });
});

function starvedRows(store: TaskStore): { metadata: unknown; taskId: string | null }[] {
  const calls = (store as unknown as { recordRunAuditEvent: ReturnType<typeof vi.fn> }).recordRunAuditEvent.mock.calls;
  return calls
    .map((call) => call[0] as { mutationType: string; metadata: unknown; taskId: string | null })
    .filter((row) => row.mutationType === "task:hold-release-starved");
}
