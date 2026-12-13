/*
FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproductions 4 and 6, RUFU-472 / RUFU-474 / SANE-482):
RETRY IS REFUSED WHERE IT CAN ONLY DESTROY THE CARD'S LAST REMEDY.

Each reported card had a required pre-merge gate whose approval still stood, plus a blocker no Retry can
touch — a required POST-merge gate holding a never-ran or verdict-less carrier on an already-landed delivery
(RUFU-474), or a workspace delivery whose post-merge report can no longer be produced (SANE-482). Pressing
Retry on those cards did real damage: the review-scope stage restart discards this column's gate rows, so one
click erased the `APPROVE` evidence, and the reopen path (`fn task retry` → move back to the hold lane) wipes
`workflowStepResults` wholesale. RUFU-284 and RUFU-304 measured the result in hours — a re-burned review
cycle per attempt, ending at the same blocker.

The refusal asks THREE questions and all three must hold, so it cannot swallow a legitimate Retry:

1. **Is the card in a review lane?** (resolved from the IR's traits, not a column-id literal — a renamed
   board is the same lifecycle role). Outside a review lane Retry is untouched.
2. **Is the card's remaining remedy an operator waiver?** Answered by `deriveReviewBypassTarget`, the ONE
   waiver fact Steps 2–3 made the menu, the store write and the merge door share. "Retry is worse than
   useless here" is exactly "a waiver is offered", so re-deriving a blocker list locally would be the second
   copy RUFU-432 had to delete. The target must also be one this Retry cannot re-run: a post-merge gate, or
   a pre-merge gate whose node is not in the card's column. A gate that the restart replays is a legitimate
   Retry target, which is what keeps the `failed`-verdict and verdict-less-gate classes retryable.
3. **Would this Retry actually destroy an approval?** Only a required pre-merge gate whose node lives in the
   card's OWN column is counted, because that is the row set the in-place restart discards. An approving row
   for a gate in an earlier column survives a review restart, so counting it would refuse a Retry that
   destroys nothing.

The predicate is pure, node-free and I/O-free — the same shape as `classifyStrandedGateRetry` — so all FOUR
Retry surfaces (the dashboard stage-restart planner, `fn task retry`, the `fn_task_retry` extension tool and
the chat Retry) answer one card identically. Three of those surfaces predate this module and had already
drifted once (see the `FNXC:WorkflowLifecycleColumns` census in `cli/src/commands/task.ts`), which is why the
answer is exported rather than inlined into one branch. It can only ever REFUSE a write; it performs none.
*/

import type { Task, WorkflowStepResult } from "../types.js";
import type { WorkflowIr } from "../workflows/workflow-ir-types.js";
import {
  deriveReviewBypassTarget,
  resolveReviewBypassLanes,
  type ReviewBypassTarget,
} from "../merge/review-bypass-target.js";
import { isAuditedOperatorBypass } from "../merge/pre-merge-approval.js";
import { isGateApprovalVerdict, resolveRequiredPostMergeGateIds } from "../merge/confirmed-merge-reconciliation.js";
import { resolveRequiredPreMergeStepIds } from "../merge/required-pre-merge-steps.js";
import { buildAutoPauseClearPatch } from "./manual-retry-reset.js";
import { classifyStrandedGateRetry } from "./stranded-gate-retry.js";

/** What a refused Retry would have destroyed, and the decision the operator must make instead. */
export interface ApprovalDestroyingRetry {
  /** The gate whose approving evidence this Retry discards. */
  destroyedApproval: { workflowStepId: string; workflowStepName: string };
  /** The gate the operator waiver already offers — the remedy the refusal names. */
  waiver: ReviewBypassTarget;
  /** Operator-facing sentence: names the waiver, never offers Retry as the fix. */
  sentence: string;
}

/** Approval evidence for a content gate: an audited operator waiver, or a pass carrying an approving verdict. */
function isApprovingEvidence(row: WorkflowStepResult): boolean {
  return isAuditedOperatorBypass(row)
    || (row.status === "passed" && isGateApprovalVerdict(row.verdict));
}

