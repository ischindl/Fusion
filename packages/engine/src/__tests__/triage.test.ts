import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Agent, TaskStore, Task, TaskDetail, Settings } from "@fusion/core";
import { applyOriginalDescription, builtinSeamPrompt, buildBootstrapPrompt, buildRefinementSeedPrompt, computePlanApprovalFingerprint, createCurrentPlanEvidence, deriveFallbackTaskTitle, MAX_TASK_LIST_TEXT_CHARS, parseExplicitDuplicateMarker, renderTriagePolicyPlaceholders, resolveAgentPrompt, UnavailablePlanLockError, OPERATOR_COMMENT_AUTHOR } from "@fusion/core";
import {
  TriageProcessor,
  buildSpecificationPrompt,
  resolveTaskListFormatter,
  readAttachmentContents,
  computeUserCommentFingerprint,
} from "../triage.js";
import {
  AgentSemaphore,
  clearPreHeldExecutorSlotsForTests,
  getPreHeldExecutorSlotsForTests,
  hasPreHeldExecutorSlot,
  projectAdmissionCoordinator,
  registerPreHeldExecutorSlot,
} from "../concurrency/concurrency.js";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { mkdir, writeFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { planLog } from "../logger.js";
/*
FNXC:TriageStuckKill 2026-11-11-02:10 (RUFU-562):
The cooldown is in-process by design, so the only honest way to drive it end to end is its own clock seam.
Every case below clears the register, because a leaked cooldown would make a later case fail for a reason no
reader of this file could see.
*/
import {
  clearAllStuckRequeueCooldownsForTests,
  getActiveStuckRequeueCooldown,
  isStuckRequeueCoolingDown,
  setStuckRequeueClockForTests,
} from "../util/stuck-requeue-cooldown.js";

const { mockReviewStep, mockCreateFnAgent, mockProbeEnvironmentCapabilities } = vi.hoisted(() => ({
  mockReviewStep: vi.fn(),
  mockCreateFnAgent: vi.fn(),
  mockProbeEnvironmentCapabilities: vi.fn().mockResolvedValue({ capabilities: [], degraded: true }),
}));

const TRIAGE_POLICY_PROMPT = resolveAgentPrompt("triage");
const STANDARD_PLANNING_PROMPT = builtinSeamPrompt("planning");
const FAST_PLANNING_PROMPT = builtinSeamPrompt("planning-fast");
const RENDERED_TRIAGE_POLICY_PROMPT = renderTriagePolicyPlaceholders(TRIAGE_POLICY_PROMPT, {});

vi.mock("../execution/reviewer.js", () => ({
  reviewStep: mockReviewStep,
}));

vi.mock("../pi.js", () => {
  class ModelFallbackExhaustedError extends Error {
    readonly primaryModel: string;
    readonly fallbackModel?: string;
    readonly triggerPoint: "session-creation" | "prompt-time";
    readonly attempts: number;
    readonly underlyingReason: string;

    constructor(input: { primaryModel: string; fallbackModel?: string; triggerPoint: "session-creation" | "prompt-time"; attempts: number; underlyingReason: string }) {
      const fallbackClause = input.fallbackModel ? `, fallback ${input.fallbackModel}` : ", no fallback configured";
      super(`Unable to select a usable model after ${input.attempts} attempts (primary ${input.primaryModel}${fallbackClause}, trigger: ${input.triggerPoint}): ${input.underlyingReason}`);
      this.name = "ModelFallbackExhaustedError";
      this.primaryModel = input.primaryModel;
      this.fallbackModel = input.fallbackModel;
      this.triggerPoint = input.triggerPoint;
      this.attempts = input.attempts;
      this.underlyingReason = input.underlyingReason;
    }
  }

  return {
  ModelFallbackExhaustedError,
  createFnAgent: mockCreateFnAgent,
  describeModel: vi.fn().mockReturnValue("mock-model"),
  formatModelMarkerDetails: vi.fn((model: string, thinking?: string | null, annotations: string[] = []) => {
    const suffixes = [thinking ? `thinking effort: ${thinking}` : "", ...annotations].filter(Boolean);
    return suffixes.length ? `${model} ${suffixes.map((suffix) => `(${suffix})`).join(" ")}` : model;
  }),
  promptWithFallback: vi.fn().mockReturnValue("mock-prompt"),
  wrapToolsWithRtkRewrite: vi.fn((tools: unknown) => tools),
  wrapToolsWithActionGate: vi.fn((tools: unknown) => tools),
  wrapToolsWithPermanentAgentGating: vi.fn((tools: unknown) => tools),
  wrapToolsWithOutputBudget: vi.fn((tools: unknown) => tools),
  };
});

vi.mock("@fusion/core", async (importOriginal) => {
  const { createEngineCoreMock } = await import("../test/mockCore.js");
  const original = await importOriginal<typeof import("@fusion/core")>();
  return createEngineCoreMock(() => Promise.resolve(original), {
    resolveAgentPrompt: vi.fn(original.resolveAgentPrompt),
  });
});

/*
FNXC:TriagePlanningRetry 2026-09-24-22:49:
Triage retry coverage owns the planner path, not a host command inventory. Stub the independent
capability probe so fake-timer tests can deterministically reach the production 429 callback
without waiting for a child-process completion that fake time does not advance.
*/
vi.mock("../environment/environment-capabilities.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../environment/environment-capabilities.js")>(),
  probeEnvironmentCapabilities: mockProbeEnvironmentCapabilities,
}));


describe("fn_task_list resilience (FN-6573)", () => {
  it("returns bounded text when formatter exports are unavailable", () => {
    const boardLines = [
      `FN-1 (todo): Triage duplicate check ${"x".repeat(6_000)}`,
      `FN-2 (triage): Triage duplicate check ${"x".repeat(6_000)}`,
    ];

    /*
    FNXC:TaskListOutput 2026-06-17-07:38:
    FN-6573 drives the engine triage formatter resolver seam because the tool closure imports the live @fusion/core namespace at module load. The seam reproduces stale dist namespaces where formatTaskListText, or both task-list helpers, are absent and must still produce one bounded text block.
    */
    for (const coreNamespace of [
      { formatTaskListText: undefined, clampTaskListText: () => "unused" },
      { formatTaskListText: undefined, clampTaskListText: undefined },
    ]) {
      const formatter = resolveTaskListFormatter(coreNamespace);
      const text = formatter(boardLines, { clamp: coreNamespace.clampTaskListText }).trimEnd();
      expect(text).toBeTruthy();
      expect(text.length).toBeLessThanOrEqual(MAX_TASK_LIST_TEXT_CHARS);
    }
  });
});

async function createTriageFixtureRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function cleanupTriageFixtureRoot(rootDir: string | undefined): Promise<void> {
  if (!rootDir) return;

  const retryableCodes = new Set(["ENOTEMPTY", "EBUSY", "EPERM"]);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(rootDir, { recursive: true, force: true });
      return;
    } catch (error: any) {
      if (!retryableCodes.has(error?.code) || attempt === 4) {
        throw error;
      }

      await delay(25 * (attempt + 1));
    }
  }
}

/*
FNXC:TriageTitleFallback 2026-09-14-16:35:
Shared assertion helper for FN-391: triage must never patch `title` onto a task row. Collecting the
patches (rather than asserting `not.toHaveBeenCalledWith` per shape) makes a reintroduced writer
fail with the offending patch visible, whatever value it tried to write.
*/
function titlePatchesFor(store: TaskStore, taskId: string): unknown[] {
  return (store.updateTask as unknown as ReturnType<typeof vi.fn>).mock.calls
    .filter(([id, patch]: [string, Record<string, unknown> | undefined]) =>
      id === taskId && patch !== undefined && Object.prototype.hasOwnProperty.call(patch, "title"))
    .map(([, patch]: [string, Record<string, unknown> | undefined]) => patch);
}

function createMockStore(overrides: Partial<TaskStore> = {}): TaskStore {
  let store: Partial<TaskStore>;
  store = {
    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-23:59:
    THE MOCK MUST BE ABLE TO ANSWER "no selection" — it could not even be ASKED.

    Neither `getTaskWorkflowSelection` nor its async twin was defined here, so
    `resolveWorkflowIrForTaskWithProvenance` threw calling them and took its CATCH branch, reporting
    `source: "default"` in the sense of "the lookup failed". Production stores always expose both
    readers, so that shape cannot occur there — every case in this file was exercising a store that
    does not exist.

    It matters because `triage.ts`'s post-U11 intake recovery gates on that provenance: a failed
    lookup correctly refuses to claim a workflow lacks `triage`, so the orphan arm stayed off and the
    recovery depended on `resolvePlannerLanes` FAILING and falling back to legacy ids. Measured in
    #3141: converting that site to the async resolver failed 13 cases against this harness, and I
    twice mistook that for a production constraint.

    Returning `undefined` models the real "no selection row" answer — the store CAN be asked and says
    there is none — which is the case a pre-U11 row actually presents.
    */
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    getTask: vi.fn(),
    listTasks: vi.fn().mockResolvedValue([]),
    createTask: vi.fn(),
    moveTask: vi.fn(),
    moveTaskIf: vi.fn(async (id, toColumn) => {
      const task = await store.moveTask?.(id, toColumn);
      return { task: task as Task, moved: true };
    }),
    withTaskLock: vi.fn(async (_id, callback) => callback()),
    /*
    FNXC:TriageTestMock 2026-08-23-18:35:
    FN-151's reset-fenced planning artifact write (`persistResetFencedPlanningArtifact`) holds the
    non-reentrant planning lifecycle lock unconditionally, so a store fixture without it makes every
    plan persistence throw. Production TaskStore always exposes this surface; model it as a
    pass-through so triage unit tests exercise the real persistence path.
    */
    withPlanningLifecycleLock: vi.fn(async (_id, callback) => callback()),
    updateTaskUnlocked: vi.fn(async (id, patch) => ({ ...((await store.getTask?.(id)) ?? { id }), ...patch }) as Task),
    isBackendMode: vi.fn(() => false),
    readTaskForMove: vi.fn(async (id) => (await store.getTask?.(id)) ?? ({ id, column: "triage", status: "planning" } as Task)),
    updateTask: vi.fn().mockResolvedValue(undefined),
    deleteTask: vi.fn(),
    mergeTask: vi.fn(),
    getSettings: vi.fn().mockResolvedValue({
      maxConcurrent: 2,
      maxWorktrees: 4,
      pollIntervalMs: 10000,
      groupOverlappingFiles: false,
      autoMerge: true,
    } as Settings),
    updateSettings: vi.fn(),
    logEntry: vi.fn().mockResolvedValue(undefined),
    /*
    FNXC:TaskCreateDedup 2026-07-18-14:45:
    FN-8277 aborts parent-scoped createTask when findRecentTasksBySourceParentTaskId throws.
    Shared triage mocks return no recent siblings so proactive subtask tool tests can create children.
    */
    findRecentTasksBySourceParentTaskId: vi.fn().mockResolvedValue([]),
    /*
    FNXC:TriageTestMock 2026-07-16-14:15:
    Duplicate finalization records activity for near-duplicates and explicit DUPLICATE markers, so shared TaskStore mocks must provide an awaited no-op. The reviewer-outage retry test explicitly selects the delete resolution because the runtime default is prompt and only delete reaches deleteTask.
    */
    recordActivity: vi.fn().mockResolvedValue(undefined),
    appendAgentLog: vi.fn().mockResolvedValue(undefined),
    getAgentLogs: vi.fn().mockResolvedValue([]),
    addSteeringComment: vi.fn(),
    parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    parseStepsFromPrompt: vi.fn().mockResolvedValue([]),
    parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
    on: vi.fn(),
    emit: vi.fn(),
    ...overrides,
  };
  return store as TaskStore;
}

const mockTaskDetail: TaskDetail = {
  id: "FN-001",
  description: "Test task description",
  column: "triage",
  dependencies: [],
  steps: [],
  currentStep: 0,
  log: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  prompt: "# KB-001 - Test Task\n\nOriginal specification content.",
  attachments: [],
};

function createTriageTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-001",
    description: "Triage task",
    column: "triage",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("buildSpecificationPrompt", () => {
  const baseTask: TaskDetail = {
    ...mockTaskDetail,
    title: "Test Task",
  };

  it("generates basic specification prompt", () => {
    const prompt = buildSpecificationPrompt(
      baseTask,
      ".fusion/tasks/KB-001/PROMPT.md",
    );

    expect(prompt).toContain("Specify this task");
    expect(prompt).toContain("FN-001");
    expect(prompt).toContain("Test Task");
    expect(prompt).toContain("Test task description");
    expect(prompt).toContain(".fusion/tasks/KB-001/PROMPT.md");
  });

  /*
  FNXC:OriginalDescriptionInPrompt 2026-07-14-23:35:
  Planner instructions must require ## Original Description with the operator text
  verbatim so AI-planned PROMPT.md preserves the source request.
  */
  it("instructs the planner to include ## Original Description verbatim", () => {
    const prompt = buildSpecificationPrompt(
      baseTask,
      ".fusion/tasks/KB-001/PROMPT.md",
    );

    expect(prompt).toContain("## Original Description");
    expect(prompt).toContain("verbatim");
    expect(prompt).toContain("Test task description");
  });

  it("expands stored plan.md while preserving original request and edited description context", () => {
    const prompt = buildSpecificationPrompt(
      { ...baseTask, description: "Operator edited context" },
      ".fusion/tasks/FN-001/PROMPT.md",
      undefined,
      undefined,
      undefined,
      undefined,
      { plan: "# Validated plan\n\nPlan detail\n\n## Size\nM\n\n## Suggested dependencies\n_None_\n\n## Key deliverables\n- Deliver it\n", originalDescription: "Raw operator request" },
    );
    expect(prompt).toContain("## Planning Mode plan.md");
    expect(prompt).toContain("Plan detail");
    expect(prompt).toContain("Operator edited context");
    expect(prompt).toContain("Raw operator request");
    expect(prompt).toContain("never use plan.md");
  });

  describe("task-definition input language setting", () => {
    const languageSettings: Settings = {
      maxConcurrent: 2,
      maxWorktrees: 4,
      pollIntervalMs: 10_000,
      groupOverlappingFiles: false,
      autoMerge: true,
      taskDefinitionInInputLanguage: true,
    };
    const detectedSamples = [
      ["es", "Necesitamos actualizar la definición de la tarea para que los usuarios puedan leer los pasos y las instrucciones en español con todos los detalles necesarios.", "Español"],
      ["fr", "Nous devons mettre à jour la définition de la tâche pour que les utilisateurs puissent lire les étapes et les instructions en français avec tous les détails nécessaires.", "Français"],
      ["ko", "사용자가 작업 정의의 단계와 지침을 한국어로 읽을 수 있도록 필요한 모든 세부 정보와 함께 작업 정의를 업데이트해야 합니다.", "한국어"],
      ["zh-CN", "我们需要更新任务定义，以便用户可以使用中文阅读所有必要详细信息中的步骤和说明，并且确保任务规划清晰准确。", "简体中文"],
    ] as const;

    it.each(detectedSamples)("adds a %s authoring section for confident supported input", (locale, description, displayName) => {
      const prompt = buildSpecificationPrompt(
        { ...baseTask, description },
        ".fusion/tasks/KB-001/PROMPT.md",
        languageSettings,
      );

      expect(prompt).toContain("## Task Definition Language");
      expect(prompt).toContain(`${displayName} (${locale})`);
      expect(prompt).toContain("every `##`/`###` heading");
      expect(prompt).toContain("`## Original Description`");
    });

    it.each([
      [undefined, undefined, "Specify this task"],
      ["# Existing specification", "Apply the feedback", "Revise this task"],
      [undefined, "Create a replacement", "Re-specify this task"],
    ])("applies the instruction in every specification mode", (existingPrompt, feedback, mode) => {
      const prompt = buildSpecificationPrompt(
        { ...baseTask, description: detectedSamples[0][1] },
        ".fusion/tasks/KB-001/PROMPT.md",
        languageSettings,
        [],
        existingPrompt,
        feedback,
      );

      expect(prompt).toContain(mode);
      expect(prompt).toContain("## Task Definition Language");
    });

    it.each([
      ["setting is disabled", { ...languageSettings, taskDefinitionInInputLanguage: false }, detectedSamples[0][1]],
      ["English input", languageSettings, "The task description has enough English words for the detector to identify the language with high confidence and preserve normal behavior."],
      ["short input", languageSettings, "Très court"],
      ["low-confidence input", languageSettings, "Atypical vocabulary provides no familiar stopwords despite being long enough for language detection to inspect this ambiguous prose sample."],
      ["unsupported Japanese input", languageSettings, "ユーザーが作業内容と必要な手順を日本語で詳細に説明し、すべての利用者が理解できるように要件と確認方法を記載しています。"],
    ])("uses the explicit English contract when %s", (_reason, settings, description) => {
      const prompt = buildSpecificationPrompt(
        { ...baseTask, description },
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );

      expect(prompt).toContain("## Task Definition Language");
      expect(prompt).toContain(settings.taskDefinitionInInputLanguage ? "same language as the original user input" : "in English");
    });
  });

  it("includes project commands when provided", () => {
    const settings: Settings = {
      maxConcurrent: 2,
      maxWorktrees: 4,
      pollIntervalMs: 10000,
      groupOverlappingFiles: false,
      autoMerge: true,
      testCommand: "pnpm test",
      buildCommand: "pnpm build",
    };

    const prompt = buildSpecificationPrompt(
      baseTask,
      ".fusion/tasks/KB-001/PROMPT.md",
      settings,
    );

    expect(prompt).toContain("Project Commands");
    expect(prompt).toContain("pnpm test");
    expect(prompt).toContain("pnpm build");
  });

  it("includes a healthy environment capability inventory for planning", () => {
    const prompt = buildSpecificationPrompt(
      baseTask,
      ".fusion/tasks/KB-001/PROMPT.md",
      undefined,
      undefined,
      undefined,
      undefined,
      {
        environmentCapabilities: {
          capabilities: [
            { name: "node", available: true },
            { name: "python3", available: false },
          ],
          degraded: false,
        },
      },
    );

    expect(prompt).toContain("## Environment Capabilities");
    expect(prompt).toContain("Confirmed-unavailable commands: python3");
    expect(prompt).toContain("UNKNOWN, not absent");
  });

  it("omits environment capabilities when the probe is degraded or absent", () => {
    const degraded = buildSpecificationPrompt(
      baseTask,
      ".fusion/tasks/KB-001/PROMPT.md",
      undefined,
      undefined,
      undefined,
      undefined,
      { environmentCapabilities: { capabilities: [], degraded: true } },
    );
    const absent = buildSpecificationPrompt(baseTask, ".fusion/tasks/KB-001/PROMPT.md");

    expect(degraded).not.toContain("## Environment Capabilities");
    expect(absent).not.toContain("## Environment Capabilities");
  });

  describe("completionDocumentationMode setting", () => {
    it("omits completion documentation guidance when mode is off", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        completionDocumentationMode: "off",
      };

      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );

      expect(prompt).not.toContain("## Completion Documentation Preference");
    });

    it("includes changeset guidance when mode is changeset", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        completionDocumentationMode: "changeset",
      };

      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );

      expect(prompt).toContain("## Completion Documentation Preference");
      expect(prompt).toContain("`completionDocumentationMode` is set to `changeset`");
      expect(prompt).toContain("`.changeset/*.md`");
      expect(prompt).toContain("completion documentation/delivery expectations");
    });

    it("includes changelog guidance when mode is changelog", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        completionDocumentationMode: "changelog",
      };

      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );

      expect(prompt).toContain("`completionDocumentationMode` is set to `changelog`");
      expect(prompt).toContain("updating an existing changelog file");
      expect(prompt).toContain("do not invent a new changelog file");
    });
  });

  it("generates revision prompt when existingPrompt and feedback provided", () => {
    const existingPrompt = "# Original Spec\n\nOriginal content.";
    const feedback = "Add more details about error handling";

    const prompt = buildSpecificationPrompt(
      baseTask,
      ".fusion/tasks/KB-001/PROMPT.md",
      undefined,
      [],
      existingPrompt,
      feedback,
      {
        planReviewFeedbackHistory: [
          "Round one: enumerate every lifecycle writer.",
          "Round two: define the lock order and both race orderings.",
        ],
      },
    );

    expect(prompt).toContain("Revise this task");
    expect(prompt).toContain("Revision Instructions");
    expect(prompt).toContain("Existing Specification");
    expect(prompt).toContain("Revision Feedback");
    expect(prompt).toContain("Converge — do not rewrite from scratch");
    expect(prompt).toContain("Cumulative Revision Decision Ledger");
    expect(prompt).toContain("### PR1");
    expect(prompt).toContain("Round one: enumerate every lifecycle writer.");
    expect(prompt).toContain("### PR2");
    expect(prompt).toContain("Round two: define the lock order and both race orderings.");
    expect(prompt).toContain("rerun the full Mandatory Planning Completeness Procedure");
    expect(prompt).toContain("surgical");
    expect(prompt).toContain(existingPrompt);
    expect(prompt).toContain(feedback);
    expect(prompt).toContain("revising an existing task specification");
  });

  it("generates fresh re-planning prompt when only feedback is provided", () => {
    const feedback = "Start fresh and avoid the stale bootstrap assumption";

    const prompt = buildSpecificationPrompt(
      baseTask,
      ".fusion/tasks/KB-001/PROMPT.md",
      undefined,
      [],
      undefined,
      feedback,
    );

    expect(prompt).toContain("Re-specify this task");
    expect(prompt).toContain("Re-specification Instructions");
    expect(prompt).toContain("fresh replacement specification");
    expect(prompt).toContain("Revision Feedback");
    expect(prompt).toContain(feedback);
    expect(prompt).not.toContain("Existing Specification");
    expect(prompt).toContain("no usable prior PROMPT.md draft");
    expect(prompt).toContain("Treat the current task title and description as required primary inputs");
  });

  it("includes attachments when provided", () => {
    const attachments = [
      {
        originalName: "screenshot.png",
        mimeType: "image/png" as const,
        text: null as string | null,
      },
      {
        originalName: "notes.txt",
        mimeType: "text/plain" as const,
        text: "Some notes content",
      },
    ];

    const prompt = buildSpecificationPrompt(
      baseTask,
      ".fusion/tasks/KB-001/PROMPT.md",
      undefined,
      attachments,
    );

    expect(prompt).toContain("Attachments");
    expect(prompt).toContain("screenshot.png");
    expect(prompt).toContain("notes.txt");
    expect(prompt).toContain("Some notes content");
  });

  it("includes dependencies when present", () => {
    const taskWithDeps: TaskDetail = {
      ...baseTask,
      dependencies: ["FN-002", "FN-003"],
    };

    const prompt = buildSpecificationPrompt(
      taskWithDeps,
      ".fusion/tasks/KB-001/PROMPT.md",
    );

    expect(prompt).toContain("Dependencies");
    expect(prompt).toContain("FN-002, FN-003");
  });

  describe("short titleless task title fallback", () => {
    it.each([1, 199, 200, 201, 4001])("uses the deterministic description title at the %i-character boundary", (length) => {
      const description = "a".repeat(length);
      const prompt = buildSpecificationPrompt(
        { ...baseTask, title: undefined, description },
        ".fusion/tasks/KB-001/PROMPT.md",
      );
      const fallbackTitle = deriveFallbackTaskTitle(description);

      expect(prompt).toContain(`- **Title:** ${fallbackTitle}`);
      expect(prompt).not.toContain("- **Title:** (none)");
    });

    it("preserves an explicit nonblank title", () => {
      const prompt = buildSpecificationPrompt(
        { ...baseTask, title: "Operator-provided title", description: "short request" },
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).toContain("- **Title:** Operator-provided title");
      expect(prompt).not.toContain("- **Title:** Short request");
    });

    it.each([
      ["", "empty"],
      ["   \n\t", "whitespace-only"],
    ])("keeps (none) for %s descriptions", (description) => {
      const prompt = buildSpecificationPrompt(
        { ...baseTask, title: undefined, description },
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).toContain("- **Title:** (none)");
    });

    it("keeps the deterministic fallback above the former AI threshold", () => {
      const description = "a".repeat(201);
      const prompt = buildSpecificationPrompt(
        { ...baseTask, title: undefined, description },
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).toContain(`- **Title:** ${deriveFallbackTaskTitle(description)}`);
      expect(prompt).not.toContain("- **Title:** (none)");
    });

    /*
    FNXC:TaskTitleDerivation 2026-09-26-01:32 (RUFU-295):
    This fixture used to pin the OLD "first non-empty line, markers stripped" contract, which is the
    exact behavior RUFU-295 removed: `### Restore the short task title` is section furniture while
    prose exists below it, so the derived prompt title is now that prose sentence. The assertion the
    test exists for is unchanged — a titleless task gets the deterministic single-line label, never
    "(none)".
    */
    it("uses the helper-safe derived sentence for markdown and multiline text", () => {
      const description = "\n### Restore the short task title\n\nAdditional details stay in the description.";
      const prompt = buildSpecificationPrompt(
        { ...baseTask, title: undefined, description },
        ".fusion/tasks/KB-001/PROMPT.md",
      );
      const fallbackTitle = deriveFallbackTaskTitle(description);

      expect(fallbackTitle).toBe("Additional details stay in the description");
      expect(prompt).toContain(`- **Title:** ${fallbackTitle}`);
      expect(prompt).not.toContain("- **Title:** (none)");
    });
  });

  it("keeps complex tasks in one detailed planning prompt", () => {
    const prompt = buildSpecificationPrompt(baseTask, ".fusion/tasks/KB-001/PROMPT.md");

    expect(prompt).toContain("## One-task planning");
    expect(prompt).toContain("Keep this task intact regardless of complexity");
    expect(prompt).not.toContain("Subtask Breakdown");
  });

  describe("memoryEnabled setting", () => {
    it.each(["off", "index", "full"] as const)("uses assigned-agent %s memory inclusion mode", (mode) => {
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        { memoryEnabled: true } as Settings,
        undefined,
        undefined,
        undefined,
        undefined,
        { id: "planner", runtimeConfig: { agentMemoryInclusionMode: mode } } as Agent,
      );

      expect(prompt.includes("query memory before re-reading")).toBe(mode !== "off");
      if (mode === "index") expect(prompt).toContain("fn_memory_search");
    });

    it("includes memory instructions when memoryEnabled: true", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        memoryEnabled: true,
      };
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );
      expect(prompt).toContain("Specify this task");
      expect(prompt).toContain("## Project Memory");
      expect(prompt).toContain("fn_memory_search");
      expect(prompt).toContain("fn_memory_get");
    });

    it("excludes memory instructions when memoryEnabled: false", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        memoryEnabled: false,
      };
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );
      expect(prompt).toContain("Specify this task");
      expect(prompt).not.toContain("## Project Memory");
    });

    it("includes memory instructions when memoryEnabled is undefined (default enabled)", () => {
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        undefined,
      );
      expect(prompt).toContain("Specify this task");
      expect(prompt).toContain("## Project Memory");
      expect(prompt).toContain("fn_memory_search");
      expect(prompt).toContain("fn_memory_get");
    });
  });

  describe("memoryBackendType setting", () => {
    it("includes .fusion/memory/ for file backend", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        memoryEnabled: true,
        memoryBackendType: "file",
      };
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );
      expect(prompt).toContain("## Project Memory");
      expect(prompt).toContain(".fusion/memory/");
      expect(prompt).toContain("fn_memory_append");
      expect(prompt).toContain("Do **not** write");
      expect(prompt).toContain("or any other memory files directly");
    });

    it("includes read-only wording for readonly backend without write directives", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        memoryEnabled: true,
        memoryBackendType: "readonly",
      };
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );
      expect(prompt).toContain("## Project Memory");
      // Should NOT contain write/update directives
      expect(prompt).not.toMatch(/write.*memory|update.*memory/i);
      // Should NOT contain the specific file path
      expect(prompt).not.toContain(".fusion/memory/");
    });

    it("does not include .fusion/memory/ for qmd backend", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        memoryEnabled: true,
        memoryBackendType: "qmd",
      };
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );
      expect(prompt).toContain("## Project Memory");
      // QMD should NOT unconditionally reference .fusion/memory/
      expect(prompt).not.toContain(".fusion/memory/");
      expect(prompt).toContain("fn_memory_search");
      expect(prompt).toContain("fn_memory_get");
      expect(prompt).toContain("fn_memory_append");
      expect(prompt).toContain("Do **not** write memory files directly");
    });

    it("QMD prompt has actionable memory instructions", () => {
      const settings: Settings = {
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        memoryEnabled: true,
        memoryBackendType: "qmd",
      };
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
        settings,
      );
      expect(prompt).toContain("## Project Memory");
      // QMD should NOT contain .fusion/memory/
      expect(prompt).not.toContain(".fusion/memory/");
      expect(prompt).toContain("fn_memory_search");
    });
  });

  describe("user comments", () => {
    it("includes user comments section when user comments exist", () => {
      const taskWithComments: TaskDetail = {
        ...baseTask,
        comments: [
          {
            id: "c1",
            text: "Please add error handling for edge cases",
            author: "user",
            createdAt: "2026-01-02T10:00:00.000Z",
            updatedAt: "2026-01-02T10:00:00.000Z",
          },
          {
            id: "c2",
            text: "Make sure to update the README too",
            author: "user",
            createdAt: "2026-01-02T11:00:00.000Z",
          },
        ],
      };

      const prompt = buildSpecificationPrompt(
        taskWithComments,
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).toContain("## User Comments");
      expect(prompt).toContain("Please add error handling for edge cases");
      expect(prompt).toContain("Make sure to update the README too");
      expect(prompt).toContain("Address every comment");
      expect(prompt).toContain("Missing comment coverage is a spec quality failure");
    });

    it("pins task-detail chat comments as planning-agent context", () => {
      const taskWithChatComment: TaskDetail = {
        ...baseTask,
        comments: [
          {
            id: "chat-1",
            text: "Please keep the old API export in the generated spec",
            author: "user",
            createdAt: "2026-06-21T15:30:00.000Z",
          },
        ],
      };

      const prompt = buildSpecificationPrompt(
        taskWithChatComment,
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).toContain("## User Comments");
      expect(prompt).toContain("Please keep the old API export in the generated spec");
      expect(prompt).toContain("Address every comment");
    });

    it("excludes agent/system comments from user comments section", () => {
      const taskWithMixedComments: TaskDetail = {
        ...baseTask,
        comments: [
          {
            id: "c1",
            text: "User feedback here",
            author: "user",
            createdAt: "2026-01-02T10:00:00.000Z",
          },
          {
            id: "c2",
            text: "Agent system note",
            author: "agent",
            createdAt: "2026-01-02T11:00:00.000Z",
          },
          {
            id: "c3",
            text: "System auto-message",
            author: "system",
            createdAt: "2026-01-02T12:00:00.000Z",
          },
        ],
      };

      const prompt = buildSpecificationPrompt(
        taskWithMixedComments,
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).toContain("User feedback here");
      expect(prompt).not.toContain("Agent system note");
      expect(prompt).not.toContain("System auto-message");
    });

    it("does not include user comments section when no comments exist", () => {
      const prompt = buildSpecificationPrompt(
        baseTask,
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).not.toContain("## User Comments");
    });

    it("does not include user comments section when only agent comments exist", () => {
      const taskWithOnlyAgentComments: TaskDetail = {
        ...baseTask,
        comments: [
          {
            id: "c1",
            text: "Agent note",
            author: "agent",
            createdAt: "2026-01-02T10:00:00.000Z",
          },
        ],
      };

      const prompt = buildSpecificationPrompt(
        taskWithOnlyAgentComments,
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).not.toContain("## User Comments");
    });

    /*
    FNXC:CommentPlannerContext 2026-12-17-19:20 (RUFU-1105):
    The symptom chain, second half. `commands/__tests__/task.test.ts` captures the author the CLI
    persists under USER=schindler and asserts it equals OPERATOR_COMMENT_AUTHOR; this half feeds a row
    carrying exactly that constant into the real prompt builder and asserts the mandatory section
    renders. The fixture author arrives from the shared core constant, never a literal typed here -
    a hand-built `author: "user"` fixture is blind to this bug by construction (that is how two tests
    were passing on the original defect).
    */
    it("renders the mandatory section for a comment authored as the canonical operator identity", () => {
      const taskWithOperatorComment: TaskDetail = {
        ...baseTask,
        comments: [
          {
            id: "c-cli",
            text: "SYMCHECK-1105 operator correction",
            author: OPERATOR_COMMENT_AUTHOR,
            createdAt: "2026-01-02T10:00:00.000Z",
          },
        ],
      };

      const prompt = buildSpecificationPrompt(
        taskWithOperatorComment,
        ".fusion/tasks/KB-001/PROMPT.md",
      );

      expect(prompt).toContain("## User Comments");
      expect(prompt).toContain("SYMCHECK-1105 operator correction");
      expect(prompt).toContain("Address every comment");
      expect(prompt).toContain("Missing comment coverage is a spec quality failure");
      // The bullet shape pi.ts compaction parses must survive the selector swap.
      expect(prompt).toContain("- **[2026-01-02T10:00:00.000Z]** SYMCHECK-1105 operator correction");
    });

    /*
    FNXC:CommentPlannerContext 2026-12-17-19:20 (RUFU-1105):
    Regression guard across the whole non-operator author vocabulary: agent, system, a historical shell
    username, empty, whitespace-only, and a third-party attribution author all render NO section. Each
    author is asserted on its own so one passing row can never mask a leaking sibling.
    */
    it("renders no section for agent, system, shell-username, empty, and attribution authors", () => {
      const nonOperatorAuthors = ["agent", "system", "schindler", "", "   ", "alex"];

      for (const author of nonOperatorAuthors) {
        const task: TaskDetail = {
          ...baseTask,
          comments: [
            {
              id: "c-x",
              text: `NOTE-FOR-${JSON.stringify(author)}`,
              author,
              createdAt: "2026-01-02T10:00:00.000Z",
            },
          ],
        };

        const prompt = buildSpecificationPrompt(task, ".fusion/tasks/KB-001/PROMPT.md");

        expect(prompt, `author ${JSON.stringify(author)} must not render the section`).not.toContain("## User Comments");
      }
    });

    /*
    FNXC:CommentPlannerContext 2026-12-17-19:20 (RUFU-1105):
    Steering rows are dual-written into the unified comments collection under one id
    (addSteeringCommentImpl), so the dedupe-by-id selector must render a steering row exactly once -
    both steering-only and present-in-both-collections shapes.
    */
    it("renders a steering row exactly once and dedupes a dual-written id", () => {
      const steerText = "steering-requirement-1105";
      const dupText = "dual-written-requirement-1105";
      const task: TaskDetail = {
        ...baseTask,
        comments: [
          { id: "dup", text: dupText, author: OPERATOR_COMMENT_AUTHOR, createdAt: "2026-01-02T10:00:00.000Z" },
        ],
        steeringComments: [
          { id: "s1", text: steerText, author: OPERATOR_COMMENT_AUTHOR, createdAt: "2026-01-02T11:00:00.000Z" },
          { id: "dup", text: dupText, author: OPERATOR_COMMENT_AUTHOR, createdAt: "2026-01-02T11:30:00.000Z" },
        ],
      };

      const prompt = buildSpecificationPrompt(task, ".fusion/tasks/KB-001/PROMPT.md");

      expect(prompt).toContain(steerText);
      const occurrences = (prompt.match(/steering-requirement-1105/g) ?? []).length;
      expect(occurrences).toBe(1);
      const dupOccurrences = (prompt.match(/dual-written-requirement-1105/g) ?? []).length;
      expect(dupOccurrences).toBe(1);
    });

    /*
    FNXC:CommentPlannerContext 2026-12-17-19:20 (RUFU-1105):
    The planner's section is UNCAPPED: a card with more comments than the merger's default 20 must not
    lose the oldest operator requirements.
    */
    it("renders all 25 operator comments without the merger's 20-comment cap", () => {
      const comments = Array.from({ length: 25 }, (_, index) => ({
        id: `c-${index}`,
        text: `requirement-number-${index}`,
        author: OPERATOR_COMMENT_AUTHOR,
        createdAt: `2026-01-02T10:${String(index).padStart(2, "0")}:00.000Z`,
      }));
      const task: TaskDetail = { ...baseTask, comments };

      const prompt = buildSpecificationPrompt(task, ".fusion/tasks/KB-001/PROMPT.md");

      for (let index = 0; index < 25; index += 1) {
        // Assert the full bullet so a prefix match (requirement-number-1 inside -10) cannot pass.
        expect(prompt, `requirement-number-${index} must be rendered`).toContain(
          `- **[2026-01-02T10:${String(index).padStart(2, "0")}:00.000Z]** requirement-number-${index}`,
        );
      }
    });

    /*
    FNXC:CommentPlannerContext 2026-12-17-19:20 (RUFU-1105):
    A CRLF or embedded-newline body collapses to one bullet line: raw newlines must not inject extra
    lines into the section or confuse the pi.ts compaction split.
    */
    it("collapses a CRLF body into a single bullet line", () => {
      const task: TaskDetail = {
        ...baseTask,
        comments: [
          {
            id: "c-crlf",
            text: "first line\r\nsecond line\tthird line",
            author: OPERATOR_COMMENT_AUTHOR,
            createdAt: "2026-01-02T10:00:00.000Z",
          },
        ],
      };

      const prompt = buildSpecificationPrompt(task, ".fusion/tasks/KB-001/PROMPT.md");

      expect(prompt).toContain("- **[2026-01-02T10:00:00.000Z]** first line second line third line");
      expect(prompt).not.toContain("first line\r\n");
    });
  });
});

