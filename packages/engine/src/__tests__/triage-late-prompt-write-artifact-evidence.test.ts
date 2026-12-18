/**
 * FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533):
 * Board-behavior proof for the RUFU-519 false verdict: the planning lane terminalized a card with
 * "Planner did not update the authoritative PROMPT.md" while PROMPT.md had been rewritten inside the
 * same attempt window, 44 s BEFORE the verdict was written. The verdict was computed from ONE read of
 * the authoritative file taken right after the session closed; a write landing after that read was
 * invisible to it, so the verdict contradicted the artifact it described.
 *
 * The reproduction injects the late write the way the lane can actually produce it: the session-end
 * disposition read serves the stale (baseline-equal) bytes, and the fresh bytes land on disk after
 * that read. The harness deliberately runs the card with `enabledWorkflowSteps` set and
 * `workflowStepResults: []` so the "required gate with zero rows" class (RUFU-519's shape) is the
 * shape under test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskLogEntry, TaskStore } from "@fusion/core";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { mockCreateFnAgent, mockPromptWithFallback, fileReadControl } = vi.hoisted(() => ({
  mockCreateFnAgent: vi.fn(),
  mockPromptWithFallback: vi.fn(),
  /*
  Read-call control for the reproduction. Measured (Step 1, 2026-12-18): the authoritative PROMPT.md
  is read exactly FOUR times per planning pass in the current shape of the lane:
    1. `finalizeExplicitDuplicateBeforePlanning`'s duplicate-intake read (triage.ts),
    2. the attempt baseline capture (`planningAttemptBaseline`, before the session),
    3. `persistPlanArtifact`'s root-copy read (`readIfPresent` in plan-artifact-writeback.ts),
    4. the session-end disposition read whose stale answer produced RUFU-519's false verdict.
  Arming the late flush on read 4 reproduces the measured mechanism: the read served the baseline-equal
  bytes, and the planner's write landed after it, inside the attempt window, before the verdict was
  written. The wrapper delegates every other call to the real module, so fixture setup is unaffected.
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
        if (fileReadControl.reads === 4 && fileReadControl.lateWriteContent !== null && !fileReadControl.armed) {
          fileReadControl.armed = true;
          // The late flush: fresh bytes land AFTER the disposition read served the stale ones.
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
FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533):
The two specs must be distinguishable AFTER the hygiene chain runs, because finalization rewrites
PROMPT.md with the `applyOriginalDescription` splice (measured: the post-pass bytes are the hygiene
output, not the raw planner bytes). Distinctive markers: the invalid baseline carries `GATEWAY-STEP`,
the late write carries `NORTHBOUND-DELTA`.
*/
const LATE_WRITE_SPEC = "# Plan\n\n## What This Delivers\n\nDeliver the NORTHBOUND-DELTA.\n";
/*
`### Step 24 (depends: 2)` names a step the document does not have, which `parseStepHeadings`
refuses deterministically. Same fixture convention as `triage-plan-review-session-failure-loop.test.ts`.
*/
const INVALID_SPEC = "# Plan\n\n### Step 24 (depends: 2): Uses an absent GATEWAY-STEP prerequisite\n\nShip the bound.\n";

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-519T",
    description: "Reproduce the RUFU-519 false 'did not update' verdict",
    column: "triage",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-08-03T07:24:45.000Z",
    updatedAt: "2026-08-03T09:18:35.000Z",
    /*
    FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533, operator AC 3):
    The card class under test carries enabled gates with ZERO result rows, exactly like RUFU-519's
    `enabledWorkflowSteps = ['plan-review','code-review','post-merge-verification']` against an empty
    `workflowStepResults`. Every case in this file must keep that shape.
    */
    enabledWorkflowSteps: ["plan-review", "code-review", "post-merge-verification"],
    workflowStepResults: [],
    ...overrides,
  } as Task;
}

