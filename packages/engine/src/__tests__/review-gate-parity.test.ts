/*
FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
The engine-side half of the parity: the review lane may stop treating a card as a review candidate ONLY when
the merge authority itself accepts that card's automatic stale-callback waiver over the card's CURRENT
content. This file is where that permission's boundaries are pinned, because the danger is asymmetric: too
narrow costs a reviewer session, too wide hides real review work behind a carrier field.

Every `false` below is deliberate and each names the hazard it blocks:
  - no receipt row / `state: "revoked"` / a carrier on a row whose attempt identity drifted: the carrier is a
    CLAIM, the receipt is the store's ATTESTATION, and RUFU-475 forbids deciding a waiver from field presence;
  - descriptor `unavailable` (`git-diff-too-large`, `git-diff-failed`, `missing-worktree-or-base`): the RUFU-475
    resident of the refusing side. The card keeps being a candidate, and no deadline or budget here may change
    that, because the RUFU-445 diff-base chain behind it never closes by itself and a bound would leave the
    card unreleasable (RUFU-645 documents exactly that trap);
  - `effectiveAutoMerge` off, open findings, a workspace card, an unresolvable workflow, a thrown capture: the
    merge authority's own conjuncts and every "could not ask" state, all of which mean "not proven".

The capture is INJECTED rather than run, so all of this stays a fast unit test (standing rule: no real-git or
time-waiting tests where a narrower seam exists) and so the content states that are expensive or impossible to
produce on disk — a >10 MiB diff, a reclaimed worktree — are assertable at all.
*/
import { describe, expect, it, vi } from "vitest";
import type { MergeContentDescriptor, Settings, StaleReviewCallbackWaiverReceipt, Task, TaskStore, WorkflowStepResult } from "@fusion/core";
import { CODE_REVIEW_GROUP_ID } from "@fusion/core";
import { codeReviewWaiverSatisfiesGate } from "../workflows/review-gate-parity.js";

const PROJECT_ID = "proj-parity";
const TASK_ID = "RUFU-872";
const RECEIPT_ID = "receipt-1";
const ATTEMPT_ID = "failed:2026-11-29T22:00:00.000Z:";
const ISSUED_AT = "2026-11-30T00:00:00.000Z";
const FINGERPRINT = "fp-current";

const PRIOR_ATTEMPT = {
  workflowStepId: CODE_REVIEW_GROUP_ID,
  status: "failed",
  startedAt: "2026-11-29T22:00:00.000Z",
  completedAt: null,
} as unknown as WorkflowStepResult;

/** The carrier exactly as the waiver transaction writes it: no verdict, and the attempt it replaced. */
function waivedRow(patch: Record<string, unknown> = {}) {
  return {
    workflowStepId: CODE_REVIEW_GROUP_ID,
    workflowStepName: "Code Review",
    phase: "pre-merge",
    reviewKind: "code",
    status: "skipped",
    supersededAt: null,
    startedAt: "2026-11-29T23:00:00.000Z",
    priorAttempts: [PRIOR_ATTEMPT],
    automatedStaleCallbackWaiver: {
      receiptId: RECEIPT_ID,
      policyVersion: "fn-9429-v1",
      actor: "system:stale-review-callback-waiver",
      reason: "proven-stale-code-review-callback",
      issuedAt: ISSUED_AT,
      priorStatus: "failed",
      attemptId: ATTEMPT_ID,
    },
    ...patch,
  } as unknown as WorkflowStepResult;
}

function receipt(patch: Partial<StaleReviewCallbackWaiverReceipt> = {}): StaleReviewCallbackWaiverReceipt {
  return {
    id: RECEIPT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    workflowStepId: CODE_REVIEW_GROUP_ID,
    attemptId: ATTEMPT_ID,
    policyVersion: "fn-9429-v1",
    actor: "system:stale-review-callback-waiver",
    reason: "proven-stale-code-review-callback",
    issuedAt: ISSUED_AT,
    state: "issued",
    ...patch,
  };
}

function parityTask(patch: Record<string, unknown> = {}): Task {
  return {
    id: TASK_ID,
    column: "in-review",
    enabledWorkflowSteps: [CODE_REVIEW_GROUP_ID],
    workflowStepResults: [waivedRow()],
    ...patch,
  } as unknown as Task;
}

const SETTINGS: Settings = { autoMerge: true } as Settings;
const EMPTY_DIFF: MergeContentDescriptor = { kind: "singular", diff: { state: "empty" } };

/**
 * A board that resolves the default workflow's `code-review` gate and answers the receipt read with whatever
 * rows the case names. The gate resolution is the real one (`no-selection` → the default workflow's default-on
 * group), so nothing here mocks the authority it is supposed to be asking.
 */
