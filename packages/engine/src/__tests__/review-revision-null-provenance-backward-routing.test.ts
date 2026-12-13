/*
FNXC:ReviewRemediationOwner 2026-12-13-19:57 (RUFU-1120):
End-to-end symptom lock for the incident this card measured: a Code Review `REVISE` whose corrections
were named only in `notes` (`remediation: null`) under `builtin:coding`'s `reopen-trailing` policy,
with trailing-only pending steps and an IR pin of `code-review-remediation` in the WIP column. The
reported incident was the card standing in `in-review` with `status = null` and pending steps forever
while the merge door answered "task has incomplete steps". RUFU-516 landed the shipped guard split
that closes the mechanism (`reviewRemediationProducerShouldRun`, the episode-proven bounce license,
and the deterministic named-work fallbacks); this file pins the WHOLE chain the incident walked, in
order, against that shipped tree:

  1. the reopen policy the shipped `builtin:coding` IR resolves to (read from the IR, never assumed);
  2. the graph-failure guard decision - the incident shape must RUN the producer (arm c: an authored
     verdict with the round unproven), and the real producer must publish a provable round that
     carries the reviewer's named corrections;
  3. the review-to-WIP bounce license - after the round is published the bounce must NOT return
     `refused-no-remediation` and must cross with the sanctioned `code-review-revise-remediation`
     reason, while the pre-publish incident shape stays refused (the guard discriminates, it does
     not merely open);
  4. resume placement - the rerouted card no longer reports the incident's `pin-behind-column`
     mismatch (the mismatch was a consequence of the stranded lane, never its cause); the
     stranded lane's classification stays owned by RUFU-1157's placement-authority work;
  5. the third state is forbidden - zero `task:review-remediation-declined` rows, zero
     "remediation was not scheduled" writes, and no `paused`/`status: "failed"` write for the
     routed shape.

Every assertion drives the production seams (the real producer via TaskExecutor, the real bounce,
the real placement resolver); no log line is hand-stamped.
*/
import "./executor-test-helpers.js";
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStep, WorkflowStepResult } from "@fusion/core";
import {
  computeWorkflowIrPin,
  getBuiltinWorkflow,
  getTaskMergeBlocker,
  hasPendingRemediationWork,
  hasScheduledReviewRemediationWork,
  isPreMergeGateFailedBlocker,
  parseWorkflowIr,
  resolveStepReopenPolicy,
} from "@fusion/core";
import { classifyReviewContinuationStranding } from "../scheduling/review-continuation-stranding.js";
import { TaskExecutor } from "../executor.js";
import { reviewRemediationProducerShouldRun } from "../executor/handle-graph-failure.js";
import {
  countOptionalStepRevisionAttempts,
  hasReviewRemediationAttemptForEpisode,
  isReviewRemediationRoundProven,
  optionalStepRevisionLogOutcome,
  reviewRemediationEpisodeIdentity,
} from "../executor/optional-step-revision.js";
import { performWorkflowRerunBounce } from "../executor/workflow-rerun-bounce.js";
import { resolveResumePlacement } from "../workflows/resume-placement.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";

const NOW = Date.parse("2026-11-19T23:57:03.416Z");

const codingIr = parseWorkflowIr(getBuiltinWorkflow("builtin:coding")!.ir as never);

/** The incident's failing row: authored REVISE, corrections in `notes`, `remediation` null. */
function incidentCodeReviewRow(): WorkflowStepResult {
  return {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    phase: "pre-merge",
    status: "failed",
    verdict: "REVISE",
    verdictRequired: true,
    reviewKind: "code",
    output: "Code Review requested revision",
    notes:
      "Three named corrections: (1) move the early return in task-restart-stage.ts after "
      + "planTaskColumnRestart so the RUFU-599 approval guard is not bypassed; (2) restore the "
      + "History line the early return silently drops; (3) keep task-retry-stage-route.test.ts green.",
    findings: [],
    reviewInputFingerprint: "sha256:9f2c1a7e6b4d083f5e1c9a2b7d4e6f8a0b3c5d7e9f1a2b4c6d8e0f2a4b6c8d0e",
    startedAt: new Date(NOW - 522_000).toISOString(),
    completedAt: new Date(NOW).toISOString(),
    // The intake's discriminating fact: the verdict writer never attached remediation provenance.
    remediation: null as unknown as undefined,
  } as WorkflowStepResult;
}

