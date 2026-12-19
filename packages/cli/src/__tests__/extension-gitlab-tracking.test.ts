import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  createMockApi,
  createPgExtensionHarness,
  pgDescribe,
} from "./pg-extension-harness.js";

const gitlabIssues = vi.hoisted(() => ({
  project: [{ resourceKind: "project_issue", id: 1, iid: 2, projectId: 3, projectPath: "g/p", title: "Project issue", description: "Body", webUrl: "https://gitlab.example.com/g/p/-/issues/2", state: "opened", labels: [] }],
  group: [{ resourceKind: "group_issue", id: 4, iid: 7, projectId: 8, projectPath: "g/p", groupPath: "g", title: "Group issue", description: null, webUrl: "https://gitlab.example.com/g/p/-/issues/7", state: "opened", labels: [] }],
  mrs: [{ resourceKind: "merge_request", id: 5, iid: 9, projectId: 8, projectPath: "g/p", title: "Merge request", description: "MR", webUrl: "https://gitlab.example.com/g/p/-/merge_requests/9", state: "opened", labels: [], sourceBranch: "feat", targetBranch: "main" }],
}));

vi.mock("@fusion/dashboard", () => {
  class GitLabClient {
    auth: any;
    constructor(auth: any) { this.auth = auth; }
    listProjectIssues = vi.fn(async () => gitlabIssues.project);
    listGroupIssues = vi.fn(async () => gitlabIssues.group);
    listMergeRequests = vi.fn(async () => gitlabIssues.mrs);
  }
  return {
    registerGithubTrackingHook: vi.fn(),
    resolveGitlabAuth: vi.fn(({ projectSettings }: any) => projectSettings.gitlabAuthToken
      ? { ok: true, auth: { apiBaseUrl: "https://gitlab.example.com/api/v4", webBaseUrl: "https://gitlab.example.com", token: projectSettings.gitlabAuthToken, tokenType: "personal", headerName: "PRIVATE-TOKEN" } }
      : { ok: false, message: "GitLab auth requires a configured access token" }),
    GitLabClient,
    buildGitLabTaskDescription: (item: any) => `${item.description?.trim() || "(no description)"}\n\nSource: ${item.webUrl}`,
    buildGitLabTaskProvenance: ({ resourceType, item, groupInput }: any) => ({
      sourceIssue: { provider: "gitlab", repository: item.projectPath ?? String(item.projectId), externalIssueId: String(item.id), issueNumber: item.iid, url: item.webUrl },
      gitlabTracking: { item: { kind: resourceType, iid: item.iid, id: item.id, projectId: item.projectId, projectPath: item.projectPath, groupPath: item.groupPath ?? groupInput, url: item.webUrl, host: "gitlab.example.com", instanceUrl: "https://gitlab.example.com", title: item.title, state: item.state } },
      sourceMetadata: { provider: "gitlab", resourceType, iid: item.iid, groupInput, projectPath: item.projectPath, mergeRequestIid: resourceType === "merge_request" ? item.iid : undefined },
    }),
    isGitLabAlreadyImported: (task: any, provenance: any) => task.sourceIssue?.url === provenance.sourceIssue.url,
  };
});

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
  assertNoSecretPlaintext: vi.fn(),
  emitGoalRetrievalAudit: vi.fn(),
  createWorkflowAuthoringTools: vi.fn(() => ({})),
  // FNXC:TestInfrastructure 2026-07-13-10:25: Complete the engine mock for extension.ts named imports (experiment finalize, workflow params, etc.).
  defaultGitOps: {},
  ExperimentFinalizeBranchExistsError: class MockError extends Error {},
  ExperimentFinalizeCherryPickConflictError: class MockError extends Error {},
  ExperimentFinalizeMergeBaseError: class MockError extends Error {},
  ExperimentFinalizeNoKeptRunsError: class MockError extends Error {},
  ExperimentFinalizePlanError: class MockError extends Error {},
  ExperimentFinalizeService: vi.fn(),
  ExperimentFinalizeStateError: class MockError extends Error {},
  isInReviewMissingWorktreeSessionStartFailure: vi.fn(),
  normalizeAgentLogPaging: vi.fn(() => ({ limit: 100, offset: 0 })),
  renderAgentLogEntries: vi.fn(() => ""),
  buildTaskAgentLogReadText: vi.fn(() => ""),
  /*
  FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932):
  This barrel mock carried these nine keys TWICE. A later card appended the block it needed without
  noticing the identical block above, and an object literal keeps only the LAST declaration, so the first
  nine lines were dead code that read as configuration. RUFU-932 removed the dead copy; no value changed.
  `scripts/check-no-duplicate-test-object-keys.mjs` now reddens the class, which ESLint cannot reach
  because it global-ignores these test files on purpose.
  */
  workflowListParams: {},
  workflowGetParams: {},
  workflowValidateParams: {}, // FNXC:Round10 FN-7911 added this export to @fusion/engine barrel
  workflowSelectParams: {},
  workflowCreateParams: {},
  workflowUpdateParams: {},
  workflowDeleteParams: {},
  workflowSettingsParams: {},
  traitListParams: {},
}));