function parityStore(rows: readonly StaleReviewCallbackWaiverReceipt[]) {
  const getStaleReviewCallbackWaiverReceipts = vi.fn(async () => rows);
  const store = {
    getProjectId: () => PROJECT_ID,
    getTaskWorkflowSelectionAsync: async () => null,
    getWorkflowDefinition: async () => undefined,
    getStaleReviewCallbackWaiverReceipts,
  };
  return { store: store as unknown as TaskStore, getStaleReviewCallbackWaiverReceipts };
}

function ask(
  task: Task,
  options: {
    rows?: readonly StaleReviewCallbackWaiverReceipt[];
    settings?: Settings | undefined;
    descriptor?: MergeContentDescriptor | null;
    captureThrows?: boolean;
    memo?: Map<string, boolean>;
    /** `noSettings: true` means "the settings row is unreadable"; `settings` overrides the auto-merge value. */
    settings?: Settings;
    noSettings?: boolean;
  } = {},
) {
  const { store, getStaleReviewCallbackWaiverReceipts } = parityStore(options.rows ?? [receipt()]);
  const captureContent = options.captureThrows
    ? vi.fn(async () => { throw new Error("git exploded"); })
    : vi.fn(async () => {
      if (options.descriptor === null) throw new Error("capture refused");
      return options.descriptor ?? EMPTY_DIFF;
    });
  const promise = codeReviewWaiverSatisfiesGate(store, task, options.noSettings ? undefined : options.settings ?? SETTINGS, {
    workspaceRootDir: "/unused",
    captureContent,
    memo: options.memo,
  });
  return { promise, captureContent, getStaleReviewCallbackWaiverReceipts };
}

describe("codeReviewWaiverSatisfiesGate: it approves only what the merge authority approves", () => {
  it("returns true for a receipt-verified waiver whose gate the merge door approves on current content", async () => {
    // The symptom case. Before RUFU-872 no review-lane authority could ever reach this answer.
    const { promise } = ask(parityTask());
    expect(await promise).toBe(true);
  });

  it("returns true when the content fingerprint the row bound to still matches the diff", async () => {
    const task = parityTask({
      workflowStepResults: [waivedRow({ reviewInputFingerprint: FINGERPRINT })],
    });
    const { promise } = ask(task, { descriptor: { kind: "singular", diff: { state: "fingerprint", fingerprint: FINGERPRINT } } });
    expect(await promise).toBe(true);
  });

  it("returns false when that fingerprint has drifted — a valid receipt over stale content is not satisfaction", async () => {
    const task = parityTask({
      workflowStepResults: [waivedRow({ reviewInputFingerprint: "fp-approved-earlier" })],
    });
    const { promise } = ask(task, { descriptor: { kind: "singular", diff: { state: "fingerprint", fingerprint: FINGERPRINT } } });
    expect(await promise).toBe(false);
  });
});

describe("codeReviewWaiverSatisfiesGate: the carrier is a claim, the receipt is the attestation", () => {
  it("returns false when no receipt row backs the carrier", async () => {
    const { promise } = ask(parityTask(), { rows: [] });
    expect(await promise).toBe(false);
  });

  it("returns false for a revoked receipt", async () => {
    const { promise } = ask(parityTask(), { rows: [receipt({ state: "revoked" })] });
    expect(await promise).toBe(false);
  });

  it("returns false for a receipt belonging to another project or another attempt identity", async () => {
    expect(await ask(parityTask(), { rows: [receipt({ projectId: "other-proj" })] }).promise).toBe(false);
    expect(await ask(parityTask(), { rows: [receipt({ attemptId: "failed:some-other-attempt:" })] }).promise).toBe(false);
  });

  it("returns false for a carrier copied onto a newer same-step attempt", async () => {
    // `hasValidStaleReviewCallbackWaiver` derives the attempt id from `priorAttempts[0]`; a copy breaks that
    // binding, and a copied carrier must not release a review the newer attempt still owes.
    const task = parityTask({
      workflowStepResults: [waivedRow({ priorAttempts: [{ ...PRIOR_ATTEMPT, startedAt: "2026-11-29T09:00:00.000Z" }] })],
    });
    const { promise } = ask(task);
    expect(await promise).toBe(false);
  });
});