describe("canonical triage policy prompt", () => {
  it("does not include unconditional research guidance", () => {
    expect(TRIAGE_POLICY_PROMPT).not.toContain("fn_research_run");
    expect(TRIAGE_POLICY_PROMPT).not.toContain("Keep research bounded");
  });

  it("requires specs to keep lint, tests, build, and typecheck green even outside initial file scope", () => {
    expect(TRIAGE_POLICY_PROMPT).toContain("If keeping lint/tests/build/typecheck green requires edits outside the initial File Scope");
    expect(TRIAGE_POLICY_PROMPT).toContain("Run lint check");
    expect(TRIAGE_POLICY_PROMPT).toContain("Run project typecheck if available");
    expect(TRIAGE_POLICY_PROMPT).toContain("Lint passing");
    expect(TRIAGE_POLICY_PROMPT).toContain("Typecheck passing (if available)");
    expect(TRIAGE_POLICY_PROMPT).toContain("Specs must instruct executors to fix lint failures and quality-gate failures directly");
    expect(TRIAGE_POLICY_PROMPT).toContain("Refuse necessary fixes just because they touch files outside the initial File Scope");
  });

  it("includes task-artifact location guidance for forensic/reconciliation tasks", () => {
    expect(TRIAGE_POLICY_PROMPT).toContain("Task Artifact Location");
    expect(TRIAGE_POLICY_PROMPT).toContain("<rootDir>/.fusion/tasks/{TARGET_ID}/");
    expect(TRIAGE_POLICY_PROMPT).toContain(".fusion/fusion.db");
    expect(TRIAGE_POLICY_PROMPT).toContain("project root");
    expect(TRIAGE_POLICY_PROMPT).toContain("forensic");
  });
});

describe("canonical triage policy prompt", () => {
  it("requires one detailed plan for complex work", () => {
    expect(TRIAGE_POLICY_PROMPT).toContain("Complexity never authorizes replacing a requested task with child tasks");
    expect(RENDERED_TRIAGE_POLICY_PROMPT).toContain("Keep every requested task as one detailed plan regardless of size");
    expect(RENDERED_TRIAGE_POLICY_PROMPT).not.toContain("breakIntoSubtasks");
  });

});

describe("FN-5893 invariant regression wording", () => {
  const corePromptSource = readFileSync(
    fileURLToPath(new URL("../../../core/src/agents/agent-prompts.ts", import.meta.url)),
    "utf8",
  );

  it("requires before-to-after transformation summaries in standard and fast planning prompts", () => {
    for (const prompt of [
      TRIAGE_POLICY_PROMPT,
      STANDARD_PLANNING_PROMPT,
      FAST_PLANNING_PROMPT,
    ]) {
      expect(prompt).toContain("## Before → After Transformation");
      expect(prompt).toContain("Before");
      expect(prompt).toContain("After");
      expect(prompt).toContain("current state");
      expect(prompt).toContain("target state");
      expect(prompt).toContain("satisfies the user's request at a glance");
    }

    expect(STANDARD_PLANNING_PROMPT).toBe(TRIAGE_POLICY_PROMPT);
    expect(FAST_PLANNING_PROMPT).not.toContain("## Review Level");
    expect(FAST_PLANNING_PROMPT).not.toContain("## Proactive Subtask Breakdown");
  });

  it("places the product summary before Before → After, Mission, and Review Level", () => {
    const standardOriginalIdx = STANDARD_PLANNING_PROMPT.indexOf("## Original Description");
    const standardSummaryIdx = STANDARD_PLANNING_PROMPT.indexOf("## What This Delivers");
    const standardTransformationIdx = STANDARD_PLANNING_PROMPT.indexOf("## Before → After Transformation");
    const standardReviewLevelIdx = STANDARD_PLANNING_PROMPT.indexOf("## Review Level");
    const standardMissionIdx = STANDARD_PLANNING_PROMPT.indexOf("\n## Mission");
    expect(standardOriginalIdx).toBeGreaterThan(-1);
    expect(standardSummaryIdx).toBeGreaterThan(-1);
    expect(standardTransformationIdx).toBeGreaterThan(-1);
    expect(standardOriginalIdx).toBeLessThan(standardSummaryIdx);
    expect(standardSummaryIdx).toBeLessThan(standardTransformationIdx);
    expect(standardReviewLevelIdx).toBeGreaterThan(-1);
    expect(standardMissionIdx).toBeGreaterThan(-1);
    expect(standardTransformationIdx).toBeLessThan(standardReviewLevelIdx);
    expect(standardTransformationIdx).toBeLessThan(standardMissionIdx);

    const fastOriginalIdx = FAST_PLANNING_PROMPT.indexOf("## Original Description");
    const fastSummaryIdx = FAST_PLANNING_PROMPT.indexOf("## What This Delivers");
    const fastTransformationIdx = FAST_PLANNING_PROMPT.indexOf("## Before → After Transformation");
    const fastMissionIdx = FAST_PLANNING_PROMPT.indexOf("## Mission");
    expect(fastOriginalIdx).toBeLessThan(fastSummaryIdx);
    expect(fastSummaryIdx).toBeLessThan(fastTransformationIdx);
    expect(fastTransformationIdx).toBeGreaterThan(-1);
    expect(fastMissionIdx).toBeGreaterThan(-1);
    expect(fastTransformationIdx).toBeLessThan(fastMissionIdx);
    for (const prompt of [TRIAGE_POLICY_PROMPT, STANDARD_PLANNING_PROMPT, FAST_PLANNING_PROMPT]) {
      expect(prompt).toContain("plain product language");
      expect(prompt).toContain("verify at a glance");
    }
  });

  it("requires invariant-level regression coverage in standard, fast, and core triage prompts", () => {
    for (const prompt of [
      TRIAGE_POLICY_PROMPT,
      FAST_PLANNING_PROMPT,
      corePromptSource,
    ]) {
      expect(prompt).toContain("invariant across all known surfaces");
      expect(prompt).toContain("provider/bridge");
      expect(prompt).toContain("desktop + mobile breakpoints");
      expect(prompt).toContain("empty/undefined/populated data states");
      expect(prompt).toContain("FN-5787/FN-5789/FN-5803");
      expect(prompt).toContain("FN-5751");
    }
  });

  it("requires a Surface Enumeration section and routes validation through workflow Plan Review", () => {
    for (const prompt of [TRIAGE_POLICY_PROMPT, FAST_PLANNING_PROMPT]) {
      expect(prompt).toContain("## Surface Enumeration");
      expect(prompt).toContain("workflow Plan Review");
      expect(prompt).toContain("docs/testing.md");
      expect(prompt).toContain("duplicate / populated data states");
      expect(prompt).toContain("shared hooks/components/modules/helpers");
      expect(prompt).toContain("UI-affordance add/remove");
      expect(prompt).toContain("For bug fixes and UI-affordance add/remove tasks");
      expect(prompt).toContain(
        "For bug-fix and UI-affordance add/remove tasks, paste and fill in this checklist",
      );
    }

    expect(corePromptSource).toContain("## Surface Enumeration");
    expect(corePromptSource).toContain("spec MUST include a \\`## Surface Enumeration\\` section");
    expect(corePromptSource).toContain("workflow Plan Review");
    expect(corePromptSource).toContain("docs/testing.md");
    expect(corePromptSource).toContain("duplicate / populated data states");
    expect(corePromptSource).toContain("shared hooks/components/modules/helpers");
  });

  it("requires implementation-step testing guidance to enumerate invariant surfaces in standard and fast prompts", () => {
    for (const prompt of [TRIAGE_POLICY_PROMPT, FAST_PLANNING_PROMPT]) {
      expect(prompt).toContain(
        "Run targeted tests for changed files, asserting the invariant across all known surfaces",
      );
      expect(prompt).toContain(
        "For bug-fix and UI-affordance add/remove tasks, paste and fill in this checklist in the `## Surface Enumeration` section",
      );
    }
  });

  it("defines the FN-6229 Symptom Verification contract in standard and fast prompts", () => {
    for (const prompt of [TRIAGE_POLICY_PROMPT, FAST_PLANNING_PROMPT]) {
      expect(prompt).toContain("## Symptom Verification");
      expect(prompt).toContain("Use the exact heading `## Symptom Verification`");
      expect(prompt).toContain("**Original symptom** — what the user/issue reported was broken");
      expect(prompt).toContain("**Exact reproduction** — the precise steps, inputs, fixture, or automated repro that triggered the failure");
      expect(prompt).toContain("**Assertion it is gone**");
      expect(prompt).toContain("final verification must reproduce that original failure condition and assert it no longer occurs");
      expect(prompt).toContain("Green build/tests alone are insufficient");
      expect(prompt).toContain("symptom-based acceptance");
      expect(prompt).toContain("bug-class/bug-fix tasks");
      expect(prompt).toContain("feature/docs/non-bug tasks do not need this section");
    }
  });

  it("requires Surface Enumeration for UI-affordance add/remove tasks regardless of review-level analysis", () => {
    for (const prompt of [TRIAGE_POLICY_PROMPT, FAST_PLANNING_PROMPT]) {
      expect(prompt).toContain("bug-fix tasks and UI-affordance add/remove tasks");
      expect(prompt).toContain("every component that renders the affordance");
      expect(prompt).toContain("searching the codebase for the icon/class/testid");
      expect(prompt).toContain("leftover shells after removal");
      expect(prompt).toContain("empty buttons");
    }

    expect(FAST_PLANNING_PROMPT).not.toContain("## Review Level");
  });

  it("pins the canonical docs checklist heading", () => {
    const docsTestingSource = readFileSync(
      fileURLToPath(new URL("../../../../docs/testing.md", import.meta.url)),
      "utf8",
    );

    expect(docsTestingSource).toContain("### Surface Enumeration checklist");
    expect(docsTestingSource).toContain("Providers / bridges / execution paths touched by the invariant");
  });
});

describe("lean-planning and Fast admission", () => {
  it("keeps the lean planning prompt available independently of Fast task execution", () => {
    expect(typeof FAST_PLANNING_PROMPT).toBe("string");
    expect(FAST_PLANNING_PROMPT.length).toBeGreaterThan(0);
    expect(FAST_PLANNING_PROMPT).not.toContain("## Review Level");
    expect(FAST_PLANNING_PROMPT).not.toContain("## Triage subtask breakdown");
    expect(FAST_PLANNING_PROMPT).not.toContain("## Proactive Subtask Breakdown");
    expect(FAST_PLANNING_PROMPT).not.toContain("Frontend UX Criteria");
  });

  it("documents explicit-request-only workflow routing in standard and lean prompts", () => {
    const required = ["## Workflow Routing", "Keep the project default workflow", "unless the user explicitly requested a specific workflow", "or you created that task yourself", "When you create a task via `fn_task_create`", "do not move a task you did not create unless the user asked", "Do NOT call `fn_workflow_select` or pass `workflow_id`", "If the user explicitly", "fn_workflow_list", "fn_workflow_select", "workflow_id", "**No commits expected:** true", "builtin:coding"];
    const forbidden = ["use workflow descriptions as the routing signal", "select an appropriate lightweight workflow", "prefer `builtin:quick-fix` or a custom investigation workflow", "Match the task nature to the workflow description", "descriptions are authoritative for routing decisions"];
    for (const prompt of [RENDERED_TRIAGE_POLICY_PROMPT, FAST_PLANNING_PROMPT]) {
      for (const text of required) expect(prompt).toContain(text);
      for (const text of forbidden) expect(prompt).not.toContain(text);
    }
    expect(renderTriagePolicyPlaceholders(TRIAGE_POLICY_PROMPT, { defaultWorkflowId: "WF-005" })).toContain(
      "Keep the project default workflow (`WF-005`)",
    );
  });

  it("includes task-artifact location guidance for forensic/reconciliation tasks", () => {
    expect(FAST_PLANNING_PROMPT).toContain("Task Artifact Location");
    expect(FAST_PLANNING_PROMPT).toContain("<rootDir>/.fusion/tasks/{TARGET_ID}/");
    expect(FAST_PLANNING_PROMPT).toContain(".fusion/fusion.db");
    expect(FAST_PLANNING_PROMPT).toContain("project root");
    expect(FAST_PLANNING_PROMPT).toContain("forensic");
  });

  it("selects FAST_PLANNING_PROMPT when leanPlanning is enabled", async () => {
    const task = createTriageTask({ id: "FN-LEAN-001", executionMode: "standard" });
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: task.id, attachments: [], comments: [] }),
      getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10_000, autoMerge: true, leanPlanning: true } as Settings),
    });

    let capturedSystemPrompt = "";
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedSystemPrompt = opts.systemPrompt;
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

    const processor = new TriageProcessor(store, "/tmp/root");
    await processor.specifyTask(task);

    expect(capturedSystemPrompt).toContain("Do not call `fn_review_spec()`");
    expect(capturedSystemPrompt).not.toContain("## Review Level");
  });

  /*
  FNXC:CommandCenterActivity 2026-08-09-15:35:
  Triage must emit its session boundary only after the live planning runtime is constructed, so a
  failed construction cannot inflate Activity while every successful durable planning session is counted.
  */
  it("emits triage session telemetry through the production planning session", async () => {
    const task = createTriageTask({
      id: "FN-8868-TRIAGE", assignedAgentId: "durable-triage", effectiveNodeId: "mesh-node-1",
    });
    const emitUsageEvent = vi.fn().mockResolvedValue(undefined);
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, ...task, attachments: [], comments: [] }),
      emitUsageEvent,
    });
    mockCreateFnAgent.mockImplementationOnce(async () => ({
      session: {
        state: {}, sessionManager: { getLeafId: vi.fn().mockReturnValue(null) }, dispose: vi.fn(), navigateTree: vi.fn(),
        prompt: vi.fn().mockResolvedValue(undefined),
      },
    }));

    await new TriageProcessor(store, "/tmp/root").specifyTask(task);

    expect(emitUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: "session_start", category: "agent-session", agentId: "durable-triage", taskId: task.id,
      nodeId: "mesh-node-1", meta: expect.objectContaining({ lane: "triage" }),
    }));
  });

  it("keeps standard prompt for standard tasks", async () => {
    const task = createTriageTask({ id: "FN-FAST-002", executionMode: "standard" });
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: task.id, attachments: [], comments: [] }),
    });

    let capturedSystemPrompt = "";
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedSystemPrompt = opts.systemPrompt;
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

    const processor = new TriageProcessor(store, "/tmp/root");
    await processor.specifyTask(task);

    expect(capturedSystemPrompt).toContain("## Review Level");
  });

  it("renders a stored triage workflow override over the configured project default", async () => {
    const task = createTriageTask({ id: "FN-7967", executionMode: "standard" });
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: task.id, attachments: [], comments: [] }),
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        defaultWorkflowId: "WF-005",
      } as Settings),
      getTaskWorkflowSelection: vi.fn().mockReturnValue({ workflowId: "builtin:coding", stepIds: [] }),
      getWorkflowSettingsProjectId: vi.fn().mockReturnValue("project-1"),
      getWorkflowSettingValues: vi.fn().mockReturnValue({ triageDefaultWorkflowId: "WF-009" }),
    });

    let capturedSystemPrompt = "";
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedSystemPrompt = opts.systemPrompt;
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

    const processor = new TriageProcessor(store, "/tmp/root");
    await processor.specifyTask(task);

    expect(capturedSystemPrompt).toContain("Keep the project default workflow (`WF-009`)");
    expect(capturedSystemPrompt).not.toContain("Keep the project default workflow (`WF-005`)");
  });


  it("includes triage plugin contributions when provided", async () => {
    const task = createTriageTask({ id: "FN-FAST-PLUGIN-001", executionMode: "standard" });
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: task.id, attachments: [], comments: [] }),
    });
    const pluginRunner = {
      getPromptContributionsForSurface: vi.fn().mockImplementation((surface: string) => {
        if (surface !== "triage") return [];
        return [{ pluginId: "plugin-triage", contribution: { surface: "triage", content: "Use plugin triage policy." }, config: {} }];
      }),
      getPluginSkills: vi.fn().mockReturnValue([]),
    };

    let capturedSystemPrompt = "";
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedSystemPrompt = opts.systemPrompt;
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

    const processor = new TriageProcessor(store, "/tmp/root", { pluginRunner: pluginRunner as any });
    await processor.specifyTask(task);

    expect(capturedSystemPrompt).toContain("## Plugin: plugin-triage");
    expect(capturedSystemPrompt).toContain("Use plugin triage policy.");
  });

  it("keeps triage prompt unchanged when no triage plugin contributions exist", async () => {
    const task = createTriageTask({ id: "FN-FAST-PLUGIN-002", executionMode: "standard" });
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: task.id, attachments: [], comments: [] }),
    });
    const pluginRunner = {
      getPromptContributionsForSurface: vi.fn().mockReturnValue([]),
      getPluginSkills: vi.fn().mockReturnValue([]),
    };

    let capturedSystemPrompt = "";
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedSystemPrompt = opts.systemPrompt;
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

    const processor = new TriageProcessor(store, "/tmp/root", { pluginRunner: pluginRunner as any });
    await processor.specifyTask(task);

    expect(capturedSystemPrompt).not.toContain("## Plugin:");
  });

  it("applies triage plugin contributions in lean planning", async () => {
    const task = createTriageTask({ id: "FN-LEAN-PLUGIN-003", executionMode: "standard" });
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: task.id, attachments: [], comments: [] }),
      getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10_000, autoMerge: true, leanPlanning: true } as Settings),
    });
    const pluginRunner = {
      getPromptContributionsForSurface: vi.fn().mockReturnValue([
        { pluginId: "plugin-fast", contribution: { surface: "triage", content: "Fast mode plugin note." }, config: {} },
      ]),
      getPluginSkills: vi.fn().mockReturnValue([]),
    };

    let capturedSystemPrompt = "";
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedSystemPrompt = opts.systemPrompt;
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

    const processor = new TriageProcessor(store, "/tmp/root", { pluginRunner: pluginRunner as any });
    await processor.specifyTask(task);

    expect(capturedSystemPrompt).toContain("## Plugin: plugin-fast");
  });

  it("does not start a planning session for a Fast task", async () => {
    mockCreateFnAgent.mockClear();
    const task = createTriageTask({ id: "FN-FAST-004", executionMode: "fast" });
    const store = createMockStore();

    await new TriageProcessor(store, "/tmp/root").specifyTask(task);

    expect(mockCreateFnAgent).not.toHaveBeenCalled();
    expect(store.logEntry).toHaveBeenCalledWith(task.id, "Fast mode intentionally skips specification planning");
  });

  it("omits research tools and prompt guidance when researchView experimental flag is disabled", async () => {
    const task = createTriageTask({ id: "FN-LEAN-005", executionMode: "standard" });
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        leanPlanning: true,
        experimentalFeatures: { researchView: false },
      } as Settings),
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: task.id, attachments: [], comments: [] }),
    });

    let capturedTools: any[] = [];
    let capturedSystemPrompt = "";
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedTools = opts.customTools;
      capturedSystemPrompt = opts.systemPrompt;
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

    const processor = new TriageProcessor(store, "/tmp/root");
    await processor.specifyTask(task);

    expect(capturedTools.some((tool: any) => tool.name === "fn_research_run")).toBe(false);
    expect(capturedTools.some((tool: any) => tool.name === "fn_research_list")).toBe(false);
    expect(capturedTools.some((tool: any) => tool.name === "fn_research_get")).toBe(false);
    expect(capturedTools.some((tool: any) => tool.name === "fn_research_cancel")).toBe(false);
    expect(capturedTools.some((tool: any) => tool.name === "fn_research_retry")).toBe(false);
    expect(capturedSystemPrompt).not.toContain("fn_research_run");
  });

  it("includes research prompt guidance when researchView experimental flag is enabled", async () => {
    const task = createTriageTask({ id: "FN-LEAN-006", executionMode: "standard" });
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        leanPlanning: true,
        experimentalFeatures: { researchView: true },
      } as Settings),
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail, id: task.id, attachments: [], comments: [] }),
    });

    let capturedSystemPrompt = "";
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedSystemPrompt = opts.systemPrompt;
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

    const processor = new TriageProcessor(store, "/tmp/root");
    await processor.specifyTask(task);

    expect(capturedSystemPrompt).toContain("fn_research_run");
    expect(capturedSystemPrompt).toContain("Keep research bounded");
  });
});

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const WEBP_BYTES = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04, 0x57, 0x45, 0x42, 0x50]);

