/**
 * FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516):
 * The remediation-existence predicate that decides whether the sole producer of review fix work is
 * ever asked to run. Measured on RUFU-290 (2026-10-02, main 6b46cadd64): an authored `REVISE` proved
 * the change was absent, `hasPendingReviewRemediationWork` answered true for an ordinary leftover
 * pending step under the default `reopen-trailing` policy, the producer was never invoked, and the
 * card stayed in `in-review` with `status = None`, `error = None`, and no owner.
 *
 * Case 3 is the polarity this revision of the plan exists to protect: after the REAL producer has run
 * once, the trailing replay occurrence is pending with no structural `Fix:` provenance, and the only
 * thing distinguishing it from the incident shape is the durable episode marker. It is driven through
 * the production producer, never by hand-stamping a log line, so the test also proves the writer
 * exists at the seam it is claimed to sit at.
 */
import "./executor-test-helpers.js";
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStep, WorkflowStepResult } from "@fusion/core";
import { hasScheduledReviewRemediationWork } from "@fusion/core";
import { TaskExecutor } from "../executor.js";
import { classifyReviewLaneRemediationDecline } from "../executor/handle-graph-failure.js";
import { sendTaskBackForFix } from "../executor/send-task-back-for-fix.js";
import { reopenLastStepForRevision } from "../executor/reopen-last-step-for-revision.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";
import {
  REVIEW_REMEDIATION_EPISODE_MARKER,
  countOptionalStepRevisionAttempts,
  hasReviewRemediationAttemptForEpisode,
  isReviewRemediationRoundProven,
  optionalStepRevisionLogOutcome,
  reviewRemediationEpisodeIdentity,
} from "../executor/optional-step-revision.js";

const NOW = Date.parse("2026-10-02T19:48:03.000Z");

function failedCodeReviewRow(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    phase: "pre-merge",
    status: "failed",
    verdict: "REVISE",
    verdictRequired: true,
    reviewKind: "code",
    output: "The RUFU-516 change is not present in the worktree",
    notes: "",
    reviewInputFingerprint: "sha256:measured-fingerprint",
    startedAt: new Date(NOW - 60_000).toISOString(),
    completedAt: new Date(NOW - 30_000).toISOString(),
    ...overrides,
  } as WorkflowStepResult;
}

function incidentTask(steps: TaskStep[], row: WorkflowStepResult): Task {
  return {
    id: "RUFU-516",
    title: "Review lane accepts a card with zero commits",
    description: "Every decline must name an owner.",
    column: "in-review",
    status: null,
    error: null,
    dependencies: [],
    steps,
    currentStep: 0,
    log: [],
    worktree: "/tmp/fusion/rufu-516",
    postReviewFixCount: 0,
    workflowStepResults: [row],
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  } as unknown as Task;
}

/** A task whose log carries the episode marker the trailing-replay writer publishes for `row`. */
function taskWithPublishedRound(row: WorkflowStepResult, steps: TaskStep[] = []): Task {
  const task = incidentTask(steps, row);
  task.log = [{
    action: "Review revision attempt 1/3",
    outcome: optionalStepRevisionLogOutcome(
      "Reopened the trailing step for review revision",
      "code-review",
      reviewRemediationEpisodeIdentity(row),
    ),
  }] as Task["log"];
  return task;
}

