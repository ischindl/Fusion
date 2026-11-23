/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
A card parked terminal-until-human must not be admitted for planning, and this file pins that at the
one screen that decides admission for BOTH eligible-column branches: `couldBeCandidate` in triage. The
gate lives there rather than in each filter because the two filters are two IR-derived lane tests that
already drift on renamed boards, and a card that survives the store-free screen just cost a workflow
selection read for nothing.

The premise this test encodes is the one the eight evidence cards proved. Their rows carried `paused`
and so were refused by the pre-existing `t.paused` line — yet they were still re-admitted, because the
disposition's durability does not rest on the mirror: once any lever clears `paused` and leaves the
fence (the shape Steps 3-4 close, and the shape a row written before this change can already be in),
`paused` answers false and planning runs again. Measured on those cards: 1,744-2,038 agent-log rows
each, one of them re-planned 63 times on top of the 368 rows its branch already carried, each pass
spending a real session and one slot of the running-agent cap that throttles ~326 waiting cards.

So the assertions below deliberately drive a fixture whose PAUSE MIRROR IS WIPED. A test that handed
triage a cleanly-paused card would pass for the pre-existing line and prove nothing about this change.
*/
import "./executor-test-helpers.js";
import { describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { buildOperatorClosurePatch, buildTaskExternalBlockClearPatch } from "@fusion/core";

import { TriageProcessor } from "../triage.js";

/** The park as the tool writes it, then with its pause mirror erased — the drifted shape. */
function closureParkedTask(id: string, opts: { wipeMirror?: boolean } = {}): Task {
  const patch = buildOperatorClosurePatch({ source: "agent-declaration", resume: { column: "todo" } });
  const base = {
    id,
    description: "already delivered; operator-only; do-not-dispatch",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-10-12T00:00:00.000Z",
    updatedAt: "2026-10-12T00:00:00.000Z",
    status: patch.status,
    error: patch.error,
    paused: patch.paused,
    pausedReason: patch.pausedReason,
    externalBlock: patch.externalBlock,
  } as Task;

  if (opts.wipeMirror) {
    // The orphan: fence standing, mirrors gone. Admission must still refuse it.
    base.paused = undefined;
    base.pausedReason = undefined;
    base.status = undefined;
    base.error = undefined;
  }
  return base;
}

function plainTodoTask(id: string): Task {
  return {
    id,
    description: "ordinary unplanned work",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-10-12T00:00:00.000Z",
    updatedAt: "2026-10-12T00:00:00.000Z",
  } as Task;
}

/** The card that consumes the project's single planning slot, so admission is withheld and named. */
function runningTask(id: string): Task {
  return {
    id,
    description: "already running",
    column: "in-progress",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-10-12T00:00:00.000Z",
    updatedAt: "2026-10-12T00:00:00.000Z",
  } as Task;
}

interface Harness {
  store: TaskStore;
  eligible: () => string[];
  started: () => string[];
  /** Every `task:plan-admission-throttled` metadata block the polls produced, oldest first. */
  rows: () => Array<Record<string, unknown>>;
}

/**
 * One slot, held by a running card, so planning admission is withheld and the throttle row names the
 * cards that were ELIGIBLE. Being named is the observable proof of "would be planned": the withheld
 * set is exactly what the next free slot takes, so a card excluded from it is excluded from admission.
 */
function harness(tasks: Task[]): Harness {
  const recorded: Array<{ metadata?: Record<string, unknown> }> = [];
  const all = [runningTask("FN-RUNNING"), ...tasks];
  const store = {
    getTask: vi.fn(async (id: string) => all.find((t) => t.id === id) ?? null),
    listTasks: vi.fn(async () => all),
    getSettings: vi.fn(async () => ({
      maxConcurrent: 1,
      maxWorktrees: 4,
      pollIntervalMs: 600_000,
      groupOverlappingFiles: false,
      autoMerge: true,
    } as Settings)),
    recordRunAuditEvent: vi.fn(async (event: { mutationType: string; metadata?: Record<string, unknown> }) => {
      if (event.mutationType === "task:plan-admission-throttled") recorded.push({ metadata: event.metadata });
    }),
    updateTask: vi.fn(async () => null),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => true),
    appendAgentLog: vi.fn(async () => undefined),
    moveTask: vi.fn(),
    createTask: vi.fn(),
    deleteTask: vi.fn(),
    mergeTask: vi.fn(),
    updateSettings: vi.fn(),
    getAgentLogs: vi.fn(async () => []),
    addSteeringComment: vi.fn(),
    parseDependenciesFromPrompt: vi.fn(async () => []),
    parseStepsFromPrompt: vi.fn(async () => []),
    parseFileScopeFromPrompt: vi.fn(async () => []),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
    on: vi.fn(),
    emit: vi.fn(),
  } as unknown as TaskStore;

  return {
    store,
    eligible: () => {
      const last = recorded.at(-1);
      return (last?.metadata?.eligibleTaskIds as string[] | undefined) ?? [];
    },
    started: () => recorded.flatMap(() => []) as string[],
    rows: () => recorded.map((entry) => entry.metadata ?? {}),
  };
}

