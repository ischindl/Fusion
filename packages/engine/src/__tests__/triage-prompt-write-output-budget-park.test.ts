/*
FNXC:PromptWriteOutputBudget 2026-11-30-08:25 (RUFU-1067):
THE RUFU-1067 SYMPTOM FIXTURE.

The reported failure: 226 `fn_task_prompt_write` refusals on one card in 13.5 hours (first
00:08:29Z, last 13:44:53Z on 2026-11-16), the card `todo` with `status: planning` and a 59 973 B
specification that had already been approved at 09:45:52Z, while a second card waited on its file scope.
The refusal is authored by the RUNTIME — the writer is never reached — so on the base commit this fixture's
first assertion is not "N passes wrote N lines", it is "a classification exists at all", and that is what
makes it honestly red before the fix rather than trivially green (a repro that counts reconcile passes
passes on HEAD, which is the RUFU-785 trap this spec forbids).

Four things had to become true, and each is asserted against the real seam:
  (a) the attempt is CLASSIFIED — `describeUnwrittenPlanArtifact` names the oversized-document cause
      instead of blaming the planner for a plan it did write;
  (b) the card carries ONE History sentence an operator reads;
  (c) a park with the sentinel appears at the declared ceiling, and nowhere earlier;
  (d) ONE bounded audit row lands, and a hostile sink cannot change the disposition it records.

The precedence half is just as load-bearing: a card whose unchanged specification is releasable — including
one whose durable bytes still hash to the fingerprint the operator approved — releases forward and is charged
NOTHING. Parking a card that had already finished planning, on the strength of a write failure it never
depended on, would be the same mistake in the other direction.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  buildManualRetryResetPatch,
  PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY,
  computePlanApprovalFingerprint,
  type Settings,
  type Task,
  type TaskPromptWriteOutputBudgetEpisode,
  type TaskStore,
} from "@fusion/core";

const { mockCreateFnAgent, mockPromptWithFallback } = vi.hoisted(() => ({
  mockCreateFnAgent: vi.fn(),
  mockPromptWithFallback: vi.fn(),
}));

vi.mock("../pi.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pi.js")>();
  return { ...actual, createFnAgent: mockCreateFnAgent, promptWithFallback: mockPromptWithFallback };
});

import { TriageProcessor, describeUnwrittenPlanArtifact } from "../triage.js";
import {
  advancePromptWriteOutputBudgetEpisode,
  buildPromptWriteOutputBudgetError,
  isPromptWriteOutputBudgetParkError,
  PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED,
  PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
  promptWriteOutputBudgetPatch,
  readPromptWriteOutputBudgetEpisode,
} from "../healing/prompt-write-output-budget.js";

const TASK_ID = "RUFU-1044";
const TASK_TITLE = "Plan a lane fix that must republish its own oversized spec";
const TASK_DESCRIPTION = "The planner must rewrite a specification larger than one assistant message.";

/** The runtime's verbatim refusal, JSON-encoded exactly as `AgentLogger.onToolEnd` stores `detail`. */
const RUNTIME_SENTENCE = 'Tool call "fn_task_prompt_write" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.';

/** Complete, deterministically valid, releasable-on-its-own-merits specification. */
const RELEASEABLE_SPEC = "# Plan\n\n## What This Delivers\n\nShip the bound.\n";
/** Unchanged content the release door will not accept, so the failure verdict is what runs. */
const UNRELEASEABLE_SPEC = "# Plan\n\n### Step 24 (depends: 2): Uses an absent prerequisite\n\nShip the bound.\n";

/**
 * A log reader that answers with `count` verbatim refusuns. Built as a factory, not a constant array,
 * because the detector bounds its scan by the ATTEMPT's own start instant: rows frozen at fixture-build
 * time are all older than the attempt they are supposed to incriminate, and the correct answer to that
 * fixture is zero - the detector would be wrong to count them.
 */
function truncationRows(count: number) {
  return () => Array.from({ length: count }, () => ({
    timestamp: new Date().toISOString(),
    taskId: TASK_ID,
    text: "fn_task_prompt_write",
    type: "tool_error" as const,
    detail: JSON.stringify({ content: [{ type: "text", text: RUNTIME_SENTENCE }], isError: true }),
  }));
}

