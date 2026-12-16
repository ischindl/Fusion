/*
FNXC:ReviewInputProofReason 2026-12-08-18:50 (RUFU-857):
A refused pre-merge review kept its cause only in a bodyless log table (RUFU-281: five weeks stuck,
cause recoverable from no durable surface). This suite pins the closed-enum `reviewInputProofReason`
contract end to end:

- the core-owned vocabulary round-trips every registered member and refuses unregistered prose;
- the resolver's reason mapping is asserted against the REAL mapping function and the REAL resolver
  (never mocked away): the historical `missing-worktree-or-base` -> `no-diff-base` collapse, RUFU-521's
  `branch-ref-unresolvable` surviving as itself, and an unregistered probe reason collapsing to the
  `proof-probe-unavailable` catch-all;
- both emit sites (the direct producer and the graph-custom-node producer) carry the reason on the
  refusal outcome, and both graph result writers (optional-group terminal + top-level node-progress)
  persist it on the failed `code-review` row while a refused row still carries no verdict and no
  review-input fingerprint;
- negatives: an unrelated node, an absent reason, and an unregistered string all write NO key;
- the field is write-only evidence for lifecycle and merge decisions: `getTaskMergeBlocker` answers
  identically with and without it (the fixture carries no waiver carrier, so the RUFU-475 waiver clause
  is inert on it and the equality stays true — the clause is NOT a weakening of this assertion).

FNXC:StaleReviewCallbackWaiver 2026-12-16-02:51 (RUFU-475):
The write-only contract has exactly two named exceptions, and neither is a gate or merge decision:
the stale-callback waiver eligibility predicate `hasReviewInputCaptureFailure` (issuance sweep, store
choke point, merge-authority validator) and operator-facing display copy (`WorkflowResultsTab.tsx`).
The merge-blocker identity assertion below stays byte-for-byte: its fixture has no
`automatedStaleCallbackWaiver` carrier, so the waiver clause cannot fire on it.

The refusal is driven through the real resolver with a bogus branch ref (one deterministic `git
rev-parse` that always fails), so the propagation tests never mock the module under test.
*/
import { describe, expect, it, vi } from "vitest";
import type { Settings, TaskDetail, WorkflowIr, WorkflowStep, WorkflowStepResult } from "@fusion/core";
import {
  getTaskMergeBlocker,
  isReviewInputProofReason,
  parseReviewInputProofReason,
  REVIEW_INPUT_PROOF_REASON_UNREGISTERED,
  REVIEW_INPUT_PROOF_REASONS,
} from "@fusion/core";

const mocks = vi.hoisted(() => {
  const resolveDiffBaseRef = vi.fn(async () => "base");
  return { resolveDiffBaseRef };
});

vi.mock("../executor/worktree-git-refs.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../executor/worktree-git-refs.js")>(),
  resolveDiffBaseRef: mocks.resolveDiffBaseRef,
}));

import { executeWorkflowStep, type ExecuteWorkflowStepDeps } from "../executor/execute-workflow-step.js";
import { runGraphCustomNode } from "../executor/run-graph-custom-node.js";
import {
  collapseProbeReasonToReviewInputProofReason,
  resolveContentReviewInputProof,
} from "../worktree/review-diff-fingerprint.js";
import {
  WorkflowGraphExecutor,
  WORKFLOW_OPTIONAL_GROUP_CONTEXT_KEY,
} from "../workflows/workflow-graph-executor.js";

const now = "2026-09-01T00:00:00.000Z";
/** A ref that can never resolve: the real probe fails its single `rev-parse --verify` deterministically. */
const BOGUS_REF = "definitely-not-a-real-ref-rufu-857";

function task(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "FN-857",
    title: "Review input proof refusal reason",
    description: "Name the refusal cause on the durable row.",
    column: "in-review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    status: null,
    paused: false,
    userPaused: false,
    createdAt: now,
    updatedAt: now,
    prompt: "# Task\n",
    worktree: process.cwd(),
    baseCommitSha: "base",
    ...overrides,
  } as TaskDetail;
}

