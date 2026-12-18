/**
 * FNXC:PlanArtifactEvidence 2026-12-18-07:40 (RUFU-533, operator AC 2 and Step 3):
 * The bounded-account half of this card. The evidence gate suppresses the false "did not update"
 * verdict; this file proves the suppressed path cannot become a new never-ending loop and that
 * budget exhaustion on this path leaves ONE counted, queryable trace and admits no further
 * planning dispatch.
 *
 * Both cases run with `enabledWorkflowSteps` set and `workflowStepResults: []` (operator AC 3), so
 * the "required gate with zero rows" class RUFU-519 left behind is the shape under test. The bound
 * under test is the EXISTING RUFU-768 re-seed ceiling (`PLANNING_RESEED_CYCLE_LIMIT`); this card
 * introduces no new counter and no new ceiling constant.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskLogEntry, TaskStore } from "@fusion/core";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  PLANNING_RESEED_CYCLE_EXHAUSTED_PREFIX,
  PLANNING_RESEED_CYCLE_LIMIT,
  PLANNING_RESEED_CYCLE_METADATA_KEY,
  readPlanningReseedCycleCount,
} from "../executor/planning-reseed-cycle-budget.js";

const { mockCreateFnAgent, mockPromptWithFallback, fileReadControl } = vi.hoisted(() => ({
  mockCreateFnAgent: vi.fn(),
  mockPromptWithFallback: vi.fn(),
  /*
  Read-call control, same shape as the reproduction fixture: the authoritative PROMPT.md is read
  FOUR times per planning pass (duplicate intake, baseline capture, writeback root copy,
  disposition read). Arming the late flush on every fourth read injects one in-window write per
  session. `reads` is reset before each session so test-side reads never shift the window.
  */
  fileReadControl: {
    promptPath: "",
    lateWriteContent: null as string | null,
    reads: 0,
    armed: false,
  },
}));

vi.mock("../pi.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pi.js")>();
  return {
    ...actual,
    createFnAgent: mockCreateFnAgent,
    promptWithFallback: mockPromptWithFallback,
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFileFn = actual.readFile as unknown as (...args: unknown[]) => Promise<unknown>;
  const writeFileFn = actual.writeFile as unknown as (...args: unknown[]) => Promise<unknown>;
  return {
    ...actual,
    readFile: async (...args: unknown[]) => {
      const [path] = args as [unknown];
      if (typeof path === "string" && fileReadControl.promptPath !== "" && path === fileReadControl.promptPath) {
        fileReadControl.reads += 1;
        const content = await readFileFn(...args);
        if (fileReadControl.reads % 4 === 0 && fileReadControl.lateWriteContent !== null && !fileReadControl.armed) {
          fileReadControl.armed = true;
          await writeFileFn(fileReadControl.promptPath, fileReadControl.lateWriteContent, "utf-8");
        }
        return content;
      }
      return readFileFn(...args);
    },
  };
});

import { TriageProcessor } from "../triage.js";

/*
Each late write is deterministically INVALID but carries a DIFFERENT step label, so every session
produces a different deterministic diagnostic: the RUFU-485 identical-rejection park never fires
early and the loop is bounded ONLY by the RUFU-768 ceiling — exactly the claim under test.
*/
const invalidSpecWithLabel = (label: string) =>
  `# Plan\n\n### Step ${label} (depends: 2): Uses an absent prerequisite\n\nShip the bound.\n`;
const BASELINE_SPEC = invalidSpecWithLabel("24");

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-533B",
    description: "Prove the suppressed planning path stays bounded and exhaustion stays visible",
    column: "triage",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-10-03T00:00:00.000Z",
    updatedAt: "2026-10-03T00:00:00.000Z",
    enabledWorkflowSteps: ["plan-review", "code-review", "post-merge-verification"],
    workflowStepResults: [],
    ...overrides,
  } as Task;
}