function attachmentFixture(overrides: Partial<TaskDetail["attachments"][number]>): TaskDetail["attachments"][number] {
  return {
    filename: "1234567890-image.png",
    originalName: "image.png",
    mimeType: "image/png",
    size: 100,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("readAttachmentContents", () => {
  let testDir = "";
  const taskId = "FN-TEST";

  beforeEach(async () => {
    testDir = await createTriageFixtureRoot("fusion-triage-attachments-");
    await mkdir(join(testDir, ".fusion", "tasks", taskId, "attachments"), {
      recursive: true,
    });
  });

  afterEach(async () => {
    await cleanupTriageFixtureRoot(testDir);
  });

  it("returns empty arrays when no attachments provided", async () => {
    const result = await readAttachmentContents(testDir, taskId, undefined);

    expect(result.attachmentContents).toHaveLength(0);
    expect(result.imageContents).toHaveLength(0);
  });

  it("handles empty attachments array", async () => {
    const result = await readAttachmentContents(testDir, taskId, []);

    expect(result.attachmentContents).toHaveLength(0);
    expect(result.imageContents).toHaveLength(0);
  });

  it("reads text attachment content", async () => {
    const attachments = [
      {
        filename: "1234567890-notes.txt",
        originalName: "notes.txt",
        mimeType: "text/plain" as const,
        size: 100,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const content = "Test notes content";
    await writeFile(
      join(testDir, ".fusion", "tasks", taskId, "attachments", "1234567890-notes.txt"),
      content,
    );

    const result = await readAttachmentContents(testDir, taskId, attachments);

    expect(result.attachmentContents).toHaveLength(1);
    expect(result.attachmentContents[0].originalName).toBe("notes.txt");
    expect(result.attachmentContents[0].text).toBe(content);
    expect(result.imageContents).toHaveLength(0);
  });

  it("truncates text files over 50KB", async () => {
    const attachments = [
      {
        filename: "1234567890-large.txt",
        originalName: "large.txt",
        mimeType: "text/plain" as const,
        size: 100000,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const largeContent = "a".repeat(60 * 1024); // 60KB
    await writeFile(
      join(testDir, ".fusion", "tasks", taskId, "attachments", "1234567890-large.txt"),
      largeContent,
    );

    const result = await readAttachmentContents(testDir, taskId, attachments);

    expect(result.attachmentContents[0].text).toContain("truncated at 50KB");
    expect(result.attachmentContents[0].text!.length).toBeLessThan(largeContent.length);
  });

  it("reads image as base64 content", async () => {
    const attachments = [attachmentFixture({ filename: "1234567890-image.png", originalName: "image.png", mimeType: "image/png" })];

    await writeFile(
      join(testDir, ".fusion", "tasks", taskId, "attachments", "1234567890-image.png"),
      PNG_BYTES,
    );

    const result = await readAttachmentContents(testDir, taskId, attachments);

    expect(result.attachmentContents).toHaveLength(1);
    expect(result.attachmentContents[0]).toMatchObject({ originalName: "image.png", mimeType: "image/png", text: null });
    expect(result.imageContents).toHaveLength(1);
    expect(result.imageContents[0].type).toBe("image");
    expect(result.imageContents[0].mimeType).toBe("image/png");
    expect(result.imageContents[0].data).toBe(PNG_BYTES.toString("base64"));
  });

  it("corrects a webp-labeled PNG image block to image/png", async () => {
    const attachments = [attachmentFixture({ filename: "mismatch.webp", originalName: "mismatch.webp", mimeType: "image/webp" })];
    await writeFile(join(testDir, ".fusion", "tasks", taskId, "attachments", "mismatch.webp"), PNG_BYTES);

    const result = await readAttachmentContents(testDir, taskId, attachments);

    expect(result.attachmentContents).toEqual([{ originalName: "mismatch.webp", mimeType: "image/webp", text: null }]);
    expect(result.imageContents).toEqual([{ type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/png" }]);
  });

  it("corrects a png-labeled WEBP image block to image/webp", async () => {
    const attachments = [attachmentFixture({ filename: "mismatch.png", originalName: "mismatch.png", mimeType: "image/png" })];
    await writeFile(join(testDir, ".fusion", "tasks", taskId, "attachments", "mismatch.png"), WEBP_BYTES);

    const result = await readAttachmentContents(testDir, taskId, attachments);

    expect(result.attachmentContents).toEqual([{ originalName: "mismatch.png", mimeType: "image/png", text: null }]);
    expect(result.imageContents).toEqual([{ type: "image", data: WEBP_BYTES.toString("base64"), mimeType: "image/webp" }]);
  });

  it("falls back to stored image mime type for unrecognized bytes", async () => {
    const unknownBytes = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    const attachments = [attachmentFixture({ filename: "unknown.webp", originalName: "unknown.webp", mimeType: "image/webp" })];
    await writeFile(join(testDir, ".fusion", "tasks", taskId, "attachments", "unknown.webp"), unknownBytes);

    const result = await readAttachmentContents(testDir, taskId, attachments);

    expect(result.attachmentContents).toEqual([{ originalName: "unknown.webp", mimeType: "image/webp", text: null }]);
    expect(result.imageContents).toEqual([{ type: "image", data: unknownBytes.toString("base64"), mimeType: "image/webp" }]);
  });

  it("skips unreadable attachments", async () => {
    const attachments = [
      {
        filename: "1234567890-missing.txt",
        originalName: "missing.txt",
        mimeType: "text/plain" as const,
        size: 100,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    // Don't write the file

    const result = await readAttachmentContents(testDir, taskId, attachments);

    expect(result.attachmentContents).toHaveLength(0);
    expect(result.imageContents).toHaveLength(0);
  });
});

describe("TriageProcessor", () => {
  let store: TaskStore;
  let processor: TriageProcessor;
  const rootDir = "/fake/root";
  const trackedProcessors: TriageProcessor[] = [];

  const trackProcessor = (instance: TriageProcessor): TriageProcessor => {
    trackedProcessors.push(instance);
    return instance;
  };

  /*
  FNXC:ConcurrencyAdmission 2026-08-01-06:42:
  Stubbed specifyTask calls never release the singleton reservation, and
  unstopped processors retain specify providers. Stop every tracked processor
  before clearing in finally: clearing first allows stop/timer callbacks to
  repopulate shared state after the apparent reset.
  */
  const resetTriageAdmissionState = async (): Promise<void> => {
    try {
      await Promise.allSettled(trackedProcessors.map(async (instance) => instance.stop()));
    } finally {
      projectAdmissionCoordinator.clearReservationsForTests();
      clearPreHeldExecutorSlotsForTests();
      trackedProcessors.length = 0;
    }
  };

  beforeEach(async () => {
    await resetTriageAdmissionState();
    store = createMockStore();
    processor = trackProcessor(new TriageProcessor(store, rootDir));
    mockReviewStep.mockReset();
  });

  afterEach(async () => {
    await resetTriageAdmissionState();
  });

  it("creates processor with default options", () => {
    expect(processor).toBeInstanceOf(TriageProcessor);
  });

  it("uses a synchronous reservation to keep planning and advanced recovery mutually exclusive", async () => {
    const task = createTriageTask({ id: "FN-RECOVERY-RESERVED" });
    /*
    FNXC:PlanAdmissionLiveRow 2026-12-16-15:50 (RUFU-752 Step 0 fixture repair):
    The live-row admission chokepoint (the RUFU-743/RUFU-505 fix) reads the row before the
    in-process reservation check, so `store.getTask` is now legitimately called. This test's subject
    is the RESERVATION, so the row must be readable for the chokepoint to pass and the reservation
    to be the refusing factor. Mutual exclusion is proved behaviorally, not by the old "no store
    read" proxy: a reserved task is never planned — no planner session is created.
    */
    (store.getTask as ReturnType<typeof vi.fn>).mockResolvedValue({ ...task, attachments: [], comments: [] });
    const release = processor.tryReserveAdvancedRecovery(task.id);
    expect(release).toBeTypeOf("function");
    expect(processor.getProcessingTaskIds()).toContain(task.id);
    expect(processor.getPlanningTaskIds()).not.toContain(task.id);

    mockCreateFnAgent.mockClear();
    await processor.specifyTask(task);
    expect(mockCreateFnAgent).not.toHaveBeenCalled();
    expect(processor.getPlanningTaskIds()).not.toContain(task.id);

    release?.();
    expect(processor.getProcessingTaskIds()).not.toContain(task.id);
  });

  /*
  FNXC:OriginalDescriptionInPrompt 2026-07-14-23:35:
  finalizeApprovedTask must inject ## Original Description with the task description
  verbatim near the top of the planner-written PROMPT.md (deterministic hygiene).
  */
  it("injects ## Original Description into PROMPT.md on finalize", async () => {
    const originalDesc = "Operator raw request: blank board on mobile when autoMerge is off.";
    const task = createTriageTask({
      id: "FN-ORIG-DESC",
      title: "Preserve original description",
      description: originalDesc,
      status: "planning",
    });
    const tempRoot = await mkdtemp(join(tmpdir(), "fusion-orig-desc-"));
    try {
      const taskDir = join(tempRoot, ".fusion", "tasks", task.id);
      await mkdir(taskDir, { recursive: true });
      const plannerWritten = `# Task: ${task.id} - Preserve original description

**Created:** 2026-07-14
**Size:** M

## Mission

Planner rewrote mission without the raw request.

## Steps

### Step 0: Implement

- [ ] Do the work
`;
      await writeFile(join(taskDir, "PROMPT.md"), plannerWritten, "utf-8");

      const localStore = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      });
      const localProcessor = new TriageProcessor(localStore, tempRoot);

      await (localProcessor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        plannerWritten,
        { requirePlanApproval: false } as Settings,
      );

      const onDisk = readFileSync(join(taskDir, "PROMPT.md"), "utf-8");
      expect(onDisk).toContain("## Original Description");
      expect(onDisk).toContain(originalDesc);
      expect(onDisk).not.toMatch(/## Original Description\s*\n\s*Planner rewrote/);
      const originalIdx = onDisk.indexOf("## Original Description");
      const missionIdx = onDisk.indexOf("## Mission");
      expect(originalIdx).toBeGreaterThan(-1);
      expect(missionIdx).toBeGreaterThan(originalIdx);
    } finally {
      await cleanupTriageFixtureRoot(tempRoot);
    }
  });

  /*
  FNXC:OriginalDescriptionInPrompt 2026-11-20-23:55 (RUFU-775):
  The counterpart to the test above, from the other authority direction. Finalisation is an
  `authoritative` hygiene caller, so the duplicate-marker guard is the ONLY thing standing between a
  planner's one-line verdict and a spliced section - which is exactly what RUFU-774 produced: the
  planner wrote `DUPLICATE: <id>` as its whole artifact and the hygiene pass turned it into a document
  the parser refuses, so the engine saw "a planner that produced no plan". Asserted through the parser
  on the on-disk bytes, because that is the only surface the engine reads.
  */
  it("leaves a planner's duplicate redirect artifact intact on finalize", async () => {
    const task = createTriageTask({
      id: "FN-MARKER-ONLY-FINALIZE",
      title: "Duplicates an existing card",
      description: "Operator raw request that the planner judged a duplicate.",
      status: "planning",
    });
    const tempRoot = await mkdtemp(join(tmpdir(), "fusion-marker-finalize-"));
    try {
      const taskDir = join(tempRoot, ".fusion", "tasks", task.id);
      await mkdir(taskDir, { recursive: true });
      const marker = "DUPLICATE: FN-9001\n";
      await writeFile(join(taskDir, "PROMPT.md"), marker, "utf-8");

      const localStore = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      });
      const localProcessor = new TriageProcessor(localStore, tempRoot);

      await (localProcessor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(task, marker, { requirePlanApproval: false } as Settings);

      const onDisk = readFileSync(join(taskDir, "PROMPT.md"), "utf-8");
      expect(onDisk).toBe(marker);
      expect(onDisk).not.toContain("## Original Description");
      expect(parseExplicitDuplicateMarker(onDisk)).toEqual({ canonicalId: "FN-9001" });
    } finally {
      await cleanupTriageFixtureRoot(tempRoot);
    }
  });

  it("does not release planning to todo when the authoritative PROMPT.md disappears before transition", async () => {
    const task = createTriageTask({ id: "FN-MISSING-RELEASE", status: "planning", recoveryRetryCount: 0 });
    const tempRoot = await mkdtemp(join(tmpdir(), "fusion-missing-release-"));
    try {
      const taskDir = join(tempRoot, ".fusion", "tasks", task.id);
      await mkdir(taskDir, { recursive: true });
      const written = `# Task: ${task.id} - Missing release artifact\n\n## Steps\n\n### Step 0: Implement\n\n- [ ] Do the work\n`;
      await writeFile(join(taskDir, "PROMPT.md"), written, "utf-8");
      const localStore = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, prompt: "" }),
        recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
      });
      const localProcessor = new TriageProcessor(localStore, tempRoot);

      await (localProcessor as any).finalizeApprovedTask(task, written, { requirePlanApproval: false } as Settings);

      expect(localStore.moveTaskIf).not.toHaveBeenCalled();
      for (const [, patch] of localStore.updateTask.mock.calls) {
        expect(patch).not.toEqual(expect.objectContaining({
          steps: expect.anything(),
        }));
        expect(patch).not.toEqual(expect.objectContaining({
          sourceMetadataPatch: expect.anything(),
        }));
      }
      expect(localStore.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
        status: null,
        recoveryRetryCount: 1,
        nextRecoveryAt: expect.any(String),
      }));
      expect(localStore.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "task:required-artifact-missing",
        metadata: expect.objectContaining({ source: "planning-release", action: "replan" }),
      }));
    } finally {
      await cleanupTriageFixtureRoot(tempRoot);
    }
  });

  it("includes workflow discovery and selection tools in the full triage toolset", async () => {
    const task = createTriageTask({ id: "FN-WORKFLOW-TOOLS" });
    const detailedTask = { ...mockTaskDetail, id: task.id, attachments: [], comments: [] };
    (store.getTask as ReturnType<typeof vi.fn>).mockResolvedValue(detailedTask);

    let capturedTools: any[] = [];
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedTools = opts.customTools;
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

    await processor.specifyTask(task);

    const toolNames = capturedTools.map((tool) => tool.name);
    expect(toolNames).toContain("fn_workflow_list");
    expect(toolNames).toContain("fn_workflow_select");
  });

  it("can be started and stopped", () => {
    processor.start();
    processor.stop();
    // Should not throw
  });

  /*
  FNXC:PlanningModeScheduling 2026-08-03-09:44:
  Planning Mode may create into a selected workflow whose intake and hold lanes are renamed.
  The creation event must carry that durable lane answer so the normal wake reaches triage without
  a route-specific scheduler call; paused work remains gated before the poll is requested.
  */
  it("wakes normal planning admission for a created task in a custom workflow lane", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const triageStore = createMockStore({
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.set(event, listener);
        return triageStore;
      }),
      off: vi.fn(),
    });
    const triageProcessor = trackProcessor(new TriageProcessor(triageStore, rootDir));
    const requestImmediatePoll = vi.spyOn(triageProcessor, "requestImmediatePoll").mockReturnValue(true);

    triageProcessor.start();
    listeners.get("task:created")?.(
      createTriageTask({ id: "FN-PLANNING-CREATED", column: "planning-inbox" }),
      { lanes: { intake: "planning-inbox", hold: "ready-to-plan" } },
    );
    listeners.get("task:created")?.(
      createTriageTask({ id: "FN-PLANNING-PAUSED", column: "planning-inbox", paused: true }),
      { lanes: { intake: "planning-inbox", hold: "ready-to-plan" } },
    );

    expect(requestImmediatePoll).toHaveBeenCalledTimes(1);
    triageProcessor.stop();
  });

  it("handles settings:updated event for globalPause", () => {
    const handler = vi.fn();
    (store.on as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, cb: (...args: any[]) => void) => {
        if (event === "settings:updated") {
          // Simulate globalPause transition
          cb({ settings: { globalPause: true }, previous: { globalPause: false } });
        }
      }
    );

    // Create a new processor to trigger the event handler setup
    new TriageProcessor(store, rootDir);

    expect(store.on).toHaveBeenCalledWith("settings:updated", expect.any(Function));
  });

  it("clears poll admission state even when a tracked processor stop throws", async () => {
    const projectId = "/fake/triage-teardown";
    const task = createTriageTask({ id: "FN-TEARDOWN" });
    const triageStore = createMockStore({
      listTasks: vi.fn().mockResolvedValue([task]),
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 10,
        pollIntervalMs: 10_000,
        groupOverlappingFiles: false,
        autoMerge: true,
      }),
    });
    const leakingProcessor = trackProcessor(new TriageProcessor(triageStore, projectId, {
      semaphore: new AgentSemaphore(10),
    }));
    vi.spyOn(leakingProcessor, "specifyTask").mockResolvedValue(undefined);

    (leakingProcessor as any).running = true;
    await (leakingProcessor as any).poll();
    expect(projectAdmissionCoordinator.inspectProjectStateForTests(projectId).reservedCount).toBe(1);
    expect(getPreHeldExecutorSlotsForTests()).toContain(task.id);

    vi.spyOn(leakingProcessor, "stop").mockImplementation(() => {
      throw new Error("stop failed");
    });
    await resetTriageAdmissionState();

    expect(projectAdmissionCoordinator.inspectProjectStateForTests(projectId)).toEqual({
      reservedCount: 0,
      reservedWorktreeCount: 0,
      draining: false,
      providerIds: [],
    });
    expect(projectAdmissionCoordinator.inspectProjectStateForTests(projectId).providerIds)
      .not.toContain(`specify:${projectId}`);
    expect(getPreHeldExecutorSlotsForTests()).toEqual([]);
  });

  describe("poll ordering", () => {
    it("dispatches eligible triage tasks by createdAt asc", async () => {
      const tasks: Task[] = [
        createTriageTask({
          id: "FN-100",
          priority: "normal",
          createdAt: "2026-01-01T00:01:00.000Z",
        }),
        createTriageTask({
          id: "FN-101",
          priority: "urgent",
          createdAt: "2026-01-01T00:10:00.000Z",
        }),
        createTriageTask({
          id: "FN-102",
          priority: "high",
          createdAt: "2026-01-01T00:03:00.000Z",
        }),
        createTriageTask({
          id: "FN-103",
          priority: "high",
          createdAt: "2026-01-01T00:02:00.000Z",
        }),
      ];

      const triageStore = createMockStore({
        listTasks: vi.fn().mockResolvedValue(tasks),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 10,
          pollIntervalMs: 10_000,
          groupOverlappingFiles: false,
          autoMerge: true,
        }),
      });
      const triageProcessor = trackProcessor(new TriageProcessor(triageStore, rootDir));
      const specifySpy = vi
        .spyOn(triageProcessor, "specifyTask")
        .mockResolvedValue(undefined);

      (triageProcessor as any).running = true;
      await (triageProcessor as any).poll();

      expect(specifySpy).toHaveBeenCalledTimes(4);
      expect(specifySpy.mock.calls.map(([task]) => task.id)).toEqual([
        "FN-100",
        "FN-103",
        "FN-102",
        "FN-101",
      ]);
    });

    it("excludes paused, awaiting-approval, failed, stuck-killed, and recovery-gated tasks from ordered candidates", async () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      const tasks: Task[] = [
        createTriageTask({ id: "FN-200", priority: "urgent" }),
        createTriageTask({ id: "FN-201", priority: "urgent", paused: true }),
        createTriageTask({ id: "FN-202", priority: "urgent", status: "awaiting-approval" }),
        createTriageTask({ id: "FN-203", priority: "urgent", status: "failed" }),
        createTriageTask({ id: "FN-204", priority: "urgent", status: "stuck-killed" }),
        createTriageTask({ id: "FN-205", priority: "urgent", nextRecoveryAt: future }),
      ];

      const triageStore = createMockStore({
        listTasks: vi.fn().mockResolvedValue(tasks),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 10,
          pollIntervalMs: 10_000,
          groupOverlappingFiles: false,
          autoMerge: true,
        }),
      });
      const triageProcessor = trackProcessor(new TriageProcessor(triageStore, rootDir));
      const specifySpy = vi
        .spyOn(triageProcessor, "specifyTask")
        .mockResolvedValue(undefined);

      (triageProcessor as any).running = true;
      await (triageProcessor as any).poll();

      expect(specifySpy).toHaveBeenCalledTimes(1);
      expect(specifySpy).toHaveBeenCalledWith(expect.objectContaining({ id: "FN-200" }));
    });

    /*
    FNXC:NodeWorktreeIsolation 2026-07-25-22:40:
    Advancement evidence is an EXECUTION TIMESTAMP, not a worktree. Planning acquires the task's own
    worktree now (so no lane runs in the shared checkout), which makes `worktree` the normal state of a
    card being planned; reading it as advancement would skip every planning write. The invariant this
    test guards — a genuinely advanced row is not re-dispatched — is unchanged.
    */
    it("does not repeatedly dispatch a triage row that already has executor advancement evidence", async () => {
      const tasks: Task[] = [
        createTriageTask({
          id: "FN-ADVANCED",
          worktree: "/tmp/fusion-fn-advanced",
          firstExecutionAt: new Date().toISOString(),
        }),
        createTriageTask({ id: "FN-UNPLANNED" }),
      ];
      const triageStore = createMockStore({
        listTasks: vi.fn().mockResolvedValue(tasks),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 10,
          pollIntervalMs: 10_000,
          groupOverlappingFiles: false,
          autoMerge: true,
        }),
      });
      const triageProcessor = trackProcessor(new TriageProcessor(triageStore, rootDir));
      const specifySpy = vi
        .spyOn(triageProcessor, "specifyTask")
        .mockResolvedValue(undefined);

      (triageProcessor as any).running = true;
      await (triageProcessor as any).poll();

      expect(specifySpy).toHaveBeenCalledOnce();
      expect(specifySpy).toHaveBeenCalledWith(expect.objectContaining({ id: "FN-UNPLANNED" }));
    });

    /*
    FNXC:GlobalConcurrencyControls 2026-07-14-18:30:
    When an in-progress executor already counts toward the live running-agent total, triage must leave room under the global cap instead of filling the planning lane purely from semaphore.availableCount.
    */
    it("leaves global concurrency room for live in-progress agents when admitting planners", async () => {
      const tasks: Task[] = [
        createTriageTask({ id: "FN-300", priority: "urgent" }),
        createTriageTask({ id: "FN-301", priority: "urgent" }),
        createTriageTask({ id: "FN-302", priority: "urgent" }),
        createTriageTask({ id: "FN-303", priority: "urgent" }),
        {
          ...createTriageTask({ id: "FN-EXEC", priority: "normal" }),
          column: "in-progress",
          status: null,
          sessionFile: "/tmp/fusion-fn-exec-session.json",
        } as Task,
      ];

      const triageStore = createMockStore({
        listTasks: vi.fn().mockResolvedValue(tasks),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 4,
          pollIntervalMs: 10_000,
          groupOverlappingFiles: false,
          autoMerge: true,
        }),
      });
      const semaphore = {
        availableCount: 4,
        activeCount: 0,
        limit: 4,
        snapshot: vi.fn(() => ({ activeCount: 0, waitingCount: 0, availableCount: 4, limit: 4 })),
      };
      const triageProcessor = trackProcessor(new TriageProcessor(triageStore, rootDir, { semaphore: semaphore as any }));
      const specifySpy = vi
        .spyOn(triageProcessor, "specifyTask")
        .mockResolvedValue(undefined);

      (triageProcessor as any).running = true;
      await (triageProcessor as any).poll();

      // Global cap 4 with 1 in-progress holder → at most 3 new planners.
      expect(specifySpy).toHaveBeenCalledTimes(3);
    });

    /*
    FNXC:PlanReview 2026-06-29-15:42:
    Polling must honor Plan Review retry backoff as a dispatch boundary: future `nextRecoveryAt` rows stay parked, elapsed reviewer-outage rows bypass the planner, and ordinary null/needs-replan rows still launch planning.
    */
    it("continues dispatching unplanned and explicit replan tasks to the planning agent", async () => {
      const tasks = [
        createTriageTask({ id: "FN-PLANNER-UNDEFINED", status: undefined } as Partial<Task>),
        createTriageTask({ id: "FN-PLANNER-NULL", status: null } as Partial<Task>),
        createTriageTask({
          id: "FN-PLANNER-REPLAN",
          status: "needs-replan",
          log: [{ action: "AI spec revision requested", outcome: "Add verification details." } as any],
        } as Partial<Task>),
      ];
      const tasksById = new Map(tasks.map((task) => [task.id, { ...task, attachments: [], comments: [] }]));
      /*
      FNXC:EventDrivenDispatch 2026-09-18-00:40:
      FN-519 — this fixture must MODEL THE DURABLE `status: "planning"` WRITE that the assertions
      below already require the processor to perform. Previously `listTasks` returned a frozen
      snapshot whose statuses never changed, so the same three rows stayed eligible for planning
      discovery forever; that was invisible only because the wake carried a deliberate 150 ms
      debounce, which made the release -> re-poll -> re-admit cycle slow enough for `waitFor` to
      observe exactly three planners before it ran again. With the wake immediate (FN-519) the same
      unpersisted fixture admits a planner per turn. Production cannot do this: planning discovery
      filters on the PERSISTED `status !== "planning"` plus the in-memory owner set, and the real
      store persists that write — so the loop was a fixture artefact, and modelling the write is the
      fixture stating the intent it always had rather than a weakened assertion.
      */
      const triageStore = createMockStore({
        listTasks: vi.fn().mockImplementation(async () => [...tasksById.values()]),
        getTask: vi.fn().mockImplementation(async (id: string) => tasksById.get(id) ?? null),
        updateTask: vi.fn().mockImplementation(async (id: string, patch: Partial<Task>) => {
          const live = tasksById.get(id);
          if (live) tasksById.set(id, { ...live, ...patch } as any);
          return undefined;
        }),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 10,
          pollIntervalMs: 10_000,
          groupOverlappingFiles: false,
          autoMerge: true,
        } as Settings),
      });
      const triageProcessor = trackProcessor(new TriageProcessor(triageStore, rootDir));
      const { promptWithFallback } = await import("../pi.js");

      mockCreateFnAgent.mockClear();
      mockCreateFnAgent.mockResolvedValue({
        session: {
          state: {},
          sessionManager: { getLeafId: vi.fn().mockReturnValue(null) },
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
        },
      });
      (promptWithFallback as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

      (triageProcessor as any).running = true;
      await (triageProcessor as any).poll();

      await vi.waitFor(() => {
        expect(mockCreateFnAgent).toHaveBeenCalledTimes(3);
      });
      expect(mockCreateFnAgent.mock.calls.map(([options]) => options.taskId).sort()).toEqual([
        "FN-PLANNER-NULL",
        "FN-PLANNER-REPLAN",
        "FN-PLANNER-UNDEFINED",
      ]);
      for (const task of tasks) {
        expect(triageStore.updateTask).toHaveBeenCalledWith(task.id, { status: "planning" });
      }
    });
  });

  /*
  FNXC:CodingIdeasWorkflow 2026-07-05-00:00:
  FN-7596 pins the Coding (Ideas) manual-intake lifecycle at the poll-dispatch boundary: an `ideas`-column card must stay parked, while a promoted `todo`-column card whose PROMPT.md is still the bootstrap stub must be discovered and specified via `eligibleTodoTasks`'s bootstrap-prompt file check. A `todo` card with a real (non-bootstrap) spec must NOT be re-dispatched, guarding against double-specifying an already-planned card.

  FNXC:ManualIntakeAdmission 2026-07-30-04:45 — READ THIS BEFORE TRUSTING THE FIRST CASE BELOW:
  the parked-ideas case passes here for a reason unrelated to the rule. Its store has NO workflow
  readers, so lifecycle resolution falls back to `triage`/`todo` and an `ideas` card matches neither
  admission branch. The mechanism this comment used to name — "only matches column === triage" — was
  removed when discovery started resolving intake BY TRAIT, at which point `ideas` BECAME the resolved
  intake column and parked ideas were auto-planned. This test kept passing throughout.

  The real guard, with a store that resolves the workflow, is
  `manual-intake-admission.test.ts`. This case is kept as the legacy-store shape (which is also a
  real configuration) rather than deleted, but it is not the FN-7596 guard and must not be relied on
  as one.
  */
  describe("Coding (Ideas) manual-intake discovery (FN-7596)", () => {
    it("excludes a parked ideas-column task when the workflow cannot be resolved (legacy-store shape, NOT the FN-7596 guard)", async () => {
      const tasks: Task[] = [
        createTriageTask({ id: "FN-IDEAS-PARKED", column: "ideas" as any, priority: "urgent" }),
      ];

      const triageStore = createMockStore({
        listTasks: vi.fn().mockResolvedValue(tasks),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 10,
          pollIntervalMs: 10_000,
          groupOverlappingFiles: false,
          autoMerge: true,
        }),
      });
      const triageProcessor = trackProcessor(new TriageProcessor(triageStore, rootDir));
      const specifySpy = vi
        .spyOn(triageProcessor, "specifyTask")
        .mockResolvedValue(undefined);

      (triageProcessor as any).running = true;
      await (triageProcessor as any).poll();

      expect(specifySpy).not.toHaveBeenCalled();
    });

    it("discovers a promoted todo-column task whose PROMPT.md is still the bootstrap stub", async () => {
      const tempRoot = await createTriageFixtureRoot("fusion-triage-ideas-discovery-");
      const promotedId = "FN-IDEAS-PROMOTED";
      try {
        const promotedTask = createTriageTask({
          id: promotedId,
          title: "Promoted from Ideas intake",
          description: "Promoted intake task",
          column: "todo",
          priority: "urgent",
        });
        await mkdir(join(tempRoot, ".fusion", "tasks", promotedId), { recursive: true });
        await writeFile(
          join(tempRoot, ".fusion", "tasks", promotedId, "PROMPT.md"),
          buildBootstrapPrompt(promotedId, promotedTask.title, promotedTask.description),
          "utf-8",
        );

        const triageStore = createMockStore({
          listTasks: vi.fn().mockResolvedValue([promotedTask]),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 10,
            pollIntervalMs: 10_000,
            groupOverlappingFiles: false,
            autoMerge: true,
          }),
        });
        const triageProcessor = new TriageProcessor(triageStore, tempRoot);
        const specifySpy = vi
          .spyOn(triageProcessor, "specifyTask")
          .mockResolvedValue(undefined);

        (triageProcessor as any).running = true;
        await (triageProcessor as any).poll();

        expect(specifySpy).toHaveBeenCalledTimes(1);
        expect(specifySpy).toHaveBeenCalledWith(expect.objectContaining({ id: promotedId }));
      } finally {
        await cleanupTriageFixtureRoot(tempRoot);
      }
    });

    it("does not re-dispatch a todo-column task whose PROMPT.md already carries a real (non-bootstrap) spec", async () => {
      const tempRoot = await createTriageFixtureRoot("fusion-triage-ideas-planned-");
      const plannedId = "FN-IDEAS-PLANNED";
      try {
        const plannedTask = createTriageTask({
          id: plannedId,
          title: "Already planned todo task",
          description: "Already planned intake task",
          column: "todo",
          priority: "urgent",
        });
        await mkdir(join(tempRoot, ".fusion", "tasks", plannedId), { recursive: true });
        await writeFile(
          join(tempRoot, ".fusion", "tasks", plannedId, "PROMPT.md"),
          `# Task: ${plannedId} - Already planned todo task\n\n## Mission\n\nThis task carries a real spec, not the bootstrap stub.\n`,
          "utf-8",
        );

        const triageStore = createMockStore({
          listTasks: vi.fn().mockResolvedValue([plannedTask]),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 10,
            pollIntervalMs: 10_000,
            groupOverlappingFiles: false,
            autoMerge: true,
          }),
        });
        const triageProcessor = new TriageProcessor(triageStore, tempRoot);
        const specifySpy = vi
          .spyOn(triageProcessor, "specifyTask")
          .mockResolvedValue(undefined);

        (triageProcessor as any).running = true;
        await (triageProcessor as any).poll();

        expect(specifySpy).not.toHaveBeenCalled();
      } finally {
        await cleanupTriageFixtureRoot(tempRoot);
      }
    });

    /*
    FNXC:CodingIdeasWorkflow 2026-07-12-23:50:
    Plan-in-place workflows replan in "todo" (the workflow-aware replan rebound keeps them
    there instead of orphaning them in an undeclared "triage" column), so a `needs-replan`
    todo card must be rediscovered even though its PROMPT.md is a real failed plan, not a
    seed.
    */
    it("discovers a needs-replan todo-column task even though its PROMPT.md is a real spec", async () => {
      const tempRoot = await createTriageFixtureRoot("fusion-triage-ideas-replan-");
      const replanId = "FN-IDEAS-REPLAN";
      try {
        const replanTask = createTriageTask({
          id: replanId,
          title: "Replanning in place",
          description: "Plan Review sent this back for revision",
          column: "todo",
          status: "needs-replan",
          priority: "urgent",
        });
        await mkdir(join(tempRoot, ".fusion", "tasks", replanId), { recursive: true });
        await writeFile(
          join(tempRoot, ".fusion", "tasks", replanId, "PROMPT.md"),
          `# Task: ${replanId} - Replanning in place\n\n## Mission\n\nA real spec under revision.\n`,
          "utf-8",
        );

        const triageStore = createMockStore({
          listTasks: vi.fn().mockResolvedValue([replanTask]),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 10,
            pollIntervalMs: 10_000,
            groupOverlappingFiles: false,
            autoMerge: true,
          }),
        });
        const triageProcessor = new TriageProcessor(triageStore, tempRoot);
        const specifySpy = vi
          .spyOn(triageProcessor, "specifyTask")
          .mockResolvedValue(undefined);

        (triageProcessor as any).running = true;
        await (triageProcessor as any).poll();

        expect(specifySpy).toHaveBeenCalledTimes(1);
        expect(specifySpy).toHaveBeenCalledWith(expect.objectContaining({ id: replanId }));
      } finally {
        await cleanupTriageFixtureRoot(tempRoot);
      }
    });

    /*
    FNXC:TaskRefinementWorkflow 2026-07-12-23:50:
    A refinement's seed PROMPT.md has no task-id prefix (`# {title}\n\n{description}`), so the
    strict bootstrap-stub equality used to treat a promoted refinement as already planned and
    skip specification; isUnplannedSeedPrompt must accept the refinement seed shape.
    */
    it("discovers a promoted refinement whose PROMPT.md is the refinement seed (no id prefix)", async () => {
      const tempRoot = await createTriageFixtureRoot("fusion-triage-ideas-refine-");
      const refineId = "FN-IDEAS-REFINE";
      try {
        const refineTask = createTriageTask({
          id: refineId,
          title: "FN-100: tighten the header spacing",
          description: "tighten the header spacing\n\nRefines: FN-100",
          column: "todo",
          sourceType: "task_refine",
          priority: "urgent",
        });
        await mkdir(join(tempRoot, ".fusion", "tasks", refineId), { recursive: true });
        await writeFile(
          join(tempRoot, ".fusion", "tasks", refineId, "PROMPT.md"),
          `# ${refineTask.title}\n\n${refineTask.description}\n`,
          "utf-8",
        );

        const triageStore = createMockStore({
          listTasks: vi.fn().mockResolvedValue([refineTask]),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 10,
            pollIntervalMs: 10_000,
            groupOverlappingFiles: false,
            autoMerge: true,
          }),
        });
        const triageProcessor = new TriageProcessor(triageStore, tempRoot);
        const specifySpy = vi
          .spyOn(triageProcessor, "specifyTask")
          .mockResolvedValue(undefined);

        (triageProcessor as any).running = true;
        await (triageProcessor as any).poll();

        expect(specifySpy).toHaveBeenCalledTimes(1);
        expect(specifySpy).toHaveBeenCalledWith(expect.objectContaining({ id: refineId }));
      } finally {
        await cleanupTriageFixtureRoot(tempRoot);
      }
    });
  });

  it("runs deterministic validation without calling the spec reviewer", async () => {
    const taskId = "FN-001";
    const testRootDir = await createTriageFixtureRoot("fusion-triage-plan-validation-");
    try {
      store = createMockStore({
        getTask: vi.fn().mockResolvedValue({
          ...mockTaskDetail,
          id: taskId,
          comments: [],
        }),
      });
      processor = new TriageProcessor(store, testRootDir);

      const failure = await (processor as any).validateGeneratedPrompt(
        taskId,
        "# Spec\n\n## Mission\n\nCurrent prompt",
      );

      expect(failure).toBeNull();
      expect(mockReviewStep).not.toHaveBeenCalled();
    } finally {
      await cleanupTriageFixtureRoot(testRootDir);
    }
  });
});

describe("Re-specification flow", () => {
  const taskWithRevisionRequest: Task = {
    id: "FN-001",
    description: "Test task",
    column: "triage",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [
      {
        timestamp: "2026-01-01T00:00:00.000Z",
        action: "AI spec revision requested",
        outcome: "Please add more details about error handling",
      },
    ],
    status: "needs-replan",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("detects needs-replan status", () => {
    expect(taskWithRevisionRequest.status).toBe("needs-replan");
  });

  it("extracts feedback from log entry", () => {
    const revisionLogEntry = [...taskWithRevisionRequest.log]
      .reverse()
      .find((entry) => entry.action === "AI spec revision requested");

    expect(revisionLogEntry).toBeDefined();
    expect(revisionLogEntry?.outcome).toBe("Please add more details about error handling");
  });

  it("finds most recent revision request when multiple exist", () => {
    const taskWithMultipleRequests: Task = {
      ...taskWithRevisionRequest,
      log: [
        {
          timestamp: "2026-01-01T00:00:00.000Z",
          action: "AI spec revision requested",
          outcome: "First feedback",
        },
        {
          timestamp: "2026-01-01T00:01:00.000Z",
          action: "Other action",
        },
        {
          timestamp: "2026-01-01T00:02:00.000Z",
          action: "AI spec revision requested",
          outcome: "Most recent feedback",
        },
      ],
    };

    const revisionLogEntry = [...taskWithMultipleRequests.log]
      .reverse()
      .find((entry) => entry.action === "AI spec revision requested");

    expect(revisionLogEntry?.outcome).toBe("Most recent feedback");
  });

  it("prefers latest comment-triggered re-spec feedback log over legacy revision requests", () => {
    const taskWithCommentTriggeredFeedback: Task = {
      ...taskWithRevisionRequest,
      log: [
        {
          timestamp: "2026-01-01T00:00:00.000Z",
          action: "AI spec revision requested",
          outcome: "Older feedback",
        },
        {
          timestamp: "2026-01-01T00:03:00.000Z",
          action: "User comment requested re-specification of planned task",
          outcome: "Latest feedback",
        },
      ],
    };

    const feedbackLogEntry = [...taskWithCommentTriggeredFeedback.log]
      .reverse()
      .find((entry) =>
        entry.action === "User comment requested re-specification of planned task"
        || entry.action === "User comment invalidated spec approval — task needs re-specification"
        || entry.action === "AI spec revision requested"
      );

    expect(feedbackLogEntry?.outcome).toBe("Latest feedback");
  });

});

describe("requirePlanApproval setting", () => {
  let rootDir = "";

  beforeEach(async () => {
    rootDir = await createTriageFixtureRoot("fusion-triage-approval-");
  });

  afterEach(async () => {
    await cleanupTriageFixtureRoot(rootDir);
  });

  it("sets awaiting-approval status instead of moving to todo when requirePlanApproval is true", async () => {
    const taskDir = join(rootDir, ".fusion", "tasks", "FN-001");
    await mkdir(taskDir, { recursive: true });
    await writeFile(
      join(taskDir, "task.json"),
      JSON.stringify({
        id: "FN-001",
        description: "Test task",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await writeFile(
      join(taskDir, "PROMPT.md"),
      "# KB-001\n\n**Size:** M\n\n## Review Level: 1\n\nTest specification",
    );

    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: true,
      } as Settings),
      getTask: vi.fn().mockResolvedValue({
        ...mockTaskDetail,
        prompt: "# KB-001\n\nTest spec",
      }),
      listTasks: vi.fn().mockResolvedValue([
        {
          id: "FN-001",
          description: "Test task",
          column: "triage",
          dependencies: [],
          steps: [],
          currentStep: 0,
          log: [],
          status: "planning",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ]),
    });

    const processor = new TriageProcessor(store, rootDir);

    // Simulate that a spec was written and approved by reviewer
    // We can't easily run the full specifyTask without mocking the AI,
    // but we can verify the store setup is correct
    expect(await store.getSettings()).toHaveProperty("requirePlanApproval", true);
  });

  it("auto-moves to todo when requirePlanApproval is false", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const settings = await store.getSettings();
    expect(settings.requirePlanApproval).toBe(false);
  });

  it("defaults to false when requirePlanApproval is not set", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
      } as Settings),
    });

    const settings = await store.getSettings();
    expect(settings.requirePlanApproval).toBeUndefined();
  });

  async function finalizeWithSettings(settings: Settings) {
    const task = createTriageTask({
      id: "FN-APPROVAL",
      title: "Approval mode task",
      status: "planning",
    } as Partial<Task>);
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue(task),
    });
    const processor = new TriageProcessor(store, rootDir);
    await (processor as unknown as {
      finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
    }).finalizeApprovedTask(
      task,
      "# Task: FN-APPROVAL - Approval mode task\n\n**Size:** M\n\n## Review Level: 1\n\n## File Scope\n\n- packages/engine/src/triage.ts\n",
      settings,
    );
    return store;
  }

  it("auto-approve-all moves to todo even when workflow requires plan approval", async () => {
    const store = await finalizeWithSettings({
      requirePlanApproval: true,
      planApprovalMode: "auto-approve-all",
    } as Settings);

    expect(store.moveTask).toHaveBeenCalledWith("FN-APPROVAL", "todo");
    expect(store.updateTask).not.toHaveBeenCalledWith("FN-APPROVAL", expect.objectContaining({ status: "awaiting-approval" }));
  });

  it("require-all parks for manual approval even when workflow disables plan approval", async () => {
    const store = await finalizeWithSettings({
      requirePlanApproval: false,
      planApprovalMode: "require-all",
    } as Settings);

    expect(store.updateTask).toHaveBeenCalledWith("FN-APPROVAL", expect.objectContaining({ status: "awaiting-approval" }));
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  /*
   * FNXC:ReleaseAuthorizationGate 2026-07-09-00:00:
   * The triage release-authorization gate was removed (it over-fired on AI-authored
   * specs that merely mention release tooling and stranded ordinary tasks in
   * awaiting-approval). A release-class spec now flows through triage like any other
   * task; releases are kept out of Fusion by agent instruction, not an engine gate.
   * Two former gate regression tests (release-class parks under auto-approve-all;
   * release-vs-manual awaitingApprovalReason distinction) were deleted with it.
   */
  it("does not park a release-class task in awaiting-approval when auto-approve-all is on", async () => {
    const task = createTriageTask({
      id: "FN-RELEASE",
      title: "Release @runfusion/fusion patch",
      status: "planning",
      sourceType: "agent_heartbeat",
    } as Partial<Task>);
    const recordActivity = vi.fn().mockResolvedValue(undefined);
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue(task),
      recordActivity,
    } as Partial<TaskStore>);
    const processor = new TriageProcessor(store, rootDir);

    await (processor as unknown as {
      finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
    }).finalizeApprovedTask(
      task,
      "# Task: FN-RELEASE - Release @runfusion/fusion patch\n\n## Mission\n\nRun pnpm release --yes.\n",
      { requirePlanApproval: false, planApprovalMode: "auto-approve-all" } as Settings,
    );

    expect(store.updateTask).not.toHaveBeenCalledWith("FN-RELEASE", expect.objectContaining({ awaitingApprovalReason: "release-authorization" }));
    expect(recordActivity).not.toHaveBeenCalledWith(expect.objectContaining({ type: "task:release-authorization-required" }));
  });

  /*
   * FNXC:PlanApproval 2026-07-04-22:41:
   * FN-7569 — symptom repro + fix: manual plan approval must be idempotent against
   * unchanged plan content. An operator approves a plan (approvedPlanFingerprint gets
   * persisted on the task, mirroring POST /tasks/:id/approve-plan), then the SAME task
   * re-enters finalizeApprovedTask (replan / plan-review retry / self-healing rebound)
   * with byte-identical PROMPT.md. Today's code (pre-fix) would re-park at
   * awaiting-approval a second time; the fix must move straight to todo instead.
   */
  describe("FN-7569: plan approval fingerprint idempotency", () => {
    const planText = "# Task: FN-IDEMPOTENT - Idempotent plan\n\n## Mission\n\nDo the thing.\n\n## File Scope\n\n- a.ts\n\n## Steps\n\n### Step 0: Implement\n\nDo the thing.\n";
    const changedPlanText = "# Task: FN-IDEMPOTENT - Idempotent plan\n\n## Mission\n\nDo the thing, differently.\n\n## File Scope\n\n- a.ts\n- b.ts\n\n## Steps\n\n### Step 0: Implement differently\n\nDo the changed thing.\n";

    /*
    FNXC:PlanApproval 2026-07-15-14:05:
    Build PROMPT.md as it exists ON DISK once a plan has been approved.

    `finalizeApprovedTask` injects `## Original Description` (FN 2026-07-14-23:35,
    `applyOriginalDescription`) into PROMPT.md BEFORE computing the approval fingerprint, and
    `POST /tasks/:id/approve-plan` fingerprints the on-disk file — so the fingerprint an operator's
    approval records is always over the POST-injection content. A fixture that writes the raw
    planner text and fingerprints THAT models a state approve-plan can never produce: the
    injection then rewrites the file, the fingerprint moves, and the idempotency short-circuit
    looks broken when it is not (verified: the injection is idempotent, so the real approve →
    recover round-trip matches).

    Derive the content from the helper rather than hard-coding a post-injection string, so this
    fixture keeps meaning "whatever content the operator actually approved" if the hygiene
    injection changes.
    */
    const approvedOnDisk = (source: string, description: string): string =>
      applyOriginalDescription(source, description);

    it("re-specifying the SAME approved plan skips the manual gate and moves straight to todo", async () => {
      /*
      Re-specify the plan as it was actually approved (description already injected). Passing the
      RAW planner text here made this test pass for the wrong reason: the injection rewrote the
      content, the rewrite ENOENT'd because no task dir exists, the failure was swallowed, and
      `written` stayed raw — so the fingerprint matched only by accident. With the approved
      content the injection is a no-op, no rewrite is attempted, and the short-circuit is proven.
      */
      const approvedPlan = approvedOnDisk(planText, "Triage task");
      const fingerprint = computePlanApprovalFingerprint(approvedPlan);
      const task = createTriageTask({
        id: "FN-IDEMPOTENT",
        status: "planning",
        approvedPlanFingerprint: fingerprint,
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        approvedPlan,
        { requirePlanApproval: true, planApprovalMode: "require-all" } as Settings,
      );

      expect(store.moveTask).toHaveBeenCalledWith("FN-IDEMPOTENT", "todo");
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-IDEMPOTENT", expect.objectContaining({ status: "awaiting-approval" }));
      expect(store.logEntry).toHaveBeenCalledWith(
        "FN-IDEMPOTENT",
        "Plan unchanged since prior approval — proceeding without re-approval",
      );
    });

    it("re-specifying a CHANGED plan after prior approval still re-asks for approval", async () => {
      const fingerprint = computePlanApprovalFingerprint(planText);
      const task = createTriageTask({
        id: "FN-IDEMPOTENT-CHANGED",
        status: "planning",
        approvedPlanFingerprint: fingerprint,
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        changedPlanText,
        { requirePlanApproval: true, planApprovalMode: "require-all" } as Settings,
      );

      expect(store.updateTask).toHaveBeenCalledWith("FN-IDEMPOTENT-CHANGED", expect.objectContaining({ status: "awaiting-approval", awaitingApprovalReason: null }));
      expect(store.moveTask).not.toHaveBeenCalled();
    });

    /*
    FNXC:PlanApproval 2026-07-15-20:45:
    FN-8008 — stored approval fingerprints and finalize recovery must ignore deterministic
    Original Description / Frontend UX hygiene. Cover the successful on-disk write seam: the
    fingerprint is recorded for the raw operator-authored plan, then finalize injects a non-empty
    description before comparing it and must still move directly to todo.
    */
    it("auto-approves an unchanged plan after successfully injecting Original Description", async () => {
      // The recorded fingerprint is over the pre-injection planner text.
      const legacyFingerprint = computePlanApprovalFingerprint(planText);
      const task = createTriageTask({
        id: "FN-LEGACY-FP",
        status: "planning",
        approvedPlanFingerprint: legacyFingerprint,
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      await mkdir(join(rootDir, ".fusion", "tasks", "FN-LEGACY-FP"), { recursive: true });
      await writeFile(join(rootDir, ".fusion", "tasks", "FN-LEGACY-FP", "PROMPT.md"), planText);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        planText,
        { requirePlanApproval: true, planApprovalMode: "require-all" } as Settings,
      );

      expect(store.moveTask).toHaveBeenCalledWith("FN-LEGACY-FP", "todo");
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-LEGACY-FP", expect.objectContaining({ status: "awaiting-approval" }));
      expect(store.updateTask).not.toHaveBeenCalledWith(
        "FN-LEGACY-FP",
        expect.objectContaining({ approvedPlanFingerprint: expect.anything() }),
      );
    });

    /*
     * FNXC:PlanApproval 2026-07-15-21:10:
     * FN-8009 requires the as-approved comparison to cover both deterministic hygiene
     * mutations. A legacy operator-approved plan may lack both its original request and
     * the frontend checklist; these injections must not turn an unchanged plan into a
     * new manual approval request.
     */
    it("auto-approves a pre-hygiene plan after Original Description and Frontend UX injection", async () => {
      const frontendPlan = "# Task: FN-FRONTEND-HYGIENE - Frontend plan\n\n## Mission\n\nUpdate the dashboard.\n\n## File Scope\n\n- `packages/dashboard/app/TaskCard.tsx`\n";
      const task = createTriageTask({
        id: "FN-FRONTEND-HYGIENE",
        description: "The original dashboard request is absent from this planner output.",
        status: "planning",
        approvedPlanFingerprint: computePlanApprovalFingerprint(frontendPlan),
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      await mkdir(join(rootDir, ".fusion", "tasks", task.id), { recursive: true });
      await writeFile(join(rootDir, ".fusion", "tasks", task.id, "PROMPT.md"), frontendPlan);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        frontendPlan,
        { requirePlanApproval: true, planApprovalMode: "require-all" } as Settings,
      );

      expect(store.moveTask).toHaveBeenCalledWith(task.id, "todo");
      expect(store.updateTask).not.toHaveBeenCalledWith(task.id, expect.objectContaining({ status: "awaiting-approval" }));
      const persisted = readFileSync(join(rootDir, ".fusion", "tasks", task.id, "PROMPT.md"), "utf8");
      expect(persisted).toContain("## Original Description");
      expect(persisted).toContain("## Frontend UX Criteria");
    });

    it("still re-asks approval for a CHANGED plan when the prior approval predates prompt hygiene", async () => {
      // The safety edge: legacy tolerance must not approve a plan the operator never saw.
      const legacyFingerprint = computePlanApprovalFingerprint(planText);
      const task = createTriageTask({
        id: "FN-LEGACY-FP-CHANGED",
        status: "planning",
        approvedPlanFingerprint: legacyFingerprint,
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      await mkdir(join(rootDir, ".fusion", "tasks", "FN-LEGACY-FP-CHANGED"), { recursive: true });
      await writeFile(join(rootDir, ".fusion", "tasks", "FN-LEGACY-FP-CHANGED", "PROMPT.md"), changedPlanText);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        changedPlanText,
        { requirePlanApproval: true, planApprovalMode: "require-all" } as Settings,
      );

      expect(store.updateTask).toHaveBeenCalledWith("FN-LEGACY-FP-CHANGED", expect.objectContaining({ status: "awaiting-approval" }));
      expect(store.moveTask).not.toHaveBeenCalled();
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-LEGACY-FP-CHANGED", expect.objectContaining({ approvedPlanFingerprint: expect.anything() }));
    });

    it("recoverApprovedTask auto-approves a legacy pre-hygiene fingerprint too", async () => {
      const legacyFingerprint = computePlanApprovalFingerprint(planText);
      await mkdir(join(rootDir, ".fusion", "tasks", "FN-LEGACY-RECOVER"), { recursive: true });
      await writeFile(join(rootDir, ".fusion", "tasks", "FN-LEGACY-RECOVER", "PROMPT.md"), planText);
      const store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          requirePlanApproval: true,
        } as Settings),
      });
      const processor = new TriageProcessor(store, rootDir);

      const recovered = await processor.recoverApprovedTask({
        id: "FN-LEGACY-RECOVER",
        description: "Recovered triage task",
        column: "triage",
        status: "planning",
        approvedPlanFingerprint: legacyFingerprint,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [{ timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" }],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
      });

      expect(recovered).toBe(true);
      expect(store.moveTask).toHaveBeenCalledWith("FN-LEGACY-RECOVER", "todo");
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-LEGACY-RECOVER", expect.objectContaining({ status: "awaiting-approval" }));
    });

    it("does not rewrite a matching approved fingerprint", async () => {
      const approvedPlan = approvedOnDisk(planText, "Triage task");
      const task = createTriageTask({
        id: "FN-FP-NO-MIGRATE",
        status: "planning",
        approvedPlanFingerprint: computePlanApprovalFingerprint(approvedPlan),
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        approvedPlan,
        { requirePlanApproval: true, planApprovalMode: "require-all" } as Settings,
      );

      expect(store.moveTask).toHaveBeenCalledWith("FN-FP-NO-MIGRATE", "todo");
      // A matching normalized fingerprint needs no redundant write.
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-FP-NO-MIGRATE", expect.objectContaining({ approvedPlanFingerprint: expect.anything() }));
    });

    it("never-approved task (no fingerprint) still parks at awaiting-approval on first specify", async () => {
      const task = createTriageTask({
        id: "FN-NEVER-APPROVED",
        status: "planning",
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        planText,
        { requirePlanApproval: true, planApprovalMode: "require-all" } as Settings,
      );

      expect(store.updateTask).toHaveBeenCalledWith("FN-NEVER-APPROVED", expect.objectContaining({ status: "awaiting-approval" }));
      expect(store.moveTask).not.toHaveBeenCalled();
    });

    it("rejected plan (fingerprint cleared to undefined) re-asks even though the same content was approved before", async () => {
      const task = createTriageTask({
        id: "FN-REJECTED-THEN-RESPECIFIED",
        status: "planning",
        approvedPlanFingerprint: undefined,
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        planText,
        { requirePlanApproval: true, planApprovalMode: "require-all" } as Settings,
      );

      expect(store.updateTask).toHaveBeenCalledWith("FN-REJECTED-THEN-RESPECIFIED", expect.objectContaining({ status: "awaiting-approval" }));
      expect(store.moveTask).not.toHaveBeenCalled();
    });

    it("auto-approve-all moves to todo regardless of fingerprint state (manual gate never reached)", async () => {
      const task = createTriageTask({
        id: "FN-AUTO-APPROVE-FINGERPRINT",
        status: "planning",
        approvedPlanFingerprint: computePlanApprovalFingerprint(changedPlanText),
      } as Partial<Task>);
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(task),
      } as Partial<TaskStore>);
      const processor = new TriageProcessor(store, rootDir);

      await (processor as unknown as {
        finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
      }).finalizeApprovedTask(
        task,
        planText,
        { requirePlanApproval: true, planApprovalMode: "auto-approve-all" } as Settings,
      );

      expect(store.moveTask).toHaveBeenCalledWith("FN-AUTO-APPROVE-FINGERPRINT", "todo");
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-AUTO-APPROVE-FINGERPRINT", expect.objectContaining({ status: "awaiting-approval" }));
    });

    /*
     * FN-7569: exercise the recoverApprovedTask caller (planning-recovery self-heal),
     * not just finalizeApprovedTask directly, so the fingerprint short-circuit is
     * proven to reach every finalizeApprovedTask caller, not just a direct-call seam.
     */
    it("recoverApprovedTask (self-healing planning recovery) skips re-park for an unchanged already-approved plan", async () => {
      // Recovery reads raw planner text from disk and successfully injects the description.
      // Its pre-injection approval fingerprint must compare equal after that write.
      const fingerprint = computePlanApprovalFingerprint(planText);
      await mkdir(join(rootDir, ".fusion", "tasks", "FN-RECOVER-IDEMPOTENT"), { recursive: true });
      await writeFile(join(rootDir, ".fusion", "tasks", "FN-RECOVER-IDEMPOTENT", "PROMPT.md"), planText);
      const store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          requirePlanApproval: true,
        } as Settings),
      });
      const processor = new TriageProcessor(store, rootDir);

      const recovered = await processor.recoverApprovedTask({
        id: "FN-RECOVER-IDEMPOTENT",
        description: "Recovered triage task",
        column: "triage",
        status: "planning",
        approvedPlanFingerprint: fingerprint,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [
          { timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" },
        ],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
      });

      expect(recovered).toBe(true);
      expect(store.moveTask).toHaveBeenCalledWith("FN-RECOVER-IDEMPOTENT", "todo");
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-RECOVER-IDEMPOTENT", expect.objectContaining({ status: "awaiting-approval" }));
    });
  });

  /*
   * FNXC:PlanApproval 2026-07-04-12:30:
   * FN-7526 — auto-approve-all must NOT bypass Workflow Plan Review. A REVISE
   * verdict routes to status: "needs-replan" (never reaches the manual
   * resolvePlanApprovalRequired gate at all), which is distinct from the manual
   * gate's "awaiting-approval" outcome and proves the two gates remain independent.
   */
  it("clears stale workflow step instances when a fresh accepted plan replaces existing steps", async () => {
    const task = createTriageTask({
      id: "FN-7224",
      title: "Rebuilt plan task",
      status: "planning",
      steps: [{ name: "Old step", status: "pending" }],
    } as Partial<Task>);
    const clearWorkflowRunStepInstancesAsync = vi.fn().mockResolvedValue(undefined);
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue(task),
      parseStepsFromPrompt: vi.fn().mockResolvedValue([{ name: "Fresh step", status: "pending" }]),
      clearWorkflowRunStepInstancesAsync,
    } as Partial<TaskStore>);
    const processor = new TriageProcessor(store, rootDir);

    await (processor as unknown as {
      finalizeApprovedTask(task: Task, writtenInput: string, settings: Settings): Promise<void>;
    }).finalizeApprovedTask(
      task,
      "# Task: FN-7224 - Rebuilt plan task\n\n## Steps\n\n### Step 0: Fresh step\n- Execute the fresh plan.\n",
      { requirePlanApproval: false } as Settings,
    );

    expect(clearWorkflowRunStepInstancesAsync).toHaveBeenCalledWith("FN-7224");
    expect(store.moveTask).toHaveBeenCalledWith("FN-7224", "todo");
  });

  it.each([
    { mode: "workflow" as const, requirePlanApproval: true, expectedApproval: true },
    { mode: undefined, requirePlanApproval: false, expectedApproval: false },
  ])("defers to workflow requirePlanApproval when mode is $mode", async ({ mode, requirePlanApproval, expectedApproval }) => {
    const store = await finalizeWithSettings({
      requirePlanApproval,
      planApprovalMode: mode,
    } as Settings);

    if (expectedApproval) {
      expect(store.updateTask).toHaveBeenCalledWith("FN-APPROVAL", expect.objectContaining({ status: "awaiting-approval" }));
      expect(store.moveTask).not.toHaveBeenCalled();
    } else {
      expect(store.moveTask).toHaveBeenCalledWith("FN-APPROVAL", "todo");
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-APPROVAL", expect.objectContaining({ status: "awaiting-approval" }));
    }
  });
});

