import {
  CODE_REVIEW_GROUP_ID,
  allowsAutoMergeProcessing,
  describeMergeContentShape,
  evaluatePreMergeApprovals,
  hasCodeReviewWaiverCarrier,
  hasValidStaleReviewCallbackWaiver,
  isOpenWorkflowReviewFinding,
  latestCodeReviewStepResult,
  resolveEffectiveAutoMerge,
  resolvePreMergeGateForTask,
} from "@fusion/core";
import type { Settings, Task, TaskStore, WorkflowStepResult } from "@fusion/core";
import { captureMergeContentDescriptor } from "../merge/merge-content-capture.js";

/*
FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
ONE engine-side answer to "did the system's own automatic waiver already satisfy this card's `code-review`
gate?", asked the way the merge door asks it. Two review-lane authorities (`agents/wake-bind.ts` and
`scheduling/review-dispatch-sweep.ts`) read `core/workflows/review-verdict-state.ts`, and that predicate is
deliberately structural: core owns no `TaskStore`, no git, and no content descriptor, so it cannot see the
store-attested waiver at all. The merge door can, and since 2026-10-01 it has accepted that waiver, which is
how the two sides started disagreeing about the same card (measured RUFU-281, RUFU-343): the door said the
gate was satisfied, the lane kept dispatching reviewer sessions against a gate that after U10 has no surface
on which to record a verdict. RUFU-369 killed that drift class and simply missed this arm.

THIS MODULE IS A CONSUMER, NOT AN AUTHORITY. It decides nothing of its own: it assembles the same context
`project-engine.ts`'s `resolvePreMergeAdmissionDecision` assembles for the merge pump, calls the merge
authority's own receipt-verified predicate, and then asks the merge authority's own approval evaluation over
the card's CURRENT content. A second copy of the receipt comparison or the fingerprint comparison anywhere
else is the halves-disagreeing defect, and it is why this file contains neither.

Fail-closed direction, and why it points this way: every inability to ask returns `false`, which leaves the
card a review candidate. That costs at most one reviewer session. The opposite error, calling an unproven
gate satisfied, hides a card from the ONLY authority that can rescue it and can make it unreleasable. The
RUFU-475 class is the deliberate permanent resident of the `false` side: a card whose diff cannot be
captured (`git-diff-too-large`, `git-diff-failed`, a reclaimed worktree) keeps being a candidate even with a
valid receipt, because its waiver was never proven over content the door can read. No deadline, retry cap, or
budget is set on that chain here — RUFU-445's diff-base cause and RUFU-475's narrowing both sit behind it,
and a bound on a chain that never closes by itself produces a card nobody can release (RUFU-645).

Cost is bounded on purpose: the git-backed descriptor capture runs only for a card whose live row CLAIMS a
waiver (one boolean in core, zero I/O, for every other card), and a per-tick memo reduces even that to once
per card per pass.
*/

/**
 * The board seam this question needs. Typed as the full `TaskStore` rather than a `Pick` of the two reads below,
 * because `resolvePreMergeGateForTask` requires the workflow-selection readers too: a narrower parameter type is
 * the shape that only compiles against a mock and fails the real build (`WorkflowIrResolverStore` is structural).
 */
type MergeAuthorityStore = TaskStore;

export type ReviewGateParityDeps = {
  /** Repo/workspace root the content descriptor is captured from — the same value the merge pump passes. */
  workspaceRootDir: string;
  /**
   * Test seam for the git-backed capture, defaulted to the production one. Injected rather than spied
   * because the standing rule forbids adding real-git or time-waiting tests for a decision this assertable;
   * it is the ONLY way the negative controls below stay cheap.
   */
  captureContent?: typeof captureMergeContentDescriptor;
  /** Per-pass memo keyed by task id: bounds the capture to once per card per sweep tick. */
  memo?: Map<string, boolean>;
};

/**
 * True only when the merge authority itself accepts this card's automatic stale-callback waiver as
 * satisfying its `code-review` gate over the card's current content. `false` means "not proven", which
 * includes "not asked" and "could not ask", and leaves the card exactly as findable as it was before.
 */
export async function codeReviewWaiverSatisfiesGate(
  store: MergeAuthorityStore,
  task: Task,
  settings: Settings | undefined,
  deps: ReviewGateParityDeps,
): Promise<boolean> {
  /*
  Zero-I/O gate. Every card on the board pays one boolean here and nothing else; a card whose live row does
  not CLAIM a waiver never reaches a store read, a workflow resolution, or git. Claiming is not proving, so
  passing this test buys the card only the right to be asked.
  */
  if (!hasCodeReviewWaiverCarrier(task)) return false;

  const memo = deps.memo;
  if (memo?.has(task.id)) return memo.get(task.id) === true;

  const answer = await evaluateWaiverClaim(store, task, settings, deps).catch(() => false);
  memo?.set(task.id, answer);
  return answer;
}

