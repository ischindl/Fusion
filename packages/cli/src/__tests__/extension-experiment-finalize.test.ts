import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workflowAuthoringEngineMock } from "./helpers/engine-workflow-authoring-mock.js";

function makeConstructibleMock<T extends (...args: any[]) => unknown>(impl?: T) {
  const mock = vi.fn(function () {});
  const originalMockImplementation = mock.mockImplementation.bind(mock);
  const originalMockImplementationOnce = mock.mockImplementationOnce.bind(mock);
  const wrap = (nextImpl: T) => function (this: unknown, ...args: Parameters<T>) {
    return nextImpl(...args);
  };
  mock.mockImplementation = ((nextImpl: T) => originalMockImplementation(wrap(nextImpl))) as typeof mock.mockImplementation;
  mock.mockImplementationOnce = ((nextImpl: T) => originalMockImplementationOnce(wrap(nextImpl))) as typeof mock.mockImplementationOnce;
  if (impl) {
    mock.mockImplementation(impl);
  }
  return mock;
}

const previewPlanMock = vi.hoisted(() => vi.fn());
const finalizeMock = vi.hoisted(() => vi.fn());

const mockErrors = vi.hoisted(() => ({
  StateError: class extends Error { code = "state_error" as const; },
  NoKeptError: class extends Error { code = "no_kept_runs" as const; },
  PlanError: class extends Error { code = "plan_error" as const; },
  MergeBaseError: class extends Error { code = "merge_base_error" as const; },
  BranchExistsError: class extends Error { code = "branch_exists" as const; },
  CherryPickError: class extends Error {
    code = "cherry_pick_conflict" as const;
    groupId = "g-1";
    commit = "abc";
    stderr = "conflict";
  },
}));

vi.mock("@fusion/core", () => ({
  /*
  FNXC:CliTests 2026-07-17-10:56:
  The extension experiment-finalize path now boots its store through
  createTaskStoreForBackend. Keep this full-replacement mock aligned with that
  module export so mock-completeness drift cannot block the tool before its assertions run.
  */
  createTaskStoreForBackend: vi.fn(async () => ({
    taskStore: {
      init: vi.fn().mockResolvedValue(undefined),
      getExperimentSessionStore: vi.fn(() => ({})),
    },
    shutdown: vi.fn().mockResolvedValue(undefined),
  })),
  TaskStore: makeConstructibleMock(() => ({
    init: vi.fn().mockResolvedValue(undefined),
    getExperimentSessionStore: vi.fn(() => ({})),
  })),
  COLUMNS: [],
  COLUMN_LABELS: {},
  // FNXC:CliTests 2026-08-11-02:58: extension.ts builds mission and feature status schemas during tool registration.
  MISSION_STATUSES: ["planning", "active", "blocked", "complete", "archived"],
  FEATURE_STATUSES: ["defined", "triaged", "in-progress", "done", "blocked"],
  validateNodeOverrideChange: vi.fn(),
  RESEARCH_RUN_STATUSES: [],
  isResearchExperimentalEnabled: vi.fn(() => true),
  resolveResearchSettings: vi.fn(() => ({})),
  canAgentTakeImplementationTaskForExplicitRouting: vi.fn(() => true),
  formatRoleMismatchReason: vi.fn(() => ""),
  resolveAgentProvisioningPolicy: vi.fn(() => ({ approvalMode: "auto" })),
  TASK_PRIORITIES: ["low", "normal", "high", "urgent"],
  /*
  FNXC:CliMockParity 2026-09-24-16:50:
  extension.ts bounds tool input with the public core message limit. This full replacement mock
  must provide the production 100,000-character contract rather than bypassing registration.
  */
  MAX_TASK_MESSAGE_LENGTH: 100_000,
  getProjectRootFromWorktree: vi.fn(() => null),
  // FNXC:ToolPermissionGates 2026-07-26-14:55: fn_experiment_finalize is now withheld from agent
  // principals; the guard resolves the caller principal via the session-identity registry.
  // These tests call the tool as an operator, so the mock reports an operator principal.
  resolveFusionSessionPrincipal: vi.fn(() => ({ kind: "operator" })),
  resolveEffectiveAgentPermissionPolicy: vi.fn(() => ({ presetId: "unrestricted", rules: {} })),
}));

vi.mock("@fusion/dashboard", () => ({
  registerGithubTrackingHook: vi.fn(),
  // FNXC:CliTests 2026-07-13-09:40: Missing dashboard barrel exports added for mock completeness (scripts/check-mock-completeness.mjs gate).
  GitLabClient: vi.fn(),
  resolveGitlabAuth: vi.fn(() => ({})),
  buildGitLabTaskProvenance: vi.fn(() => ({})),
  isGitLabAlreadyImported: vi.fn(),
  buildGitLabTaskDescription: vi.fn(),
}));