describe("RUFU-516 isReviewRemediationRoundProven", () => {
  it("degrades open when no failing pre-merge row resolves", () => {
    // No failing gate means nothing to prove. Refusing here would strand a card that has no round
    // to remediate, which is the false-decline the spec forbids.
    expect(isReviewRemediationRoundProven(incidentTask([], failedCodeReviewRow()), undefined)).toBe(true);
  });

  it("proves the round from the episode marker the trailing-replay writer publishes", () => {
    const row = failedCodeReviewRow();
    expect(isReviewRemediationRoundProven(taskWithPublishedRound(row), row)).toBe(true);
    // The marker is episode-scoped: a newer failed occurrence is a different round.
    const newerRow = failedCodeReviewRow({ completedAt: new Date(NOW + 60_000).toISOString() });
    expect(reviewRemediationEpisodeIdentity(newerRow)).not.toBe(reviewRemediationEpisodeIdentity(row));
    expect(isReviewRemediationRoundProven(taskWithPublishedRound(row), newerRow)).toBe(false);
  });

  it("is false for the incident shape: an authored REVISE with no marker for its episode", () => {
    const row = failedCodeReviewRow();
    expect(isReviewRemediationRoundProven(incidentTask([], row), row)).toBe(false);
  });

  it("honors a claim signature where one exists, without depending on it", () => {
    const row = failedCodeReviewRow({ remediationAttemptSignature: "code-review\0episode" });
    // Precondition for the whole design: no production writer stamps this at these seams.
    expect(hasReviewRemediationAttemptForEpisode(incidentTask([], row), reviewRemediationEpisodeIdentity(row))).toBe(false);
    expect(isReviewRemediationRoundProven(incidentTask([], row), row)).toBe(true);
  });

  it("excludes claim bookkeeping from the episode identity so an owner holding a round keeps its identity", () => {
    const row = failedCodeReviewRow();
    const withClaim = { ...row, remediationAttemptSignature: "claimed" } as WorkflowStepResult;
    expect(reviewRemediationEpisodeIdentity(withClaim)).toBe(reviewRemediationEpisodeIdentity(row));
  });

  it("reads the marker only as a whole line, matching the writer's format", () => {
    const row = failedCodeReviewRow();
    const identity = reviewRemediationEpisodeIdentity(row);
    expect(hasReviewRemediationAttemptForEpisode(taskWithPublishedRound(row), identity)).toBe(true);
    // A truncated digest or an embedded mention must not satisfy the predicate — a substring hit
    // would let an unrelated log line impersonate a published round.
    expect(hasReviewRemediationAttemptForEpisode(taskWithPublishedRound(row), identity.slice(0, 20))).toBe(false);
    expect(hasReviewRemediationAttemptForEpisode({
      log: [{ action: "x", outcome: `see ${REVIEW_REMEDIATION_EPISODE_MARKER} ${identity} here` }],
    } as unknown as Task, identity)).toBe(false);
  });
});

describe("RUFU-516 the fall-through names its guard and its owner", () => {
  const inputs = {
    paused: false,
    verdictlessRerunDeclined: false,
    remediationRoundProven: false,
    producerInvoked: true,
  };

  it("every decline cause names an owner and a state-changing action", () => {
    const shapes = {
      "operator-paused": { ...inputs, paused: true, producerInvoked: false },
      "verdictless-rerun-declined": { ...inputs, verdictlessRerunDeclined: true, producerInvoked: false },
      "retained-refusal": { ...inputs, retainedRefusal: "checkout-unavailable" },
      "round-proven": { ...inputs, remediationRoundProven: true, producerInvoked: false },
      "producer-not-reached": { ...inputs, producerInvoked: false },
      /*
      FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:42 (RUFU-902):
      The residue split by the producer report. No report means no evidence of narration, so the
      silent variant is the default residue shape.
      */
      "producer-declined-silent": inputs,
      "producer-declined-narrated": { ...inputs, producerReport: { scheduled: false, narrated: true } },
    } as const;
    for (const [expectedCause, input] of Object.entries(shapes)) {
      const decline = classifyReviewLaneRemediationDecline(input);
      expect(decline.cause).toBe(expectedCause);
      // The invariant: no arm is allowed to state an absence without saying who holds the card and
      // what action can change the state.
      expect(decline.owner).toContain("Owner:");
      expect(decline.owner.length).toBeGreaterThan(80);
      expect(decline.clause).toContain("remediation was not scheduled");
    }
  });

  it("never offers an action that replays the same refusing path", () => {
    // The incident's own dead loop: a re-dispatch re-reads the same stored refusal, so the remedy
    // for a retained refusal and for a published round must not be "retry the task".
    const retained = classifyReviewLaneRemediationDecline({ ...inputs, retainedRefusal: "revision-budget-exhausted" });
    expect(retained.owner).not.toMatch(/retry the task/i);
    expect(retained.clause).toContain("revision-budget-exhausted");
    const proven = classifyReviewLaneRemediationDecline({ ...inputs, remediationRoundProven: true, producerInvoked: false });
    expect(proven.owner).not.toMatch(/retry the task/i);
  });

  it("does not claim a decline the producer never made", () => {
    const notReached = classifyReviewLaneRemediationDecline({ ...inputs, producerInvoked: false });
    expect(notReached.cause).toBe("producer-not-reached");
    expect(notReached.clause).not.toContain("declined the round");
  });
});

