import { leaseAwareClaimOccupancy } from "./claim-occupancy-test-helpers.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  PLAN_LOCK_UNAVAILABLE_DIAGNOSTIC: "Plan approved but spec lock unavailable:",
  computeWorkflowIrPin: vi.fn(() => ({ irHash: "ir-hash" })),
  evaluatePreMergeApprovals: vi.fn(),
  resolveWorkflowIrForTask: vi.fn(),
}));
/*
FNXC:LifecycleContainment 2026-09-02-22:41:
RUFU-178: the re-seed now clamps its targetColumn through the SHARED core helper, so the module
mock keeps the real `clampReviewGateEntry` — a hand-cloned fake would let the seed and the column
boundary drift while the suite stayed green, which is the whole failure mode the extraction removed.
*/
vi.mock("@fusion/core", async (importOriginal) => ({
  ...((await importOriginal() as typeof import("@fusion/core"))),
  ...core,
}));

import {
  classifyUnrunGatePark,
  IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX,
  IN_REVIEW_STALL_DEADLOCK_OBSERVATION_CLAUSE,
  isRecoverableUnrunGatePark,
  MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS,
  MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON,
  rerouteFailedNoVerdictPreMergeGateToReview,
  rerouteUnrunPreMergeGateToReview,
  verdictlessGateRerunLogMarker,
} from "../merge/pre-merge-gate-reseed.js";
// Real core class (the module mock spreads importOriginal), so the throw below is the production error.
import { PRE_MERGE_STEPS_NOT_RUN_BLOCKER, STALE_CONTENT_APPROVAL_BLOCKER, PRE_MERGE_STEPS_FAILED_BLOCKER, TaskNotFoundError, WORKFLOW_DRIFT_PARK_MESSAGE, MERGE_GATE_REROUTE_EPISODE_METADATA_KEY, MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS, buildManualRetryResetPatch, type Task } from "@fusion/core";

const singular = { kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } } as any;
const subject = (overrides: Record<string, unknown> = {}) => ({
  id: "FN-9243",
  column: "in-review",
  autoMerge: true,
  workflowStepResults: [{ workflowStepId: "plan-review", status: "passed", reviewKind: "plan" }],
  ...overrides,
}) as any;

/*
FNXC:NoVerdictRerunBudget 2026-10-01-01:29 (RUFU-449, RUFU-452):
The re-seed lanes count their durable rerun budget from task-log markers, so the shared fake must expose
both halves of that seam: `getTask` for the DURABLE row the counter reads, and `logEntry` for the marker
written after a seed lands. RUFU-452 moved the source of truth: `log` on the task is a board PROJECTION
and is never consulted, so a budget test states its strikes through `storeWithDurableLog(...)` and keeps
the projection slim (`log: []`) the way `listTasks({ slim: true })` hands it over. A fixture that puts
strikes only on the projection now asserts the opposite claim.
*/
function store(seeded = true) {
  return {
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(async () => ({ seeded })),
    getTask: vi.fn(async () => null),
    logEntry: vi.fn(async () => undefined),
    moveTask: vi.fn(),
  } as any;
}