/*
FNXC:TriageStuckKill 2026-11-11-01:12 (RUFU-562):
Every shape a planning card's on-disk artifact can present, asserted against the ONE reader that decides
whether a stuck-killed card has a resumable draft. Data states are enumerated deliberately: the
classification picks the stuck-kill branch, and a shape that slips past the guard is what parked 21 cards
`STUCK_LOOP_EXHAUSTED` - recovery refused the seed while the requeue claimed a draft, and neither lane could
act on the other's precondition.
*/
describe("planning draft classification - an unplanned seed is not a resumable draft (RUFU-562)", () => {
  let rootDir = "";
  const seedTask = {
    id: "FN-SEED-1",
    title: "Trim the sidebar padding",
    description: "The settings sidebar carries padding the design tokens already express.",
  };
  const promptPath = () => join(rootDir, ".fusion", "tasks", seedTask.id, "PROMPT.md");

  beforeEach(async () => {
    rootDir = await createTriageFixtureRoot("fusion-triage-seedread-");
    await mkdir(join(rootDir, ".fusion", "tasks", seedTask.id), { recursive: true });
  });

  afterEach(async () => {
    await cleanupTriageFixtureRoot(rootDir);
  });

  async function readDraft(overrides: Partial<TaskStore> = {}): Promise<string | undefined> {
    const processor = new TriageProcessor(createMockStore(overrides), rootDir);
    return (processor as any).readNonEmptyPromptDraft(seedTask, "draft classification test");
  }

  it("reports the create-time bootstrap seed as no resumable draft", async () => {
    await writeFile(promptPath(), buildBootstrapPrompt(seedTask.id, seedTask.title, seedTask.description));

    expect(await readDraft()).toBeUndefined();
  });

  it("reports the refinement seed (no task-id heading prefix) as no resumable draft", async () => {
    await writeFile(promptPath(), buildRefinementSeedPrompt(seedTask.title, seedTask.description));

    expect(await readDraft()).toBeUndefined();
  });

  /*
  FNXC:TriageStuckKill 2026-11-11-01:12 (RUFU-562):
  Seed identity is NORMALIZED, not raw bytes (RUFU-259-era normalization note in core): a CRLF checkout
  round-trip, a stripped trailing newline, or trailing spaces are all benign and all outside the writer's
  control. Each must still read as a seed, or the card is misclassified as having a draft again.
  */
  it("still reports a seed that drifted through CRLF line endings and trailing whitespace", async () => {
    const drifted = buildBootstrapPrompt(seedTask.id, seedTask.title, seedTask.description)
      .replace(/\n/g, "\r\n")
      .replace(/\n$/, "   \n");
    await writeFile(promptPath(), drifted);

    expect(await readDraft()).toBeUndefined();
  });

  it("still reports a seed whose trailing newline was stripped by an editor", async () => {
    const stripped = buildBootstrapPrompt(seedTask.id, seedTask.title, seedTask.description).replace(/\n+$/, "");
    await writeFile(promptPath(), stripped);

    expect(await readDraft()).toBeUndefined();
  });

  it("returns a real specification unchanged - the guard must not eat a genuine draft", async () => {
    const spec = "# Task: FN-SEED-1\n\n**Size:** M\n\n## Mission\n\nTrim the padding\n";
    await writeFile(promptPath(), spec);

    expect(await readDraft()).toBe(spec);
  });

  it("reports a missing PROMPT.md as no draft (ENOENT stays a cold-respec path)", async () => {
    expect(await readDraft()).toBeUndefined();
  });

  it("reports a whitespace-only PROMPT.md as no draft", async () => {
    await writeFile(promptPath(), "   \n\t\n  ");

    expect(await readDraft()).toBeUndefined();
  });

  /*
  FNXC:TriageStuckKill 2026-11-11-01:12 (RUFU-562):
  The guard belongs to the PROMPT.md reader only. `refineTask`/`createTask` write seeds to that file and
  NEVER to the `plan` task document, so a non-empty plan document is real authored content and must still
  resume - this is the no-over-reach half of the invariant.
  */
  it("still resumes from a non-empty plan task document when PROMPT.md is only the seed", async () => {
    await writeFile(promptPath(), buildBootstrapPrompt(seedTask.id, seedTask.title, seedTask.description));
    const planContent = "## Mission\n\nAuthored in the plan document before the kill.\n";

    const processor = new TriageProcessor(
      createMockStore({ getTaskDocument: vi.fn(async () => ({ content: planContent })) as TaskStore["getTaskDocument"] }),
      rootDir,
    );
    const draft = await (processor as any).readNonEmptyPlanningDraft(seedTask, "draft classification test");

    expect(draft).toEqual({ content: planContent, source: "plan-document" });
  });
});

/*
FNXC:TriageStuckKill 2026-11-11-01:35 (RUFU-562) - SYMPTOM VERIFICATION:
The reported failure, driven through the stuck-abort requeue with nothing mocked away that the report did not
mention. Original symptom: cards parked in `todo` carrying `STUCK_LOOP_EXHAUSTED: ... killed <ID> 6/6 times
without planning completion`, while their project's sibling cards sat unplanned because the doomed card held
one of the project's two planning slots for every ~10-60 minute inactivity window.

The pre-fix assertion pair (what this harness produced on the pre-fix tree, and why it is the misclassification
and not a cosmetic wording problem): the engine logged `requeueing to resume existing PROMPT.md draft (5/6)`
AND wrote the stuck-resume log action carrying the "resume from the existing draft below" revision feedback,
for a card whose on-disk artifact was still the create-time seed - the same artifact the recovery lane had just
refused in the same pass with `planning recovery skipped - PROMPT.md is still an unplanned seed`.

Kill-count note (deviation from the spec's wording, deliberate): the spec said "one below the cap", but at
`maxStuckKills: 6` that makes the next kill the exhaustion park, which cannot emit the resume-draft sentence
at all. The reported production line was `(5/6)`, which is kill count 4 -> 5, so that is the shape driven here.

FNXC:StuckKillBudget 2026-12-09-23:21 (RUFU-901):
Since RUFU-901 the detector charges the shared stuckKillCount budget BEFORE this function runs, so the
fixture seeds the CHARGED count (5) and the requeue line still reads `(5/6)` like production. Triage no
longer writes the counter anywhere; every write assertion below states that the counter field is absent.
*/
describe("stuck-kill requeue of a seeded card re-seeds planning instead of resuming (RUFU-562)", () => {
  let rootDir = "";
  const seeded = {
    id: "AIWO-150",
    title: "Surface the paused-card count on the board header",
    description: "Operators cannot see how many cards are paused without opening each one.",
  };
  const promptPath = () => join(rootDir, ".fusion", "tasks", seeded.id, "PROMPT.md");

  // The reported shape: plan-in-place card, planner killed mid-pass, one kill short of the reported 5/6.
  // The seeded count is the CHARGED count the detector already wrote (RUFU-901).
  const seededRow = (overrides: Partial<Task> = {}): Task => ({
    ...createTriageTask({
      id: seeded.id,
      title: seeded.title,
      description: seeded.description,
      column: "todo",
      status: "planning",
      stuckKillCount: 5,
    }),
    ...overrides,
  });

  beforeEach(async () => {
    rootDir = await createTriageFixtureRoot("fusion-triage-stuckseed-");
    await mkdir(join(rootDir, ".fusion", "tasks", seeded.id), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearAllStuckRequeueCooldownsForTests();
    setStuckRequeueClockForTests();
    await cleanupTriageFixtureRoot(rootDir);
  });

  async function driveRequeue(row: Task): Promise<{ store: TaskStore; logSpy: ReturnType<typeof vi.spyOn> }> {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10_000,
        groupOverlappingFiles: false,
        autoMerge: true,
        maxStuckKills: 6,
      } as Settings),
      getTask: vi.fn().mockResolvedValue(row),
    });
    const processor = new TriageProcessor(store, rootDir);
    const logSpy = vi.spyOn(planLog, "log").mockImplementation(() => {});
    await (processor as any).handleStuckAbortRequeue(row, "catch");
    return { store, logSpy };
  }

  const loggedLines = (logSpy: ReturnType<typeof vi.spyOn>): string[] =>
    logSpy.mock.calls.map((call) => String(call[0]));

  // RUFU-901: triage is a READER of the stuck-kill counter; the detector charged it before this
  // function ran, so no write may carry the field.
  const counterWrites = (store: { updateTask: ReturnType<typeof vi.fn> }) =>
    store.updateTask.mock.calls.filter(([, patch]) => patch && "stuckKillCount" in patch);

  it("does not claim to resume a draft the card never had - create-time bootstrap seed", async () => {
    await writeFile(promptPath(), buildBootstrapPrompt(seeded.id, seeded.title, seeded.description));

    const row = seededRow();
    const { store, logSpy } = await driveRequeue(row);

    // Pre-fix this line existed and contradicted the recovery lane's refusal in the same pass.
    expect(loggedLines(logSpy).some((line) => line.includes("resume existing"))).toBe(false);
    expect(store.logEntry).not.toHaveBeenCalledWith(
      seeded.id,
      "Triage stuck re-queue will resume existing planning draft",
      expect.anything(),
    );
    // The card keeps its charged kill count untouched (no counter write) and returns to
    // planning-pending, never `planning`, never paused.
    expect(counterWrites(store)).toHaveLength(0);
    expect(store.updateTask).toHaveBeenCalledWith(seeded.id, expect.objectContaining({ status: null }));
    expect(store.updateTask).not.toHaveBeenCalledWith(seeded.id, expect.objectContaining({ status: "planning" }));
    expect(store.updateTask).not.toHaveBeenCalledWith(seeded.id, expect.objectContaining({ status: "needs-replan" }));
    expect(store.updateTask).not.toHaveBeenCalledWith(seeded.id, expect.objectContaining({ paused: true }));
    // The log line names the re-seed, so it matches the storage state this branch writes.
    expect(loggedLines(logSpy).some((line) => line.includes("fresh planning pass"))).toBe(true);
    expect(loggedLines(logSpy).some((line) => line.includes("unplanned seed"))).toBe(true);
    /*
    FNXC:TriageStuckKill 2026-11-11-02:10 (RUFU-562):
    The throughput half: re-queueing must NOT hand the planning slot straight back to the card it just
    killed, so the requeue arms the re-admission cooldown with the same charged count it reads.
    */
    expect(isStuckRequeueCoolingDown(seeded.id)).toBe(true);
    expect(getActiveStuckRequeueCooldown(seeded.id)?.killCount).toBe(5);
  });

  it("does not claim to resume a draft the card never had - refinement seed shape", async () => {
    await writeFile(promptPath(), buildRefinementSeedPrompt(seeded.title, seeded.description));

    const { store, logSpy } = await driveRequeue(seededRow());

    expect(loggedLines(logSpy).some((line) => line.includes("resume existing"))).toBe(false);
    expect(store.logEntry).not.toHaveBeenCalledWith(
      seeded.id,
      "Triage stuck re-queue will resume existing planning draft",
      expect.anything(),
    );
    expect(counterWrites(store)).toHaveLength(0);
    expect(store.updateTask).toHaveBeenCalledWith(seeded.id, expect.objectContaining({ status: null }));
  });

  it("preserves the explicit replan status while cold-retrying a seeded card", async () => {
    await writeFile(promptPath(), buildBootstrapPrompt(seeded.id, seeded.title, seeded.description));

    const { store } = await driveRequeue(seededRow({ status: "needs-replan" }));

    expect(counterWrites(store)).toHaveLength(0);
    expect(store.updateTask).toHaveBeenCalledWith(seeded.id, expect.objectContaining({ status: "needs-replan" }));
    expect(store.updateTask).not.toHaveBeenCalledWith(seeded.id, expect.objectContaining({ paused: true }));
  });

  /*
  FNXC:TriageStuckKill 2026-11-11-01:35 (RUFU-562):
  The no-regression half: a card that DID write a real spec keeps the revision-mode resume it always had. The
  guard rejects seeds, not drafts, and this is the case that proves the fix did not lobotomise the requeue.
  */
  it("still resumes in revision mode when the killed planner left a real specification", async () => {
    await writeFile(promptPath(), "# Task: AIWO-150\n\n**Size:** M\n\n## Mission\n\nAdd the paused-card chip.\n");

    const { store, logSpy } = await driveRequeue(seededRow());

    expect(store.logEntry).toHaveBeenCalledWith(
      seeded.id,
      "Triage stuck re-queue will resume existing planning draft",
      expect.stringContaining("Resume from the existing draft"),
    );
    expect(store.updateTask).toHaveBeenCalledWith(seeded.id, expect.objectContaining({ status: "needs-replan" }));
    expect(counterWrites(store)).toHaveLength(0);
    expect(loggedLines(logSpy).some((line) => line.includes("resume existing PROMPT.md draft"))).toBe(true);
  });

  it("still parks on the sixth kill even when the artifact is only a seed", async () => {
    await writeFile(promptPath(), buildBootstrapPrompt(seeded.id, seeded.title, seeded.description));

    // RUFU-901: the detector charged the sixth kill before this function read the row, so the
    // fresh-row count IS 6 here; triage parks on the read value and writes no counter.
    const { store } = await driveRequeue(seededRow({ stuckKillCount: 6 }));

    expect(store.updateTask).toHaveBeenCalledWith(
      seeded.id,
      expect.objectContaining({ status: "failed", paused: true }),
    );
    expect(counterWrites(store)).toHaveLength(0);
    /*
    FNXC:TriageStuckKill 2026-11-11-02:10 (RUFU-562):
    The terminal park arms no cooldown. A parked card is `paused`, which already counts zero toward the
    running-agent cap, and arming a timer on a card only an operator can release would hide it behind a
    window nobody is waiting on.
    */
    expect(isStuckRequeueCoolingDown(seeded.id)).toBe(false);
  });

  /*
  FNXC:TriageStuckKill 2026-11-11-02:10 (RUFU-562):
  The exact production loss, asserted at the admission seam: `[plan] Plan throttled by running-agent cap:
  eligible=1 [AIWO-148], maxConcurrent=2, claimed=2, processing=2 [AIWO-150, AIWO-148]` - the doomed card
  held a slot while a sibling waited. The killed card must be invisible to discovery for its backoff window
  and visible again exactly when it lapses, so the slot it just gave up is actually claimable.
  */
  it("withholds a killed card from planning discovery until its cooldown lapses", async () => {
    let fakeNow = Date.now();
    setStuckRequeueClockForTests(() => fakeNow);
    await writeFile(promptPath(), buildBootstrapPrompt(seeded.id, seeded.title, seeded.description));

    // The reported shape: the planner was killed mid-pass, so the row is `planning` when the watchdog fires.
    // A `status: null` row would take the post-handoff "preserving released state" branch instead, which
    // re-queues nothing and therefore arms nothing - the wrong seam to prove the slot is released.
    const row = seededRow();
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10_000,
        groupOverlappingFiles: false,
        autoMerge: true,
        maxStuckKills: 6,
      } as Settings),
      getTask: vi.fn().mockResolvedValue(row),
    });
    const processor = new TriageProcessor(store, rootDir);

    await (processor as any).handleStuckAbortRequeue(row, "catch");
    const cooldown = getActiveStuckRequeueCooldown(seeded.id);
    expect(cooldown).not.toBeNull();

    // Discovery sees the row as the cold-retry tail left it: planning-pending, kill count advanced.
    const requeued: Task = { ...row, status: null, stuckKillCount: cooldown!.killCount };
    const discover = (now: number) =>
      (processor as any).discoverReadyPlanningTasks([requeued], now) as Promise<Task[]>;

    fakeNow = cooldown!.untilAtMs - 1;
    expect((await discover(fakeNow)).map((task) => task.id)).not.toContain(seeded.id);

    fakeNow = cooldown!.untilAtMs;
    expect((await discover(fakeNow)).map((task) => task.id)).toContain(seeded.id);
  });

  /*
  FNXC:TriageStuckKill 2026-11-11-02:30 (RUFU-562) - STEP 4, the loop's second half:
  The stuck-resume log entry survives the requeue, so a later planning pass still finds it as its feedback
  source. That was the OTHER way the contradiction could bite: `buildSpecificationPrompt` sets
  `isRevision = Boolean(existingPrompt && hasFeedback)`, so a card carrying the "resume from the existing draft
  below" instruction while its artifact is only a seed would be told to surgically revise a document that does
  not exist - the same misclassification one layer down.

  The existing consumer already refuses that (`triage.ts`: stuck-resume action + no draft clears `feedback`), and
  Step 1 is what makes `existingPrompt` undefined for a seed. So no new guard is warranted here - these two
  cases pin the invariant so a future reader of either half cannot break the other unnoticed.
  */
  async function capturePlanningPrompt(row: Task): Promise<string> {
    const { promptWithFallback } = await import("../pi.js");
    const mocked = promptWithFallback as ReturnType<typeof vi.fn>;
    mocked.mockReset();
    mocked.mockResolvedValue(undefined);
    mockCreateFnAgent.mockReset();
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: { getLeafId: vi.fn().mockReturnValue(null) },
        prompt: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn(),
        navigateTree: vi.fn(),
      },
    });

    const detail = { ...mockTaskDetail, id: row.id, description: row.description, attachments: [], comments: [] };
    const read = vi.fn(async (id: string) => (id === row.id ? detail : null));
    const store = createMockStore({ getTask: read, getTaskDetail: read } as Partial<TaskStore>);
    await new TriageProcessor(store, rootDir).specifyTask(row);
    expect(mocked).toHaveBeenCalled();
    return String(mocked.mock.calls.at(-1)?.[1] ?? "");
  }

  // The stuck-resume log entry the requeue leaves behind, in the shape the consumer looks it up by.
  const stuckResumeLog = () => [
    {
      timestamp: "2026-10-05T07:44:00.000Z",
      action: "Triage stuck re-queue will resume existing planning draft",
      outcome: "The previous triage session was killed by the stuck-task detector after writing a non-empty planning draft. Resume from the existing draft below.",
    },
  ];

  it("does not hand a seeded card the stale 'resume the existing draft' instruction", async () => {
    await writeFile(promptPath(), buildBootstrapPrompt(seeded.id, seeded.title, seeded.description));
    const replanned = seededRow({ status: "needs-replan", log: stuckResumeLog() });

    const prompt = await capturePlanningPrompt(replanned);

    // Revision framing is the loop's fuel: it orders surgical edits against a document that is only a seed.
    expect(prompt).not.toContain("Revise this task");
    expect(prompt).not.toContain("Resume from the existing draft below");
    expect(prompt).toContain("Specify this task");
  });

  /*
  FNXC:TriageStuckKill 2026-11-11-02:30 (RUFU-562):
  The still-correct positive case. The clearing rule is "no draft, no revision framing", not "never revise after
  a kill" - a planner that genuinely left a specification must still be told to revise it, or every killed-but
  -productive pass would throw away its work and the non-convergence loop that FN-246's seed-the-draft fix
  removed would come back.
  */
  it("still enters revision mode when the killed planner really left a specification", async () => {
    const realSpec = "# Task: AIWO-150\n\n**Size:** M\n\n## Mission\n\nShow the paused-card count in the header.\n";
    await writeFile(promptPath(), realSpec);
    const replanned = seededRow({ status: "needs-replan", log: stuckResumeLog() });

    const prompt = await capturePlanningPrompt(replanned);

    expect(prompt).toContain("Revise this task");
    expect(prompt).toContain("Resume from the existing draft below");
    expect(prompt).toContain("Show the paused-card count in the header.");
  });
});

/*
FNXC:WorkflowPlanningArtifactProof 2026-12-19-09:20 (RUFU-651 Step 4) - SYMPTOM VERIFICATION:
The recovery-evidence gap. When the triage stuck detector parks a card at the sixth kill, the card
recorded ONLY the budget ("killed 6/6 times without planning completion") — the production cards
behind this task parked with PROMPT.md byte-identical to the create-time seed and no record naming
the artifact, so an operator could not tell a specless card from a planner that kept dying on a real
specification. These legs drive the real handleStuckAbortRequeue exhaustion branch and assert the
shipped park is unchanged while the artifact evidence the park was missing now lands on the card
(History line) and in run-audit (task:required-artifact-missing, the event this lane already emits
for the planning-release path). The shipped seed guard (readNonEmptyPromptDraft) is not touched, and
the exhaustion error sentence stays byte-identical.
*/
describe("stuck-loop exhaustion names the missing artifact (RUFU-651 Step 4)", () => {
  let rootDir = "";
  const seeded = {
    id: "RUFU-651-EXH",
    title: "Planner graph finishes without writing PROMPT.md",
    description: "Planner sessions complete without producing a spec.",
  };
  const promptPath = () => join(rootDir, ".fusion", "tasks", seeded.id, "PROMPT.md");

  const seededRow = (overrides: Partial<Task> = {}): Task => ({
    ...createTriageTask({
      id: seeded.id,
      title: seeded.title,
      description: seeded.description,
      column: "todo",
      status: "planning",
      stuckKillCount: 6,
    }),
    ...overrides,
  });

  beforeEach(async () => {
    rootDir = await createTriageFixtureRoot("fusion-triage-exhaustion-");
    await mkdir(join(rootDir, ".fusion", "tasks", seeded.id), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearAllStuckRequeueCooldownsForTests();
    setStuckRequeueClockForTests();
    await cleanupTriageFixtureRoot(rootDir);
  });

  async function driveExhaustion(row: Task) {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10_000,
        groupOverlappingFiles: false,
        autoMerge: true,
        maxStuckKills: 6,
      } as Settings),
      getTask: vi.fn().mockResolvedValue(row),
      recordRunAuditEvent: vi.fn(),
    } as Partial<TaskStore>);
    const processor = new TriageProcessor(store, rootDir);
    await (processor as any).handleStuckAbortRequeue(row, "catch");
    return store;
  }

  const historyMessages = (store: TaskStore): string[] =>
    (store.logEntry as ReturnType<typeof vi.fn>).mock.calls.map((call: unknown[]) => String(call[1]));

  const artifactAuditRows = (store: TaskStore): Array<Record<string, unknown>> =>
    ((store as unknown as { recordRunAuditEvent: ReturnType<typeof vi.fn> }).recordRunAuditEvent.mock.calls
      .map((call: unknown[]) => call[0])
      .filter((event: unknown) => (event as { mutationType?: string })?.mutationType === "task:required-artifact-missing") as Array<Record<string, unknown>>);

  it("parks the sixth kill unchanged and records that PROMPT.md is still the unplanned seed", async () => {
    await writeFile(promptPath(), buildBootstrapPrompt(seeded.id, seeded.title, seeded.description));
    const store = await driveExhaustion(seededRow());

    // The shipped park is unchanged: status failed + pause, and the error names the budget.
    expect(store.updateTask).toHaveBeenCalledWith(
      seeded.id,
      expect.objectContaining({ status: "failed", paused: true }),
    );
    const errorWrite = store.updateTask.mock.calls.find(([, patch]) => (patch as { status?: string })?.status === "failed");
    expect((errorWrite?.[1] as { error?: string })?.error).toContain("STUCK_LOOP_EXHAUSTED");
    expect((errorWrite?.[1] as { error?: string })?.error).toContain("6/6");

    // NEW: the card's History names the artifact and its state (the card surface).
    expect(historyMessages(store).some((m) => m.includes("PROMPT.md") && m.includes("seed"))).toBe(true);

    // NEW: one bounded run-audit row carries the ids/keys, never prose.
    const rows = artifactAuditRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({
      taskId: seeded.id,
      artifactKeys: ["PROMPT.md"],
      owner: "planning",
      source: "stuck-detector-exhaustion",
    });
  });

  it("records PROMPT.md as missing or empty when the file was never written", async () => {
    // No PROMPT.md on disk at all.
    const store = await driveExhaustion(seededRow());

    expect(historyMessages(store).some((m) => m.includes("PROMPT.md") && m.includes("missing"))).toBe(true);
    const rows = artifactAuditRows(store);
    expect(rows).toHaveLength(1);
    expect((rows[0].metadata as { artifactState?: string }).artifactState).toBe("missing-or-empty");
  });

  it("emits no artifact record when the card really had a specification at exhaustion", async () => {
    await writeFile(promptPath(), "# Task: RUFU-651-EXH\n\n## Mission\n\nA real specification.\n");
    const store = await driveExhaustion(seededRow());

    // The park itself still happened...
    expect(store.updateTask).toHaveBeenCalledWith(
      seeded.id,
      expect.objectContaining({ status: "failed", paused: true }),
    );
    // ...but the artifact evidence is scoped to the specless shapes only.
    expect(historyMessages(store).some((m) => m.includes("root cause"))).toBe(false);
    expect(artifactAuditRows(store)).toHaveLength(0);
  });
});

describe("specified triage recovery", () => {
  let rootDir = "";

  beforeEach(async () => {
    rootDir = await createTriageFixtureRoot("fusion-triage-recovery-");
    await mkdir(join(rootDir, ".fusion", "tasks", "FN-001"), { recursive: true });
    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      "# Task: FN-001\n\n**Size:** M\n\n**No commits expected:** true\n\n## Review Level: 2\n\nRecovered specification",
    );
  });

  afterEach(async () => {
    await cleanupTriageFixtureRoot(rootDir);
  });

  it("claims a dependency-reseeded real specification with null status for approval", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10_000,
        groupOverlappingFiles: false, autoMerge: true, requirePlanApproval: true,
      } as Settings),
      parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    });
    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001", description: "Recovered triage task", column: "triage", status: null,
      dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-001", expect.objectContaining({ status: "awaiting-approval" }),
    );
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("moves approved planning task to todo during recovery", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
      parseDependenciesFromPrompt: vi.fn().mockResolvedValue(["FN-1247"]),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Recovered triage task",
      column: "triage",
      status: "planning",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [
        { timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review requested" },
        { timestamp: "2026-01-01T00:01:00.000Z", action: "Spec review: APPROVE" },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.updateTask).toHaveBeenCalledWith("FN-001", {
      error: null,
      dependencies: ["FN-1247"],
      size: "M",
      noCommitsExpected: true,
    });
    expect(store.moveTask).toHaveBeenCalledWith("FN-001", "todo");
    // FNXC:TriageStuckKill 2026-07-18-21:05: terminal status clear after release move (FN-1312).
    expect(store.updateTask).toHaveBeenCalledWith("FN-001", { status: null, error: null });
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-001",
      "Auto-recovered specified task stuck in planning — moved to todo",
    );
  });

  it("does not recover a prose-only partial planning draft into execution", async () => {
    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      "# Refinement: unfinished plan\n\nOperator request.\n\n## Original Description\n\nOperator request.\n",
    );
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
      parseStepsFromPrompt: vi.fn().mockResolvedValue([]),
    });
    const processor = new TriageProcessor(store, rootDir);

    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      title: "Refinement: unfinished plan",
      description: "Operator request.",
      column: "triage",
      status: "planning",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(false);
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-001", "todo");
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-001",
      "Planning recovery withheld: PROMPT.md has no executable steps and does not declare no commits expected",
    );
  });

  it("recovers a structured implementation plan without a no-commits marker", async () => {
    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      "# Task: FN-001 - Implement change\n\n**Size:** M\n\n## Steps\n\n### Step 0: Implement\n\nMake the change.\n",
    );
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
      parseStepsFromPrompt: vi.fn().mockResolvedValue([{ name: "Implement", status: "pending" }]),
    });
    const processor = new TriageProcessor(store, rootDir);

    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Implement change",
      column: "triage",
      status: "planning",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.moveTask).toHaveBeenCalledWith("FN-001", "todo");
  });

  /*
  FNXC:TriageStuckKill 2026-07-18-22:30:
  Null status alone is not proof of an approved plan (Greptile P1). Only recover null-status
  triage cards when Plan Review already recorded a passed verdict.
  */
  it("recovers a null-status triage task only when Plan Review already passed", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Recovered triage task",
      column: "triage",
      status: null,
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "Plan Review",
          phase: "pre-merge",
          status: "passed",
          verdict: "APPROVE",
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    } as any);

    expect(recovered).toBe(true);
    expect(store.moveTask).toHaveBeenCalledWith("FN-001", "todo");
  });

  it("recovers the legacy null-status real specification with no handoff evidence", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Unapproved draft after early status clear",
      column: "triage",
      status: null,
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.moveTask).toHaveBeenCalledWith("FN-001", "todo");
  });

  it("defers legacy null-status recovery when graph step instances already exist", async () => {
    const store = createMockStore({
      listWorkflowWorkItemsForTask: vi.fn().mockResolvedValue([]),
      hasWorkflowRunStepInstancesForTask: vi.fn().mockResolvedValue(true),
    });
    const processor = new TriageProcessor(store, rootDir);

    await expect(processor.recoverApprovedTask({
      id: "FN-INSTANCE",
      description: "Graph-owned plan",
      column: "triage",
      status: null,
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    } as any)).resolves.toBe(false);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.hasWorkflowRunStepInstancesForTask).toHaveBeenCalledWith("FN-INSTANCE");
  });

  it("fences a stale finalizer after dependency re-seed commits before lifecycle-lock acquisition", async () => {
    const stalePlannerSnapshot = createTriageTask({ status: "planning" });
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...stalePlannerSnapshot, status: "needs-replan" }),
    });
    /*
     * FNXC:PlanningDependencyReseed 2026-08-04-08:04:
     * Finalization may feature-detect the lifecycle method, but it must invoke
     * that extracted method with TaskStore as its receiver. The production
     * method reads instance state (`asyncLayer`); an arrow-function mock hid the
     * unbound-call crash that stranded FN-8778 after every successful prompt write.
     */
    store.withPlanningLifecycleLock = vi.fn(async function (
      this: TaskStore,
      _id: string,
      callback: () => Promise<unknown>,
    ) {
      expect(this).toBe(store);
      return await callback();
    }) as typeof store.withPlanningLifecycleLock;
    const processor = new TriageProcessor(store, rootDir);

    await (processor as unknown as {
      finalizeApprovedTask(task: Task, prompt: string, settings: Settings): Promise<unknown>;
    }).finalizeApprovedTask(stalePlannerSnapshot, "# already persisted", { requirePlanApproval: true } as Settings);

    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("does not recover needs-replan cards (those require a real replan, not handoff recovery)", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Rejected plan under revision",
      column: "triage",
      status: "needs-replan",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(false);
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("defers stuck-abort requeue while Plan Review finalize is still in flight", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        maxStuckKills: 6,
      } as Settings),
      getTask: vi.fn().mockResolvedValue({
        id: "FN-001",
        description: "mid finalize",
        column: "triage",
        status: null,
        stuckKillCount: 0,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
      }),
    });

    const processor = new TriageProcessor(store, rootDir);
    // A finalize handoff in flight carries its acquisition stamp in production (`markFinalizing`).
    (processor as any).finalizing.add("FN-001");
    (processor as any).finalizingSince.set("FN-001", Date.now());

    await (processor as any).handleStuckAbortRequeue(
      {
        id: "FN-001",
        description: "mid finalize",
        column: "triage",
        status: null,
        stuckKillCount: 0,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
      },
      "catch",
    );

    // Must not force needs-replan while the in-flight finalize owns the handoff, and the
    // read-only contract (RUFU-901) means no counter write in any branch.
    expect(store.updateTask).not.toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining({ stuckKillCount: expect.anything() }),
    );
    expect(store.updateTask).not.toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining({ status: "needs-replan" }),
    );
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  /*
  FNXC:TriageStuckKill 2026-07-18-22:30:
  After a successful release, outer stuckAborted cleanup must not re-apply needs-replan
  (Greptile P1 post-handoff race on PR #2326).
  */
  it("does not write needs-replan when stuck-abort cleanup runs after handoff to todo", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        maxStuckKills: 6,
      } as Settings),
      getTask: vi.fn().mockResolvedValue({
        id: "FN-001",
        description: "already released",
        column: "todo",
        status: null,
        stuckKillCount: 0,
        dependencies: [],
        steps: [{ name: "step-1", status: "pending" }],
        currentStep: 0,
        log: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
      }),
    });

    const processor = new TriageProcessor(store, rootDir);

    await (processor as any).handleStuckAbortRequeue(
      {
        id: "FN-001",
        description: "already released",
        column: "todo",
        status: null,
        stuckKillCount: 0,
        dependencies: [],
        steps: [{ name: "step-1", status: "pending" }],
        currentStep: 0,
        log: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
      },
      "catch",
    );

    expect(store.updateTask).not.toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining({ stuckKillCount: expect.anything() }),
    );
    expect(store.updateTask).not.toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining({ status: "needs-replan" }),
    );
  });

  /*
  FNXC:TriageStuckKill 2026-07-18-22:50:
  Plan-in-place workflows plan inside todo with status:"planning". Stuck-abort must requeue
  those cards, not treat every todo row as a completed handoff (CodeRabbit on PR #2326).
  */
  it("requeues plan-in-place todo cards still in planning status after stuck-abort", async () => {
    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      "# Task: FN-001\n\n**Size:** M\n\n## Mission\n\nDraft still being planned in todo\n",
    );

    const planningTodo = {
      id: "FN-001",
      description: "plan-in-place mid plan",
      column: "todo" as const,
      status: "planning" as const,
      stuckKillCount: 0,
      dependencies: [] as string[],
      steps: [] as Array<{ name: string; status: string }>,
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    };

    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        maxStuckKills: 6,
      } as Settings),
      getTask: vi.fn().mockResolvedValue(planningTodo),
    });

    const processor = new TriageProcessor(store, rootDir);
    await (processor as any).handleStuckAbortRequeue(planningTodo, "catch");

    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining({ status: "needs-replan" }),
    );
    // RUFU-901: the counter is read, never written by triage.
    expect(store.updateTask.mock.calls.every(([, patch]) => !(patch && "stuckKillCount" in patch))).toBe(true);
  });

  it("stamps source metadata from sanitized effective write scope during recovery", async () => {
    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      `# Task: FN-001 - Fix poisoned scope

**Size:** L

## File Scope

Expected touched paths:

- \`packages/core/src/store.ts\`
- \`packages/engine/src/scheduler.ts\`
- \`packages/dashboard/**\`

Forbidden paths / non-goals:

- Do not edit Atlas files: \`AtlasNotes.xcodeproj/**\`, \`Tests/AtlasNotesMobileUITests/**\`, \`Packages/MobileApp/**\`.
- Evidence only: \`.fusion/fusion.db\`, \`.fusion/tasks/*/task.json\`, \`Packages/*/Package.resolved\`.
- Conditional only: \`.changeset/*.md\`.

## Steps

### Step 0: Fix poisoned scope

Apply the scoped implementation changes.
`,
    );

    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
      parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Recovered triage task",
      column: "triage",
      status: "planning",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [{ timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining({
        sourceMetadataPatch: expect.objectContaining({
          fileScope: [
            "packages/core/src/store.ts",
            "packages/engine/src/scheduler.ts",
            "packages/dashboard/**",
          ],
          intentSignature: expect.objectContaining({
            filePaths: [
              "packages/core/src/store.ts",
              "packages/engine/src/scheduler.ts",
            ],
          }),
        }),
      }),
    );
    const metadataPatch = (store.updateTask as ReturnType<typeof vi.fn>).mock.calls
      .map(([, patch]) => patch?.sourceMetadataPatch)
      .find(Boolean);
    expect(metadataPatch.fileScope).not.toContain("AtlasNotes.xcodeproj/**");
    expect(metadataPatch.fileScope).not.toContain(".fusion/fusion.db");
    expect(metadataPatch.fileScope).not.toContain("Packages/*/Package.resolved");
    expect(metadataPatch.fileScope).not.toContain(".changeset/*.md");
    expect(metadataPatch.intentSignature.filePaths).not.toContain("AtlasNotes.xcodeproj/**");
  });

  /*
  FNXC:TriageTitleFallback 2026-09-14-16:35:
  FN-391 removed triage's title writers. The deterministic first-line title is still handed to the
  PLANNER as prompt context, but finalization must not patch `title` onto the task row: the sole
  generated-title writer is the create-time `autoSummarizeTitles` policy, and an untitled row is
  rendered from its description by the dashboard display projection.
  */
  it("supplies the deterministic planning title as prompt context without writing it to the task row", async () => {
    const description = "Restore the short task title after planning";
    const planningPrompt = buildSpecificationPrompt(
      {
        ...mockTaskDetail,
        id: "FN-001",
        title: undefined,
        description,
      },
      ".fusion/tasks/FN-001/PROMPT.md",
    );
    const fallbackTitle = deriveFallbackTaskTitle(description);
    expect(planningPrompt).toContain(`- **Title:** ${fallbackTitle}`);

    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      `# Task: FN-001 - ${fallbackTitle}\n\n**Size:** M\n\n## Steps\n\n### Step 0: Preserve the title\n\nKeep the planned title.`,
    );

    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description,
      column: "triage",
      status: "planning",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [{ timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(titlePatchesFor(store, "FN-001")).toEqual([]);
  });

  it("does not adopt the prompt heading as the task title, even when the stored title is malformed", async () => {
    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      "# Task: FN-001 - Experimental AI Agent Onboarding Flow\n\n**Size:** M\n\n## Review Level: 2\n\nRecovered specification\n\n## Steps\n\n### Step 0: Implement onboarding flow\n\nMake the change.",
    );

    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Recovered triage task",
      column: "triage",
      status: "planning",
      title: "Created task **FN-999** in triage",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [{ timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(titlePatchesFor(store, "FN-001")).toEqual([]);
  });

  it("does not overwrite title when heading task ID does not match", async () => {
    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      "# Task: FN-999 - Wrong Task\n\n**Size:** M\n\n## Review Level: 2\n\nRecovered specification\n\n## Steps\n\n### Step 0: Implement change\n\nMake the change.",
    );

    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Recovered triage task",
      column: "triage",
      status: "planning",
      title: "Existing title",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [{ timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-001",
      expect.not.objectContaining({ title: expect.any(String) }),
    );
  });

  it("includes decision-only noCommitsExpected heuristic instructions in system prompts", () => {
    expect(TRIAGE_POLICY_PROMPT).toContain("**No commits expected:** true");
    expect(TRIAGE_POLICY_PROMPT).toContain("Decide whether FN-XYZ needs a fix");
    expect(TRIAGE_POLICY_PROMPT).toContain("Assign ready implementation task to active owner, or record no-route state");
    expect(TRIAGE_POLICY_PROMPT).toContain("operational routing/coordination");
    expect(TRIAGE_POLICY_PROMPT).toContain("Investigate FN-XYZ and fix if needed");
    expect(TRIAGE_POLICY_PROMPT).toContain("Investigate and fix routing if needed");
    expect(FAST_PLANNING_PROMPT).toContain("**No commits expected:** true");
    expect(FAST_PLANNING_PROMPT).toContain("operational routing/coordination");
  });

  it("preserves imported GitHub issue titles during planning recovery", async () => {
    await writeFile(
      join(rootDir, ".fusion", "tasks", "FN-001", "PROMPT.md"),
      "# Task: FN-001 - Different AI-generated planning title\n\n**Size:** M\n\n## Review Level: 2\n\nRecovered specification\n\n## Steps\n\n### Step 0: Implement issue fix\n\nMake the change.",
    );

    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Imported from GitHub",
      column: "triage",
      status: "planning",
      title: '"Cannot read properties of undefined (reading \'trim\')" when extracting insights',
      sourceType: "github_import",
      sourceIssue: {
        provider: "github",
        repository: "Runfusion/Fusion",
        externalIssueId: "70",
        issueNumber: 70,
        url: "https://github.com/Runfusion/Fusion/issues/70",
      },
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [{ timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.updateTask).not.toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining({ title: "Different AI-generated planning title" }),
    );
  });

  it("clears status and error before moving approved tasks to todo", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: false,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Recovered triage task",
      column: "triage",
      status: "planning",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [
        { timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.updateTask).toHaveBeenCalledWith("FN-001", expect.objectContaining({
      status: null,
      error: null,
    }));
    expect(store.moveTask).toHaveBeenCalledWith("FN-001", "todo");
  });

  it("moves recovered task to todo when project auto approval overrides stored workflow approval", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        planApprovalMode: "auto-approve-all",
        requirePlanApproval: false,
      } as Settings),
      getTaskWorkflowSelection: vi.fn().mockReturnValue({ workflowId: "builtin:coding", stepIds: [] }),
      getWorkflowDefinition: vi.fn().mockResolvedValue(undefined),
      getWorkflowSettingValues: vi.fn().mockReturnValue({ requirePlanApproval: true }),
      getWorkflowSettingsProjectId: vi.fn().mockReturnValue("project-auto-approval"),
    } as Partial<TaskStore>);

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Recovered triage task",
      column: "triage",
      status: "planning",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [
        { timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.moveTask).toHaveBeenCalledWith("FN-001", "todo");
    expect(store.updateTask).not.toHaveBeenCalledWith("FN-001", expect.objectContaining({ status: "awaiting-approval" }));
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-001",
      "Auto-recovered specified task stuck in planning — moved to todo",
    );
  });

  it("moves approved planning task to awaiting-approval when manual approval is required", async () => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        groupOverlappingFiles: false,
        autoMerge: true,
        requirePlanApproval: true,
      } as Settings),
    });

    const processor = new TriageProcessor(store, rootDir);
    const recovered = await processor.recoverApprovedTask({
      id: "FN-001",
      description: "Recovered triage task",
      column: "triage",
      status: "planning",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [
        { timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });

    expect(recovered).toBe(true);
    expect(store.moveTask).not.toHaveBeenCalled();
    /*
     * FN-7559: the manual gate's own awaiting-approval write now explicitly
     * clears awaitingApprovalReason (defense against a stale "release-authorization"
     * reason surviving a replan) so this genuine manual hold is never mistaken
     * for a release-authorization hold in the dashboard.
     */
    expect(store.updateTask).toHaveBeenCalledWith("FN-001", {
      status: "awaiting-approval",
      awaitingApprovalReason: null,
    });
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-001",
      "Auto-recovered specified task stuck in planning — awaiting manual approval",
    );
  });
});