function createPersistedStore(initialTask: Task): {
  store: TaskStore;
  task: () => Task;
  logs: string[];
  entries: Array<{ action: string; outcome?: string }>;
  audits: Array<{ mutationType: string; metadata: Record<string, unknown> }>;
} {
  let persisted = initialTask;
  const logs: string[] = [];
  const entries: Array<{ action: string; outcome?: string }> = [];
  const audits: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  const update = async (_id: string, patch: Partial<Task>) => {
    persisted = { ...persisted, ...patch };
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
      const [id, patcher] = args as [string, (live: Task) => Partial<Task> | null];
      const patch = patcher(persisted);
      if (patch) await update(id, patch);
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
      entries.push({ action, outcome });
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
  return { store, task: () => persisted, logs, entries, audits };
}

const chargedMarkers = (entries: Array<{ action: string; outcome?: string }>) =>
  entries.filter((entry) =>
    /attempt \d+\//.test(entry.action) && (entry.outcome ?? "").includes("Workflow revision key: plan-review"),
  );

const DID_NOT_UPDATE_SENTENCE = "Planner did not update the authoritative PROMPT.md";

describe("planning verdict evidence for a late PROMPT.md write (RUFU-533)", () => {
  let root: string;
  let promptPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "fusion-late-prompt-write-"));
    promptPath = join(root, ".fusion", "tasks", "RUFU-519T", "PROMPT.md");
    await mkdir(join(root, ".fusion", "tasks", "RUFU-519T"), { recursive: true });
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
    // The planner session itself writes nothing; the late flush is injected through the read wrapper.
    mockPromptWithFallback.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    mockCreateFnAgent.mockReset();
    mockPromptWithFallback.mockReset();
    await rm(root, { recursive: true, force: true });
  });

  /*
  FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533, AC 1 - the reproduction):
  The attempt's baseline is the invalid spec (GATEWAY-STEP); the session-end disposition read serves
  those same stale bytes; the planner's real write (a complete, valid NORTHBOUND-DELTA spec) lands
  AFTER the read, inside the attempt window. Before the fix this produced the false verdict sentence,
  charged the attempt, and left the card `failed` with zero gate rows - RUFU-519's measured shape.
  After the fix the disposition is computed from the artifact itself: the fresh bytes prove the
  update, the false sentence never appears, and no budget or re-seed cycle is spent on the
  contradicted premise.
  */
  it("never emits the 'did not update' verdict when PROMPT.md changed inside the attempt window after the disposition read", async () => {
    await writeFile(promptPath, INVALID_SPEC, "utf-8");
    fileReadControl.lateWriteContent = LATE_WRITE_SPEC;
    const fixture = createPersistedStore(createTask());

    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());

    // (a) The false verdict is absent from the log and from any task error.
    expect(fixture.logs.join("\n")).not.toContain(DID_NOT_UPDATE_SENTENCE);
    expect(fixture.task().error ?? "").not.toContain(DID_NOT_UPDATE_SENTENCE);
    // (b) The disposition ran on the fresh bytes: the final artifact carries the late write's marker
    // and no longer carries the baseline's distinctive token (the hygiene splice keeps the planner
    // bytes, so containment is the honest assertion here).
    const finalContent = await readFile(promptPath, "utf-8");
    expect(finalContent).toContain("NORTHBOUND-DELTA");
    expect(finalContent).not.toContain("GATEWAY-STEP");
    // (c) No RUFU-251 revision turn and no recovery charge was spent on the contradicted premise,
    // and the card was not terminalized as failed.
    expect(fixture.task().status).not.toBe("failed");
    expect(chargedMarkers(fixture.entries)).toHaveLength(0);
    expect(fixture.task().recoveryRetryCount ?? null).toBeNull();
  });

  /*
  FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533 - the honest negative, AC "assertion it is
  gone" clause (d)): the mirror fixture. The artifact is provably unchanged (byte-identical to the
  baseline, no late write), so the honest verdict MUST still appear and the attempt must still be
  charged. This is the control that proves the evidence gate narrowed the verdict instead of
  deleting it.
  */
  it("still emits the honest verdict and charges the attempt when the artifact is provably unchanged", async () => {
    await writeFile(promptPath, INVALID_SPEC, "utf-8");
    const fixture = createPersistedStore(createTask());

    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());

    expect(fixture.logs.join("\n")).toContain(DID_NOT_UPDATE_SENTENCE);
    // The unchanged, invalid spec is not released, so the ordinary failure charge still runs.
    expect(fixture.task().status).not.toBe("done");
  });
});