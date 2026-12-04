/**
 * FNXC:CodeOrganization 2026-08-03-18:30:
 * reopenLastStepForRevision peeled from TaskExecutor (U4).
 *
 * FNXC:WorkflowStepReopenAuthority 2026-08-23-08:51:
 * FN-180 requires the workflow-resolved replay policy to be the only authority after a review
 * rejection. Step-title heuristics created a second authority that could make a confirmed merge's
 * checklist stale. A permitted replay targets exactly the last actionable completed step; workflows
 * that must preserve remediation steps select the `none` policy before reaching this helper.
 *
 * FNXC:WorkflowStepReopenAuthority 2026-08-28-15:11:
 * A completed step is immutable execution history. The single replay authority appends a new pending
 * occurrence instead of rewriting the completed occurrence, while existing pending work prevents
 * duplicate growth.
 *
 * FNXC:ReviewRemediationBudget 2026-09-08-01:02:
 * When failed-review recovery supplies accounting, the trailing replay is published through the
 * project-scoped remediation fence. The replay, ledger reopen marker, keyed attempt, and aggregate
 * increment are indivisible; an exhausted, superseded, or duplicate request changes none of them.
 */
import {
  ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
  buildStepLedgerReopenLog,
  type RunMutationContext,
  type Task,
  type TaskStep,
  type TaskStore,
} from "@fusion/core";
import {
  countOptionalStepRevisionAttempts,
  hasReviewRemediationAttemptForEpisode,
  optionalStepRevisionLogOutcome,
  reviewRemediationEpisodeIdentity,
} from "./optional-step-revision.js";
import { reviewInputSignature } from "./request-pre-merge-optional-step-fix.js";

export type TrailingReplayAccounting = {
  revisionKey: string;
  stepName: string;
  status: string;
  maxRevisions: number | "unbounded";
  expectedWorkflowStepId: string;
  /** Legacy content-review signature retained for adapter compatibility. */
  expectedReviewSignature?: string;
  expectedReviewEpisodeIdentity?: string;
  expectedColumn?: string;
  expectedStatus?: Task["status"];
  runContext?: RunMutationContext;
};

/**
 * Durable card-facing sentence naming a refused trailing replay at the review-revision ceiling.
 *
 * FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
 * Exported so the audit and tests can recognise the refusal without re-deriving the sentence. It is a
 * plain History line: it is NOT a `STEP_LEDGER_REOPEN_MARKER_PREFIX` marker, because a refused append is
 * not an admitted implementation re-entry and must not unseal a completed ledger.
 */
export const STEP_REPLAY_CEILING_MARKER = "Step replay ceiling reached";

export type TrailingReplayAccountingOutcome =
  | { kind: "appended"; replay: { index: number; name: string; indexes: number[] } }
  | { kind: "already-committed" }
  | { kind: "budget-exhausted" | "superseded" | "duplicate-no-new-work" | "unavailable" };