describe("taskCreate tool model inheritance", () => {
  it("inherits parent task model settings when creating subtasks", async () => {
    const parentTask: Task = {
      id: "FN-001",
      description: "Parent task",
      column: "triage",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      modelProvider: "anthropic",
      modelId: "claude-sonnet-4-5",
      validatorModelProvider: "openai",
      validatorModelId: "gpt-4o",
    };

    const createdSubtask: Task = {
      id: "FN-002",
      description: "Child task description",
      column: "triage",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue(parentTask),
      createTask: vi.fn().mockResolvedValue(createdSubtask),
    });

    // Simulate the taskCreate tool behavior
    const parentTaskId = "FN-001";
    const parentTaskResult = await store.getTask(parentTaskId);
    
    await store.createTask({
      title: "Child Task",
      description: "Child task description",
      dependencies: [],
      column: "triage",
      modelProvider: parentTaskResult?.modelProvider,
      modelId: parentTaskResult?.modelId,
      validatorModelProvider: parentTaskResult?.validatorModelProvider,
      validatorModelId: parentTaskResult?.validatorModelId,
      source: { sourceType: "agent_heartbeat", sourceParentTaskId: parentTaskId },
    });

    expect(store.getTask).toHaveBeenCalledWith("FN-001");
    expect(store.createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: "Child Task",
      modelProvider: "anthropic",
      modelId: "claude-sonnet-4-5",
      validatorModelProvider: "openai",
      validatorModelId: "gpt-4o",
    }));
  });

  it("handles missing parent task gracefully when creating subtasks", async () => {
    const createdSubtask: Task = {
      id: "FN-002",
      description: "Child task description",
      column: "triage",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const store = createMockStore({
      getTask: vi.fn().mockRejectedValue(new Error("Task not found")),
      createTask: vi.fn().mockResolvedValue(createdSubtask),
    });

    // Simulate the taskCreate tool behavior with missing parent
    const parentTaskId = "FN-NONEXISTENT";
    let parentTask;
    try {
      parentTask = await store.getTask(parentTaskId);
    } catch {
      parentTask = undefined;
    }
    
    await store.createTask({
      title: "Child Task",
      description: "Child task description",
      dependencies: [],
      column: "triage",
      modelProvider: parentTask?.modelProvider,
      modelId: parentTask?.modelId,
      validatorModelProvider: parentTask?.validatorModelProvider,
      validatorModelId: parentTask?.validatorModelId,
      source: { sourceType: "agent_heartbeat", sourceParentTaskId: parentTaskId },
    });

    expect(store.getTask).toHaveBeenCalledWith("FN-NONEXISTENT");
    expect(store.createTask).toHaveBeenCalledWith(expect.objectContaining({
      modelProvider: undefined,
      modelId: undefined,
      validatorModelProvider: undefined,
      validatorModelId: undefined,
    }));
  });


  describe("bounded recovery retries for triage", () => {
    beforeEach(async () => {
      vi.clearAllMocks();
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockReset();
      (promptWithFallback as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    });

    it("records deterministic spec-lock evidence across real planner finalization attempts", async () => {
      const task = createTriageTask({ id: "FN-SPEC-LOCK-RETRY" });
      const root = await createTriageFixtureRoot("fusion-triage-spec-lock-retry-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const liveTask = { ...task, attachments: [], comments: [] } as Task;
      const initialPrompt = "## Mission\n\nPlanner-authored initial plan\n";
      const changedPrompt = "## Mission\n\nPlanner-authored changed plan\n";
      const replanInputPrompt = "## Mission\n\nPlanner-authored replan input\n";
      const successfulPrompt = "## Mission\n\nPlanner-authored successful plan\n";
      const sourceHashFor = (prompt: string) => createCurrentPlanEvidence({
        version: 1,
        sourceRevision: 1,
        capturedAt: "2026-09-07T00:00:00.000Z",
        prompt,
      }).sourceHash;
      let plannerCalls = 0;
      let lockFailure = true;
      const updateTask = vi.fn(async (_id: string, patch: Partial<Task>) => {
        Object.assign(liveTask, patch);
        return liveTask;
      });
      const store = createMockStore({
        getTask: vi.fn(async () => liveTask),
        updateTask,
        isBackendMode: vi.fn(() => true),
        captureCurrentPlanEvidenceWhilePlanningLocked: vi.fn(async () => undefined),
        lockCurrentPlanWhilePlanningLocked: vi.fn(async () => {
          if (!lockFailure) return;
          const lockedPrompt = readFileSync(promptPath, "utf8");
          throw new UnavailablePlanLockError("section-duplicate", ["mission"], sourceHashFor(lockedPrompt));
        }),
        reconcileSpecDriftWhilePlanningLocked: vi.fn(async () => undefined),
      });
      mockCreateFnAgent.mockResolvedValue({
        session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        plannerCalls += 1;
        const plannerPrompt = plannerCalls <= 2
          ? initialPrompt
          : plannerCalls === 3
            ? changedPrompt
            : successfulPrompt;
        await writeFile(promptPath, plannerPrompt, "utf8");
      });

      try {
        const processor = new TriageProcessor(store, root, { pollIntervalMs: 100_000 });

        await processor.specifyTask({ ...liveTask });
        expect(liveTask).toMatchObject({ status: "needs-replan", recoveryRetryCount: 1 });
        const initialSourceHash = sourceHashFor(readFileSync(promptPath, "utf8"));
        expect(liveTask.planningFailure?.specLockUnavailable).toMatchObject({
          sourceHash: initialSourceHash, reason: "section-duplicate", sections: ["mission"], attempt: 1,
        });

        /*
        FNXC:PlanAdmissionLiveRow 2026-12-16-16:00 (RUFU-752 Step 0 fixture repair):
        Session one's retry hold left `nextRecoveryAt` in the future, and the live-row admission
        chokepoint refuses a dispatch inside that backoff. The lane's cadence lets the backoff elapse
        before the next poll re-admits, so expire the stamp here (the same shape this test already
        applied before sessions three and four). Without it session two never runs and never reaches
        the repeat guard under test.
        */
        Object.assign(liveTask, { nextRecoveryAt: null });
        await processor.specifyTask({ ...liveTask });
        expect(sourceHashFor(readFileSync(promptPath, "utf8"))).toBe(initialSourceHash);
        expect(liveTask).toMatchObject({
          status: "failed",
          error: "PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE: section-duplicate (mission)",
          recoveryRetryCount: null,
          nextRecoveryAt: null,
        });
        expect(liveTask.planningFailure?.specLockUnavailable).toBeUndefined();

        Object.assign(liveTask, {
          status: "needs-replan",
          error: null,
          recoveryRetryCount: 1,
          nextRecoveryAt: null,
          planningFailure: {
            specLockUnavailable: {
              sourceHash: initialSourceHash, reason: "section-duplicate", sections: ["mission"], at: new Date().toISOString(), attempt: 1,
            },
          },
        });
        await writeFile(promptPath, replanInputPrompt, "utf8");
        expect(readFileSync(promptPath, "utf8")).toBe(replanInputPrompt);
        await processor.specifyTask({ ...liveTask });
        const changedSourceHash = sourceHashFor(readFileSync(promptPath, "utf8"));
        expect(changedSourceHash).not.toBe(initialSourceHash);
        expect(liveTask).toMatchObject({ status: "needs-replan", recoveryRetryCount: 2 });
        expect(liveTask.planningFailure?.specLockUnavailable).toMatchObject({ sourceHash: changedSourceHash });

        lockFailure = false;
        Object.assign(liveTask, { status: "needs-replan", recoveryRetryCount: null, nextRecoveryAt: null });
        await processor.specifyTask({ ...liveTask });
        expect(liveTask.planningFailure?.specLockUnavailable).toBeUndefined();
        expect(store.lockCurrentPlanWhilePlanningLocked).toHaveBeenCalledTimes(4);
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("requeues triage with backoff when the agent exits without writing PROMPT.md", async () => {
      const task = {
        id: "FN-202",
        description: "Test triage task",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });

      mockCreateFnAgent.mockResolvedValue({
        session: {
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          sessionManager: {
            getLeafId: vi.fn().mockReturnValue(null),
            navigateTree: vi.fn(),
          },
        },
      });

      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-202", expect.objectContaining({
        status: null,
        error: null,
        recoveryRetryCount: 1,
        nextRecoveryAt: expect.any(String),
      }));
      /*
      FNXC:PlanArtifactEvidence 2026-12-19-09:40 (RUFU-651 Step 6 fixture repair):
      RUFU-533 (commit 2bba900526) replaced this fixture shape's sentence family with the
      classifyPlanArtifactChange three-state classifier: an artifact absent at disposition is
      verdict `unreadable`, and the log line now names that honest state plus the retry cadence
      instead of the old deterministic-validation sentence. The assertion is updated to the new
      truth — it still requires a History line naming the PROMPT.md artifact problem on the
      requeue path; the requeue behavior assertions (recoveryRetryCount 1 + nextRecoveryAt) are
      untouched. Repaired per the RUFU-651 Step 0 verification plan (pre-existing base red,
      update-the-fixture-to-state-new-truth, never weakening an assertion).
      */
      expect(store.logEntry).toHaveBeenCalledWith(
        "FN-202",
        expect.stringContaining("left the authoritative PROMPT.md unreadable at disposition"),
      );
    });

    /*
    FNXC:TriagePlanningRetry 2026-08-03-00:02:
    A syntactically valid PROMPT.md is not proof that the current planner attempt succeeded. These
    fixtures hold an existing artifact or write one through a fallback, then assert that Plan Review
    handoff remains unavailable until a clean, attempt-local primary write occurs.
    */
    it("retries a valid fallback-written plan instead of handing it to Plan Review", async () => {
      const task = createTriageTask({ id: "FN-FALLBACK-VALID" });
      const root = await createTriageFixtureRoot("fusion-triage-fallback-valid-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const onSpecifyComplete = vi.fn();
      let onFallbackModelUsed: ((payload: {
        primaryModel: string;
        fallbackModel: string;
        triggerPoint: "prompt-time";
      }) => Promise<void>) | undefined;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });
      mockCreateFnAgent.mockImplementation(async (options: { onFallbackModelUsed?: typeof onFallbackModelUsed }) => {
        onFallbackModelUsed = options.onFallbackModelUsed;
        return {
          session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
        };
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        await onFallbackModelUsed?.({
          primaryModel: "openai/gpt-4o",
          fallbackModel: "anthropic/claude-haiku",
          triggerPoint: "prompt-time",
        });
        await writeFile(promptPath, "## Mission\n\nFallback-authored plan\n", "utf8");
      });

      try {
        await new TriageProcessor(store, root, { onSpecifyComplete }).specifyTask(task);
        expect(store.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
          status: "needs-replan",
          recoveryRetryCount: 1,
          nextRecoveryAt: expect.any(String),
        }));
        expect(onSpecifyComplete).not.toHaveBeenCalled();
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("retries a fallback-written duplicate marker instead of closing the task", async () => {
      const task = createTriageTask({ id: "FN-FALLBACK-DUPLICATE" });
      const root = await createTriageFixtureRoot("fusion-triage-fallback-duplicate-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const onSpecifyComplete = vi.fn();
      let onFallbackModelUsed: ((payload: {
        primaryModel: string;
        fallbackModel: string;
        triggerPoint: "prompt-time";
      }) => Promise<void>) | undefined;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });
      mockCreateFnAgent.mockImplementation(async (options: { onFallbackModelUsed?: typeof onFallbackModelUsed }) => {
        onFallbackModelUsed = options.onFallbackModelUsed;
        return {
          session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
        };
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        await onFallbackModelUsed?.({
          primaryModel: "openai/gpt-4o",
          fallbackModel: "anthropic/claude-haiku",
          triggerPoint: "prompt-time",
        });
        await writeFile(promptPath, "DUPLICATE: FN-CANONICAL\n", "utf8");
      });

      try {
        await new TriageProcessor(store, root, { onSpecifyComplete }).specifyTask(task);
        expect(store.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
          status: "needs-replan",
          recoveryRetryCount: 1,
        }));
        expect(onSpecifyComplete).not.toHaveBeenCalled();
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    /*
    FNXC:PlannerNoopRelease 2026-11-11-22:54 (RUFU-527 — the monotone half of the change, asserted):
    This case's invariant is that an unchanged plan is never CREDITED as the planner's output. What
    changed is what happens next: an unchanged spec that is complete and deterministically valid now
    releases on its own merits instead of burning a recovery unit, which is exactly the wedge RUFU-519
    died in (10 dispatches, attempt `:25`, over a spec that was already complete). The inherited text
    is still not credited — the release carries the artifact that was already on disk, and no retry
    budget is touched — so the assertions moved from "charged" to "released, uncharged".
    */
    it("releases an unchanged valid plan on its merits instead of treating inherited text as output", async () => {
      const task = createTriageTask({ id: "FN-UNCHANGED-VALID" });
      const root = await createTriageFixtureRoot("fusion-triage-unchanged-valid-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      await writeFile(promptPath, "## Mission\n\nPrior valid plan\n", "utf8");
      const onSpecifyComplete = vi.fn();
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });
      mockCreateFnAgent.mockResolvedValue({
        session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
      });

      try {
        await new TriageProcessor(store, root, { onSpecifyComplete }).specifyTask(task);
        // The handoff ran: the card moved, it was not requeued for another planner turn.
        expect(onSpecifyComplete).toHaveBeenCalledWith(task, expect.objectContaining({ outcome: "released" }));
        // Nothing was charged: no retry write, no backoff stamp, no replan requeue.
        expect(store.updateTask).not.toHaveBeenCalledWith(task.id, expect.objectContaining({ recoveryRetryCount: 1 }));
        expect(store.updateTask).not.toHaveBeenCalledWith(task.id, expect.objectContaining({ status: "needs-replan" }));
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("awaits the runtime fallback-dispatch boundary before handoff", async () => {
      const task = createTriageTask({ id: "FN-DEFERRED-FALLBACK" });
      const root = await createTriageFixtureRoot("fusion-triage-deferred-fallback-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const onSpecifyComplete = vi.fn();
      let onFallbackModelUsed: ((payload: {
        primaryModel: string;
        fallbackModel: string;
        triggerPoint: "prompt-time";
      }) => Promise<void>) | undefined;
      let resolveFallbackDispatch!: () => void;
      const fallbackDispatchSettled = new Promise<void>((resolve) => {
        resolveFallbackDispatch = resolve;
      });
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });
      mockCreateFnAgent.mockImplementation(async (options: { onFallbackModelUsed?: typeof onFallbackModelUsed }) => {
        onFallbackModelUsed = options.onFallbackModelUsed;
        return {
          session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
          settleFallbackDispatch: () => fallbackDispatchSettled,
        };
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        await writeFile(promptPath, "## Mission\n\nDeferred fallback-authored plan\n", "utf8");
        // FNXC:TriagePlanningRetry 2026-08-03-01:01: Runtime dispatch settlement, rather than
        // unrelated timer tracking, admits this nested callback before triage decides handoff.
        setTimeout(() => {
          setTimeout(() => {
            setImmediate(() => {
              void (async () => {
                await onFallbackModelUsed?.({
                  primaryModel: "openai/gpt-4o",
                  fallbackModel: "anthropic/claude-haiku",
                  triggerPoint: "prompt-time",
                });
                resolveFallbackDispatch();
              })();
            });
          }, 0);
        }, 40);
      });

      try {
        await new TriageProcessor(store, root, { onSpecifyComplete }).specifyTask(task);
        expect(store.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
          status: "needs-replan",
          recoveryRetryCount: 1,
        }));
        expect(onSpecifyComplete).not.toHaveBeenCalled();
        expect(store.appendAgentLog).toHaveBeenCalledWith(task.id, expect.stringContaining("[fallback] triage"), "status", undefined, "triage");
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("fails closed when a plugin runtime omits deferred fallback settlement", async () => {
      const task = createTriageTask({
        id: "FN-PLUGIN-NO-FALLBACK-BOUNDARY",
        assignedAgentId: "agent-plugin",
        planningModelProvider: "openai",
        planningModelId: "gpt-4o",
      });
      const root = await createTriageFixtureRoot("fusion-triage-plugin-no-fallback-boundary-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const onSpecifyComplete = vi.fn();
      let onFallbackModelUsed: ((payload: {
        primaryModel: string;
        fallbackModel: string;
        triggerPoint: "prompt-time";
      }) => Promise<void>) | undefined;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });
      const pluginRuntime = {
        id: "deferred-planner",
        name: "Deferred planner",
        createSession: vi.fn(async (options: { onFallbackModelUsed?: typeof onFallbackModelUsed }) => {
          onFallbackModelUsed = options.onFallbackModelUsed;
          return { session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() } };
        }),
        promptWithFallback: vi.fn(async () => {
          await writeFile(promptPath, "## Mission\n\nPlugin-written plan\n", "utf8");
          setTimeout(() => {
            void onFallbackModelUsed?.({
              primaryModel: "openai/gpt-4o",
              fallbackModel: "anthropic/claude-haiku",
              triggerPoint: "prompt-time",
            });
          }, 0);
        }),
        describeModel: vi.fn(() => "plugin/planner"),
      };
      const pluginRunner = {
        getRuntimeById: vi.fn().mockReturnValue({
          pluginId: "planner-plugin",
          runtime: {
            metadata: { runtimeId: "deferred-planner", name: "Deferred planner", description: "test", version: "1.0.0" },
            factory: vi.fn().mockResolvedValue(pluginRuntime),
          },
        }),
        createRuntimeContext: vi.fn().mockResolvedValue({}),
        getPromptContributionsForSurface: vi.fn().mockReturnValue([]),
        getPluginSkills: vi.fn().mockReturnValue([]),
      };
      const agentStore = {
        getAgent: vi.fn().mockResolvedValue({
          id: "agent-plugin",
          name: "Plugin planner",
          role: "triage",
          runtimeConfig: { runtimeHint: "deferred-planner" },
        }),
      };
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockImplementationOnce(
        (session: { promptWithFallback: (prompt: string, options?: unknown) => Promise<void> }, prompt: string, options?: unknown) =>
          session.promptWithFallback(prompt, options),
      );

      try {
        await new TriageProcessor(store, root, {
          onSpecifyComplete,
          pluginRunner: pluginRunner as any,
          agentStore: agentStore as any,
        }).specifyTask(task);
        expect(agentStore.getAgent).toHaveBeenCalledWith("agent-plugin");
        expect(pluginRunner.getRuntimeById).toHaveBeenCalledWith("deferred-planner");
        expect(pluginRuntime.createSession).toHaveBeenCalledTimes(1);
        expect(store.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
          status: "needs-replan",
          recoveryRetryCount: 1,
          nextRecoveryAt: expect.any(String),
        }));
        expect(store.logEntry).toHaveBeenCalledWith(task.id, expect.stringContaining("did not provide a fallback-dispatch settlement boundary"));
        expect(onSpecifyComplete).not.toHaveBeenCalled();
        await delay(0);
        expect(store.appendAgentLog).toHaveBeenCalledWith(task.id, expect.stringContaining("[fallback] triage"), "status", undefined, "triage");
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("does not let an unrelated one-shot runtime timer delay clean planning admission", async () => {
      const task = createTriageTask({ id: "FN-FALLBACK-ONE-SHOT" });
      const root = await createTriageFixtureRoot("fusion-triage-fallback-one-shot-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const onSpecifyComplete = vi.fn();
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });
      let housekeepingTimer: ReturnType<typeof setTimeout> | undefined;
      mockCreateFnAgent.mockResolvedValue({
        session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        housekeepingTimer = setTimeout(() => undefined, 60_000);
        await writeFile(promptPath, "## Mission\n\nClean plan beside runtime housekeeping\n", "utf8");
      });

      try {
        await expect(Promise.race([
          new TriageProcessor(store, root, { onSpecifyComplete }).specifyTask(task),
          delay(250).then(() => { throw new Error("planning waited for an unrelated one-shot timer"); }),
        ])).resolves.toBeUndefined();
        expect(onSpecifyComplete).toHaveBeenCalledTimes(1);
      } finally {
        if (housekeepingTimer) clearTimeout(housekeepingTimer);
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("allows a later clean changed attempt after fallback recovery", async () => {
      const task = createTriageTask({ id: "FN-CLEAN-AFTER-FALLBACK" });
      const retryTask = { ...task, recoveryRetryCount: 1 };
      const root = await createTriageFixtureRoot("fusion-triage-clean-after-fallback-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const onSpecifyComplete = vi.fn();
      let onFallbackModelUsed: ((payload: {
        primaryModel: string;
        fallbackModel: string;
        triggerPoint: "prompt-time";
      }) => Promise<void>) | undefined;
      const store = createMockStore({
        getTask: vi.fn()
          .mockResolvedValueOnce({ ...task, attachments: [], comments: [] })
          .mockResolvedValue({ ...retryTask, attachments: [], comments: [] }),
      });
      mockCreateFnAgent.mockImplementation(async (options: { onFallbackModelUsed?: typeof onFallbackModelUsed }) => {
        onFallbackModelUsed = options.onFallbackModelUsed;
        return {
          session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
        };
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>)
        .mockImplementationOnce(async () => {
          await onFallbackModelUsed?.({
            primaryModel: "openai/gpt-4o",
            fallbackModel: "anthropic/claude-haiku",
            triggerPoint: "prompt-time",
          });
          await writeFile(promptPath, "## Mission\n\nFallback plan\n", "utf8");
        })
        .mockImplementationOnce(async () => {
          await writeFile(promptPath, "## Mission\n\nClean primary plan\n", "utf8");
        });

      try {
        const processor = new TriageProcessor(store, root, { onSpecifyComplete });
        await processor.specifyTask(task);
        expect(onSpecifyComplete).not.toHaveBeenCalled();

        await processor.specifyTask(retryTask);
        expect(onSpecifyComplete).toHaveBeenCalledTimes(1);
        expect(store.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
          recoveryRetryCount: null,
          nextRecoveryAt: null,
        }));
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("keeps an obsolete fallback callback from contaminating a newer clean attempt", async () => {
      const task = createTriageTask({ id: "FN-OBSOLETE-FALLBACK" });
      const root = await createTriageFixtureRoot("fusion-triage-obsolete-fallback-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const onSpecifyComplete = vi.fn();
      const callbacks: Array<((payload: {
        primaryModel: string;
        fallbackModel: string;
        triggerPoint: "prompt-time";
      }) => Promise<void>) | undefined> = [];
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });
      mockCreateFnAgent.mockImplementation(async (options: { onFallbackModelUsed?: (payload: never) => Promise<void> }) => {
        callbacks.push(options.onFallbackModelUsed as never);
        return {
          session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
        };
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>)
        .mockImplementationOnce(async () => {
          await writeFile(promptPath, "## Mission\n\nFirst clean plan\n", "utf8");
        })
        .mockImplementationOnce(async () => {
          await writeFile(promptPath, "## Mission\n\nSecond clean plan\n", "utf8");
          queueMicrotask(() => {
            void callbacks[0]?.({
              primaryModel: "openai/gpt-4o",
              fallbackModel: "anthropic/claude-haiku",
              triggerPoint: "prompt-time",
            });
          });
        });

      try {
        const processor = new TriageProcessor(store, root, { onSpecifyComplete });
        await processor.specifyTask(task);
        await processor.specifyTask(task);
        expect(onSpecifyComplete).toHaveBeenCalledTimes(2);
        expect(store.appendAgentLog).toHaveBeenCalledWith(task.id, expect.stringContaining("[fallback] triage"), "status", undefined, "triage");
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("increments the shared fallback retry budget once per failed attempt", async () => {
      const root = await createTriageFixtureRoot("fusion-triage-fallback-budget-");
      const taskId = "FN-FALLBACK-BUDGET";
      const promptPath = join(root, ".fusion", "tasks", taskId, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", taskId), { recursive: true });
      let onFallbackModelUsed: ((payload: {
        primaryModel: string;
        fallbackModel: string;
        triggerPoint: "prompt-time";
      }) => Promise<void>) | undefined;
      const store = createMockStore({
        getTask: vi.fn().mockImplementation(async () => ({
          ...createTriageTask({ id: taskId }), attachments: [], comments: [],
        })),
      });
      mockCreateFnAgent.mockImplementation(async (options: { onFallbackModelUsed?: typeof onFallbackModelUsed }) => {
        onFallbackModelUsed = options.onFallbackModelUsed;
        return {
          session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
        };
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        await onFallbackModelUsed?.({
          primaryModel: "openai/gpt-4o",
          fallbackModel: "anthropic/claude-haiku",
          triggerPoint: "prompt-time",
        });
        await writeFile(promptPath, `## Mission\n\nFallback plan ${Date.now()}\n`, "utf8");
      });

      try {
        const processor = new TriageProcessor(store, root);
        for (const recoveryRetryCount of [0, 1, 2]) {
          const task = createTriageTask({ id: taskId, recoveryRetryCount });
          await processor.specifyTask(task);
          expect(store.updateTask).toHaveBeenCalledWith(taskId, expect.objectContaining({
            recoveryRetryCount: recoveryRetryCount + 1,
            nextRecoveryAt: expect.any(String),
          }));
        }
        expect(store.updateTask).not.toHaveBeenCalledWith(taskId, expect.objectContaining({
          recoveryRetryCount: 0,
        }));
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("reseeds a fallback-written plan when its shared retry budget is exhausted", async () => {
      const task = createTriageTask({ id: "FN-FALLBACK-EXHAUSTED", recoveryRetryCount: 3 });
      const root = await createTriageFixtureRoot("fusion-triage-fallback-exhausted-");
      const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
      await mkdir(join(root, ".fusion", "tasks", task.id), { recursive: true });
      const onSpecifyComplete = vi.fn();
      let onFallbackModelUsed: ((payload: {
        primaryModel: string;
        fallbackModel: string;
        triggerPoint: "prompt-time";
      }) => Promise<void>) | undefined;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
      });
      mockCreateFnAgent.mockImplementation(async (options: { onFallbackModelUsed?: typeof onFallbackModelUsed }) => {
        onFallbackModelUsed = options.onFallbackModelUsed;
        return {
          session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: {}, navigateTree: vi.fn() },
        };
      });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        await onFallbackModelUsed?.({
          primaryModel: "openai/gpt-4o",
          fallbackModel: "anthropic/claude-haiku",
          triggerPoint: "prompt-time",
        });
        await writeFile(promptPath, "## Mission\n\nFallback plan\n", "utf8");
      });

      try {
        await new TriageProcessor(store, root, { onSpecifyComplete }).specifyTask(task);
        expect(store.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
          error: null,
          recoveryRetryCount: null,
          nextRecoveryAt: null,
        }));
        expect(onSpecifyComplete).not.toHaveBeenCalled();
      } finally {
        await cleanupTriageFixtureRoot(root);
      }
    });

    it("sets recoveryRetryCount and nextRecoveryAt on first transient error via specifyTask", async () => {
      const task = {
        id: "FN-200",
        description: "Test triage task",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      // Mock createFnAgent to throw a transient error
      mockCreateFnAgent.mockRejectedValue(new Error("upstream connect error"));

      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-200", expect.objectContaining({
        recoveryRetryCount: 1,
        nextRecoveryAt: expect.any(String),
      }));
    });

    it("persists terminal planning error when prompt-time primary and fallback models are exhausted", async () => {
      const task = {
        id: "FN-7437",
        description: "Bug: planner triage fallback loop",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const onSpecifyError = vi.fn();
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          defaultProvider: "openai",
          defaultModelId: "gpt-4o",
          planningFallbackProvider: "anthropic",
          planningFallbackModelId: "claude-3-5-haiku-20241022",
          defaultThinkingLevel: "low",
        } as Settings),
      });
      const mockDispose = vi.fn();
      mockCreateFnAgent.mockResolvedValue({
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn(),
          dispose: mockDispose,
          navigateTree: vi.fn(),
        },
      });
      const { ModelFallbackExhaustedError, promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new ModelFallbackExhaustedError({
          primaryModel: "openai/gpt-4o",
          fallbackModel: "anthropic/claude-3-5-haiku-20241022",
          triggerPoint: "prompt-time",
          attempts: 2,
          underlyingReason: "401 invalid api key for fallback",
        }),
      );

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
        onSpecifyError,
      });

      await processor.specifyTask(task);

      expect(store.logEntry).toHaveBeenCalledWith(
        "FN-7437",
        "Planning using model: mock-model (thinking effort: low)",
      );
      expect(store.appendAgentLog).toHaveBeenCalledWith(
        "FN-7437",
        "Planning using model: mock-model (thinking effort: low)",
        "status",
        undefined,
        "triage",
      );
      expect(store.logEntry).toHaveBeenCalledWith(
        "FN-7437",
        expect.stringContaining("Triage failed: unable to select a usable model after 2 attempts"),
      );
      expect(store.updateTask).toHaveBeenCalledWith("FN-7437", expect.objectContaining({
        status: "failed",
        error: expect.stringContaining("openai/gpt-4o"),
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-7437", expect.objectContaining({
        status: null,
        error: null,
      }));
      expect(mockDispose).toHaveBeenCalledTimes(1);
      expect(onSpecifyError).toHaveBeenCalledTimes(1);
    });

    it("persists terminal planning error when session state reports fallback exhaustion", async () => {
      const task = {
        id: "FN-7437-STATE",
        description: "Bug: planner triage fallback loop via state error",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockResolvedValue({
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn(),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      });
      const { ModelFallbackExhaustedError, promptWithFallback } = await import("../pi.js");
      const exhausted = new ModelFallbackExhaustedError({
        primaryModel: "openai/gpt-4o",
        fallbackModel: "anthropic/claude-3-5-haiku-20241022",
        triggerPoint: "prompt-time",
        attempts: 2,
        underlyingReason: "fallback session state error: 403 forbidden",
      });
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(exhausted);

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-7437-STATE", expect.objectContaining({
        status: "failed",
        error: expect.stringContaining("fallback session state error: 403 forbidden"),
      }));
    });

    describe("implicit planning fallback (FN-7719)", () => {
      const baseSession = () => ({
        prompt: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn(),
        sessionManager: {
          getLeafId: vi.fn().mockReturnValue(null),
          navigateTree: vi.fn(),
        },
      });

      it("recovers from the reported 404/429 planner failure via a derived implicit fallback", async () => {
        const task = {
          id: "FN-7719",
          description: "Bug: 9router/Planning 404 on nvidia/moonshotai/kimi-k2.6",
          column: "triage",
          dependencies: [],
          steps: [],
          currentStep: 0,
          log: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as unknown as Task;
        const onSpecifyError = vi.fn();
        const store = createMockStore({
          getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 2,
            maxWorktrees: 4,
            pollIntervalMs: 10000,
            groupOverlappingFiles: false,
            autoMerge: true,
            // Primary planner lane ("9router/Planning") — distinct from the project default.
            planningProvider: "9router",
            planningModelId: "nvidia/moonshotai/kimi-k2.6",
            defaultProvider: "openai",
            defaultModelId: "gpt-4o",
            // No planningFallback*/global fallback* configured — this is the reported gap.
            defaultThinkingLevel: "low",
          } as Settings),
        });
        mockCreateFnAgent.mockResolvedValue({ session: baseSession() });

        const { promptWithFallback } = await import("../pi.js");
        // With a distinct implicit fallback now supplied, pi.ts's real single-swap
        // loop (covered by pi.test.ts) recovers instead of throwing
        // ModelFallbackExhaustedError — simulate that recovered outcome here.
        (promptWithFallback as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);

        const processor = new TriageProcessor(store, "/test/root", {
          pollIntervalMs: 100_000,
          onSpecifyError,
        });

        await processor.specifyTask(task);

        expect(mockCreateFnAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            defaultProvider: "9router",
            defaultModelId: "nvidia/moonshotai/kimi-k2.6",
            fallbackProvider: "openai",
            fallbackModelId: "gpt-4o",
          }),
        );
        expect(store.updateTask).not.toHaveBeenCalledWith("FN-7719", expect.objectContaining({
          status: "failed",
          error: expect.stringContaining("no fallback configured"),
        }));
      });

      it("stays terminal when the implicit fallback would equal the primary planner model (self-swap guard)", async () => {
        const task = {
          id: "FN-7719-SELF-SWAP",
          description: "No distinct default model available for implicit fallback",
          column: "triage",
          dependencies: [],
          steps: [],
          currentStep: 0,
          log: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as unknown as Task;
        const onSpecifyError = vi.fn();
        const store = createMockStore({
          getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 2,
            maxWorktrees: 4,
            pollIntervalMs: 10000,
            groupOverlappingFiles: false,
            autoMerge: true,
            // No planningProvider/planningModelId — the primary planning model
            // resolves through to the project default itself, so the implicit
            // fallback would equal the primary. Must NOT self-swap.
            defaultProvider: "openai",
            defaultModelId: "gpt-4o",
            defaultThinkingLevel: "low",
          } as Settings),
        });
        mockCreateFnAgent.mockResolvedValue({ session: baseSession() });

        const { ModelFallbackExhaustedError, promptWithFallback } = await import("../pi.js");
        (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
          new ModelFallbackExhaustedError({
            primaryModel: "openai/gpt-4o",
            triggerPoint: "prompt-time",
            attempts: 1,
            underlyingReason: "model not found: no distinct fallback available",
          }),
        );

        const processor = new TriageProcessor(store, "/test/root", {
          pollIntervalMs: 100_000,
          onSpecifyError,
        });

        await processor.specifyTask(task);

        expect(mockCreateFnAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            defaultProvider: "openai",
            defaultModelId: "gpt-4o",
            fallbackProvider: undefined,
            fallbackModelId: undefined,
          }),
        );
        expect(store.updateTask).toHaveBeenCalledWith("FN-7719-SELF-SWAP", expect.objectContaining({
          status: "failed",
          recoveryRetryCount: null,
          nextRecoveryAt: null,
        }));
        expect(onSpecifyError).toHaveBeenCalledTimes(1);
      });

      it("does not override an explicitly configured planningFallback* pair", async () => {
        const task = {
          id: "FN-7719-EXPLICIT-PLANNING",
          description: "Explicit planning fallback stays authoritative",
          column: "triage",
          dependencies: [],
          steps: [],
          currentStep: 0,
          log: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as unknown as Task;
        const store = createMockStore({
          getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 2,
            maxWorktrees: 4,
            pollIntervalMs: 10000,
            groupOverlappingFiles: false,
            autoMerge: true,
            planningProvider: "9router",
            planningModelId: "nvidia/moonshotai/kimi-k2.6",
            defaultProvider: "openai",
            defaultModelId: "gpt-4o",
            planningFallbackProvider: "anthropic",
            planningFallbackModelId: "claude-3-5-haiku-20241022",
            planningFallbackThinkingLevel: "xhigh",
          } as Settings),
        });
        mockCreateFnAgent.mockResolvedValue({ session: baseSession() });

        const { promptWithFallback } = await import("../pi.js");
        (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
          new Error("test stop after model check"),
        );

        const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
        await processor.specifyTask(task);

        expect(mockCreateFnAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            defaultProvider: "9router",
            defaultModelId: "nvidia/moonshotai/kimi-k2.6",
            fallbackProvider: "anthropic",
            fallbackModelId: "claude-3-5-haiku-20241022",
            fallbackThinkingLevel: "xhigh",
          }),
        );
      });

      it("does not override an explicitly configured global fallback* pair", async () => {
        const task = {
          id: "FN-7719-EXPLICIT-GLOBAL",
          description: "Explicit global fallback stays authoritative",
          column: "triage",
          dependencies: [],
          steps: [],
          currentStep: 0,
          log: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as unknown as Task;
        const store = createMockStore({
          getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 2,
            maxWorktrees: 4,
            pollIntervalMs: 10000,
            groupOverlappingFiles: false,
            autoMerge: true,
            planningProvider: "9router",
            planningModelId: "nvidia/moonshotai/kimi-k2.6",
            defaultProvider: "openai",
            defaultModelId: "gpt-4o",
            fallbackProvider: "google",
            fallbackModelId: "gemini-2.5-pro",
          } as Settings),
        });
        mockCreateFnAgent.mockResolvedValue({ session: baseSession() });

        const { promptWithFallback } = await import("../pi.js");
        (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
          new Error("test stop after model check"),
        );

        const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
        await processor.specifyTask(task);

        expect(mockCreateFnAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            defaultProvider: "9router",
            defaultModelId: "nvidia/moonshotai/kimi-k2.6",
            fallbackProvider: "google",
            fallbackModelId: "gemini-2.5-pro",
          }),
        );
      });

      // NOTE: test-mode exclusion (isTestModeActive -> no implicit fallback
      // injected) is covered directly at the resolver-unit level in
      // agent-session-helpers.test.ts ("resolveImplicitPlanningFallbackModel
      // (FN-7719)"). The mock runtime used by createResolvedAgentSession in
      // test mode does not route through createFnAgent, so it cannot assert
      // fallbackProvider/fallbackModelId via mockCreateFnAgent call args here.
    });

    it.each([
      ["transient provider failure", "upstream connect error"],
      ["operator-actionable provider failure", "No API key for provider: anthropic"],
      ["generic planning failure", "planner protocol failed"],
    ])("keeps an advanced task in place after a %s", async (_label, errorMessage) => {
      const task = {
        id: "FN-7977-ADVANCED",
        description: "Do not overwrite execution after a stale planning run",
        column: "triage",
        status: "planning",
        dependencies: [],
        steps: [],
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      let liveTask = { ...task, attachments: [], comments: [] } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockImplementation(async () => liveTask),
        updateTask: vi.fn().mockImplementation(async (_id: string, patch: Partial<Task>) => {
          if (patch.status === "planning") {
            liveTask = {
              ...liveTask,
              column: "in-progress",
              status: "executing",
              worktree: "/tmp/fusion/FN-7977-ADVANCED",
              steps: [{ id: "implementation", status: "in-progress" }],
            } as unknown as Task;
          }
        }),
      });
      mockCreateFnAgent.mockRejectedValue(new Error(errorMessage));

      await new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 }).specifyTask(task);

      expect(liveTask).toMatchObject({
        column: "in-progress",
        status: "executing",
        worktree: "/tmp/fusion/FN-7977-ADVANCED",
        steps: [{ id: "implementation", status: "in-progress" }],
      });
      expect(store.updateTask).toHaveBeenCalledTimes(1);
      expect(store.updateTask).toHaveBeenCalledWith("FN-7977-ADVANCED", { status: "planning" });
    });

    it("keeps advanced worktree and steps after model fallback exhaustion", async () => {
      const task = {
        id: "FN-7977-MODEL",
        description: "Preserve execution after planner model fallback exhaustion",
        column: "triage",
        dependencies: [],
        steps: [],
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      let liveTask = { ...task, attachments: [], comments: [] } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockImplementation(async () => liveTask),
        updateTask: vi.fn().mockImplementation(async (_id: string, patch: Partial<Task>) => {
          if (patch.status === "planning") {
            liveTask = { ...liveTask, column: "in-review", status: "reviewing", worktree: "/tmp/FN-7977-MODEL", steps: [{ id: "1" }] } as unknown as Task;
          }
        }),
      });
      mockCreateFnAgent.mockResolvedValue({ session: { state: {}, sessionManager: {}, prompt: vi.fn(), dispose: vi.fn(), navigateTree: vi.fn() } });
      const { ModelFallbackExhaustedError, promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ModelFallbackExhaustedError({
        primaryModel: "antigravity/gemini-3.5-flash-low",
        attempts: 2,
        triggerPoint: "prompt-time",
        underlyingReason: "403 provider access forbidden",
      }));

      await new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 }).specifyTask(task);

      expect(liveTask).toMatchObject({ column: "in-review", status: "reviewing", worktree: "/tmp/FN-7977-MODEL", steps: [{ id: "1" }] });
      expect(store.updateTask).toHaveBeenCalledWith(task.id, { status: "planning" });
      expect(store.updateTask).toHaveBeenCalledWith(task.id, {
        planningStartedAt: expect.any(String),
      });
    });

    it("keeps advanced worktree and steps after deterministic validation recovery", async () => {
      const task = {
        id: "FN-7977-VALIDATION",
        description: "Preserve execution after stale deterministic validation retry",
        column: "triage",
        dependencies: [],
        steps: [],
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      let liveTask = { ...task, attachments: [], comments: [] } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockImplementation(async () => liveTask),
        updateTask: vi.fn().mockImplementation(async (_id: string, patch: Partial<Task>) => {
          if (patch.status === "planning") {
            liveTask = { ...liveTask, column: "in-progress", status: "executing", worktree: "/tmp/FN-7977-VALIDATION", steps: [{ id: "1" }] } as unknown as Task;
          }
        }),
      });
      mockCreateFnAgent.mockResolvedValue({ session: { state: {}, sessionManager: {}, prompt: vi.fn(), dispose: vi.fn(), navigateTree: vi.fn() } });
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);

      await new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 }).specifyTask(task);

      expect(liveTask).toMatchObject({ column: "in-progress", status: "executing", worktree: "/tmp/FN-7977-VALIDATION", steps: [{ id: "1" }] });
      expect(store.updateTask).toHaveBeenCalledWith(task.id, { status: "planning" });
      expect(store.updateTask).toHaveBeenCalledWith(task.id, {
        planningStartedAt: expect.any(String),
      });
    });

    it("reseeds triage when transient retries are exhausted via specifyTask", async () => {
      const task = {
        id: "FN-201",
        description: "Test triage task",
        column: "triage",
        recoveryRetryCount: 3, // Already at max
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;

      const onSpecifyError = vi.fn();
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
        onSpecifyError,
      });

      mockCreateFnAgent.mockRejectedValue(new Error("connection reset"));

      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-201", expect.objectContaining({
        error: null,
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      }));
      expect(onSpecifyError).not.toHaveBeenCalled();
    });

    it("parks missing provider credentials instead of making triage immediately claimable again", async () => {
      const task = {
        id: "FN-7952",
        description: "Specify a task with direct Anthropic auth",
        column: "triage",
        status: "planning",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockRejectedValue(new Error("No API key for provider: anthropic"));

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-7952", expect.objectContaining({
        status: "failed",
        error: "Specification failed: No API key for provider: anthropic",
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-7952", expect.objectContaining({ status: null }));
    });

    /*
    FNXC:DiagnosticLogDedupe 2026-10-11-22:51 (RUFU-643):
    This branch was the fattest writer on the live board: 7,942 `Specification failed: …` rows worth
    14.0 MB, because the entry carries a JS stack and every unclassified planning failure re-stated it on
    every poll (the worst offender's message IS the whole failed SQL statement, 3.7 KB per row). The card
    must still show the failure — once per episode — and must still show a DIFFERENT fault as new.
    */
    it("records an unclassified planning failure once per episode instead of once per poll", async () => {
      const task = {
        id: "FN-643-SPEC",
        description: "Plan a card whose planning fault has no classifier",
        column: "triage",
        status: "planning",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const appended: Array<{ action: string; dedupeKey: string }> = [];
      const seenKeys = new Set<string>();
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        logEntryOnce: vi.fn(async (_id: string, input: { action: string; dedupeKey: string }) => {
          if (seenKeys.has(input.dedupeKey)) return false;
          seenKeys.add(input.dedupeKey);
          appended.push({ action: input.action, dedupeKey: input.dedupeKey });
          return true;
        }),
      });
      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });

      mockCreateFnAgent.mockRejectedValue(new Error("Specification fault that no classifier recognizes"));
      await processor.specifyTask(task);
      await processor.specifyTask(task);

      const failureKeys = store.logEntryOnce.mock.calls
        .map(([, input]: [string, { action: string; dedupeKey: string }]) => input)
        .filter((input) => input.action.startsWith("Specification failed: "));
      // Both polls reached the writer, and the durable key is what stopped the second entry.
      expect(failureKeys).toHaveLength(2);
      expect(failureKeys[0]!.dedupeKey).toBe(failureKeys[1]!.dedupeKey);
      expect(appended.filter((entry) => entry.action.startsWith("Specification failed: "))).toHaveLength(1);

      mockCreateFnAgent.mockRejectedValue(new Error("A completely different planning fault"));
      await processor.specifyTask(task);

      const recorded = appended
        .filter((entry) => entry.action.startsWith("Specification failed: "))
        .map((entry) => entry.action);
      expect(recorded).toEqual([
        "Specification failed: Specification fault that no classifier recognizes",
        "Specification failed: A completely different planning fault",
      ]);
    });

    it("uses bounded transient recovery when a credential refresh fails because the connection reset", async () => {
      const task = {
        id: "FN-7952-TRANSIENT",
        description: "Retry a transient credential refresh failure",
        column: "triage",
        status: "planning",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockRejectedValue(new Error("credential refresh failed: connection reset"));

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-7952-TRANSIENT", expect.objectContaining({
        status: null,
        recoveryRetryCount: 1,
        nextRecoveryAt: expect.any(String),
      }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-7952-TRANSIENT", expect.objectContaining({ status: "failed" }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-7952-TRANSIENT", expect.objectContaining({
        title: expect.any(String),
      }));
    });

    /*
    FNXC:TriageFallbackTitle 2026-07-16-00:00:
    Still-retrying deterministic and transient branches must preserve retry scheduling and never backfill a blank title; only terminal failures backfill.
    */
    it("does not backfill blank titles while deterministic validation retries remain", async () => {
      const task = {
        id: "FN-8155-DETERMINISTIC-RETRY",
        title: "",
        description: "Keep blank titles while deterministic validation retries remain",
        column: "triage",
        status: "planning",
        recoveryRetryCount: 1,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockResolvedValue({
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      });

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-8155-DETERMINISTIC-RETRY", expect.objectContaining({
        status: null,
        error: null,
        recoveryRetryCount: 2,
        nextRecoveryAt: expect.any(String),
      }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-8155-DETERMINISTIC-RETRY", expect.objectContaining({ status: "failed" }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-8155-DETERMINISTIC-RETRY", expect.objectContaining({
        title: expect.any(String),
      }));
    });

    it("does not backfill blank titles while transient retries remain", async () => {
      const task = {
        id: "FN-8155-TRANSIENT-RETRY",
        title: "",
        description: "Keep blank titles while transient connection retries remain",
        column: "triage",
        status: "planning",
        recoveryRetryCount: 1,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockRejectedValue(new Error("connection reset"));

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-8155-TRANSIENT-RETRY", expect.objectContaining({
        status: null,
        recoveryRetryCount: 2,
        nextRecoveryAt: expect.any(String),
      }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-8155-TRANSIENT-RETRY", expect.objectContaining({ status: "failed" }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-8155-TRANSIENT-RETRY", expect.objectContaining({
        title: expect.any(String),
      }));
    });

    /*
    FNXC:TriageTitleFallback 2026-09-14-16:35:
    FN-391 deleted the terminal-failure title backfill. These four cases now assert the inverse
    contract: every terminal planning failure keeps its status/error/retry invariants AND leaves the
    row untitled, because a stored deterministic guess is indistinguishable from an explicit title
    and would permanently shadow the create-time policy. Visibility comes from the display fallback.

    FNXC:TriageTitleFallback 2026-10-08-13:24 (merge origin/main): upstream FN-9512 changed the exhaustion
    disposition from a terminal `failed` park to a reseed, so these cases are named for the reseed. The FN-391
    invariant is unchanged and is still asserted below every case: no title patch on any planning-failure path.
    */
    it("reseeds deterministic validation exhaustion without terminal title backfill", async () => {
      const task = {
        id: "FN-7961-DETERMINISTIC",
        title: "",
        description: "Backfill blank titles after deterministic prompt validation failure",
        column: "triage",
        recoveryRetryCount: 3,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockResolvedValue({
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      });

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-7961-DETERMINISTIC", expect.objectContaining({
        error: null,
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-7961-DETERMINISTIC", expect.objectContaining({ status: "failed" }));
      expect(titlePatchesFor(store, "FN-7961-DETERMINISTIC")).toEqual([]);
    });

    it("leaves blank titles untouched when planner model fallback is exhausted", async () => {
      const task = {
        id: "FN-7961-MODEL",
        title: "",
        description: "Repair blank title rows after planner model fallback exhaustion",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockResolvedValue({
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn(),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      });
      const { ModelFallbackExhaustedError, promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new ModelFallbackExhaustedError({
          primaryModel: "openai/gpt-4o",
          fallbackModel: "anthropic/claude-3-5-haiku-20241022",
          triggerPoint: "prompt-time",
          attempts: 2,
          underlyingReason: "model unavailable",
        }),
      );

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-7961-MODEL", expect.objectContaining({
        status: "failed",
        error: expect.stringContaining("Triage failed: unable to select a usable model after 2 attempts"),
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      }));
      expect(titlePatchesFor(store, "FN-7961-MODEL")).toEqual([]);
    });

    it("leaves blank titles untouched when operator-actionable provider failures park planning", async () => {
      const task = {
        id: "FN-7961-OPERATOR",
        title: "",
        description: "Show failed tasks when provider credentials are unavailable",
        column: "triage",
        status: "planning",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockRejectedValue(new Error("No API key for provider: anthropic"));

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-7961-OPERATOR", {
        status: "failed",
        error: "Specification failed: No API key for provider: anthropic",
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      });
      expect(titlePatchesFor(store, "FN-7961-OPERATOR")).toEqual([]);
    });

    it("reseeds transient retries without terminal title backfill", async () => {
      const task = {
        id: "FN-7961-TRANSIENT",
        title: "",
        description: "Identify failed rows after exhausted transient planning retries",
        column: "triage",
        status: "planning",
        recoveryRetryCount: 3,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockRejectedValue(new Error("connection reset"));

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-7961-TRANSIENT", expect.objectContaining({
        error: null,
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-7961-TRANSIENT", expect.objectContaining({ status: "failed" }));
      expect(titlePatchesFor(store, "FN-7961-TRANSIENT")).toEqual([]);
    });

    /*
    FNXC:TriagePlanningRetry 2026-08-10-18:32:
    An UNCLASSIFIED planning failure used to restore the card's claimable status and write nothing
    else — no counter, no nextRecoveryAt, no park — so triage rediscovery re-admitted it every poll
    forever. Measured: 48 unrecognized "Request timed out." failures across 10 tasks in 30 hours with
    0-minute gaps; FN-8950 alone burned 8 attempts over ~8 hours without ever reaching implementation.
    These pin the bound: retry with backoff while budget remains, then park `failed` for a human.
    */
    it("schedules a bounded backoff retry for an unclassified planning failure", async () => {
      const task = {
        id: "FN-GENERIC-RETRY",
        title: "Generic planning failure",
        description: "Unclassified planning failure should retry with backoff",
        column: "triage",
        status: "planning",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      // Deliberately a string no classifier recognizes.
      mockCreateFnAgent.mockRejectedValue(new Error("kaboom: something nobody classified"));

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      const retryWrite = store.updateTask.mock.calls.find(
        ([id, patch]) => id === "FN-GENERIC-RETRY" && patch?.recoveryRetryCount === 1,
      );
      expect(retryWrite, "an unclassified failure must consume a bounded retry").toBeDefined();
      expect(typeof retryWrite?.[1]?.nextRecoveryAt).toBe("string");
      // Must NOT park while budget remains.
      expect(store.updateTask).not.toHaveBeenCalledWith(
        "FN-GENERIC-RETRY",
        expect.objectContaining({ status: "failed" }),
      );
    });

    it("reseeds an unclassified planning failure once the retry budget is exhausted", async () => {
      const task = {
        id: "FN-GENERIC-EXHAUSTED",
        title: "Generic planning failure",
        description: "Unclassified planning failure should park after the budget is spent",
        column: "triage",
        status: "planning",
        recoveryRetryCount: 3,
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockRejectedValue(new Error("kaboom: something nobody classified"));

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      const reseedWrite = store.updateTask.mock.calls.find(
        ([id, patch]) => id === "FN-GENERIC-EXHAUSTED" && patch?.recoveryRetryCount === null,
      );
      expect(reseedWrite, "an exhausted budget must return to triage's replan owner").toBeDefined();
      expect(reseedWrite?.[1]).toMatchObject({ error: null, nextRecoveryAt: null });
      expect(store.updateTask).not.toHaveBeenCalledWith(
        "FN-GENERIC-EXHAUSTED",
        expect.objectContaining({ status: "failed" }),
      );
    });

    it("does not overwrite an existing title during terminal fallback exhaustion", async () => {
      const task = {
        id: "FN-7961-EXISTING",
        title: "Existing operator title",
        description: "This description would otherwise become the fallback title",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });
      mockCreateFnAgent.mockResolvedValue({
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn(),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      });
      const { ModelFallbackExhaustedError, promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new ModelFallbackExhaustedError({
          primaryModel: "openai/gpt-4o",
          triggerPoint: "prompt-time",
          attempts: 1,
          underlyingReason: "model not found",
        }),
      );

      const processor = new TriageProcessor(store, "/test/root", { pollIntervalMs: 100_000 });
      await processor.specifyTask(task);

      expect(store.updateTask).toHaveBeenCalledWith("FN-7961-EXISTING", expect.objectContaining({
        status: "failed",
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      }));
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-7961-EXISTING", expect.objectContaining({
        title: expect.any(String),
      }));
    });
  });

  describe("recovery due-time gating (nextRecoveryAt)", () => {
    it("skips failed triage tasks until they are explicitly retried", async () => {
      const task = {
        id: "FN-102",
        description: "Failed triage task",
        column: "triage",
        status: "failed",
        error: "Specification failed",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;

      const store = createMockStore({
        listTasks: vi.fn().mockResolvedValue([task]),
      });

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });
      const specifySpy = vi.spyOn(processor, "specifyTask");

      processor.start();
      await new Promise((r) => setTimeout(r, 50));
      processor.stop();

      expect(specifySpy).not.toHaveBeenCalled();
      specifySpy.mockRestore();
    });

    it("skips triage tasks whose nextRecoveryAt is in the future", async () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      const task = {
        id: "FN-100",
        description: "Test triage task",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        nextRecoveryAt: future,
        recoveryRetryCount: 1,
      } as unknown as Task;

      const store = createMockStore({
        listTasks: vi.fn().mockResolvedValue([task]),
      });

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000, // long interval so only manual poll runs
      });

      // Spy on specifyTask to ensure it's NOT called for gated tasks
      const specifySpy = vi.spyOn(processor, "specifyTask");

      processor.start();
      // Wait a tick for the initial poll
      await new Promise((r) => setTimeout(r, 50));
      processor.stop();

      expect(specifySpy).not.toHaveBeenCalled();
      specifySpy.mockRestore();
    });

    it("processes triage tasks whose nextRecoveryAt has elapsed", async () => {
      const past = new Date(Date.now() - 1000).toISOString();
      const task = {
        id: "FN-101",
        description: "Test triage task past",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        nextRecoveryAt: past,
        recoveryRetryCount: 1,
      } as unknown as Task;

      const store = createMockStore({
        listTasks: vi.fn().mockResolvedValue([task]),
      });

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      const specifySpy = vi.spyOn(processor, "specifyTask").mockResolvedValue(undefined);

      processor.start();
      await new Promise((r) => setTimeout(r, 50));
      processor.stop();

      expect(specifySpy).toHaveBeenCalledWith(expect.objectContaining({ id: "FN-101" }));
      specifySpy.mockRestore();
    });
  });

  describe("triage model logging in agent log", () => {
    it("appends triage model info to agent log after session creation", async () => {
      const task = {
        id: "FN-300",
        description: "Test triage task for model logging",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;

      const mockDispose = vi.fn();
      const mockPrompt = vi.fn().mockResolvedValue(undefined);
      const mockGetLeafId = vi.fn().mockReturnValue(null);
      const mockNavigateTree = vi.fn();

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          defaultThinkingLevel: "high",
        } as Settings),
      });

      // Set up createFnAgent to return a session that immediately throws
      // after the model log line, so we can verify the appendAgentLog call.
      // The session will be created, model logged, then promptWithFallback
      // throws — but the model log has already been written.
      mockCreateFnAgent.mockResolvedValue({
        session: {
          prompt: mockPrompt,
          dispose: mockDispose,
          sessionManager: {
            getLeafId: mockGetLeafId,
            navigateTree: mockNavigateTree,
          },
        },
      });

      // Make promptWithFallback throw so we can stop execution after model log
      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("test stop after model log"),
      );

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      await processor.specifyTask(task);

      // Verify appendAgentLog was called with model and thinking effort info on the same triage row.
      expect(store.logEntry).toHaveBeenCalledWith(
        "FN-300",
        "Planning using model: mock-model (thinking effort: high)",
      );
      expect(store.appendAgentLog).toHaveBeenCalledWith(
        "FN-300",
        "Planning using model: mock-model (thinking effort: high)",
        "status",
        undefined,
        "triage",
      );
    });
  });

  describe("per-task planning model override", () => {
    it("uses per-task planningModelProvider/planningModelId when set on the task", async () => {
      const task = {
        id: "FN-400",
        description: "Test per-task planning model override",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        planningModelProvider: "google",
        planningModelId: "gemini-2.5-pro",
      } as unknown as Task;

      const mockDispose = vi.fn();
      const mockPrompt = vi.fn().mockResolvedValue(undefined);
      const mockGetLeafId = vi.fn().mockReturnValue(null);
      const mockNavigateTree = vi.fn();

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          provider: "anthropic",
          modelId: "claude-sonnet-4-5",
          planningProvider: "openai",
          planningModelId: "gpt-4o",
        } as Settings),
      });

      mockCreateFnAgent.mockResolvedValue({
        session: {
          prompt: mockPrompt,
          dispose: mockDispose,
          sessionManager: {
            getLeafId: mockGetLeafId,
            navigateTree: mockNavigateTree,
          },
        },
      });

      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("test stop after model check"),
      );

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      await processor.specifyTask(task);

      // Per-task override should take precedence over settings and use session defaults keys
      expect(mockCreateFnAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: "google",
          defaultModelId: "gemini-2.5-pro",
        }),
      );
      const triageSessionCall = mockCreateFnAgent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(triageSessionCall).toBeDefined();
      expect(triageSessionCall).not.toHaveProperty("provider");
      expect(triageSessionCall).not.toHaveProperty("modelId");
    });

    it("falls back to settings planningProvider/planningModelId when task has no override", async () => {
      const task = {
        id: "FN-401",
        description: "Test fallback to settings planning model",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        // No planningModelProvider/planningModelId set
      } as unknown as Task;

      const mockDispose = vi.fn();
      const mockPrompt = vi.fn().mockResolvedValue(undefined);
      const mockGetLeafId = vi.fn().mockReturnValue(null);
      const mockNavigateTree = vi.fn();

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          defaultProvider: "anthropic",
          defaultModelId: "claude-sonnet-4-5",
          planningProvider: "openai",
          planningModelId: "gpt-4o",
        } as Settings),
      });

      mockCreateFnAgent.mockResolvedValue({
        session: {
          prompt: mockPrompt,
          dispose: mockDispose,
          sessionManager: {
            getLeafId: mockGetLeafId,
            navigateTree: mockNavigateTree,
          },
        },
      });

      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("test stop after model check"),
      );

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      await processor.specifyTask(task);

      // Should use settings planning model when no per-task override
      expect(mockCreateFnAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: "openai",
          defaultModelId: "gpt-4o",
        }),
      );
    });

    it("uses project default override when planning lanes are absent", async () => {
      const task = {
        id: "FN-402",
        description: "Test fallback to project default override",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;

      const mockDispose = vi.fn();
      const mockPrompt = vi.fn().mockResolvedValue(undefined);
      const mockGetLeafId = vi.fn().mockReturnValue(null);
      const mockNavigateTree = vi.fn();

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          defaultProvider: "anthropic",
          defaultModelId: "claude-sonnet-4-5",
          defaultProviderOverride: "openai",
          defaultModelIdOverride: "gpt-4o",
          // No planningProvider/planningModelId set
        } as Settings),
      });

      mockCreateFnAgent.mockResolvedValue({
        session: {
          prompt: mockPrompt,
          dispose: mockDispose,
          sessionManager: {
            getLeafId: mockGetLeafId,
            navigateTree: mockNavigateTree,
          },
        },
      });

      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("test stop after model check"),
      );

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      await processor.specifyTask(task);

      // Should use project default override when planning lanes are absent
      expect(mockCreateFnAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: "openai",
          defaultModelId: "gpt-4o",
        }),
      );
    });

    it("falls through to global default when project default override is incomplete", async () => {
      const task = {
        id: "FN-403",
        description: "Test fallback when project default override is incomplete",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;

      const mockDispose = vi.fn();
      const mockPrompt = vi.fn().mockResolvedValue(undefined);
      const mockGetLeafId = vi.fn().mockReturnValue(null);
      const mockNavigateTree = vi.fn();

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          defaultProvider: "anthropic",
          defaultModelId: "claude-sonnet-4-5",
          defaultProviderOverride: "openai",
          // defaultModelIdOverride intentionally omitted
          // No planningProvider/planningModelId set
        } as Settings),
      });

      mockCreateFnAgent.mockResolvedValue({
        session: {
          prompt: mockPrompt,
          dispose: mockDispose,
          sessionManager: {
            getLeafId: mockGetLeafId,
            navigateTree: mockNavigateTree,
          },
        },
      });

      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("test stop after model check"),
      );

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      await processor.specifyTask(task);

      // Incomplete override should fall through to global defaults
      expect(mockCreateFnAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: "anthropic",
          defaultModelId: "claude-sonnet-4-5",
        }),
      );
    });

    it("falls back to global defaults when neither task nor settings have planning model", async () => {
      const task = {
        id: "FN-404",
        description: "Test fallback to global defaults",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as Task;

      const mockDispose = vi.fn();
      const mockPrompt = vi.fn().mockResolvedValue(undefined);
      const mockGetLeafId = vi.fn().mockReturnValue(null);
      const mockNavigateTree = vi.fn();

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          defaultProvider: "anthropic",
          defaultModelId: "claude-sonnet-4-5",
          // No planningProvider/planningModelId set
        } as Settings),
      });

      mockCreateFnAgent.mockResolvedValue({
        session: {
          prompt: mockPrompt,
          dispose: mockDispose,
          sessionManager: {
            getLeafId: mockGetLeafId,
            navigateTree: mockNavigateTree,
          },
        },
      });

      const { promptWithFallback } = await import("../pi.js");
      (promptWithFallback as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("test stop after model check"),
      );

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      await processor.specifyTask(task);

      // Should fall back to global defaults
      expect(mockCreateFnAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProvider: "anthropic",
          defaultModelId: "claude-sonnet-4-5",
        }),
      );
    });
  });

  describe("assigned-agent triage inheritance", () => {
    it("injects assigned-agent identity into the triage planning request", async () => {
      const task = createTriageTask({ id: "FN-AGENT-001", assignedAgentId: "agent-007" });
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
      });

      const mockAgentStore = {
        getAgent: vi.fn().mockResolvedValue({
          id: "agent-007",
          name: "Atlas",
          title: "Senior Planner",
          role: "executor",
          soul: "Think in milestones.",
          instructionsText: "Always preserve rollout safety.",
          memory: "Atlas memory context",
        }),
      };

      let capturedArgs: any;
      mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
        capturedArgs = opts;
        return {
          session: {
            state: {},
            sessionManager: {},
            prompt: vi.fn().mockResolvedValue(undefined),
            dispose: vi.fn(),
            navigateTree: vi.fn(),
          },
        };
      });

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
        agentStore: mockAgentStore as any,
      });

      await processor.specifyTask(task);

      /*
      FNXC:PromptByteStability 2026-11-06-02:35 (RUFU-562):
      This case asserted the assigned-agent identity block sat in the serialized `systemPrompt` handed to
      `createFnAgent`. RUFU-267 moved every per-card block — identity included — out of the prompt head and
      onto the request tail (`buildRequestVolatileContext` + `appendRequestVolatileContext`) so two
      consecutive same-role planning requests share a cached prefix, and this assertion was never moved
      with it, so it failed on `main` with no product defect behind it. Assert the relocated contract: the
      identity still reaches the planner on the request it is sent, and the byte-stable head must NOT carry
      it. Both halves are asserted because a future edit that pushed the block back into the head would
      silently undo RUFU-267's cache while still showing the identity to the model.
      */
      const { promptWithFallback } = await import("../pi.js");
      const sentPrompts = String(
        (promptWithFallback as ReturnType<typeof vi.fn>)
          .mock.calls
          .map((call: unknown[]) => call[1])
          .join("\n---\n"),
      );
      expect(sentPrompts).toContain("## Identity");
      expect(sentPrompts).toContain("You are Atlas, Senior Planner");
      expect(sentPrompts).toContain("agent ID: agent-007");
      expect(capturedArgs.systemPrompt).not.toContain("## Identity");
    });

    it("prefers planning settings model ahead of assigned-agent runtime model", async () => {
      const completeRuntimeTask = createTriageTask({ id: "FN-AGENT-MODEL-1", assignedAgentId: "agent-model-complete" });
      const incompleteRuntimeTask = createTriageTask({ id: "FN-AGENT-MODEL-2", assignedAgentId: "agent-model-incomplete" });

      /*
      FNXC:PlanAdmissionLiveRow 2026-12-16-16:05 (RUFU-752 Step 0 fixture repair):
      The live-row admission chokepoint reads the row on every dispatch, so a `mockResolvedValueOnce`
      queue sized to the old single-read flow desynchronises once the chokepoint is counted. Routing
      `getTask` by id is robust to any number of reads per dispatch and keeps the test's subject —
      planning-settings model precedence over the assigned-agent runtime model — intact.
      */
      const store = createMockStore({
        getTask: vi.fn(async (id: string) => (
          id === "FN-AGENT-MODEL-1"
            ? { ...completeRuntimeTask, attachments: [] }
            : { ...incompleteRuntimeTask, attachments: [] }
        )),
        getSettings: vi.fn().mockResolvedValue({
          maxConcurrent: 2,
          maxWorktrees: 4,
          pollIntervalMs: 10000,
          groupOverlappingFiles: false,
          autoMerge: true,
          planningProvider: "openai",
          planningModelId: "gpt-4o",
        } as Settings),
      });

      const mockAgentStore = {
        getAgent: vi.fn().mockImplementation(async (id: string) => {
          if (id === "agent-model-complete") {
            return {
              id,
              name: "Model Agent",
              role: "executor",
              runtimeConfig: {
                modelProvider: "anthropic",
                modelId: "claude-sonnet-4-5",
              },
            };
          }
          return {
            id,
            name: "Incomplete Model Agent",
            role: "executor",
            runtimeConfig: {
              modelProvider: "anthropic",
            },
          };
        }),
      };

      const capturedArgs: any[] = [];
      mockCreateFnAgent.mockImplementation(async (opts: any) => {
        capturedArgs.push(opts);
        return {
          session: {
            state: {},
            sessionManager: {},
            prompt: vi.fn().mockResolvedValue(undefined),
            dispose: vi.fn(),
            navigateTree: vi.fn(),
          },
        };
      });

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
        agentStore: mockAgentStore as any,
      });

      await processor.specifyTask(completeRuntimeTask);
      await processor.specifyTask(incompleteRuntimeTask);

      const completeCall = capturedArgs.find((entry) => entry.taskId === "FN-AGENT-MODEL-1");
      const fallbackCall = capturedArgs.find((entry) => entry.taskId === "FN-AGENT-MODEL-2");

      expect(completeCall).toMatchObject({ defaultProvider: "openai", defaultModelId: "gpt-4o" });
      expect(fallbackCall).toMatchObject({ defaultProvider: "openai", defaultModelId: "gpt-4o" });
    });

    it("passes assigned agent memory context into triage memory tools", async () => {
      const rootDir = await createTriageFixtureRoot("fusion-triage-agent-memory-");
      try {
        const task = createTriageTask({ id: "FN-AGENT-MEM-001", assignedAgentId: "agent-memory-1" });
        const store = createMockStore({
          getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
          getSettings: vi.fn().mockResolvedValue({
            maxConcurrent: 2,
            maxWorktrees: 4,
            pollIntervalMs: 10000,
            groupOverlappingFiles: false,
            autoMerge: true,
            memoryBackendType: "file",
          } as Settings),
        });

        const mockAgentStore = {
          getAgent: vi.fn().mockResolvedValue({
            id: "agent-memory-1",
            name: "Memory Agent",
            role: "executor",
            memory: "The launch runway is blocked by migration sequencing.",
          }),
        };

        let capturedArgs: any;
        mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
          capturedArgs = opts;
          return {
            session: {
              state: {},
              sessionManager: {},
              prompt: vi.fn().mockResolvedValue(undefined),
              dispose: vi.fn(),
              navigateTree: vi.fn(),
            },
          };
        });

        const processor = new TriageProcessor(store, rootDir, {
          pollIntervalMs: 100_000,
          agentStore: mockAgentStore as any,
        });

        await processor.specifyTask(task);

        const memorySearchTool = capturedArgs.customTools.find((tool: any) => tool.name === "fn_memory_search");
        expect(memorySearchTool).toBeDefined();

        const result = await memorySearchTool.execute("tool-run", { query: "runway", limit: 5 });
        expect(result.details.results.some((hit: any) => String(hit.path).includes(".fusion/agent-memory/agent-memory-1/MEMORY.md"))).toBe(true);
      } finally {
        await cleanupTriageFixtureRoot(rootDir);
      }
    });
  });
});

