/*
FNXC:ReviewNothingToReview 2026-12-16-04:18 (RUFU-1263):
The injected-probe table for the delivery classifier and the composed census resolver. Every case drives the
PURE classification and the resolver with injected probes, so no case needs git, a store, or a clock beyond
the bounded-hang case (which uses a real 10 ms bound, well inside the fast-test budget).

The positive controls are the point: a divergent branch, an unaskable repository, an absent branch, a card
with one recorded gate row, and a card whose only row is superseded must ALL keep the card a review
candidate. Collapsing any of those into `nothing-to-review` is the over-refusal failure mode this card's
predicate must never exhibit.
*/
import { describe, expect, it } from "vitest";
import type { Task, WorkflowStepResult } from "@fusion/core";
import {
  classifyReviewDelivery,
  resolveReviewDeliveryState,
  REVIEW_DELIVERY_CODES,
  REVIEW_DELIVERY_OWNERS,
  type ReviewDeliveryDeps,
  type ReviewDeliveryTaskInput,
} from "../review/review-delivery-state.js";

function card(patch: Record<string, unknown> = {}): ReviewDeliveryTaskInput {
  return {
    id: "RUFU-1242",
    branch: "fusion/rufu-1242",
    noCommitsExpected: false,
    workflowStepResults: [],
    ...patch,
  } as unknown as ReviewDeliveryTaskInput;
}

function gateRow(status: WorkflowStepResult["status"], supersededAt: string | null = null): WorkflowStepResult {
  return {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    status,
    supersededAt,
  } as WorkflowStepResult;
}

/** Probe fixtures: each returns the canned answer and counts its invocations. */
function probes(answers: {
  presence?: "present" | "absent" | "unknown";
  containment?: { verdict: "contained" | "divergent" | "unknown"; uniqueCommitCount?: number };
  integration?: string;
}) {
  const calls = { presence: 0, containment: 0, integration: 0 };
  const deps: Partial<ReviewDeliveryDeps> = {
    probePresence: async () => {
      calls.presence += 1;
      return answers.presence ?? "present";
    },
    probeContainment: async () => {
      calls.containment += 1;
      return {
        verdict: answers.containment?.verdict ?? "contained",
        uniqueCommitCount: answers.containment?.uniqueCommitCount ?? 0,
      };
    },
    resolveIntegrationBranchImpl: (async () => {
      calls.integration += 1;
      return answers.integration ?? "main";
    }) as ReviewDeliveryDeps["resolveIntegrationBranchImpl"],
  };
  return { calls, deps };
}

describe("classifyReviewDelivery: the closed conjunction", () => {
  it("declares nothing-to-review only on proven-zero delivery AND zero recorded gate rows", () => {
    expect(classifyReviewDelivery({ census: "proven-zero", enabledGateIds: ["code-review"], workflowStepResults: [] }))
      .toEqual({ code: "nothing-to-review", owner: "execution-reentry" });
  });

  it("never declares the class when the census is not proven-zero", () => {
    for (const census of ["has-delivery", "unknown"] as const) {
      expect(classifyReviewDelivery({ census, enabledGateIds: ["code-review"], workflowStepResults: [] }))
        .toEqual({ code: census, owner: "nobody" });
    }
  });

  it("never declares the class when any enabled gate carries a non-superseded row", () => {
    expect(classifyReviewDelivery({
      census: "proven-zero",
      enabledGateIds: ["code-review"],
      workflowStepResults: [gateRow("passed")],
    }).code).toBe("has-delivery");
  });

  it("counts a superseded row as NOT recorded, matching latestCodeReviewStepResult's convention", () => {
    expect(classifyReviewDelivery({
      census: "proven-zero",
      enabledGateIds: ["code-review"],
      workflowStepResults: [gateRow("passed", "2026-11-30T00:00:00.000Z")],
    }).code).toBe("nothing-to-review");
  });

  it("is vacuously unrecorded for a card that asks for no gates", () => {
    expect(classifyReviewDelivery({ census: "proven-zero", enabledGateIds: [], workflowStepResults: [] }).code)
      .toBe("nothing-to-review");
  });

  it("keeps the owner vocabulary closed and names execution re-entry as the only owner", () => {
    expect(REVIEW_DELIVERY_CODES).toEqual(["nothing-to-review", "has-delivery", "unknown"]);
    expect(REVIEW_DELIVERY_OWNERS["nothing-to-review"]).toBe("execution-reentry");
    expect(REVIEW_DELIVERY_OWNERS["has-delivery"]).toBe("nobody");
    expect(REVIEW_DELIVERY_OWNERS["unknown"]).toBe("nobody");
  });
});