function createPersistedStore(initialTask: Task): {
  store: TaskStore;
  task: () => Task;
  logs: string[];
  audits: Array<{ mutationType: string; metadata: Record<string, unknown> }>;
} {
  let persisted = initialTask;
  const logs: string[] = [];
  const audits: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  /*
  FNXC:PlanArtifactEvidence 2026-12-18-07:55 (RUFU-533 harness fidelity):
  The real store merges a patch's `sourceMetadataPatch` KEY-LEVEL into `task.sourceMetadata`;
  a plain spread would drop the RUFU-768 reseed-cycle marker (`planningReseedCyclePatch`) and the
  loop would never accumulate its count — the same fidelity requirement the RUFU-1067 harness
  documents for its ledger. Mirrors that harness's applyPatch exactly.
  */
  const applyPatch = (patch: Record<string, unknown>) => {
    const { sourceMetadataPatch, ...rest } = patch;
    persisted = { ...persisted, ...rest } as Task;
    if (sourceMetadataPatch) {
      const next = { ...(persisted.sourceMetadata ?? {}) } as Record<string, unknown>;
      for (const [key, value] of Object.entries(sourceMetadataPatch as Record<string, unknown>)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      persisted = { ...persisted, sourceMetadata: next } as Task;
    }
  };
  const update = async (_id: string, patch: Partial<Task>) => {
    applyPatch(patch as Record<string, unknown>);
    return persisted;
  };
  const store = {
    getTask: vi.fn(async () => ({ ...persisted })),
    isBackendMode: vi.fn(() => true),
    getSettings: vi.fn(async () => ({
      maxConcurrent: 2,
      maxWorktrees: 4,
      pollIntervalMs: 10_000,
      groupOverlappingFiles: false,
      autoMerge: true,
      planReviewReplanCap: 8,
    } as Settings)),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    updateTask: vi.fn(update),
    updateTaskUnlocked: vi.fn(update),
    updateTaskAtomic: vi.fn(async (...args: unknown[]) => {
      const [, patcher] = args as [string, (live: Task) => Partial<Task> | null];
      const patch = patcher(persisted);
      if (patch) await update("x", patch);
      return persisted;
    }),
    withPlanningLifecycleLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    withTaskLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    readTaskForMove: vi.fn(async () => persisted),
    lockCurrentPlanWhilePlanningLocked: vi.fn(async () => undefined),
    reconcileSpecDriftWhilePlanningLocked: vi.fn(async () => undefined),
    captureCurrentPlanEvidenceWhilePlanningLocked: vi.fn(async () => undefined),
    logEntry: vi.fn(async (_id: string, action: string, outcome?: string) => {
      logs.push(action);
      persisted = {
        ...persisted,
        log: [...(persisted.log ?? []), { action, outcome, timestamp: new Date().toISOString() } as TaskLogEntry],
      };
    }),
    moveTask: vi.fn(async (_id: string, column: string) => {
      persisted = { ...persisted, column };
      return persisted;
    }),
    moveTaskInternal: vi.fn(async (_id: string, column: string) => {
      persisted = { ...persisted, column };
      return persisted;
    }),
    appendAgentLog: vi.fn(async () => undefined),
    getAgentLogs: vi.fn(async () => []),
    listTasks: vi.fn(async () => []),
    findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    recordActivity: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async (input: { mutationType: string; metadata: Record<string, unknown> }) => {
      audits.push({ mutationType: input.mutationType, metadata: input.metadata });
    }),
    parseDependenciesFromPrompt: vi.fn(async () => []),
    parseStepsFromPrompt: vi.fn(async () => []),
    parseFileScopeFromPrompt: vi.fn(async () => []),
    on: vi.fn(),
    emit: vi.fn(),
  } as unknown as TaskStore;
  return { store, task: () => persisted, logs, audits };
}

const reseedRows = (audits: Array<{ mutationType: string; metadata: Record<string, unknown> }>) =>
  audits.filter((row) => row.mutationType === "task:planning-reseed-cycle");