/*
FNXC:GateReseedAbsoluteFloor 2026-12-06-01:35 (RUFU-958):
A TaskStore double that HONOURS the key-level `sourceMetadataPatch` contract the real store implements: each
patched key is merged into `sourceMetadata` (a `null` value deletes it) and the durable row read back carries
the merged result. Any budget that claims to survive between passes can only be tested against a double that
does this — a fake that merely records the patch makes every pass read an empty register, so an unbounded loop
and a bounded one are indistinguishable and the test is green over the bug it was written for.
*/
function patchAwareStore(task: { id: string }, metadata: Record<string, unknown>) {
  const fake = store();
  fake.getTask = vi.fn(async () => ({ ...task, sourceMetadata: metadata }));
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

const required = new Set(["security-review", "code-review"]);

beforeEach(() => {
  core.evaluatePreMergeApprovals.mockReturnValue([
    { workflowStepId: "security-review", state: "missing" },
    { workflowStepId: "code-review", state: "missing" },
  ]);
  core.resolveWorkflowIrForTask.mockResolvedValue({
    name: "Review",
    nodes: [
      { id: "security-review", kind: "optional-group", column: "in-progress", config: {} },
      { id: "code-review", kind: "step-review", column: "in-review", config: {} },
    ],
  });
});

describe("unrun pre-merge gate reseed", () => {
  it.each(["output", "notes"])("does not redispatch deterministic plan-lock failures carried in %s", async (field) => {
    const fake = store();
    const task = subject({ workflowStepResults: [{
      workflowStepId: "security-review", reviewKind: "plan", status: "failed",
      [field]: "Plan approved but spec lock unavailable: mission-missing (mission).",
    }] });
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
        requiredPreMergeStepIds: required, mergeContent: singular,
      })).rerouted).toBe(false);
    }
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it.each([rerouteUnrunPreMergeGateToReview, rerouteFailedNoVerdictPreMergeGateToReview])("never seeds pre-merge work after landing", async (reroute) => {
    const fake = store();
    const task = subject({ mergeDetails: { mergeConfirmed: true }, workflowStepResults: [{ workflowStepId: "code-review", status: "failed" }] });
    expect((await reroute(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular })).rerouted).toBe(false);
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("bounds consecutive failed no-verdict attempts without discarding evidence", async () => {
    const fake = store();
    const failure = { workflowStepId: "code-review", phase: "pre-merge", status: "failed" };
    const task = subject({ workflowStepResults: [{ ...failure, priorAttempts: [failure, failure, failure] }] });
    const before = structuredClone(task);
    expect((await rerouteFailedNoVerdictPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular })).rerouted).toBe(false);
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(task).toEqual(before);
  });

  it("allows recovery for new review input despite old failure history", async () => {
    const fake = store();
    const failure = { workflowStepId: "code-review", status: "failed", reviewInputFingerprint: "old" };
    const task = subject({ workflowStepResults: [{ ...failure, reviewInputFingerprint: "new", priorAttempts: [failure, failure, failure] }] });
    expect((await rerouteFailedNoVerdictPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular })).rerouted).toBe(true);
  });

  it("seeds the earliest missing gate without mutating review evidence or moving the card", async () => {
    const task = subject();
    const before = structuredClone(task);
    const fake = store();

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular }))
      .resolves.toMatchObject({ rerouted: true, reason: "seeded", nodeId: "security-review", workflowStepId: "security-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "FN-9243", nodeId: "security-review", state: "runnable", sourceColumn: "in-review", targetColumn: "in-progress",
    }), leaseAwareClaimOccupancy);
    expect(fake.moveTask).not.toHaveBeenCalled();
    expect(task).toEqual(before);
  });

  /*
  FNXC:OwedVerdictSkipSeedable 2026-12-02-08:52 (RUFU-1212):
  THE OWNERLESS `skipped` ROW IS NOW SEEDABLE, AND SEEDING IT MUST NOT INVENT AN OPINION.
  Measured live 2026-12-02T08:44Z: RUFU-641 and RUFU-947 both sat `in-review` with `code-review` =
  `skipped`, no `bypassedBy`, and no lane able to re-run the gate, because the seedable set admitted only a
  zero-row gate and a `failed` no-verdict row. This case pins the third arm end-to-end at this seam: the
  seed is installed for the named gate, the reason names the shape (so the caller's History line cannot say
  "never ran" about a gate that ran), the card's row is byte-identical afterwards, and no waiver or verdict
  is authored — the platform asks for a real review instead of waiving one (FN-7720 stays the operator's
  own lever, not this lane's).
  */
  it("seeds a required gate whose only row is an unwaived terminal skipped, authoring no waiver", async () => {
    core.evaluatePreMergeApprovals.mockReturnValueOnce([
      { workflowStepId: "security-review", state: "approved" },
      { workflowStepId: "code-review", state: "not-approved", owedVerdictSkip: true },
    ]);
    const task = subject({ workflowStepResults: [
      { workflowStepId: "plan-review", status: "passed", reviewKind: "plan" },
      { workflowStepId: "code-review", phase: "pre-merge", status: "skipped", reviewKind: "code" },
    ] });
    const before = structuredClone(task);
    const fake = store();

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular }))
      .resolves.toMatchObject({ rerouted: true, reason: "owed-verdict-skip-seeded", nodeId: "code-review", workflowStepId: "code-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "FN-9243", nodeId: "code-review", state: "runnable",
    }), leaseAwareClaimOccupancy);
    // No row rewrite, no waiver, no verdict, no lane move.
    expect(task).toEqual(before);
    expect(fake.moveTask).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalledWith(task.id, expect.stringContaining("[verdictless-gate-rerun]"));
  });

  /*
  FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641, code-review round 11 finding F2):
  FOR THIS CLASS THE REGISTER IS THE ONLY BOUND, SO THE CHARGE MUST HAVE A WITNESS. The seed lane may not rewrite
  a gate result row, and the owed-verdict row carries no counter of its own, so `recordMergeGateRerouteSeed` is
  the sole durable record that a re-run was ever offered. A test that only asserts the seed resolved proves the
  card was offered work and never proves anyone counted the offers -- which is precisely how RUFU-588 looped 21
  times. The field asserted below (`sourceMetadataPatch[mergeGateRerouteEpisode].rerouteCount`) is written by
  that charge and by nothing else in this path.
  */
  it("charges the owed-verdict re-seed into the rolling re-route register", async () => {
    core.evaluatePreMergeApprovals.mockReturnValueOnce([
      { workflowStepId: "security-review", state: "approved" },
      { workflowStepId: "code-review", state: "not-approved", owedVerdictSkip: true },
    ]);
    const task = subject({ workflowStepResults: [
      { workflowStepId: "plan-review", status: "passed", reviewKind: "plan" },
      { workflowStepId: "code-review", phase: "pre-merge", status: "skipped", reviewKind: "code" },
    ] });
    const patches: Array<Record<string, any>> = [];
    const fake = store();
    fake.updateTaskAtomic = vi.fn(async (_id: string, mutate: (current: unknown) => unknown) => {
      const patch = mutate({ id: task.id, deletedAt: null, sourceMetadata: {} });
      if (patch) patches.push(patch as Record<string, any>);
      return null;
    });

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular }))
      .resolves.toMatchObject({ rerouted: true, reason: "owed-verdict-skip-seeded" });

    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    This assertion used to be `toHaveBeenCalledTimes(1)`. A landed seed now pays TWO durable registers and
    each is its own key-level patch: RUFU-588's rolling re-route episode (rate) and this card's absolute
    per-gate ceiling (count). Both writes stay key-level, so the assertion below names each charge by the key
    it writes rather than by a call count — which is the stronger form: a call count says "two writes
    happened", the keyed assertions say "these two budgets were charged and nothing else was touched".
    */
    expect(fake.updateTaskAtomic).toHaveBeenCalledTimes(2);
    expect(patches).toHaveLength(2);
    const chargedKeys = patches.flatMap((patch) => Object.keys(patch.sourceMetadataPatch ?? {}));
    expect(chargedKeys).toContain(MERGE_GATE_REROUTE_EPISODE_METADATA_KEY);
    expect(chargedKeys).toContain("preMergeGateReseedRegister");
    expect(patches.find((patch) => patch.sourceMetadataPatch[MERGE_GATE_REROUTE_EPISODE_METADATA_KEY])!.sourceMetadataPatch[MERGE_GATE_REROUTE_EPISODE_METADATA_KEY]).toMatchObject({
      rerouteCount: 1,
      lastGateId: "code-review",
    });
    expect(patches.find((patch) => patch.sourceMetadataPatch.preMergeGateReseedRegister)!.sourceMetadataPatch.preMergeGateReseedRegister).toMatchObject({
      gates: { "code-review": { attempts: 1, lastLane: "seed-seam" } },
    });
  });

  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-06-01:35 (RUFU-958):
  THE HEADLINE SYMPTOM, END TO END. A required gate with ZERO result rows is the `missing` class, and on the
  pre-fix base NO seam bounded it: RUFU-588's register counts re-seeds inside a rolling window and opens a new
  window once the old one lapses, so a gate re-seeded every ~16 minutes never accumulates three in one window
  and its park never fires; RUFU-449/452's per-gate ceiling sat behind `targetClass === "verdictless"`, which a
  `missing` gate cannot satisfy. Measured on the card this spec came from: 122 re-seed lines in one day, one
  every 4-6 minutes, each costing a full reviewer session over an empty diff.

  So the loop is run here as it actually runs — the same card, the same zero-row gate, `MAX + 2` passes — and
  the store applies key-level `sourceMetadataPatch` the way the real TaskStore does, because the whole claim is
  that the count survives between passes. A fake that dropped the patch would make every pass look like attempt
  one and this case would pass against the unfixed code.
  */
  it("stops seeding a missing gate at the absolute ceiling instead of re-seeding forever", async () => {
    const task = subject();
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    const outcomes: string[] = [];
    for (let pass = 0; pass < MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS + 2; pass += 1) {
      const result = await rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular });
      outcomes.push(result.rerouted ? "seeded" : String(result.reason));
    }

    expect(outcomes).toEqual([
      "seeded", "seeded", "seeded",
      // Passes 4 and 5: the ceiling is spent, and it STAYS spent — a re-arm is the operator's door alone.
      "rerun-budget-exhausted", "rerun-budget-exhausted",
    ]);
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS);
    expect(metadata.preMergeGateReseedRegister).toMatchObject({
      gates: { "security-review": { attempts: MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS } },
    });
    // The ceiling refuses; it never moves the card or rewrites a gate row.
    expect(fake.moveTask).not.toHaveBeenCalled();
  });

  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-06-01:35 (RUFU-958):
  The pair control that makes the case above non-vacuous: the SAME loop with the operator's re-arm applied
  between rounds must keep seeding, because a bound with no door is a dead end, not a budget. This is
  RUFU-395's rule in its third form — "a park which reads a number Retry cannot reset has no door" — and the
  re-arm used here is the real `buildManualRetryResetPatch`, the same primitive the CLI, the agent Retry tool
  and the dashboard route funnel through, not a hand-written metadata wipe.
  */
  it("keeps seeding after an operator re-arm, so the ceiling has a door", async () => {
    const task = subject();
    const metadata: Record<string, unknown> = {};
    const fake = patchAwareStore(task, metadata);

    for (let pass = 0; pass < MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS; pass += 1) {
      expect((await rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular })).rerouted).toBe(true);
    }
    expect((await rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular })).rerouted).toBe(false);

    const reArm = buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true });
    for (const [key, value] of Object.entries(reArm.sourceMetadataPatch ?? {})) {
      if (value === null) delete metadata[key];
      else metadata[key] = value;
    }

    expect((await rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular })).rerouted).toBe(true);
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS + 1);
  });

  it.each([
    ["undefined results", subject({ workflowStepResults: undefined }), required, singular, "seeded"],
    ["empty results", subject({ workflowStepResults: [] }), required, singular, "seeded"],
    ["all reported", subject(), required, singular, "no-unrun-gate"],
    ["no enabled gates", subject(), new Set<string>(), singular, "no-unrun-gate"],
    ["workspace content", subject(), required, { kind: "workspace" }, "not-singular"],
    ["workspace task", subject({ workspaceWorktrees: {} }), required, singular, "not-singular"],
    ["operator hold", subject({ paused: true }), required, singular, "operator-held"],
  ] as const)("declines %s without writes", async (_label, task, requiredIds, content, reason) => {
    if (reason === "no-unrun-gate" && requiredIds.size > 0) core.evaluatePreMergeApprovals.mockReturnValueOnce([
      { workflowStepId: "security-review", state: "approved" },
      { workflowStepId: "code-review", state: "approved" },
    ]);
    const before = structuredClone(task);
    const fake = store();
    const result = await rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: requiredIds, mergeContent: content as any });
    expect(result.reason).toBe(reason);
    expect(fake.moveTask).not.toHaveBeenCalled();
    expect(task).toEqual(before);
  });

  it("preserves last-result semantics and marks a raced seed as an active continuation", async () => {
    core.evaluatePreMergeApprovals.mockReturnValueOnce([
      { workflowStepId: "security-review", state: "approved" },
      { workflowStepId: "code-review", state: "missing" },
    ]);
    const task = subject({ workflowStepResults: [{ workflowStepId: "security-review", status: "failed" }, { workflowStepId: "security-review", status: "passed", verdict: "APPROVE" }] });
    const before = structuredClone(task);
    const fake = store(false);
    await expect(rerouteUnrunPreMergeGateToReview(fake, task, { requiredPreMergeStepIds: required, mergeContent: singular }))
      .resolves.toMatchObject({ rerouted: false, reason: "active-continuation", nodeId: "code-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(1);
    expect(fake.moveTask).not.toHaveBeenCalled();
    expect(task).toEqual(before);
  });

  it("declines a missing gate absent from the workflow route", async () => {
    core.resolveWorkflowIrForTask.mockResolvedValueOnce({ name: "Review", nodes: [] });
    const fake = store();
    await expect(rerouteUnrunPreMergeGateToReview(fake, subject(), { requiredPreMergeStepIds: required, mergeContent: singular }))
      .resolves.toMatchObject({ rerouted: false, reason: "no-review-route" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  /*
  FNXC:LifecycleContainment 2026-09-02-22:41:
  RUFU-178 (the RUFU-172 wedge): the gate the re-seed picks can be authored in a LATER lane the card
  has already passed. The continuation must never name that column — the boundary enters backward
  review-gate moves in place, so the seed names the card's current column instead.
  */
  it("clamps a planning-lane plan-review gate to the review lane the card stands in", async () => {
    core.evaluatePreMergeApprovals.mockReturnValueOnce([{ workflowStepId: "plan-review", state: "missing" }]);
    core.resolveWorkflowIrForTask.mockResolvedValueOnce({
      name: "Coding",
      columns: [
        { id: "todo", name: "Ready", traits: [{ trait: "hold", config: { release: "capacity" } }] },
        { id: "in-review", name: "Review", traits: [{ trait: "merge-blocker" }, { trait: "human-review" }] },
      ],
      nodes: [{ id: "plan-review", kind: "optional-group", column: "todo", config: {} }],
    });
    const fake = store();
    await expect(rerouteUnrunPreMergeGateToReview(fake, subject(), { requiredPreMergeStepIds: new Set(["plan-review"]), mergeContent: singular }))
      .resolves.toMatchObject({ rerouted: true, reason: "seeded", nodeId: "plan-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "FN-9243", nodeId: "plan-review", state: "runnable", sourceColumn: "in-review", targetColumn: "in-review",
    }), leaseAwareClaimOccupancy);
    expect(fake.moveTask).not.toHaveBeenCalled();
  });

  it("keeps the node column for a forward review-gate entry", async () => {
    core.evaluatePreMergeApprovals.mockReturnValueOnce([{ workflowStepId: "code-review", state: "missing" }]);
    core.resolveWorkflowIrForTask.mockResolvedValueOnce({
      name: "Coding",
      columns: [
        { id: "in-progress", name: "WIP", traits: [{ trait: "wip", config: {} }] },
        { id: "in-review", name: "Review", traits: [{ trait: "merge-blocker" }, { trait: "human-review" }] },
      ],
      nodes: [{ id: "code-review", kind: "step-review", column: "in-review", config: {} }],
    });
    const fake = store();
    await expect(rerouteUnrunPreMergeGateToReview(fake, subject({ column: "in-progress" }), { requiredPreMergeStepIds: new Set(["code-review"]), mergeContent: singular }))
      .resolves.toMatchObject({ rerouted: true, reason: "seeded", nodeId: "code-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: "code-review", sourceColumn: "in-progress", targetColumn: "in-review",
    }), leaseAwareClaimOccupancy);
  });

  it("re-seeds exactly a failed no-verdict code review while retaining its finding evidence", async () => {
    const task = subject({
      steps: [{ name: "Documentation & Delivery", status: "done" }],
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        findings: [{ id: "fn-9372-unfixed-pipeline-smoke", severity: "critical" }],
      }],
    });
    const before = structuredClone(task);
    const fake = store();

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded", nodeId: "code-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      taskId: task.id,
      nodeId: "code-review",
      runId: expect.stringContaining("failed-no-verdict-pre-merge-gate-reseed"),
    }), leaseAwareClaimOccupancy);
    expect(task).toEqual(before);
    expect(task.steps).toHaveLength(1);
    expect(task.steps[0]).toMatchObject({ status: "done" });
  });

  it.each([
    ["a real REVISE", { status: "failed", verdict: "REVISE" }],
    ["a pending result", { status: "pending" }],
    ["a bypassed result", { status: "skipped", bypassedBy: "operator" }],
    ["a post-merge result", { status: "failed", phase: "post-merge" }],
  ])("does not re-run %s", async (_label, result) => {
    const fake = store();
    const task = subject({ workflowStepResults: [{ workflowStepId: "code-review", phase: "pre-merge", ...result }] });
    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: false, reason: "no-failed-no-verdict-gate" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  /*
  FNXC:NoVerdictRerunBudget 2026-09-30-14:34 (RUFU-449):
  Invariant, not repro: a required gate that dies the same way is re-run a bounded number of times, and
  every re-run is visible on the card. The budget is shared with the unrun-gate lane on purpose, so
  `missing`/`verdictless`/`failed-no-verdict` passes through one gate consume ONE 3-strike budget.
  */
  function rerunMarkers(gateId: string, count: number): Array<{ action: string }> {
    return Array.from({ length: count }, (_unused, index) => ({
      action: `[verdictless-gate-rerun] gate '${gateId}' verdict-less failure, re-seeded in place for a fresh run`
        + ` (rerun ${index + 1} of 3)`,
    }));
  }

  /**
   * The durable row the counter reads, kept separate from the caller's projection — RUFU-452's
   * source-of-truth seam. Pair with a `log: []` projection to reproduce a slim board read.
   */
  function storeWithDurableLog(log: Array<{ action: string }>) {
    const fake = store();
    fake.getTask = vi.fn(async () => ({ log }));
    return fake;
  }

  const failedNoVerdictResult = { workflowStepId: "code-review", phase: "pre-merge", status: "failed" };

  it("logs the rerun marker on the card for each bounded re-seed of a verdict-less gate", async () => {
    const task = subject({ workflowStepResults: [failedNoVerdictResult] });
    const fake = store();

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded" });

    expect(fake.logEntry).toHaveBeenCalledWith(task.id, expect.stringContaining(
      "[verdictless-gate-rerun] gate 'code-review'",
    ));
    expect(fake.logEntry).toHaveBeenCalledWith(task.id, expect.stringContaining("rerun 1 of 3"));
  });

  /*
  FNXC:NoVerdictRerunBudget 2026-10-01-02:45 (RUFU-452):
  Fresh-card semantics stay decision-neutral for every shape of an absent durable log: no row at all
  (`getTask` → `null`, the default every other test here already relies on), a row with no `log` field,
  and a row whose `log` is `undefined` are all zero strikes, so a first re-run still seeds and labels
  itself honestly. Only a REJECTED read is fail-closed — see the pair further below.
  */
  it.each([
    ["no durable row", null],
    ["a durable row with no log field", {}],
    ["a durable row whose log is undefined", { log: undefined }],
  ])("counts zero strikes for %s and seeds the first re-run", async (_shape, durable) => {
    const task = subject({ workflowStepResults: [failedNoVerdictResult], log: [] });
    const fake = store();
    fake.getTask = vi.fn(async () => durable);

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
    expect(fake.logEntry).toHaveBeenCalledWith(task.id, expect.stringContaining("rerun 1 of 3"));
  });

  it.each([1, 2])("re-seeds a verdict-less gate up to the cap (durable markers so far: %i)", async (existing) => {
    const task = subject({ workflowStepResults: [failedNoVerdictResult], log: [] });
    const fake = storeWithDurableLog(rerunMarkers("code-review", existing));

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
    expect(fake.logEntry).toHaveBeenCalledWith(task.id, expect.stringContaining(`rerun ${existing + 1} of 3`));
  });

  it("stops re-seeding once the shared per-gate budget is spent and says why", async () => {
    const task = subject({ workflowStepResults: [failedNoVerdictResult], log: [] });
    const before = structuredClone(task);
    const fake = storeWithDurableLog(rerunMarkers("code-review", MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS));

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({
      rerouted: false, reason: "rerun-budget-exhausted", nodeId: "code-review", workflowStepId: "code-review",
    });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
    expect(task).toEqual(before);
  });

  it("counts a marker written by the unrun-gate lane against the same per-gate budget", async () => {
    // A verdict-less failed row: the class the unrun lane counts against the shared budget.
    core.evaluatePreMergeApprovals.mockReturnValueOnce([
      { workflowStepId: "code-review", state: "approved", verdictLessFailed: true },
    ]);
    const task = subject({ workflowStepResults: [], log: [] });
    const fake = storeWithDurableLog(rerunMarkers("code-review", MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS));

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: false, reason: "rerun-budget-exhausted" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  /*
  FNXC:NoVerdictRerunBudget 2026-10-01-01:29 (RUFU-452):
  The mirror-image control for the pair below: strikes that live only on the caller's projection must
  NOT spend a strike — pre-fix this card was refused with `rerun-budget-exhausted` while its durable
  log held nothing at all. The same trusted projection that under-counted on a slim read over-counted
  here, which is the whole argument for one source of truth.
  */
  it("counts a marker-bearing projection as zero strikes when the durable row holds none", async () => {
    const task = subject({
      workflowStepResults: [failedNoVerdictResult],
      log: rerunMarkers("code-review", MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS),
    });
    const fake = storeWithDurableLog([]);

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
    expect(fake.getTask).toHaveBeenCalledWith(task.id);
    expect(fake.logEntry).toHaveBeenCalledWith(task.id, expect.stringContaining("rerun 1 of 3"));
  });

  /*
  FNXC:NoVerdictRerunBudget 2026-10-01-01:29 (RUFU-452):
  A board read is a PROJECTION, not an absence. `listTasks({ slim: true })` answers `log: []` for a card
  whose durable log carries every strike, so the old `Array.isArray(task.log) ? task.log : hydrate`
  arm never hydrated on a production read and the per-(task, gate) budget read zero strikes forever —
  measured 2026-09-30 as 11 strikes on RUFU-281 all claiming `rerun 1 of 3`. These two cases are the
  shape the engine actually hands the counter (an empty projection plus a marker-bearing durable row)
  through BOTH lanes that consume the shared budget; the `log: []` on the projection is what makes the
  case reachable at all, which is why the pre-fix suite — whose only hydration case deleted `log`
  outright — could never have caught it.
  */
  it("refuses the sixth re-run when the durable row holds the strikes the empty projection hid (no-verdict lane)", async () => {
    const durable = { log: rerunMarkers("code-review", MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS) };
    const task = subject({ workflowStepResults: [failedNoVerdictResult], log: [] });
    const fake = store();
    fake.getTask = vi.fn(async () => durable);

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: false, reason: "rerun-budget-exhausted", workflowStepId: "code-review" });
    expect(fake.getTask).toHaveBeenCalledWith(task.id);
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
  });

  it("refuses the sixth re-run when the durable row holds the strikes the empty projection hid (unrun-gate lane)", async () => {
    // A verdict-less failed row classified through the unrun lane: same shared budget, other call site.
    core.evaluatePreMergeApprovals.mockReturnValueOnce([
      { workflowStepId: "code-review", state: "approved", verdictLessFailed: true },
    ]);
    const durable = { log: rerunMarkers("code-review", MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS) };
    const task = subject({ workflowStepResults: [], log: [] });
    const fake = store();
    fake.getTask = vi.fn(async () => durable);

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: false, reason: "rerun-budget-exhausted", workflowStepId: "code-review" });
    expect(fake.getTask).toHaveBeenCalledWith(task.id);
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  /*
  FNXC:NoVerdictRerunBudget 2026-10-01-01:52 (RUFU-452):
  The budget is per (task, GATE), and now that the count comes from the durable log the scoping rule
  is load-bearing: a card whose `plan-review` gate burned its three strikes must still get its three
  honest `code-review` re-runs. Matching stays on the quoted gate id inside the marker prefix, so
  another gate's strikes are inert here.
  */
  it("does not let another gate's durable markers spend this gate's budget", async () => {
    const task = subject({ workflowStepResults: [failedNoVerdictResult], log: [] });
    const fake = storeWithDurableLog(rerunMarkers("plan-review", MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS));

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
    expect(fake.logEntry).toHaveBeenCalledWith(task.id, expect.stringContaining("rerun 1 of 3"));
  });

  /*
  FNXC:NoVerdictRerunBudget 2026-10-01-01:52 (RUFU-452):
  Fail-closed on an unreadable durable row. Swallowing the read error would count zero strikes, i.e.
  exactly the false "budget is fresh" evidence RUFU-452 exists to remove — a flaky sink must cost a
  skipped card, not an unlimited re-seed of a gate that keeps dying without a verdict. Every caller
  contains the rejection (`.catch` in project-engine/self-healing, try/catch in handle-graph-failure
  and the no-verdict sweep), which is why propagating is safe rather than a new crash surface.
  */
  it("seeds nothing when the durable read is rejected (no-verdict lane)", async () => {
    const task = subject({ workflowStepResults: [failedNoVerdictResult], log: [] });
    const fake = store();
    fake.getTask = vi.fn(async () => { throw new Error("durable read unavailable"); });

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).rejects.toThrow("durable read unavailable");
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
  });

  it("seeds nothing when the durable read is rejected (unrun-gate lane)", async () => {
    core.evaluatePreMergeApprovals.mockReturnValueOnce([
      { workflowStepId: "code-review", state: "approved", verdictLessFailed: true },
    ]);
    const task = subject({ workflowStepResults: [], log: [] });
    const fake = store();
    fake.getTask = vi.fn(async () => { throw new Error("durable read unavailable"); });

    await expect(rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).rejects.toThrow("durable read unavailable");
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
  });

  /*
  FNXC:NoVerdictRerunBudget 2026-10-02-09:10 (RUFU-452):
  The counter filters markers out of the WHOLE retained durable log, so ordinary churn between strikes
  (comments, status writes, other lanes' entries) must not hide a spent budget. This is the reach for
  the retention bound stated on the counter: `logEntryImpl` keeps only the newest
  `DEFAULT_TASK_ACTIVITY_LOG_ENTRY_LIMIT` (1,000) entries, so churn is guaranteed while strikes are
  young — a counter that only inspected consecutive rows, or that read the newest N entries, would
  lose the budget here. It also pins that the read passes no `activityLogLimit`.
  */
  it("counts strikes separated by unrelated durable log churn", async () => {
    const churn = (index: number) => ({ action: `Heartbeat move to in-review (${index})` });
    const strike = (n: number) => ({
      action: `${verdictlessGateRerunLogMarker("code-review")} verdict-less failure, re-seeded in place` +
        ` for a fresh run (rerun ${n} of 3)`,
    });
    const durable = {
      log: [
        strike(1),
        ...Array.from({ length: 5 }, (_unused, index) => churn(index)),
        strike(2),
        ...Array.from({ length: 40 }, (_unused, index) => churn(index + 5)),
        strike(3),
        churn(99),
      ],
    };
    const task = subject({ workflowStepResults: [failedNoVerdictResult], log: [] });
    const fake = store();
    fake.getTask = vi.fn(async () => durable);

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: false, reason: "rerun-budget-exhausted", workflowStepId: "code-review" });
    expect(fake.getTask).toHaveBeenCalledWith(task.id);
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  /*
  FNXC:NoVerdictRerunBudget 2026-10-02-09:10 (RUFU-452):
  The production shape of a missing durable row is a THROW, not a `null`: the real `getTask` raises
  `TaskNotFoundError` for an absent id and `TaskDeletedError` for a soft-deleted card. So "the card is
  gone" travels the same fail-closed path as "the row is unreadable" and seeds nothing — seeding a
  soft-deleted card would strand a continuation on a row no read path can show. This pins that the
  engine lane does not special-case the 404 into a fresh budget, which is the distinction the
  decision-neutral `null` arm (fake/legacy stores) must keep.
  */
  it("seeds nothing when the durable read throws TaskNotFoundError (the real store's missing row)", async () => {
    const task = subject({ workflowStepResults: [failedNoVerdictResult], log: [] });
    const fake = store();
    fake.getTask = vi.fn(async () => { throw new TaskNotFoundError(task.id); });

    await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    })).rejects.toThrow(new TaskNotFoundError(task.id));
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
  });

  it("refuses duplicate dispatch, manual hold, and selection change", async () => {
    const retryTask = subject({ workflowStepResults: [{ workflowStepId: "code-review", phase: "pre-merge", status: "failed" }] });
    const duplicate = store(false);
    await expect(rerouteFailedNoVerdictPreMergeGateToReview(duplicate, retryTask, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: false, reason: "active-continuation", nodeId: "code-review" });

    for (const [task, content, expected] of [
      [subject({ paused: true, workflowStepResults: retryTask.workflowStepResults }), singular, "operator-held"],
    ] as const) {
      const fake = store();
      await expect(rerouteFailedNoVerdictPreMergeGateToReview(fake, task, {
        requiredPreMergeStepIds: required,
        mergeContent: content as any,
      })).resolves.toMatchObject({ rerouted: false, reason: expected });
      expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    }

    /*
    FNXC:NoVerdictWorkspaceSeed 2026-09-28-09:15 (RUFU-391): this lane used to answer a workspace card
    with "not-singular". The idle seed reads no merge content at all, so that guard never protected
    anything — it only kept workspace cards from the review re-run they were owed, and on a board of
    workspace cards that meant the verdict-less gate was never re-run. Non-singular content now seeds;
    the unrun-gate lane keeps its own content guard untouched.
    */
    const workspaceFake = store();
    await expect(rerouteFailedNoVerdictPreMergeGateToReview(workspaceFake, retryTask, {
      requiredPreMergeStepIds: required,
      mergeContent: { kind: "workspace" } as any,
    })).resolves.toMatchObject({ rerouted: true, nodeId: "code-review" });
    expect(workspaceFake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(1);

    const changed = store(false);
    changed.seedWorkspaceCodeReviewContinuationIfIdle.mockResolvedValueOnce({ seeded: false, reason: "workflow-selection-changed" });
    await expect(rerouteFailedNoVerdictPreMergeGateToReview(changed, retryTask, {
      requiredPreMergeStepIds: required,
      mergeContent: singular,
      expectedWorkflowSelection: { workflowId: "builtin:coding", stepIds: ["code-review"] },
    })).resolves.toMatchObject({ rerouted: false, reason: "workflow-selection-changed" });
  });
});