/** The latest non-superseded row a gate holds, in append order. */
function latestRowFor(rows: readonly WorkflowStepResult[], workflowStepId: string): WorkflowStepResult | undefined {
  return rows.filter((row) => row.workflowStepId === workflowStepId && row.supersededAt == null).at(-1);
}

export type ApprovalDestroyingRetryClassification =
  | { kind: "approval-destroying"; refusal: ApprovalDestroyingRetry }
  | { kind: "not-approval-destroying" };

/*
The waiver half of the answer, shared by the classifier and its tests: the waiver the door already
offers, but only when this card's Retry cannot re-run the gate it names. `phase: "post-merge"` is
never re-runnable from a review lane — a post-merge report is produced at the merge, and the merge is
the step that gate is refusing. A pre-merge target is re-runnable exactly when its node sits in the
column the restart replays.
*/
function waiverBeyondThisRetry(
  task: Task,
  ir: WorkflowIr,
  requiredPreMergeStepIds: ReadonlySet<string>,
): ReviewBypassTarget | undefined {
  const lanes = resolveReviewBypassLanes(ir);
  if (!lanes.includes(task.column)) return undefined;
  const waiver = deriveReviewBypassTarget(
    task,
    requiredPreMergeStepIds,
    new Set(lanes),
    new Set(resolveRequiredPostMergeGateIds(task, ir)),
  );
  if (!waiver) return undefined;
  if (waiver.phase === "post-merge") {
    /*
    An ABSENT post-merge gate is still dispatchable: the graph reaches it on the next pass and the FN-9243 /
    RUFU-276 re-seed lane re-seeds it in place, so Retry can genuinely fix that card and the waiver offer is
    only the fallback RUFU-408 added. A gate that already reported a `skipped` carrier refusing the door is
    the one that tried and refused: re-running the review around it cannot produce the report, it can only
    delete the approval. That is the RUFU-474 and SANE-482 shape, so only that half refuses.
    */
    return waiver.kind === "verdictless-skipped" ? waiver : undefined;
  }
  const waiverNode = ir.nodes.find((node) => node.id === waiver.workflowStepId);
  // An undeclared gate has no node for the restarted column to replay, so the restart leaves it standing.
  if (!waiverNode) return waiver;
  return waiverNode.column === task.column ? undefined : waiver;
}

/**
 * The single classifier every Retry surface asks. Returns the refusal only when the card sits in a
 * review lane, its remaining remedy is an operator waiver this Retry cannot re-run, AND the Retry's
 * own write would discard a required pre-merge approval belonging to this column.
 */
export function classifyApprovalDestroyingRetry(input: {
  task: Task;
  ir: WorkflowIr | undefined;
}): ApprovalDestroyingRetryClassification {
  const { task, ir } = input;
  if (!ir) return { kind: "not-approval-destroying" };

  const requiredPreMergeStepIds = resolveRequiredPreMergeStepIds(ir, task.enabledWorkflowSteps, task);
  if (requiredPreMergeStepIds.size === 0) return { kind: "not-approval-destroying" };

  const waiver = waiverBeyondThisRetry(task, ir, requiredPreMergeStepIds);
  if (!waiver) return { kind: "not-approval-destroying" };

  const rows = task.workflowStepResults ?? [];
  const columnNodeIds = new Set(ir.nodes.filter((node) => node.column === task.column).map((node) => node.id));
  for (const workflowStepId of requiredPreMergeStepIds) {
    if (!columnNodeIds.has(workflowStepId)) continue;
    const latest = latestRowFor(rows, workflowStepId);
    if (!latest || !isApprovingEvidence(latest)) continue;
    const workflowStepName = latest.workflowStepName || workflowStepId;
    const waiverLabel = waiver.phase === "post-merge"
      ? `the post-merge gate \`${waiver.workflowStepId}\``
      : `the gate \`${waiver.workflowStepId}\``;
    return {
      kind: "approval-destroying",
      refusal: {
        destroyedApproval: { workflowStepId, workflowStepName },
        waiver,
        sentence:
          `Retry is refused here: \`${workflowStepName}\` already approved this work, and Retry cannot re-run ` +
          `${waiverLabel} — which is what the merge door is still waiting on. Retrying would delete that approval ` +
          `and leave the blocker standing. The decision that clears this card is an operator waiver on ` +
          `${waiverLabel} (bypass with an audited reason), which keeps the approval.`,
      },
    };
  }
  return { kind: "not-approval-destroying" };
}