/** The whole evaluation, kept separate so one `catch` covers every failure the resolver must not read as approval. */
async function evaluateWaiverClaim(
  store: MergeAuthorityStore,
  task: Task,
  settings: Settings | undefined,
  deps: ReviewGateParityDeps,
): Promise<boolean> {
  // No settings row means `allowsAutoMergeProcessing` cannot answer, and the waiver predicate requires its
  // `effectiveAutoMerge` term. An unreadable settings row is today's behavior, not an approval.
  if (!settings) return false;

  /*
  The gate set comes from the card's own workflow through the SAME resolver the merge door and the wake seam
  use, so this file cannot disagree with either about whether `code-review` is owed at all. An unresolvable
  workflow is not evidence of satisfaction.
  */
  const gate = await resolvePreMergeGateForTask(store, task.id, task.enabledWorkflowSteps, task);
  if (gate.resolution !== "selection" && gate.resolution !== "no-selection") return false;
  if (!gate.requiredPreMergeStepIds.has(CODE_REVIEW_GROUP_ID)) return false;

  /*
  A workspace card's waiver is not this question: `hasValidStaleReviewCallbackWaiver` demands
  `singularScope`, and the per-repository land is decided by the workspace lane. Answering `false` here keeps
  it a review candidate, which is where the workspace authorities already handle it.
  */
  if (describeMergeContentShape(task) !== "singular") return false;

  const capture = deps.captureContent ?? captureMergeContentDescriptor;
  const descriptor = await capture(task, { workspaceRootDir: deps.workspaceRootDir, settings }).catch(() => null);
  // A capture that throws or describes something other than one singular card is not evidence to reason over.
  if (!descriptor || descriptor.kind !== "singular") return false;

  const projectId = store.getProjectId();
  if (!projectId) return false;
  const receipts = await store.getStaleReviewCallbackWaiverReceipts(task.id);

  const requiredPreMergeStepIds = gate.requiredPreMergeStepIds;
  const effectiveAutoMerge = allowsAutoMergeProcessing(task, settings) && resolveEffectiveAutoMerge(task, settings);
  const hasOpenFindings = task.workflowStepResults?.some(
    (result) => result.findings?.some(isOpenWorkflowReviewFinding) === true,
  ) === true;
  const waiverContext = {
    projectId,
    taskId: task.id,
    requiredPreMergeStepIds,
    singularScope: descriptor.kind === "singular",
    effectiveAutoMerge,
    hasOpenFindings,
    receipts,
  };

  /*
  REQUIRED MECHANISM, not a redundant call. The merge authority's own receipt-verified predicate is the only
  code allowed to decide a waiver, so this asks it directly against the store's rows: a carrier copied onto a
  newer attempt, a receipt in `state: "revoked"`, a drifted `priorAttempts[0]` identity, and a carrier whose
  receipt row simply is not there all answer `false` here. Field presence is never evidence — that
  equivalence is what RUFU-475 forbids and what would re-open an unreviewed merge.
  */
  const liveRow = latestCodeReviewStepResult(task);
  if (!liveRow) return false;
  if (!hasValidStaleReviewCallbackWaiver(liveRow as WorkflowStepResult, waiverContext)) return false;

  /*
  Receipt validity alone is not satisfaction: the same receipt over drifted content is a card the door
  refuses as `stale-content`. So the SECOND half asks the door itself, over the descriptor captured above, and
  takes only its `approved` for `code-review`. Passing `mergeContent` is load-bearing — `evaluateStep`
  answers `approved` when handed no descriptor at all, which is a different question and the one RUFU-384's
  note names as the trap. A descriptor whose diff is `unavailable` therefore reaches `unprovable-content`
  here and keeps the card a candidate, exactly as the RUFU-475 class requires.
  */
  const approvals = evaluatePreMergeApprovals(task, {
    requiredPreMergeStepIds,
    mergeContent: descriptor,
    staleReviewCallbackWaiver: { projectId, effectiveAutoMerge, hasOpenFindings, receipts },
  });
  return approvals.some(
    (approval) => approval.workflowStepId === CODE_REVIEW_GROUP_ID && approval.state === "approved",
  ) === true;
}
