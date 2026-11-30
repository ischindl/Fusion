/*
FNXC:PlanReviewArtifactIdentity 2026-11-10-14:30 (STAS-400):
The unchanged-artifact charge guard reads `planReviewArtifactFingerprint` off the persisted
Plan Review row. That value is computed inside `executeWorkflowStep` over the exact PROMPT.md
text the reviewer was shown, and it then has to survive TWO hops before a row can carry it:

  executeWorkflowStep outcome -> runGraphCustomNode `contextPatch`
                              -> WorkflowGraphExecutor row builder -> persisted row

`runGraphCustomNode` copies outcome fields into `contextPatch` ONE KEY AT A TIME, so an
unlisted key vanishes there — which is exactly how `reviewedCommitSha` needed its own
forwarding line and its own suite (`review-reviewed-commit-plumbing.test.ts`). These tests are
the same guard for the plan identity: they produce the value through the real runner instead of
hand-writing it onto a row, so a dropped key fails here rather than silently disabling the guard
in production.
*/

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  archiveTerminalWorkflowStepFailures,
  computePlanApprovalFingerprint,
  MAX_WORKFLOW_STEP_PRIOR_ATTEMPTS,
  PLAN_REVIEW_GROUP_ID,
  PLAN_REVIEW_STEP_NODE_ID,
  type Settings,
  type TaskDetail,
  upsertWorkflowStepResult,
  type WorkflowIr,
  type WorkflowStepResult,
} from "@fusion/core";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runGraphCustomNode } from "../executor/run-graph-custom-node.js";
import { isPlanReviewRoundUnbilled } from "../plan-review-feedback-history.js";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";

const ARTIFACT_TEXT = [
  "# Task: FN-2400 - Reproduce the parked-card shape",
  "",
  "## Mission",
  "Hold these bytes constant: the guard must see a round that changed nothing.",
].join("\n");
const REVIEWED_IDENTITY = computePlanApprovalFingerprint(ARTIFACT_TEXT);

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
    createdAt: "2026-11-10T00:00:00.000Z",
    updatedAt: "2026-11-10T00:00:00.000Z",
    prompt: ARTIFACT_TEXT,
    worktree: join(tmpdir(), "stas-400-plumbing-fixture"),
    ...overrides,
  } as TaskDetail;
}

/**
 * The runner's dependency bag, reduced to what a prompt-mode Plan Review dispatch touches.
 * `executeWorkflowStep` is the seam the real reviewer session would occupy; it returns the
 * exact outcome shape `execute-workflow-step.ts` returns for a verdict-carrying REVISE, with
 * the identity produced by the same exported hasher over the same artifact text.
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
    rootDir: join(tmpdir(), "stas-400-plumbing-root"),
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

/** A blocking Plan Review prompt gate: `reviewKind: "plan"` is what makes it a plan review. */
function planReviewPromptNode() {
  return {
    id: PLAN_REVIEW_STEP_NODE_ID,
    kind: "prompt",
    config: { name: "Plan Review", gateMode: "gate", prompt: "Review the plan", reviewKind: "plan" },
  } as const;
}

function reviseOutcome(extra: Record<string, unknown> = {}) {
  return {
    success: false,
    revisionRequested: true,
    output: "REVISE",
    verdict: "REVISE",
    notes: "the artifact is unchanged on all three named locations",
    planReviewArtifactFingerprint: REVIEWED_IDENTITY,
    reviewedCommitSha: "0123456789abcdef0123456789abcdef01234567",
    ...extra,
  };
}

function recorder() {
  const results: WorkflowStepResult[] = [];
  return {
    results,
    record: async (_taskId: string, result: WorkflowStepResult) => {
      const index = results.findIndex((candidate) => candidate.workflowStepId === result.workflowStepId);
      if (index >= 0) results[index] = result;
      else results.push(result);
    },
  };
}

function linearIr(node: WorkflowIr["nodes"][number]): WorkflowIr {
  return {
    version: "v2",
    name: "plan-review-artifact-fingerprint-plumbing",
    columns: [{ id: "work", name: "Work", traits: [] }],
    nodes: [{ id: "start", kind: "start" }, node, { id: "end", kind: "end" }],
    edges: [{ from: "start", to: node.id }, { from: node.id, to: "end" }],
  };
}

