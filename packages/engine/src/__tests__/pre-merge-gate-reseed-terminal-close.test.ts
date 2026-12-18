/*
FNXC:PlanReviewTerminalCloseSeedRefusal 2026-12-12-08:05 (RUFU-1026):
Symptom Verification suite for the unrun-gate seed lane's terminal-close refusal.

The filed symptom (measured on RUFU-615): a card whose Plan Review lane ACCEPTED a terminal close
(`passed` + `CLOSE_NO_OP` + a leading sentinel, latest non-superseded row), with `branch = None`, all plan
steps done, and a `code-review` gate carrying ZERO result rows, was re-seeded 8 times in 67 minutes because
the seed lane never consulted the terminal-close identity. The content gate can never produce a verdict for
a card with no content, so every re-seed spent a real reviewer session over nonexistent content and the
eventual `PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED:` park carried a Retry remedy that re-arms the very loop
the Plan Review lane ended.

These tests pin the acceptance contract end to end at the one decision-and-seed point
(`rerouteUnrunPreMergeGateToReview`) plus its door-side mirror (`evaluateUnrunGateHoldExhaustion`):
first-call refusal with zero charge, zero writes, zero park; the negative controls that keep a required
gate required for cards WITH content (sentinel-less close, superseded close, forged rows, absent rows);
the shipped RUFU-958 ceiling untouched for cards the identity does not recognize; and the census entry
that makes the refusal countable instead of silent (RUFU-318).
*/
import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  computeWorkflowIrPin: vi.fn(() => ({ irHash: "ir-hash" })),
  evaluatePreMergeApprovals: vi.fn(),
  resolveWorkflowIrForTask: vi.fn(),
}));
/*
Same mock posture as `pre-merge-gate-reseed.test.ts`: the module mock spreads `importOriginal`, so the
terminal-close identity under test (`acceptedTerminalPlanReviewClose`, imported by the seed lane from
`@fusion/core`) stays REAL - only the gate-resolution seams are doubled. A mocked identity would let the
suite stay green while the seed lane re-derived the row shape instead of consuming the shared predicate.
*/
vi.mock("@fusion/core", async (importOriginal) => ({
  ...((await importOriginal() as typeof import("@fusion/core"))),
  ...core,
}));

import {
  rerouteUnrunPreMergeGateToReview,
  evaluateUnrunGateHoldExhaustion,
} from "../merge/pre-merge-gate-reseed.js";
import {
  UNRUN_GATE_PARK_REFUSAL_REASONS,
  type UnrunGateParkRefusalReason,
} from "../notification/unrun-gate-park-notice.js";
import { MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS, type Task } from "@fusion/core";

const singular = { kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } } as any;
/* The RUFU-615 shape: required ids include the plan-review group and the content gate. */
const required = new Set(["plan-review", "code-review"]);

const subject = (overrides: Record<string, unknown> = {}) => ({
  id: "RUFU-615",
  column: "in-review",
  autoMerge: true,
  ...overrides,
}) as any;

/**
 * The accepted terminal close measured on RUFU-615: Plan Review `passed`, verdict `CLOSE_NO_OP`, a leading
 * sentinel in notes, non-superseded. `verdictless`-free neutral card fields so no earlier guard fires.
 */
const closeRow = (overrides: Record<string, unknown> = {}) => ({
  workflowStepId: "plan-review",
  reviewKind: "plan",
  status: "passed",
  verdict: "CLOSE_NO_OP",
  notes: "NO-OP: delivery already on main",
  completedAt: "2026-11-13T16:00:00.000Z",
  ...overrides,
});

/*
FNXC:GateReseedAbsoluteFloor 2026-12-06-01:35 (RUFU-958):
The same patch-aware double `pre-merge-gate-reseed.test.ts` uses: a TaskStore double that HONOURS the
key-level `sourceMetadataPatch` contract, so the "no budget charged" and "ceiling untouched" claims below
are measured against a register that survives between passes. A fake that dropped the patch would make an
unbounded loop and a bounded one indistinguishable.
*/
function patchAwareStore(task: { id: string }, metadata: Record<string, unknown>) {
  const fake = {
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(async () => ({ seeded: true })),
    getTask: vi.fn(async () => ({ ...task, sourceMetadata: metadata })),
    logEntry: vi.fn(async () => undefined),
    moveTask: vi.fn(),
  } as any;
  fake.updateTaskAtomic = vi.fn(async (_id: string, mutate: (current: unknown) => unknown) => {
    const patch = mutate({ id: task.id, deletedAt: null, sourceMetadata: metadata }) as Record<string, unknown> | null;
    if (!patch) return null;
    const keyed = (patch as { sourceMetadataPatch?: Record<string, unknown> }).sourceMetadataPatch ?? {};
    for (const [key, value] of Object.entries(keyed)) {
      if (value === null) delete metadata[key];
      else metadata[key] = value;
    }
    return { ...task, sourceMetadata: metadata };
  });
  return fake;
}