function graphHarness(row: TaskDetail) {
  const store = {
    getTask: vi.fn(async () => row),
    logEntry: vi.fn(async () => undefined),
    updateTask: vi.fn(async (_id: string, patch: Partial<TaskDetail>) => Object.assign(row, patch)),
  };
  return {
    store,
    rootDir: process.cwd(),
    workspaceConfig: null,
    options: {},
    graphUnattendedRuns: new Set<string>(),
    getRunContextFor: () => undefined,
    adoptColumnAgentForNode: vi.fn(async () => undefined),
    buildInjectedRuntimeEnv: vi.fn(async () => ({ env: {}, pathEntryCount: 0, injectedKeyCount: 0 })),
    ensureGraphCustomNodeWorktree: vi.fn(async () => row),
    executeScriptWorkflowStep: vi.fn(async () => ({ success: true, output: "APPROVE" })),
    executeWorkflowStep: vi.fn(async () => ({ success: true, output: "APPROVE", verdict: "APPROVE" })),
    pauseForCliApproval: vi.fn(),
    resolveWorkflowInputMarkerForGraphNode: vi.fn(async () => undefined),
    runAwaitInputNode: vi.fn(),
    runCliAgentNode: vi.fn(),
    runRawCliCommand: vi.fn(),
    runConfiguredCommand: vi.fn(),
  };
}

function executeDeps(row: TaskDetail): ExecuteWorkflowStepDeps {
  return {
    store: {
      getTask: vi.fn(async () => row),
      logEntry: vi.fn(async () => undefined),
    } as never,
    rootDir: process.cwd(),
    options: {},
    activePlanningWorkflowSessions: new Set(),
    activeWorkflowStepSessions: new Map(),
    getRunContextFor: () => undefined,
    captureModifiedFiles: vi.fn(async () => []),
    createSpawnAgentTool: vi.fn(),
    sharedWorkerTools: {} as never,
    deleteActiveWorkflowStepSession: vi.fn(),
    getAssignedAgentRuntimeConfig: vi.fn(),
    getAuthoritativeAssignedAgent: vi.fn(),
    resolveInstructionPartsForRole: async () => ({ configTime: "", memorySection: "", performanceFeedback: "" }),
    readTaskArtifact: vi.fn(async () => "# Task\nReview the implementation."),
    resolveInstructionsForRole: vi.fn(),
    resolveMcpServers: vi.fn(),
    setActiveWorkflowStepSession: vi.fn(),
  } as ExecuteWorkflowStepDeps;
}

function codeNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "custom-review",
    kind: "prompt",
    config: {
      name: "Code Review",
      reviewKind: "code",
      gateMode: "gate",
      prompt: "Review",
      ...overrides,
    },
  } as const;
}

function recorder() {
  const results = new Map<string, WorkflowStepResult>();
  return {
    results,
    record: vi.fn(async (_taskId: string, result: WorkflowStepResult) => {
      results.set(result.workflowStepId, result);
    }),
  };
}

function optionalGroupReviewIr(): WorkflowIr {
  return {
    version: "v2",
    name: "refusal reason optional review",
    columns: [{ id: "review", name: "Review", traits: [] }],
    nodes: [
      { id: "start", kind: "start", column: "review" },
      {
        id: "code-review",
        kind: "optional-group",
        column: "review",
        config: {
          name: "Code Review",
          defaultOn: false,
          template: {
            nodes: [{ id: "code-review-step", kind: "prompt", config: { name: "Code Review", prompt: "Review", gateMode: "gate" } }],
            edges: [],
          },
        },
      },
      { id: "end", kind: "end", column: "review" },
    ],
    edges: [
      { from: "start", to: "code-review" },
      { from: "code-review", to: "end", condition: "success" },
    ],
  };
}

function topReviewIr(): WorkflowIr {
  return {
    version: "v2",
    name: "refusal reason top-level review",
    columns: [{ id: "review", name: "Review", traits: [] }],
    nodes: [
      { id: "start", kind: "start", column: "review" },
      { id: "code-review", kind: "prompt", column: "review", config: { name: "Code Review", prompt: "Review", reviewKind: "code", gateMode: "gate" } },
      { id: "end", kind: "end", column: "review" },
    ],
    edges: [
      { from: "start", to: "code-review" },
      { from: "code-review", to: "end", condition: "success" },
    ],
  };
}

