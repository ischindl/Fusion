import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { PlanningLifecycleLockTransportError } from "@fusion/core";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { mockCreateFnAgent, mockPromptWithFallback } = vi.hoisted(() => ({
  mockCreateFnAgent: vi.fn(),
  mockPromptWithFallback: vi.fn(),
}));

vi.mock("../pi.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pi.js")>();
  return {
    ...actual,
    createFnAgent: mockCreateFnAgent,
    promptWithFallback: mockPromptWithFallback,
  };
});

import { TriageProcessor } from "../triage.js";

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-8911",
    description: "Plan a direct PostgreSQL deployment",
    column: "triage",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-08-09T00:00:00.000Z",
    updatedAt: "2026-08-09T00:00:00.000Z",
    customFields: { unrelated: "preserve-me" },
    ...overrides,
  };
}

function createPersistedStore(initialTask: Task): { store: TaskStore; task: () => Task; logs: string[] } {
  let persisted = initialTask;
  const logs: string[] = [];
  const update = async (_id: string, patch: Partial<Task>) => {
    persisted = { ...persisted, ...patch };
    return persisted;
  };
  const store = {
    getTask: vi.fn(async () => ({ ...persisted, attachments: [], comments: [] })),
    isBackendMode: vi.fn(() => true),
    getSettings: vi.fn(async () => ({
      maxConcurrent: 2,
      maxWorktrees: 4,
      pollIntervalMs: 10_000,
      groupOverlappingFiles: false,
      autoMerge: true,
    } as Settings)),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    updateTask: vi.fn(update),
    updateTaskUnlocked: vi.fn(update),
    updateTaskAtomic: vi.fn(async (_id: string, patcher: (live: Task) => Partial<Task> | null) => {
      const patch = patcher(persisted);
      if (patch) await update(_id, patch);
      return persisted;
    }),
    withPlanningLifecycleLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    withTaskLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    readTaskForMove: vi.fn(async () => persisted),
    lockCurrentPlanWhilePlanningLocked: vi.fn(async () => {
      throw new PlanningLifecycleLockTransportError("direct PostgreSQL session endpoint is unavailable");
    }),
    reconcileSpecDriftWhilePlanningLocked: vi.fn(async () => undefined),
    captureCurrentPlanEvidenceWhilePlanningLocked: vi.fn(async () => undefined),
    logEntry: vi.fn(async (_id: string, message: string) => { logs.push(message); }),
    appendAgentLog: vi.fn(async () => undefined),
    getAgentLogs: vi.fn(async () => []),
    listTasks: vi.fn(async () => []),
    findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    recordActivity: vi.fn(async () => undefined),
    parseDependenciesFromPrompt: vi.fn(async () => []),
    parseStepsFromPrompt: vi.fn(async () => []),
    parseFileScopeFromPrompt: vi.fn(async () => []),
    on: vi.fn(),
    emit: vi.fn(),
  } as unknown as TaskStore;
  return { store, task: () => persisted, logs };
}

/*
FNXC:PlanningLifecycleLockContentionGrace 2026-12-16-21:20 (RUFU-1444):
Since 1859223771 the planning admission refuses a task inside its `nextRecoveryAt` backoff window
(the `recovery-backoff` live-row chokepoint). This file issues immediate re-passes right after a
retry scheduled a ~60 s window, so each later pass must first expire that window — otherwise the
pass models an admission the engine would refuse and never reaches the lock-transport arm under
test. Test-side repair of a pre-existing red on main (verified failing on the base commit without
any change from this card); the test's intent (bounded retries then a named park) is unchanged.
*/
async function expireRecoveryBackoff(fixture: { store: TaskStore; task: () => Task }): Promise<void> {
  await (fixture.store.updateTask as ReturnType<typeof vi.fn>)(fixture.task().id, { nextRecoveryAt: null });
}