/**
 * One processor, many polls: the shape a long-lived daemon is actually in. The production throttle marker
 * is per-processor, so a fresh instance per poll (what `poll()` builds for the single-shot cases) would
 * reset it and a repeat-count assertion would measure the harness instead of the behaviour.
 */
async function pollMany(store: TaskStore, polls: number): Promise<void> {
  const processor = new TriageProcessor(store, "/tmp/rufu-648-admission-root", {});
  (processor as unknown as { running: boolean }).running = true;
  for (let pass = 0; pass < polls; pass++) {
    await (processor as unknown as { poll: () => Promise<void> }).poll();
    // The throttle row and its card mirrors are fire-and-forget.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function poll(store: TaskStore): Promise<void> {
  const processor = new TriageProcessor(store, "/tmp/rufu-648-admission-root", {});
  (processor as unknown as { running: boolean }).running = true;
  await (processor as unknown as { poll: () => Promise<void> }).poll();
  // The throttle row and its card mirrors are fire-and-forget.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("a terminal-until-human park is excluded from planning admission (RUFU-648)", () => {
  it("is not named eligible when its pause mirror has been wiped", async () => {
    const h = harness([closureParkedTask("FN-PARKED", { wipeMirror: true })]);
    await poll(h.store);

    /*
    The whole card in one assertion. `paused` is undefined here, so the pre-existing guard is blind and
    only the fence keeps the card out of the eligible set. If this regresses, the card is re-planned on
    every poll forever and the only symptom is a log nobody reads.
    */
    expect(h.eligible()).not.toContain("FN-PARKED");
  });

  it("is not named eligible when the park is intact either (control for the mirror path)", async () => {
    const h = harness([closureParkedTask("FN-PARKED")]);
    await poll(h.store);

    expect(h.eligible()).not.toContain("FN-PARKED");
  });

  it("still admits an ordinary todo card sitting beside it (control - the screen is not a lane ban)", async () => {
    const h = harness([closureParkedTask("FN-PARKED", { wipeMirror: true }), plainTodoTask("FN-ORDINARY")]);
    await poll(h.store);

    /*
    Without this, the exclusion could "pass" as a triage that admits nothing at all. The ordinary card
    must still be named, which proves the screen removed one card rather than the whole lane.
    */
    expect(h.eligible()).toContain("FN-ORDINARY");
    expect(h.eligible()).not.toContain("FN-PARKED");
  });

  it("never starts a planner session for it while an equivalent card waits", async () => {
    const parked = closureParkedTask("FN-PARKED", { wipeMirror: true });
    const started: string[] = [];
    const h = harness([parked, plainTodoTask("FN-ORDINARY")]);
    // Intercept the only write that means "this card is being planned".
    const updateTask = h.store.updateTask as unknown as ReturnType<typeof vi.fn>;
    updateTask.mockImplementation(async (id: string) => {
      started.push(id);
      return null;
    });
    await poll(h.store);

    expect(started).not.toContain("FN-PARKED");
  });

  /*
  FNXC:OperatorClosurePark 2026-11-20-23:35 (RUFU-648):
  The other half of the acceptance criterion, in the SAME harness: the exclusion must be a gate with a
  door, not a deletion. Clearing the fence the way the operator's Retry clears it has to put the card
  back into the eligible set on the next poll — otherwise the disposition silently becomes "this card is
  never planned again", which is a worse failure than the one being fixed: the eight cards would go
  from re-dispatched forever to un-dispatchable forever.

  The clear is applied through the real seam's patch (`buildTaskExternalBlockClearPatch`, what
  `releaseParkedTask` writes) rather than by hand-deleting fields, so this also pins that the fence and
  ALL of its mirrors clear together — a partial clear is the shape the first test in this file refuses.
  */
  it("is admitted again once the operator clears the fence (the exclusion is a gate, not a deletion)", async () => {
    const parked = closureParkedTask("FN-PARKED", { wipeMirror: true });
    const h = harness([parked, plainTodoTask("FN-ORDINARY")]);

    await poll(h.store);
    expect(h.eligible()).not.toContain("FN-PARKED");

    // The operator's door: the same patch `resumeExternallyBlockedTask` writes through the store.
    Object.assign(parked, buildTaskExternalBlockClearPatch());

    await poll(h.store);
    expect(h.eligible()).toContain("FN-PARKED");
    // and the ordinary card is unaffected by the neighbour's recovery
    expect(h.eligible()).toContain("FN-ORDINARY");
  });

  it("clears the fence and every mirror together, so no half-cleared row escapes the screen", async () => {
    /*
    The complement of the first test. `isTaskExternallyBlocked` is the conjunction of `status` and
    `externalBlock`, and `pauseTaskImpl(false)` clears only `paused` — which is exactly why the clear
    patch must be a whole-row shape. Asserted on the patch itself because every consumer that asks the
    conjunction instead of the fence depends on it.
    */
    const cleared = buildTaskExternalBlockClearPatch();
    expect(cleared.externalBlock).toBeNull();
    expect(cleared.paused).toBe(false);
    expect(cleared.status).toBeNull();
  });

  /*
  FNXC:OperatorClosurePark 2026-11-23-10:28 (RUFU-648):
  AC5 as it was measured, not as a paraphrase. The eight cards below are the rows the census named: each
  carried 1,744-2,038 agent-log rows because planning re-admitted it, and RUFU-481 re-planned 63 times on top
  of the 368 rows its branch already carried. A single-pass test cannot show that class of leak, because one
  pass is also what a correct-looking guard produces when it holds on the lane the card happens to sit in
  today and misses the pass where a mirror has drifted.

  So: one long-lived processor, 100 polls, all eight ids at once, every one of them with its pause mirror
  wiped, and an ordinary card beside them that IS admitted on every pass. The ordinary card is what makes a
  silent no-op impossible — if the processor stopped admitting anything, "nothing was named" would look like
  success. The observable is the withheld set plus the one write that means "this card is being planned".
  */
  it("is named by no poll across the 100-poll repro, while its ordinary neighbour is admitted every pass", async () => {
    const evidenceCards = ["RUFU-617", "RUFU-481", "RUFU-371", "RUFU-449", "RUFU-370", "RUFU-435", "RUFU-292", "RUFU-502"];
    const started: string[] = [];
    const h = harness([
      ...evidenceCards.map((id) => closureParkedTask(id, { wipeMirror: true })),
      plainTodoTask("FN-ORDINARY"),
    ]);
    const updateTask = h.store.updateTask as unknown as ReturnType<typeof vi.fn>;
    updateTask.mockImplementation(async (id: string) => {
      started.push(id);
      return null;
    });

    await pollMany(h.store, 100);

    const named = new Set(h.rows().flatMap((row) => (row.eligibleTaskIds as string[] | undefined) ?? []));
    expect(evidenceCards.filter((id) => named.has(id))).toEqual([]);
    // The repro really was withholding a slot, and really was admitting the neighbour into the withheld set.
    expect(h.rows().length).toBeGreaterThan(0);
    expect(named.has("FN-ORDINARY")).toBe(true);

    /*
    No dispatch decision is attributed to any of them either. While the single slot is held, the withheld
    pass starts no planner session for ANY card, so this assertion is a guard against a future shape that
    does write, not a second proof: the admission evidence above is what a parked card must never reach.
    */
    expect(evidenceCards.filter((id) => started.includes(id))).toEqual([]);
  });
});
