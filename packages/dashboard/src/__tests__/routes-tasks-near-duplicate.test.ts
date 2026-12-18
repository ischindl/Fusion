// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import * as core from "@fusion/core";
import * as engine from "@fusion/engine";
import { buildMarkerClearedReplanTaskPatch, TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION } from "@fusion/core";
import type { Column, Task, TaskStore } from "@fusion/core";
import { registerTaskWorkflowRoutes } from "../routes/register-task-workflow-routes.js";
import { request as performRequest } from "../test-request.js";
import { ApiError, sendErrorResponse } from "../api-error.js";

function mkTask(overrides: Partial<Task> & { id: string; description: string; column: Column }): Task {
  const now = new Date().toISOString();
  return {
    id: overrides.id,
    description: overrides.description,
    column: overrides.column,
    dependencies: [],
    createdAt: now,
    updatedAt: now,
    size: "M",
    subtasks: [],
    log: [],
    tags: [],
    blockedBy: [],
    source: { sourceType: "api" },
    ...overrides,
  } as Task;
}

function buildApp(seed: Task[], rootDir: string = process.cwd()) {
  const tasks = [...seed];
  const runtimeLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const store: Partial<TaskStore> = {
    searchTasks: vi.fn().mockImplementation(async (_query: string, options?: { includeArchived?: boolean }) =>
      options?.includeArchived ? tasks : tasks.filter((task) => task.column !== "archived"),
    ),
    listTasks: vi.fn().mockImplementation(async (options?: { includeArchived?: boolean }) =>
      options?.includeArchived ? tasks : tasks.filter((task) => task.column !== "archived"),
    ),
    findRecentTasksByContentFingerprint: vi.fn().mockImplementation(async (fingerprint: string) =>
      tasks.filter((task) => task.source?.sourceMetadata?.contentFingerprint === fingerprint),
    ),
    getSettingsFast: vi.fn().mockResolvedValue({ autoSummarizeTitles: false }),
    createTask: vi.fn().mockImplementation(async (input: { title?: string; description: string; source?: Task["source"] }) => {
      const created = mkTask({ id: `FN-${tasks.length + 100}`, title: input.title, description: input.description, column: "todo", source: input.source ?? { sourceType: "api" } });
      tasks.push(created);
      return created;
    }),
    getTask: vi.fn().mockImplementation(async (id: string) => tasks.find((task) => task.id === id) ?? null),
    getRootDir: () => rootDir,
    updateTask: vi.fn().mockImplementation(async (id: string, updates: Record<string, unknown>) => {
      const index = tasks.findIndex((task) => task.id === id);
      if (index < 0) throw new Error("Task not found");
      const current = tasks[index];
      const sourceMetadataPatch = updates.sourceMetadataPatch as Record<string, unknown> | undefined;
      const next = {
        ...current,
        ...updates,
        ...(sourceMetadataPatch
          ? { sourceMetadata: { ...(current.sourceMetadata ?? {}), ...sourceMetadataPatch } }
          : {}),
      };
      tasks[index] = next;
      return next;
    }),
    logEntry: vi.fn().mockResolvedValue(undefined),
    recordActivity: vi.fn().mockResolvedValue(undefined),
  };

  const router = express.Router();
  registerTaskWorkflowRoutes({
    router,
    store: store as TaskStore,
    options: {},
    runtimeLogger: runtimeLogger as never,
    planningLogger: runtimeLogger as never,
    chatLogger: runtimeLogger as never,
    getProjectIdFromRequest: () => undefined,
    getScopedStore: async () => store as TaskStore,
    getProjectContext: async () => ({ store: store as TaskStore, engine: undefined, projectId: "p-1" }),
    prioritizeProjectsForCurrentDirectory: (projects) => projects,
    emitRemoteRouteDiagnostic: () => {},
    emitAuthSyncAuditLog: () => {},
    parseScopeParam: () => undefined,
    resolveAutomationStore: () => ({}) as never,
    resolveRoutineStore: () => ({}) as never,
    resolveRoutineRunner: () => ({}) as never,
    registerDispose: () => {},
    dispose: () => {},
    rethrowAsApiError: (error: unknown): never => {
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, error instanceof Error ? error.message : "Internal server error");
    },
  }, {
    runtimeLogger: { error: vi.fn(), warn: runtimeLogger.warn },
    upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value) => (typeof value === "string" ? value : undefined),
    normalizeModelSelectionPair: (provider, modelId) => ({ provider: provider ?? null, modelId: modelId ?? null }),
    runGitCommand: async () => "",
    trimTaskDetailActivityLog: (task) => task,
    triggerCommentWakeForAssignedAgent: async () => {},
  });

  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof ApiError) {
      sendErrorResponse(res, error.statusCode, error.message, { details: error.details });
      return;
    }
    sendErrorResponse(res, 500, error instanceof Error ? error.message : "Internal server error");
  });

  return { app, tasks, runtimeLogger, store };
}