/*
FNXC:PlanAdmissionLiveRow 2026-12-18-07:40 (RUFU-533 fixture, same sanctioned pattern as
`drivePlannerSessions`): every failed session's retry hold writes a future `nextRecoveryAt`, and
the live-row admission chokepoint refuses a planning dispatch while that stamp is in the future.
The production sequence is "backoff elapses, the next poll re-admits"; moving the stamp into the
past before each subsequent session is that elapse.
*/
async function letBackoffElapse(fixture: ReturnType<typeof createPersistedStore>) {
  await fixture.store.updateTask(fixture.task().id, {
    nextRecoveryAt: new Date(Date.now() - 1_000).toISOString(),
  });
}

/** Drive sessions until the card parks, with a hard safety cap far past the bounded expectation. */
async function driveUntilParked(
  triage: TriageProcessor,
  fixture: ReturnType<typeof createPersistedStore>,
  maxSessions: number,
): Promise<number> {
  for (let session = 1; session <= maxSessions; session += 1) {
    if (session > 1) await letBackoffElapse(fixture);
    fileReadControl.reads = 0;
    fileReadControl.armed = false;
    await triage.specifyTask(fixture.task());
    if (fixture.task().status === "failed") return session;
  }
  return -1;
}

const DID_NOT_UPDATE_SENTENCE = "Planner did not update the authoritative PROMPT.md";