/** Convenience for surfaces that only need the refusal. */
export function findApprovalDestroyingRetry(input: {
  task: Task;
  ir: WorkflowIr | undefined;
}): ApprovalDestroyingRetry | undefined {
  const classification = classifyApprovalDestroyingRetry(input);
  return classification.kind === "approval-destroying" ? classification.refusal : undefined;
}

/*
FNXC:ReviewEvidenceRetry 2026-12-12-18:20 (RUFU-979, measured on RUFU-379 at 2026-11-12T08:33:53Z):

RETRY MAY NOT DESTROY REQUIRED PRE-MERGE APPROVAL EVIDENCE. RUFU-599 closed the waiver-shaped half of
this class (a card whose remaining remedy is an operator waiver Retry cannot re-run). This is the
EVIDENCE-BEARING half the reporter measured on RUFU-379: a review-lane card whose required pre-merge
gates already approved, `status: "failed"`, `pausedReason: "in-review-stall-deadlock"`, an error naming
merge-retry exhaustion, and no waiver offered because no gate is refusing (`deriveReviewBypassTarget`
answers `no-refusing-gate`, so `classifyApprovalDestroyingRetry` says `not-approval-destroying`).
Every surface then fell through to its ordinary rebound: a review-to-hold crossing whose reopen hook
(`applyReopenFieldClears`) wipes `workflowStepResults` whole. The read-back after one `fn_task_retry`:
0 gate rows (both APPROVE rows gone), 11 steps flipped to `pending`, `column = todo`, `branch = NULL`,
`worktree = NULL` — and the next owner (the merge door's `resolveRequiredPreMergeStepIds`, the FN-7720
bypass selector, every park-clear sweep) reasons about a field that no longer exists.

The classification is the SIBLING of `classifyApprovalDestroyingRetry` and reuses its private approval
predicates (`isApprovingEvidence`, `latestRowFor`) rather than hand-copying them: a bare
`status === "passed"` scan is not proof of approval, and a second copy of the predicate is the drift
RUFU-432 had to delete. Surfaces ask this classifier AFTER the waiver classifier, so a card that
could answer both keeps the RUFU-599 sentence (its contract is unchanged).

The answer is one of two, never a move:
- `review-evidence-in-place` — the park is liftable (not paused, or an engine-authored reason inside
  `buildAutoPauseClearPatch`'s allow-list): clear the failure state IN PLACE. This is the shape
  RUFU-463 verified (column stays in-review after retry).
- `review-evidence-held` — the park is an operator hold or a pause the engine may not lift: refuse with
  the fixed code `review-evidence-park-held` and name the TWO surviving authorities verbatim — a fresh
  code review over the branch content, or the audited `fn_task_bypass_review` lever (FN-7720, permission
  category `review_gate_bypass`). It never offers Retry as the fix: reporting success on a card whose
  pause survives the write is the RUFU-562 shape.

Liftability is derived from `buildAutoPauseClearPatch`'s OWN answer (empty patch = not liftable), never
from a re-enumerated reason list: the allow-list grows (RUFU-562, RUFU-588, RUFU-1294 each added an
entry) and a copied list would silently diverge from the very builder the surface spreads.

Lane disjointness is enforced here, not by surface ordering: a card `classifyStrandedGateRetry` claims
(stranded-gate) is NEVER `review-evidence-*`, and vice versa — the stranded classifier's review arm
requires status-NULL and ZERO-row gates, which can never carry approving evidence, and the explicit
stranded check below makes the disjointness hold even for a card that carries BOTH an unrun gate and an
approving row.

Like its sibling, the predicate is pure, node-free and I/O-free: it can only REFUSE or license an
in-place clear; it performs neither.
*/

/** The fixed refusal code the held answer carries. Surfaces return/throw this, never prose of their own. */
export const REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE = "review-evidence-park-held";