describe("resolveReviewDeliveryState: the composed census with injected probes", () => {
  it("answers nothing-to-review for a branch contained at the trunk tip with zero rows", async () => {
    const { deps } = probes({ presence: "present", containment: { verdict: "contained", uniqueCommitCount: 0 } });
    const state = await resolveReviewDeliveryState(card(), undefined, { workspaceRootDir: "/repo", ...deps });
    expect(state.code).toBe("nothing-to-review");
    expect(state.census).toBe("proven-zero");
    expect(state.branchPresence).toBe("present");
  });

  it("keeps a one-commit-ahead branch a review candidate (POSITIVE CONTROL)", async () => {
    const { deps } = probes({ presence: "present", containment: { verdict: "divergent", uniqueCommitCount: 1 } });
    const state = await resolveReviewDeliveryState(card(), undefined, { workspaceRootDir: "/repo", ...deps });
    expect(state.code).toBe("has-delivery");
    expect(state.census).toBe("has-delivery");
  });

  it("answers unknown for an absent branch and never reads absence as proven-zero (POSITIVE CONTROL)", async () => {
    const { deps } = probes({ presence: "absent" });
    const state = await resolveReviewDeliveryState(card(), undefined, { workspaceRootDir: "/repo", ...deps });
    expect(state.code).toBe("unknown");
    expect(state.branchPresence).toBe("absent");
  });

  it("answers unknown when a probe cannot be asked (POSITIVE CONTROL)", async () => {
    const { deps } = probes({ presence: "unknown" });
    const state = await resolveReviewDeliveryState(card(), undefined, { workspaceRootDir: "/repo", ...deps });
    expect(state.code).toBe("unknown");
    expect(state.branchPresence).toBe("unknown");
  });

  it("answers unknown when the integration branch cannot be resolved", async () => {
    const { deps } = probes({ presence: "present" });
    deps.resolveIntegrationBranchImpl = (async () => {
      throw new Error("git unavailable");
    }) as ReviewDeliveryDeps["resolveIntegrationBranchImpl"];
    const state = await resolveReviewDeliveryState(card(), undefined, { workspaceRootDir: "/repo", ...deps });
    expect(state.code).toBe("unknown");
  });

  it("answers unknown on a hanging probe once the bound expires", async () => {
    const deps: ReviewDeliveryDeps = {
      workspaceRootDir: "/repo",
      probePresence: () => new Promise(() => {}),
      boundMs: 10,
    };
    const state = await resolveReviewDeliveryState(card(), undefined, deps);
    expect(state.code).toBe("unknown");
    expect(state.census).toBe("unknown");
  });

  it("never reaches git for a card that recorded a gate row (zero-I/O execution-leg gate)", async () => {
    const { calls, deps } = probes({ presence: "present", containment: { verdict: "contained", uniqueCommitCount: 0 } });
    const state = await resolveReviewDeliveryState(
      card({ workflowStepResults: [gateRow("failed")] }),
      undefined,
      { workspaceRootDir: "/repo", ...deps },
    );
    expect(state.code).toBe("has-delivery");
    expect(state.stepCensus).toBe(1);
    expect(calls.presence + calls.containment + calls.integration).toBe(0);
  });

  it("answers two asks with ONE probe call through the per-pass memo", async () => {
    const { calls, deps } = probes({ presence: "present", containment: { verdict: "contained", uniqueCommitCount: 0 } });
    const memo = new Map();
    const first = await resolveReviewDeliveryState(card(), undefined, { workspaceRootDir: "/repo", memo, ...deps });
    const second = await resolveReviewDeliveryState(card(), undefined, { workspaceRootDir: "/repo", memo, ...deps });
    expect(second).toBe(first);
    expect(calls.presence).toBe(1);
    expect(calls.containment).toBe(1);
  });

  it("answers unknown without probing for a noCommitsExpected card", async () => {
    const { calls, deps } = probes({ presence: "present" });
    const state = await resolveReviewDeliveryState(
      card({ noCommitsExpected: true }),
      undefined,
      { workspaceRootDir: "/repo", ...deps },
    );
    expect(state.code).toBe("unknown");
    expect(calls.presence + calls.containment).toBe(0);
  });

  it("answers unknown without probing for a workspace-shaped card", async () => {
    const { calls, deps } = probes({ presence: "present" });
    const state = await resolveReviewDeliveryState(
      card({ workspaceWorktrees: { "repo-a": {} } }),
      undefined,
      { workspaceRootDir: "/repo", ...deps },
    );
    expect(state.code).toBe("unknown");
    expect(calls.presence + calls.containment).toBe(0);
  });

  it("answers unknown without probing for a card without a branch", async () => {
    const { calls, deps } = probes({ presence: "present" });
    const state = await resolveReviewDeliveryState(
      card({ branch: undefined }),
      undefined,
      { workspaceRootDir: "/repo", ...deps },
    );
    expect(state.code).toBe("unknown");
    expect(calls.presence + calls.containment).toBe(0);
  });

  it("answers unknown without probing when the workspace root cannot be read", async () => {
    const { calls, deps } = probes({ presence: "present" });
    const state = await resolveReviewDeliveryState(card(), undefined, { workspaceRootDir: "", ...deps });
    expect(state.code).toBe("unknown");
    expect(calls.presence + calls.containment).toBe(0);
  });

  it("carries the caller's resolved gate count through to the state", async () => {
    const { deps } = probes({ presence: "present", containment: { verdict: "contained", uniqueCommitCount: 0 } });
    const state = await resolveReviewDeliveryState(card(), undefined, {
      workspaceRootDir: "/repo",
      enabledGateIds: ["plan-review", "code-review"],
      ...deps,
    });
    expect(state.gateCount).toBe(2);
    expect(state.code).toBe("nothing-to-review");
  });
});