interface HarnessOptions {
  settings?: Partial<Settings>;
  /** What `getAgentLogs` answers with, produced per call. */
  logRows?: () => Array<{ timestamp: string; taskId: string; text: string; type: string; detail?: string }>;
  /** When false the store cannot record audit at all — the sink-health arm. */
  auditSink?: boolean;
  auditThrows?: boolean;
}

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: TASK_TITLE,
    description: TASK_DESCRIPTION,
    column: "triage",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-16T00:00:00.000Z",
    updatedAt: "2026-11-16T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function createHarness(initialTask: Task, options: HarnessOptions = {}) {
  let persisted = initialTask;
  const entries: Array<{ action: string; outcome?: string }> = [];
  const audits: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  const moves: string[] = [];

  const applyPatch = (patch: Record<string, unknown>) => {
    const { sourceMetadataPatch, ...rest } = patch as { sourceMetadataPatch?: Record<string, unknown> } & Record<string, unknown>;
    persisted = { ...persisted, ...rest } as Task;
    if (sourceMetadataPatch) {
      const next = { ...(persisted.sourceMetadata ?? {}) } as Record<string, unknown>;
      for (const [key, value] of Object.entries(sourceMetadataPatch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      persisted = { ...persisted, sourceMetadata: next } as Task;
    }
  };
  const update = async (_id: string, patch: Record<string, unknown>) => {
    applyPatch(patch);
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
      ...(options.settings ?? {}),
    } as Settings)),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    updateTask: vi.fn(update),
    updateTaskUnlocked: vi.fn(update),
    updateTaskAtomic: vi.fn(async (...args: unknown[]) => {
      const [, patcher] = args as [string, (live: Task) => Record<string, unknown> | null];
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
      entries.push({ action, outcome });
      persisted = { ...persisted, log: [...(persisted.log ?? []), { action, outcome, timestamp: new Date().toISOString() }] } as Task;
    }),
    logEntryOnce: vi.fn(async (_id: string, input: { action: string; outcome?: string; dedupeKey: string }) => {
      if (entries.some((entry) => entry.action === input.action)) return false;
      entries.push({ action: input.action, outcome: input.outcome });
      persisted = { ...persisted, log: [...(persisted.log ?? []), { action: input.action, outcome: input.outcome, timestamp: new Date().toISOString() }] } as Task;
      return true;
    }),
    moveTask: vi.fn(async (_id: string, column: string) => { moves.push(column); persisted = { ...persisted, column } as Task; return persisted; }),
    moveTaskInternal: vi.fn(async (_id: string, column: string) => { moves.push(column); persisted = { ...persisted, column } as Task; return persisted; }),
    moveTaskIf: vi.fn(async (_id: string, column: string, guard: (live: Task) => boolean) => {
      if (!guard(persisted)) return { moved: false, task: persisted };
      moves.push(column);
      persisted = { ...persisted, column } as Task;
      return { moved: true, task: persisted };
    }),
    appendAgentLog: vi.fn(async () => undefined),
    getAgentLogs: vi.fn(async () => options.logRows?.() ?? []),
    listTasks: vi.fn(async () => []),
    findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    recordActivity: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async (input: { mutationType: string; metadata: Record<string, unknown> }) => {
      if (options.auditThrows) throw new Error("audit store unreachable");
      audits.push({ mutationType: input.mutationType, metadata: input.metadata });
    }),
    parseDependenciesFromPrompt: vi.fn(async () => []),
    parseStepsFromPrompt: vi.fn(async () => []),
    parseFileScopeFromPrompt: vi.fn(async () => []),
    on: vi.fn(),
    emit: vi.fn(),
  } as unknown as TaskStore;
  if (options.auditSink === false) delete (store as Record<string, unknown>).recordRunAuditEvent;

  return {
    store,
    task: () => persisted,
    entries,
    audits,
    moves,
    episode: () => readPromptWriteOutputBudgetEpisode(persisted),
  };
}

let root = "";
let promptPath = "";

/** One planner session that writes nothing — the shape all 226 of RUFU-1044's attempts had. */
async function runSession(harness: ReturnType<typeof createHarness>) {
  await new TriageProcessor(harness.store, root).specifyTask(harness.task());
}

/*
FNXC:PlanAdmissionLiveRow 2026-12-18-08:30 (RUFU-533 fixture repair, pre-existing base defect):
This file drove back-to-back sessions since before RUFU-752, when the live-row admission chokepoint
refused the SECOND and later `specifyTask` calls with "planning admission refused at the live-row
chokepoint (recovery-backoff)": every failed session's retry hold writes a future `nextRecoveryAt`,
and admission refuses a planning dispatch while that stamp is in the future. Measured on the base
commit (HEAD `d1c70c108d`, pristine `triage.ts`): the two multi-session cases below were already red
before RUFU-533 touched anything, because the episode could never advance past its first session.
The production sequence is "backoff elapses, the next poll re-admits" — the same sanctioned elapse
`drivePlannerSessions` in `triage-plan-review-session-failure-loop.test.ts` uses. This helper is that
elapse; no assertion is weakened.
*/
async function runSessionAfterBackoffElapsed(harness: ReturnType<typeof createHarness>) {
  await harness.store.updateTask(harness.task().id, {
    nextRecoveryAt: new Date(Date.now() - 1_000).toISOString(),
  });
  await runSession(harness);
}