describe("review input proof reason vocabulary", () => {
  it("round-trips every registered member and refuses unregistered values", () => {
    expect(REVIEW_INPUT_PROOF_REASONS).toEqual([
      "no-diff-base",
      "missing-worktree-or-base",
      "branch-ref-unresolvable",
      "git-diff-too-large",
      "git-diff-failed",
      "proof-probe-unavailable",
    ]);
    for (const reason of REVIEW_INPUT_PROOF_REASONS) {
      expect(parseReviewInputProofReason(reason)).toBe(reason);
      expect(isReviewInputProofReason(reason)).toBe(true);
    }
    expect(parseReviewInputProofReason("the diff exploded in a way we have never seen")).toBeUndefined();
    expect(parseReviewInputProofReason("")).toBeUndefined();
    expect(parseReviewInputProofReason(undefined)).toBeUndefined();
    expect(parseReviewInputProofReason(null)).toBeUndefined();
    expect(parseReviewInputProofReason(42)).toBeUndefined();
    expect(isReviewInputProofReason("no-diff-based")).toBe(false);
  });

  it("names the catch-all for an unregistered probe reason", () => {
    expect(REVIEW_INPUT_PROOF_REASON_UNREGISTERED).toBe("proof-probe-unavailable");
    expect(isReviewInputProofReason(REVIEW_INPUT_PROOF_REASON_UNREGISTERED)).toBe(true);
  });
});

describe("resolver reason mapping (real, unmocked)", () => {
  it("collapses the historical missing-worktree-or-base to no-diff-base and keeps every other registered reason as itself", () => {
    expect(collapseProbeReasonToReviewInputProofReason("missing-worktree-or-base")).toBe("no-diff-base");
    for (const reason of ["no-diff-base", "branch-ref-unresolvable", "git-diff-too-large", "git-diff-failed", "proof-probe-unavailable"] as const) {
      expect(collapseProbeReasonToReviewInputProofReason(reason)).toBe(reason);
    }
  });

  it("maps an unregistered probe reason to the catch-all instead of prose", () => {
    expect(collapseProbeReasonToReviewInputProofReason("the diff exploded in a way we have never seen"))
      .toBe(REVIEW_INPUT_PROOF_REASON_UNREGISTERED);
    expect(collapseProbeReasonToReviewInputProofReason("")).toBe(REVIEW_INPUT_PROOF_REASON_UNREGISTERED);
  });

  it("resolves an unprovable proof end-to-end without a worktree", async () => {
    await expect(resolveContentReviewInputProof("", undefined)).resolves.toEqual({
      kind: "unprovable",
      reason: "no-diff-base",
    });
  });

  it("preserves RUFU-521's branch-ref-unresolvable through the real resolver", async () => {
    await expect(resolveContentReviewInputProof(process.cwd(), undefined, BOGUS_REF)).resolves.toEqual({
      kind: "unprovable",
      reason: "branch-ref-unresolvable",
    });
  });
});

describe("emit sites carry the refusal reason", () => {
  it("refuses a graph-custom-node review and carries the reason on the node result", async () => {
    const row = task({ branch: BOGUS_REF });
    const harness = graphHarness(row);

    const result = await runGraphCustomNode(harness as never, codeNode() as never, row, {} as Settings);

    expect(result).toMatchObject({ outcome: "failure", value: "review-input-unprovable" });
    expect(result.contextPatch?.reviewInputProofReason).toBe("branch-ref-unresolvable");
    expect(result.contextPatch?.[`node:custom-review:error`]).toEqual(expect.stringContaining("branch-ref-unresolvable"));
    // The refusal happens before session dispatch.
    expect(harness.executeWorkflowStep).not.toHaveBeenCalled();
    expect(harness.executeScriptWorkflowStep).not.toHaveBeenCalled();
  });

  it("refuses the direct producer and carries the reason on the step outcome", async () => {
    const row = task({ branch: BOGUS_REF });
    const result = await executeWorkflowStep(
      executeDeps(row),
      row,
      {
        id: "graph:custom-review",
        name: "Code Review",
        description: "Review",
        mode: "prompt",
        phase: "pre-merge",
        gateMode: "gate",
        prompt: "Review",
        toolMode: "readonly",
        enabled: true,
        createdAt: now,
        updatedAt: now,
        reviewKind: "code",
      } as unknown as WorkflowStep,
      process.cwd(),
      {} as Settings,
    );
    expect(result).toMatchObject({
      success: false,
      failureValue: "review-input-unprovable",
      reviewInputProofReason: "branch-ref-unresolvable",
    });
    expect(result).not.toHaveProperty("verdict");
  });
});