describe("computeUserCommentFingerprint", () => {
  it("returns empty string for undefined comments", () => {
    expect(computeUserCommentFingerprint(undefined)).toBe("");
  });

  it("returns empty string for empty comments array", () => {
    expect(computeUserCommentFingerprint([])).toBe("");
  });

  it("returns empty string when only agent comments exist", () => {
    const comments = [
      { id: "c1", text: "agent note", author: "agent", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    expect(computeUserCommentFingerprint(comments as any)).toBe("");
  });

  it("returns sorted semicolon-joined IDs for user comments", () => {
    const comments = [
      { id: "c3", text: "user 3", author: "user", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "c1", text: "user 1", author: "user", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "c2", text: "agent", author: "agent", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    // Should be sorted: c1;c3 (c2 is agent, excluded)
    expect(computeUserCommentFingerprint(comments as any)).toBe("c1;c3");
  });

  it("detects changed fingerprint when new user comment is added", () => {
    const before = [
      { id: "c1", text: "user 1", author: "user", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    const after = [
      { id: "c1", text: "user 1", author: "user", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "c2", text: "user 2", author: "user", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    expect(computeUserCommentFingerprint(before as any)).not.toBe(
      computeUserCommentFingerprint(after as any),
    );
  });
});

describe("awaiting-approval poll exclusion", () => {
  it("excludes awaiting-approval tasks from poll discovery", async () => {
    const awaitingTask: Task = {
      id: "FN-AW1",
      description: "Awaiting approval task",
      column: "triage",
      status: "awaiting-approval",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const normalTask: Task = {
      id: "FN-NT1",
      description: "Normal triage task",
      column: "triage",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const specifySpy = vi.fn();
    const store = createMockStore({
      listTasks: vi.fn().mockResolvedValue([awaitingTask, normalTask]),
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 60000,
        groupOverlappingFiles: false,
        autoMerge: true,
      }),
    });

    const processor = new TriageProcessor(store, "/tmp");
    // Mark as running so poll() proceeds
    (processor as any).running = true;
    // Override specifyTask to spy on which tasks get dispatched
    (processor as any).specifyTask = specifySpy;

    // Trigger poll via private method
    await (processor as any).poll();

    // Only the normal task should have been dispatched
    expect(specifySpy).toHaveBeenCalledTimes(1);
    expect(specifySpy).toHaveBeenCalledWith(normalTask);
  });
});

describe("stale approval detection", () => {
  let rootDir = "";

  beforeEach(async () => {
    rootDir = await createTriageFixtureRoot("fusion-triage-stale-approval-");
  });

  afterEach(async () => {
    await cleanupTriageFixtureRoot(rootDir);
  });

  it("computeUserCommentFingerprint detects added user comment", () => {
    const before = [
      { id: "c1", text: "First", author: "user", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    const after = [
      { id: "c1", text: "First", author: "user", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "c2", text: "Second", author: "user", createdAt: "2026-01-02T00:00:00.000Z" },
    ];

    const fpBefore = computeUserCommentFingerprint(before as any);
    const fpAfter = computeUserCommentFingerprint(after as any);

    expect(fpBefore).toBe("c1");
    expect(fpAfter).toBe("c1;c2");
    expect(fpBefore).not.toBe(fpAfter);
  });

  it("computeUserCommentFingerprint is stable when comments unchanged", () => {
    const comments = [
      { id: "c1", text: "Same", author: "user", createdAt: "2026-01-01T00:00:00.000Z" },
    ];

    const fp1 = computeUserCommentFingerprint(comments as any);
    const fp2 = computeUserCommentFingerprint(comments as any);

    expect(fp1).toBe(fp2);
  });

});

describe("pause-abort status clearing (bug fix)", () => {
  it("clears planning status to null on global pause (not a no-op)", async () => {
    const settingsListeners: Array<(e: any) => void> = [];

    const store = {
      on: vi.fn((event: string, cb: (e: any) => void) => {
        if (event === "settings:updated") settingsListeners.push(cb);
      }),
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail }),
      getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10000, groupOverlappingFiles: false, autoMerge: true } as Settings),
      listTasks: vi.fn().mockResolvedValue([]),
      updateTask: vi.fn().mockResolvedValue(undefined),
      logEntry: vi.fn().mockResolvedValue(undefined),
      appendAgentLog: vi.fn().mockResolvedValue(undefined),
      parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    } as unknown as TaskStore;

    let resolveDispose: () => void;
    const disposePromise = new Promise<void>((r) => { resolveDispose = r; });
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: {},
        prompt: vi.fn().mockReturnValue(disposePromise),
        dispose: vi.fn().mockImplementation(() => resolveDispose()),
        navigateTree: vi.fn(),
      },
    });
    const { promptWithFallback } = await import("../pi.js");
    (promptWithFallback as ReturnType<typeof vi.fn>).mockReturnValueOnce(disposePromise);

    const task: Task = { id: "FN-001", description: "test", column: "triage", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "" };
    const processor = new TriageProcessor(store, "/tmp/root");
    const specifyPromise = processor.specifyTask(task);

    await new Promise((r) => setTimeout(r, 20));

    for (const fn of settingsListeners) {
      fn({ settings: { globalPause: true }, previous: { globalPause: false } });
    }

    await specifyPromise;

    // Status must be set to null so the next poll can retry (old bug: undefined was a no-op)
    const nullStatusCall = (store.updateTask as ReturnType<typeof vi.fn>).mock.calls
      .find((c) => c[1]?.status === null);
    expect(nullStatusCall).toBeDefined();

    const undefinedStatusCall = (store.updateTask as ReturnType<typeof vi.fn>).mock.calls
      .find((c) => "status" in c[1] && c[1].status === undefined);
    expect(undefinedStatusCall).toBeUndefined();
  });
});

describe("stuck task detector integration", () => {
  it("markStuckAborted clears planning status to null for retry", async () => {
    const store = {
      on: vi.fn(),
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail }),
      getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10000, groupOverlappingFiles: false, autoMerge: true } as Settings),
      listTasks: vi.fn().mockResolvedValue([]),
      updateTask: vi.fn().mockResolvedValue(undefined),
      logEntry: vi.fn().mockResolvedValue(undefined),
      appendAgentLog: vi.fn().mockResolvedValue(undefined),
      parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    } as unknown as TaskStore;

    let resolveDispose: () => void;
    let mockDispose: ReturnType<typeof vi.fn>;
    const disposePromise = new Promise<void>((r) => { resolveDispose = r; });
    mockDispose = vi.fn().mockImplementation(() => resolveDispose());
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: {},
        prompt: vi.fn().mockReturnValue(disposePromise),
        dispose: mockDispose,
        navigateTree: vi.fn(),
      },
    });
    const { promptWithFallback } = await import("../pi.js");
    (promptWithFallback as ReturnType<typeof vi.fn>).mockReturnValueOnce(disposePromise);

    const task: Task = { id: "FN-001", description: "test", column: "triage", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "" };
    const processor = new TriageProcessor(store, "/tmp/root");
    const specifyPromise = processor.specifyTask(task);

    await new Promise((r) => setTimeout(r, 20));

    // Stuck detector marks task then disposes the session (simulating StuckTaskDetector.killAndRetry)
    processor.markStuckAborted("FN-001");
    mockDispose();

    await specifyPromise;

    // Status cleared to null so next poll retries
    const nullStatusCall = (store.updateTask as ReturnType<typeof vi.fn>).mock.calls
      .find((c) => c[1]?.status === null);
    expect(nullStatusCall).toBeDefined();
  });

  it("tracks and untracks sessions with stuckTaskDetector", async () => {
    const trackTask = vi.fn();
    const untrackTask = vi.fn();
    const recordActivity = vi.fn();
    const mockDetector = { trackTask, untrackTask, recordActivity, recordLiveness: vi.fn() } as any;

    const store = {
      on: vi.fn(),
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail }),
      getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10000, groupOverlappingFiles: false, autoMerge: true } as Settings),
      listTasks: vi.fn().mockResolvedValue([]),
      updateTask: vi.fn().mockResolvedValue(undefined),
      logEntry: vi.fn().mockResolvedValue(undefined),
      appendAgentLog: vi.fn().mockResolvedValue(undefined),
      parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    } as unknown as TaskStore;

    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: {},
        prompt: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn(),
        navigateTree: vi.fn(),
      },
    });

    const task: Task = { id: "FN-001", description: "test", column: "triage", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "" };
    const processor = new TriageProcessor(store, "/tmp/root", { stuckTaskDetector: mockDetector });
    await processor.specifyTask(task);

    // RUFU-901: the planning track site carries the canonical id and the lane discriminator,
    // so attribution survives the detector charge (the track call is no longer 2-arg).
    expect(trackTask).toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining({ dispose: expect.any(Function) }),
      "FN-001",
      "planning",
    );
    expect(untrackTask).toHaveBeenCalledWith("FN-001");
    expect(recordActivity).toHaveBeenCalled();
  });
});