describe("codeReviewWaiverSatisfiesGate: content the door cannot read keeps the card a candidate", () => {
  for (const reason of ["git-diff-too-large", "git-diff-failed", "missing-worktree-or-base"]) {
    it(`returns false for an unavailable singular diff (${reason}) — the RUFU-475 resident of the refusing side`, async () => {
      const { promise } = ask(parityTask(), { descriptor: { kind: "singular", diff: { state: "unavailable", reason } } });
      expect(await promise).toBe(false);
    });
  }

  it("returns false rather than letting the descriptorless question answer `approved`", async () => {
    // `evaluateStep` returns `approved` for a row it never compared to content. That is a DIFFERENT question,
    // and answering this one with it is the trap RUFU-384's note names.
    const { promise } = ask(parityTask(), { descriptor: null });
    expect(await promise).toBe(false);
  });

  it("returns false for a workspace card, whose waiver the workspace lane decides", async () => {
    const task = parityTask({ workspaceWorktrees: { "packages/a": "/tmp/a" } });
    const { promise, captureContent } = ask(task);
    expect(await promise).toBe(false);
    expect(captureContent).not.toHaveBeenCalled();
  });
});

describe("codeReviewWaiverSatisfiesGate: every failure to ask is `false`, never an approval", () => {
  it("returns false when the project's auto-merge is off (the merge authority's own conjunct)", async () => {
    const { promise } = ask(parityTask(), { settings: { autoMerge: false } as Settings });
    expect(await promise).toBe(false);
  });

  it("returns false when the card carries an open review finding", async () => {
    const task = parityTask({
      workflowStepResults: [waivedRow({ findings: [{ id: "f1", severity: "high", title: "t", body: "b" }] })],
    });
    const { promise } = ask(task);
    expect(await promise).toBe(false);
  });

  it("returns false when the workflow cannot be resolved, so the gate set is unknown", async () => {
    const { store, getStaleReviewCallbackWaiverReceipts } = parityStore([receipt()]);
    // A store with NO selection reader resolves `not-workflow-aware` and an empty gate set: never a verdict.
    delete (store as unknown as Record<string, unknown>).getTaskWorkflowSelectionAsync;
    const promise = codeReviewWaiverSatisfiesGate(store, parityTask(), SETTINGS, {
      workspaceRootDir: "/unused",
      captureContent: vi.fn(async () => EMPTY_DIFF),
    });
    expect(await promise).toBe(false);
    expect(getStaleReviewCallbackWaiverReceipts).not.toHaveBeenCalled();
  });

  it("returns false when the settings row is unreadable", async () => {
    const { promise } = ask(parityTask(), { noSettings: true });
    expect(await promise).toBe(false);
  });

  it("returns false when the content capture throws, and never propagates the failure", async () => {
    const { promise } = ask(parityTask(), { captureThrows: true });
    await expect(promise).resolves.toBe(false);
  });

  it("returns false when the receipt read rejects", async () => {
    const store = {
      getProjectId: () => PROJECT_ID,
      getTaskWorkflowSelectionAsync: async () => null,
      getWorkflowDefinition: async () => undefined,
      getStaleReviewCallbackWaiverReceipts: async () => { throw new Error("db down"); },
    };
    const promise = codeReviewWaiverSatisfiesGate(store as unknown as TaskStore, parityTask(), SETTINGS, {
      workspaceRootDir: "/unused",
      captureContent: vi.fn(async () => EMPTY_DIFF),
    });
    await expect(promise).resolves.toBe(false);
  });
});

describe("codeReviewWaiverSatisfiesGate: the git cost is paid only by cards that claim a waiver", () => {
  it("performs zero store and git work for a card with no carrier", async () => {
    // The 99% case: every non-waived card on the board must not pay a receipt read, a workflow resolution,
    // or a git diff for this question.
    const notRun = parityTask({
      workflowStepResults: [{ workflowStepId: CODE_REVIEW_GROUP_ID, status: "skipped", notRunReason: "gate never dispatched", supersededAt: null }],
    });
    const { promise, captureContent, getStaleReviewCallbackWaiverReceipts } = ask(notRun);
    expect(await promise).toBe(false);
    expect(captureContent).not.toHaveBeenCalled();
    expect(getStaleReviewCallbackWaiverReceipts).not.toHaveBeenCalled();
  });

  it("bounds the capture to once per card per pass through the memo, including the negative answers", async () => {
    const memo = new Map<string, boolean>();
    const first = ask(parityTask(), { memo });
    expect(await first.promise).toBe(true);
    const second = ask(parityTask(), { memo });
    expect(await second.promise).toBe(true);
    expect(second.captureContent).not.toHaveBeenCalled();

    // A refusal is memoized too: re-capturing a card the door refused would double the cost of the
    // population this resolver exists to keep cheap.
    const refusalMemo = new Map<string, boolean>();
    expect(await ask(parityTask(), { rows: [], memo: refusalMemo }).promise).toBe(false);
    const repeated = ask(parityTask(), { rows: [], memo: refusalMemo });
    expect(await repeated.promise).toBe(false);
    expect(repeated.captureContent).not.toHaveBeenCalled();
  });
});
