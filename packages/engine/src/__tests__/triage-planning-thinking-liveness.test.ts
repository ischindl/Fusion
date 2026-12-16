/*
FNXC:ThinkingLiveness 2026-12-14-05:30 (RUFU-1242):
Reachability proof on the lane where the death was measured: the planning session built by
TriageProcessor.specifyTask must tee its thinking deltas through StuckTaskDetector.recordLiveness
(liveness only) while its visible text keeps the existing recordActivity(producing) beat. The
harness is the triage-planning-worktree-session-registration.test.ts pattern: pi.js's createFnAgent
is mocked, the session options are captured, and the captured callbacks are invoked directly.

Pre-fix shape (the reported kill): onThinking was the bare `agentLogger.onThinking` reference, so
a thinking-only stream reached the agent log and nothing else - zero detector signals - and the
session was terminated with reason=inactivity past taskStuckTimeoutMs.
*/
import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskDetail, TaskStore } from "@fusion/core";
import { activeSessionRegistry } from "../agents/active-session-registry.js";
import { TriageProcessor } from "../triage.js";

const { mockCreateFnAgent, mockPromptWithFallback } = vi.hoisted(() => ({
  mockCreateFnAgent: vi.fn(),
  mockPromptWithFallback: vi.fn(),
}));

vi.mock("../reviewer.js", () => ({ reviewStep: vi.fn() }));
vi.mock("../pi.js", () => {
  class ModelFallbackExhaustedError extends Error {}
  return {
    ModelFallbackExhaustedError,
    createFnAgent: mockCreateFnAgent,
    describeModel: vi.fn().mockReturnValue("mock-model"),
    formatModelMarkerDetails: vi.fn((model: string) => model),
    promptWithFallback: mockPromptWithFallback,
  };
});
vi.mock("@fusion/core", async (importOriginal) => {
  const { createEngineCoreMock } = await import("../test/mockCore.js");
  const original = await importOriginal<typeof import("@fusion/core")>();
  return createEngineCoreMock(() => Promise.resolve(original));
});

const ROOT_DIR = "/tmp/fn-1242-root";

function createTask(): Task {
  return {
    id: "RUFU-1242",
    description: "Thinking-only planning stream must stay alive",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
  };
}

function createStore(task: Task): TaskStore {
  return {
    getRootDir: vi.fn().mockReturnValue(ROOT_DIR),
    getTask: vi.fn().mockResolvedValue({ ...task, prompt: "", attachments: [], comments: [] } as TaskDetail),
    listTasks: vi.fn().mockResolvedValue([]),
    createTask: vi.fn(), moveTask: vi.fn(), updateTask: vi.fn().mockResolvedValue(undefined), deleteTask: vi.fn(), mergeTask: vi.fn(),
    getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 12, maxWorktrees: 4, pollIntervalMs: 10000, groupOverlappingFiles: false, autoMerge: true } as Settings),
    updateSettings: vi.fn(), logEntry: vi.fn().mockResolvedValue(undefined), appendAgentLog: vi.fn().mockResolvedValue(undefined),
    getAgentLogs: vi.fn().mockResolvedValue([]), addSteeringComment: vi.fn(), parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    parseStepsFromPrompt: vi.fn().mockResolvedValue([]), parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
    getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined), getWorkflowDefinition: vi.fn().mockResolvedValue(undefined), on: vi.fn(), emit: vi.fn(),
  } as unknown as TaskStore;
}

describe("planner-lane thinking liveness (RUFU-1242)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeSessionRegistry.unregisterPath(ROOT_DIR);
  });

  afterEach(async () => {
    await rm(ROOT_DIR, { recursive: true, force: true });
  });

  it("tees thinking deltas through recordLiveness and keeps the text beat on recordActivity", async () => {
    const task = createTask();
    const store = createStore(task);
    const recordLiveness = vi.fn();
    const recordActivity = vi.fn();

    let capturedOptions: Record<string, unknown> | undefined;
    mockCreateFnAgent.mockImplementationOnce(async (options: Record<string, unknown>) => {
      capturedOptions = options;
      return {
        session: {
          state: {},
          sessionManager: { getLeafId: vi.fn().mockReturnValue(null) },
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      };
    });
    mockPromptWithFallback.mockResolvedValueOnce(undefined);

    await new TriageProcessor(store, ROOT_DIR, {
      stuckTaskDetector: {
        trackTask: vi.fn(),
        untrackTask: vi.fn(),
        recordActivity,
        recordLiveness,
      } as never,
    }).specifyTask(task);

    expect(capturedOptions).toBeDefined();
    const onThinking = capturedOptions!.onThinking as (delta: string) => void;
    const onText = capturedOptions!.onText as (text: string) => void;
    expect(typeof onThinking).toBe("function");
    expect(typeof onText).toBe("function");

    // specifyTask itself fires the track-time beat and the prompt-start awaiting-model bracket;
    // clear those so the assertions below measure only the captured session callbacks.
    recordActivity.mockClear();
    recordLiveness.mockClear();

    // The reported shape: a reasoning delta. It must be a liveness touch and NOTHING else -
    // zero recordActivity calls, so a thinking stream can never grow the loop-volume counter.
    onThinking("reasoning delta");
    expect(recordLiveness).toHaveBeenCalledTimes(1);
    expect(recordLiveness).toHaveBeenCalledWith(task.id);
    expect(recordActivity).not.toHaveBeenCalled();

    // A second thinking delta keeps pulsing liveness (one touch per delta, as the fix specifies).
    onThinking("more reasoning");
    expect(recordLiveness).toHaveBeenCalledTimes(2);
    expect(recordActivity).not.toHaveBeenCalled();

    // The text/tool semantics the reporter demanded stay byte-identical: a visible delta still
    // records exactly one recordActivity beat with the RUFU-901 producing phase.
    onText("visible");
    expect(recordActivity).toHaveBeenCalledTimes(1);
    expect(recordActivity).toHaveBeenCalledWith(task.id, { phase: "producing" });
    // The text beat must not have added a liveness touch of its own.
    expect(recordLiveness).toHaveBeenCalledTimes(2);
  });
});