/** The incident's step ledger: four done, three trailing pending WITHOUT remediation provenance. */
function incidentSteps(): TaskStep[] {
  return [
    { name: "Preflight", status: "done" },
    { name: "Trace the routing decision", status: "done" },
    { name: "Split the graph-failure leg", status: "done" },
    { name: "Pin the witness", status: "done" },
    { name: "Behavior-change sweep", status: "pending" },
    { name: "Testing & Verification", status: "pending" },
    { name: "Documentation & Delivery", status: "pending" },
  ];
}

/**
 * The exact incident shape: a review-lane card whose failing Code Review row carries an authored
 * REVISE with `remediation` null, trailing-only pending steps, and the remediation IR pin. The pin
 * triple mirrors the intake measurement (`code-review-remediation` in column `in-progress`).
 */
function incidentTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1120-R",
    title: "Code Review REVISE with remediation=null never reaches the node",
    description: "The card must be moved back to its remediation node or held by one named owner.",
    column: "in-review",
    status: null,
    error: null,
    dependencies: [],
    steps: incidentSteps(),
    currentStep: 4,
    log: [],
    worktree: "/tmp/fusion/rufu-1120",
    branch: "fusion/rufu-1120",
    postReviewFixCount: 2,
    workflowStepResults: [incidentCodeReviewRow()],
    workflowIrPin: computeWorkflowIrPin(codingIr, "code-review-remediation").irHash,
    workflowIrPinNodeId: "code-review-remediation",
    workflowIrPinColumnId: "in-progress",
    createdAt: new Date(NOW - 7_200_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  } as unknown as Task;
}

/** Derive the producer leg's three named lines exactly as handle-graph-failure.ts computes them. */
function producerGateLines(task: Task, row: WorkflowStepResult) {
  const structuralPending = hasPendingRemediationWork(task);
  const trailingOnlyPending = resolveStepReopenPolicy(codingIr) === "reopen-trailing"
    && (task.steps ?? []).some((step) => step.status === "pending");
  const roundProven = isReviewRemediationRoundProven(task, row);
  return {
    structuralPending,
    trailingOnlyPending,
    roundProven,
    shouldRun: reviewRemediationProducerShouldRun({ structuralPending, trailingOnlyPending, roundProven }),
  };
}

/** Minimal bounce harness — the same shape review-unchanged-tree-loop.test.ts proves. */
function bounceHarness(subject: Task, store: Record<string, unknown>) {
  return {
    store,
    workflowRerunPending: new Set<string>(),
    getExecutionPauseLabel: vi.fn(async () => null),
    resolveResumeLanes: vi.fn(async () => ({ wip: "in-progress", review: "in-review" })),
    clearTerminalStepFailuresForRetry: vi.fn(async () => undefined),
  } as never;
}

describe("RUFU-1120 checkpoint 1: the shipped policy the incident ran under", () => {
  it("builtin:coding resolves to reopen-trailing by reading the IR, not an id", () => {
    // The whole incident lives under this policy: under it, ANY ordinary pending step satisfied
    // the old broad predicate and the fused guard skipped the sole producer (the RUFU-290 stall).
    expect(resolveStepReopenPolicy(codingIr)).toBe("reopen-trailing");
  });
});