vi.mock("@fusion/engine", () => ({
  isFailedNoVerdictPreMergeReviewResult: vi.fn(() => false),
  /*
  FNXC:MockCompleteness 2026-12-18-10:23 (RUFU-1193 gate repair):
  The engine barrel exports `renderQueueStanding` (introduced by RUFU-1089) and extension.ts
  names it, so the isolated mock must resolve the name or the static mock-completeness validator
  refuses the whole file. Default is faithful in shape (a rendered tool result) and is never
  exercised by these tests.
  */
  renderQueueStanding: vi.fn(() => ({ content: [{ type: "text" as const, text: "mocked queue standing" }], details: {} })),
  /*
  FNXC:PlatformHandoff 2026-12-11-19:20 (RUFU-227):
  The extension lane now imports the platform-defect handoff seam, so the isolated mock must carry
  the names too. The defaults are faithful, not convenient: the resolver is never installed in these
  tests, so a platformDefect create must answer the uninstalled-lane refusal instead of a fabricated
  success.
  */
  installEnginePlatformTargetResolver: vi.fn(),
  runPlatformDefectHandoff: vi.fn(async () => ({
    status: "refused" as const,
    refusalCode: "platform-handoff-unsupported-lane" as const,
  })),
  // STAS-258: the lane imports this composer to format attempted-write failures, so the isolated mock must export
  // the name too. The contract (text, code, flag) lives in packages/engine/src/tool-store-errors.ts.
  storeErrorResult: vi.fn((what: string, error: unknown) => ({
    content: [{ type: "text", text: `ERROR: ${what} did not reach the task store: ${String(error)}` }],
    details: { code: "STORE_UNAVAILABLE" },
    isError: true,
  })),
  /*
  FNXC:DependencyRefusal 2026-11-19-02:40 (RUFU-552):
  `fn_task_update` now classifies a dependency-domain refusal before it falls back to the store-outage
  shape, so the isolated mock must carry these names too. The defaults are faithful, not convenient:
  an error with no dependency `code` classifies to `null`, which is what routes a real outage to
  `storeWriteFailure's retry wording instead of a fabricated board refusal.
  */
  storeWriteFailure: vi.fn((what: string, error: unknown) => ({
    content: [{ type: "text", text: `ERROR: ${what} did not reach the task store: ${String(error)}` }],
    details: { code: "STORE_UNAVAILABLE" },
    isError: true,
  })),
  dependencyDomainRefusal: vi.fn(() => null),
  dependencyRefusalResult: vi.fn(() => null),
  /*
  FNXC:AbandonedWriteOutcome 2026-12-18-11:35 (RUFU-1208):
  extension.ts now imports the abandoned-write outcome composer and the planning-lifecycle lock
  classifier/composer, so the isolated mock must carry the names too. The defaults are faithful,
  not convenient: an error is never a planning-lock refusal here, and the composers answer the
  same shape their real counterparts compose.
  FNXC:AbandonedWriteOutcome 2026-12-18-11:32 (RUFU-1208, duplicate-key repair):
  This block originally re-declared `renderQueueStanding` under a false premise: the factory above
  already carried the name (RUFU-1205), and check-no-duplicate-test-object-keys refused the
  shadowing pair. The collapse keeps the pre-existing declaration — these tests never dispatch the
  standing tool, so no observed value changed.
  */
  abandonedWriteOutcomeResult: vi.fn((opts: { toolName: string; outcome: string }) => ({
    content: [{ type: "text", text: `${opts.toolName}: abandoned write outcome ${opts.outcome}.` }],
    details: { abandonedWriteOutcome: opts.outcome },
    isError: true,
  })),
  isPlanningLifecycleLockFailure: vi.fn(() => false),
  planningLockContentionResult: vi.fn((what: string, error: unknown) => ({
    content: [{ type: "text", text: `ERROR: ${what} refused by the planning-lifecycle lock: ${String(error)}` }],
    details: { code: "PLANNING_LIFECYCLE_LOCK_REFUSED" },
    isError: true,
  })),
  recordDependencyRefusal: vi.fn(async () => {}),
  /*
  FNXC:CliMockCompleteness 2026-12-19-03:15:
  RUFU-1096 added these engine barrel imports after this fixture was written. Keep the isolated
  mock complete so the static gate can load the extension; unavailable enrichment never invents
  ownership evidence and these tests do not exercise ownership routing.
  */
  readTaskOwnershipEnrichment: vi.fn(async () => ({ unavailable: true })),
  taskOwnershipInputForTask: vi.fn((task: any) => ({
    assignedAgentId: task.assignedAgentId,
    checkedOutBy: task.checkedOutBy,
    column: task.column,
    status: task.status,
    firstExecutionAt: task.firstExecutionAt,
    executionStartedAt: task.executionStartedAt,
  })),
  ...workflowAuthoringEngineMock,
  // FNXC:ToolPermissionGates 2026-07-26-14:55: extension.ts now imports the agent action gate; mock completeness gate requires these names.
  evaluateAgentActionGate: vi.fn(() => ({ disposition: "allow", category: "exempt", toolName: "", operation: "", summary: "", resourceType: "other", approvalDedupeKey: "", metadata: {} })),
  resolveGateOutcome: vi.fn(() => ({ outcome: "allow" })),
  createFnAgent: vi.fn(),
  createAgentTask: vi.fn(),
  fetchWebContent: vi.fn(),
  // FNXC:MissionValidationRepair 2026-08-11-02:35: FN-8947 adds feature-repair target resolution to extension.ts, so isolated engine mocks must export it.
  resolveFeatureRepairTargets: vi.fn(),
  // FNXC:MissionAutoReconcile 2026-08-11-03:27: FN-8948 exposes the mission reconciliation authority through extension.ts.
  reconcileMissionState: vi.fn(),
  collectBoardHealthSnapshot: vi.fn(),
  emitGoalRetrievalAudit: vi.fn(),
  createWorkflowAuthoringTools: vi.fn(() => ({})),
  workflowListParams: {},
  workflowGetParams: {},
  workflowValidateParams: {}, // FNXC:Round10 FN-7911 added this export to @fusion/engine barrel
  workflowSelectParams: {},
  workflowCreateParams: {},
  workflowUpdateParams: {},
  workflowDeleteParams: {},
  workflowSettingsParams: {},
  traitListParams: {},
  normalizeAgentLogPaging: vi.fn(() => ({ limit: 100, offset: 0 })),
  renderAgentLogEntries: vi.fn(() => ""),
  buildTaskAgentLogReadText: vi.fn(() => ""),
  defaultGitOps: vi.fn(() => ({})),
  ExperimentFinalizeService: makeConstructibleMock(() => ({ previewPlan: previewPlanMock, finalize: finalizeMock })),
  ExperimentFinalizeStateError: mockErrors.StateError,
  ExperimentFinalizeNoKeptRunsError: mockErrors.NoKeptError,
  ExperimentFinalizePlanError: mockErrors.PlanError,
  ExperimentFinalizeMergeBaseError: mockErrors.MergeBaseError,
  ExperimentFinalizeBranchExistsError: mockErrors.BranchExistsError,
  ExperimentFinalizeCherryPickConflictError: mockErrors.CherryPickError,
}));