/** A required pre-merge gate whose approving evidence this classification preserved. */
export interface ReviewEvidenceRetryPreservedApproval {
  workflowStepId: string;
  workflowStepName: string;
}

/** The held refusal: one fixed code, the preserved approvals, and the sentence naming both remedies. */
export interface ReviewEvidenceRetryHeld {
  code: typeof REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE;
  /** The approvals the retry must not destroy — named on the card and in the response. */
  preservedApprovals: ReviewEvidenceRetryPreservedApproval[];
  /** Operator-facing sentence: names BOTH surviving authorities, never offers Retry as the fix. */
  sentence: string;
}

export type ReviewEvidenceRetryClassification =
  | { kind: "review-evidence-in-place"; preservedApprovals: ReviewEvidenceRetryPreservedApproval[] }
  | { kind: "review-evidence-held"; refusal: ReviewEvidenceRetryHeld }
  | { kind: "not-review-evidence" };

/**
 * The evidence-bearing sibling classification every Retry surface asks after the waiver classifier.
 * Returns `review-evidence-in-place` when a review-lane card holds approving required-gate evidence and
 * its park is liftable, `review-evidence-held` with the fixed refusal code when it is not, and
 * `not-review-evidence` for every other card (so today's behavior is unchanged everywhere else).
 */
export function classifyReviewEvidenceRetry(input: {
  task: Task;
  ir: WorkflowIr | undefined;
}): ReviewEvidenceRetryClassification {
  const { task, ir } = input;
  if (!ir) return { kind: "not-review-evidence" };

  /*
  Review lanes are resolved from the IR's traits via the store's own bypass-lane rule, never the
  `"in-review"` literal: a renamed board is the same lifecycle role.
  */
  const lanes = resolveReviewBypassLanes(ir);
  if (!lanes.includes(task.column)) return { kind: "not-review-evidence" };

  /*
  The stranded-gate lane owns its own retry arm (and RUFU-402's zero-row review arm claims status-NULL
  cards); disjointness is stated here so no surface ordering can make one card answer both.
  */
  if (classifyStrandedGateRetry({ task, ir }).kind === "stranded-gate") return { kind: "not-review-evidence" };

  const requiredPreMergeStepIds = resolveRequiredPreMergeStepIds(ir, task.enabledWorkflowSteps, task);
  if (requiredPreMergeStepIds.size === 0) return { kind: "not-review-evidence" };

  const rows = task.workflowStepResults ?? [];
  const preservedApprovals: ReviewEvidenceRetryPreservedApproval[] = [];
  for (const workflowStepId of requiredPreMergeStepIds) {
    const latest = latestRowFor(rows, workflowStepId);
    if (!latest || !isApprovingEvidence(latest)) continue;
    preservedApprovals.push({ workflowStepId, workflowStepName: latest.workflowStepName || workflowStepId });
  }
  if (preservedApprovals.length === 0) return { kind: "not-review-evidence" };

  /*
  Liftability, derived from `buildAutoPauseClearPatch`'s OWN answer: an empty patch means the park is
  an operator hold, an operator-closure disposition, or a reason outside the engine allow-list — none
  of which this retry may lift. A card that is not paused at all gets an empty patch too, so the
  `paused !== true` leg short-circuits the held branch for the common liftable case.
  */
  const liftable = task.paused !== true || Object.keys(buildAutoPauseClearPatch(task)).length > 0;
  if (!liftable) {
    const labels = preservedApprovals
      .map((approval) => `\`${approval.workflowStepName}\``)
      .join(", ");
    return {
      kind: "review-evidence-held",
      refusal: {
        code: REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE,
        preservedApprovals,
        sentence:
          `Retry is refused here: ${labels} already approved this work, and the hold on this card is one the ` +
          `engine may not lift (an operator hold or a pause outside the retry allow-list). Two authorities ` +
          `remain: a fresh code review over the branch content, or the audited review-gate bypass ` +
          `(\`fn_task_bypass_review\`, permission category \`review_gate_bypass\`). Retry is not one of them, ` +
          `and it would destroy the approvals it was pressed against without clearing the hold.`,
      },
    };
  }

  return { kind: "review-evidence-in-place", preservedApprovals };
}
