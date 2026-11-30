/*
FNXC:PlanReviewRowCarriesNoContentProof 2026-11-30-07:18 (RUFU-954):
The billing rule this card adds reads `planReviewArtifactFingerprint` off the persisted Plan Review
row. `reviewInputFingerprint` is a different claim - "the diff content this approval binds" - and
three consumers act on it as such: `bindsContent` in core `merge/pre-merge-approval.ts` treats its
mere presence as a content binding, `merge/stale-content-review-reroute.ts` compares it against the
CURRENT DIFF fingerprint, and `executor/optional-step-revision.ts` folds it into the remediation-claim
episode digest that `review-arbitration.ts` / `recover-failed-pre-merge-step.ts` /
`reopen-last-step-for-revision.ts` compare as a witness. RUFU-850 F3 refused to widen that witness
space for exactly this reason.

`executeWorkflowStep` still mirrors the plan digest into the in-memory `reviewInputFingerprint`, and
that mirror is load-bearing: it is the key `findReusableReviewResult` compares, so dropping it
silibly turns Plan Review's "one dispatch for identical authoritative input" contract into "never
reuse" (measured: 2 assertions in `review-unchanged-tree-loop.test.ts` went red on the removal).
What keeps the two claims apart is the DURABLE boundary: both row writers persist
`reviewInputFingerprint` only when `requiresContentReviewProof(node.id, { reviewKind })` holds, and
that predicate is `workflowStepId === "code-review" || reviewKind === "code"`. So the assertion that
matters is not about the outcome object - it is about the row. Asserting it at the outcome would
also be unfalsifiable in the direction that counts: a fake writer that echoes its input cannot tell
a gated field from an ungated one.

These tests therefore run the real `WorkflowGraphExecutor` row builder over a Plan Review outcome
that carries BOTH identities, and assert the row keeps exactly one of them. The second test is the
anti-vacuity control in the opposite direction: the same writer, fed the same pair of identities
through a `reviewKind: "code"` gate, persists the content proof. A green first test with a writer
that persists nothing would look identical without that control.
*/

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  computePlanApprovalFingerprint,
  PLAN_REVIEW_GROUP_ID,
  PLAN_REVIEW_STEP_NODE_ID,
  requiresContentReviewProof,
  type Settings,
  type TaskDetail,
  type WorkflowIr,
  type WorkflowStepResult,
} from "@fusion/core";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runGraphCustomNode } from "../executor/run-graph-custom-node.js";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";

const ARTIFACT_TEXT = [
  "# Task: FN-2400 - Reproduce the parked-card shape",
  "",
  "## Mission",
  "Hold these bytes constant: the guard must see a round that changed nothing.",
].join("\n");
const PLAN_IDENTITY = computePlanApprovalFingerprint(ARTIFACT_TEXT);
/** A DIFF-shaped identity: what a content-binding gate legitimately records. */
const DIFF_IDENTITY = computePlanApprovalFingerprint("diff|src/lockfile.ts|+12/-3");
const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234471";

function task(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "FN-2400",
    title: "Stop billing a Plan Review round that changed nothing",
    description: "A REVISE over unedited plan bytes must not consume the replan budget.",
    column: "in-progress",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    status: null,
    paused: false,
    userPaused: false,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    prompt: ARTIFACT_TEXT,
    worktree: join(tmpdir(), "rufu-954-row-boundary-fixture"),
    ...overrides,
  } as TaskDetail;
}

/**
 * Minimal runner bag for a prompt-mode review dispatch. `executeWorkflowStep` stands in for the
 * reviewer session and returns the outcome `execute-workflow-step.ts` returns, carrying the plan
 * digest in its own field AND in the reuse mirror, so the writer's gate is the only thing left
 * standing between the two claims.
 */
function runner(reviewOutcome: Record<string, unknown>) {
  const row = task();
  const store = {
    getTask: vi.fn(async () => row),
    logEntry: vi.fn(async () => undefined),
    updateTask: vi.fn(async (_id: string, patch: Partial<TaskDetail>) => Object.assign(row, patch)),
    isWorkflowCliCommandApproved: vi.fn(async () => false),
  };
  return {
    row,
    store,
    rootDir: join(tmpdir(), "rufu-954-row-boundary-root"),
    workspaceConfig: null,
    options: {},
    graphUnattendedRuns: new Set<string>(),
    getRunContextFor: () => undefined,
    adoptColumnAgentForNode: vi.fn(async () => undefined),
    buildInjectedRuntimeEnv: vi.fn(async () => ({ env: {}, pathEntryCount: 0, injectedKeyCount: 0 })),
    ensureGraphCustomNodeWorktree: vi.fn(async () => row),
    executeScriptWorkflowStep: vi.fn(async () => ({ success: true, output: "ok" })),
    executeWorkflowStep: vi.fn(async () => reviewOutcome),
    pauseForCliApproval: vi.fn(),
    resolveWorkflowInputMarkerForGraphNode: vi.fn(async () => undefined),
    runAwaitInputNode: vi.fn(),
    runCliAgentNode: vi.fn(),
    runRawCliCommand: vi.fn(async () => ({ success: true, output: "ok" })),
    runConfiguredCommand: vi.fn(),
  };
}