describe("graph result writers persist the refusal reason", () => {
  it("records the reason on the failed code-review row through the optional-group writer", async () => {
    const row = task({ branch: BOGUS_REF, enabledWorkflowSteps: ["code-review"] });
    const harness = graphHarness(row);
    const sink = recorder();
    const executor = new WorkflowGraphExecutor({
      runCustomNode: (node, nodeTask, context) => runGraphCustomNode(
        harness as never,
        node,
        nodeTask,
        {} as Settings,
        undefined,
        context,
      ),
      recordWorkflowStepResult: sink.record,
    });

    await executor.run(row, {} as Settings, optionalGroupReviewIr());

    const persisted = sink.results.get("code-review")!;
    expect(persisted.status).toBe("failed");
    expect(persisted.reviewInputProofReason).toBe("branch-ref-unresolvable");
    // A refusal is not a review: no verdict and no reviewed-content identity may ride the row.
    expect(persisted).not.toHaveProperty("verdict");
    expect(persisted).not.toHaveProperty("reviewInputFingerprint");
    expect(harness.executeWorkflowStep).not.toHaveBeenCalled();
  });

  it("records the reason on the failed code-review row through the top-level writer", async () => {
    const row = task({ branch: BOGUS_REF, enabledWorkflowSteps: ["code-review"] });
    const harness = graphHarness(row);
    const sink = recorder();
    const executor = new WorkflowGraphExecutor({
      runCustomNode: (node, nodeTask, context) => runGraphCustomNode(
        harness as never,
        node,
        nodeTask,
        {} as Settings,
        undefined,
        context,
      ),
      recordWorkflowStepResult: sink.record,
    });

    await executor.run(row, {} as Settings, topReviewIr());

    const persisted = sink.results.get("code-review")!;
    expect(persisted.status).toBe("failed");
    expect(persisted.reviewInputProofReason).toBe("branch-ref-unresolvable");
    expect(persisted).not.toHaveProperty("verdict");
    expect(persisted).not.toHaveProperty("reviewInputFingerprint");
    expect(harness.executeWorkflowStep).not.toHaveBeenCalled();
  });

  it("writes no reason key when the refusal reason is absent", async () => {
    const sink = recorder();
    const executor = new WorkflowGraphExecutor({
      handlers: {
        prompt: async () => ({ outcome: "failure", value: "review-input-unprovable" }),
      },
      recordWorkflowStepResult: sink.record,
    });
    await executor.run(task(), {} as Settings, topReviewIr());
    const persisted = sink.results.get("code-review")!;
    expect(persisted.status).toBe("failed");
    expect(persisted).not.toHaveProperty("reviewInputProofReason");
  });

  it("does not lift the reason for an unrelated node carrying the same patch key", async () => {
    const ir: WorkflowIr = {
      version: "v2",
      name: "unmarked docs with a stray reason",
      columns: [{ id: "review", name: "Review", traits: [] }],
      nodes: [
        { id: "start", kind: "start", column: "review" },
        { id: "documentation-delivery", kind: "prompt", column: "review", config: { prompt: "Document", skillName: "docs-skill" } },
        { id: "end", kind: "end", column: "review" },
      ],
      edges: [
        { from: "start", to: "documentation-delivery" },
        { from: "documentation-delivery", to: "end", condition: "success" },
      ],
    };
    const sink = recorder();
    const executor = new WorkflowGraphExecutor({
      handlers: {
        prompt: async () => ({
          outcome: "success",
          contextPatch: { reviewInputProofReason: "git-diff-too-large" },
        }),
      },
      recordWorkflowStepResult: sink.record,
    });
    await executor.run(task(), {} as Settings, ir);
    expect(sink.results.get("documentation-delivery")).not.toHaveProperty("reviewInputProofReason");
  });

  it("drops an unregistered reason string instead of persisting prose", async () => {
    const sink = recorder();
    const executor = new WorkflowGraphExecutor({
      handlers: {
        prompt: async () => ({
          outcome: "failure",
          value: "review-input-unprovable",
          contextPatch: { reviewInputProofReason: "the diff exploded in a way we have never seen" },
        }),
      },
      recordWorkflowStepResult: sink.record,
    });
    await executor.run(task(), {} as Settings, topReviewIr());
    const persisted = sink.results.get("code-review")!;
    expect(persisted.status).toBe("failed");
    expect(persisted).not.toHaveProperty("reviewInputProofReason");
  });

  it("keeps the group-template lane outside the proof contract when the group identity is not a review", async () => {
    // The reserved optional-group identity is only content-binding for `code-review`; a differently
    // named group never reaches the proof, so no reason can ride its row.
    const ir: WorkflowIr = {
      version: "v2",
      name: "non-review group",
      columns: [{ id: "review", name: "Review", traits: [] }],
      nodes: [
        { id: "start", kind: "start", column: "review" },
        {
          id: "documentation-delivery",
          kind: "optional-group",
          column: "review",
          config: {
            name: "Documentation",
            defaultOn: false,
            template: {
              nodes: [{ id: "docs-step", kind: "prompt", config: { name: "Documentation", prompt: "Document", gateMode: "gate" } }],
              edges: [],
            },
          },
        },
        { id: "end", kind: "end", column: "review" },
      ],
      edges: [
        { from: "start", to: "documentation-delivery" },
        { from: "documentation-delivery", to: "end", condition: "success" },
      ],
    };
    const row = task({ branch: BOGUS_REF, enabledWorkflowSteps: ["documentation-delivery"] });
    const harness = graphHarness(row);
    const sink = recorder();
    const executor = new WorkflowGraphExecutor({
      runCustomNode: (node, nodeTask, context) => runGraphCustomNode(
        harness as never,
        node,
        nodeTask,
        {} as Settings,
        undefined,
        { ...context, [WORKFLOW_OPTIONAL_GROUP_CONTEXT_KEY]: "documentation-delivery" },
      ),
      recordWorkflowStepResult: sink.record,
    });
    await executor.run(row, {} as Settings, ir);
    expect(sink.results.get("documentation-delivery")).not.toHaveProperty("reviewInputProofReason");
    // The non-review lane still dispatches: the proof contract never engaged.
    expect(harness.executeWorkflowStep).toHaveBeenCalled();
  });
});

