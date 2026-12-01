import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, type Settings, type Task, type TaskStore } from "@fusion/core";

import { TriageProcessor } from "../triage.js";
import { SelfHealingManager } from "../self-healing.js";
import {
  DUPLICATE_CLOSED_PREFIX,
  buildDuplicateClosedError,
  buildDuplicateClosureAdmission,
  buildDuplicateClosedTaskPatch,
  canonicalPointsBackAtTask,
  isDuplicateClosedTask,
} from "../duplicate-marker-clear.js";

/*
FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
Every fixture here is the PRODUCTION row shape, not the legacy planner-lane shape. The disposition
write this class used to make was guarded by `isTaskStillInPlanningStage`, which answers "advanced"
for a null-status card carrying materialized `steps` in the MERGED planning column (`todo`) — so the
write never landed and the planning poll re-admitted the same `DUPLICATE: <id>` marker every pass.
The pre-existing marker tests all built `createTask()` with `column: "triage"`, `status: "planning"`,
`steps: []`, a shape that the guard happily admits. That is why a permanent loop shipped: the fixture
was never the row the defect lived on.
*/
function createProductionShapeTask(overrides: Partial<Task> = {}): Task {
  const arrivedAt = new Date(Date.now() - 60_000).toISOString();
  return {
    id: "FN-002",
    title: "Explicit duplicate card",
    description: "desc",
    column: "todo",
    status: null,
    paused: false,
    dependencies: [],
    steps: [{ name: "Preflight", status: "pending" }],
    currentStep: 0,
    log: [],
    columnMovedAt: arrivedAt,
    createdAt: arrivedAt,
    updatedAt: arrivedAt,
    ...overrides,
  } as Task;
}

interface MarkerHarnessInput {
  duplicate: Task;
  canonical: Task | null;
  canonicalPromptText?: string;
  settings?: Partial<Settings>;
}