const parkRows = (audits: Array<{ mutationType: string }>) =>
  audits.filter((row) => row.mutationType === "task:prompt-write-output-budget-parked");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rufu-1067-prompt-write-budget-"));
  promptPath = join(root, ".fusion", "tasks", TASK_ID, "PROMPT.md");
  await mkdir(join(root, ".fusion", "tasks", TASK_ID), { recursive: true });
  mockCreateFnAgent.mockResolvedValue({
    session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: { getLeafId: vi.fn(() => null), navigateTree: vi.fn() } },
  });
  mockPromptWithFallback.mockResolvedValue(undefined);
});

afterEach(async () => {
  mockCreateFnAgent.mockReset();
  mockPromptWithFallback.mockReset();
  await rm(root, { recursive: true, force: true });
});

describe("prompt-write output-budget park (RUFU-1067 symptom fixture)", () => {
  it("(a) names the oversized-document cause instead of blaming the planner", () => {
    // The base sentence is what an operator of the RUFU-1044 card read 226 times.
    const before = describeUnwrittenPlanArtifact(`${TASK_ID}:1`, []);
    expect(before).toContain("Planner did not update the authoritative PROMPT.md");
    expect(before).not.toContain("output budget");

    const named = describeUnwrittenPlanArtifact(`${TASK_ID}:1`, [], 3);
    expect(named).toContain("the spec writer was never reached because the response hit the author's output budget");
    expect(named).toContain("promptWriteOutputBudget x3");
    // A fixed token plus a count: the runtime's sentence never enters the card's error string.
    expect(named).not.toContain("the response hit the output token limit");
  });

  it("(b)+(c)+(d) parks at exactly the ceiling with one History line and one audit row, in the planning lane", async () => {
    await writeFile(promptPath, UNRELEASEABLE_SPEC, "utf8");
    const harness = createHarness(createTask({ workflowStepResults: [] }), { logRows: truncationRows(1) });

    // One and two attempts: the episode grows and the ordinary rebound keeps its own cadence.
    let borrowedBefore: number | null | undefined;
    for (let attempt = 1; attempt < PROMPT_WRITE_OUTPUT_BUDGET_LIMIT; attempt += 1) {
      if (attempt > 1) await runSessionAfterBackoffElapsed(harness);
      else await runSession(harness);
      const episode = harness.episode();
      expect(episode?.truncationCount).toBe(attempt);
      expect(episode?.escalation).toBe("hold");
      expect(harness.task().status).not.toBe("failed");
      expect(harness.task().error ?? null).toBeNull();
      borrowedBefore = harness.task().recoveryRetryCount;
    }
    expect(borrowedBefore).toBeGreaterThan(0);
    expect(parkRows(harness.audits)).toHaveLength(0);

    // The third attempt is the one the declared ceiling stops.
    await runSessionAfterBackoffElapsed(harness);
    const parked = harness.task();
    expect(parked.status).toBe("failed");
    expect(isPromptWriteOutputBudgetParkError(parked.error)).toBe(true);
    expect(parked.error?.startsWith(PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED)).toBe(true);
    // The remedy it names is the staged channel, never a provider knob.
    expect(parked.error).toContain('stage "start"');

    // One History sentence, and no fourth attempt inflates it.
    const parkLines = harness.entries.filter((entry) => entry.action.includes("never reached the writer"));
    expect(parkLines).toHaveLength(1);
    // One bounded audit row.
    expect(parkRows(harness.audits)).toHaveLength(1);
    expect(parkRows(harness.audits)[0]?.metadata).toMatchObject({
      taskId: TASK_ID,
      truncationCount: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
      attemptLimit: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
      outcome: "parked",
    });

    // Lifecycle containment: no column move, no pause, and no borrowed counter spent or cleared. The
    // cadence holds on attempts 1 and 2 legitimately advanced `recoveryRetryCount`; the PARK may not
    // touch it, because the same field is written by planning's stale-branch recovery, the executor's
    // worktree path, triage's budget, and `recordRetry` (RUFU-395's rule, seventh restatement).
    expect(harness.moves).toHaveLength(0);
    expect(parked.column).toBe("triage");
    expect(parked.paused ?? false).toBe(false);
    expect(parked.recoveryRetryCount).toBe(borrowedBefore);
    expect(parked.nextRecoveryAt).toBeNull();

    // A fourth dispatch over the same bytes neither re-parks nor re-narrates.
    await runSession(harness);
    expect(harness.episode()?.truncationCount).toBe(PROMPT_WRITE_OUTPUT_BUDGET_LIMIT);
    expect(harness.entries.filter((entry) => entry.action.includes("never reached the writer"))).toHaveLength(1);
    expect(parkRows(harness.audits)).toHaveLength(1);
  });

  it("release-forward wins over the charge for an unchanged spec that is releasable on its own merits", async () => {
    await writeFile(promptPath, RELEASEABLE_SPEC, "utf8");
    const harness = createHarness(createTask({ workflowStepResults: [] }), { logRows: truncationRows(4) });

    await runSession(harness);

    expect(harness.episode()).toBeNull();
    expect(harness.task().status).not.toBe("failed");
    expect(harness.moves).toHaveLength(1);
    expect(parkRows(harness.audits)).toHaveLength(0);
  });

  it("charges nothing when the durable bytes still hash to the fingerprint the operator approved", async () => {
    // The RUFU-1044 row exactly: spec approved, planner unable to re-emit it, card waiting to move.
    await writeFile(promptPath, UNRELEASEABLE_SPEC, "utf8");
    const harness = createHarness(
      createTask({ workflowStepResults: [], approvedPlanFingerprint: computePlanApprovalFingerprint(UNRELEASEABLE_SPEC) }),
      { logRows: truncationRows(4) },
    );

    await runSession(harness);

    expect(harness.episode()).toBeNull();
    expect(harness.task().status).not.toBe("failed");
    expect(parkRows(harness.audits)).toHaveLength(0);
  });

  it("does not attribute a spec the attempt actually rewrote", async () => {
    await writeFile(promptPath, UNRELEASEABLE_SPEC, "utf8");
    const harness = createHarness(createTask({ workflowStepResults: [] }), { logRows: truncationRows(4) });
    // A planner that DID publish this attempt: the truncation rows are stale history, not this attempt.
    harness.store.getAgentLogs = vi.fn(async () => [{
      timestamp: "2020-01-01T00:00:00.000Z",
      taskId: TASK_ID,
      text: "fn_task_prompt_write",
      type: "tool_error",
      detail: RUNTIME_SENTENCE,
    }]) as never;

    await runSession(harness);

    expect(harness.episode()).toBeNull();
  });

  it("an absent or hostile audit sink cannot change the disposition it records", async () => {
    for (const sink of [{ auditSink: false }, { auditThrows: true }] as const) {
      await rm(promptPath, { force: true });
      await writeFile(promptPath, UNRELEASEABLE_SPEC, "utf8");
      const harness = createHarness(createTask({ workflowStepResults: [] }), { logRows: truncationRows(1), ...sink });
      for (let attempt = 0; attempt < PROMPT_WRITE_OUTPUT_BUDGET_LIMIT; attempt += 1) {
        if (attempt > 0) await runSessionAfterBackoffElapsed(harness);
        else await runSession(harness);
      }
      expect(harness.task().status).toBe("failed");
      expect(isPromptWriteOutputBudgetParkError(harness.task().error)).toBe(true);
      expect(harness.moves).toHaveLength(0);
    }
  });

  it("operator Retry clears the episode the park reads, so one Retry really buys the whole budget", async () => {
    // The RUFU-395 pairing rule, asserted against the number this park actually reads.
    const patch = buildManualRetryResetPatch();
    expect(patch.sourceMetadataPatch).toMatchObject({ [PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY]: null });

    // And the episode the retry clears is the same one the park wrote: same key literal, not a copy.
    const episode = advancePromptWriteOutputBudgetEpisode(undefined, { specContent: UNRELEASEABLE_SPEC }).episode;
    const written = promptWriteOutputBudgetPatch(episode).sourceMetadataPatch;
    expect(Object.keys(written)).toEqual([PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY]);
    const readBack = readPromptWriteOutputBudgetEpisode({
      sourceMetadata: written as Record<string, TaskPromptWriteOutputBudgetEpisode>,
    } as Task);
    expect(readBack?.truncationCount).toBe(1);
    // The sentinel discriminator agrees with the writer's own builder.
    expect(isPromptWriteOutputBudgetParkError(buildPromptWriteOutputBudgetError({ attempts: 1, specBytes: 1, limit: 3 }))).toBe(true);
  });
});