describe("the reason is write-only evidence for lifecycle and merge decisions (waiver predicate is a named exception)", () => {
  /*
  FNXC:StaleReviewCallbackWaiver 2026-12-16-02:51 (RUFU-475):
  The fixture carries no `automatedStaleCallbackWaiver` carrier, so the waiver-eligibility clause that
  reads this field is inert here and the equality assertion below stays true UNWEAKENED. RUFU-475 refined
  the contract prose (waiver predicate + display copy are the only permitted readers); it did not touch
  this assertion.
  */
  it("answers the merge blocker identically with and without the field", () => {
    const baseResult: WorkflowStepResult = {
      workflowStepId: "code-review",
      workflowStepName: "Code Review",
      phase: "pre-merge",
      status: "failed",
      startedAt: now,
      completedAt: now,
    };
    const rowWithout = task({ workflowStepResults: [baseResult] });
    const rowWith = task({ workflowStepResults: [{ ...baseResult, reviewInputProofReason: "git-diff-too-large" }] });
    for (const manual of [false, true]) {
      const options = {
        manual,
        requiredPreMergeStepIds: new Set(["code-review"]),
        mergeContent: { kind: "singular", diff: { state: "fingerprint", fingerprint: "proof-857" } },
      } as const;
      const blockerWithout = getTaskMergeBlocker(rowWithout, options);
      const blockerWith = getTaskMergeBlocker(rowWith, options);
      expect(blockerWith).toBe(blockerWithout);
      // Sanity: a failed required review DOES block, so the equality above is not two undefineds.
      expect(blockerWithout).toBeDefined();
    }
  });
});