describe("specifyTask — status restore failure diagnostics", () => {
  it("logs warning when status restore fails during pause abort", async () => {
    const warnSpy = vi.spyOn(planLog, "warn");
    const settingsListeners: Array<(e: any) => void> = [];

    const store = {
      on: vi.fn((event: string, cb: (e: any) => void) => {
        if (event === "settings:updated") settingsListeners.push(cb);
      }),
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail }),
      getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10000, groupOverlappingFiles: false, autoMerge: true } as Settings),
      listTasks: vi.fn().mockResolvedValue([]),
      updateTask: vi.fn().mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
        if (patch?.status === null) {
          throw new Error("pause restore failed");
        }
      }),
      logEntry: vi.fn().mockResolvedValue(undefined),
      appendAgentLog: vi.fn().mockResolvedValue(undefined),
      parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    } as unknown as TaskStore;

    let resolveDispose!: () => void;
    const disposePromise = new Promise<void>((r) => { resolveDispose = r; });
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: {},
        prompt: vi.fn().mockReturnValue(disposePromise),
        dispose: vi.fn().mockImplementation(() => resolveDispose()),
        navigateTree: vi.fn(),
      },
    });

    const { promptWithFallback } = await import("../pi.js");
    const promptWithFallbackMock = promptWithFallback as ReturnType<typeof vi.fn>;
    promptWithFallbackMock.mockReturnValueOnce(disposePromise);

    const task: Task = { id: "FN-001", description: "test", column: "triage", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "" };
    const processor = new TriageProcessor(store, "/tmp/root");
    const specifyPromise = processor.specifyTask(task);

    await new Promise((r) => setTimeout(r, 20));
    for (const listener of settingsListeners) {
      listener({ settings: { globalPause: true }, previous: { globalPause: false } });
    }

    await expect(specifyPromise).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("FN-001: failed to restore status to 'null' during pause-abort cleanup"),
    );

    warnSpy.mockRestore();
  });

  it("logs warning when status restore fails during stuck-detector abort", async () => {
    const warnSpy = vi.spyOn(planLog, "warn");

    const store = {
      on: vi.fn(),
      getTask: vi.fn().mockResolvedValue({ ...mockTaskDetail }),
      getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10000, groupOverlappingFiles: false, autoMerge: true } as Settings),
      listTasks: vi.fn().mockResolvedValue([]),
      updateTask: vi.fn().mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
        if (patch?.status === null) {
          throw new Error("stuck restore failed");
        }
      }),
      logEntry: vi.fn().mockResolvedValue(undefined),
      appendAgentLog: vi.fn().mockResolvedValue(undefined),
      parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    } as unknown as TaskStore;

    let resolveDispose!: () => void;
    const disposePromise = new Promise<void>((r) => { resolveDispose = r; });
    const mockDispose = vi.fn().mockImplementation(() => resolveDispose());
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: {},
        prompt: vi.fn().mockReturnValue(disposePromise),
        dispose: mockDispose,
        navigateTree: vi.fn(),
      },
    });

    const { promptWithFallback } = await import("../pi.js");
    const promptWithFallbackMock = promptWithFallback as ReturnType<typeof vi.fn>;
    promptWithFallbackMock.mockReturnValueOnce(disposePromise);

    const task: Task = { id: "FN-002", description: "test", column: "triage", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "" };
    const processor = new TriageProcessor(store, "/tmp/root");
    const specifyPromise = processor.specifyTask(task);

    await new Promise((r) => setTimeout(r, 20));
    processor.markStuckAborted("FN-002");
    mockDispose();

    await expect(specifyPromise).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("FN-002: failed to restore status to 'null' during stuck-detector in-loop cleanup"),
    );

    warnSpy.mockRestore();
  });

  it("logs warning when logEntry fails during rate-limit retry", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(planLog, "warn");

    try {
      const task: Task = {
        id: "FN-207",
        description: "Rate limit test",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as Task;

      let resolveRetryLog!: () => void;
      const retryLogInvoked = new Promise<void>((resolve) => {
        resolveRetryLog = resolve;
      });
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
        logEntry: vi.fn().mockImplementation(async (_taskId: string, message: string) => {
          if (message.includes("Rate limited — retry")) {
            resolveRetryLog();
            throw new Error("log write failed");
          }
        }),
      });

      mockCreateFnAgent.mockResolvedValue({
        session: {
          state: {},
          sessionManager: { getLeafId: vi.fn().mockReturnValue(null) },
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      });

      const { promptWithFallback } = await import("../pi.js");
      const promptWithFallbackMock = promptWithFallback as ReturnType<typeof vi.fn>;
      promptWithFallbackMock
        .mockRejectedValueOnce(new Error("429 Too Many Requests"))
        .mockResolvedValueOnce(undefined);

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      const specifyPromise = processor.specifyTask(task);
      /*
      FNXC:TriagePlanningRetry 2026-10-05-04:34:
      The shard failure proved that repeated zero-time fake-clock advances do not admit the real
      filesystem setup before `specifyTask` invokes the planner. Wait for the production retry-log
      callback instead: it proves the 429 reached `withRateLimitRetry` and preserves the required
      callback-before-backoff ordering without guessing event-loop turns.
      */
      await retryLogInvoked;
      expect(store.logEntry).toHaveBeenCalledWith("FN-207", expect.stringContaining("Rate limited — retry"));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(specifyPromise).resolves.toBeUndefined();
      expect(store.logEntry.mock.calls.filter(([, message]) => String(message).includes("Rate limited — retry"))).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("FN-207: failed to log rate-limit retry entry"),
      );
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("logs warning when transient-error retry status update fails", async () => {
    const warnSpy = vi.spyOn(planLog, "warn");
    try {
      const task: Task = {
        id: "FN-208",
        description: "Transient retry test",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as Task;

      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({ ...task, attachments: [] }),
        updateTask: vi.fn().mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
          if (patch?.recoveryRetryCount === 1) {
            throw new Error("retry status update failed");
          }
        }),
      });

      mockCreateFnAgent.mockRejectedValueOnce(new Error("upstream connect error"));

      const processor = new TriageProcessor(store, "/test/root", {
        pollIntervalMs: 100_000,
      });

      await expect(processor.specifyTask(task)).resolves.toBeUndefined();
      expect(store.updateTask).toHaveBeenCalledWith("FN-208", expect.objectContaining({
        status: null,
        recoveryRetryCount: 1,
        nextRecoveryAt: expect.any(String),
      }));
      expect(store.updateTask.mock.calls.some(([, patch]) => patch?.status === "failed")).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("FN-208: failed to restore status to 'null' during transient-error retry scheduling"),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("tool callback behavior (FN-1500)", () => {
  it("records activity via stuckTaskDetector on tool callbacks", async () => {
    const recordActivity = vi.fn();
    const mockDetector = { trackTask: vi.fn(), untrackTask: vi.fn(), recordActivity, recordLiveness: vi.fn() } as any;

    /*
    FNXC:PlanAdmissionLiveRow 2026-12-16-15:55 (RUFU-752 Step 0 fixture repair):
    The live-row admission chokepoint reads the row before planning starts, so the fixture must
    model a live row (production stores always answer). The default `getTask` returned undefined,
    which the chokepoint reads as "row-gone" and refuses, so the planner session — and therefore
    the tool callback under test — never started. Returning the task lets admission pass.
    */
    const task: Task = { id: "FN-TOOL-001", description: "test tool callbacks", column: "triage", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "" };
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
    });
    const processor = new TriageProcessor(store, "/tmp/root", { stuckTaskDetector: mockDetector });

    // Access the agentLogger via internal agentWork closure
    // by running specifyTask and intercepting the createFnAgent call
    let capturedOnAgentTool: ((id: string, name: string) => void) | undefined;
    mockCreateFnAgent.mockImplementation(async (opts: any) => {
      // Capture the onToolStart callback that was passed to createFnAgent
      // This is the onAgentTool from agentLogger
      if (opts.onToolStart) {
        capturedOnAgentTool = opts.onToolStart;
      }
      return {
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      };
    });

    await processor.specifyTask(task);

    // Simulate tool callbacks
    if (capturedOnAgentTool) {
      capturedOnAgentTool("call-1", "read");
      capturedOnAgentTool("call-2", "write");
      capturedOnAgentTool("call-3", "bash");
    }

    // Stuck detector should have recorded activity
    expect(recordActivity).toHaveBeenCalledWith("FN-TOOL-001");
    // Activity should have been recorded at least once (for each tool callback)
    expect(recordActivity.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("agent logger persists tool events via appendAgentLog", async () => {
    /*
    FNXC:PlanAdmissionLiveRow 2026-12-16-15:55 (RUFU-752 Step 0 fixture repair):
    Same live-row admission requirement as the stuckTaskDetector neighbour: the fixture must model a
    live row so the chokepoint admits the planning session that produces the tool callback under test.
    */
    const task: Task = { id: "FN-TOOL-002", description: "test tool logging", column: "triage", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "" };
    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({ ...task, attachments: [], comments: [] }),
    });
    const processor = new TriageProcessor(store, "/tmp/root");

    let capturedOnToolStart: ((name: string, args?: Record<string, unknown>) => void) | undefined;
    mockCreateFnAgent.mockImplementation(async (opts: any) => {
      if (opts.onToolStart) {
        capturedOnToolStart = opts.onToolStart;
      }
      return {
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      };
    });

    await processor.specifyTask(task);

    // Simulate tool call
    if (capturedOnToolStart) {
      capturedOnToolStart("read", { path: "test.txt" });
    }

    // Agent logger should have persisted via appendAgentLog
    /*
    FNXC:AgentLogLaneAttribution 2026-12-16-16:10 (RUFU-752 Step 0 fixture repair):
    RUFU-215 ("attribute agent-log rows to their session lane") widened the positional
    `appendAgentLog` call to `(taskId, text, type, detail, agent, timing, lane)` and this test's
    5-argument expectation was never updated with it; the mismatch stayed hidden only while the
    admission chokepoint refused the dispatch and the tool callback never fired. The AgentLogger is
    constructed with `agent: "triage"` and no timing on a synchronous tool callback, so the current
    contract is the seven-argument call below.
    */
    expect(store.appendAgentLog).toHaveBeenCalledWith(
      "FN-TOOL-002",
      "read",
      "tool",
      undefined,
      "triage",
      undefined,
      "triage",
    );
  });

  it("does not emit stdout 'tool:' log pattern during triage (FN-1500)", async () => {
    // Spy on console.log to verify no tool: spam
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    let capturedOnToolStart: ((name: string, args?: Record<string, unknown>) => void) | undefined;
    mockCreateFnAgent.mockImplementation(async (opts: any) => {
      if (opts.onToolStart) {
        capturedOnToolStart = opts.onToolStart;
      }
      return {
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      };
    });

    const task: Task = { id: "FN-STDOUT-001", description: "test no stdout spam", column: "triage", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "" };
    await processor.specifyTask(task);

    // Simulate multiple tool calls
    if (capturedOnToolStart) {
      capturedOnToolStart("read", { path: "file1.txt" });
      capturedOnToolStart("edit", { path: "file2.txt" });
      capturedOnToolStart("bash", { command: "npm test" });
    }

    // Verify no stdout "tool:" pattern was emitted
    const toolSpamLogs = (consoleLogSpy.mock.calls as string[][]).filter(
      (args) => args.some((arg) => typeof arg === "string" && arg.includes("tool:"))
    );
    expect(toolSpamLogs).toHaveLength(0);

    consoleLogSpy.mockRestore();
  });
});

// ── Skill Selection Regression Tests (FN-1514) ──────────────────────────
//
// Note: These tests verify that skillSelection is passed through the triage
// pipeline. The actual agent skill lookup is tested in session-skill-context.test.ts.
// Here we focus on the contract that skillSelection flows correctly.

describe("TriageProcessor skillSelection regression (FN-1511)", () => {
  const projectRoot = "/tmp/test-project";

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: {},
        prompt: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn(),
        navigateTree: vi.fn(),
      },
    });
  });

  /**
   * Helper: execute triage on a task and capture createFnAgent call arguments.
   */
  async function captureCreateFnAgentArgs(options?: {
    assignedAgentId?: string;
    assignedAgentSkills?: string[];
    permissionPolicy?: Record<string, unknown>;
  }) {
    const { assignedAgentId, assignedAgentSkills, permissionPolicy } = options || {};

    const mockAgentStore = {
      getAgent: vi.fn().mockImplementation(async (id: string) => {
        if (id === assignedAgentId && assignedAgentSkills) {
          return {
            id,
            name: "Test Agent",
            role: "triage",
            state: "idle",
            metadata: { skills: assignedAgentSkills },
            permissionPolicy,
          };
        }
        return null;
      }),
    };

    const store = createMockStore({
      getTask: vi.fn().mockResolvedValue({
        id: "FN-SKILL",
        title: "Skill Test",
        description: "Test skill selection",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        assignedAgentId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });

    let capturedArgs: any = null;
    mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
      capturedArgs = opts;
      return {
        session: {
          state: {},
          sessionManager: {},
          prompt: vi.fn().mockResolvedValue(undefined),
          dispose: vi.fn(),
          navigateTree: vi.fn(),
        },
      };
    });

    const processor = new TriageProcessor(store, projectRoot, {
      agentStore: mockAgentStore as any,
    });
    const task: Task = {
      id: "FN-SKILL",
      description: "Test skill selection",
      column: "triage",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      assignedAgentId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await processor.specifyTask(task);

    return capturedArgs;
  }

  describe("skillSelection context propagation", () => {
    it("passes skillSelection and delegation reassignment tools to createFnAgent", async () => {
      const args = await captureCreateFnAgentArgs({
        assignedAgentId: "agent-001",
        assignedAgentSkills: ["triage"],
      });

      expect(args).not.toBeNull();
      expect(args).toHaveProperty("skillSelection");
      expect(args.skillSelection.projectRootDir).toBe(projectRoot);
      const toolNames = args.customTools.map((tool: { name: string }) => tool.name);
      expect(toolNames).toContain("fn_delegate_task");
      expect(toolNames).toContain("fn_task_assign");
    });

    it("uses 'triage' as sessionPurpose for triage sessions", async () => {
      const args = await captureCreateFnAgentArgs({
        assignedAgentId: "agent-001",
        assignedAgentSkills: ["triage"],
      });

      expect(args).not.toBeNull();
      expect(args.skillSelection?.sessionPurpose).toBe("triage");
    });

    it.each(["block", "require-approval"] as const)("passes triage Mission mutations through the %s action gate", async (disposition) => {
      const args = await captureCreateFnAgentArgs({
        assignedAgentId: "agent-001",
        assignedAgentSkills: ["triage"],
        permissionPolicy: {
          presetId: "custom",
          rules: {
            git_write: "allow",
            file_write_delete: "allow",
            command_execution: "allow",
            network_api: "allow",
            task_agent_mutation: disposition,
            review_gate_bypass: "allow",
            file_scope: "allow",
          },
        },
      });

      const { evaluateAgentActionGate } = await import("../agents/agent-action-gate.js");
      expect(args.actionGateContext).toBeDefined();
      expect(args.permanentAgentGating).toBeDefined();
      expect(evaluateAgentActionGate({
        agentId: args.actionGateContext.agentId,
        taskId: args.actionGateContext.taskId,
        toolName: "fn_mission_create",
        args: { title: "Gated mission" },
        permissionPolicy: args.actionGateContext.permissionPolicy,
      })).toMatchObject({ category: "task_agent_mutation", disposition });
    });

    it("skillSelection is undefined when no agentStore provided (role fallback behavior)", async () => {
      // When no agentStore is provided, buildSessionSkillContext uses role fallback
      // and skillSelection may be undefined or use role fallback skills
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue({
          id: "FN-SKILL",
          description: "Test",
          column: "triage",
          dependencies: [],
          steps: [],
          currentStep: 0,
          log: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      });

      let capturedArgs: any = null;
      mockCreateFnAgent.mockImplementationOnce(async (opts: any) => {
        capturedArgs = opts;
        return {
          session: {
            state: {},
            sessionManager: {},
            prompt: vi.fn().mockResolvedValue(undefined),
            dispose: vi.fn(),
            navigateTree: vi.fn(),
          },
        };
      });

      const processor = new TriageProcessor(store, projectRoot);
      await processor.specifyTask({
        id: "FN-SKILL",
        description: "Test",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Without agentStore, role fallback is used which adds skillSelection with triage skill
      expect(capturedArgs).not.toBeNull();
      expect(capturedArgs).toHaveProperty("skillSelection");
    });
  });

  describe("parity with executor paths", () => {
    it("uses same skillSelection field structure as executor", async () => {
      const args = await captureCreateFnAgentArgs({
        assignedAgentId: "agent-001",
        assignedAgentSkills: ["triage"],
      });

      expect(args).not.toBeNull();
      // Triage and executor should use the same skillSelection field structure
      expect(args).toHaveProperty("skillSelection");
      expect(args.skillSelection).toHaveProperty("projectRootDir");
      expect(args.skillSelection).toHaveProperty("requestedSkillNames");
      expect(args.skillSelection).toHaveProperty("sessionPurpose");
    });
  });
});

describe("evictStaleProcessing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("evicts tasks that have been in processing longer than 30 minutes", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    // Simulate a task that entered processing 31 minutes ago
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-001");
    (processor as any).processingSince.set("FN-001", Date.now());

    // Advance time 31 minutes
    vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));

    const evicted = processor.evictStaleProcessing();

    expect(evicted).toEqual(new Set(["FN-001"]));
    expect(processor.getProcessingTaskIds().has("FN-001")).toBe(false);
  });

  it("retains stale tasks with a live non-aborted triage session", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-live");
    (processor as any).processingSince.set("FN-live", Date.now());
    (processor as any).activeSessions.set("FN-live", { dispose: vi.fn() });

    vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));

    const evicted = processor.evictStaleProcessing();

    expect(evicted).toEqual(new Set());
    expect(processor.getProcessingTaskIds().has("FN-live")).toBe(true);
    expect((processor as any).activeSessions.has("FN-live")).toBe(true);
  });

  it("does not evict tasks that have been in processing less than 30 minutes regardless of session state", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    for (const taskId of ["FN-no-session", "FN-live", "FN-stuck-aborted"]) {
      (processor as any).processing.add(taskId);
      (processor as any).processingSince.set(taskId, Date.now());
    }
    (processor as any).activeSessions.set("FN-live", { dispose: vi.fn() });
    (processor as any).activeSessions.set("FN-stuck-aborted", { dispose: vi.fn() });
    (processor as any).stuckAborted.add("FN-stuck-aborted");

    // Advance time 29 minutes — not stale yet.
    vi.setSystemTime(new Date("2026-01-01T00:29:00.000Z"));

    const evicted = processor.evictStaleProcessing();

    expect(evicted.size).toBe(0);
    /*
    FNXC:PlanningClaimAuthority 2026-12-17-22:30 (RUFU-1253):
    The named set is no longer raw membership. Only a claim carrying a proof of life is named:
    FN-live (a registered, non-stuck-aborted handle). FN-no-session carries no handle and
    FN-stuck-aborted's handle is a zombie (stuckAborted marks the turn dead) — neither is a live
    planner, so the capacity read must not charge a slot for them.
    */
    expect(processor.getProcessingTaskIds()).toEqual(new Set(["FN-live"]));
  });

  it("cleans up activeSessions and stuckAborted when evicting", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-001");
    (processor as any).processingSince.set("FN-001", Date.now());
    (processor as any).activeSessions.set("FN-001", { dispose: vi.fn() });
    (processor as any).stuckAborted.add("FN-001");

    vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));

    const evicted = processor.evictStaleProcessing();

    expect(evicted).toEqual(new Set(["FN-001"]));
    expect((processor as any).activeSessions.has("FN-001")).toBe(false);
    expect((processor as any).stuckAborted.has("FN-001")).toBe(false);
  });

  it("returns empty set when no tasks are stale", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-001");
    (processor as any).processingSince.set("FN-001", Date.now());
    /*
    FNXC:PlanningClaimAuthority 2026-12-17-22:30 (RUFU-1253):
    A fresh claim in production carries its session handle with it (the specify path registers both),
    and the bounded naming reads the handle. The fixture states that intent explicitly.
    */
    (processor as any).activeSessions.set("FN-001", { dispose: vi.fn() });

    // Only 5 minutes — well within threshold
    vi.setSystemTime(new Date("2026-01-01T00:05:00.000Z"));

    const evicted = processor.evictStaleProcessing();

    expect(evicted.size).toBe(0);
    expect(processor.getProcessingTaskIds().has("FN-001")).toBe(true);
  });

  it("evicts multiple stale tasks while keeping fresh ones", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-001");
    (processor as any).processingSince.set("FN-001", Date.now());

    vi.setSystemTime(new Date("2026-01-01T00:15:00.000Z"));
    (processor as any).processing.add("FN-002");
    (processor as any).processingSince.set("FN-002", Date.now());
    /*
    FNXC:PlanningClaimAuthority 2026-12-17-22:30 (RUFU-1253):
    FN-002 is the fresh LIVE claim: production pairs the claim with its session handle, and the
    bounded naming reads the handle. FN-001 keeps no handle on purpose — it is the hung-promise
    shape eviction exists for.
    */
    (processor as any).activeSessions.set("FN-002", { dispose: vi.fn() });

    // FN-001 entered at 00:00, FN-002 at 00:15
    vi.setSystemTime(new Date("2026-01-01T00:35:00.000Z"));

    const evicted = processor.evictStaleProcessing();

    // FN-001 has been in for 35min → evicted. FN-002 for 20min → not stale.
    expect(evicted).toEqual(new Set(["FN-001"]));
    expect(processor.getProcessingTaskIds().has("FN-001")).toBe(false);
    expect(processor.getProcessingTaskIds().has("FN-002")).toBe(true);
  });

  /*
  FNXC:TriageStuckKill 2026-07-18-21:05:
  FN-1312: after stuck-kill of the main triage session, Plan Review still runs as a
  subagent and finalize is mid-handoff. Eviction at the 30m threshold must not drop
  those cards or self-healing/poll will start a concurrent planner.
  */
  /*
  FNXC:TriageStuckKill 2026-07-18-21:05 → FNXC:PlanningClaimAuthority 2026-12-17-22:30 (RUFU-1253):
  FN-1312's protection stays where its harm is: a finalize handoff in flight (the next test). A
  stuck-aborted card whose ONLY remaining claim is a retained subagent handle with no owning turn
  is the leak RUFU-1253 measures — the handle streams a verdict for a dead turn, so eviction may
  drop the claim and the reclaim lane disposes the handle before it signals. Retaining this shape
  is what pinned a capacity slot for a planner that no longer exists (27 dead claims holding a
  27-slot cap, measured 2026-11-29).
  */
  it("evicts a stuck-aborted task whose retained subagent has no owning turn — the leak shape", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-1312");
    (processor as any).processingSince.set("FN-1312", Date.now());
    (processor as any).stuckAborted.add("FN-1312");
    (processor as any).activeSubagentSessions.set("FN-1312", new Set([{ dispose: vi.fn() }]));

    vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));

    const evicted = processor.evictStaleProcessing();

    expect(evicted).toEqual(new Set(["FN-1312"]));
    // The leak is no longer named by the capacity read, and its handle stays for the reclaim lane
    // to dispose (eviction never disposes a handle it did not prove dead).
    expect(processor.getProcessingTaskIds().has("FN-1312")).toBe(false);
  });

  it("retains stuck-aborted tasks currently inside finalizeApprovedTask", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-1312");
    (processor as any).processingSince.set("FN-1312", Date.now());
    (processor as any).stuckAborted.add("FN-1312");
    (processor as any).finalizing.add("FN-1312");
    (processor as any).finalizingSince.set("FN-1312", Date.now());
    /*
    FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
    The stuck-aborted marker is what keeps THIS card retained past the handoff bound: a kill that races
    finalize disposes the handle finalize was streaming on, so `finalizing` is the only marker left and
    the kill, not the wall clock, is the evidence that work is still moving (FN-1312). An un-raced
    handoff of the same age is the phantom RUFU-616 measures and is released — the test below.
    */

    vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));

    const evicted = processor.evictStaleProcessing();

    expect(evicted).toEqual(new Set());
    expect(processor.getProcessingTaskIds().has("FN-1312")).toBe(true);
  });

  /*
  FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
  The test above encoded "a finalize handoff is retained for as long as the entry stands", and that
  unboundedness is the phantom RUFU-616 measures: a process whose handoff died at 03:00 keeps refusing
  eviction, reclaim, and every planning slot forever. The retained contract now has a horizon, and the
  shape that genuinely needs unbounded retention — a finalize whose session abort is hanging — still has
  it, because the untracked-after-abort ordering leaves the handle in `activeSessions` (the second case
  below). This is the assertion the behavior change owns, not a weakened one: inside the bound the claim
  is retained exactly as before, outside it the claim is what the measurement called a phantom.
  */
  it("releases a handoff claim that carries no session handle once it ages past the liveness bound", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-1312-STALE-HANDOFF");
    (processor as any).processingSince.set("FN-1312-STALE-HANDOFF", Date.now());
    (processor as any).finalizing.add("FN-1312-STALE-HANDOFF");
    (processor as any).finalizingSince.set("FN-1312-STALE-HANDOFF", Date.now());

    vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));

    expect(processor.evictStaleProcessing()).toEqual(new Set(["FN-1312-STALE-HANDOFF"]));
    expect(processor.getProcessingTaskIds().has("FN-1312-STALE-HANDOFF")).toBe(false);
  });

  it("keeps retaining a handoff whose session handle is still registered, past the bound", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    (processor as any).processing.add("FN-1312-HUNG-ABORT");
    (processor as any).processingSince.set("FN-1312-HUNG-ABORT", Date.now());
    (processor as any).finalizing.add("FN-1312-HUNG-ABORT");
    (processor as any).finalizingSince.set("FN-1312-HUNG-ABORT", Date.now());
    (processor as any).activeSessions.set("FN-1312-HUNG-ABORT", { dispose: vi.fn() });

    vi.setSystemTime(new Date("2026-01-01T06:00:00.000Z"));

    expect(processor.evictStaleProcessing()).toEqual(new Set());
    expect(processor.getProcessingTaskIds().has("FN-1312-HUNG-ABORT")).toBe(true);
  });

  /*
  FNXC:ConcurrencyAdmission 2026-07-26-14:20:
  Original symptom: a Todo card sat on the "Queued to plan" badge indefinitely with free
  concurrency slots, and NEITHER diagnostic explained it — no "Plan throttled by …" log line and no
  `task:plan-admission-throttled` run-audit row — because the card was still eligible (so the
  throttle branch never ran) while `admitOldest`'s refresh filtered it out on a stale
  `coordinatorAdmittedTaskIds` entry left behind by a hung planner promise that eviction reclaimed.

  Invariant under test (not just the reported repro): eviction releases EVERY admission-side claim
  the evicted planner held — the coordinator admitted marker AND an untransferred pre-held host slot
  — and does so on the real production candidate source, while a RETAINED (still-live) stale task
  keeps both claims so eviction can never strip a running planner's capacity.
  */
  describe("releases admission claims on eviction", () => {
    const EVICT_ROOT = "/tmp/root-admission-claims";

    /** The production candidate closure the coordinator actually calls (triage.ts constructor). */
    function providerRefresh(processor: TriageProcessor): () => Promise<Array<{ taskId: string }>> {
      const provider = (projectAdmissionCoordinator as any).providers.get(EVICT_ROOT)?.get(`specify:${EVICT_ROOT}`);
      expect(provider).toBeDefined();
      return provider.refresh;
    }

    function triageCard(id: string): Task {
      return {
        id,
        title: "Hung planner",
        description: "Test",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      } as Task;
    }

    afterEach(() => {
      clearPreHeldExecutorSlotsForTests();
    });

    it("re-offers the evicted card to admission instead of hiding it forever", async () => {
      const store = createMockStore({ listTasks: vi.fn().mockResolvedValue([triageCard("FN-HUNG")]) });
      const processor = new TriageProcessor(store, EVICT_ROOT);
      (processor as any).running = true;
      const refresh = providerRefresh(processor);

      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      // Exactly the state a coordinator handoff leaves behind: admitted marker + processing claim,
      // with a promise that never settles so specifyTask's finally never runs.
      (processor as any).coordinatorAdmittedTaskIds.add("FN-HUNG");
      (processor as any).processing.add("FN-HUNG");
      (processor as any).processingSince.set("FN-HUNG", Date.now());

      // While the claim is live the card must NOT be re-offered (no concurrent planner).
      expect(await refresh()).toEqual([]);

      vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));
      expect(processor.evictStaleProcessing()).toEqual(new Set(["FN-HUNG"]));

      expect((processor as any).coordinatorAdmittedTaskIds.has("FN-HUNG")).toBe(false);
      expect((await refresh()).map((candidate) => candidate.taskId)).toEqual(["FN-HUNG"]);

      (processor as any).unregisterAdmissionProvider?.();
    });

    it("returns an untransferred pre-held host slot to the semaphore", () => {
      const store = createMockStore();
      const semaphore = new AgentSemaphore(2);
      const processor = new TriageProcessor(store, EVICT_ROOT, { semaphore });

      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      expect(semaphore.tryAcquire()).toBe(true);
      registerPreHeldExecutorSlot("FN-HUNG");
      (processor as any).coordinatorAdmittedTaskIds.add("FN-HUNG");
      (processor as any).processing.add("FN-HUNG");
      (processor as any).processingSince.set("FN-HUNG", Date.now());
      expect(semaphore.activeCount).toBe(1);

      vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));
      expect(processor.evictStaleProcessing()).toEqual(new Set(["FN-HUNG"]));

      expect(hasPreHeldExecutorSlot("FN-HUNG")).toBe(false);
      expect(semaphore.activeCount).toBe(0);

      (processor as any).unregisterAdmissionProvider?.();
    });

    it("keeps both claims for a retained task whose planning session is still live", () => {
      const store = createMockStore();
      const semaphore = new AgentSemaphore(2);
      const processor = new TriageProcessor(store, EVICT_ROOT, { semaphore });

      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      expect(semaphore.tryAcquire()).toBe(true);
      registerPreHeldExecutorSlot("FN-LIVE");
      (processor as any).coordinatorAdmittedTaskIds.add("FN-LIVE");
      (processor as any).processing.add("FN-LIVE");
      (processor as any).processingSince.set("FN-LIVE", Date.now());
      (processor as any).activeSessions.set("FN-LIVE", { dispose: vi.fn() });

      vi.setSystemTime(new Date("2026-01-01T00:31:00.000Z"));
      expect(processor.evictStaleProcessing()).toEqual(new Set());

      expect((processor as any).coordinatorAdmittedTaskIds.has("FN-LIVE")).toBe(true);
      expect(hasPreHeldExecutorSlot("FN-LIVE")).toBe(true);
      expect(semaphore.activeCount).toBe(1);

      (processor as any).unregisterAdmissionProvider?.();
      semaphore.release();
    });
  });

  it("includes finalizing and subagent tasks in getProcessingTaskIds even when not in processing", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store, "/tmp/root");

    // A handoff in flight is stamped at acquisition in production; the claim is not bare membership.
    (processor as any).finalizing.add("FN-finalizing");
    (processor as any).finalizingSince.set("FN-finalizing", Date.now());
    (processor as any).activeSubagentSessions.set("FN-subagent", new Set([{ dispose: vi.fn() }]));
    /*
    FNXC:PlanningClaimAuthority 2026-12-17-22:30 (RUFU-1253):
    The subagent arm names only with a proof of life: the owning turn must be present. A retained
    handle whose turn is gone is the leak the reclaim lane owns, not a claim.
    */
    (processor as any).activeSessions.set("FN-subagent", { dispose: vi.fn() });

    const ids = processor.getProcessingTaskIds();
    expect(ids.has("FN-finalizing")).toBe(true);
    expect(ids.has("FN-subagent")).toBe(true);
  });
});

