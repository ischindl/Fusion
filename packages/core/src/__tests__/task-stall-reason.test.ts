/**
 * FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174):
 * Pure-unit coverage for the canonical stall/hold derivation. Pins the determination order
 * (suppressed > terminal > review lane > dependencies), the canonical blocker literals (they are
 * the display contract — do NOT paraphrase them here), and the fail-open contract.
 * The four hydration sites share this helper; read-site parity is proven separately by
 * store-task-stall-reason.pg.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import {
  deriveTaskStallReason,
  HELD_HUMAN_REVIEW_STALL_REASON,
  readPlanAdmissionStallEpisode,
  PLAN_ADMISSION_THROTTLED_STALL_REASON,
  PLAN_LANE_INELIGIBLE_STALL_REASON,
  PLAN_NO_ADMISSION_STALL_REASON,
  PLAN_PREMISE_HELD_STALL_REASON,
  PLAN_RECOVERY_BACKOFF_STALL_REASON,
  PLAN_SPEC_UNREADABLE_STALL_REASON,
  RECOVERABLE_WORK_STALL_REASON,
  /* FNXC:HoldReleaseArmedPriority 2026-11-21-06:55 (RUFU-807 Step 3): the vocabulary of the third
   * planning-lane episode, asserted through the same derivation the board reads. */
  HOLD_RELEASE_STARVED_STALL_REASON,
  HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS,
  clearHoldReleaseStarvationPatch,
  holdReleaseStarvationWrite,
  readHoldReleaseStarvationEpisode,
  /*
  FNXC:WipRefusalAttribution 2026-11-24-16:58 (RUFU-1059 Step 5):
  The execution-lane branch is asserted through the same exported table the derivation reads, not through a
  copy typed into this file. A sentence retyped here would keep passing after the copy changed to lie.
  */
  WIP_ADMISSION_GATE_REFUSED_STALL_REASON,
  WIP_ADMISSION_STALL_SENTENCES,
  WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON,
  type TaskWipAdmissionStallCode,
  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
  The two receipt predicates are imported so the matrix below can assert the ONE question they answer, not
  only where it is wired. The engine's marker-clearing pass shares them, and a drift between the pass and
  the badge is a card that shows a chip nobody repairs.
  */
  hasQueuedWaitReceipt,
  isStallStatusOwnedByWriter,
  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
  The park classification and the stored-failure presence helper are imported from the module that OWNS
  them, so the arm matrix below asserts the shipped predicate rather than a restatement of it.
  */
  PLANNING_LANE_STALE_PARK_STATUSES,
  isPlanningLaneStaleParkStatus,
  carriesStoredFailure,
  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:23 (RUFU-700):
  The write decider is imported from its owner so the parkedStatus carry rule is asserted through the
  shipped function, not a fixture that happens to match it. The engine's sweep and triage both write
  through this one decider; a re-typed episode here would keep passing after the copy changed.
  */
  planAdmissionStallWrite,
  type TaskStallReasonContext,
} from "../tasks/task-stall-reason.js";
/*
FNXC:WipAdmissionReadinessArm 2026-11-28-05:22 (RUFU-1110):
The class verdict is imported from `wip-admission-park.js`, the module that OWNS it, not from the derivation that
merely consumes it — the same rule the escalation-floor note above states, because a re-export silently becoming
`undefined` turns every fixture built on it into a lie that still passes.
*/
import { wipAdmissionEpisodeIsReadiness } from "../tasks/wip-admission-park.js";
/*
FNXC:CapacityAttribution 2026-11-24-17:24 (RUFU-1059 Step 5):
The escalation floor is imported from the park module that OWNS it, not from the derivation module: that
module only imports the constant, so importing it from there yields `undefined` and every fixture built
from it silently becomes an Invalid Date. The floor is asserted from its owner so a widened bound cannot
be hidden behind a re-export.
*/
import { WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS } from "../tasks/wip-admission-park.js";
import { PRE_MERGE_STEPS_NOT_RUN_BLOCKER, STALE_CONTENT_APPROVAL_BLOCKER } from "../merge/task-merge.js";
/*
FNXC:WipAdmissionSampleConsistency 2026-11-23-09:55 (RUFU-942):
The episode writer and the two gate sentences it chooses are asserted here too, because the stall this file
derives is what the card face renders — a rule enforced only in the writer would still be publishable from
here by any caller that handed this arm a hand-built episode.
*/
import { wipAdmissionStallWrite } from "../tasks/wip-admission-park.js";
import { WIP_ADMISSION_DOWNSTREAM_FULL_STALL_REASON, WIP_ADMISSION_MOVE_REFUSED_STALL_REASON } from "../tasks/task-stall-reason.js";
import { WIP_ADMISSION_STALL_METADATA_KEY, type Task, type WorkflowStepResult } from "../types.js";
/* FNXC:MergeLaneDecline 2026-11-24-21:04 (RUFU-604 Steps 4-5): the refusal record the merge lane authors,
 * read back through the SAME derivation the board reads. Imported from the writer's own module so these
 * cases exercise the shipped episode shape rather than a hand-typed imitation of it. */
import {
  declineFromGateRelease,
  mergeLaneDeclineRemedy,
  mergeLaneDeclineState,
  readMergeLaneDecline,
} from "../merge/merge-lane-decline.js";
/*
FNXC:MergeWindowPhase 2026-12-09-18:20 (RUFU-1392): the episode writer and the five gate sentences are
imported from the module that OWNS them, so these cases exercise the shipped episode shape rather than a
hand-typed imitation of it.
*/
import {
  mergeWindowPhaseWrite,
  MERGE_WINDOW_REFRESH_FLOOR_MS,
} from "../tasks/merge-window-phase.js";
import {
  MERGE_PASS_RUNNING_STALL_REASON,
  MERGE_LAND_CLAIM_QUEUED_STALL_REASON,
  MERGE_COOLDOWN_HOLD_STALL_REASON,
  MERGE_TIP_REBUILDING_STALL_REASON,
  MERGE_PASS_ABANDONED_STALL_REASON,
} from "../tasks/task-stall-reason.js";
import { MERGE_WINDOW_PHASE_METADATA_KEY, type TaskMergeWindowPhaseEpisode } from "../types.js";

const NOW = Date.parse("2026-09-01T12:00:00.000Z");

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-174",
    projectId: "p1",
    title: "stall fixture",
    description: "",
    status: undefined,
    column: "in-review",
    paused: false,
    priority: "normal",
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    steps: [{ name: "impl", status: "done", completedAt: new Date(NOW).toISOString() }],
    currentStep: 1,
    log: [],
    ...overrides,
  } as unknown as Task;
}

const failedCodeReview: WorkflowStepResult = {
  workflowStepId: "code-review",
  status: "failed",
  startedAt: new Date(NOW - 60_000).toISOString(),
  completedAt: new Date(NOW - 30_000).toISOString(),
  output: "",
  notes: "",
  phase: "pre-merge",
};

function ctx(overrides: Partial<TaskStallReasonContext> = {}): TaskStallReasonContext {
  return { now: NOW, ...overrides };
}

const isoNow = new Date(NOW).toISOString();