function createMarkerHarness(input: MarkerHarnessInput) {
  const live = { ...input.duplicate };
  const canonicalRow = input.canonical;
  const rows = new Map<string, Task>([[live.id, live], [canonicalRow.id, canonicalRow]]);
  const auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  /*
  FNXC:DuplicateIntake 2026-11-25-17:11 (RUFU-1070, code-review P0):
  The fake mirrors the REAL `TaskStore.logEntryOnce(id, { action, outcome?, dedupeKey, windowMs })`
  signature. It used to mirror a positional `(id, action, outcome)` shape, which is what let a
  production call site pass the four values positionally and still look green: the real seam reads
  `input.action`, finds `undefined` in a string, filters the entry, and appends nothing. Recording the
  object fields means any future caller that swaps back to positional arguments writes `action:
  undefined` here and fails the assertion instead of passing.
  */
  const history: Array<{ id: string; action?: string; outcome?: string; dedupeKey?: string; windowMs?: number }> = [];

  const applyPatch = (id: string, patch: Record<string, unknown>) => {
    const row = rows.get(id);
    if (!row) return;
    const { sourceMetadataPatch, ...scalars } = patch as { sourceMetadataPatch?: Record<string, unknown> } & Record<string, unknown>;
    Object.assign(row, scalars);
    if (sourceMetadataPatch) {
      row.sourceMetadata = { ...(row.sourceMetadata ?? {}), ...sourceMetadataPatch };
    }
  };

  const updateTask = vi.fn(async (id: string, patch: Record<string, unknown>) => {
    applyPatch(id, patch);
    return rows.get(id) ?? null;
  });

  const store = {
    getTask: vi.fn(async (id: string) => rows.get(id) ?? null),
    getSettings: vi.fn(async () => ({ requirePlanApproval: true, ...input.settings })),
    updateTask,
    updateTaskAtomic: vi.fn(async (id: string, updater: (current: Task) => Record<string, unknown> | null) => {
      const row = rows.get(id);
      if (!row) return null;
      const patch = updater({ ...row });
      if (!patch || Object.values(patch).every((value) => value === undefined)) return row;
      applyPatch(id, patch);
      return rows.get(id) ?? null;
    }),
    readTaskForMove: vi.fn(async (id: string) => rows.get(id) ?? null),
    withTaskLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => await operation()),
    logEntry: vi.fn(async (id: string, action: string, outcome?: string) => {
      history.push({ id, action, outcome });
    }),
    logEntryOnce: vi.fn(async (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => {
      history.push({ id, action: input?.action, outcome: input?.outcome, dedupeKey: input?.dedupeKey, windowMs: input?.windowMs });
      return true;
    }),
    recordActivity: vi.fn(async () => {}),
    recordRunAuditEvent: vi.fn(async (event: { mutationType: string; metadata: Record<string, unknown> }) => {
      auditRows.push({ mutationType: event.mutationType, metadata: event.metadata });
    }),
    deleteTask: vi.fn(async () => {}),
    deleteTaskIf: vi.fn(async () => ({ deleted: true })),
    listTasks: vi.fn(async () => [live, canonicalRow]),
    parseDependenciesFromPrompt: vi.fn(async () => []),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as TaskStore;

  const processor = new TriageProcessor(store, harnessRootDir);
  return {
    store,
    live,
    rows,
    processor,
    auditRows,
    history,
    /** The card's state after every write this pass made, as the next poll would read it. */
    after: () => ({ ...live }),
    markerPass: (prompt: string, task?: Task) => (processor as any).tryFinalizeExplicitDuplicateMarker(
      task ?? live,
      prompt,
      { requirePlanApproval: true, ...input.settings } as Settings,
      {},
    ) as Promise<boolean>,
    runMarkerPassTwice: async (prompt: string) => {
      await (processor as any).tryFinalizeExplicitDuplicateMarker(live, prompt, inputSettings(input), {});
      const reloaded = { ...live };
      await (processor as any).tryFinalizeExplicitDuplicateMarker(reloaded, prompt, inputSettings(input), {});
      return live;
    },
    /** What the planning poll would admit — the loop this card's closure is measured against. */
    discover: async () => (processor as any).discoverReadyPlanningTasks([live], Date.now()) as Promise<Task[]>,
    canonicalPromptText: input.canonicalPromptText ?? null,
  };
}

function inputSettings(input: MarkerHarnessInput): Settings {
  return { requirePlanApproval: true, ...input.settings } as Settings;
}

const LIVE_CANONICAL_MARKER = "DUPLICATE: FN-001\n";

/*
A scratch rootDir: the marker-clearing paths write and delete files under
`<rootDir>/.fusion/tasks/<id>/`, and the pre-existing marker suite points that at `process.cwd()`.
This suite keeps its filesystem in a temp directory instead.
*/
const harnessRootDir = await mkdtemp(join(tmpdir(), "fn-1070-marker-"));

function liveCanonical(): Task {
  return createProductionShapeTask({
    id: "FN-001",
    title: "Canonical work",
    column: "in-progress",
    status: "in-progress",
    steps: [{ name: "Preflight", status: "done" }],
  });
}

describe("explicit DUPLICATE marker against a live canonical", () => {
  it("closes the card with a terminal disposition instead of leaving it planned", async () => {
    const harness = await createMarkerHarness({ duplicate: createProductionShapeTask(), canonical: liveCanonical() });

    await expect(harness.markerPass(LIVE_CANONICAL_MARKER)).resolves.toBe(true);

    const after = harness.after();
    expect(after.status).toBe("failed");
    expect(after.error).toContain(DUPLICATE_CLOSED_PREFIX);
    expect(after.error).toContain("FN-001");
    // The operator exit is stated in the actionable order: remove the marker first, then Retry.
    expect(after.error).toMatch(/PROMPT\.md.*then Retry/i);
    expect(after.sourceMetadata?.duplicateOfTaskIds).toEqual(["FN-001"]);
  });

  it("does NOT park the card on a pause or stamp the FN-8356 decision metadata", async () => {
    const harness = await createMarkerHarness({ duplicate: createProductionShapeTask(), canonical: liveCanonical() });

    await harness.markerPass(LIVE_CANONICAL_MARKER);

    const after = harness.after();
    /*
    Both the `Needs your decision` badge and the `duplicate-decision` stall code key off
    `paused === true`, and the "continues normally" chip keys off `nearDuplicateOf`. A closure that
    stamped either would advertise a decision nobody can act on, or claim the card is running.
    */
    expect(after.paused).toBe(false);
    expect(after.pausedReason ?? null).toBeNull();
    expect(after.sourceMetadata?.nearDuplicateOf).toBeUndefined();
    expect(after.sourceMetadata?.duplicateSource).toBeUndefined();
    expect(after.sourceMetadata?.nearDuplicateDismissed).toBeUndefined();
  });

  it("deletes nothing and never touches the canonical row", async () => {
    const harness = await createMarkerHarness({ duplicate: createProductionShapeTask(), canonical: liveCanonical() });

    await harness.markerPass(LIVE_CANONICAL_MARKER);

    expect(harness.store.deleteTask).not.toHaveBeenCalled();
    expect((harness.store as any).deleteTaskIf).not.toHaveBeenCalled();
    const writtenIds = new Set(
      (harness.store.updateTask as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0])
        .concat((harness.store.updateTaskAtomic as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0])),
    );
    expect(writtenIds.has("FN-001")).toBe(false);
    // No column move: the closure is a status write in the card's own planner lane.
    expect(harness.store.moveTask).toBeUndefined?.();
    expect(harness.after().column).toBe("todo");
  });

  it("emits exactly one audit row and one History line across two passes", async () => {
    const harness = await createMarkerHarness({ duplicate: createProductionShapeTask(), canonical: liveCanonical() });

    await harness.markerPass(LIVE_CANONICAL_MARKER);
    // The second pass reloads the row the first one wrote, exactly as the next poll would.
    await harness.markerPass(LIVE_CANONICAL_MARKER, harness.after());

    const closures = harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed");
    expect(closures).toHaveLength(1);
    expect(closures[0].metadata).toEqual(expect.objectContaining({
      taskId: "FN-002",
      canonicalId: "FN-001",
      outcome: "closed",
      column: "todo",
    }));
    expect(typeof closures[0].metadata.reason).toBe("string");
    /*
    The History line is asserted on the once-seam's OBJECT fields, and the dedupe key is asserted as
    well as the action: the key is what makes the line one-per-episode, and an action that arrived
    positionally would land as `input.action === undefined` and be dropped by the real seam.
    */
    const lines = harness.history.filter((line) => line.id === "FN-002");
    expect(lines).toHaveLength(1);
    expect(lines[0].action).toContain("Closed as duplicate of FN-001");
    expect(lines[0].dedupeKey).toBe("duplicate-closed:FN-002");
    expect(lines[0].windowMs).toBeGreaterThan(0);
    // The once-seam is the door actually used; the plain logEntry fallback stays unused for a real store.
    expect(harness.store.logEntryOnce).toHaveBeenCalledTimes(1);
    expect(harness.store.logEntry).not.toHaveBeenCalled();
  });

  it("leaves the card out of planning discovery afterwards", async () => {
    const harness = await createMarkerHarness({ duplicate: createProductionShapeTask(), canonical: liveCanonical() });

    // Red-first witness: before the closure lands, this card IS re-admitted every poll.
    await expect(harness.discover()).resolves.toContainEqual(expect.objectContaining({ id: "FN-002" }));

    await harness.markerPass(LIVE_CANONICAL_MARKER);

    await expect(harness.discover()).resolves.not.toContainEqual(expect.objectContaining({ id: "FN-002" }));
  });

  it("closes a card whose steps are already materialized (the shape the shared guard refuses)", () => {
    /*
    The one direction the closure's predicate is deliberately wider than
    `isTaskStillInPlanningStage`/`hasAdvancedPastPlanning`: materialized `steps` alone never refuse,
    because on a merged planning column that is the ordinary shape of a card whose spec was just
    finalized - and it is the shape the marker card always had.
    */
    const card = createProductionShapeTask();
    expect(card.steps?.length).toBeGreaterThan(0);
    expect(buildDuplicateClosureAdmission({
      task: card,
      plannerColumns: ["todo", "triage"],
      canonicalTask: liveCanonical(),
      canonicalInactive: false,
    })).toEqual({ admitted: true });
  });

  it.each([
    ["a paused card", () => createProductionShapeTask({ paused: true, pausedReason: "awaiting-approval" }), "paused"],
    ["a user-paused card", () => createProductionShapeTask({ userPaused: true, paused: true, pausedReason: "manual" }), "user-paused"],
    ["a card outside its planner lanes", () => createProductionShapeTask({ column: "in-review" }), "not-in-planner-lane"],
    [
      "a card an executor claimed after it arrived",
      () => createProductionShapeTask({ executionStartedAt: new Date().toISOString() }),
      "execution-stamps-postdate-arrival",
    ],
    [
      "a card with stamps and no readable arrival",
      () => createProductionShapeTask({ firstExecutionAt: new Date().toISOString(), columnMovedAt: null }),
      "execution-stamps-postdate-arrival",
    ],
  ])("refuses the closure for %s", (_label, build, refusal) => {
    expect(buildDuplicateClosureAdmission({
      task: build(),
      plannerColumns: ["todo", "triage"],
      canonicalTask: liveCanonical(),
      canonicalInactive: false,
    })).toEqual({ admitted: false, refusal });
  });

  /*
  FNXC:DuplicateIntake 2026-11-25-17:11 (RUFU-1070, code-review P2):
  The durable-park arm of the admission predicate. A card sent back for re-specification is the
  planner's even though its execution stamps are sticky and newer than its arrival; refusing it would
  leave the marker pass with no disposition and discovery re-admits it every poll (FN-8594's shape, at
  the closure door). The transient `planning` claim keeps refusing - that row belongs to the FN-1312
  `finalizing` guard, not to this predicate.
  */
  it.each(["needs-replan", "plan-review-unavailable"])(
    "admits a durable %s park whose sticky stamps postdate (or outrank) its arrival",
    (status) => {
      const stamp = new Date(Date.now() + 60_000).toISOString();
      for (const task of [
        createProductionShapeTask({ status, firstExecutionAt: stamp }),
        // No readable arrival at all: the durable park still speaks, the fail-closed stamp rule does not.
        createProductionShapeTask({ status, firstExecutionAt: stamp, columnMovedAt: null }),
      ]) {
        expect(buildDuplicateClosureAdmission({
          task,
          plannerColumns: ["todo", "triage"],
          canonicalTask: liveCanonical(),
          canonicalInactive: false,
        })).toEqual({ admitted: true });
      }
    },
  );

  it("still refuses the transient planning claim with a fresh execution stamp", () => {
    expect(buildDuplicateClosureAdmission({
      task: createProductionShapeTask({ status: "planning", executionStartedAt: new Date(Date.now() + 60_000).toISOString() }),
      plannerColumns: ["todo", "triage"],
      canonicalTask: liveCanonical(),
      canonicalInactive: false,
    })).toEqual({ admitted: false, refusal: "execution-stamps-postdate-arrival" });
  });

  it("refuses to close a card whose marker names the card itself", () => {
    // Second line of defence under the door that screens self-markers out: a card is never its own canonical.
    expect(buildDuplicateClosureAdmission({
      task: createProductionShapeTask(),
      plannerColumns: ["todo", "triage"],
      canonicalTask: createProductionShapeTask(),
      canonicalInactive: false,
    })).toEqual({ admitted: false, refusal: "canonical-self" });
  });

  it("admits a card whose execution stamps PREdate its arrival in the lane", () => {
    const arrivedAt = new Date();
    expect(buildDuplicateClosureAdmission({
      task: createProductionShapeTask({
        executionStartedAt: new Date(arrivedAt.getTime() - 120_000).toISOString(),
        columnMovedAt: arrivedAt.toISOString(),
      }),
      plannerColumns: ["todo", "triage"],
      canonicalTask: liveCanonical(),
      canonicalInactive: false,
    })).toEqual({ admitted: true });
  });

  it("withholds a mutual marker pair rather than closing either half", async () => {
    const canonical = liveCanonical();
    const harness = await createMarkerHarness({
      duplicate: createProductionShapeTask(),
      // The canonical's own spec names this card back: A says "DUPLICATE: B", B says "DUPLICATE: A".
      canonical: { ...canonical, title: "DUPLICATE: FN-002" },
    });

    await harness.markerPass(LIVE_CANONICAL_MARKER);

    const after = harness.after();
    expect(isDuplicateClosedTask(after)).toBe(false);
    expect(after.status).not.toBe("failed");
    // The pair is parked for the operator decision the FN-8356 banner offers, never silently closed.
    expect(after.paused).toBe(true);
    expect(after.pausedReason).toBe("duplicate-decision-required");
    expect(harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed")[0]?.metadata)
      .toEqual(expect.objectContaining({ outcome: "withheld", reason: "canonical-points-back" }));
  });

  it("detects a back-pointer through the canonical's spec and its structured lineage", () => {
    expect(canonicalPointsBackAtTask({
      taskId: "FN-002",
      canonicalTask: { title: "Unrelated", sourceMetadata: null },
      canonicalPromptText: "## Mission\nDUPLICATE: FN-002\n",
    })).toBe(true);
    expect(canonicalPointsBackAtTask({
      taskId: "FN-002",
      canonicalTask: { title: "Unrelated", sourceMetadata: { duplicateOfTaskIds: ["fn-002"] } },
    })).toBe(true);
    // A bare id mention in prose is not a reciprocal marker.
    expect(canonicalPointsBackAtTask({
      taskId: "FN-002",
      canonicalTask: { title: "Mentions FN-002 in passing", sourceMetadata: null },
      canonicalPromptText: "We discussed FN-002 in triage.",
    })).toBe(false);
  });

  it("leaves the inactive-canonical arm's disposition untouched", async () => {
    const harness = await createMarkerHarness({
      duplicate: createProductionShapeTask(),
      canonical: { ...liveCanonical(), column: "done", status: "done" },
    });

    await expect(harness.markerPass(LIVE_CANONICAL_MARKER)).resolves.toBe(true);

    /*
    The inactive arm keeps its own writer and its own disposition: this change adds no closure, no audit
    row, and no structured pointer to it. What is measured here is that the arm stays exactly as found -
    and as found includes a pre-existing gap: it writes through `updatePlanningStateIfStillCurrent`, whose
    `isTaskStillInPlanningStage(liveTask)` call uses the DEFAULT planner column (`triage`), so a card that
    merged its planner lane into `todo` with a parsed step list is read as advanced and the write is
    refused. That starvation is the same mechanism as this card's loop but belongs to the FN-8356 /
    FN-8704-owned disposition, so it is asserted unchanged rather than quietly widened here.
    */
    const after = harness.after();
    expect(isDuplicateClosedTask(after)).toBe(false);
    expect(after.sourceMetadata?.duplicateOfTaskIds).toBeUndefined();
    expect(after.status).toBeNull();
    expect(after.paused).toBe(false);
    expect(harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed")).toHaveLength(0);
  });

  it("refuses a self-marker at the door that screens it, writing nothing", async () => {
    const harness = await createMarkerHarness({
      duplicate: createProductionShapeTask(),
      canonical: createProductionShapeTask({ id: "FN-002" }),
    });

    /*
    `DUPLICATE: <own id>` names no canonical, and the marker pass answers false for a canonical that
    resolves to the same card, letting the normal approval gate run. Asserted so this class cannot be
    turned into the loop this card removed by routing a self-marker INTO the closure - the predicate below
    the door refuses `canonical-self` as the second line of defence.
    */
    await expect(harness.markerPass("DUPLICATE: FN-002\n")).resolves.toBe(false);

    const after = harness.after();
    expect(isDuplicateClosedTask(after)).toBe(false);
    expect(after.paused).toBe(false);
    expect(harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed")).toHaveLength(0);
  });

  it("preserves a pause when the user held one while a live marker is encountered", async () => {
    const harness = await createMarkerHarness({
      duplicate: createProductionShapeTask({ userPaused: true, paused: true, pausedReason: "manual" }),
      canonical: liveCanonical(),
    });

    await expect(harness.markerPass(LIVE_CANONICAL_MARKER)).resolves.toBe(true);

    const after = harness.after();
    expect(after.userPaused).toBe(true);
    expect(isDuplicateClosedTask(after)).toBe(false);
    expect(harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed")).toHaveLength(0);
  });

  it("keeps the delete policy on its guarded delete rather than the closure", async () => {
    const harness = await createMarkerHarness({
      duplicate: createProductionShapeTask(),
      canonical: liveCanonical(),
      settings: { triageDuplicateResolution: "delete" },
    });

    await expect(harness.markerPass(LIVE_CANONICAL_MARKER)).resolves.toBe(true);

    expect((harness.store as any).deleteTaskIf).toHaveBeenCalledTimes(1);
    expect(harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed")).toHaveLength(0);
  });
});

describe("duplicate closure primitives", () => {
  it("unions the canonical onto the existing structured pointer without duplicating it", () => {
    const patch = buildDuplicateClosedTaskPatch({ canonicalId: "FN-001", existingDuplicateOfIds: ["FN-001", "FN-009"] });
    expect(patch.sourceMetadataPatch.duplicateOfTaskIds).toEqual(["FN-001", "FN-009"]);
    expect(patch.status).toBe("failed");
    expect(patch.paused).toBe(false);
  });

  it("names the closure by its prefix and recognizes it on a row", () => {
    const error = buildDuplicateClosedError("FN-001");
    expect(error.startsWith(DUPLICATE_CLOSED_PREFIX)).toBe(true);
    expect(isDuplicateClosedTask({ status: "failed", error })).toBe(true);
    expect(isDuplicateClosedTask({ status: "failed", error: "SOME_OTHER_FAILURE: nope" })).toBe(false);
    expect(isDuplicateClosedTask({ status: null, error })).toBe(false);
  });
});

/*
FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
The second door. The self-healing sweep's live-canonical `prompt` arm used to call `flagTriageDuplicate`
and then an UNGUARDED `updateTask({ paused: true, ..., status: null })` written against a
`listTasks({ slim: true })` projection - the one write in this class that never asked whether the row it
was writing was still the card it had read. Both doors now call the same closure, so the sweep is covered
here for the same three facts: the same disposition, one audit row, and no write to a card that is
already closed.
*/
describe("self-healing marker sweep closes against a live canonical", () => {
  async function buildSweep(input: {
    duplicate: Task;
    canonical: Task | null;
    canonicalMarkerInSpec?: boolean;
  }) {
    const rootDir = await mkdtemp(join(tmpdir(), "fn-1070-sweep-"));
    const rows = new Map<string, Task>([[input.duplicate.id, input.duplicate]]);
    if (input.canonical) rows.set(input.canonical.id, input.canonical);
    const auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
    const writes: Array<{ id: string; patch: Record<string, unknown> }> = [];
    /*
    Same reason as the triage harness above: this fake mirrors the real two-argument
    `logEntryOnce(id, { action, outcome?, dedupeKey, windowMs })` seam, so a positional caller records
    `action: undefined` here and fails rather than silently passing.
    */
    const history: Array<{ id: string; action?: string; dedupeKey?: string }> = [];

    const applyPatch = (id: string, patch: Record<string, unknown>) => {
      const row = rows.get(id);
      if (!row) return;
      const { sourceMetadataPatch, ...scalars } = patch as { sourceMetadataPatch?: Record<string, unknown> } & Record<string, unknown>;
      Object.assign(row, scalars);
      if (sourceMetadataPatch) row.sourceMetadata = { ...(row.sourceMetadata ?? {}), ...sourceMetadataPatch };
    };

    const store = {
      // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
      workflowDefinitionEpoch: vi.fn(() => 0),
      getTask: vi.fn(async (id: string) => rows.get(id) ?? null),
      getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, triageDuplicateResolution: "prompt" })),
      listTasks: vi.fn(async () => [input.duplicate, ...(input.canonical ? [input.canonical] : [])]),
      updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
        writes.push({ id, patch });
        applyPatch(id, patch);
        return rows.get(id) ?? null;
      }),
      updateTaskAtomic: vi.fn(async (id: string, updater: (current: Task) => Record<string, unknown> | null) => {
        const row = rows.get(id);
        if (!row) return null;
        const patch = updater({ ...row });
        if (!patch || Object.values(patch).every((value) => value === undefined)) return row;
        writes.push({ id, patch });
        applyPatch(id, patch);
        return rows.get(id) ?? null;
      }),
      logEntry: vi.fn(async () => {}),
      logEntryOnce: vi.fn(async (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => {
        history.push({ id, action: input?.action, dedupeKey: input?.dedupeKey });
        return true;
      }),
      recordActivity: vi.fn(async () => {}),
      recordRunAuditEvent: vi.fn(async (event: { mutationType: string; metadata: Record<string, unknown> }) => {
        auditRows.push({ mutationType: event.mutationType, metadata: event.metadata });
      }),
      deleteTask: vi.fn(async () => {}),
      withTaskLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => await operation()),
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as TaskStore;

    const writeSpec = async (taskId: string, text: string) => {
      const dir = join(rootDir, ".fusion", "tasks", taskId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "PROMPT.md"), text, "utf-8");
    };
    await writeSpec(input.duplicate.id, LIVE_CANONICAL_MARKER);
    if (input.canonicalMarkerInSpec && input.canonical) {
      await writeSpec(input.canonical.id, `# Canonical work\n\nDUPLICATE: ${input.duplicate.id}\n`);
    }

    const manager = new SelfHealingManager(store, { rootDir, getExecutingTaskIds: () => new Set<string>() });
    return { store, manager, rows, auditRows, writes, history };
  }

  it("closes the card with the disposition triage's finalize writes", async () => {
    const harness = await buildSweep({ duplicate: createProductionShapeTask(), canonical: liveCanonical() });

    await expect(harness.manager.resolveExplicitDuplicateMarkerTasks()).resolves.toBeGreaterThanOrEqual(1);

    const closed = harness.rows.get("FN-002")!;
    expect(isDuplicateClosedTask(closed)).toBe(true);
    expect(closed.sourceMetadata?.duplicateOfTaskIds).toEqual(["FN-001"]);
    expect(closed.paused).toBe(false);
    expect(closed.sourceMetadata?.nearDuplicateOf).toBeUndefined();
    expect(harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed")).toHaveLength(1);
    // The sweep door owes the same deduped History line, asserted on the seam's object fields.
    expect(harness.history).toEqual([{ id: "FN-002", action: "Closed as duplicate of FN-001", dedupeKey: "duplicate-closed:FN-002" }]);
    expect(harness.store.logEntryOnce).toHaveBeenCalledTimes(1);
    // The canonical row is never written from the duplicate's closure.
    expect(harness.writes.every((write) => write.id === "FN-002")).toBe(true);
  });

  it("writes nothing on a second sweep over a card it already closed", async () => {
    const harness = await buildSweep({ duplicate: createProductionShapeTask(), canonical: liveCanonical() });

    await harness.manager.resolveExplicitDuplicateMarkerTasks();
    harness.writes.length = 0;
    harness.auditRows.length = 0;

    await expect(harness.manager.resolveExplicitDuplicateMarkerTasks()).resolves.toBe(0);
    expect(harness.writes).toHaveLength(0);
    expect(harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed")).toHaveLength(0);
  });

  it("withholds the reciprocal-marker pair instead of closing either half", async () => {
    const harness = await buildSweep({
      duplicate: createProductionShapeTask(),
      canonical: liveCanonical(),
      canonicalMarkerInSpec: true,
    });

    await harness.manager.resolveExplicitDuplicateMarkerTasks();

    const pair = harness.rows.get("FN-002")!;
    expect(isDuplicateClosedTask(pair)).toBe(false);
    expect(pair.paused).toBe(true);
    expect(pair.pausedReason).toBe("duplicate-decision-required");
    expect(harness.auditRows.filter((row) => row.mutationType === "task:duplicate-closed")[0]?.metadata)
      .toEqual(expect.objectContaining({ outcome: "withheld", reason: "canonical-points-back" }));
  });
});