/** The built-in Plan Review group shape: an optional group whose single template node is a prompt. */
function planReviewGroupIr(): WorkflowIr["nodes"][number] {
  return {
    id: PLAN_REVIEW_GROUP_ID,
    kind: "optional-group",
    config: {
      name: "Plan Review",
      reviewKind: "plan",
      defaultOn: true,
      template: {
        nodes: [{ id: PLAN_REVIEW_STEP_NODE_ID, kind: "prompt", config: { prompt: "Review the plan" } }],
        edges: [],
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Plan Review artifact fingerprint plumbing (STAS-400)", () => {
  it("forwards the artifact identity from the review outcome onto the node context patch", async () => {
    const deps = runner(reviseOutcome());

    const result = await runGraphCustomNode(
      deps as never,
      planReviewPromptNode() as never,
      deps.row,
      {} as Settings,
    );

    expect(result.contextPatch?.planReviewArtifactFingerprint).toBe(REVIEWED_IDENTITY);
  });

  /*
   * Control for the case above: the sibling proof that shares this mapping hop still rides it.
   * Without it a green first test could not be told apart from a harness that never reached the
   * mapping at all (a pre-dispatch gate returning early looks identical from the outside).
   */
  it("still forwards the sibling proof that shares this mapping hop", async () => {
    const deps = runner(reviseOutcome());

    const result = await runGraphCustomNode(
      deps as never,
      planReviewPromptNode() as never,
      deps.row,
      {} as Settings,
    );

    expect(result.contextPatch?.reviewedCommitSha).toBe("0123456789abcdef0123456789abcdef01234567");
  });

  it("persists the artifact identity on the optional-group row produced through the real runner", async () => {
    const deps = runner(reviseOutcome());
    const sink = recorder();
    const executor = new WorkflowGraphExecutor({
      handlers: {
        prompt: async (node, context) => runGraphCustomNode(
          deps as never,
          node as never,
          context.task as TaskDetail,
          {} as Settings,
          undefined,
          context.context,
        ),
      },
      recordWorkflowStepResult: sink.record,
    });

    await executor.run(task({ enabledWorkflowSteps: [PLAN_REVIEW_GROUP_ID] }), {}, linearIr(planReviewGroupIr()));

    const row = sink.results.find((result) => result.workflowStepId === PLAN_REVIEW_GROUP_ID);
    expect(row).toBeDefined();
    // The value must be the plan-approval hash of the reviewed bytes, not an opaque token.
    expect(row?.planReviewArtifactFingerprint).toBe(computePlanApprovalFingerprint(ARTIFACT_TEXT));
  });

  it("omits an absent artifact identity instead of persisting an undefined key", async () => {
    const deps = runner(reviseOutcome({ planReviewArtifactFingerprint: undefined }));
    const sink = recorder();
    const executor = new WorkflowGraphExecutor({
      handlers: {
        prompt: async (node, context) => runGraphCustomNode(
          deps as never,
          node as never,
          context.task as TaskDetail,
          {} as Settings,
          undefined,
          context.context,
        ),
      },
      recordWorkflowStepResult: sink.record,
    });

    await executor.run(task({ enabledWorkflowSteps: [PLAN_REVIEW_GROUP_ID] }), {}, linearIr(planReviewGroupIr()));

    const row = sink.results.find((result) => result.workflowStepId === PLAN_REVIEW_GROUP_ID);
    expect(row).toBeDefined();
    // The row itself is real and its sibling proof arrived, so an absent key here is a dropped
    // identity, not a row that never got built.
    expect(row?.reviewedCommitSha).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(row).not.toHaveProperty("planReviewArtifactFingerprint");
  });
});

/*
FNXC:PlanReviewArtifactIdentity 2026-11-30-09:00 (RUFU-954):
The billing rule compares one round's artifact identity against the identity of the PREVIOUS round,
and the only copy of a predecessor's identity that survives its replacement is the snapshot
`upsertWorkflowStepResult` pushes onto the surviving row's `priorAttempts`. That hop is otherwise
pinned only by `plan-review-unchanged-artifact-charge.pg.test.ts`, which SKIPS whenever no
PostgreSQL server is reachable - and a skipped file still reports a green run, so a pg-only proof is
no proof in the lane that reports it. These cases exercise the same two store-side primitives
directly: both are pure array functions, so they need no server, and they go red in the ordinary
lane the moment the field stops riding snapshots or archiving.
*/
function planRow(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: PLAN_REVIEW_GROUP_ID,
    workflowStepName: "Plan Review",
    phase: "pre-merge",
    status: "failed",
    verdict: "REVISE",
    notes: "the artifact was not edited at any of the named locations",
    startedAt: "2026-11-30T00:00:00.000Z",
    ...overrides,
  } as WorkflowStepResult;
}

describe("Plan Review artifact identity survives the durable-shape rewrites", () => {
  const FIRST = computePlanApprovalFingerprint("# Task: RUFU-954\n\nFirst reviewed bytes.\n");
  const SECOND = computePlanApprovalFingerprint("# Task: RUFU-954\n\nSecond reviewed bytes.\n");

  it("carries the rejected round's identity into the surviving row's priorAttempts when a new attempt replaces it", () => {
    // The rejected row already carries its own history, which is the shape that makes
    // `toSnapshot` take its rest-spread branch rather than return the row untouched. A snapshot
    // branch that whitelisted known keys would keep every older field green and drop only this
    // one, so the history has to be present for the pin to measure anything.
    const olderRound = planRow({
      startedAt: "2026-11-29T23:00:00.000Z",
      planReviewArtifactFingerprint: SECOND,
      planReviewAttemptCount: 3,
    });
    const rejected = planRow({
      planReviewArtifactFingerprint: FIRST,
      planReviewAttemptCount: 4,
      priorAttempts: [olderRound],
    });
    // The next attempt enters as a `pending` lease: no verdict, and no identity of its own yet.
    const nextLease = planRow({
      status: "pending",
      verdict: undefined,
      notes: undefined,
      startedAt: "2026-11-30T01:00:00.000Z",
      planReviewAttemptCount: 4,
    });

    const [row] = upsertWorkflowStepResult([rejected], nextLease);

    expect(row?.status).toBe("pending");
    // After the replacement this slice is the ONLY copy of the predecessor's identity, and it is
    // the slice both billers walk, so a dropped field here silently disables the rule in production
    // while every hand-built fixture keeps passing.
    expect(row?.priorAttempts?.[0]?.planReviewArtifactFingerprint).toBe(FIRST);
    // The snapshot stays single-level, so the walked slice is bounded rather than nested.
    expect(row?.priorAttempts?.[0]).not.toHaveProperty("priorAttempts");
  });

  it("does not snapshot the same attempt's pending-to-terminal transition, so the row carries its own identity", () => {
    const lease = planRow({
      status: "pending",
      verdict: undefined,
      notes: undefined,
      startedAt: "2026-11-30T01:00:00.000Z",
      planReviewAttemptCount: 4,
    });
    const terminal = planRow({
      startedAt: "2026-11-30T01:00:00.000Z",
      planReviewArtifactFingerprint: SECOND,
      planReviewAttemptCount: 4,
    });

    const [row] = upsertWorkflowStepResult([lease], terminal);

    expect(row?.planReviewArtifactFingerprint).toBe(SECOND);
    // One attempt, so the lease is not its own predecessor: an identity-less row must not enter
    // history and be mistaken for a comparable round.
    expect(row?.priorAttempts ?? []).toHaveLength(0);
  });

  it("keeps the identity on an archived remediation carrier but drops its verdict, so an archived round is no longer comparable", () => {
    const [archived] = archiveTerminalWorkflowStepFailures([
      planRow({ planReviewArtifactFingerprint: FIRST, planReviewAttemptCount: 4 }),
    ]);

    // Deliberate decision, recorded because the spec demanded it be made rather than noticed: the
    // archive strip list omits this field, so artifact history outlives the carrier's blocking power.
    expect(archived?.planReviewArtifactFingerprint).toBe(FIRST);
    // The same archive strips `verdict`, and a verdict-less row is not a Plan Review rejection, so a
    // round over identical bytes that follows an archive is unknown and bills. Identity surviving
    // must not quietly become an exemption the operator already discharged.
    expect(archived?.verdict).toBeUndefined();
    expect(archived?.status).toBe("skipped");

    const current = planRow({
      startedAt: "2026-11-30T02:00:00.000Z",
      planReviewArtifactFingerprint: FIRST,
      planReviewAttemptCount: 4,
      priorAttempts: [archived as WorkflowStepResult],
    });
    expect(isPlanReviewRoundUnbilled(current, current, false)).toBe(false);
  });

  it("reports the round unbilled when a comparable non-archived rejection carries the same identity", () => {
    // Positive control for the case above: without it, `false` from an archived prior could just
    // mean the predicate never fires.
    const prior = planRow({ planReviewArtifactFingerprint: FIRST, planReviewAttemptCount: 4 });
    const current = planRow({
      startedAt: "2026-11-30T02:00:00.000Z",
      planReviewArtifactFingerprint: FIRST,
      planReviewAttemptCount: 4,
      priorAttempts: [prior],
    });

    expect(isPlanReviewRoundUnbilled(current, current, false)).toBe(true);
  });
});