describe("deriveTaskStallReason — review lane", () => {
  it("a clean review card with auto-merge allowed is moving: no reason", async () => {
    await expect(deriveTaskStallReason(makeTask(), ctx())).resolves.toBeUndefined();
  });

  it("a failed pre-merge step without resolved gate ids reports the canonical failed-steps blocker", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ workflowStepResults: [failedCodeReview] }),
      ctx(),
    );
    expect(stall).toEqual({
      code: "merge-blocker",
      reason: "task has failed pre-merge workflow steps",
      observedAt: isoNow,
    });
  });

  it("a failed pre-merge step on an ENABLED gate reports the not-approved blocker (still merge-blocker)", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ workflowStepResults: [failedCodeReview] }),
      ctx({ requiredPreMergeStepIds: new Set(["code-review"]) }),
    );
    expect(stall?.code).toBe("merge-blocker");
    expect(stall?.reason).toBe(
      "task has enabled pre-merge workflow steps without a current approval (gate 'code-review')",
    );
  });

  it("an enabled pre-merge gate that never ran classifies as pre-merge-gate-pending", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ workflowStepResults: [] }),
      ctx({ requiredPreMergeStepIds: new Set(["code-review"]) }),
    );
    expect(stall).toEqual({
      code: "pre-merge-gate-pending",
      reason: PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
      observedAt: isoNow,
    });
  });

  /*
  FNXC:TaskStallReason 2026-09-22-23:36 (RUFU-276, AC3):
  The RUFU-225 wedge reaches the review-lane arm as the blocking-status composition
  `task is marked 'failed': AUTO_MERGE_RETRY_REJECTED: Cannot merge <id>: <canonical sentence>`,
  because the failed status outranks the not-run arm inside `getTaskMergeBlocker`. The wrap-aware
  classifier must name that spelling `pre-merge-gate-pending` — the class the engine can repair —
  while the composed park prose never becomes the display reason, and every OTHER embedded refusal
  (stale-content, generic) must keep the generic `merge-blocker` code so their existing owners
  (`classifyStaleContentPark`, operator inspection) stay intact.
  */
  it("names the failed-status retry-rejection wrapper of the not-run refusal", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({
        status: "failed",
        error: `AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-174: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`,
      }),
      ctx({ requiredPreMergeStepIds: new Set(["plan-review", "code-review"]) }),
    );
    expect(stall).toEqual({
      code: "pre-merge-gate-pending",
      reason: PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
      observedAt: isoNow,
    });
  });

  it("a failed park wrapping a stale-content refusal keeps the generic merge-blocker code", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({
        status: "failed",
        error: `AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-174: ${STALE_CONTENT_APPROVAL_BLOCKER}`,
      }),
      ctx({ requiredPreMergeStepIds: new Set(["code-review"]) }),
    );
    expect(stall?.code).toBe("merge-blocker");
    expect(stall?.reason).toBe(
      `task is marked 'failed': AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-174: ${STALE_CONTENT_APPROVAL_BLOCKER}`,
    );
  });

  it("a failed park wrapping a generic refusal keeps the composed merge-blocker reason verbatim", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({
        status: "failed",
        error: "AUTO_MERGE_RETRY_REJECTED: merge worktree disappeared",
      }),
      ctx({ requiredPreMergeStepIds: new Set(["code-review"]) }),
    );
    expect(stall?.code).toBe("merge-blocker");
    expect(stall?.reason).toBe("task is marked 'failed': AUTO_MERGE_RETRY_REJECTED: merge worktree disappeared");
  });

  /*
  FNXC:MergeLaneDecline 2026-11-24-21:04 (RUFU-604, Steps 4-5):
  THE REFUSAL MUST BE READABLE WHERE THE STALL AUTHORITY ANSWERS.

  The measured starvation: RUFU-558 and RUFU-760 sat `in-review` with `status:'failed'` and
  `AUTO_MERGE_RETRY_REJECTED: pre-merge approval recorded against different content`, and the pre-fix read
  path answered "nothing is stuck" for a card the merge door refused on every pass, because a card whose
  `status` was already set was excluded from the decline read. The board, the census, and
  `deriveTaskStallReason` all agreed the card was fine.

  These four cases pin the widening and, more importantly, its three edges:
  - the existing `code` and sentence stay BYTE-IDENTICAL — this is a widening of the read, not a new
    vocabulary, and the assertion below is the same literal the case above already asserted;
  - no refusal record means no field, so a healthy card cannot grow a phantom decline;
  - a record over a row that has since been REPLACED is history, not a stall — a genuine re-review closes
    it with no lane having to remember to;
  - a green that authored NO row cannot erase it, which is the exact 558 shape (four `succeeded` review
    work items, zero reviewer sessions, `workflow_step_results` unmoved).
  */
  describe("RUFU-604 - the merge-lane refusal is projected through the stall read", () => {
    /** The refusal instant under test: 23:48:08Z in the live repro. */
    const REFUSED_AT = new Date(NOW - 12_000).toISOString();
    /** The row the refusal was about, identified by its own `startedAt`. */
    const REFUSED_ROW_STARTED_AT = new Date(NOW - 300_000).toISOString();

    function refusalRecord(code: "stale-content" | "history-diverged" = "stale-content") {
      // Built through the writer's own mapping, so the closed code and episode id are the shipped ones.
      const record = declineFromGateRelease(
        {
          workflowStepId: "code-review",
          releases: false,
          state: code === "stale-content" ? "stale-content" : "unprovable-content",
          reasonCode: code === "stale-content" ? "content-mismatch-tip-advanced" : "content-mismatch-history-diverged",
        },
        {
          taskId: "RUFU-174",
          at: REFUSED_AT,
          row: { startedAt: REFUSED_ROW_STARTED_AT, status: "passed" },
          lastVerdict: "APPROVE_WITH_NOTES",
        },
      );
      if (!record) throw new Error("refusal mapping returned nothing for a non-releasing decision");
      return record;
    }

    /** The 558/760 shape: a failed retry-rejection park over a stale approval, refused by the merge door. */
    function refusedCard(overrides: Partial<Task> = {}): Task {
      return makeTask({
        status: "failed",
        error: `AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-174: ${STALE_CONTENT_APPROVAL_BLOCKER}`,
        ...overrides,
      });
    }

    const requiredGate = () => ctx({ requiredPreMergeStepIds: new Set(["code-review"]) });

    it("names the standing refusal on a card whose status is already set, with the classification byte-identical", async () => {
      const stall = await deriveTaskStallReason(
        refusedCard({ sourceMetadata: { mergeLaneDecline: refusalRecord() } }),
        requiredGate(),
      );

      // The pre-existing classification, verbatim: a decline is the REASON an existing code was reached.
      expect(stall?.code).toBe("merge-blocker");
      expect(stall?.reason).toBe(
        `task is marked 'failed': AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-174: ${STALE_CONTENT_APPROVAL_BLOCKER}`,
      );

      expect(stall?.mergeLaneDecline).toEqual({
        code: "stale-content",
        gate: "code-review",
        at: REFUSED_AT,
        remedy: mergeLaneDeclineRemedy("stale-content"),
      });
    });

    /*
    The two git topologies the card insists must both be asserted: RUFU-558's reviewed commit IS an ancestor
    of the tip (the tip advanced) and RUFU-760's is NOT (history diverged after a rebase). One refusal
    sentence, two operator remedies, so the read must name them apart through the same field.
    */
    it("projects both content topologies through the same field, named apart by remedy", async () => {
      for (const code of ["stale-content", "history-diverged"] as const) {
        const stall = await deriveTaskStallReason(
          refusedCard({ sourceMetadata: { mergeLaneDecline: refusalRecord(code) } }),
          requiredGate(),
        );
        expect(stall?.mergeLaneDecline?.code).toBe(code);
        expect(stall?.mergeLaneDecline?.remedy).toBe(mergeLaneDeclineRemedy(code));
      }
      expect(mergeLaneDeclineRemedy("stale-content")).not.toBe(mergeLaneDeclineRemedy("history-diverged"));
    });

    it("attaches nothing when no lane refused this card", async () => {
      const stall = await deriveTaskStallReason(refusedCard(), requiredGate());

      expect(stall?.code).toBe("merge-blocker");
      expect(stall?.mergeLaneDecline).toBeUndefined();
    });

    it("treats a refusal over a replaced row as history, not as today's stall", async () => {
      const reReviewedAt = new Date(NOW - 60_000).toISOString();
      const card = refusedCard({
        sourceMetadata: { mergeLaneDecline: refusalRecord() },
        workflowStepResults: [{
          workflowStepId: "code-review",
          status: "passed",
          verdict: "APPROVE",
          startedAt: reReviewedAt,
          completedAt: reReviewedAt,
          output: "",
          notes: "",
          phase: "pre-merge",
        }],
      });

      // The record survives on the card as evidence of what was refused once...
      expect(readMergeLaneDecline(card)?.at).toBe(REFUSED_AT);
      // ...but it no longer STANDS, because the gate's newest row is not the row the refusal was about.
      expect(mergeLaneDeclineState(card)?.open).toBe(false);

      const stall = await deriveTaskStallReason(card, requiredGate());
      expect(stall?.mergeLaneDecline).toBeUndefined();
      expect(stall?.code).toBe("merge-blocker");
    });

    it("a green that authored no row cannot erase the refusal, and the refusal precedes the green", async () => {
      const card = refusedCard({ sourceMetadata: { mergeLaneDecline: refusalRecord() } });

      // The 558 sequence: refusal at 23:48:08, review work item `succeeded` at 23:48:12 on UNMOVED rows.
      const greenAt = NOW;
      const state = mergeLaneDeclineState(card);
      expect(state?.open).toBe(true);
      expect(Date.parse(state!.decline.at)).toBeLessThan(greenAt);

      const stall = await deriveTaskStallReason(card, { ...requiredGate(), now: greenAt });
      expect(stall?.mergeLaneDecline?.at).toBe(REFUSED_AT);
    });
  });

  /*
  FNXC:LifecycleContainment 2026-09-02-23:20 (retargeted 2026-09-06, merge FN-295):
  RUFU-178 truthful-stall assertion on the `archiveTerminalWorkflowStepFailures` carrier — status
  `skipped` with `remediationArchivedAt` and no bypass/arbitration metadata. RUFU-178 classified it
  not-run; upstream FN-295 replaced that with `not-approved` plus real recovery (collateral restore
  → failed, audited bypass waiver, archived carrier selectable by the operator bypass). The stall now
  names the gate so the overseer still sees an explicit merge-blocker, never a silent "progressing".
  */
  it("a remediation-archived gate carrier reports a gate-named merge-blocker (FN-295 recovery paths)", async () => {
    const archivedCarrier: WorkflowStepResult = {
      workflowStepId: "plan-review",
      status: "skipped",
      startedAt: new Date(NOW - 60_000).toISOString(),
      completedAt: new Date(NOW - 30_000).toISOString(),
      output: "",
      notes: "",
      phase: "pre-merge",
      reviewKind: "plan",
      remediationArchivedAt: new Date(NOW - 10_000).toISOString(),
      remediationArchivedFromStatus: "failed",
    };
    const stall = await deriveTaskStallReason(
      makeTask({ workflowStepResults: [archivedCarrier] }),
      ctx({ requiredPreMergeStepIds: new Set(["plan-review", "code-review"]) }),
    );
    expect(stall).toEqual({
      code: "merge-blocker",
      reason: "task has enabled pre-merge workflow steps without a current approval (gate 'plan-review')",
      observedAt: isoNow,
    });
  });

  it("a paused review card reports the paused merge blocker", async () => {
    const stall = await deriveTaskStallReason(makeTask({ paused: true }), ctx());
    expect(stall?.code).toBe("merge-blocker");
    expect(stall?.reason).toBe("task is paused");
  });

  it("a clean review card with auto-merge processing off is held on a human", async () => {
    const stall = await deriveTaskStallReason(makeTask(), ctx({ autoMergeAllowed: false }));
    expect(stall).toEqual({
      code: "held-human-review",
      reason: HELD_HUMAN_REVIEW_STALL_REASON,
      observedAt: isoNow,
    });
  });

  it("a renamed review lane is judged on its resolved id and never emits the identity sentence", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ column: "signoff", workflowStepResults: [failedCodeReview] }),
      ctx({ reviewColumns: new Set(["signoff"]) }),
    );
    expect(stall?.code).toBe("merge-blocker");
    expect(stall?.reason).toBe("task has failed pre-merge workflow steps");
    expect(stall?.reason).not.toContain("must be in");
  });

  it("a clean card on a renamed review lane with auto-merge off still surfaces the human hold", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ column: "signoff" }),
      ctx({ reviewColumns: new Set(["signoff"]), autoMergeAllowed: false }),
    );
    expect(stall?.code).toBe("held-human-review");
  });
});

describe("deriveTaskStallReason — suppression, terminal, and precedence", () => {
  it("suppression wins over every branch, including a hard merge blocker", async () => {
    await expect(
      deriveTaskStallReason(
        makeTask({ workflowStepResults: [failedCodeReview] }),
        ctx({ suppressed: true }),
      ),
    ).resolves.toBeUndefined();
  });

  it("terminal done/archived cards have no reason even with a live blocking dependency", async () => {
    const resolveDependency = vi.fn(async () => ({ id: "DEP-1", column: "in-progress" }));
    for (const column of ["done", "archived"]) {
      await expect(
        deriveTaskStallReason(
          makeTask({ column, blockedBy: "DEP-1" }),
          ctx({ resolveDependency }),
        ),
      ).resolves.toBeUndefined();
    }
    expect(resolveDependency).not.toHaveBeenCalled();
  });

  it("a resolved custom complete lane counts as terminal", async () => {
    await expect(
      deriveTaskStallReason(
        makeTask({ column: "shipgate" }),
        ctx({ lifecycleColumns: { intake: undefined, hold: undefined, wip: undefined, review: undefined, complete: "shipgate", archived: "archived" } }),
      ),
    ).resolves.toBeUndefined();
  });

  it("the review lane outranks the dependency branch", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ workflowStepResults: [failedCodeReview], blockedBy: "DEP-1" }),
      ctx({ resolveDependency: async () => ({ id: "DEP-1", column: "in-progress" }) }),
    );
    expect(stall?.code).toBe("merge-blocker");
  });
});