async function loadExtension() {
  const mod = await import("../extension.js");
  return mod.default;
}

const h = createPgExtensionHarness("fn-8094-gitlab");

async function setupTools() {
  await h.store().updateSettings({ gitlabAuthToken: "glpat_test", gitlabInstanceUrl: "https://gitlab.example.com" });
  const extension = await loadExtension();
  const api = createMockApi();
  extension({
    ...api,
    registerShortcut: vi.fn(),
    registerFlag: vi.fn(),
  } as any);
  return { cwd: h.rootDir(), tools: api.tools };
}

/*
FNXC:PostgresCutover 2026-07-16-05:40:
This GitLab extension suite runs on the shared PostgreSQL harness instead of the
removed inMemoryDb runtime. Its preserved tracking assertions require FN-8094
rowToTask hydration so imported GitLab provenance survives ordinary store reads.

FNXC:GitLabExtension 2026-07-02-00:00:
GitLab extension tools are HTTP API tools backed by configured GitLab token settings. They must expose project/group/MR schemas, create local GitLab source/tracking metadata, and never depend on a `glab` binary or real network.
*/
pgDescribe("extension GitLab import tools", () => {
  beforeAll(h.beforeAll);
  beforeEach(async () => {
    await h.beforeEach();
    vi.clearAllMocks();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h.afterEach();
  });
  afterAll(h.afterAll);

  it("registers browse/import tools for project issues, group issues, and merge requests", async () => {
    const { tools } = await setupTools();
    for (const name of [
      "fn_task_browse_gitlab_project_issues",
      "fn_task_import_gitlab_project_issues",
      "fn_task_browse_gitlab_group_issues",
      "fn_task_import_gitlab_group_issues",
      "fn_task_browse_gitlab_merge_requests",
      "fn_task_import_gitlab_merge_requests",
    ]) {
      expect(tools.get(name), name).toBeTruthy();
      expect(JSON.stringify(tools.get(name).parameters)).toContain(name.includes("group") ? "group" : "project");
      expect(tools.get(name).description).toMatch(/GitLab/);
    }
  });

  it("imports GitLab project, group, and MR resources with source and tracking metadata", async () => {
    const { cwd, tools } = await setupTools();
    const project = await tools.get("fn_task_import_gitlab_project_issues").execute("p", { project: "g/p", limit: 1 }, undefined, undefined, { cwd });
    const group = await tools.get("fn_task_import_gitlab_group_issues").execute("g", { group: "g", limit: 1 }, undefined, undefined, { cwd });
    const mr = await tools.get("fn_task_import_gitlab_merge_requests").execute("m", { project: "g/p", limit: 1 }, undefined, undefined, { cwd });

    expect(project.content[0].text).toContain("Imported 1 GitLab project issue tasks");
    expect(group.content[0].text).toContain("Imported 1 GitLab group issue tasks");
    expect(mr.content[0].text).toContain("Imported 1 GitLab merge request tasks");

    const tasks = await h.store().listTasks({ slim: false });
    expect(tasks.map((task) => task.sourceIssue?.provider)).toEqual(["gitlab", "gitlab", "gitlab"]);
    expect(tasks.map((task) => task.gitlabTracking?.item?.kind)).toEqual(["project_issue", "group_issue", "merge_request"]);
    expect(tasks.find((task) => task.gitlabTracking?.item?.kind === "group_issue")?.gitlabTracking?.item?.groupPath).toBe("g");
    expect(tasks.find((task) => task.gitlabTracking?.item?.kind === "merge_request")?.title).toMatch(/^Review MR !9:/);
  });

  it("returns human-readable auth errors without leaking token-like input", async () => {
    const { cwd, tools } = await setupTools();
    await h.store().updateSettings({ gitlabAuthToken: null as any });

    await expect(tools.get("fn_task_browse_gitlab_project_issues").execute("p", { project: "g/p" }, undefined, undefined, { cwd }))
      .resolves.toMatchObject({
        isError: true,
        details: { error: "GitLab auth requires a configured access token" },
      });
  });
});