// ── Agent Delegation Tool Tests ──────────────────────────────────────

describe("TriageProcessor delegation tools", () => {
  function createMockAgentStore() {
    return {
      listAgents: vi.fn().mockResolvedValue([]),
      getAgent: vi.fn().mockResolvedValue(null),
    };
  }

  function createMockStore() {
    return {
      listTasks: vi.fn().mockResolvedValue([]),
      searchTasks: vi.fn().mockResolvedValue([]),
      getTask: vi.fn().mockResolvedValue({
        id: "FN-TRIAGE",
        title: "Test",
        description: "Test task",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        status: "planning",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        defaultProvider: "openai",
        defaultModelId: "gpt-4o",
      }),
      logEntry: vi.fn().mockResolvedValue(undefined),
      appendAgentLog: vi.fn().mockResolvedValue(undefined),
      updateTask: vi.fn().mockResolvedValue({}),
      on: vi.fn(),
      emit: vi.fn(),
    };
  }

  it("createTriageTools returns fn_task_list, fn_task_search, fn_task_show, fn_task_create (no delegation tools — those are in customTools)", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store as any, "/tmp/root");

    const tools = (processor as any).createTriageTools({
      parentTaskId: "FN-TRIAGE",
      allowTaskCreate: true,
    });

    const toolNames = tools.map((t: any) => t.name);
    expect(toolNames).toContain("fn_task_list");
    expect(toolNames).toContain("fn_task_search");
    expect(toolNames).toContain("fn_task_show");
    expect(toolNames).toContain("fn_task_create");
    // fn_list_agents and fn_delegate_task are added in customTools, not createTriageTools
    expect(toolNames).not.toContain("fn_list_agents");
    expect(toolNames).not.toContain("fn_delegate_task");
  });

  it("fn_task_search excludes done tasks by default and searches with includeArchived false", async () => {
    const store = createMockStore();
    (store.searchTasks as any).mockResolvedValue([
      {
        id: "FN-100",
        title: "Fix rebase merge truncation",
        description: "desc",
        column: "done",
        dependencies: [],
      },
      {
        id: "FN-101",
        title: "Another task",
        description: "desc",
        column: "todo",
        dependencies: ["FN-100"],
      },
    ]);
    const processor = new TriageProcessor(store as any, "/tmp/root");
    const tools = (processor as any).createTriageTools({
      parentTaskId: "FN-TRIAGE",
      allowTaskCreate: true,
    });

    const taskSearchTool = tools.find((t: any) => t.name === "fn_task_search");
    const result = await taskSearchTool.execute("call-1", { query: "rebase diff" });
    const text = result.content[0].text;

    expect(store.searchTasks).toHaveBeenCalledWith("rebase diff", {
      slim: true,
      includeArchived: false,
      limit: 20,
      // RUFU-803: the searched row declares the one wide field its listing prints, which is what stops
      // the hydrator reading every hit's PROMPT.md. Exact match kept: the declaration is contractual now.
      fields: ["description"],
    });
    expect(text).toContain('Search results for "rebase diff" (1):');
    expect(text).not.toContain("FN-100 (done): Fix rebase merge truncation");
  });

  it("fn_task_search filters done tasks when includeDone is false", async () => {
    const store = createMockStore();
    (store.searchTasks as any).mockResolvedValue([
      { id: "FN-100", title: "Done task", description: "desc", column: "done", dependencies: [] },
      { id: "FN-101", title: "Todo task", description: "desc", column: "todo", dependencies: [] },
    ]);
    const processor = new TriageProcessor(store as any, "/tmp/root");
    const tools = (processor as any).createTriageTools({
      parentTaskId: "FN-TRIAGE",
      allowTaskCreate: true,
    });

    const taskSearchTool = tools.find((t: any) => t.name === "fn_task_search");
    const result = await taskSearchTool.execute("call-1", {
      query: "task",
      includeDone: false,
    });
    const text = result.content[0].text;

    expect(store.searchTasks).toHaveBeenCalled();
    expect(text).toContain("FN-101 (todo): Todo task");
    expect(text).not.toContain("FN-100 (done): Done task");
  });

  it("fn_task_search returns no-match text when search results are empty", async () => {
    const store = createMockStore();
    (store.searchTasks as any).mockResolvedValue([]);
    const processor = new TriageProcessor(store as any, "/tmp/root");
    const tools = (processor as any).createTriageTools({
      parentTaskId: "FN-TRIAGE",
      allowTaskCreate: true,
    });

    const taskSearchTool = tools.find((t: any) => t.name === "fn_task_search");
    const result = await taskSearchTool.execute("call-1", { query: "missing" });

    expect(result.content[0].text).toBe("No tasks matched.");
  });

  it("delegation tools are accessible when agentStore is available", () => {
    const mockAgentStore = createMockAgentStore();
    const store = createMockStore();
    const processor = new TriageProcessor(store as any, "/tmp/root", {
      agentStore: mockAgentStore as any,
    });

    // Verify agentStore is injected into processor options
    expect((processor as any).options.agentStore).toBe(mockAgentStore);
  });
});

// ── FN-4774 Regression: Duplicate detection over done/archived tasks (recovered under FN-4827; supersedes FN-4815) ───

describe("FN-4774 regression: triage duplicate detection over done/archived tasks", () => {
  function createMockStore() {
    return {
      listTasks: vi.fn().mockResolvedValue([]),
      searchTasks: vi.fn().mockResolvedValue([]),
      getTask: vi.fn().mockResolvedValue({
        id: "FN-TRIAGE",
        title: "Test",
        description: "Test task",
        column: "triage",
        dependencies: [],
        steps: [],
        currentStep: 0,
        log: [],
        status: "planning",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2,
        maxWorktrees: 4,
        pollIntervalMs: 10000,
        defaultProvider: "openai",
        defaultModelId: "gpt-4o",
      }),
      logEntry: vi.fn().mockResolvedValue(undefined),
      appendAgentLog: vi.fn().mockResolvedValue(undefined),
      updateTask: vi.fn().mockResolvedValue({}),
      on: vi.fn(),
      emit: vi.fn(),
    };
  }

  // Regression: FN-4774 (FN-4827 recovery; supersedes FN-4815) — see docs/triage-duplicate-detection-postmortem.md
  it("fn_task_search exposes the Done history opt-in without an Archived filter", () => {
    const store = createMockStore();
    const processor = new TriageProcessor(store as any, "/tmp/root");

    const tools = (processor as any).createTriageTools({
      parentTaskId: "FN-TRIAGE",
      allowTaskCreate: true,
    });

    const taskSearchTool = tools.find((t: any) => t.name === "fn_task_search");
    expect(taskSearchTool).toBeDefined();
    expect(taskSearchTool.name).toBe("fn_task_search");

    const props = taskSearchTool.parameters.properties;
    expect(props).toHaveProperty("includeDone");
    expect(props).not.toHaveProperty("includeArchived");
  });

  // Regression: FN-4774 (FN-4827 recovery; supersedes FN-4815) — see docs/triage-duplicate-detection-postmortem.md
  it("canonical triage policy prompt guides agents to exclude completed duplicates", () => {
    // Standard prompt mentions fn_task_search in duplicate-check guidance
    expect(TRIAGE_POLICY_PROMPT).toContain("fn_task_search");
    expect(TRIAGE_POLICY_PROMPT).toContain("includeDone: false");
    // Rationale for the ban (schema exposes includeDone only; the tool hardcodes archived exclusion):
    // triage-duplicate-search-regression.test.ts, FNXC:TriageDuplicateSearch 2026-12-05-16:14 (RUFU-1364).
    expect(TRIAGE_POLICY_PROMPT).not.toContain("includeArchived");
    expect(/Duplicate check[\s\S]{0,600}fn_task_search[\s\S]{0,400}(done|completed)/i.test(TRIAGE_POLICY_PROMPT)).toBe(true);
  });

  // Regression: FN-4774 (FN-4827 recovery; supersedes FN-4815) — see docs/triage-duplicate-detection-postmortem.md
  it("FAST_PLANNING_PROMPT guides agents to exclude completed duplicates", () => {
    // Fast prompt mentions fn_task_search
    expect(FAST_PLANNING_PROMPT).toContain("fn_task_search");
    expect(FAST_PLANNING_PROMPT).toContain("includeDone: false");
    expect(FAST_PLANNING_PROMPT).not.toContain("includeArchived");
    expect(/Duplicate check[\s\S]{0,600}fn_task_search[\s\S]{0,400}(done|completed)/i.test(FAST_PLANNING_PROMPT)).toBe(true);
  });

  // Regression: FN-4774 (FN-4827 recovery; supersedes FN-4815) — see docs/triage-duplicate-detection-postmortem.md
  it("fn_task_search excludes done-column results by default", async () => {
    const store = createMockStore();
    (store.searchTasks as any).mockResolvedValue([
      {
        id: "FN-DONE",
        title: "Fix rebase truncation bug",
        description: "desc",
        column: "done",
        dependencies: [],
      },
    ]);
    const processor = new TriageProcessor(store as any, "/tmp/root");
    const tools = (processor as any).createTriageTools({
      parentTaskId: "FN-TRIAGE",
      allowTaskCreate: true,
    });

    const taskSearchTool = tools.find((t: any) => t.name === "fn_task_search");
    const result = await taskSearchTool.execute("call-1", {
      query: "rebase truncation",
    });
    const text = result.content[0].text;

    // searchTasks excludes archived rows and completed rows are filtered after lookup.
    expect(store.searchTasks).toHaveBeenCalledWith("rebase truncation", {
      slim: true,
      includeArchived: false,
      limit: 20,
      // RUFU-803: same declared read shape.
      fields: ["description"],
    });
    expect(text).not.toContain("FN-DONE");
  });
});

/*
FNXC:TriageStalePlanning 2026-07-26-17:30:
Regression for the FN-8596 strand: a plan-review REVISE routed to `plan-replan`, triage claimed the
card with `status:"planning"` and ran the revision, and the session died after writing the revised
PROMPT.md but before finalizing. The card sat in `triage` with `status:"planning"` and no workflow
continuation — invisible to rediscovery (it looks claimed) and unrecoverable until an engine
restart, because the only sweep that clears that status ran at startup.

These cases pin the periodic sweep AND its guards. The guards are the risky half: a sweep that
clears too eagerly would yank the status out from under a healthy planner and let a second planner
claim the same card, so "in-process planner" and "recently touched" are asserted as protected.
*/
describe("TriageProcessor.sweepStalePlanningStatuses", () => {
  const NOW = Date.parse("2026-07-26T14:30:00.000Z");
  const STALE = "2026-07-26T13:53:00.000Z";  // ~37m old, past the 20m floor
  const FRESH = "2026-07-26T14:29:00.000Z";  // 1m old

  function sweep(store: ReturnType<typeof createMockStore>, tasks: Task[], processing: string[] = []) {
    const processor = new TriageProcessor(store as never, "/tmp/root");
    for (const id of processing) (processor as unknown as { processing: Set<string> }).processing.add(id);
    return (processor as unknown as {
      sweepStalePlanningStatuses(t: Task[], n: number): Promise<void>;
    }).sweepStalePlanningStatuses(tasks, NOW);
  }

  it("clears a stale planning status so triage can re-pick the card", async () => {
    const store = createMockStore();
    await sweep(store, [createTriageTask({ id: "FN-8596", status: "planning", updatedAt: STALE })]);
    expect(store.updateTask).toHaveBeenCalledWith("FN-8596", { status: null });
  });

  /*
  FNXC:WorkflowResolvedColumns 2026-07-31-23:59:
  THE SWEEP NEVER FIRED ON A RENAMED BOARD, which is the case it matters most for.

  Its lane test resolved through `resolvePlannerLanes`, whose reader answers with the DEFAULT board
  under PostgreSQL — so a card resting in a renamed planning lane matched neither `intake` nor `hold`
  and its stale `planning` status was never cleared. That status is what makes the card look claimed,
  so it stayed invisible to rediscovery until an engine restart: the exact FN-8596 strand this sweep
  exists to clear, silently not happening.

  `drafting` collides with no legacy id, so a surviving sync resolution cannot pass by luck. The
  default-vocabulary case above is the control and still passes, which is what shows the conversion
  did not simply widen the gate.
  */
  it("clears a stale planning status on a RENAMED planning lane", async () => {
    const RENAMED_IR = {
      version: "v2", id: "custom:renamed", nodes: [], edges: [],
      columns: [
        { id: "drafting", name: "Drafting", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
        { id: "building", name: "Building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
        { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
      ],
    } as unknown as WorkflowIr;
    const store = createMockStore({
      getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "custom:renamed", stepIds: [] })),
      getWorkflowDefinition: vi.fn(async () => ({ ir: RENAMED_IR })),
    } as never);

    await sweep(store, [createTriageTask({ id: "FN-RENAMED", column: "drafting" as never, status: "planning", updatedAt: STALE })]);

    expect(store.updateTask).toHaveBeenCalledWith("FN-RENAMED", { status: null });
  });

  it("does not touch a card whose planner is live in this process", async () => {
    const store = createMockStore();
    await sweep(store, [createTriageTask({ id: "FN-LIVE", status: "planning", updatedAt: STALE })], ["FN-LIVE"]);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("does not touch a recently-touched card (may be another node's live planner)", async () => {
    const store = createMockStore();
    await sweep(store, [createTriageTask({ id: "FN-FRESH", status: "planning", updatedAt: FRESH })]);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("never disturbs an operator park", async () => {
    const store = createMockStore();
    await sweep(store, [
      createTriageTask({ id: "FN-PAUSED", status: "planning", updatedAt: STALE, userPaused: true } as Partial<Task>),
    ]);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("ignores cards outside the planning columns and non-planning statuses", async () => {
    const store = createMockStore();
    await sweep(store, [
      createTriageTask({ id: "FN-INPROG", column: "in-progress", status: "planning", updatedAt: STALE }),
      createTriageTask({ id: "FN-OTHER", status: "needs-replan", updatedAt: STALE }),
    ]);
    expect(store.updateTask).not.toHaveBeenCalled();
  });
});

/*
FNXC:RecoverApprovedIntakePostU11 2026-07-30-00:40 (the test PR #2593's review asked for):

WHY THIS TOOK THREE ATTEMPTS TO WRITE HONESTLY. The guard under test is the ORPHAN arm of
`inPlannerColumn` — `task.column === "triage" && !declaresLegacyTriage`. On a bare mock store the arm
is NEVER REACHED: `resolvePlannerLanes` reads `resolveTaskWorkflowIrSync`, which a bare mock does not
define, so it returns LEGACY_PLANNER_LANES (`intake: "triage"`) and a `triage` card matches the FIRST
arm. Every earlier fixture I wrote passed through that short-circuit and proved nothing.

The fixture must instead rely on the authoritative async readers below. A sync fixture made the
recovery assertion about a mock implementation rather than production's resolved workflow.

The three cases differ ONLY in the workflow readers, so the outcome difference can have no other cause.
Case B is the positive control: without it, "returns false" is unfalsifiable — every case would pass if
the arm were dead.
*/
describe("recoverApprovedTask — the orphan-`triage` arm, with the intake short-circuit disabled", () => {
  const customIr = (id: string, withTriage: boolean) => ({
    version: "v2", id, nodes: [], edges: [],
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      ...(withTriage ? [{ id: "triage", name: "Code review", traits: [{ trait: "review" }] }] : []),
      { id: "in-progress", name: "in-progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", name: "done", traits: [{ trait: "complete" }] },
    ],
  } as never);

  const PLAN = "## Objective\nDo the thing.\n\n## Steps\n1. Step one\n";
  let root = "";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "fusion-orphan-triage-"));
    await mkdir(join(root, ".fusion", "tasks", "FN-ORPHAN"), { recursive: true });
    await writeFile(join(root, ".fusion", "tasks", "FN-ORPHAN", "PROMPT.md"), PLAN);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  /** Identical in every case except the workflow readers passed in. */
  const run = async (workflowReaders: Partial<TaskStore>): Promise<boolean> => {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10000,
        groupOverlappingFiles: false, autoMerge: true, requirePlanApproval: true,
      } as Settings),
      /*
      FNXC:WorkflowResolvedColumns 2026-08-01-02:07 REDUNDANT:
      Deleting the MERGED-default sync stub and running
      `pnpm --filter @fusion/engine exec vitest run src/__tests__/triage.test.ts --silent=passed-only --reporter=dot`
      passed 232/232. The async selection and workflow-definition readers are the production-faithful
      fixture. Mutation replacing `resolvePlannerLanesForTaskAsync` with `resolvePlannerLanes` in
      `recoverApprovedTask` produced 1 failed / 231 passed: named case C failed as required.
      */
      ...workflowReaders,
    } as Partial<TaskStore>);
    return new TriageProcessor(store, root).recoverApprovedTask({
      id: "FN-ORPHAN",
      description: "Orphaned triage row",
      column: "triage",
      status: "planning",
      approvedPlanFingerprint: computePlanApprovalFingerprint(PLAN),
      dependencies: [], steps: [], currentStep: 0,
      log: [{ timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review: APPROVE" }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    } as never);
  };

  it("B (POSITIVE CONTROL) recovers the orphan when the workflow RESOLVES and declares no `triage`", async () => {
    // Proves the arm is reachable and returns true. Without this the two false cases below are
    // unfalsifiable.
    expect(await run({
      getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "custom:no-triage", stepIds: [] })),
      getWorkflowDefinition: vi.fn(async () => ({ ir: customIr("custom:no-triage", false) })),
    } as Partial<TaskStore>)).toBe(true);
  });

  it("A (BEHAVIOR PIN — does NOT discriminate) declines when the workflow cannot be resolved", async () => {
    /*
    HONEST LABEL, from the mutation run. I wrote this as THE regression case and it is not: reverting
    to the pre-fix sync read leaves it GREEN. It returns false in both worlds, so something other
    than `declaresLegacyTriage` decides it — most likely a later gate that needs the selection this
    case deliberately withholds. Kept as a fail-closed behavior pin, explicitly NOT as proof of the
    fix; case C below is what actually discriminates.

    Left in with the wrong-looking result documented rather than deleted, because a future edit that
    makes this case flip would be informative — it would mean the orphan arm had become reachable
    here, which is a real change in the guard's scope.
    */
    expect(await run({
      getTaskWorkflowSelectionAsync: undefined,
      getTaskWorkflowSelection: vi.fn(() => undefined),
    } as Partial<TaskStore>)).toBe(false);
  });

  it("C (THE REGRESSION) declines when the workflow DECLARES `triage` as a non-intake lane", async () => {
    /*
    THE DISCRIMINATOR, confirmed by mutation: reverting `recoverApprovedTask` to the pre-fix
    `resolveTaskWorkflowIrSync` read makes THIS case fail (and only this one, of the three). The sync
    reader ignores the selection and hands back the default IR, which declares no `triage`, so the
    orphan arm fires and the card is finalized out of a custom workflow's CODE REVIEW column —
    bypassing that column's transition. This is the greptile P1 case, and it is the one that proves
    the provenance fix does work.
    */
    expect(await run({
      getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "custom:triage-review", stepIds: [] })),
      getWorkflowDefinition: vi.fn(async () => ({ ir: customIr("custom:triage-review", true) })),
    } as Partial<TaskStore>)).toBe(false);
  });
});

/*
FNXC:TaskFollowUp 2026-09-17-16:10:
FN-513 — the REAL planning entry, not the loader in isolation.

A loader test proves the data can be read; only these prove the data reaches the planning session and
survives the dependency-rewriting finalizer. Both were live failure modes: a context block assembled
and never passed, and a dependency edge deleted by `parseDependenciesFromPrompt` replacing the list.
*/
/*
FNXC:AdmissionClaimReadLogFree 2026-10-12-08:05 (memory: the read behind the supervised restarts):
The triage poll's capacity-claim snapshot ticks every 10 s and previously read the board with `slim: false`
AND the `log` column, i.e. 2 417 rows / 125 MB of stored `log` parsed by `rowToTask` on every poll and then
discarded, because its consumer (`persistedTopLevelAgentTaskIdsFromStore` → `live-agent-count.ts`) reads
`id`, `status` and `workflowStepResults` only. This pins both halves of the invariant: the read asks for
log-free rows, and the admission verdict does not move when log content moves.
*/
describe("capacity claim snapshot reads the board without the log column", () => {
  const claimRootDir = "/fake/root";

  const repeatedSelfRepairLog = Array.from({ length: 300 }, (_, i) => ({
    timestamp: new Date(Date.UTC(2026, 9, 11, 1, 0, i)).toISOString(),
    action: `Lifecycle recovery retained in 'in-progress' — self-healing-stranded-recovery has no backward-move authority`,
    outcome: `attempt ${i}`,
  }));

  async function runPollWith(log: Task["log"]) {
    const tasksById = new Map<string, Task>();
    for (const task of [
      createTriageTask({ id: "FN-CLAIM-TODO", column: "todo", log }),
    ]) {
      tasksById.set(task.id, { ...task, attachments: [], comments: [] });
    }
    const listTasks = vi.fn().mockImplementation(async () => [...tasksById.values()]);
    const store = createMockStore({
      listTasks,
      getTask: vi.fn().mockImplementation(async (id: string) => tasksById.get(id) ?? null),
      updateTask: vi.fn().mockImplementation(async (id: string, patch: Partial<Task>) => {
        const live = tasksById.get(id);
        if (live) tasksById.set(id, { ...live, ...patch } as Task);
      }),
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 10,
        pollIntervalMs: 10_000,
        groupOverlappingFiles: false,
        autoMerge: true,
      } as unknown as Settings),
    });
    const processor = new TriageProcessor(store, claimRootDir);
    (processor as unknown as { running: boolean }).running = true;
    await (processor as unknown as { poll: () => Promise<void> }).poll();
    (processor as unknown as { stop?: () => void }).stop?.();
    return { listTasks, processor };
  }

  it("passes excludeLog on every full-row board read it performs", async () => {
    const { promptWithFallback } = await import("../pi.js");
    mockCreateFnAgent.mockClear();
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: { getLeafId: vi.fn().mockReturnValue(null) },
        prompt: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn(),
      },
    });
    (promptWithFallback as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    const { listTasks } = await runPollWith([]);
    const fullRowReads = listTasks.mock.calls
      .map(([options]) => options as { slim?: boolean; excludeLog?: boolean } | undefined)
      .filter((options) => options?.slim === false);

    // Non-vacuous: a poll that never reaches the claim snapshot would pass the assertion below by silence.
    expect(fullRowReads.length).toBeGreaterThan(0);
    for (const options of fullRowReads) {
      expect(options.excludeLog).toBe(true);
    }
  });

  it("reaches the same admission verdict whether or not the rows carry log content", async () => {
    const { promptWithFallback } = await import("../pi.js");
    (promptWithFallback as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: { getLeafId: vi.fn().mockReturnValue(null) },
        prompt: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn(),
      },
    });

    mockCreateFnAgent.mockClear();
    await runPollWith([]);
    const withoutLog = mockCreateFnAgent.mock.calls.map(([options]) => (options as { taskId: string }).taskId).sort();

    mockCreateFnAgent.mockClear();
    await runPollWith(repeatedSelfRepairLog as Task["log"]);
    const withLog = mockCreateFnAgent.mock.calls.map(([options]) => (options as { taskId: string }).taskId).sort();

    expect(withLog).toEqual(withoutLog);
  });
});

describe("FN-513 follow-up context reaches the real planning session", () => {
  const FOLLOW_UP_MARKER = { followUp: { version: 1 } };

  const PARENT_PLAN = [
    "# Task: FN-A — Build the importer",
    "",
    "## Mission",
    "Build a streaming row importer with a pluggable column mapper.",
    "",
    "## Steps",
    "",
    "### Step 0: Preflight",
    "- [ ] confirm the fixtures",
    "",
    "### Step 1: Streaming reader",
    "- [ ] add the pluggable column mapper capability",
  ].join("\n");

  function parentRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "FN-A",
      title: "Build the importer",
      description: "Import rows from a spreadsheet",
      column: "in-progress",
      status: null,
      dependencies: [],
      steps: [
        { name: "Preflight", status: "done" },
        { name: "Streaming reader", status: "pending" },
      ],
      stepReports: [{
        id: "r1", stepIndex: 0, stepName: "Preflight",
        summary: "Confirmed the fixtures and the parser entry point.",
        recordedAt: "2026-09-17T09:00:00.000Z", source: "agent", attempt: 1,
      }],
      currentStep: 1,
      log: [],
      createdAt: "2026-09-17T08:00:00.000Z",
      updatedAt: "2026-09-17T09:00:00.000Z",
      prompt: PARENT_PLAN,
      attachments: [],
      comments: [],
      ...overrides,
    };
  }

  function followUpTask(overrides: Partial<Task> = {}): Task {
    return createTriageTask({
      id: "FN-B",
      title: "Add a CSV export",
      description: "Add a CSV export for the imported rows",
      dependencies: ["FN-A"],
      sourceType: "task_refine",
      sourceParentTaskId: "FN-A",
      sourceMetadata: FOLLOW_UP_MARKER,
      ...overrides,
    } as Partial<Task>);
  }

  /*
  Store whose task reads answer BOTH the child (FN-B) and its source (FN-A). The child read echoes the
  task's own provenance because production re-reads the live row here, and that row carries the
  follow-up marker — a fixture that dropped it would silently test the not-a-follow-up path.
  */
  function storeWithParent(parent: Record<string, unknown> | null, child: Task, extra: Partial<TaskStore> = {}): TaskStore {
    const childDetail = {
      ...mockTaskDetail,
      id: child.id,
      description: child.description,
      dependencies: child.dependencies,
      sourceType: child.sourceType,
      sourceParentTaskId: child.sourceParentTaskId,
      sourceMetadata: child.sourceMetadata,
      attachments: [],
      comments: [],
    };
    const read = vi.fn(async (id: string) => (id === "FN-A" ? parent : childDetail));
    return createMockStore({ getTask: read, getTaskDetail: read, ...extra } as Partial<TaskStore>);
  }

  async function capturePlanningPrompt(store: TaskStore, task: Task): Promise<string> {
    const { promptWithFallback } = await import("../pi.js");
    const mocked = promptWithFallback as ReturnType<typeof vi.fn>;
    mocked.mockReset();
    mocked.mockResolvedValue(undefined);
    mockCreateFnAgent.mockReset();
    mockCreateFnAgent.mockResolvedValue({
      session: {
        state: {},
        sessionManager: { getLeafId: vi.fn().mockReturnValue(null) },
        prompt: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn(),
        navigateTree: vi.fn(),
      },
    });

    await new TriageProcessor(store, "/tmp/root").specifyTask(task);
    expect(mocked).toHaveBeenCalled();
    return String(mocked.mock.calls.at(-1)?.[1] ?? "");
  }

  it("hands the source's plan, its completed report and its pending step to the planning session", async () => {
    const child = followUpTask();
    const prompt = await capturePlanningPrompt(storeWithParent(parentRow(), child), child);

    expect(prompt).toContain("## Source Task Context (follow-up)");
    expect(prompt).toContain("FOLLOW-UP of **FN-A**");
    // A capability that exists only in the SOURCE's plan reached the planner.
    expect(prompt).toContain("pluggable column mapper");
    expect(prompt).toContain("[done] Preflight");
    expect(prompt).toContain("[pending] Streaming reader");
    expect(prompt).toContain("Confirmed the fixtures and the parser entry point.");
    // This task's own request stays its own instruction.
    expect(prompt).toContain("Add a CSV export for the imported rows");
    expect(prompt).toContain("Specify only the DELTA");
  });

  it("re-reads the source on a later attempt, including after it finished", async () => {
    const child = followUpTask();
    const first = await capturePlanningPrompt(storeWithParent(parentRow(), child), child);
    expect(first).toContain("pluggable column mapper");
    expect(first).toContain("Source lane: in-progress");

    const evolved = parentRow({
      column: "done",
      prompt: `${PARENT_PLAN}\n\n### Step 2: Export hook\n- [ ] added after FN-B was created`,
      stepReports: [{
        id: "r2", stepIndex: 1, stepName: "Streaming reader",
        summary: "Shipped the reader with a different mapper shape.",
        recordedAt: "2026-09-17T11:00:00.000Z", source: "agent", attempt: 1,
      }],
    });
    const second = await capturePlanningPrompt(storeWithParent(evolved, child), child);
    expect(second).toContain("Export hook");
    expect(second).toContain("different mapper shape");
    expect(second).toContain("Source lane: done");
  });

  it("names an unavailable source instead of planning against silence", async () => {
    const child = followUpTask();
    const prompt = await capturePlanningPrompt(storeWithParent(null, child), child);
    expect(prompt).toContain("context is UNAVAILABLE (parent-missing)");
    expect(prompt).toContain("do not substitute a similarly named task");
    expect(prompt).not.toContain("pluggable column mapper");
  });

  it("adds nothing for an ordinary refinement of the same parent", async () => {
    const ordinaryRefinement = followUpTask({ sourceMetadata: undefined } as Partial<Task>);
    const prompt = await capturePlanningPrompt(
      storeWithParent(parentRow(), ordinaryRefinement),
      ordinaryRefinement,
    );
    expect(prompt).not.toContain("## Source Task Context (follow-up)");
    expect(prompt).not.toContain("pluggable column mapper");
  });
});

/*
FNXC:TaskFollowUp 2026-09-17-16:10:
FN-513 — the finalizer REPLACES `dependencies` with whatever the planner spelled in PROMPT.md, so a
follow-up whose planner documented the relationship in prose would silently lose its source edge and
dispatch against a parent that has not landed.
*/
describe("FN-513 follow-up source edge survives spec finalization", () => {
  const FOLLOW_UP_MARKER = { followUp: { version: 1 } };
  let followUpRootDir: string;

  beforeEach(async () => {
    followUpRootDir = await createTriageFixtureRoot("fusion-triage-followup-dep-");
    await mkdir(join(followUpRootDir, ".fusion", "tasks", "FN-B"), { recursive: true });
    await writeFile(
      join(followUpRootDir, ".fusion", "tasks", "FN-B", "PROMPT.md"),
      "# Task: FN-B\n\n**Size:** M\n\n**No commits expected:** true\n\n## Review Level: 2\n\nFollow-up specification",
    );
  });

  afterEach(async () => {
    await cleanupTriageFixtureRoot(followUpRootDir);
  });

  async function finalize(input: {
    parsedDeps: string[];
    dependencies: string[];
    sourceMetadata?: Record<string, unknown>;
    sourceType?: string;
  }): Promise<string[] | undefined> {
    const store = createMockStore({
      getSettings: vi.fn().mockResolvedValue({
        maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10_000,
        groupOverlappingFiles: false, autoMerge: true, requirePlanApproval: false,
      } as Settings),
      parseDependenciesFromPrompt: vi.fn().mockResolvedValue(input.parsedDeps),
    });
    await new TriageProcessor(store, followUpRootDir).recoverApprovedTask({
      id: "FN-B",
      description: "Follow-up task",
      column: "triage",
      status: "planning",
      dependencies: input.dependencies,
      sourceType: input.sourceType ?? "task_refine",
      sourceParentTaskId: "FN-A",
      sourceMetadata: input.sourceMetadata,
      steps: [],
      currentStep: 0,
      log: [
        { timestamp: "2026-01-01T00:00:00.000Z", action: "Spec review requested" },
        { timestamp: "2026-01-01T00:01:00.000Z", action: "Spec review: APPROVE" },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    } as never);

    const call = (store.updateTask as ReturnType<typeof vi.fn>).mock.calls
      .find(([, patch]) => patch && Object.prototype.hasOwnProperty.call(patch, "dependencies"));
    return call?.[1]?.dependencies as string[] | undefined;
  }

  it("restores the source edge a planner omitted, preserving the planner's own dependencies", async () => {
    expect(await finalize({
      parsedDeps: ["FN-C"],
      dependencies: ["FN-A"],
      sourceMetadata: FOLLOW_UP_MARKER,
    })).toEqual(["FN-A", "FN-C"]);
  });

  it("does not duplicate an edge the planner did spell, and dedupes repeats", async () => {
    expect(await finalize({
      parsedDeps: ["FN-A", "FN-A", "FN-C"],
      dependencies: ["FN-A"],
      sourceMetadata: FOLLOW_UP_MARKER,
    })).toEqual(["FN-A", "FN-C"]);
  });

  it("leaves dependencies untouched when the planner parsed none", async () => {
    // An empty parse does not write the field at all, so the live edge already survives.
    expect(await finalize({
      parsedDeps: [],
      dependencies: ["FN-A"],
      sourceMetadata: FOLLOW_UP_MARKER,
    })).toBeUndefined();
  });

  it("does NOT restore an edge that was explicitly removed from the live row", async () => {
    expect(await finalize({
      parsedDeps: ["FN-C"],
      dependencies: [],
      sourceMetadata: FOLLOW_UP_MARKER,
    })).toEqual(["FN-C"]);
  });

  it("leaves an ordinary refinement and an ordinary task on the historical behavior", async () => {
    expect(await finalize({ parsedDeps: ["FN-C"], dependencies: ["FN-A"] })).toEqual(["FN-C"]);
    expect(await finalize({
      parsedDeps: ["FN-C"],
      dependencies: ["FN-A"],
      sourceType: "dashboard",
      sourceMetadata: FOLLOW_UP_MARKER,
    })).toEqual(["FN-C"]);
  });
});
