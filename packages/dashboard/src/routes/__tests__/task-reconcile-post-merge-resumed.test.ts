// @vitest-environment node

/*
FNXC:PostMergeRecovery 2026-12-02-01:52 (RUFU-465 Step 3):
`POST /api/tasks/:id/reconcile-landed-review` decides operator-visible success or refusal from ONE
`outcome` membership test, and `resumed` is in that list because a re-seeded post-merge gate is a recovery
that happened, not a rejection. Nothing pinned that membership. The list already had to be widened twice
(RUFU-357's workspace discharge, RUFU-384's commit-free discharge) and each widening was pinned when it
landed; the post-merge arm predates this file and was never pinned, so a future edit that trims the list
would quietly turn "the gate was re-seeded, go look at it" into a 409 — an operator retrying a reconcile
that had already succeeded, which is the RUFU-306 read this route exists to avoid.

The guard rail is the other half: a deferral must still read as a refusal. The route owns no decision logic —
the body is the fence's own result — so the assertion is about status and pass-through, never about the route
inventing a verdict.

The fence is stubbed at its existing injectable seam (`resolveSelfHealingManager`), the same harness
`task-reconcile-commit-free.test.ts` uses, so the route's own decision is the only subject.
*/

import express from "express";
import { describe, expect, it, vi } from "vitest";
import { registerTaskWorkflowRoutes } from "../register-task-workflow-routes.js";
import { request } from "../../test-request.js";

const reconcileLandedReviewTask = vi.fn();
const getTask = vi.fn();

function appFor() {
  const router = express.Router();
  registerTaskWorkflowRoutes(
    {
      router,
      store: {} as never,
      options: {} as never,
      getProjectContext: async () => ({
        store: { getTask },
        projectId: "project-1",
        projectPath: process.cwd(),
      }),
      rethrowAsApiError: (error: unknown) => {
        throw error;
      },
    } as never,
    {
      runtimeLogger: { child: () => ({ warn: vi.fn() }), warn: vi.fn() },
      upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
      resolveSelfHealingManager: () => ({ reconcileLandedReviewTask }),
    } as never,
  );
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  return app;
}

async function reconcile() {
  getTask.mockResolvedValue({ id: "RUFU-306", column: "in-review", status: null, branch: "fusion/rufu-306" });
  return request(appFor(), "POST", "/api/tasks/RUFU-306/reconcile-landed-review", "", {});
}

describe("reconcile-landed-review route reports a post-merge re-seed", () => {
  it("answers 200 for `resumed` and passes the fence's own result through", async () => {
    reconcileLandedReviewTask.mockResolvedValue({
      outcome: "resumed",
      gateId: "post-merge-verification",
      attempt: 1,
    });

    const response = await reconcile();

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: "resumed", gateId: "post-merge-verification", attempt: 1 });
    // A re-seed is not a delivery verdict: the route cannot make the body claim a merge it never measured.
    expect(response.body).not.toHaveProperty("sha");
    expect(response.body).not.toHaveProperty("strategy");
  });

  it("still answers 409 for the not-idle deferral, which is a wait and not a recovery", async () => {
    reconcileLandedReviewTask.mockResolvedValue({
      outcome: "raced",
      reason: "post-merge-continuation-not-idle",
    });

    const response = await reconcile();

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ outcome: "raced", reason: "post-merge-continuation-not-idle" });
  });

  it("asks the fence for a manual reconcile that does not require auto-merge eligibility", async () => {
    reconcileLandedReviewTask.mockResolvedValue({ outcome: "resumed", gateId: "post-merge-verification", attempt: 1 });

    await reconcile();

    // The operator endpoint is reachable on a card with auto-merge off, and the source is what makes the
    // audit trail distinguish an operator click from a sweep pass.
    expect(reconcileLandedReviewTask).toHaveBeenCalledWith("RUFU-306", {
      source: "manual",
      requireAutoMergeEligible: false,
    });
  });
});