export async function reopenLastStepForRevision(
  store: TaskStore,
  taskId: string,
  _task: Task,
): Promise<{ index: number; name: string; indexes: number[] } | null>;
export async function reopenLastStepForRevision(
  store: TaskStore,
  taskId: string,
  _task: Task,
  accounting: TrailingReplayAccounting,
): Promise<TrailingReplayAccountingOutcome>;
export async function reopenLastStepForRevision(
  store: TaskStore,
  taskId: string,
  _task: Task,
  accounting?: TrailingReplayAccounting,
): Promise<{ index: number; name: string; indexes: number[] } | null | TrailingReplayAccountingOutcome> {
  let replay: { index: number; name: string; indexes: number[] } | null = null;
  let refusal: TrailingReplayAccountingOutcome["kind"] = "duplicate-no-new-work";
  const initialExpected = accounting
    ? (_task.workflowStepResults ?? []).find((result) =>
        result.workflowStepId === accounting.expectedWorkflowStepId && result.status === "failed",
      )
    : undefined;
  const expectedEpisodeIdentity = accounting?.expectedReviewEpisodeIdentity
    ?? (initialExpected ? reviewRemediationEpisodeIdentity(initialExpected) : undefined);
  const expectedColumn = accounting?.expectedColumn ?? _task.column;
  const expectedStatus = accounting?.expectedStatus ?? _task.status;
  const effectiveMaxRevisions = accounting?.maxRevisions === "unbounded"
    ? ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS
    : accounting
      ? Math.min(accounting.maxRevisions, ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS)
      : undefined;

  const mutate = (current: Task) => {
    if (accounting) {
      const expected = (current.workflowStepResults ?? []).find((result) =>
        result.workflowStepId === accounting.expectedWorkflowStepId && result.status === "failed",
      );
      const legacySignatureMatches = accounting.expectedReviewSignature === undefined
        || (expected !== undefined && (reviewInputSignature(expected) ?? "") === accounting.expectedReviewSignature);
      if (current.deletedAt || current.paused || current.userPaused || current.autoMerge === false
        || current.column !== expectedColumn || current.status !== expectedStatus
        || !expectedEpisodeIdentity || !expected
        || reviewRemediationEpisodeIdentity(expected) !== expectedEpisodeIdentity
        || !legacySignatureMatches) {
        refusal = "superseded";
        return null;
      }
    }

    const steps = current.steps ?? [];
    if (steps.length === 0 || steps.every((step) => step.status === "pending")) {
      return accounting ? null : { currentStep: 0 };
    }
    if (steps.some((step) => step.status === "pending")) {
      if (accounting && expectedEpisodeIdentity && hasReviewRemediationAttemptForEpisode(current, expectedEpisodeIdentity)) {
        refusal = "already-committed";
      }
      return null;
    }
    if (accounting) {
      const attempts = countOptionalStepRevisionAttempts(current, accounting.revisionKey, accounting.stepName);
      if (effectiveMaxRevisions !== undefined && attempts >= effectiveMaxRevisions) {
        refusal = "budget-exhausted";
        return null;
      }
    }

    const trailing = steps.at(-1)!;
    const index = steps.length;
    /*
    FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
    Count the rows already sharing the trailing name BEFORE appending, so the new row can say which
    occurrence it is. The count deliberately includes legacy UNMARKED copies: a card whose earlier copies
    predate the provenance field must not get another unbounded row, and the ceiling has to measure the
    list the operator actually sees, not only the subset this build can attribute.
    */
    const priorSameName = steps.filter((step) => step.name === trailing.name).length;
    const replaysSoFar = Math.max(0, priorSameName - 1);
    if (!accounting && replaysSoFar >= ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS) {
      /*
      FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
      This is the arm `send-task-back-for-fix.ts` reaches when it carries NO replay accounting, i.e. the arm
      that historically performed no attempt count and no ceiling check at all — the only arm that can
      explain RUFU-180's 10 appends over an 8-replay ceiling. It now honours the same
      `ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS` bound the accounted arm applies.

      The refusal is a refusal to grow the LIST, not to remediate: the bounce keeps running (the caller
      clears `error`/`status` and schedules the rerun exactly as it does when pending work already blocks an
      append), and the reason is written durably on the card instead of being swallowed. The sentence is
      stable while the premise is stable, so the exact-match guard below keeps a repeatedly-bouncing card
      from re-announcing one refusal per pass.
      */
      const refusalAction = `${STEP_REPLAY_CEILING_MARKER} — "${trailing.name}" already holds ${replaysSoFar} replay occurrence(s) (limit ${ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS}); no further step row was appended`;
      if ((current.log ?? []).some((entry) => entry.action === refusalAction)) {
        return null;
      }
      return { log: [...(current.log ?? []), { timestamp: new Date().toISOString(), action: refusalAction }] };
    }
    replay = { index, name: trailing.name, indexes: [index] };
    const attemptCount = accounting
      ? countOptionalStepRevisionAttempts(current, accounting.revisionKey, accounting.stepName)
      : 0;
    const attemptEntry = accounting ? {
      timestamp: new Date().toISOString(),
      action: `Auto-reviving in-review task with failed pre-merge workflow step (attempt ${attemptCount + 1}/${effectiveMaxRevisions})`,
      outcome: optionalStepRevisionLogOutcome(
        `Step: ${accounting.stepName}\nStatus: ${accounting.status}`,
        accounting.revisionKey,
        expectedEpisodeIdentity,
      ),
      ...(accounting.runContext ? { runContext: accounting.runContext } : {}),
    } : undefined;
    const logWithAttempt = [...(current.log ?? []), ...(attemptEntry ? [attemptEntry] : [])];
    const log = buildStepLedgerReopenLog(
      logWithAttempt,
      `trailing replay step ${index} (${trailing.name}) appended after completion`,
    );
    /*
    FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
    The appended row carries provenance instead of being an unmarked copy, and it INHERITS the replayed
    row's `dependsOn` verbatim — the new row depends on the same steps the original did, so no index is
    renumbered and the `(depends:)` coordinate system RUFU-545 owns stays untouched.
    */
    const replayRow: TaskStep = {
      name: trailing.name,
      status: "pending" as const,
      ...(trailing.dependsOn ? { dependsOn: [...trailing.dependsOn] } : {}),
      replay: {
        occurrence: priorSameName + 1,
        sourceIndex: index - 1,
        appendedAt: new Date().toISOString(),
        authority: "review-replay" as const,
      },
    };
    return {
      steps: [...steps, replayRow],
      currentStep: index,
      ...(attemptEntry || log ? { log: log ?? logWithAttempt } : {}),
      ...(accounting ? { postReviewFixCount: (current.postReviewFixCount ?? 0) + 1 } : {}),
    };
  };

  if (accounting) {
    const publish = store.publishReviewRemediationFenced?.bind(store);
    if (!publish) return { kind: "unavailable" };
    const outcome = await publish(taskId, mutate);
    if (!outcome.applied || !replay) {
      return { kind: !outcome.applied && "reason" in outcome && outcome.reason === "unavailable" ? "unavailable" : refusal };
    }
    return { kind: "appended", replay };
  }

  const published = await store.updateTaskAtomic(taskId, mutate);
  if (replay && !appendedReplayRowLanded(published, replay)) {
    /*
    FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625, review F-2):
    The guard in `updateTaskUnlockedImpl` DROPS a `steps` field it refuses instead of throwing, so a
    resolved `updateTaskAtomic` is not proof that the append was accepted — and the arm that gets refused is
    exactly a card whose trailing row carries a name the shared predicate rejects (a remnant `2)`), i.e. the
    drifted population this card promises keeps working. Reporting the appended index for a row that does not
    exist sends the caller off to `updateStep` a range that throws `Step N out of range`, and the fenced
    accounted arm would go on to hand off a remediation whose step list never changed. Both arms now say the
    append did not land: the unaccounted caller already ignores the value, and the accounted caller maps
    `unavailable` to its own refusal without re-deriving the reason.
    */
    return accounting ? { kind: "unavailable" } : null;
  }
  return replay;
}

/**
 * Whether the row the append asked for is present in the list the store handed back.
 *
 * A store whose reply carries no `steps` array disproves nothing, so the append stands on that reply —
 * the check exists to catch a refusal the persist seam reported by dropping the field, not to audit a
 * store that returns nothing.
 */
function appendedReplayRowLanded(
  published: unknown,
  replay: { index: number; name: string },
): boolean {
  const steps = (published as { steps?: unknown } | null | undefined)?.steps;
  if (!Array.isArray(steps)) return true;
  return (steps[replay.index] as { name?: unknown } | undefined)?.name === replay.name;
}