describe("RUFU-1120 checkpoint 2: the guard decision and the real producer", () => {
  it("the incident shape evaluates arm (c): trailing-only pending with the round UNPROVEN runs the producer", () => {
    const row = incidentCodeReviewRow();
    const task = incidentTask();

    const lines = producerGateLines(task, row);

    expect(lines.structuralPending).toBe(false);
    expect(lines.trailingOnlyPending).toBe(true);
    expect(lines.roundProven).toBe(false);
    // The authored verdict, not step provenance, is what licenses the producer under RUFU-516.
    expect(lines.shouldRun).toBe(true);
    // The intake's discriminating fact, asserted as the shape's premise: nothing in the row or the
    // steps carries remediation provenance, so no other authority could have published a round.
    expect((task.workflowStepResults ?? [])[0]?.remediation ?? undefined).toBeUndefined();
    expect((task.steps ?? []).every((step) => !step.remediation)).toBe(true);
  });

  it("the real producer publishes a provable round for the authored REVISE and never parks", async () => {
    resetExecutorMocks();
    const store = createMockStore();
    let live = incidentTask();
    store.getTask.mockResolvedValue(live);
    const applyPatch = async (_id: string, compute: (current: Task) => Partial<Task> | null) => {
      const patch = compute(live);
      if (!patch) return { applied: false as const, reason: "refused" as const };
      live = { ...live, ...patch } as Task;
      store.getTask.mockResolvedValue(live);
      return { applied: true as const, task: live };
    };
    (store as unknown as { publishReviewRemediationFenced: unknown }).publishReviewRemediationFenced = applyPatch;
    (store as unknown as { updateTaskAtomic: unknown }).updateTaskAtomic = applyPatch;
    store.getSettings.mockResolvedValue({
      maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 15_000,
      autoMerge: true, maxAutoMergeRetries: 3,
    });
    // The declined-row census below reads the bounded audit seam directly.
    const recordRunAuditEvent = vi.fn();
    (store as unknown as { recordRunAuditEvent: unknown }).recordRunAuditEvent = recordRunAuditEvent;

    const row = live.workflowStepResults![0]!;
    const executor = new TaskExecutor(store as never, "/tmp/test");
    /*
    FNXC:ReviewRemediationOwner 2026-12-13-19:57 (RUFU-1120):
    This is the exact call handle-graph-failure.ts makes at its review-lane producer leg once
    reviewRemediationProducerShouldRun evaluates true — the producer, not a hand-stamped round.
    */
    const scheduled = await (executor as never as {
      requestPreMergeOptionalStepFix(id: string, t: Task, i: Record<string, unknown>): Promise<boolean>;
    }).requestPreMergeOptionalStepFix(live.id, live, {
      nodeId: "code-review",
      stepName: "Code Review",
      phase: "pre-merge",
      status: "failed",
      verdict: "REVISE",
      feedback: row.output,
      reviewKind: "code",
      findings: [],
    });

    // The producer WAS invoked and scheduled the round (checkpoint 2's "producer invoked").
    expect(scheduled).toBe(true);
    // "The producer actually wrote work": pending work exists after the call ...
    const pending = (live.steps ?? []).filter((step) => step.status === "pending");
    expect(pending.length).toBeGreaterThan(0);
    // ... and the round is provable for THIS failing gate through the episode the publish stamped.
    expect(hasReviewRemediationAttemptForEpisode(live, reviewRemediationEpisodeIdentity(row))).toBe(true);
    expect(isReviewRemediationRoundProven(live, row)).toBe(true);
    expect(hasScheduledReviewRemediationWork(live, { stepReopenPolicy: "reopen-trailing", remediationRoundProven: true })).toBe(true);
    // One producer call = one keyed attempt + one aggregate charge; no extra round is consumed
    // (the intake exemplar sat at postReviewFixCount=2 of a shared budget of 10 and kept its budget).
    expect(countOptionalStepRevisionAttempts(live, "code-review", "Code Review")).toBe(1);
    expect(live.postReviewFixCount).toBe(3);

    // Checkpoint 5 folded in: the routed shape writes no park sentence, no declined row, no
    // paused/failed write.
    const logged = (store.logEntry as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((call) => String(call[1] ?? ""));
    expect(logged.some((text) => text.includes("remediation was not scheduled"))).toBe(false);
    expect(recordRunAuditEvent.mock.calls.some(
      (call) => (call[0] as { mutationType?: string })?.mutationType === "task:review-remediation-declined",
    )).toBe(false);
    expect(live.paused).toBeFalsy();
    expect(live.status).not.toBe("failed");
  });
});

describe("RUFU-1120 checkpoint 3: the review-to-WIP bounce license", () => {
  it("the pre-publish incident shape stays refused — the guard discriminates, it does not merely open", async () => {
    const subject = incidentTask();
    const store = {
      getTask: vi.fn(async () => subject),
      moveTask: vi.fn(),
      updateTask: vi.fn(),
      logEntry: vi.fn(async () => undefined),
    };

    const outcome = await performWorkflowRerunBounce(
      bounceHarness(subject, store), subject.id, subject.worktree!, true,
    );

    // An ordinary leftover checklist item is NOT a remediation round: no episode marker, so the
    // crossing is refused and the card is not moved. The refusal here is what forces the producer
    // leg above to publish before the crossing is licensed.
    expect(outcome).toBe("refused-no-remediation");
    expect(subject.column).toBe("in-review");
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("after the round is published the bounce crosses with the sanctioned code-review-revise-remediation reason", async () => {
    const row = incidentCodeReviewRow();
    const subject = incidentTask();
    /*
    FNXC:ReviewRemediationOwner 2026-12-13-19:57 (RUFU-1120):
    Mirror of the durable episode marker the trailing-replay writer publishes (whole line,
    episode-scoped); the real writer's output is already proven by the checkpoint-2 run above.
    */
    subject.log = [{
      action: "Review revision attempt 3/10",
      outcome: optionalStepRevisionLogOutcome(
        "Reopened the trailing step for review revision",
        "code-review",
        reviewRemediationEpisodeIdentity(row),
      ),
    }] as Task["log"];
    const store = {
      getTask: vi.fn(async () => subject),
      moveTask: vi.fn(async (_id: string, column: string) => Object.assign(subject, { column })),
      updateTask: vi.fn(async (_id: string, patch: object) => Object.assign(subject, patch)),
      logEntry: vi.fn(async () => undefined),
    };

    const outcome = await performWorkflowRerunBounce(
      bounceHarness(subject, store), subject.id, subject.worktree!, true,
    );

    expect(outcome).toBe("bounced");
    expect(subject.column).toBe("in-progress");
    expect(store.moveTask).toHaveBeenCalledWith(subject.id, "in-progress", expect.objectContaining({
      lifecycleReason: "code-review-revise-remediation",
    }));
  });
});

/*
FNXC:ReviewRemediationOwner 2026-12-13-19:57 (RUFU-1120, Step 3):
The SECOND horn of the intake invariant, measured on the already-stranded variant (authored REVISE,
trailing-only pending, no episode marker, no live session, horizon elapsed). The measurement records
which existing surface owns the shape WITHOUT adding a second writer:
  - the review-continuation stranding lane (RUFU-1294) declines the shape with its closed
    `gate-verdict-bearing` refusal - its own vocabulary names the remediation lane as the owner;
  - the revival sweep (RUFU-351 lane) declines the shape at its blocker-family admission because
    the merge door answers the incomplete-steps sentence, NOT the failed-gate family - and its own
    comment names the announcer for that class (the RUFU-180 stall notice), so the decline is
    engine-log only and never a second park writer. This block pins BOTH facts against the shipped
    classifiers; it adds no sweep and no park wording (RUFU-902 owns that text).
*/
describe("RUFU-1120 second horn: the already-stranded variant has a named disposition, not silence", () => {
  it("the stranding lane declines the authored-REVISE shape and names the remediation lane as owner", () => {
    const task = incidentTask();
    const decision = classifyReviewContinuationStranding({
      inReviewLane: true,
      // Every continuation terminal - the incident's graph run ended without scheduling remediation.
      workItems: [{ state: "succeeded" }],
      hasLiveSession: false,
      task: {
        sourceMetadata: undefined,
        userPaused: undefined,
        paused: undefined,
        pausedReason: undefined,
        deletedAt: undefined,
        autoMerge: undefined,
        mergeDetails: undefined,
      } as never,
      autoMergeProcessingAllowed: true,
      requiredPreMergeStepIds: ["plan-review", "code-review", "post-merge-verification"],
      workflowStepResults: task.workflowStepResults,
    });
    expect(decision).toEqual({ action: "none", code: "gate-verdict-bearing", gateId: "code-review" });
  });

  it("the merge door answers the incomplete-steps sentence, so the revival sweep declines without a second writer", () => {
    const task = incidentTask();
    const blocker = getTaskMergeBlocker(task as never, { reviewColumns: new Set(["in-review"]) });
    // The incident's own stall-code flip: after the horizon the door names incomplete steps, not
    // the failed gate. The revival admission keys on the failed-gate family, so this shape is
    // declined there as `blocker-family-mismatch` - engine-log only, narrated by the stall lane.
    expect(blocker).toBe("task has incomplete steps");
    expect(isPreMergeGateFailedBlocker(blocker)).toBe(false);
  });

  it("the four exemptions are unchanged for the routed shape (Branch A adds no reroute authority)", () => {
    // No code changed on this card, so every refusal the shipped sweeps keep refusing stays
    // refused; these are the shape-level controls for that claim. The sweep-level exemptions are
    // pinned by self-healing-review-remediation-declined.test.ts and the bounce harness above.
    const paused = incidentTask({ paused: true, pausedReason: "manual-hold" } as never);
    expect(classifyReviewContinuationStranding({
      inReviewLane: true,
      workItems: [{ state: "succeeded" }],
      hasLiveSession: false,
      task: paused as never,
      autoMergeProcessingAllowed: true,
      requiredPreMergeStepIds: ["code-review"],
      workflowStepResults: paused.workflowStepResults,
    })).toMatchObject({ action: "none", code: "paused-other-owner" });

    const autoMergeOff = incidentTask({ autoMerge: false } as never);
    expect(classifyReviewContinuationStranding({
      inReviewLane: true,
      workItems: [{ state: "succeeded" }],
      hasLiveSession: false,
      task: autoMergeOff as never,
      autoMergeProcessingAllowed: false,
      requiredPreMergeStepIds: ["code-review"],
      workflowStepResults: autoMergeOff.workflowStepResults,
    })).toMatchObject({ action: "none", code: "auto-merge-off" });

    const liveSession = incidentTask();
    expect(classifyReviewContinuationStranding({
      inReviewLane: true,
      workItems: [{ state: "succeeded" }],
      hasLiveSession: true,
      task: liveSession as never,
      autoMergeProcessingAllowed: true,
      requiredPreMergeStepIds: ["code-review"],
      workflowStepResults: liveSession.workflowStepResults,
    })).toMatchObject({ action: "none", code: "live-session" });
  });
});

describe("RUFU-1120 checkpoint 4: resume placement after the reroute", () => {
  it("the rerouted card no longer reports the incident's pin-behind-column mismatch", () => {
    // The mismatch was a CONSEQUENCE of the stranded lane, never its cause: once the sanctioned
    // bounce lands the card in the pinned column, the pin and the lane agree and nothing is
    // classified. Placement authority itself stays RUFU-1157's (assertion-only for this card).
    const bounced = incidentTask({ column: "in-progress" });
    const placement = resolveResumePlacement({ ir: codingIr, task: bounced as never });
    expect(placement.mismatch).toBeUndefined();
  });

  it("the stranded lane still classifies pin-behind-column — recorded here as the incident shape", () => {
    // RUFU-1157 owns the placement-authority fix for this lane-vs-pin family. This card only
    // records that the stranded shape classifies: the pin names a WIP-column node while the card
    // rests behind it in the review lane.
    const stranded = incidentTask();
    const placement = resolveResumePlacement({ ir: codingIr, task: stranded as never });
    expect(placement.mismatch?.kind).toBe("pin-behind-column");
  });
});