describe("deriveTaskStallReason — dependency branch", () => {
  it("a live non-terminal blockedBy reports the canonical dependency blocker", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ column: "todo", blockedBy: "DEP-1" }),
      ctx({ resolveDependency: async (id) => ({ id, column: "in-progress" }) }),
    );
    expect(stall).toEqual({
      code: "dependency-blocker",
      reason: "task is blocked by DEP-1",
      observedAt: isoNow,
    });
  });

  it("a stale blockedBy whose target is missing never lies about a blocker", async () => {
    await expect(
      deriveTaskStallReason(
        makeTask({ column: "todo", blockedBy: "DEP-GONE" }),
        ctx({ resolveDependency: async () => null }),
      ),
    ).resolves.toBeUndefined();
  });

  it("without a resolver, an asserted blockedBy stays unverified and silent", async () => {
    await expect(
      deriveTaskStallReason(makeTask({ column: "todo", blockedBy: "DEP-1" }), ctx()),
    ).resolves.toBeUndefined();
  });

  it("a terminal blockedBy clears and the dependencies list is then judged", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ column: "todo", blockedBy: "DEP-DONE", dependencies: ["DEP-WIP"] }),
      ctx({
        resolveDependency: async (id) =>
          id === "DEP-DONE" ? { id, column: "done" } : { id, column: "in-progress" },
      }),
    );
    expect(stall?.code).toBe("dependency-blocker");
    expect(stall?.reason).toBe("task has unresolved dependencies: DEP-WIP");
  });

  it("dependencies are satisfied by the legacy review/complete literals", async () => {
    await expect(
      deriveTaskStallReason(
        makeTask({ column: "todo", dependencies: ["DEP-REV", "DEP-DONE"] }),
        ctx({
          resolveDependency: async (id) =>
            id === "DEP-REV" ? { id, column: "in-review" } : { id, column: "done" },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("resolved satisfaction lanes judge the dependency on its OWN board vocabulary", async () => {
    const satisfactionColumnsByTaskId = new Map([
      ["DEP-X", { terminal: new Set(["shipgate", "archived"]), review: new Set(["qa"]) }],
    ]);
    // Finished in the dependency's renamed complete lane → satisfied despite no literal "done".
    await expect(
      deriveTaskStallReason(
        makeTask({ column: "todo", dependencies: ["DEP-X"] }),
        ctx({
          satisfactionColumnsByTaskId,
          resolveDependency: async (id) => ({ id, column: "shipgate" }),
        }),
      ),
    ).resolves.toBeUndefined();
    // Still WIP on that board → unresolved.
    const stall = await deriveTaskStallReason(
      makeTask({ column: "todo", dependencies: ["DEP-X"] }),
      ctx({
        satisfactionColumnsByTaskId,
        resolveDependency: async (id) => ({ id, column: "build" }),
      }),
    );
    expect(stall?.reason).toBe("task has unresolved dependencies: DEP-X");
  });

  it("a missing dependency in the declared list counts unresolved (completion-gate parity)", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ column: "todo", dependencies: ["DEP-POOF"] }),
      ctx({ resolveDependency: async () => null }),
    );
    expect(stall?.reason).toBe("task has unresolved dependencies: DEP-POOF");
  });

  it("cards without any reference never invoke the resolver", async () => {
    const resolveDependency = vi.fn(async () => null);
    await expect(
      deriveTaskStallReason(makeTask({ column: "todo" }), ctx({ resolveDependency })),
    ).resolves.toBeUndefined();
    expect(resolveDependency).not.toHaveBeenCalled();
  });

  it("a throwing resolver fails open: the read survives without a reason", async () => {
    await expect(
      deriveTaskStallReason(
        makeTask({ column: "todo", blockedBy: "DEP-1" }),
        ctx({
          resolveDependency: async () => {
            throw new Error("resolver exploded");
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("a non-review card never receives the review identity sentence", async () => {
    const stall = await deriveTaskStallReason(
      makeTask({ column: "hold", blockedBy: "DEP-1" }),
      ctx({ resolveDependency: async (id) => ({ id, column: "in-progress" }) }),
    );
    expect(stall?.code).toBe("dependency-blocker");
    expect(stall?.reason).not.toContain("must be in");
  });
});

/*
FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
Planning-lane coverage. The reported failure this branch answers is an aged card in the planning lane
with `status: null` and `paused: false` that reported NOTHING, so the assertions come in pairs: the
card names its gate, or a card that must stay silent stays silent. The silent set is what keeps the
chip honest, so it is covered as densely as the naming set.
*/
const PLANNING_LANES = new Set(["hold", "todo"]);

function planningTask(overrides: Partial<Task> = {}): Task {
  return makeTask({ column: "hold", status: undefined, paused: false, ...overrides });
}

function planningCtx(overrides: Partial<TaskStallReasonContext> = {}): TaskStallReasonContext {
  return ctx({ planningColumns: PLANNING_LANES, ...overrides });
}

function episode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    planAdmissionStall: {
      code: "plan-admission-throttled",
      lastAt: new Date(NOW - 60_000).toISOString(),
      firstAt: new Date(NOW - 86_400_000).toISOString(),
      stallCount: 3,
      ...overrides,
    },
  };
}

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-06:55 (RUFU-807 Step 3):
The starvation fixture, in the same shape as `episode()` above. Its defaults are the NOMINATING shape — a
streak long enough to badge without relying on the clock — so a precedence test that never touches
`stallCount` is testing precedence and not a threshold.
*/
function starvationEpisode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    holdReleaseStarvation: {
      code: "release-sweep-budget-starved",
      lastAt: new Date(NOW - 60_000).toISOString(),
      firstAt: new Date(NOW - 40 * 60_000).toISOString(),
      stallCount: 4,
      ...overrides,
    },
  };
}

const EPISODE_SENTENCES = {
  "plan-admission-throttled": PLAN_ADMISSION_THROTTLED_STALL_REASON,
  "plan-lane-ineligible": PLAN_LANE_INELIGIBLE_STALL_REASON,
  "plan-spec-unreadable": PLAN_SPEC_UNREADABLE_STALL_REASON,
  "plan-no-admission": PLAN_NO_ADMISSION_STALL_REASON,
  "recoverable-work": RECOVERABLE_WORK_STALL_REASON,
} as const;

describe("deriveTaskStallReason — planning admission lane", () => {
  it.each(Object.entries(EPISODE_SENTENCES))("episode code %s maps 1:1 onto its exported sentence", async (code, sentence) => {
    const stall = await deriveTaskStallReason(
      planningTask({ sourceMetadata: episode({ code }) }),
      planningCtx(),
    );
    expect(stall).toEqual({ code, reason: sentence, observedAt: isoNow });
    // Planning copy must never borrow delivery vocabulary.
    expect(stall!.reason.toLowerCase()).not.toContain("merge");
  });

  it("a plan-premise episode outranks an admission episode naming a different gate", async () => {
    const stall = await deriveTaskStallReason(
      planningTask({
        sourceMetadata: {
          ...episode({ code: "plan-admission-throttled" }),
          planPremiseRejection: { signature: "abc", refusalCount: 1 },
        },
      }),
      planningCtx(),
    );
    expect(stall).toEqual({ code: "plan-premise-held", reason: PLAN_PREMISE_HELD_STALL_REASON, observedAt: isoNow });
  });

  it("a future nextRecoveryAt names the recovery backoff when no episode was written", async () => {
    const stall = await deriveTaskStallReason(
      planningTask({ nextRecoveryAt: new Date(NOW + 600_000).toISOString() }),
      planningCtx(),
    );
    expect(stall).toEqual({ code: "plan-recovery-backoff", reason: PLAN_RECOVERY_BACKOFF_STALL_REASON, observedAt: isoNow });
  });

  it("a past or unparseable nextRecoveryAt names nothing", async () => {
    await expect(
      deriveTaskStallReason(planningTask({ nextRecoveryAt: new Date(NOW - 1).toISOString() }), planningCtx()),
    ).resolves.toBeUndefined();
    await expect(
      deriveTaskStallReason(planningTask({ nextRecoveryAt: "not-a-date" }), planningCtx()),
    ).resolves.toBeUndefined();
  });

  it("an aged card with nothing written anywhere stays silent — residual codes are written, not invented", async () => {
    await expect(deriveTaskStallReason(planningTask(), planningCtx())).resolves.toBeUndefined();
  });

  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
  The silent set changed shape, and the old row for it was `["queued dispatch transient", { status: "queued" }]`
  — i.e. a queued card was silent BECAUSE it was queued. That is the exact behavior this card removes: the
  marker is only silent while a receipt names who must clear it, so the entry moves here in its receipted
  forms and joins the naming set without one. A pause stays silent whatever the status says.
  */
  it.each([
    ["engine pause", { paused: true }],
    ["operator pause", { userPaused: true }],
    ["queued marker receipted by blockedBy", { status: "queued", blockedBy: "RUFU-405" }],
    ["queued marker receipted by overlapBlockedBy", { status: "queued", overlapBlockedBy: "RUFU-405" }],
    ["live planning status", { status: "planning" }],
  ])("%s is in the silent set", async (_label, overrides) => {
    await expect(
      deriveTaskStallReason(
        planningTask({ ...overrides, sourceMetadata: episode({ code: "plan-no-admission" }) }),
        planningCtx(),
      ),
    ).resolves.toBeUndefined();
  });

  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
  The status vocabulary this fix must NOT touch. Every one of these is written by a lane that really does
  own the card's explanation, so the shared predicate returns "owned" for all of them and the planning arm
  defers exactly as it always did. Enumerated rather than negated, because a predicate that defers by
  default silently stops naming the day somebody adds a status.

  FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
  Split by arm: `needs-replan` and `failed` left this silent set for the naming set below — they are stale
  terminal parks, not ownership claims, and the planning arm now names them. Everything here keeps
  deferring, parks and transients alike.
  */
  it.each([
    "planning",
    "awaiting-approval",
    "in-progress",
    "executing",
    "merging",
    "merging-pr",
    "finalizing",
    "blocked",
    "queued-for-worktree",
  ] as const)(
    "a card pinned at %s still defers to the lane that pinned it",
    async (status) => {
      await expect(
        deriveTaskStallReason(
          planningTask({ status: status as Task["status"], sourceMetadata: episode({ code: "plan-no-admission" }) }),
          planningCtx(),
        ),
      ).resolves.toBeUndefined();
    },
  );

  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
  The naming counterpart: an aged planning-lane card parked on a stale terminal marker is a candidate, and
  the persisted episode's code is what it derives. The three park statuses leave the silent set above and
  join here; a park whose row carries a stored failure is the declined class proven in the cases below.
  */
  it.each(["failed", "needs-replan", "error"] as const)(
    "an aged planning card parked at %s is named from its persisted episode (RUFU-700)",
    async (status) => {
      const stall = await deriveTaskStallReason(
        planningTask({ status: status as Task["status"], sourceMetadata: episode({ code: "plan-no-admission" }) }),
        planningCtx(),
      );
      expect(stall).toEqual({ code: "plan-no-admission", reason: PLAN_NO_ADMISSION_STALL_REASON, observedAt: isoNow });
    },
  );

  it("an empty status is treated as absent, not as a live status", async () => {
    const stall = await deriveTaskStallReason(
      planningTask({ status: "" as Task["status"], sourceMetadata: episode({ code: "plan-no-admission" }) }),
      planningCtx(),
    );
    expect(stall?.code).toBe("plan-no-admission");
  });

  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
  The residual's absolute claim is gated by stored-failure PRESENCE, never by its content: a park whose
  row already names a refusal is never claimed by `plan-no-admission`, while every other episode code — a
  positive gate a stored failure does not contradict — still derives.
  */
  it("a park carrying a stored failure is never claimed by the residual, but other episode codes still derive", async () => {
    await expect(
      deriveTaskStallReason(
        planningTask({ status: "failed", error: "PLANNING_RESEED_CYCLE_EXHAUSTED: reseed cycles exhausted", sourceMetadata: episode({ code: "plan-no-admission" }) }),
        planningCtx(),
      ),
    ).resolves.toBeUndefined();
    // The same row's throttled episode is a positive gate, and the stored failure does not contradict it.
    const stall = await deriveTaskStallReason(
      planningTask({ status: "failed", error: "PLANNING_RESEED_CYCLE_EXHAUSTED: reseed cycles exhausted", sourceMetadata: episode({ code: "plan-admission-throttled" }) }),
      planningCtx(),
    );
    expect(stall?.code).toBe("plan-admission-throttled");
    // A whitespace-only error is absence: the residual is claimable.
    const whitespace = await deriveTaskStallReason(
      planningTask({ status: "needs-replan", error: "   ", sourceMetadata: episode({ code: "plan-no-admission" }) }),
      planningCtx(),
    );
    expect(whitespace?.code).toBe("plan-no-admission");
  });

  it("suppressing the residual falls through to a live recovery backoff instead of swallowing it", async () => {
    // The suppression suppresses the residual's OWN return only: the rung after the episode branch still names.
    const stall = await deriveTaskStallReason(
      planningTask({
        status: "failed",
        error: "DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED: two identical refusals",
        nextRecoveryAt: new Date(NOW + 600_000).toISOString(),
        sourceMetadata: episode({ code: "plan-no-admission" }),
      }),
      planningCtx(),
    );
    expect(stall).toEqual({ code: "plan-recovery-backoff", reason: PLAN_RECOVERY_BACKOFF_STALL_REASON, observedAt: isoNow });
  });

  it("a card outside its workflow's planning lane receives no planning code", async () => {
    await expect(
      deriveTaskStallReason(
        makeTask({ column: "in-review", sourceMetadata: episode({ code: "plan-no-admission" }) }),
        planningCtx(),
      ),
    ).resolves.toBeUndefined();
  });

  it("an unresolved planning lane never guesses from the legacy todo literal", async () => {
    await expect(
      deriveTaskStallReason(planningTask({ sourceMetadata: episode({ code: "plan-no-admission" }) }), ctx()),
    ).resolves.toBeUndefined();
    await expect(
      deriveTaskStallReason(
        planningTask({ sourceMetadata: episode({ code: "plan-no-admission" }) }),
        ctx({ planningColumns: new Set<string>() }),
      ),
    ).resolves.toBeUndefined();
  });

  it("a live dependency outranks every planning answer", async () => {
    const stall = await deriveTaskStallReason(
      planningTask({ dependencies: ["DEP-1"], sourceMetadata: episode({ code: "plan-no-admission" }) }),
      planningCtx({ resolveDependency: async (id) => ({ id, column: "in-progress" }) }),
    );
    expect(stall?.code).toBe("dependency-blocker");
  });

  it("a dependency that resolves into a terminal lane is proven clear, so the planning answer comes through", async () => {
    const stall = await deriveTaskStallReason(
      planningTask({ dependencies: ["DEP-1"], sourceMetadata: episode({ code: "plan-admission-throttled" }) }),
      planningCtx({
        resolveDependency: async (id) => ({ id, column: "done" }),
        satisfactionColumnsByTaskId: new Map([
          ["DEP-1", { terminal: new Set(["done"]), review: new Set(["in-review"]) }],
        ]),
      }),
    );
    expect(stall?.code).toBe("plan-admission-throttled");
  });

  it("a throwing dependency probe fails open instead of falling through to a planning code", async () => {
    await expect(
      deriveTaskStallReason(
        planningTask({ dependencies: ["DEP-1"], sourceMetadata: episode({ code: "plan-no-admission" }) }),
        planningCtx({
          resolveDependency: async () => {
            throw new Error("resolver exploded");
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("suppression wins over the planning lane", async () => {
    await expect(
      deriveTaskStallReason(
        planningTask({ sourceMetadata: episode({ code: "plan-no-admission" }) }),
        planningCtx({ suppressed: true }),
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["null episode", { planAdmissionStall: null }],
    ["array episode", { planAdmissionStall: ["plan-no-admission"] }],
    ["bare string episode", { planAdmissionStall: "plan-no-admission" }],
    ["code outside the union", { planAdmissionStall: { code: "totally-made-up", lastAt: isoNow, firstAt: isoNow, stallCount: 1 } }],
    ["missing timestamps", { planAdmissionStall: { code: "plan-no-admission", stallCount: 1 } }],
    ["non-numeric stallCount", { planAdmissionStall: { code: "plan-no-admission", lastAt: isoNow, firstAt: isoNow, stallCount: "3" } }],
  ])("a malformed stored episode (%s) is treated as no episode at all", async (_label, sourceMetadata) => {
    await expect(deriveTaskStallReason(planningTask({ sourceMetadata }), planningCtx())).resolves.toBeUndefined();
  });

  it("readPlanAdmissionStallEpisode accepts a well-formed episode carrying the optional fields", () => {
    const read = readPlanAdmissionStallEpisode(
      episode({ code: "recoverable-work", signature: "sha256:x", ageMs: 123, uniqueCommitCount: 2 }),
    );
    expect(read?.code).toBe("recoverable-work");
    expect(read?.uniqueCommitCount).toBe(2);
  });

  it("readPlanAdmissionStallEpisode reads no episode from absent or unrelated metadata", () => {
    expect(readPlanAdmissionStallEpisode(undefined)).toBeUndefined();
    expect(readPlanAdmissionStallEpisode({ duplicateOfTaskIds: ["A-1"] })).toBeUndefined();
  });

  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:23 (RUFU-700):
  The parkedStatus carry rule, asserted through the shipped write decider and reader. The rule has three
  arms and each has a distinct failure if it regresses: an observation-supplied park must WIN (otherwise
  the sweep never records the park it found), an omitted one must PRESERVE the stored value (otherwise a
  triage refresh erases the sweep's finding), and a pre-existing episode WITHOUT the field must still
  validate (otherwise every stored row from before this card fails closed and loses its badge).
  */
  describe("parkedStatus episode carry rule (RUFU-700)", () => {
    it("a write-then-read round trip keeps the observed park status", () => {
      const written = planAdmissionStallWrite(
        undefined,
        { code: "plan-no-admission", signature: "sweep:park", ageMs: 900_000, parkedStatus: "needs-replan" },
        NOW,
      );
      expect(written?.parkedStatus).toBe("needs-replan");
      const read = readPlanAdmissionStallEpisode({ planAdmissionStall: written });
      expect(read?.code).toBe("plan-no-admission");
      expect(read?.parkedStatus).toBe("needs-replan");
    });

    it("a legacy episode without the field still validates and never synthesizes one", () => {
      const read = readPlanAdmissionStallEpisode(episode({ code: "plan-admission-throttled" }));
      expect(read?.code).toBe("plan-admission-throttled");
      expect(read?.parkedStatus).toBeUndefined();
    });

    it("a same-code refresh preserves firstAt and a prior parkedStatus when the observation supplies none", () => {
      const existing = {
        code: "plan-no-admission" as const,
        lastAt: new Date(NOW - 20 * 60_000).toISOString(),
        firstAt: new Date(NOW - 86_400_000).toISOString(),
        stallCount: 2,
        parkedStatus: "failed" as const,
      };
      const refreshed = planAdmissionStallWrite(existing, { code: "plan-no-admission" }, NOW);
      expect(refreshed?.firstAt).toBe(existing.firstAt);
      expect(refreshed?.stallCount).toBe(3);
      expect(refreshed?.parkedStatus).toBe("failed");
    });

    it("an observation-supplied parkedStatus wins over the stored value on a same-code refresh", () => {
      const existing = {
        code: "plan-no-admission" as const,
        lastAt: new Date(NOW - 20 * 60_000).toISOString(),
        firstAt: new Date(NOW - 86_400_000).toISOString(),
        stallCount: 2,
        parkedStatus: "failed" as const,
      };
      const refreshed = planAdmissionStallWrite(existing, { code: "plan-no-admission", parkedStatus: "error" }, NOW);
      expect(refreshed?.parkedStatus).toBe("error");
      expect(refreshed?.firstAt).toBe(existing.firstAt);
    });

    it("a different-code restart carries the stored park forward when the new observation names none", () => {
      const existing = {
        code: "plan-admission-throttled" as const,
        lastAt: new Date(NOW - 60_000).toISOString(),
        firstAt: new Date(NOW - 86_400_000).toISOString(),
        stallCount: 4,
        parkedStatus: "needs-replan" as const,
      };
      const restarted = planAdmissionStallWrite(existing, { code: "plan-no-admission", signature: "sweep:park" }, NOW);
      expect(restarted?.firstAt).toBe(new Date(NOW).toISOString());
      expect(restarted?.stallCount).toBe(1);
      expect(restarted?.parkedStatus).toBe("needs-replan");
    });

    it("a fresh episode with no observed park stays absent — the field is never invented", () => {
      const written = planAdmissionStallWrite(undefined, { code: "plan-lane-ineligible" }, NOW);
      expect(written).toBeDefined();
      expect(written && "parkedStatus" in written).toBe(false);
    });

    it("a reader does not reject an episode carrying parkedStatus alongside every required field", () => {
      const read = readPlanAdmissionStallEpisode({
        planAdmissionStall: {
          code: "plan-no-admission",
          lastAt: new Date(NOW - 60_000).toISOString(),
          firstAt: new Date(NOW - 86_400_000).toISOString(),
          stallCount: 1,
          parkedStatus: "error",
        },
      });
      expect(read?.parkedStatus).toBe("error");
    });

    it("a reader drops a corrupt parkedStatus without rejecting the episode", () => {
      const read = readPlanAdmissionStallEpisode({
        planAdmissionStall: {
          code: "plan-no-admission",
          lastAt: new Date(NOW - 60_000).toISOString(),
          firstAt: new Date(NOW - 86_400_000).toISOString(),
          stallCount: 1,
          parkedStatus: { not: "a status" },
        },
      });
      expect(read?.code).toBe("plan-no-admission");
      expect(read && "parkedStatus" in read).toBe(false);
    });
  });

  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-06:55 (RUFU-807 Step 3):
  The precedence contract for the third episode that can live in this lane. Each case names one pair that
  could otherwise be reported interchangeably, because the three claims mean different remedies: a premise
  episode names a contract the card must fix, a planning-admission episode names a planner that is busy, a
  WIP-admission episode names a column at its limit, and this one names a sweep whose budget died before it
  reached the card. Collapse any pair and the operator is sent to a knob that is not stuck — the RUFU-393
  defect class, which was created exactly by labelling a WIP refusal as a planning stall.
  */
  describe("hold-release starvation episode", () => {
    it("names a card deferred past the streak threshold, well inside the hour floor", async () => {
      const stall = await deriveTaskStallReason(
        planningTask({ sourceMetadata: starvationEpisode({ stallCount: 3, firstAt: new Date(NOW - 5 * 60_000).toISOString() }) }),
        planningCtx(),
      );
      expect(stall?.code).toBe("release-sweep-budget-starved");
      expect(stall?.reason).toBe(HOLD_RELEASE_STARVED_STALL_REASON);
      // The wait reported is the real elapsed time, not the threshold that tripped the badge.
      expect(stall?.waitedMs).toBe(5 * 60_000);
    });

    it("stays silent on a single deferral — one truncated pass is ordinary scheduling", async () => {
      await expect(
        deriveTaskStallReason(
          planningTask({ sourceMetadata: starvationEpisode({ stallCount: 1, firstAt: new Date(NOW - 5 * 60_000).toISOString() }) }),
          planningCtx(),
        ),
      ).resolves.toBeUndefined();
    });

    it("names a card past the hour floor even on its first recorded deferral", async () => {
      const stall = await deriveTaskStallReason(
        planningTask({ sourceMetadata: starvationEpisode({ stallCount: 1, firstAt: new Date(NOW - 61 * 60_000).toISOString() }) }),
        planningCtx(),
      );
      expect(stall?.code).toBe("release-sweep-budget-starved");
      expect(stall?.waitedMs).toBe(61 * 60_000);
    });

    it("an admission episode does not mask starvation", async () => {
      // The card was PLANNED (that is how it got a continuation), so a leftover planning throttle
      // describes a gate it is no longer behind.
      const stall = await deriveTaskStallReason(
        planningTask({ sourceMetadata: { ...episode({ code: "plan-admission-throttled" }), ...starvationEpisode() } }),
        planningCtx(),
      );
      expect(stall?.code).toBe("release-sweep-budget-starved");
    });

    it("a premise episode still outranks it — a named contract violation names a fix", async () => {
      const stall = await deriveTaskStallReason(
        planningTask({
          sourceMetadata: {
            ...starvationEpisode(),
            planPremiseRejection: { signature: "abc", refusalCount: 1 },
          },
        }),
        planningCtx(),
      );
      expect(stall?.code).toBe("plan-premise-held");
    });

    it("a live WIP-admission episode outranks it — the outer arm keeps its precedence", async () => {
      // The sweep REACHED this card and refused it for a pool reason: that is the truer statement, and
      // the outer WIP-before-planning order is what guarantees it, not the inner order added here.
      // Aged past the WIP arm's own escalation floor on purpose — an episode still inside that floor
      // declines to speak at all, which would make this test prove nothing about precedence.
      const stall = await deriveTaskStallReason(
        planningTask({
          sourceMetadata: {
            ...starvationEpisode(),
            wipAdmissionStall: {
              code: "column-capacity",
              nodeId: "wip",
              signature: "s",
              fromColumn: "hold",
              toColumn: "in-progress",
              lastAt: new Date(NOW - 2 * 3_600_000).toISOString(),
              firstAt: new Date(NOW - 2 * 3_600_000).toISOString(),
              stallCount: 2,
            },
          },
        }),
        planningCtx(),
      );
      expect(stall?.code).toBe("wip-admission-throttled");
    });

    it("a card that left the planning lane claims nothing, badge present or not", async () => {
      await expect(
        deriveTaskStallReason(makeTask({ column: "in-progress", sourceMetadata: starvationEpisode() }), ctx()),
      ).resolves.toBeUndefined();
    });

    it.each([
      ["array", { holdReleaseStarvation: ["release-sweep-budget-starved"] }],
      ["bare string", { holdReleaseStarvation: "release-sweep-budget-starved" }],
      ["code outside the union", starvationEpisode({ code: "totally-made-up" })],
      ["missing timestamps", { holdReleaseStarvation: { code: "release-sweep-budget-starved", stallCount: 3 } }],
      ["non-numeric stallCount", starvationEpisode({ stallCount: "3" })],
    ] as const)("a malformed stored starvation episode (%s) reads as no episode", async (_label, sourceMetadata) => {
      await expect(deriveTaskStallReason(planningTask({ sourceMetadata }), planningCtx())).resolves.toBeUndefined();
    });

    it("reads a well-formed episode carrying its optional forensic fields, and nothing from unrelated metadata", () => {
      const read = readHoldReleaseStarvationEpisode(
        starvationEpisode({ unevaluatedCount: 700, oldestDeferredAgeMs: 7_186_192 }),
      );
      expect(read?.code).toBe("release-sweep-budget-starved");
      expect(read?.oldestDeferredAgeMs).toBe(7_186_192);
      expect(readHoldReleaseStarvationEpisode(undefined)).toBeUndefined();
      expect(readHoldReleaseStarvationEpisode({ duplicateOfTaskIds: ["A-1"] })).toBeUndefined();
    });

    it("bounds a sustained episode to the refresh floor and resets the count on a different code", () => {
      const first = holdReleaseStarvationWrite(undefined, { code: "release-sweep-budget-starved", unevaluatedCount: 10 }, NOW);
      expect(first?.stallCount).toBe(1);
      // Inside the floor of the same episode: no write, so one sustained starvation cannot stamp the row
      // at the poll rate (RUFU-393's 16 536-row storm is the counterexample).
      expect(holdReleaseStarvationWrite(first, { code: "release-sweep-budget-starved" }, NOW + 60_000)).toBeUndefined();
      const refreshed = holdReleaseStarvationWrite(first, { code: "release-sweep-budget-starved" }, NOW + HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS + 1);
      expect(refreshed?.stallCount).toBe(2);
      // `firstAt` is preserved across a refresh so the operator sees how long the starvation has run,
      // not when it was last seen (RUFU-273's rule, adopted verbatim).
      expect(refreshed?.firstAt).toBe(first?.firstAt);
      // A fresh observation with NO prior episode always writes: a sustained floor must never swallow the
      // first naming of a newly starved card.
      expect(holdReleaseStarvationWrite(undefined, { code: "release-sweep-budget-starved" }, NOW + 3_600_000)?.stallCount).toBe(1);
    });

    it("clears at the key level so every other provenance key on the carrier survives", () => {
      expect(clearHoldReleaseStarvationPatch()).toEqual({ holdReleaseStarvation: null });
    });
  });
});

/*
FNXC:WipRefusalAttribution 2026-11-24-16:58 (RUFU-1059 Step 5):
The execution-lane branch of the derivation, and specifically the ONE guard this card relaxed: `status:
"queued"` no longer suppresses the stall reason.

The measured defect this covers is RUFU-353. Its refusing branch (`reserveSlot`'s file-scope arm) wrote
`status: "queued"` through `transitionQueuedEpisode` while it also wrote the durable admission episode, and
the old guard read any non-empty status as "another lane owns this card's explanation". Nothing else
announced the card — the release sweep never owns `queued`, and only a successful dispatch clears it — so
159 refusals across 2 d 20 h produced no chip, no waited time, and no badge.

What makes the relaxation honest is the ESCALATION floor two lines below it in the product code, and these
tests are the proof of that: a `queued` card whose wait is under the floor still yields nothing, so a card
mid-dispatch cannot be chipped. The exemption is by status IDENTITY, and every other non-empty status is
asserted to keep suppressing exactly as before.
*/

/** A withheld hold->WIP crossing, aged past the escalation floor by default so the branch is allowed to speak. */
function wipEpisode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    wipAdmissionStall: {
      code: "reservation-gate-refused",
      nodeId: "hold-release-sweep",
      signature: "capacity|todo->in-progress",
      fromColumn: "todo",
      toColumn: "in-progress",
      firstAt: new Date(NOW - (WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS + 3_600_000)).toISOString(),
      lastAt: new Date(NOW - 60_000).toISOString(),
      stallCount: 159,
      ...overrides,
    },
  };
}

/** A card resting in the lane it was refused at, which is the only place the crossing claim is still true. */
function wipLaneTask(overrides: Partial<Task> = {}): Task {
  return makeTask({ column: "todo", status: undefined, paused: false, ...overrides });
}

describe("deriveTaskStallReason — withheld WIP admission crossing", () => {
  it("a queued card aged past the escalation floor names its wait — the RUFU-353 silence is gone", async () => {
    const waitedMs = WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS + 3_600_000;
    const stall = await deriveTaskStallReason(
      wipLaneTask({ status: "queued", sourceMetadata: wipEpisode() }),
      ctx(),
    );
    expect(stall?.code).toBe("wip-admission-throttled");
    expect(stall?.reason).toBe(WIP_ADMISSION_GATE_REFUSED_STALL_REASON);
    // The REAL elapsed wait, not the floor that admitted it to the badge.
    expect(stall?.waitedMs).toBe(waitedMs);
  });

  it("a queued card still inside the escalation floor stays silent — mid-dispatch is not a stall", async () => {
    // This is the guard that makes the relax safe. Remove the floor in the product code and this test is
    // the one that says so; if it can be deleted without failure, `todo` has become a permanent badge.
    await expect(
      deriveTaskStallReason(
        wipLaneTask({
          status: "queued",
          sourceMetadata: wipEpisode({ firstAt: new Date(NOW - 5 * 60_000).toISOString() }),
        }),
        ctx(),
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    "planning",
    "executing",
    "merging",
    "needs-replan",
    "failed",
    "blocked",
  ] as const)("a live status (%s) still suppresses exactly as before the relax", async (status) => {
    await expect(
      deriveTaskStallReason(wipLaneTask({ status, sourceMetadata: wipEpisode() }), ctx()),
    ).resolves.toBeUndefined();
  });

  it("an empty status behaves as absent, unchanged by the relax", async () => {
    const stall = await deriveTaskStallReason(
      wipLaneTask({ status: "" as Task["status"], sourceMetadata: wipEpisode() }),
      ctx(),
    );
    expect(stall?.code).toBe("wip-admission-throttled");
  });

  it("a queued refusal that named its holder reaches the operator as a holder, not as an empty pool", async () => {
    // The measured card carried `overlapBlockedBy`; the gate that refused it names a lease holder and
    // consulted no pool. Both halves must survive onto the derived reason, or the chip that Step 5 makes
    // visible would be less informative than the client-side `overlap-block` chip it replaces.
    const stall = await deriveTaskStallReason(
      wipLaneTask({
        status: "queued",
        overlapBlockedBy: "lease-RUFU-1035",
        sourceMetadata: wipEpisode({
          gate: "file-scope-lease",
          heldBy: ["RUFU-1035"],
          oldestHolderAgeMs: 90 * 60_000,
        }),
      }),
      ctx(),
    );
    expect(stall?.refusalGate).toBe("file-scope-lease");
    expect(stall?.capacityHeldBy).toEqual(["RUFU-1035"]);
    expect(stall?.capacityOldestHolderAgeMs).toBe(90 * 60_000);
    // A gate that never asked a pool must not be shown a pool.
    expect(stall?.capacityPoolId).toBeNull();
    expect(stall).not.toHaveProperty("capacityOccupants");
    expect(stall).not.toHaveProperty("capacityLimit");
  });

  it("an unrecorded holder set stays unrecorded rather than rendering as nobody holds it", async () => {
    const stall = await deriveTaskStallReason(
      wipLaneTask({ status: "queued", sourceMetadata: wipEpisode({ gate: "unmet-dependencies" }) }),
      ctx(),
    );
    // `undefined` (never recorded) and `[]` (recorded, empty) are opposite claims (RUFU-372).
    expect(stall).not.toHaveProperty("capacityHeldBy");
  });

  it("a recorded-empty holder set survives as an empty array, distinct from never recorded", async () => {
    const stall = await deriveTaskStallReason(
      wipLaneTask({ status: "queued", sourceMetadata: wipEpisode({ heldBy: [] }) }),
      ctx(),
    );
    expect(stall?.capacityHeldBy).toEqual([]);
  });

  it("a stored gate outside the closed vocabulary degrades the field, never the wait", async () => {
    const stall = await deriveTaskStallReason(
      wipLaneTask({ status: "queued", sourceMetadata: wipEpisode({ gate: "a-gate-nobody-authored" }) }),
      ctx(),
    );
    expect(stall?.code).toBe("wip-admission-throttled");
    expect(stall?.waitedMs).toBeGreaterThan(0);
    expect(stall).not.toHaveProperty("refusalGate");
  });

  /*
  FNXC:WipAdmissionReadinessArm 2026-06-28-05:20 (RUFU-1110):
  This sweep used to run over EVERY member of `WIP_ADMISSION_STALL_SENTENCES`, and that is the assertion this
  change retires for two of them: for `awaiting-planning` and `awaiting-approval` the gate-level sentence claims
  the card is simply not planned yet, which RUFU-954 measured as a lie (its plan was done and its Plan Review was
  queued). The table itself stays — it still carries the capacity-class codes verbatim — so the sweep is now split
  by class over the same table, and the readiness half is asserted against the readiness family instead. Splitting
  rather than deleting keeps the 1:1 ratchet on every code whose sentence did not change.
  */
  it.each(Object.entries(WIP_ADMISSION_STALL_SENTENCES).filter(
    ([code]) => wipAdmissionEpisodeIsReadiness({ code: code as TaskWipAdmissionStallCode }) === "capacity",
  ))(
    "capacity-class episode code %s maps 1:1 onto its exported sentence",
    async (code, sentence) => {
      const stall = await deriveTaskStallReason(
        wipLaneTask({ status: "queued", sourceMetadata: wipEpisode({ code }) }),
        ctx(),
      );
      expect(stall?.code).toBe("wip-admission-throttled");
      expect(stall?.reason).toBe(sentence);
      expect(stall?.readinessClass).toBe("capacity");
    },
  );

  it.each(Object.entries(WIP_ADMISSION_STALL_SENTENCES).filter(
    ([code]) => wipAdmissionEpisodeIsReadiness({ code: code as TaskWipAdmissionStallCode }) === "readiness",
  ))(
    "readiness-class episode code %s no longer resolves onto its gate-level sentence",
    async (code, legacySentence) => {
      const stall = await deriveTaskStallReason(
        wipLaneTask({ status: "queued", sourceMetadata: wipEpisode({ code }) }),
        ctx(),
      );
      expect(stall?.code).toBe("wip-admission-throttled");
      // The arm-less readiness row says what is known (a readiness gate holds it, no arm recorded) and never
      // quotes the occupancy numbers this class must not speak of.
      expect(stall?.reason).toBe(WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON);
      expect(stall?.reason).not.toBe(legacySentence);
      expect(stall?.readinessClass).toBe("readiness");
      expect(stall).not.toHaveProperty("readinessReason");
    },
  );

  it("the positional guard still holds — a card no longer on its refused column claims nothing", async () => {
    await expect(
      deriveTaskStallReason(wipLaneTask({ column: "in-progress", status: "queued", sourceMetadata: wipEpisode() }), ctx()),
    ).resolves.toBeUndefined();
  });

  it("a pause still defers to the pause family, queued status or not", async () => {
    await expect(
      deriveTaskStallReason(wipLaneTask({ status: "queued", paused: true, sourceMetadata: wipEpisode() }), ctx()),
    ).resolves.toBeUndefined();
    await expect(
      deriveTaskStallReason(wipLaneTask({ status: "queued", userPaused: true, sourceMetadata: wipEpisode() }), ctx()),
    ).resolves.toBeUndefined();
  });

  it("a live dependency outranks the admission chip — a real blocker beats a withheld crossing", async () => {
    const stall = await deriveTaskStallReason(
      wipLaneTask({
        status: "queued",
        dependencies: ["DEP-1"],
        sourceMetadata: wipEpisode(),
      }),
      ctx({ resolveDependency: async (id) => ({ id, column: "in-progress" }) }),
    );
    expect(stall?.code).toBe("dependency-blocker");
  });
});

/*
FNXC:WipAdmissionSampleConsistency 2026-11-23-09:55 (RUFU-942):
Surface 3 of three: the derivation every board read hydrates. The card chip and the run-audit row both render
numbers this file assembled, so an unproven pairing that survived the writer would still reach an operator
through here — which is why the rule is asserted on the derived stall and not only inside the writer.

Two consecutive passes of the REAL writer produce the fixture rather than a hand-written episode, because
that is the shape RUFU-524 actually had on a real card: a full pool on the first pass, a slot freed on the
second, and one record that described both at once (gate `downstream-full` beside `1 of 4 slots held`).
*/
describe("deriveTaskStallReason — a WIP-admission gate claim is its own sample's", () => {
  const OBSERVED = { nodeId: "hold-release-sweep", fromColumn: "hold", toColumn: "in-progress", poolId: "WF-001" };
  const SIGNATURE = "capacity|hold->in-progress";

  it("names the gate the freed pool measured, beside the counts of that same pass", async () => {
    const full = wipAdmissionStallWrite(undefined, { ...OBSERVED, code: "downstream-full", signature: SIGNATURE, occupants: 2, limit: 2 }, NOW - 3 * 3_600_000)!;
    const freed = wipAdmissionStallWrite(full, { ...OBSERVED, code: "move-rejected-or-no-slot", signature: SIGNATURE, occupants: 1, limit: 4 }, NOW - 2 * 3_600_000)!;

    const stall = await deriveTaskStallReason(
      planningTask({ column: "hold", sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: freed } }),
      planningCtx(),
    );

    expect(stall?.code).toBe("wip-admission-throttled");
    expect(stall?.capacityOccupants).toBe(1);
    expect(stall?.capacityLimit).toBe(4);
    // The sentence IS the claim. A slot freed between the passes means the earlier pass's exhaustion
    // sentence may not ride the later pass's numbers.
    expect(stall?.reason).toBe(WIP_ADMISSION_MOVE_REFUSED_STALL_REASON);
    expect(stall?.reason).not.toBe(WIP_ADMISSION_DOWNSTREAM_FULL_STALL_REASON);
  });

  it("keeps the exhaustion sentence while a pass's own counts put the pool at its limit", async () => {
    const full = wipAdmissionStallWrite(undefined, { ...OBSERVED, code: "downstream-full", signature: SIGNATURE, occupants: 4, limit: 4 }, NOW - 2 * 3_600_000)!;

    const stall = await deriveTaskStallReason(
      planningTask({ column: "hold", sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: full } }),
      planningCtx(),
    );

    expect(stall?.reason).toBe(WIP_ADMISSION_DOWNSTREAM_FULL_STALL_REASON);
    expect(stall?.capacityOccupants).toBe(4);
  });
});

/*
FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
The badge half of the receiptless-`queued` fix, asserted where the badge is decided. The reported defect is a
planning-lane card whose `status` read `"queued"` for 42 days while it rendered NOTHING, kept its step
progress and its branch, and was named by no planning-stall mechanism at all. The status guard read "any
non-empty status defers", and both marker-clearing authorities (`unblockTaskIfDependenciesMet`,
`clearTaskOverlapBlockedIfResolved`) require the BLOCKER to move, so a marker written by one of the four
scheduler paths that attach no `blockedBy` had no owner in either half.

The cases come in the three groups that make the change safe to land: the receiptless marker RENDERS the
episode or backoff that already existed (nothing is invented); a RECEIPTED marker stays silent because the
dependency/overlap family names that wait on its own terms (RUFU-273's argument, preserved not erased); and
a `queued` marker with no evidence of a wait at all still renders NOTHING, so widening the guard cannot turn
every dispatching card into a stall.
*/
describe("deriveTaskStallReason - a queued marker with no receipt is owned by nobody", () => {
  it("renders the persisted episode for a receiptless queued marker (the 42-day silence is gone)", async () => {
    const stall = await deriveTaskStallReason(
      planningTask({ status: "queued", sourceMetadata: episode({ code: "plan-admission-throttled" }) }),
      planningCtx(),
    );
    expect(stall?.code).toBe("plan-admission-throttled");
  });

  it("renders the scheduled recovery backoff for a receiptless queued marker", async () => {
    const stall = await deriveTaskStallReason(
      planningTask({ status: "queued", nextRecoveryAt: new Date(NOW + 600_000).toISOString() }),
      planningCtx(),
    );
    expect(stall?.code).toBe("plan-recovery-backoff");
  });

  it("stays silent for a queued marker that names a dependency receipt", async () => {
    await expect(
      deriveTaskStallReason(
        planningTask({ status: "queued", blockedBy: "RUFU-405", sourceMetadata: episode({ code: "plan-admission-throttled" }) }),
        planningCtx(),
      ),
    ).resolves.toBeUndefined();
  });

  it("stays silent for a queued marker that names a file-scope overlap receipt", async () => {
    // The shape the intake never measured and RUFU-413 actually has: no `blockedBy`, an `overlapBlockedBy`.
    await expect(
      deriveTaskStallReason(
        planningTask({ status: "queued", overlapBlockedBy: "RUFU-405", sourceMetadata: episode({ code: "plan-admission-throttled" }) }),
        planningCtx(),
      ),
    ).resolves.toBeUndefined();
  });

  it("renders nothing for a receiptless queued marker with no episode and no scheduled backoff", async () => {
    // A fresh deferral is not yet a stall: the chip still requires the evidence RUFU-273 demands.
    await expect(
      deriveTaskStallReason(planningTask({ status: "queued" }), planningCtx()),
    ).resolves.toBeUndefined();
  });

  it("keeps deferring to a pause even when the marker is receiptless", async () => {
    await expect(
      deriveTaskStallReason(
        planningTask({ status: "queued", paused: true, sourceMetadata: episode({ code: "plan-admission-throttled" }) }),
        planningCtx(),
      ),
    ).resolves.toBeUndefined();
    await expect(
      deriveTaskStallReason(
        planningTask({ status: "queued", userPaused: true, sourceMetadata: episode({ code: "plan-admission-throttled" }) }),
        planningCtx(),
      ),
    ).resolves.toBeUndefined();
  });

  it("never guesses a planning code onto a receiptless queued card outside its planning lane", async () => {
    // The fixture's lane DOES carry a failed code review, so this card is not silent — it is owned by the
    // review family. The invariant under test is narrower and is the one that matters here: widening the
    // status guard must not leak a `plan-*` code onto a card whose own workflow cannot be planned at all.
    const stall = await deriveTaskStallReason(
      makeTask({ column: "in-review", status: "queued", sourceMetadata: episode({ code: "plan-admission-throttled" }) }),
      planningCtx(),
    );
    expect(stall?.code).toBe("merge-blocker");
    expect(stall?.code).not.toMatch(/^plan-/);
  });

  it("reads the receiptless marker without touching the card: progress, branch and worktree survive", async () => {
    // RUFU-538's signature: 12 of 13 steps done, a branch, a worktree, and no badge. The fix reads; only
    // the clearing pass writes, and this file holds no writer.
    const stalled = makeTask({
      column: "hold",
      status: "queued",
      progress: [{ name: "Preflight", steps: [], status: "done" }],
      steps: Array.from({ length: 12 }, (_unused, index) => ({ name: `step-${index}`, status: "pending" })),
      worktree: ".fusion/worktrees/rufu-538",
      branch: "fusion/rufu-538",
      sourceMetadata: episode({ code: "plan-admission-throttled" }),
    });

    const stall = await deriveTaskStallReason(stalled, planningCtx());

    expect(stall?.code).toBe("plan-admission-throttled");
    expect(stalled.progress).toHaveLength(1);
    expect(stalled.worktree).toBe(".fusion/worktrees/rufu-538");
    expect(stalled.branch).toBe("fusion/rufu-538");
  });

  /*
  The predicate pinned directly, so the badge and the engine's clearing pass cannot drift apart on the one
  question they share.
  */
  describe("hasQueuedWaitReceipt / isStallStatusOwnedByWriter", () => {
    it("treats a blank or whitespace-only receipt as no receipt", () => {
      expect(hasQueuedWaitReceipt({ blockedBy: undefined, overlapBlockedBy: undefined })).toBe(false);
      expect(hasQueuedWaitReceipt({ blockedBy: "", overlapBlockedBy: "" })).toBe(false);
      expect(hasQueuedWaitReceipt({ blockedBy: "   ", overlapBlockedBy: "" })).toBe(false);
      expect(hasQueuedWaitReceipt({ blockedBy: "RUFU-405", overlapBlockedBy: undefined })).toBe(true);
      expect(hasQueuedWaitReceipt({ blockedBy: undefined, overlapBlockedBy: "RUFU-405" })).toBe(true);
    });

    it("accepts a caller-supplied pending overlap-wait episode as the third receipt", () => {
      const bare = { blockedBy: undefined, overlapBlockedBy: undefined };
      expect(hasQueuedWaitReceipt(bare, { pendingOverlapWait: true })).toBe(true);
      expect(hasQueuedWaitReceipt(bare, { pendingOverlapWait: false })).toBe(false);
    });

    it("reads an absent or empty status as unowned, matching the old empty-status fall-through", () => {
      const receipted = { blockedBy: "RUFU-405", overlapBlockedBy: undefined };
      expect(isStallStatusOwnedByWriter({ ...receipted, status: undefined })).toBe(false);
      expect(isStallStatusOwnedByWriter({ ...receipted, status: "" as Task["status"] })).toBe(false);
    });

    it("reads every other status as owned, receipts or none, when no arm fact is passed", () => {
      // RUFU-700's non-regression half: the DEFAULT answer is byte-identical to RUFU-892's landing.
      for (const status of ["planning", "failed", "needs-replan", "awaiting-approval"]) {
        expect(isStallStatusOwnedByWriter({ blockedBy: undefined, overlapBlockedBy: undefined, status })).toBe(true);
        expect(isStallStatusOwnedByWriter({ blockedBy: "RUFU-405", overlapBlockedBy: "RUFU-405", status })).toBe(true);
      }
    });

    /*
    FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
    The arm matrix, split by arm deliberately. The planning-admission arm passes `staleParkMarkersUnowned`,
    and ONLY the three park statuses change answer; every transient and lane-owned status still defers,
    and the `queued` receipt matrix is untouched in both arms.
    */
    it("un-owns the stale parks for the planning arm and nothing else (RUFU-700)", () => {
      for (const status of PLANNING_LANE_STALE_PARK_STATUSES) {
        expect(isStallStatusOwnedByWriter(
          { blockedBy: undefined, overlapBlockedBy: undefined, status },
          { staleParkMarkersUnowned: true },
        )).toBe(false);
        // A receipt does not resurrect ownership of a park for this arm either.
        expect(isStallStatusOwnedByWriter(
          { blockedBy: "RUFU-405", overlapBlockedBy: "RUFU-405", status },
          { staleParkMarkersUnowned: true },
        )).toBe(false);
      }
      for (const status of ["planning", "awaiting-approval", "blocked", "merging", "stuck-killed", "mission-validation"]) {
        expect(isStallStatusOwnedByWriter(
          { blockedBy: undefined, overlapBlockedBy: undefined, status },
          { staleParkMarkersUnowned: true },
        )).toBe(true);
      }
      // The receipt matrix is identical under the arm fact: queued classifies by its receipt, never by the park set.
      expect(isStallStatusOwnedByWriter(
        { blockedBy: undefined, overlapBlockedBy: undefined, status: "queued" },
        { staleParkMarkersUnowned: true },
      )).toBe(false);
      expect(isStallStatusOwnedByWriter(
        { blockedBy: "RUFU-405", overlapBlockedBy: undefined, status: "queued" },
        { staleParkMarkersUnowned: true },
      )).toBe(true);
    });

    it("classifies the park set by status identity, with a conservative default (RUFU-700)", () => {
      expect(isPlanningLaneStaleParkStatus("failed")).toBe(true);
      expect(isPlanningLaneStaleParkStatus("needs-replan")).toBe(true);
      expect(isPlanningLaneStaleParkStatus("error")).toBe(true);
      // Empty/absent is a candidate for the OTHER gates, never a park.
      expect(isPlanningLaneStaleParkStatus("")).toBe(false);
      expect(isPlanningLaneStaleParkStatus(undefined)).toBe(false);
      expect(isPlanningLaneStaleParkStatus(null)).toBe(false);
      // Every live transient and lane-owned status is NOT a park.
      for (const status of ["queued", "planning", "specifying", "blocked", "merging", "merging-pr", "mission-validation", "stuck-killed", "awaiting-inspection", "awaiting-user-review", "awaiting-approval"]) {
        expect(isPlanningLaneStaleParkStatus(status)).toBe(false);
      }
      // An unknown or future status stays silent until deliberately classified.
      expect(isPlanningLaneStaleParkStatus("brand-new-status")).toBe(false);
    });

    it("carriesStoredFailure reads presence only: absent, empty, and whitespace are all absence (RUFU-700)", () => {
      expect(carriesStoredFailure({ error: undefined })).toBe(false);
      expect(carriesStoredFailure({ error: "" })).toBe(false);
      expect(carriesStoredFailure({ error: "   " })).toBe(false);
      expect(carriesStoredFailure({ error: "\n\t " })).toBe(false);
      expect(carriesStoredFailure({ error: "PLANNING_RESEED_CYCLE_EXHAUSTED: reseed cycles exhausted" })).toBe(true);
      expect(carriesStoredFailure({ error: "x" })).toBe(true);
    });

    it("reads a receiptless queued marker as unowned and a receipted one as owned", () => {
      expect(isStallStatusOwnedByWriter({ blockedBy: undefined, overlapBlockedBy: undefined, status: "queued" })).toBe(false);
      expect(isStallStatusOwnedByWriter({ blockedBy: "RUFU-405", overlapBlockedBy: undefined, status: "queued" })).toBe(true);
      expect(isStallStatusOwnedByWriter({ blockedBy: undefined, overlapBlockedBy: "RUFU-405", status: "queued" })).toBe(true);
      expect(isStallStatusOwnedByWriter(
        { blockedBy: undefined, overlapBlockedBy: undefined, status: "queued" },
        { pendingOverlapWait: true },
      )).toBe(true);
    });

    it("never reads queued as owned for the arm whose own episode authored it (RUFU-1059)", () => {
      expect(isStallStatusOwnedByWriter(
        { blockedBy: "RUFU-405", overlapBlockedBy: "RUFU-405", status: "queued" },
        { queuedAuthoredByEpisodeWriter: true },
      )).toBe(false);
      // ...and it still defers for the statuses RUFU-1059 deliberately left alone.
      expect(isStallStatusOwnedByWriter(
        { blockedBy: "RUFU-405", overlapBlockedBy: "RUFU-405", status: "planning" },
        { queuedAuthoredByEpisodeWriter: true },
      )).toBe(true);
    });
  });
});

/*
FNXC:MergeWindowPhase 2026-12-09-18:20 (RUFU-1392):
The open merge window must explain itself. Every case below drives ONE authority — the same derivation
every board surface hydrates — so a surface cannot drift into answering a phase the card face never
renders, and the precedence matrix pins that the family never outranks an existing answer.
*/
describe("deriveTaskStallReason — merge-window phase (RUFU-1392)", () => {
  function phaseEpisode(overrides: Partial<TaskMergeWindowPhaseEpisode> = {}): TaskMergeWindowPhaseEpisode {
    return {
      code: "merge-pass-running",
      provenance: "merge-pass-entry",
      firstAt: new Date(NOW - 120_000).toISOString(),
      lastAt: new Date(NOW - 30_000).toISOString(),
      ...overrides,
    };
  }

  function cardWithPhase(overrides: Partial<Task> = {}): Task {
    return makeTask({
      sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode() },
      ...overrides,
    });
  }

  it("a review-lane card with an episode answers its phase where it previously answered nothing", async () => {
    const stall = await deriveTaskStallReason(cardWithPhase(), ctx());
    expect(stall?.code).toBe("merge-pass-running");
    expect(stall?.reason).toBe(MERGE_PASS_RUNNING_STALL_REASON);
    expect(stall?.observedAt).toBe(isoNow);
  });

  it("RUFU-1380 symptom: a review card with status 'merging' and NO episode still answers nothing — the family is proven by the episode, never by a status word", async () => {
    // RUFU-1380's card sat INSIDE the merge pump window: merge-queue membership (and later fresh
    // agent-log rows) suppressed every stall answer for the whole dead window. The fix keeps that
    // suppression for every pre-existing code, so a merge-active status WITHOUT the family's episode
    // still asserts nothing — an absence of evidence is never a claim of work.
    const suppressed = await deriveTaskStallReason(
      makeTask({ status: "merging" }),
      ctx({ suppressed: true, mergeQueued: true }),
    );
    expect(suppressed).toBeUndefined();
    // Unsophisticated reading: with suppression lifted the door's own refusal (blocking status
    // "merging") still answers and outranks any phase. The status word alone is never a phase.
    const unsuppressed = await deriveTaskStallReason(makeTask({ status: "merging" }), ctx());
    expect(unsuppressed?.code).toBe("merge-blocker");
  });

  it("each evidence shape asserts its own code — never a running guess for a bounded or terminal fact", async () => {
    const queued = await deriveTaskStallReason(
      cardWithPhase({ sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-land-claim-queued", provenance: "land-claim-contention" }) } }),
      ctx(),
    );
    expect(queued?.code).toBe("merge-land-claim-queued");
    expect(queued?.reason).toBe(MERGE_LAND_CLAIM_QUEUED_STALL_REASON);

    const cooldown = await deriveTaskStallReason(
      cardWithPhase({ sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-cooldown-hold", provenance: "retry-cooldown", untilAt: new Date(NOW + 300_000).toISOString() }) } }),
      ctx(),
    );
    expect(cooldown?.code).toBe("merge-cooldown-hold");
    expect(cooldown?.reason).toBe(MERGE_COOLDOWN_HOLD_STALL_REASON);

    const rebuilding = await deriveTaskStallReason(
      cardWithPhase({ sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-tip-rebuilding", provenance: "tip-advance-rebuild", rebuildCount: 2, maxRebuilds: 5 }) } }),
      ctx(),
    );
    expect(rebuilding?.code).toBe("merge-tip-rebuilding");
    expect(rebuilding?.reason).toBe(MERGE_TIP_REBUILDING_STALL_REASON);

    const abandoned = await deriveTaskStallReason(
      cardWithPhase({ sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-pass-abandoned", provenance: "stale-merge-status" }) } }),
      ctx(),
    );
    expect(abandoned?.code).toBe("merge-pass-abandoned");
    expect(abandoned?.reason).toBe(MERGE_PASS_ABANDONED_STALL_REASON);
  });

  it("dead-window shape: a stale-merge-status episode names the abandoned pass, never a running one — and keeps answering after the stamp is cleared", async () => {
    // `recoverStaleMergingStatus` CLEARS the stamp it diagnoses, so the card that owes the operator
    // the explanation is the one that no longer carries the merge-active status. The derivation must
    // not require the status to render the phase.
    const cleared = await deriveTaskStallReason(
      makeTask({
        status: undefined,
        sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-pass-abandoned", provenance: "stale-merge-status" }) },
      }),
      ctx(),
    );
    expect(cleared?.code).toBe("merge-pass-abandoned");

    // While the stale stamp is still on the row the door's own refusal outranks the phase — but the
    // phase is never a running guess: whatever answers, it is not merge-pass-running.
    const stamped = await deriveTaskStallReason(
      makeTask({
        status: "merging",
        sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-pass-abandoned", provenance: "stale-merge-status" }) },
      }),
      ctx(),
    );
    expect(stamped?.code).not.toBe("merge-pass-running");
  });

  it("a merge-active status WITHOUT the family's episode asserts nothing, before and after a later pass clears it", async () => {
    const withStatus = await deriveTaskStallReason(makeTask({ status: "merging" }), ctx({ suppressed: true }));
    expect(withStatus).toBeUndefined();

    // The landed patch nulls the episode key; the status word alone is never a phase.
    const cleared = await deriveTaskStallReason(
      makeTask({ status: undefined, sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: null } }),
      ctx(),
    );
    expect(cleared).toBeUndefined();
  });

  describe("precedence — the family never outranks an existing answer", () => {
    it("merge-blocker keeps answering over the phase", async () => {
      const stall = await deriveTaskStallReason(
        cardWithPhase({ workflowStepResults: [failedCodeReview] }),
        ctx(),
      );
      expect(stall?.code).toBe("merge-blocker");
    });

    it("pre-merge-gate-pending keeps answering over the phase", async () => {
      const stall = await deriveTaskStallReason(
        cardWithPhase({ workflowStepResults: [] }),
        ctx({ requiredPreMergeStepIds: new Set(["code-review"]) }),
      );
      expect(stall?.code).toBe("pre-merge-gate-pending");
    });

    it("held-human-review keeps answering over the phase", async () => {
      const stall = await deriveTaskStallReason(cardWithPhase(), ctx({ autoMergeAllowed: false }));
      expect(stall?.code).toBe("held-human-review");
    });

    it("the phase answers where the existing authorities would otherwise be silent", async () => {
      const stall = await deriveTaskStallReason(cardWithPhase(), ctx());
      expect(stall).toBeDefined();
    });
  });

  describe("suppression parity — the narrow arm at every hydration site", () => {
    it("a suppressed review-lane card with an episode STILL names its phase (fresh agent-log or merge-queued suppression)", async () => {
      const stall = await deriveTaskStallReason(cardWithPhase(), ctx({ suppressed: true }));
      expect(stall?.code).toBe("merge-pass-running");
    });

    it("a suppressed card with NO episode answers undefined exactly as the old blanket gate did", async () => {
      const stall = await deriveTaskStallReason(makeTask(), ctx({ suppressed: true }));
      expect(stall).toBeUndefined();
    });

    it("suppression lifts ONLY the phase family: a suppressed merge-blocker card with an episode answers the phase, and one without it answers nothing", async () => {
      const withEpisode = await deriveTaskStallReason(
        cardWithPhase({ workflowStepResults: [failedCodeReview] }),
        ctx({ suppressed: true }),
      );
      expect(withEpisode?.code).toBe("merge-pass-running");
      const withoutEpisode = await deriveTaskStallReason(
        makeTask({ workflowStepResults: [failedCodeReview] }),
        ctx({ suppressed: true }),
      );
      expect(withoutEpisode).toBeUndefined();
    });

    it("a terminal-lane card with an episode answers undefined, suppressed or not", async () => {
      for (const suppressed of [true, false]) {
        const stall = await deriveTaskStallReason(
          cardWithPhase({ column: "done" }),
          ctx({ suppressed, lifecycleColumns: { complete: new Set(["done"]) } as never }),
        );
        expect(stall).toBeUndefined();
      }
    });

    it("a card outside every review lane answers undefined with the episode present", async () => {
      const stall = await deriveTaskStallReason(cardWithPhase({ column: "in-progress" }), ctx());
      expect(stall).toBeUndefined();
    });

    it("a renamed review lane keeps answering the phase", async () => {
      const stall = await deriveTaskStallReason(
        cardWithPhase({ column: "awaiting-merge" }),
        ctx({ reviewColumns: new Set(["awaiting-merge", "review"]) }),
      );
      expect(stall?.code).toBe("merge-pass-running");
    });

    it("mergeQueued on a card WITH an episode answers the phase; on a card WITHOUT it answers nothing", async () => {
      const withEpisode = await deriveTaskStallReason(cardWithPhase(), ctx({ mergeQueued: true }));
      expect(withEpisode?.code).toBe("merge-pass-running");
      const withoutEpisode = await deriveTaskStallReason(makeTask(), ctx({ mergeQueued: true }));
      expect(withoutEpisode).toBeUndefined();
    });
  });

  describe("episode clocks — the cooldown expires, the dead writer is reaped, the age is the episode's own", () => {
    it("an expired cooldown names no phase instead of a stale hold", async () => {
      const stall = await deriveTaskStallReason(
        cardWithPhase({ sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-cooldown-hold", provenance: "retry-cooldown", untilAt: new Date(NOW - 1_000).toISOString() }) } }),
        ctx(),
      );
      expect(stall).toBeUndefined();
    });

    it("a cooldown without any untilAt names no phase", async () => {
      const stall = await deriveTaskStallReason(
        cardWithPhase({ sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-cooldown-hold", provenance: "retry-cooldown" }) } }),
        ctx(),
      );
      expect(stall).toBeUndefined();
    });

    it("a reaped writer (lastAt frozen past the escalation floor) stops claiming the window", async () => {
      const stall = await deriveTaskStallReason(
        cardWithPhase({ sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ lastAt: new Date(NOW - 45 * 60_000).toISOString(), firstAt: new Date(NOW - 60 * 60_000).toISOString() }) } }),
        ctx(),
      );
      expect(stall).toBeUndefined();
    });

    it("the abandoned terminal record survives an arbitrary age — no reap, no expiry", async () => {
      const stall = await deriveTaskStallReason(
        cardWithPhase({ sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ code: "merge-pass-abandoned", provenance: "stale-merge-status", firstAt: new Date(NOW - 72 * 3600_000).toISOString(), lastAt: new Date(NOW - 72 * 3600_000).toISOString() }) } }),
        ctx(),
      );
      expect(stall?.code).toBe("merge-pass-abandoned");
    });

    it("waitedMs is measured from the episode's own firstAt, never from the row clock", async () => {
      const stall = await deriveTaskStallReason(
        cardWithPhase({
          updatedAt: new Date(NOW).toISOString(),
          sourceMetadata: { [MERGE_WINDOW_PHASE_METADATA_KEY]: phaseEpisode({ firstAt: new Date(NOW - 20 * 60_000).toISOString(), lastAt: new Date(NOW - 30_000).toISOString() }) },
        }),
        ctx(),
      );
      expect(stall?.code).toBe("merge-pass-running");
      expect(stall?.waitedMs).toBe(20 * 60_000);
    });
  });

  it("the write decision stays inside the refresh floor and rotates firstAt on a code change (episode-level contract)", () => {
    const first = mergeWindowPhaseWrite(undefined, { code: "merge-pass-running", provenance: "merge-pass-entry" }, NOW);
    expect(first).toBeDefined();
    // Same episode inside the floor: a refresh adds no information, so no write is proposed.
    const refreshed = mergeWindowPhaseWrite(first!, { code: "merge-pass-running", provenance: "merge-pass-entry" }, NOW + 60_000);
    expect(refreshed).toBeUndefined();
    // A code change rotates the window even inside the floor.
    const rotated = mergeWindowPhaseWrite(first!, { code: "merge-land-claim-queued", provenance: "land-claim-contention" }, NOW + 60_000);
    expect(rotated?.firstAt).toBe(new Date(NOW + 60_000).toISOString());
    // Past the floor the first observation is preserved.
    const aged = mergeWindowPhaseWrite(first!, { code: "merge-pass-running", provenance: "merge-pass-entry" }, Date.parse(first!.lastAt) + MERGE_WINDOW_REFRESH_FLOOR_MS + 1);
    expect(aged?.firstAt).toBe(first!.firstAt);
  });
});