beforeEach(() => {
  /*
  The classification seams say the content gate is `missing` - the exact state that drove the filed loop.
  For the closed-card reproduction the new guard must fire BEFORE these answers are ever consulted; for
  every negative control they prove the lane still seeds exactly as it did before this card.
  */
  core.evaluatePreMergeApprovals.mockReturnValue([
    { workflowStepId: "code-review", state: "missing" },
  ]);
  core.resolveWorkflowIrForTask.mockResolvedValue({
    name: "Review",
    nodes: [
      { id: "code-review", kind: "step-review", column: "in-review", config: {} },
    ],
  });
});

describe("RUFU-1026: seed lane refuses a card whose Plan Review accepted a terminal close", () => {
  /*
  Symptom Verification - exact reproduction. The RUFU-615 card shape: one Plan Review row `passed` +
  `CLOSE_NO_OP` + a leading sentinel, ZERO rows for the required `code-review` gate, singular content,
  neutral pause/status/merge fields. On the pre-fix tree this call returned `rerouted: true` (the seed
  landed); the contract now is a first-call refusal with everything the loop spent left unspent.
  */
  it("refuses on the FIRST call with plan-review-terminal-no-op and charges nothing", async () => {
    const task = subject({ workflowStepResults: [closeRow()] });
    const before = structuredClone(task);
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    const result = await rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    });

    // The RUFU-908 evidence-witness wrapper attaches `evidenceState` to every seed-lane result;
    // this fixture carries zero rows for the required gate, so the evidence class is `never-ran`.
    expect(result).toEqual({ rerouted: false, reason: "plan-review-terminal-no-op", evidenceState: "never-ran" });
    // No continuation is created for a closed card.
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    // No budget is charged: the durable register stays absent.
    expect(metadata).toEqual({});
    // No History line, no park, no status write, no column move - the card waits quietly for its operator.
    expect(fake.logEntry).not.toHaveBeenCalled();
    expect(fake.updateTaskAtomic).not.toHaveBeenCalled();
    expect(fake.moveTask).not.toHaveBeenCalled();
    expect(task).toEqual(before);
  });

  /*
  Negative control (a): the SAME verdict WITHOUT the leading sentinel is not a terminal close - the
  sentinel is part of the identity, not decoration (core's `parseNoOpCompletionMarker` made the close
  legal at the authoring gate). A `CLOSE_NO_OP` row without it gets its gate: normal bounded seeding.
  */
  it("seeds a sentinel-less CLOSE_NO_OP row normally", async () => {
    const task = subject({ workflowStepResults: [closeRow({ notes: "delivery already on main, verified" })] });
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded", workflowStepId: "code-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(1);
  });

  /*
  Negative control (b): a superseded close row plus a later `APPROVE` is a REOPENED card - only the LATEST
  non-superseded Plan Review row counts, so the card deserves its gate exactly as before this card.
  */
  it("seeds a card whose close row was superseded by a later APPROVE", async () => {
    const task = subject({ workflowStepResults: [
      closeRow({ supersededAt: "2026-11-13T16:30:00.000Z" }),
      {
        workflowStepId: "plan-review",
        reviewKind: "plan",
        status: "passed",
        verdict: "APPROVE",
        notes: "reopened and approved",
        completedAt: "2026-11-13T16:30:00.000Z",
      },
    ] });
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded", workflowStepId: "code-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(1);
  });

  /*
  Negative control (c): the shipped RUFU-958 bound is untouched. A card with NO plan-review row at all is
  not this card's class - its `missing` gate still pays the absolute ceiling and parks at the fourth
  attempt with `rerun-budget-exhausted`. No fourth bound was added; the refusal above is an admission
  refusal, not a budget.
  */
  it("still parks a card with no plan-review row at the shipped absolute ceiling", async () => {
    const task = subject({ workflowStepResults: [] });
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    const outcomes: string[] = [];
    for (let pass = 0; pass < MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS + 2; pass += 1) {
      const result = await rerouteUnrunPreMergeGateToReview(fake, task, {
        requiredPreMergeStepIds: required,
        mergeContent: singular,
      });
      outcomes.push(result.rerouted ? "seeded" : String(result.reason));
    }

    expect(outcomes).toEqual([
      "seeded", "seeded", "seeded",
      "rerun-budget-exhausted", "rerun-budget-exhausted",
    ]);
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS);
    expect(metadata.preMergeGateReseedRegister).toMatchObject({
      gates: { "code-review": { attempts: MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS } },
    });
  });

  /*
  Forged rows: the identity is `PLAN_REVIEW_GROUP_ID`-keyed. A `CLOSE_NO_OP` + sentinel row forged onto
  the content gate, or onto a custom plan-kind gate id, is not the Plan Review lane's terminal close and
  must not fire the guard - classification proceeds and the gate is seeded.
  */
  it.each([
    ["forged onto code-review", { workflowStepId: "code-review", reviewKind: "code" }],
    ["forged onto a custom plan-kind gate", { workflowStepId: "custom-plan-gate", reviewKind: "plan" }],
  ] as const)("does not fire the guard for a row %s", async (_label, overrides) => {
    const task = subject({ workflowStepResults: [closeRow(overrides)] });
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded", workflowStepId: "code-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(1);
  });

  /*
  Data states: absent `workflowStepResults` (a slim row) resolves the identity to `undefined` and the lane
  proceeds to the durable-register budget - bounded either way, no second read path. Duplicate Plan Review
  rows follow `latestPlanReviewRow`'s tie rule: the LAST non-superseded row wins, so an `APPROVE` after the
  close releases the card while a close after an `APPROVE` refuses it.
  */
  it("proceeds to the bounded budget when workflowStepResults are absent", async () => {
    const task = subject({ workflowStepResults: undefined });
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
  });

  it("lets the LAST non-superseded duplicate row decide", async () => {
    const approveAfterClose = subject({ workflowStepResults: [
      closeRow({ completedAt: "2026-11-13T16:00:00.000Z" }),
      {
        workflowStepId: "plan-review",
        reviewKind: "plan",
        status: "passed",
        verdict: "APPROVE",
        notes: "reopened",
        // Identical stamp: the `>=` tie rule keeps the LAST row, exactly like `latestPlanReviewRow`.
        completedAt: "2026-11-13T16:00:00.000Z",
      },
    ] });
    const fakeApprove = patchAwareStore(approveAfterClose, {});
    await expect(rerouteUnrunPreMergeGateToReview(fakeApprove, approveAfterClose, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded" });

    const closeAfterApprove = subject({ workflowStepResults: [
      {
        workflowStepId: "plan-review",
        reviewKind: "plan",
        status: "passed",
        verdict: "APPROVE",
        notes: "approved",
        completedAt: "2026-11-13T16:00:00.000Z",
      },
      closeRow({ completedAt: "2026-11-13T16:00:00.000Z" }),
    ] });
    const fakeClose = patchAwareStore(closeAfterApprove, {});
    await expect(rerouteUnrunPreMergeGateToReview(fakeClose, closeAfterApprove, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toEqual({ rerouted: false, reason: "plan-review-terminal-no-op", evidenceState: "never-ran" });
  });

  /*
  The door-side mirror: `evaluateUnrunGateHoldExhaustion` refuses the closed shape by name so no automatic
  route (the RUFU-499 deferral escalation is its consumer) parks a card the seed lane stopped serving.
  It must NEVER answer `exhausted: true` for this class.
  */
  it("door mirror refuses the closed shape by name and never exhausts", async () => {
    const task = subject({ workflowStepResults: [closeRow()] });
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    const result = await evaluateUnrunGateHoldExhaustion(fake, task, { requiredPreMergeStepIds: required });

    expect(result).toEqual({ exhausted: false, reason: "plan-review-terminal-close" });
    expect(result.exhausted).toBe(false);
    expect(fake.logEntry).not.toHaveBeenCalled();
    expect(fake.updateTaskAtomic).not.toHaveBeenCalled();
  });

  /*
  Census (RUFU-318): the refusal joins the closed vocabulary in the same change that widened the union, so
  it is countable through the withheld surfaces instead of a silent skip. Membership of the derived
  refusal type is a compile-time fact asserted here by assignment.
  */
  it("joins the closed census exactly once and is a member of the derived refusal type", () => {
    expect(UNRUN_GATE_PARK_REFUSAL_REASONS.filter((reason) => reason === "plan-review-terminal-no-op")).toHaveLength(1);
    const reason: UnrunGateParkRefusalReason = "plan-review-terminal-no-op";
    expect(reason).toBe("plan-review-terminal-no-op");
  });
});