import kbExtension, {
  __setCachedStoreForTesting,
  closeCachedStores,
} from "../extension.js";

describe("extension fn_experiment_finalize", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    /*
    FNXC:CliTests 2026-07-16-08:58:
    FN-8102 injects the experiment-session store through the extension cache so
    the test reaches ExperimentFinalizeService instead of booting a real store.
    The mocked engine error classes therefore remain the exact identities used
    by the extension's instanceof error-to-code mapping.
    */
    __setCachedStoreForTesting(process.cwd(), {
      getExperimentSessionStore: vi.fn(() => ({})),
    } as any);
  });

  afterEach(async () => {
    await closeCachedStores();
  });

  function getTool() {
    const tools = new Map<string, any>();
    kbExtension({
      registerTool(def: any) {
        tools.set(def.name, def);
      },
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      registerFlag: vi.fn(),
      on: vi.fn(),
    } as any);
    return tools.get("fn_experiment_finalize");
  }

  it("supports dry-run preview", async () => {
    const tool = getTool();
    previewPlanMock.mockResolvedValue({ sessionId: "EXP-1", groups: [], mergeBaseCommit: "abc" });

    const result = await tool.execute("id", { sessionId: "EXP-1", dryRun: true }, undefined, undefined, { cwd: process.cwd() });

    expect(previewPlanMock).toHaveBeenCalledWith({ sessionId: "EXP-1", integrationBranch: undefined });
    expect(result.isError).toBeUndefined();
    expect(result.details.plan.sessionId).toBe("EXP-1");
  });

  it("supports finalize success", async () => {
    const tool = getTool();
    finalizeMock.mockResolvedValue({ sessionId: "EXP-2", branches: [{ name: "b1" }] });

    const result = await tool.execute("id", { sessionId: "EXP-2", summary: "done" }, undefined, undefined, { cwd: process.cwd() });

    expect(finalizeMock).toHaveBeenCalled();
    expect(result.content[0].text).toContain("Finalized EXP-2");
  });

  it("surfaces no kept runs error", async () => {
    const tool = getTool();
    finalizeMock.mockRejectedValue(new mockErrors.NoKeptError("no kept"));

    const result = await tool.execute("id", { sessionId: "EXP-3" }, undefined, undefined, { cwd: process.cwd() });

    expect(result.isError).toBe(true);
    expect(result.details.code).toBe("no_kept_runs");
  });

  it("surfaces cherry-pick conflict details", async () => {
    const tool = getTool();
    finalizeMock.mockRejectedValue(new mockErrors.CherryPickError("conflict"));

    const result = await tool.execute("id", { sessionId: "EXP-4" }, undefined, undefined, { cwd: process.cwd() });

    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ code: "cherry_pick_conflict", groupId: "g-1", commit: "abc", stderr: "conflict" });
  });

  it("returns tool result contract", async () => {
    const tool = getTool();
    previewPlanMock.mockResolvedValue({ sessionId: "EXP-5", groups: [], mergeBaseCommit: "abc" });

    const result = await tool.execute("id", { sessionId: "EXP-5", dryRun: true }, undefined, undefined, { cwd: process.cwd() });

    expect(Array.isArray(result.content)).toBe(true);
    expect(typeof result.content[0].text).toBe("string");
  });
});