/*
FNXC:UnrunGateStallParkAdmission 2026-11-19-19:20 (RUFU-641):
The never-ran hall held three private answers to one question — "is this pause the engine's own
watchdog park?": `classifyUnrunGatePark` vetoed every pause, the seed route compared `pausedReason`
behind `allowDeadlockPark`, and `isRecoverableUnrunGatePark` compared that literal again. A card the
watchdog parked over a required gate with ZERO result rows was therefore admitted by the seed lane and
refused by the filter in front of it, so it had no owner at all. This truth table is the agreement
contract: no card may be admitted by one sentence-reading site and refused by another on the basis of
the pause alone. The ONE measured exception is `isRecoverableUnrunGatePark`, whose deciding act is a
live merge-blocker re-proof rather than the persisted sentence and whose population includes the
`AUTO_MERGE_RETRY_REJECTED:` wrap the canonical predicate refuses by design; it is pinned here so a
later edit cannot silently re-canonicalize it and strand that class in neither hall.
*/
describe("unrun-gate stall-park admission agreement (RUFU-641)", () => {
  /*
  FNXC:StallSentenceContract 2026-11-30-02:17 (RUFU-641):
  The sentence is ASSEMBLED from the two exported production constants and the separator/count the
  disposition itself composes (`self-healing.ts`: `${PREFIX}${code} — ${count} ${CLAUSE}${reason}`), never
  hand-typed. RUFU-851 landed the observation clause as a constant precisely because a second copy of the
  wording is how a fixture silently stops describing the sentence its producer writes; a first draft of this
  block carried such a copy and had to be replaced before it could rot.
  */
  const stallError = (reason: string) =>
    `${IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX}merge-blocker \u2014 3 ${IN_REVIEW_STALL_DEADLOCK_OBSERVATION_CLAUSE}${reason}`;
  const retryWrap = (taskId: string, reason: string) =>
    `AUTO_MERGE_RETRY_REJECTED: Cannot merge ${taskId}: ${reason}`;
  const gates = new Set(["plan-review", "code-review"]);

  /** The watchdog-parked card whose SECOND required gate has zero rows: the shape no filter admitted. */
  function parked(overrides: Record<string, unknown> = {}) {
    return {
      id: "RUFU-641",
      column: "in-review",
      status: "failed",
      autoMerge: true,
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      error: stallError(PRE_MERGE_STEPS_NOT_RUN_BLOCKER),
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "failed", verdict: "REVISE", reviewKind: "plan" },
      ],
      steps: [],
      ...overrides,
    } as unknown as Task;
  }

  it("classifies the engine's own stall park and names the never-ran gate", () => {
    /*
    FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
    `classifyUnrunGatePark` now also reports the evidence class beside shape and missing gates. This card
    carries no destruction witness, so the class is the un-witnessed default `never-ran` — an honest
    record of the change, not a weakening: the shape and the gate list are asserted exactly as before.
    */
    expect(classifyUnrunGatePark(parked(), gates))
      .toEqual({ shape: "raw-blocker", missingGateIds: ["code-review"], evidenceState: "never-ran" });
  });

  it("keeps the pair control identical: the same card unpaused classifies the same way", () => {
    expect(classifyUnrunGatePark(parked({ paused: false, pausedReason: undefined }), gates))
      .toEqual(classifyUnrunGatePark(parked(), gates));
  });

  it.each([
    ["an operator pause", { userPaused: true }],
    ["a soft-deleted card", { deletedAt: "2026-09-01T00:00:00.000Z" }],
    ["an unrelated automation pause", { pausedReason: "capacity-oversubscribed" }],
    ["a pause with no reason at all", { pausedReason: undefined }],
    ["a park whose error a later failure replaced", { error: retryWrap("RUFU-641", "task is marked 'needs-replan'") }],
  ])("refuses %s in the sentence-reading classifier", (_name, hold) => {
    expect(classifyUnrunGatePark(parked(hold), gates)).toBeUndefined();
  });

  it("admits a stall park over a non-gate blocker when a required gate has zero rows (RUFU-656)", () => {
    /*
    FNXC:MissingGateStallParkRecovery 2026-12-12-23:16 (RUFU-656):
    The new truth for the shape this block's refusal list used to carry. A deadlock sentence whose tail
    names a NON-gate blocker ("task has incomplete steps") never embedded the not-run refusal, so the
    error-content arm refused it - while the zero-row `code-review` gate had no owner at all. The
    never-ran gate is a separate fact from whatever blocker the door last recorded: the arm admits it
    under the new `stall-deadlock` shape. The sweep's own steps guard (a card with unfinished steps is
    skipped before classification ever matters) and the seed lane's content guards keep the admission
    safe; the single-ownership bound on the TAIL (stale-content / failed-steps tails stay refused) is
    asserted beside this row.
    */
    expect(classifyUnrunGatePark(parked({ error: stallError("task has incomplete steps") }), gates))
      .toEqual({ shape: "stall-deadlock", missingGateIds: ["code-review"], evidenceState: "never-ran" });
    // The single-ownership tail bound: a stale-content tail names the stale-content hall (RUFU-343),
    // so the never-ran arm must not claim it.
    expect(classifyUnrunGatePark(parked({ error: stallError(STALE_CONTENT_APPROVAL_BLOCKER) }), gates)).toBeUndefined();
    // ... and so must a failed-steps tail, which names the row-driven remediation/revival lanes.
    expect(classifyUnrunGatePark(parked({ error: stallError(PRE_MERGE_STEPS_FAILED_BLOCKER) }), gates)).toBeUndefined();
  });

  it("seeds the engine's stall park when the caller declares that intent", async () => {
    core.evaluatePreMergeApprovals.mockReturnValue([{ workflowStepId: "code-review", state: "missing" }]);
    const fake = store();
    await expect(rerouteUnrunPreMergeGateToReview(fake, parked(), {
      requiredPreMergeStepIds: new Set(["code-review"]), mergeContent: singular, allowDeadlockPark: true,
    })).resolves.toMatchObject({ rerouted: true, reason: "seeded", nodeId: "code-review" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: "code-review" }), leaseAwareClaimOccupancy);
  });

  it("still refuses that same park when the caller withholds the deadlock-park intent", async () => {
    core.evaluatePreMergeApprovals.mockReturnValue([{ workflowStepId: "code-review", state: "missing" }]);
    const fake = store();
    await expect(rerouteUnrunPreMergeGateToReview(fake, parked(), {
      requiredPreMergeStepIds: new Set(["code-review"]), mergeContent: singular,
    })).resolves.toMatchObject({ rerouted: false, reason: "operator-held" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("refuses a deadlock pause whose error a later unrelated failure replaced", async () => {
    /*
    The deliberate tightening this card ships. The pause REASON alone used to authorize the seed, so a
    card whose `error` had since been overwritten by an unrelated terminal was seeded and its recovery
    cleared the pause, erasing the operator's only view of the newer failure. The canonical predicate
    requires the watchdog's own sentence on the row, so this row is now `operator-held`.
    */
    core.evaluatePreMergeApprovals.mockReturnValue([{ workflowStepId: "code-review", state: "missing" }]);
    const fake = store();
    await expect(rerouteUnrunPreMergeGateToReview(fake, parked({ error: retryWrap("RUFU-641", PRE_MERGE_STEPS_NOT_RUN_BLOCKER) }), {
      requiredPreMergeStepIds: new Set(["code-review"]), mergeContent: singular, allowDeadlockPark: true,
    })).resolves.toMatchObject({ rerouted: false, reason: "operator-held" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("keeps the retry-rejected wrap in the live-re-proof hall and out of the sentence-reading one", () => {
    const wrapped = parked({ error: retryWrap("RUFU-641", PRE_MERGE_STEPS_NOT_RUN_BLOCKER) });
    // Hall 1's protected population: a deadlock pause over the wrapped never-ran sentence. The canonical
    // predicate refuses it by design (it demands the deadlock error PREFIX), so canonicalizing hall 1
    // would strand the card in neither hall — and because the stall classifier early-returns on a
    // paused card, that pause could never lift itself.
    expect(isRecoverableUnrunGatePark(wrapped)).toBe(true);
    expect(classifyUnrunGatePark(wrapped, gates)).toBeUndefined();
    // The drift-park sentence is the same hall's and stays admitted - taken from the producer's ONE
    // spelling (RUFU-1252), not re-typed here, so the matcher and this row cannot drift apart.
    expect(isRecoverableUnrunGatePark(parked({
      workflowIrPin: null,
      error: WORKFLOW_DRIFT_PARK_MESSAGE,
    }))).toBe(true);
  });

  /*
  FNXC:UnrunGateStallParkAdmission 2026-11-30-02:17 (RUFU-641, Step 5 census):
  RUFU-588 landed a SECOND engine-authored pause in this lane after this card was authored:
  `MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON`, written when the rolling re-route budget is spent. Widening the
  classifier's pause half must not silently adopt it - the canonical predicate refuses it, so the card keeps
  its own named `reroute-budget-parked` refusal and its own operator door (`Retry`), spends no starvation
  drop here, and never gets a repair that would erase the badge naming the spent budget.
  */
  it("leaves the re-route-budget park to its own named refusal and operator door", () => {
    const budgetParked = parked({ pausedReason: MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON });
    expect(classifyUnrunGatePark(budgetParked, gates)).toBeUndefined();
    core.evaluatePreMergeApprovals.mockReturnValue([{ workflowStepId: "code-review", state: "missing" }]);
    return expect(rerouteUnrunPreMergeGateToReview(store(), budgetParked, {
      requiredPreMergeStepIds: new Set(["code-review"]), mergeContent: singular, allowDeadlockPark: true,
    })).resolves.toMatchObject({ rerouted: false, reason: "reroute-budget-parked" });
  });

  it("refuses operator consent in the live-re-proof hall too, and its sentence arms did not move", () => {
    expect(isRecoverableUnrunGatePark(parked({ userPaused: true }))).toBe(false);
    expect(isRecoverableUnrunGatePark(parked({ autoMerge: false }))).toBe(false);
    expect(isRecoverableUnrunGatePark(parked({ deletedAt: "2026-09-01T00:00:00.000Z" }))).toBe(false);
    // The content condition is an exact tail match and stays one: a sentence that does not END with the
    // bare blocker refuses even on a canonical stall park.
    expect(isRecoverableUnrunGatePark(parked({ error: stallError(`Cannot merge RUFU-641: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER} (drifted)`) }))).toBe(false);
  });
});