describe("routes /api/tasks near duplicate", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const routeSeed = mkTask({
    id: "FN-5144",
    title: "Create PR routes missing handlers",
    description: "Telemetry stream from staging parser indicates transport omissions. Missing paths: /api/tasks/:id/pr/options, /api/tasks/:id/pr/preflight, /api/tasks/:id/pr/generate-metadata in register-git-github.ts. Extra context: websocket jitter artifact, markdown sanitizer mismatch, scheduler heartbeat skew.",
    column: "todo",
  });

  const routeIncoming = {
    title: "Missing handlers for create PR routes",
    description: "Customer bug report with shell reproducer: GET /api/tasks/:id/pr/options, GET /api/tasks/:id/pr/preflight, POST /api/tasks/:id/pr/generate-metadata all return 404. Additional notes reference auth nonce parity, cache priming drift, and upstream webhook envelope differences.",
  };

  const reviewSeed = mkTask({
    id: "FN-5145",
    title: "TaskReviewTab create PR button no-op",
    description: "Review pipeline regression: TaskReviewTab.tsx action fires analytics but PrCreateModal never mounts. Includes unrelated notes on markdown hydration, audit panel clipping, and timeline compaction.",
    column: "todo",
  });

  const reviewIncoming = {
    title: "Create PR button no-op in TaskReviewTab",
    description: "Observed in QA replay: click handler executes in TaskReviewTab.tsx yet PrCreateModal is absent. Report also mentions artifact retention toggles, branch badge repaint, and virtualized list reflow.",
  };

  it("reproduces FN-5144 -> FN-5149 with near-duplicate reason and shared tokens", async () => {
    vi.spyOn(core, "findDuplicateMatches").mockReturnValue([]);
    const { app, tasks } = buildApp([routeSeed]);
    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify(routeIncoming), { "content-type": "application/json" });
    expect(res.status).toBe(409);
    const match = (res.body as { details: { matches: Array<{ id: string; reason: string; sharedTokens: string[] }> } }).details.matches[0];
    expect(match.id).toBe("FN-5144");
    expect(match.reason).toBe("near-duplicate-intent");
    expect(match.sharedTokens.filter((token) => token.includes("/pr/")).length).toBeGreaterThanOrEqual(2);
    expect(tasks).toHaveLength(1);
  });

  it("reproduces FN-5145 -> FN-5150 near-duplicate block", async () => {
    vi.spyOn(core, "findDuplicateMatches").mockReturnValue([]);
    const { app, tasks } = buildApp([reviewSeed]);
    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify(reviewIncoming), { "content-type": "application/json" });
    expect(res.status).toBe(409);
    const match = (res.body as { details: { matches: Array<{ id: string; reason: string }> } }).details.matches[0];
    expect(match).toMatchObject({ id: "FN-5145", reason: "near-duplicate-intent" });
    expect(tasks).toHaveLength(1);
  });

  it.each(["done", "archived"] as const)("ignores a %s near-duplicate when the dashboard user creates the task", async (column) => {
    vi.spyOn(core, "findDuplicateMatches").mockReturnValue([]);
    const { app, tasks } = buildApp([{ ...reviewSeed, column }]);

    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({
      ...reviewIncoming,
      source: { sourceType: "dashboard_ui" },
    }), { "content-type": "application/json" });

    expect(res.status).toBe(201);
    expect(tasks).toHaveLength(2);
  });

  it.each(["done", "archived"] as const)("ignores a %s near-duplicate from a programmatic source", async (column) => {
    vi.spyOn(core, "findDuplicateMatches").mockReturnValue([]);
    const { app, tasks } = buildApp([{ ...reviewSeed, column }]);

    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({
      ...reviewIncoming,
      source: { sourceType: "api" },
    }), { "content-type": "application/json" });

    expect(res.status).toBe(201);
    expect(tasks).toHaveLength(2);
  });

  it("acknowledgedDuplicates bypasses", async () => {
    const { app, tasks } = buildApp([routeSeed]);
    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({ ...routeIncoming, acknowledgedDuplicates: ["FN-5144"] }), { "content-type": "application/json" });
    expect(res.status).toBe(201);
    expect(tasks).toHaveLength(2);
    expect((res.body as Task).source?.sourceMetadata?.acknowledgedDuplicateIds).toEqual(["FN-5144"]);
  });

  it("bypassDuplicateCheck bypasses", async () => {
    const { app, tasks } = buildApp([routeSeed]);
    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({ ...routeIncoming, bypassDuplicateCheck: true }), { "content-type": "application/json" });
    expect(res.status).toBe(201);
    expect(tasks).toHaveLength(2);
  });

  it("generic-large-file overlap alone does not fire", async () => {
    const { app, tasks } = buildApp([
      mkTask({
        id: "FN-7001",
        title: "Fix PR comments pagination bug",
        description: "Update register-git-github.ts to page PR comments with cursor bounds only.",
        column: "todo",
      }),
    ]);

    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({
      title: "Add PR merge auto-rebase option",
      description: "Implement merge auto-rebase handling in register-git-github.ts without changing comment pagination.",
    }), { "content-type": "application/json" });

    expect(res.status).toBe(201);
    expect(tasks).toHaveLength(2);
  });

  it("outside 7-day window does not fire", async () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const { app, tasks } = buildApp([
      mkTask({
        id: "FN-9001",
        title: "Provision transport wiring for legacy routes",
        description: "Missing only /api/tasks/:id/pr/options, /api/tasks/:id/pr/preflight, /api/tasks/:id/pr/generate-metadata.",
        column: "todo",
        createdAt: old,
        updatedAt: old,
      }),
    ]);
    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({
      title: "Re-enable review initiation workflow",
      description: "Calls depend on /api/tasks/:id/pr/options, /api/tasks/:id/pr/preflight, and /api/tasks/:id/pr/generate-metadata route handlers.",
    }), { "content-type": "application/json" });
    expect(res.status).toBe(201);
    expect(tasks).toHaveLength(2);
  });

  it("deterministic exact match wins over near-duplicate", async () => {
    const title = routeIncoming.title;
    const description = routeIncoming.description;
    const fingerprint = core.computeContentFingerprint({ title, description }) as string;
    const { app } = buildApp([
      mkTask({
        id: "FN-8001",
        title,
        description,
        column: "todo",
        source: { sourceType: "api", sourceMetadata: { contentFingerprint: fingerprint } },
      }),
    ]);

    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({ title, description }), { "content-type": "application/json" });
    expect(res.status).toBe(409);
    const match = (res.body as { details: { matches: Array<{ id: string; deterministic?: boolean; reason?: string }> } }).details.matches[0];
    expect(match).toMatchObject({ id: "FN-8001", deterministic: true });
    expect(match.reason).toBeUndefined();
  });

  it.each([
    ["no proposal claim", undefined],
    ["an unrelated proposal claim", "recommendation:FN-1:rec-1"],
  ])("blocks an ordinary deterministic duplicate with %s", async (_label, proposalClaimId) => {
    const title = routeIncoming.title;
    const description = routeIncoming.description;
    const fingerprint = core.computeContentFingerprint({ title, description }) as string;
    const { app, tasks } = buildApp([
      mkTask({
        id: "FN-8002",
        title,
        description,
        column: "todo",
        proposalClaimId,
        source: { sourceType: "api", sourceMetadata: { contentFingerprint: fingerprint } },
      }),
    ]);

    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({ title, description }), { "content-type": "application/json" });

    expect(res.status).toBe(409);
    const match = (res.body as { details: { matches: Array<{ id: string; deterministic?: boolean; reason?: string }> } }).details.matches[0];
    expect(match).toMatchObject({ id: "FN-8002", deterministic: true });
    expect(match.reason).toBeUndefined();
    expect(tasks).toHaveLength(1);
  });

  it.each(["done", "archived"] as const)("allows an ordinary deterministic create when the canonical is %s", async (column) => {
    const title = routeIncoming.title;
    const description = routeIncoming.description;
    const fingerprint = core.computeContentFingerprint({ title, description }) as string;
    const { app, tasks } = buildApp([
      mkTask({
        id: "FN-8003",
        title,
        description,
        column,
        source: { sourceType: "api", sourceMetadata: { contentFingerprint: fingerprint } },
      }),
    ]);

    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify({ title, description }), { "content-type": "application/json" });

    expect(res.status).toBe(201);
    expect(tasks).toHaveLength(2);
  });

  it("fails open when intent extraction throws", async () => {
    const extractorSpy = vi.spyOn(core, "extractIntentSignature").mockImplementation(() => {
      throw new Error("boom");
    });
    const { app, tasks, runtimeLogger } = buildApp([]);
    const res = await performRequest(app, "POST", "/api/tasks", JSON.stringify(routeIncoming), { "content-type": "application/json" });
    expect(res.status).toBe(201);
    expect(tasks).toHaveLength(1);
    expect(extractorSpy).toHaveBeenCalled();
    expect(runtimeLogger.warn).toHaveBeenCalledWith(
      "Near-duplicate intent guard failed; proceeding",
      expect.objectContaining({ error: "boom" }),
    );
  });

  it("PATCH Keep resumes a triage-marker duplicate for real planning", async () => {
    /*
    FNXC:DuplicateKeepReplan 2026-12-18-18:30 (RUFU-709):
    The sanctioned shape: a triage-marker Keep releases to needs-replan with durable feedback and an
    incremented clear count — NEVER status:null, which is the scheduler's planning-finished signal.
    This test failed on the pre-fix shape (status:null, no clear count, no feedback line) recorded at
    Step 0, which is the symptom reproduction.
    */
    const seeded = mkTask({
      id: "FN-6002",
      title: "Triage marker duplicate",
      description: "Test candidate",
      column: "triage",
      paused: true,
      pausedReason: "duplicate-decision-required",
      sourceMetadata: { nearDuplicateOf: "FN-1000", duplicateSource: "triage-marker" },
    });
    const { app, tasks, store } = buildApp([seeded]);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6002",
      JSON.stringify({ dismissNearDuplicate: true }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(200);
    const stored = tasks[0]!;
    expect((res.body as Task)).toMatchObject({ paused: false, pausedReason: null, status: "needs-replan", error: null });
    expect(stored).toMatchObject({ paused: false, pausedReason: null, status: "needs-replan", error: null });
    // The forbidden value: status:null must NEVER come back from this path.
    expect(stored.status).not.toBeNull();
    expect(stored.sourceMetadata).toMatchObject({
      nearDuplicateOf: "FN-1000",
      duplicateSource: "triage-marker",
      nearDuplicateDismissed: true,
      duplicateMarkerClearCount: 1,
    });
    // Durable re-specification feedback, logged before the state write (triage's reference order).
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-6002",
      TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION,
      expect.stringContaining("FN-1000"),
    );
    expect((store.logEntry as ReturnType<typeof vi.fn>).mock.calls.some(
      ([, action, feedback]) => action === TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION && typeof feedback === "string" && feedback.includes("Do not re-emit"),
    )).toBe(true);
  });

  it("PATCH Keep with a caller-supplied status:null still lands needs-replan (sanctioned patch wins)", async () => {
    const seeded = mkTask({
      id: "FN-6003",
      title: "Triage marker duplicate",
      description: "Test candidate",
      column: "triage",
      paused: true,
      pausedReason: "duplicate-decision-required",
      sourceMetadata: { nearDuplicateOf: "FN-1000", duplicateSource: "triage-marker" },
    });
    const { app, tasks } = buildApp([seeded]);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6003",
      JSON.stringify({ status: null, dismissNearDuplicate: true }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(200);
    expect(tasks[0]).toMatchObject({ status: "needs-replan", paused: false, pausedReason: null, error: null });
    expect(tasks[0]!.status).not.toBeNull();
  });

  it("PATCH Keep releases a cleared-marker shape (no nearDuplicateOf) without storing null fields", async () => {
    /*
    FNXC:DuplicateKeepReplan 2026-12-18-18:30 (RUFU-709):
    branch-group-ops.ts inactive-canonical cleanup strips nearDuplicateOf but not duplicateSource, so a
    paused triage-marker hold with NO canonical id exists. It must release to needs-replan, and the
    sourceMetadataPatch merge must OMIT nearDuplicateOf (a null-valued field would be stored literally).
    */
    const seeded = mkTask({
      id: "FN-6004",
      title: "Triage marker duplicate",
      description: "Test candidate",
      column: "triage",
      paused: true,
      pausedReason: "duplicate-decision-required",
      sourceMetadata: { duplicateSource: "triage-marker" },
    });
    const { app, tasks, store } = buildApp([seeded]);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6004",
      JSON.stringify({ dismissNearDuplicate: true }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(200);
    expect(tasks[0]).toMatchObject({ status: "needs-replan", paused: false, pausedReason: null, error: null });
    expect("nearDuplicateOf" in (tasks[0]!.sourceMetadata ?? {})).toBe(false);
    expect(tasks[0]!.sourceMetadata).toMatchObject({
      duplicateSource: "triage-marker",
      nearDuplicateDismissed: true,
      duplicateMarkerClearCount: 1,
    });
    // The null-id feedback still instructs a full PROMPT.md and names no canonical.
    expect((store.logEntry as ReturnType<typeof vi.fn>).mock.calls.some(
      ([, action, feedback]) => action === TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION && typeof feedback === "string" && !feedback.includes("FN-") && feedback.includes("PROMPT.md"),
    )).toBe(true);
  });

  it("PATCH Keep twice increments duplicateMarkerClearCount (the bounded clear count)", async () => {
    const seeded = mkTask({
      id: "FN-6005",
      title: "Triage marker duplicate",
      description: "Test candidate",
      column: "triage",
      paused: true,
      pausedReason: "duplicate-decision-required",
      sourceMetadata: { nearDuplicateOf: "FN-1000", duplicateSource: "triage-marker", duplicateMarkerClearCount: 1 },
    });
    const { app, tasks } = buildApp([seeded]);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6005",
      JSON.stringify({ dismissNearDuplicate: true }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(200);
    expect(tasks[0]!.sourceMetadata).toMatchObject({ duplicateMarkerClearCount: 2 });
  });

  it("PATCH Keep on a triage-marker card with an unrelated pausedReason clears only the dismissal flag", async () => {
    const seeded = mkTask({
      id: "FN-6006",
      title: "Triage marker duplicate",
      description: "Test candidate",
      column: "triage",
      paused: true,
      pausedReason: "operator",
      sourceMetadata: { nearDuplicateOf: "FN-1000", duplicateSource: "triage-marker" },
    });
    const { app, tasks, store } = buildApp([seeded]);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6006",
      JSON.stringify({ dismissNearDuplicate: true }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(200);
    // Pause and status untouched: only a duplicate-decision-required pause is this lane's to release.
    expect(tasks[0]).toMatchObject({ paused: true, pausedReason: "operator" });
    expect(tasks[0]!.status).toBeUndefined();
    expect(tasks[0]!.sourceMetadata).toMatchObject({ nearDuplicateDismissed: true });
    expect("duplicateMarkerClearCount" in (tasks[0]!.sourceMetadata ?? {})).toBe(false);
    expect((store.logEntry as ReturnType<typeof vi.fn>).mock.calls.some(
      ([, action]) => action === TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION,
    )).toBe(false);
  });

  it("PATCH Keep on a prompt-sourced explicit marker removes PROMPT.md and releases to needs-replan", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "rufu-709-prompt-"));
    const taskDir = join(rootDir, ".fusion", "tasks", "FN-6007");
    await mkdir(taskDir, { recursive: true });
    const promptPath = join(taskDir, "PROMPT.md");
    // The explicit-marker parser treats a redirect-only PROMPT.md (one DUPLICATE: line, nothing else)
    // as the marker source; any other content is not an explicit marker.
    await writeFile(promptPath, "DUPLICATE: FN-1000\n", "utf-8");

    const seeded = mkTask({
      id: "FN-6007",
      title: "Prompt marker duplicate",
      description: "Test candidate",
      column: "triage",
      paused: true,
      pausedReason: "duplicate-decision-required",
      sourceMetadata: { nearDuplicateOf: "FN-1000", duplicateSource: "triage-marker" },
    });
    const { app, tasks, store } = buildApp([seeded], rootDir);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6007",
      JSON.stringify({ dismissNearDuplicate: true }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(200);
    expect(tasks[0]).toMatchObject({ status: "needs-replan", paused: false, pausedReason: null, error: null });
    expect(tasks[0]!.sourceMetadata).toMatchObject({
      nearDuplicateOf: "FN-1000",
      nearDuplicateDismissed: true,
      duplicateMarkerClearCount: 1,
    });
    // The post-update prompt-sourced cleanup still removes the redirect-only PROMPT.md.
    await expect(access(promptPath)).rejects.toThrow();
    expect((store.logEntry as ReturnType<typeof vi.fn>).mock.calls.some(
      ([, action]) => action === TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION,
    )).toBe(true);
  });

  it("PATCH Keep persists the same field set the engine writers persist (parity)", async () => {
    /*
    FNXC:DuplicateKeepReplan 2026-12-18-18:30 (RUFU-709):
    The route and the engine writers (triage clearDuplicateMarkerForReplan, self-healing
    Keep-acknowledged recovery) must persist ONE field set, computed here from the SAME shared builder
    they import, so drift fails on either side rather than silently splitting the contract.
    */
    const seeded = mkTask({
      id: "FN-6008",
      title: "Triage marker duplicate",
      description: "Test candidate",
      column: "triage",
      paused: true,
      pausedReason: "duplicate-decision-required",
      sourceMetadata: { nearDuplicateOf: "FN-1000", duplicateSource: "triage-marker" },
    });
    const { app, tasks } = buildApp([seeded]);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6008",
      JSON.stringify({ dismissNearDuplicate: true }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(200);
    const expected = buildMarkerClearedReplanTaskPatch("FN-1000", 0);
    const stored = tasks[0]!;
    // The named literals the engine suites (self-healing-stale-duplicate-decision, triage-explicit-duplicate-marker)
    // pin, restated here so a builder rename or value change breaks BOTH sides.
    expect(stored.status).toBe("needs-replan");
    expect(stored.paused).toBe(false);
    expect(stored.pausedReason).toBeNull();
    expect(stored.error).toBeNull();
    expect(stored.sourceMetadata).toMatchObject({
      duplicateSource: "triage-marker",
      nearDuplicateDismissed: true,
      duplicateMarkerClearCount: expected.sourceMetadataPatch.duplicateMarkerClearCount,
    });
    // Every field the shared builder produces is present on the persisted row.
    expect(stored.status).toBe(expected.status);
    expect(stored.paused).toBe(expected.paused);
    expect(stored.pausedReason).toBe(expected.pausedReason);
    expect(stored.error).toBe(expected.error);
  });

  it("structural ratchet: no status:null assignment remains reachable from the dismissNearDuplicate branch", () => {
    /*
    FNXC:DuplicateKeepReplan 2026-12-18-18:30 (RUFU-709):
    A code-construct guard, not a comment assertion: the region of the route between the
    dismissNearDuplicate branch opening and the scopedStore.updateTask call must contain no
    `updates.status = null` assignment and must build the patch with the shared builder. Sliced by the
    two bounded anchors so the legitimate `if (hasBodyField("status")) updates.status = validatedStatus;`
    above the branch and the unrelated assignee-user `updates.status = null;` below it are not flagged.
    */
    const routePath = fileURLToPath(new URL("../routes/register-task-workflow-routes.ts", import.meta.url));
    const source = readFileSync(routePath, "utf-8");
    const branchStart = source.indexOf("if (dismissNearDuplicate === true) {");
    const updateCall = source.indexOf("const task = await scopedStore.updateTask(req.params.id, updates);");
    expect(branchStart, "dismissNearDuplicate branch anchor must exist").toBeGreaterThan(-1);
    expect(updateCall, "scopedStore.updateTask anchor must exist").toBeGreaterThan(branchStart);
    const region = source.slice(branchStart, updateCall);
    expect(region).not.toMatch(/updates\.status\s*=\s*null/);
    expect(region).toContain("buildMarkerClearedReplanTaskPatch(");
    expect(region).toContain("buildKeepDuplicateClearFeedback(");
    expect(region).toContain("TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION");
  });

  it("PATCH dismissNearDuplicate applies sourceMetadataPatch merge", async () => {
    const seeded = mkTask({
      id: "FN-6001",
      title: "Near duplicate candidate",
      description: "Test candidate",
      column: "todo",
      sourceMetadata: { nearDuplicateOf: "FN-1000" },
    });
    const { app, tasks, store } = buildApp([seeded]);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6001",
      JSON.stringify({ dismissNearDuplicate: true }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(200);
    expect((res.body as Task).sourceMetadata).toMatchObject({
      nearDuplicateOf: "FN-1000",
      nearDuplicateDismissed: true,
    });
    expect(tasks[0]?.sourceMetadata).toMatchObject({
      nearDuplicateOf: "FN-1000",
      nearDuplicateDismissed: true,
    });
    // A plain near-duplicate dismissal (no hold, no triage marker) must NOT touch status/pause and
    // must NOT write the re-specification feedback line.
    expect((res.body as Task).status).toBeUndefined();
    expect((store.logEntry as ReturnType<typeof vi.fn>).mock.calls.some(
      ([, action]) => action === TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION,
    )).toBe(false);
  });

  it("PATCH external-checkout persists one clean Git checkout for execution and review", async () => {
    const inspection = vi.spyOn(engine, "inspectExternalGitCheckout").mockResolvedValue({
      valid: true,
      checkoutPath: "/tmp/external-runtime",
      branch: "local/runtime-fixes",
    });
    const seeded = mkTask({
      id: "FN-6097",
      title: "External runtime task",
      description: "Implement in a supported external checkout",
      column: "todo",
    });
    const { app, tasks } = buildApp([seeded]);

    const res = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6097/external-checkout",
      JSON.stringify({ checkoutPath: "/tmp/external-runtime" }),
      { "content-type": "application/json" },
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(inspection).toHaveBeenCalledWith("/tmp/external-runtime", {
      requireClean: true,
    });
    expect((res.body as Task).sourceMetadata).toMatchObject({
      externalExecutionCheckout: "/tmp/external-runtime",
      externalExecutionBranch: "local/runtime-fixes",
      externalReviewCheckout: "/tmp/external-runtime",
    });
    expect((res.body as Task).sourceMetadata?.externalExecutionCheckout).toBe("/tmp/external-runtime");
    expect((res.body as Task).sourceMetadata?.externalExecutionBranch).toBe("local/runtime-fixes");
    expect((res.body as Task).sourceMetadata?.externalReviewCheckout).toBe("/tmp/external-runtime");
    expect(tasks[0]?.sourceMetadata).toMatchObject((res.body as Task).sourceMetadata ?? {});

    inspection.mockResolvedValueOnce({ valid: false, reason: "checkoutPath must be clean before routing" });
    const dirty = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6097/external-checkout",
      JSON.stringify({ checkoutPath: "/tmp/external-runtime" }),
      { "content-type": "application/json" },
    );
    expect(dirty.status).toBe(400);

    const cleared = await performRequest(
      app,
      "PATCH",
      "/api/tasks/FN-6097/external-checkout",
      JSON.stringify({ checkoutPath: null }),
      { "content-type": "application/json" },
    );
    expect(cleared.status).toBe(200);
    expect((cleared.body as Task).sourceMetadata).toMatchObject({
      externalExecutionCheckout: null,
      externalExecutionBranch: null,
      externalReviewCheckout: null,
    });
  });
});