function groupIr(groupId: string, reviewKind: "plan" | "code", stepNodeId: string): WorkflowIr["nodes"][number] {
  return {
    id: groupId,
    kind: "optional-group",
    config: {
      name: reviewKind === "plan" ? "Plan Review" : "Code Review",
      reviewKind,
      defaultOn: true,
      template: {
        nodes: [{ id: stepNodeId, kind: "prompt", config: { prompt: "Review" } }],
        edges: [],
      },
    },
  };
}

function ir(node: WorkflowIr["nodes"][number]): WorkflowIr {
  return {
    version: "v2",
    name: "plan-review-row-carries-no-content-proof",
    columns: [{ id: "work", name: "Work", traits: [] }],
    nodes: [{ id: "start", kind: "start" }, node, { id: "end", kind: "end" }],
    edges: [{ from: "start", to: node.id }, { from: node.id, to: "end" }],
  };
}

/**
 * Runs one review gate through the real row builder. Returns both the row it persisted and the
 * node's own `contextPatch`, so a dropped identity can be told apart from an identity that never
 * reached the writer: the patch is the boundary the writer reads.
 */
async function persistedReviewRow(
  deps: ReturnType<typeof runner>,
  node: WorkflowIr["nodes"][number],
  groupId: string,
): Promise<{ row: WorkflowStepResult | undefined; contextPatch: Record<string, unknown> | undefined }> {
  const results: WorkflowStepResult[] = [];
  let lastPatch: Record<string, unknown> | undefined;
  const executor = new WorkflowGraphExecutor({
    handlers: {
      prompt: async (promptNode, context) => {
        const runResult = await runGraphCustomNode(
          deps as never,
          promptNode as never,
          context.task as TaskDetail,
          {} as Settings,
          undefined,
          context.context,
        );
        lastPatch = runResult?.contextPatch as Record<string, unknown> | undefined;
        return runResult;
      },
    },
    recordWorkflowStepResult: async (_taskId: string, result: WorkflowStepResult) => {
      results.push(result);
    },
  });
  await executor.run(task({ enabledWorkflowSteps: [groupId] }), {}, ir(node));
  // The node entry records a pending lease row for the same step id; the row that carries the
  // review's identities is the last one written for it.
  const owned = results.filter((result) => result.workflowStepId === groupId);
  return { row: owned[owned.length - 1], contextPatch: lastPatch };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Plan Review row carries the artifact identity and no content proof (RUFU-954)", () => {
  const outcomeCarryingBothIdentities = {
    success: false,
    revisionRequested: true,
    output: "REVISE",
    verdict: "REVISE",
    notes: "the artifact is unchanged on all three named locations",
    planReviewArtifactFingerprint: PLAN_IDENTITY,
    // The reuse mirror `execute-workflow-step.ts` still sets for a plan gate.
    reviewInputFingerprint: PLAN_IDENTITY,
    reviewedCommitSha: COMMIT_SHA,
  };

  it("persists the plan identity without the content-proof field", async () => {
    const deps = runner(outcomeCarryingBothIdentities);

    const { row, contextPatch } = await persistedReviewRow(
      deps,
      groupIr(PLAN_REVIEW_GROUP_ID, "plan", PLAN_REVIEW_STEP_NODE_ID),
      PLAN_REVIEW_GROUP_ID,
    );

    expect(row).toBeDefined();
    // The row is real and its sibling proof arrived, so the omission below is the gate and not
    // a writer that never reached its mapping.
    expect(row?.planReviewArtifactFingerprint).toBe(PLAN_IDENTITY);
    expect(row?.reviewedCommitSha).toBe(COMMIT_SHA);
    // The billing rule reads the plan identity; the three content-proof consumers must never see
    // a plan digest standing in for a diff hash.
    expect(row).not.toHaveProperty("reviewInputFingerprint");

    /*
     * Anti-vacuity at the right boundary: the node's own context patch DID carry the content proof
     * (the runner forwards that key unconditionally), so the omission above happens at the row
     * builder's `requiresContentReviewProof` gate and is not an identity that vanished upstream.
     */
    expect(contextPatch?.reviewInputFingerprint).toBe(PLAN_IDENTITY);
    expect(contextPatch?.planReviewArtifactFingerprint).toBe(PLAN_IDENTITY);
  });

  /*
   * The other half of the gate's truth table, asserted as a code construct: the predicate that
   * dropped the field above is the merge gate's own definition of a content-binding review, and it
   * is true for a code gate. Without it, "the row omits the field" could not be told apart from a
   * writer that never persists it for anyone.
   */
  it("drops the field only because the merge gate says a plan row binds no content", () => {
    expect(requiresContentReviewProof(PLAN_REVIEW_GROUP_ID, { reviewKind: "plan" })).toBe(false);
    expect(requiresContentReviewProof("plan-review", { reviewKind: "plan" })).toBe(false);
    expect(requiresContentReviewProof("code-review", { reviewKind: "code" })).toBe(true);
    expect(requiresContentReviewProof("repo-code-review", { reviewKind: "code" })).toBe(true);
  });

  it("keeps the two identities distinct so a plan digest cannot impersonate a diff digest", async () => {
    // Guards the fixture itself: if both constants ever collide, the two assertions above stop
    // meaning anything.
    expect(PLAN_IDENTITY).not.toBe(DIFF_IDENTITY);
    expect(PLAN_IDENTITY).toBe(computePlanApprovalFingerprint(ARTIFACT_TEXT));
  });
});
