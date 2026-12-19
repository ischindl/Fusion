import { describe, expect, it, vi } from "vitest";
import { workflowAuthoringEngineMock } from "./helpers/engine-workflow-authoring-mock.js";

const fetchWebContentMock = vi.hoisted(() => vi.fn());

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
  fetchWebContent: fetchWebContentMock,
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
}));

import kbExtension from "../extension.js";

describe("extension fn_web_fetch", () => {
  it("registers and executes fn_web_fetch", async () => {
    const tools = new Map<string, any>();
    const api = {
      registerTool(def: any) {
        tools.set(def.name, def);
      },
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      registerFlag: vi.fn(),
      on: vi.fn(),
    } as any;

    fetchWebContentMock.mockResolvedValue({
      finalUrl: "https://example.com/final",
      status: 200,
      contentType: "text/plain",
      title: "Example",
      content: "hello world",
      truncated: false,
      bytesRead: 11,
    });

    kbExtension(api);
    const tool = tools.get("fn_web_fetch");
    expect(tool).toBeTruthy();

    const result = await tool.execute("id", { url: "https://example.com" }, undefined, undefined, { cwd: process.cwd() });
    expect(fetchWebContentMock).toHaveBeenCalledWith("https://example.com", { timeoutMs: undefined, maxBytes: undefined });
    expect(result.content[0].text).toContain("https://example.com/final");
    expect(result.details.status).toBe(200);
  });
});
