import { describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import { persistedTopLevelAgentSlots } from "../concurrency/concurrency.js";
import { shouldHoldActiveFileScopeLease } from "../scheduler.js";

function blockedTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-209",
    description: "external obstacle",
    column: "in-progress",
    status: "blocked",
    paused: true,
    dependencies: [],
    steps: [{ name: "Testing & Verification", status: "in-progress" }],
    currentStep: 0,
    worktree: "/worktrees/fn-209",
    branch: "fusion/fn-209",
    fileScope: ["packages/core/**"],
    createdAt: "2026-08-28T04:01:00.000Z",
    updatedAt: "2026-08-28T04:01:00.000Z",
    externalBlock: {
      origin: "host-environment",
      code: "ENOSPC",
      message: "no space left on device, write",
      source: "agent-declaration",
      blockedAt: "2026-08-28T04:01:00.000Z",
      resume: {
        column: "in-progress",
        nodeId: "steps#0:step-execute",
        currentStep: 0,
        worktree: "/worktrees/fn-209",
        branch: "fusion/fn-209",
      },
    },
    ...overrides,
  };
}

describe("external-block resource ownership", () => {
  it("retains a WIP file-scope lease for external and ordinary pauses", () => {
    const blocked = blockedTask();
    expect(shouldHoldActiveFileScopeLease(blocked, [blocked], { isWipColumn: true })).toBe(true);
    expect(shouldHoldActiveFileScopeLease({ ...blocked, status: null, externalBlock: undefined }, [blocked], { isWipColumn: true })).toBe(true);
  });

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832): the review lane releases its claim whatever it
  retains, so an externally-blocked card parked in review no longer blocks overlapping work; the
  resource-ownership assertions around this one (agent slots, worktree capacity) are unaffected because
  those count the physical checkout, not the scheduling claim.
  */
  it("releases the review-lane lease even while its worktree remains present", () => {
    const blockedReview = blockedTask({ column: "in-review" });
    expect(shouldHoldActiveFileScopeLease(blockedReview, [blockedReview], { isReviewColumn: true })).toBe(false);
    expect(shouldHoldActiveFileScopeLease({ ...blockedReview, worktree: undefined }, [blockedReview], { isReviewColumn: true })).toBe(false);
    expect(blockedReview.worktree).toBe("/worktrees/fn-209");
  });

  it("keeps the blocked card in maxConcurrent and maxWorktrees holder arithmetic", () => {
    const blocked = blockedTask();
    expect(persistedTopLevelAgentSlots([blocked])).toBe(1);
    expect(persistedTopLevelAgentSlots([{ ...blocked, status: null, externalBlock: undefined }])).toBe(0);
  });

  /*
  FNXC:OperatorClosurePark 2026-11-20-23:10 (RUFU-648):
  The one place where the terminal-until-human park deliberately DEVIATES from the FN-209 semantics it
  otherwise inherits. FN-209 keeps a frozen card holding its slot because Retry resumes into a checkout
  that still exists; a closure park owns no such resource — its work has already landed or been withdrawn
  and the operator action that ends it is a decision, not a resume onto a working copy.

  Measured 2026-10-12 across five projects: eight such cards held claimed=1 with processing=0 and
  waiting=0, and that printed 496, 35 and 506 times while 40, 52, 67 and 90 cards waited behind a cap of
  one. One of the eight sat in `done` still holding one of two slots with its working copy long gone —
  on a shared branch group that is a leak with no other closing path. So the slot arithmetic must answer
  0 for this origin in every lane and in every mirror state, including the `done` lane and the `failed`
  shape the honest-blocked exit produced before the dedicated declaration existed.
  */
  it("releases the capacity slot for a terminal-until-human park, unlike an external freeze", () => {
    const closure = (overrides: Partial<Task> = {}): Task => ({
      ...blockedTask(overrides),
      externalBlock: {
        ...blockedTask().externalBlock!,
        origin: "operator-closure",
        code: "OPERATOR_CLOSE_REQUIRED",
        message: "Already delivered by ed7da82585 on main",
      },
    });

    // The contrast that proves ordering is load-bearing: the same fence, two different answers by origin.
    expect(persistedTopLevelAgentSlots([blockedTask()])).toBe(1);
    expect(persistedTopLevelAgentSlots([closure()])).toBe(0);
    // The RUFU-481 shape (planning lane) and the RUFU-292 shape (terminal mirror in review) both release.
    expect(persistedTopLevelAgentSlots([closure({ column: "todo", status: "blocked" })])).toBe(0);
    expect(persistedTopLevelAgentSlots([closure({ column: "in-review", status: "failed" })])).toBe(0);
    // And a `done` card that holds the fence while its working copy is gone holds no slot either.
    expect(persistedTopLevelAgentSlots([closure({ column: "done", worktree: undefined })])).toBe(0);
    // Mixed with real work, only the live card counts.
    expect(persistedTopLevelAgentSlots([blockedTask({ id: "FN-LIVE" }), closure({ id: "RUFU-481" })])).toBe(1);
  });
});