describe("planning budget exhaustion on the evidence-gated path (RUFU-533)", () => {
  let root: string;
  let promptPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "fusion-budget-exhaustion-"));
    promptPath = join(root, ".fusion", "tasks", "RUFU-533B", "PROMPT.md");
    await mkdir(join(root, ".fusion", "tasks", "RUFU-533B"), { recursive: true });
    fileReadControl.promptPath = promptPath;
    fileReadControl.lateWriteContent = null;
    fileReadControl.reads = 0;
    fileReadControl.armed = false;
    mockCreateFnAgent.mockResolvedValue({
      session: {
        prompt: vi.fn(),
        dispose: vi.fn(),
        sessionManager: { getLeafId: vi.fn(() => null), navigateTree: vi.fn() },
      },
    });
    mockPromptWithFallback.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    mockCreateFnAgent.mockReset();
    mockPromptWithFallback.mockReset();
    await rm(root, { recursive: true, force: true });
  });

  /*
  FNXC:PlanArtifactEvidence 2026-12-18-07:40 (RUFU-533, AC 2): the honest path. An unchanged,
  invalid spec charges the ordinary failure verdict every session; the RUFU-768 ceiling must
  terminate the loop with the counted park, and the live-row admission chokepoint
  (`terminal-status:failed`) must refuse every later planning dispatch without running the planner.
  */
  it("exhausts into the counted PLANNING_RESEED_CYCLE_EXHAUSTED park and admits no further dispatch", async () => {
    await writeFile(promptPath, BASELINE_SPEC, "utf-8");
    const fixture = createPersistedStore(createTask());
    const triage = new TriageProcessor(fixture.store, root);

    const sessions = await driveUntilParked(triage, fixture, 40);

    // The loop terminated inside the bounded account: LIMIT granted cycles + the refusing escalation.
    expect(sessions).toBeGreaterThan(0);
    expect(sessions).toBeLessThanOrEqual((PLANNING_RESEED_CYCLE_LIMIT + 1) * 4);
    const parked = fixture.task();
    expect(parked.status).toBe("failed");
    expect((parked.error ?? "").startsWith(PLANNING_RESEED_CYCLE_EXHAUSTED_PREFIX)).toBe(true);
    // The park stayed in the planning lane and the gate class stayed at zero rows throughout.
    expect(parked.column).toBe("triage");
    expect(parked.workflowStepResults ?? []).toHaveLength(0);
    // The counted trace: one row per granted cycle plus the parked row, ids/counts/fixed enums only.
    const rows = reseedRows(fixture.audits);
    expect(rows).toHaveLength(PLANNING_RESEED_CYCLE_LIMIT + 1);
    expect(rows.filter((row) => row.metadata.outcome === "re-seeded")).toHaveLength(PLANNING_RESEED_CYCLE_LIMIT);
    const parkedRow = rows.find((row) => row.metadata.outcome === "parked");
    expect(parkedRow?.metadata).toMatchObject({
      taskId: "RUFU-533B",
      cycles: PLANNING_RESEED_CYCLE_LIMIT,
      limit: PLANNING_RESEED_CYCLE_LIMIT,
      outcome: "parked",
    });
    // The persisted episode marker counts the granted cycles the park names.
    expect(readPlanningReseedCycleCount(parked)).toBe(PLANNING_RESEED_CYCLE_LIMIT);
    expect((parked.sourceMetadata?.[PLANNING_RESEED_CYCLE_METADATA_KEY] as number)).toBe(PLANNING_RESEED_CYCLE_LIMIT);
    // The History line names the door: operator repair, and admission will not re-admit the card.
    expect(fixture.logs.join("\n")).toContain("planning admission will not re-admit it");
    expect(fixture.logs.join("\n")).toContain("operator repair is required");

    // AC 2: no further planning dispatch. The live-row chokepoint refuses the parked card, so the
    // planner session never runs again and no new ledger row lands.
    const sessionsBefore = mockPromptWithFallback.mock.calls.length;
    const auditsBefore = fixture.audits.length;
    await triage.specifyTask(fixture.task());
    expect(mockPromptWithFallback.mock.calls.length).toBe(sessionsBefore);
    expect(fixture.audits.length).toBe(auditsBefore);
    expect(fixture.task().status).toBe("failed");
  });

  /*
  FNXC:PlanArtifactEvidence 2026-12-18-07:40 (RUFU-533, Step 3 — suppression cannot loop): a card
  that keeps "writing late" — every attempt changes the artifact inside the attempt window, so the
  evidence gate suppresses the verdict on every session — still runs out of automatic attempts.
  Each late write carries a different deterministic defect (no early RUFU-485 identical-rejection
  park), so the ONLY bound that can end this card is the RUFU-768 ceiling; the test proves it does.
  */
  it("a card that changes the artifact on every attempt still terminates at the ceiling with a counted trace", async () => {
    await writeFile(promptPath, BASELINE_SPEC, "utf-8");
    const fixture = createPersistedStore(createTask());
    const triage = new TriageProcessor(fixture.store, root);

    // Arm a distinct late write per session: labels 30, 31, 32, ... each a different diagnostic.
    let label = 30;
    const armNextLateWrite = () => {
      fileReadControl.lateWriteContent = invalidSpecWithLabel(String(label));
      label += 1;
    };
    armNextLateWrite();

    let sessions = -1;
    for (let session = 1; session <= 40; session += 1) {
      if (session > 1) await letBackoffElapse(fixture);
      fileReadControl.reads = 0;
      fileReadControl.armed = false;
      armNextLateWrite();
      await triage.specifyTask(fixture.task());
      if (fixture.task().status === "failed") {
        sessions = session;
        break;
      }
    }

    expect(sessions).toBeGreaterThan(0);
    const parked = fixture.task();
    expect(parked.status).toBe("failed");
    expect((parked.error ?? "").startsWith(PLANNING_RESEED_CYCLE_EXHAUSTED_PREFIX)).toBe(true);
    expect(parked.column).toBe("triage");
    // The false verdict never appeared even once: every session proved an in-window change.
    expect(fixture.logs.join("\n")).not.toContain(DID_NOT_UPDATE_SENTENCE);
    // The termination is the EXISTING ceiling's, counted and queryable — no uncounted dispatch.
    const rows = reseedRows(fixture.audits);
    expect(rows.filter((row) => row.metadata.outcome === "parked")).toHaveLength(1);
    expect(rows.filter((row) => row.metadata.outcome === "re-seeded").length).toBeLessThanOrEqual(PLANNING_RESEED_CYCLE_LIMIT);
    expect(readPlanningReseedCycleCount(parked)).toBeLessThanOrEqual(PLANNING_RESEED_CYCLE_LIMIT);
    // Every planner run was a dispatched session; none escaped the ledger silently.
    expect(mockPromptWithFallback.mock.calls.length).toBe(sessions);
  });
});