describe("triage planning lifecycle lock transport failures (FN-8911)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "fusion-triage-lock-transport-"));
    mockCreateFnAgent.mockResolvedValue({
      session: {
        prompt: vi.fn(),
        dispose: vi.fn(),
        sessionManager: { getLeafId: vi.fn(() => null), navigateTree: vi.fn() },
      },
    });
  });

  afterEach(async () => {
    mockCreateFnAgent.mockReset();
    mockPromptWithFallback.mockReset();
    await rm(root, { recursive: true, force: true });
  });

  it("persists transport failures across a fresh triage owner instead of laundering them into unchanged-PROMPT failures", async () => {
    const fixture = createPersistedStore(createTask());
    const promptPath = join(root, ".fusion", "tasks", "FN-8911", "PROMPT.md");
    await mkdir(join(root, ".fusion", "tasks", "FN-8911"), { recursive: true });

    mockPromptWithFallback.mockImplementationOnce(async () => {
      await writeFile(promptPath, "# Direct PostgreSQL plan\n", "utf8");
    });
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());

    expect(fixture.task().error).toBeNull();
    expect(fixture.task().recoveryRetryCount).toBe(1);
    expect(fixture.task().customFields).toEqual({ unrelated: "preserve-me" });
    expect(fixture.task().planningFailure?.lifecycleLockTransport).toMatchObject({
      message: "direct PostgreSQL session endpoint is unavailable",
      attempt: 1,
      at: expect.any(String),
    });
    expect(fixture.logs.join("\n")).toContain("Planning lifecycle lock transport failure");

    // A new processor models a retry claimed after an engine restart or ownership change.
    mockPromptWithFallback.mockResolvedValueOnce(undefined);
    await expireRecoveryBackoff(fixture);
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());

    const retryLog = fixture.logs.at(-1) ?? "";
    /*
    FNXC:PlannerNoopRelease 2026-11-11-22:54 (RUFU-527 — monotone consequence, asserted not hidden):
    This pass now reaches the handoff instead of stopping at the unchanged-spec failure branch, so the
    infrastructure refusal arrives from the fenced plan-capture write rather than from the persisted
    marker read. Both sentences begin with the same shipped prefix, and the subject of this case is
    unchanged: the retry names a transport failure and never a planner that left the spec alone.
    */
    expect(retryLog).toContain("Planning lifecycle lock transport failure");
    expect(retryLog).not.toContain("did not update the authoritative PROMPT.md");
    expect(fixture.task().recoveryRetryCount).toBe(2);

    mockPromptWithFallback.mockResolvedValueOnce(undefined);
    await expireRecoveryBackoff(fixture);
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());
    mockPromptWithFallback.mockResolvedValueOnce(undefined);
    await expireRecoveryBackoff(fixture);
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());

    expect(fixture.task()).toMatchObject({
      /*
      FNXC:PlannerNoopRelease 2026-11-11-22:54 (RUFU-527 — the one consequence that is NOT monotone, stated):
      With the release door widened, this card's passes now reach the handoff, so the fenced plan-capture
      write is where the outage surfaces and FN-8911's transport lane is what stops the loop: after its
      own bounded retries it parks the card `failed` naming the endpoint, instead of the earlier shape
      where the unchanged-spec branch short-circuited every pass and the generic cadence reseeded forever.
      The specification stays on disk and the verdict names infrastructure, so the operator's Retry is a
      real exit; giving that park its own reconciliation sweep, the way RUFU-288 did for the fence park,
      is recorded as follow-up work rather than folded into this change.
      */
      status: "failed",
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      planningFailure: null,
      customFields: { unrelated: "preserve-me" },
    });
    expect(fixture.task().error ?? "").toContain("Planning lifecycle lock transport failure");
    expect(fixture.logs.at(-1)).not.toContain("did not update the authoritative PROMPT.md");
  });

  /*
  FNXC:PlanningLifecycleLockContentionGrace 2026-12-16-21:20 (RUFU-1444):
  The refusal is replayable: the producer's structured fields (reason class, holder label and pid,
  measured budget/waited) reach the persisted marker AND the card's log line, so an operator can see
  which session blocked the card and for how long instead of reading an anonymous timeout.
  */
  it("persists the replayable contention context on the marker and names the holder in the log", async () => {
    const fixture = createPersistedStore(createTask());
    const promptPath = join(root, ".fusion", "tasks", "FN-8911", "PROMPT.md");
    await mkdir(join(root, ".fusion", "tasks", "FN-8911"), { recursive: true });
    await writeFile(promptPath, "# Direct PostgreSQL plan\n", "utf8");

    mockPromptWithFallback.mockResolvedValueOnce(undefined);
    (fixture.store.lockCurrentPlanWhilePlanningLocked as ReturnType<typeof vi.fn>).mockRejectedValue(
      new PlanningLifecycleLockTransportError(
        "Planning lifecycle lock acquisition timed out after 35000ms",
        {
          phase: "acquisition",
          reason: "contention",
          budgetMs: 35_000,
          waitedMs: 35_120,
          holder: { label: "planning", pid: 4242, state: "idle", ageMs: 12_000, taskId: "FN-8911", ours: true },
        },
      ),
    );
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());

    expect(fixture.task().planningFailure?.lifecycleLockTransport).toMatchObject({
      message: "Planning lifecycle lock acquisition timed out after 35000ms",
      reason: "contention",
      holderLabel: "planning",
      holderPid: 4242,
      budgetMs: 35_000,
      waitedMs: 35_120,
      attempt: 1,
      at: expect.any(String),
    });
    const logText = fixture.logs.join("\n");
    expect(logText).toContain("reason=contention");
    expect(logText).toContain("holder=planning");
    expect(logText).toContain("pid=4242");
    expect(logText).toContain("budget=35000ms");
    expect(logText).toContain("waited=35120ms");
  });

  /*
  FNXC:PlanningLifecycleLockContentionGrace 2026-12-16-21:20 (RUFU-1444):
  Negative control: a transport-unavailable refusal persists its reason class and invents NOTHING —
  no holder fields, no measurements the producer never attached.
  */
  it("persists a transport-unavailable refusal without inventing holder fields", async () => {
    const fixture = createPersistedStore(createTask());
    const promptPath = join(root, ".fusion", "tasks", "FN-8911", "PROMPT.md");
    await mkdir(join(root, ".fusion", "tasks", "FN-8911"), { recursive: true });
    await writeFile(promptPath, "# Direct PostgreSQL plan\n", "utf8");

    mockPromptWithFallback.mockResolvedValueOnce(undefined);
    (fixture.store.lockCurrentPlanWhilePlanningLocked as ReturnType<typeof vi.fn>).mockRejectedValue(
      new PlanningLifecycleLockTransportError(
        "Planning lifecycle lock session setup timed out after 5000ms",
        { phase: "session setup", reason: "transport-unavailable" },
      ),
    );
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());

    const marker = fixture.task().planningFailure?.lifecycleLockTransport;
    expect(marker).toMatchObject({
      message: "Planning lifecycle lock session setup timed out after 5000ms",
      reason: "transport-unavailable",
    });
    expect(marker?.holderLabel).toBeUndefined();
    expect(marker?.holderPid).toBeUndefined();
    expect(marker?.budgetMs).toBeUndefined();
    expect(marker?.waitedMs).toBeUndefined();
    expect(fixture.logs.join("\n")).not.toContain("holder=");
  });

  it("keeps the ordinary unchanged-PROMPT verdict when no persisted transport marker exists", async () => {
    const fixture = createPersistedStore(createTask({ customFields: { unrelated: "preserve-me" } }));
    const promptPath = join(root, ".fusion", "tasks", "FN-8911", "PROMPT.md");
    await mkdir(join(root, ".fusion", "tasks", "FN-8911"), { recursive: true });
    /*
    FNXC:PlannerNoopRelease 2026-11-11-22:54 (RUFU-527):
    This case owns the UNCLASSIFIED unchanged-spec verdict, so its retained spec must not be one the
    widened release door would let go. Prose-only content now releases on its own merits; the
    out-of-range `(depends:)` token keeps the card on the ordinary failure verdict deterministically.
    */
    await writeFile(promptPath, "# Existing plan\n\n### Step 24 (depends: 2): Uses an absent prerequisite\n", "utf8");

    mockPromptWithFallback.mockResolvedValue(undefined);
    (fixture.store.lockCurrentPlanWhilePlanningLocked as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());

    expect(fixture.logs.join("\n")).toContain("Planner did not update the authoritative PROMPT.md");
    expect(fixture.logs.join("\n")).not.toContain("Planning lifecycle lock transport failure recorded at");
  });
});