describe("RUFU-516 the guard's decision over the two polar shapes", () => {
  const pendingPlain: TaskStep = { name: "Documentation & Delivery", status: "pending" };

  it("refuses the incident shape and admits the published round, on the same checklist", () => {
    const row = failedCodeReviewRow();
    const guard = (task: Task, proven: boolean) =>
      hasScheduledReviewRemediationWork(task, { stepReopenPolicy: "reopen-trailing", remediationRoundProven: proven });

    const incident = incidentTask([pendingPlain], row);
    expect(isReviewRemediationRoundProven(incident, row)).toBe(false);
    expect(guard(incident, false)).toBe(false);

    const published = taskWithPublishedRound(row, [pendingPlain]);
    expect(isReviewRemediationRoundProven(published, row)).toBe(true);
    expect(guard(published, true)).toBe(true);
  });
});

/*
FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516):
Case 3, driven end-to-end. The producer is the real `requestPreMergeOptionalStepFix` on a real
TaskExecutor; nothing here hand-stamps a log line. The assertion chain is the polarity claim itself:
before the producer runs the guard says "no round is proven" (so the guard would call the producer,
which is the fix), and after it runs the guard says "a round is proven" (so the guard will not call it
again, and the review→WIP crossing is licensed). If the episode marker were only written by an
adjacent lane, the middle assertion would fail and this file would say so.
*/
describe("RUFU-516 case 3: after the real producer runs, the trailing round is provable", () => {
  it("the producer's own publish makes the guard admit a step with no structural Fix: provenance", async () => {
    resetExecutorMocks();
    const store = createMockStore();
    const row = failedCodeReviewRow();
    let live = incidentTask([{ name: "Implementation", status: "done" }], row);
    store.getTask.mockResolvedValue(live);
    (store as unknown as { updateTaskAtomic: unknown }).updateTaskAtomic =
      async (_id: string, compute: (current: Task) => Record<string, unknown> | null) => {
        const patch = compute(live);
        if (patch) live = { ...live, ...patch } as Task;
        return live;
      };
    (store as unknown as { publishReviewRemediationFenced: unknown }).publishReviewRemediationFenced =
      async (_id: string, mutate: (current: Task) => Partial<Task> | null) => {
        const patch = mutate(live);
        if (!patch) return { applied: false as const, reason: "refused" as const };
        live = { ...live, ...patch } as Task;
        store.getTask.mockResolvedValue(live);
        return { applied: true as const, task: live };
      };
    store.getSettings.mockResolvedValue({
      maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 15_000,
      autoMerge: true, maxAutoMergeRetries: 3,
    });
    const executor = new TaskExecutor(store as never, "/tmp/test");
    const request = (task: Task) => (executor as never as {
      requestPreMergeOptionalStepFix(id: string, t: Task, i: Record<string, unknown>): Promise<boolean>;
    }).requestPreMergeOptionalStepFix(task.id, task, {
      nodeId: "code-review",
      stepName: "Code Review",
      phase: "pre-merge",
      status: "failed",
      verdict: "REVISE",
      feedback: row.output,
      findings: [],
    });

    const guard = (task: Task) => {
      const failing = (task.workflowStepResults ?? []).find((result) => result.workflowStepId === "code-review");
      return hasScheduledReviewRemediationWork(task, {
        stepReopenPolicy: "reopen-trailing",
        remediationRoundProven: isReviewRemediationRoundProven(task, failing),
      });
    };

    // Before: the guard would call the producer. (The frozen broad predicate answers true here and
    // would have skipped it — that is the RUFU-290 stall, asserted as the divergence.)
    expect(guard(live)).toBe(false);

    await expect(request(live)).resolves.toBe(true);

    // The producer published a round, and the same guard over the same checklist now proves it.
    const after = live;
    expect(after.steps.filter((step) => step.status === "pending").length).toBeGreaterThan(0);
    expect(guard(after)).toBe(true);
  });

  /*
  FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516):
  The exact case-3 shape, driven through the production publisher instead of a hand-written line: the
  trailing replay leaves a plain pending occurrence carrying NO structural `Fix:` provenance, and the
  only thing separating it from the incident's leftover checklist item is the episode marker this
  publish wrote. Strip that marker and this fixture is byte-for-byte the RUFU-290 stall.
  */
  it("a trailing replay publish leaves a provenance-free pending step that the guard still admits", async () => {
    resetExecutorMocks();
    const store = createMockStore();
    const row = failedCodeReviewRow();
    let live = incidentTask([{ name: "Documentation & Delivery", status: "done" }], row);
    store.getTask.mockResolvedValue(live);
    store.getSettings.mockResolvedValue({});
    const applyPatch = async (_id: string, compute: (current: Task) => Partial<Task> | null) => {
      const patch = compute(live);
      if (!patch) return { applied: false as const, reason: "refused" as const };
      live = { ...live, ...patch } as Task;
      store.getTask.mockResolvedValue(live);
      return { applied: true as const, task: live };
    };
    (store as unknown as { publishReviewRemediationFenced: unknown }).publishReviewRemediationFenced = applyPatch;
    (store as unknown as { updateTaskAtomic: unknown }).updateTaskAtomic = applyPatch;
    const deps = {
      store,
      clearCompletedTaskWatchdog: vi.fn(),
      injectWorkflowStepFailureInstructions: vi.fn(async () => undefined),
      reopenLastStepForRevision: (taskId: string, current: Task, accounting?: unknown) =>
        accounting
          ? reopenLastStepForRevision(store as never, taskId, current, accounting as never)
          : reopenLastStepForRevision(store as never, taskId, current),
      scheduleWorkflowRerun: vi.fn(),
      maxWorkflowStepRetries: 3,
    };
    const guard = (task: Task) => {
      const failing = (task.workflowStepResults ?? []).find((result) => result.workflowStepId === "code-review");
      return hasScheduledReviewRemediationWork(task, {
        stepReopenPolicy: "reopen-trailing",
        remediationRoundProven: isReviewRemediationRoundProven(task, failing),
      });
    };

    // Before the publish, this fixture IS the incident: an authored REVISE and a plain step history.
    expect(guard(live)).toBe(false);

    const outcome = await sendTaskBackForFix(
      deps as never, live, live.worktree!, row.output ?? "", "Code Review", "Code Review requested revision",
      true, false, { attempt: 1, max: 3 }, undefined, undefined, "reopen-trailing", {
        revisionKey: "code-review",
        stepName: "Code Review",
        status: "failed",
        maxRevisions: 3,
        expectedWorkflowStepId: "code-review",
        expectedReviewEpisodeIdentity: reviewRemediationEpisodeIdentity(row),
      },
    );

    expect(outcome).toMatchObject({ kind: "scheduled", remediationCommitted: true });
    const pending = live.steps.filter((step) => step.status === "pending");
    expect(pending.length).toBeGreaterThan(0);
    // No structural provenance anywhere — exactly the leftover shape that fooled the old guard.
    expect(pending.every((step) => !step.remediation)).toBe(true);
    expect(countOptionalStepRevisionAttempts(live, "code-review", "Code Review")).toBe(1);
    // The episode marker the publish wrote is what the guard reads, and it licenses the round.
    expect(hasReviewRemediationAttemptForEpisode(live, reviewRemediationEpisodeIdentity(row))).toBe(true);
    expect(guard(live)).toBe(true);
  });
});
