// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import express from "express";
import { registerTaskWorkflowRoutes } from "../routes/register-task-workflow-routes.js";
import { request } from "../test-request.js";
import { ApiError, sendErrorResponse } from "../api-error.js";

function buildApp(engine: { getPreMergeAdmissionDecision: (taskId: string) => Promise<unknown> } | null) {
  const router = express.Router();
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  registerTaskWorkflowRoutes({
    router,
    store: {} as never,
    options: {},
    runtimeLogger: logger,
    planningLogger: logger,
    chatLogger: logger,
    getProjectIdFromRequest: () => undefined,
    getScopedStore: async () => ({}) as never,
    getProjectContext: async () => ({ store: { getTask: async () => ({ id: "FN-9527" }) }, engine: engine ?? undefined, projectId: "project-a" }),
    prioritizeProjectsForCurrentDirectory: (projects: unknown[]) => projects,
    emitRemoteRouteDiagnostic: () => {},
    emitAuthSyncAuditLog: () => {},
    parseScopeParam: () => undefined,
    resolveAutomationStore: () => ({}) as never,
    resolveRoutineStore: () => ({}) as never,
    resolveRoutineRunner: () => ({}) as never,
    registerDispose: () => {},
    dispose: () => {},
    rethrowAsApiError: (error: unknown): never => { throw error; },
  } as never, {
    runtimeLogger: logger,
    upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value: unknown) => typeof value === "string" ? value : undefined,
    normalizeModelSelectionPair: (provider?: string, modelId?: string) => ({ provider: provider ?? null, modelId: modelId ?? null }),
    runGitCommand: async () => "",
    trimTaskDetailActivityLog: (item: unknown) => item,
    triggerCommentWakeForAssignedAgent: async () => {},
  } as never);
  const app = express();
  app.use("/api", router);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const apiError = error instanceof ApiError ? error : new ApiError(500, String(error));
    sendErrorResponse(res, apiError.statusCode, apiError.message, { details: apiError.details });
  });
  return app;
}

describe("GET /tasks/:id/workflow-admission", () => {
  it("returns the engine-owned stale-content decision instead of approving a passed raw row", async () => {
    const getPreMergeAdmissionDecision = vi.fn(async () => ({
      gate: { requiredPreMergeStepIds: new Set(["code-review"]), resolution: "selection" },
      decision: {
        allApproved: false,
        gates: [{
          workflowStepId: "code-review",
          state: "stale-content",
          selectedResult: {
            workflowStepId: "code-review",
            status: "passed",
            verdict: "APPROVE",
            reviewInputFingerprint: "old-content",
          },
        }],
      },
    }));

    const response = await request(buildApp({ getPreMergeAdmissionDecision }), "GET", "/api/tasks/FN-9527/workflow-admission");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      allApproved: false,
      requiredGateIds: ["code-review"],
      resolution: "selection",
      gates: [{ workflowStepId: "code-review", state: "stale-content" }],
    });
    expect(getPreMergeAdmissionDecision).toHaveBeenCalledWith("FN-9527");
  });

  /*
  FNXC:WorkflowAdmissionReadCause 2026-12-03-15:10 (RUFU-1322 item 3):
  All three refusal arms of this route used to answer the identical body
  `{ allApproved: false, gates: [], requiredGateIds: [], resolution: "read-failed" }`. Two of them never
  read anything at all — one had no engine handle in this process, one had an admission decision that
  threw — and the third is the core selection read. A card measured in production (STAS-511) answered
  that body with no cause, so the operator could not tell "restart the daemon" from "the database refused
  a statement". These three cases are the three shapes, asserted apart from each other.
  */
  it("names an absent engine handle as `unavailable` rather than as a failed read", async () => {
    const response = await request(buildApp(null), "GET", "/api/tasks/FN-9527/workflow-admission");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      resolution: "read-failed",
      readFailure: { reader: "engine-handle", kind: "unavailable" },
    });
  });

  it("classifies a throwing admission decision instead of reporting a bare read-failed", async () => {
    const getPreMergeAdmissionDecision = vi.fn(async () => {
      throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "57014" });
    });

    const response = await request(buildApp({ getPreMergeAdmissionDecision }), "GET", "/api/tasks/FN-9527/workflow-admission");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      resolution: "read-failed",
      readFailure: { reader: "admission-decision", kind: "refused" },
    });
    expect(JSON.stringify(response.body)).not.toContain("57014");
  });

  it("forwards the cause the core helper classified, beside the unchanged `resolution`", async () => {
    const getPreMergeAdmissionDecision = vi.fn(async () => ({
      gate: {
        requiredPreMergeStepIds: new Set<string>(),
        resolution: "read-failed",
        readFailure: { reader: "workflow-selection", kind: "connection" },
      },
      decision: { allApproved: false, gates: [] },
    }));

    const response = await request(buildApp({ getPreMergeAdmissionDecision }), "GET", "/api/tasks/FN-9527/workflow-admission");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      resolution: "read-failed",
      readFailure: { reader: "workflow-selection", kind: "connection" },
    });
  });

  it("adds no readFailure key to a healthy admission answer", async () => {
    const getPreMergeAdmissionDecision = vi.fn(async () => ({
      gate: { requiredPreMergeStepIds: new Set(["code-review"]), resolution: "selection" },
      decision: { allApproved: true, gates: [] },
    }));

    const response = await request(buildApp({ getPreMergeAdmissionDecision }), "GET", "/api/tasks/FN-9527/workflow-admission");

    expect(response.status).toBe(200);
    expect(response.body.readFailure).toBeUndefined();
  });
});
