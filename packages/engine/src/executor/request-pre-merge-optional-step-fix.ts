/**
 * FNXC:CodeOrganization 2026-08-03-12:20:
 * requestPreMergeOptionalStepFix peeled from TaskExecutor (U4).
 *
 * FNXC:WorkflowOptionalStepFix 2026-09-13-04:34:
 * Inline graph optional-step remediation consumes `postReviewFixCount` before calling `sendTaskBackForFix`, matching self-healing's budget-first ordering. Every persistent optional-step REVISE loop is bounded by the resolved budget; `"unbounded"` removes only a lower configurable limit and never bypasses the shared absolute safety cap.
 *
 * FNXC:PlanReviewReplan 2026-09-13-04:34:
 * Plan Review combines its workflow/node budget, `planReviewReplanCap`, and the shared absolute cap by choosing the lowest value. Exhaustion parks visibly before another planner or reviewer dispatch; other review gates use the same finite backstop and remain parked in review.
 *
 * FNXC:ReviewRemediationBudget 2026-09-08-02:13:
 * Live deterministic Verification uses the same advisory-locked work-and-charge publication as Code Review. Resolving its keyed budget before calling the named-remediation producer prevents the legacy no-claim appender path from publishing executable work without an attempt entry and aggregate increment.
 *
 * FNXC:WorkflowRevisionBudget 2026-06-30-22:04:
 * Plan Review and Code Review caps are independent policy budgets, so attempts are counted by workflow step key instead of the legacy aggregate `postReviewFixCount`. The aggregate still increments for existing dashboard summaries, but it must not let a Plan Review replan consume a Code Review remediation slot.
 *
 * FNXC:WorkflowRemediation 2026-07-03-20:10:
 * Pre-merge optional-step / Plan Review failure handoff: missing required artifacts
 * recover in place; Plan Review REVISE drives triage replan with revision budget + hard cap;
 * other REVISE verdicts bounce via sendTaskBackForFix.
 *
 * FNXC:PlanReviewReplan 2026-07-05-17:32:
 * FN-7561: malformed advisory_failure without REVISE must never replan.
 *
 * FNXC:PlanReviewReplan 2026-07-15-12:00:
 * FN-7977: provider/model/transport failures without REVISE stay in place.
 *
 * FNXC:RemediationVisibility 2026-07-26-19:20:
 * Unscheduled remediation (zero budget, non-REVISE hard fail) must log loudly, never silently park.
 *
 * FNXC:RemediationVisibility 2026-08-28-12:16:
 * A blocking result that cannot become remediation must also explain the refusal on the card, including the gate identity, concrete budget or scope state, and the operator's retry or privileged-bypass remedies. Engine-only warnings are not visible where operators diagnose a frozen review.
 */
import type { Task, TaskStore, WorkflowReviewFinding, WorkflowStepResult as CoreWorkflowStepResult } from "@fusion/core";
import {
  DEFAULT_MAX_POST_REVIEW_FIXES,
  DEFAULT_PLAN_REVIEW_REPLAN_CAP,
  hasPendingReviewRemediationWork,
  hasPreMergeRemediationAutoMergeHold,
  PLAN_REVIEW_GROUP_ID,
  resolveOptionalReviewRevisionBudget,
  resolveOptionalStepRevisionBudget,
  resolveStepReopenPolicy,
  isReportingOnlyOptionalGroup,
  resolveWorkflowIrForTask,
} from "@fusion/core";
import { mergeEffectiveSettings } from "../project/effective-settings.js";
import { hasExhaustedNoVerdictRecovery, isUnavailablePlanLockResult } from "../merge/pre-merge-gate-reseed.js";
import { moveTaskToReplanColumn, resolveReplanTargetColumn } from "../execution/replan-target.js";
import { isNonPlanDefectPlanReviewFailure } from "../errors/transient-error-detector.js";
import { parseRequiredArtifactMissingValue } from "../execution/required-workflow-artifacts.js";
import {
  countOptionalStepRevisionAttempts,
  optionalStepRevisionKey,
  optionalStepRevisionLogOutcome,
} from "./optional-step-revision.js";
import {
  countPlanReviewRevisionAttempts,
  formatPlanReviewRevisionFeedback,
  isPlanReviewRoundUnbilled,
} from "../plan-review-feedback-history.js";
import { executorLog } from "../logger.js";
/*
FNXC:ReviewRemediationDiagnosticDelivery 2026-12-18-19:05 (RUFU-902):
The witness write used to end in `.catch(() => undefined)`, which turned a failed store write into
the only explanation of a silent decline vanishing with no trace anywhere — the exact failure mode
that re-made the class silent. The bounded delivery ladder (one attempt, one retry, then a
`task:review-remediation-decline-undiagnosed` row plus an error log) replaces the swallow; the
helper never throws, so the wrapper's boolean return is untouched.
*/
import { deliverRemediationDiagnostic } from "./review-remediation-diagnostic-delivery.js";
import type { EngineRunContext } from "../util/run-audit.js";
import {
  deriveWorkspaceReviewRemediation,
  hasDurableRepeatedWorkspaceReview,
} from "./workspace-review-remediation.js";
/* Both sides of this cycle export hoisted function declarations, so the deferred calls are safe. */
import { reassertRemediationAttempt } from "./claim-review-remediation-attempt.js";
import { ClaimSupersededError, fenceStoreForClaim } from "./fence-store-for-claim.js";
import type { ReviewRemediationAttemptDescriptor } from "./recover-failed-pre-merge-step.js";
import { routeReviewConvergenceLadder } from "./review-convergence-ladder.js";
import { appendReviewRemediationOutcomeNarrates } from "./review-remediation-refusal-text.js";
import type {
  AppendReviewRemediationOptions,
  AppendReviewRemediationOutcome,
} from "./append-review-remediation-steps.js";
import { resolveReviewRemediationGate } from "./review-remediation-gate.js";
import { resolveRemediationCheckout } from "./resolve-remediation-checkout.js";
import { isDefiniteEmptyCodeReviewRevise } from "./review-empty-content-close.js";

function normalizeConvergenceText(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/*
FNXC:ReviewRemediation 2026-08-31-08:24:
The field separator MUST NOT be NUL. This signature was in-memory-only when it was written, so
`\u0000` was a sound "cannot occur in the content" choice. FN-267 then PERSISTED it as
`remediationAttemptSignature` on the step result -- and PostgreSQL rejects NUL in text/jsonb with
SQLSTATE 22P05 (`unsupported Unicode escape sequence`). Every remediation claim write therefore
THREW against a real database while passing every mock-store test, because a JS string carries
`\u0000` happily.

Measured on FN-270/FN-273: from the moment the claim protocol landed, a Code Review REVISE could
never be claimed, so no fix steps were ever produced and the cards sat blocked overnight with an
empty timeline. Reproduced against real PostgreSQL in
`review-remediation-claim.pg.test.ts`; no mock-store test can observe this.

UNIT SEPARATOR (U+001F) keeps the original property -- it cannot appear in a file path, a verdict,
a fingerprint, or normalized reviewer prose -- and is storable. No migration is needed precisely
because the broken write never persisted a single signature.
*/
const SIGNATURE_FIELD_SEPARATOR = "\u001F";

/*
FNXC:RepositoryScope 2026-08-21-02:17:
R10 convergence is keyed by the actual review input: review node, repository, confirmed scope generation, exact diff fingerprint, blocking verdict, and normalized findings. Reviewer prose is presentation only; it may change without a new defect or remain unchanged after the underlying diff changes.
*/
export function reviewInputSignature(result: CoreWorkflowStepResult): string | undefined {
  const singularFindings = (result.findings ?? [])
    .map((finding) => `${normalizeConvergenceText(finding.filePath)}:${finding.line ?? ""}:${normalizeConvergenceText(finding.body)}`)
    .sort()
    .join("|");
  const sep = SIGNATURE_FIELD_SEPARATOR;
  if (result.reviewInputFingerprint && result.verdict === "REVISE") {
    return `${result.workflowStepId}${sep}${result.reviewInputFingerprint}${sep}${result.verdict}${sep}${singularFindings}`;
  }
  const blocking = (result.repositoryReviewOutcomes ?? [])
    .filter((outcome) => outcome.status === "REVIEWED" && (outcome.verdict === "REVISE" || outcome.verdict === "RETHINK"))
    .map((outcome) => {
      /*
      FNXC:WorkspaceReviewConvergence 2026-08-27-12:05:
      FN-201 makes workspace findings non-empty. Identifier-based signatures would let a model-assigned
      ID change defeat the repeat-unchanged hold and turn bounded remediation into an unbounded loop.
      */
      const findings = (outcome.findings ?? [])
        .map((finding) => `${normalizeConvergenceText(finding.filePath)}:${finding.line ?? ""}:${normalizeConvergenceText(finding.body)}`)
        .sort()
        .join("|");
      return `${outcome.repository}${sep}${outcome.fingerprint ?? ""}${sep}${outcome.verdict}${sep}${findings}`;
    })
    .sort();
  if (blocking.length === 0) return undefined;
  const scopeRevision = result.repositoryScopeRevision === undefined
    ? ""
    : `${sep}${result.repositoryScopeRevision}`;
  return `${result.workflowStepId}${scopeRevision}${sep}${blocking.join("\u001E")}`;
}

export function hasRepeatedUnchangedReview(task: Task, info: RequestPreMergeOptionalStepFixInfo): boolean {
  const revisionKey = info.nodeId ?? info.stepName;
  if (!revisionKey) return false;
  const current = (task.workflowStepResults ?? []).find((result) =>
    (result.workflowStepId === info.nodeId || result.workflowStepName === info.stepName)
    && result.verdict === "REVISE",
  );
  if (!current) return false;
  const currentSignature = reviewInputSignature(current);
  if (!currentSignature) return false;
  const previous = current.priorAttempts?.[0];
  return previous?.verdict === "REVISE" && reviewInputSignature(previous) === currentSignature;
}

/** Backward-compatible code-review name retained for existing remediation callers. */
export const hasRepeatedUnchangedCodeReview = hasRepeatedUnchangedReview;

export type RequestPreMergeOptionalStepFixInfo = {
  stepName: string;
  feedback: string;
  phase: CoreWorkflowStepResult["phase"];
  status: CoreWorkflowStepResult["status"];
  verdict?: string;
  /** Raw graph node result when no reviewer verdict was produced. */
  failureValue?: string;
  nodeId?: string;
  reviewKind?: CoreWorkflowStepResult["reviewKind"];
  workflowAction?: string;
  maxRevisions?: unknown;
  /**
   * FNXC:ReviewSeverityGate 2026-08-10-17:33:
   * Structured findings from a review-kind gate, carried so remediation can present them grouped by
   * priority instead of as one undifferentiated prose blob. Absent for prose-only / non-review steps.
   */
  findings?: WorkflowReviewFinding[];
};

export type RequestPreMergeOptionalStepFixDeps = {
  store: TaskStore;
  getRunContextFor: (taskId: string) => EngineRunContext | undefined;
  recoverMissingRequiredArtifacts: (
    task: Task,
    artifactKeys: string[],
    source: { source: "graph-entry" | "workflow-step"; nodeId?: string },
  ) => Promise<void>;
  parkPlanReviewReplanCapExhausted: (
    taskId: string,
    capLabel: string,
    currentCount: number,
    feedback: string,
  ) => Promise<void>;
  clearPausedAborted: (taskId: string) => void;
  readTaskArtifact: (taskId: string, key: string) => Promise<string | undefined>;
  appendReviewRemediationSteps: (
    task: Task,
    info: RequestPreMergeOptionalStepFixInfo,
    options?: AppendReviewRemediationOptions,
  ) => Promise<AppendReviewRemediationOutcome>;
  workflowLifecycleMovesInFlight: Set<string>;
  sendTaskBackForFix: (
    task: Task,
    worktreePath: string,
    failureFeedback: string,
    stepName: string,
    reason: string,
    preserveResumeState: boolean,
    mergeVerificationFailure: boolean,
    retryPresentation?: { attempt: number; max?: number },
    findings?: WorkflowReviewFinding[],
    persistWorktreePath?: boolean,
    stepReopenPolicy?: "reopen-trailing" | "none",
  ) => Promise<void>;
};

/**
 * FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:18 (RUFU-902):
 * The additive out-param a caller can hand to `requestPreMergeOptionalStepFix` to learn WHAT the
 * round returned instead of only its boolean. Measured on the live card RUFU-477: the graph-failure
 * caller held only `remediationProducerInvoked: boolean`, so its park clause asserted "its own
 * task-history line above this one names the exit" on faith and could not distinguish a decline the
 * appender explained from one that vanished. `called` is structurally true (the object only exists
 * once the producer is entered); `scheduled`/`narrated` are filled before every return, and
 * `appenderOutcome` threads the appender's own return through the two call sites that capture it.
 * `narrated` is the witness's honest answer: proxy narration OR an appender outcome whose write
 * path narrates on the card (a narrating appender writes through its OWN deps bag, invisible to
 * the proxy — classifying it here is what stops a explained decline being reported as
 * "declined without explanation"). The RETURN TYPE stays `boolean`: roughly forty call sites read
 * the truthiness, and an object would silently make every caller believe remediation was scheduled.
 */
export type PreMergeRemediationDeclineReport = {
  called: true;
  scheduled: boolean;
  narrated: boolean;
  appenderOutcome?: AppendReviewRemediationOutcome;
};

/**
 * FNXC:LifecycleContainment 2026-08-30-13:36:
 * A claimed run executes against a fenced store, so EVERY durable branch below — not just the
 * hand-off — re-asserts ownership before it writes. Supersession surfaces as a thrown sentinel and
 * is converted here into a silent "nothing scheduled", which is exactly what an overtaken runner
 * owes a newer review round: no log, no move, no convergence, no refusal.
 */
export async function requestPreMergeOptionalStepFix(
  deps: RequestPreMergeOptionalStepFixDeps,
  taskId: string,
  fallbackTask: Task,
  info: RequestPreMergeOptionalStepFixInfo,
  options: { claim?: ReviewRemediationAttemptDescriptor; report?: PreMergeRemediationDeclineReport } = {},
): Promise<boolean> {
  /*
  FNXC:ReviewRemediation 2026-08-31-07:58:
  A `false` from this function means BOTH "declined, correctly" and "could not, unexpectedly", and
  the caller sees only the boolean. Of the 34 refusal exits below, roughly half narrate on the task
  and the rest return in silence -- so a card can stop dead with a blocking review and NOTHING
  written anywhere explaining why. Measured: FN-270 and FN-273 sat blocked for a full night, and
  three separate diagnostic passes were spent deducing which exit had fired, because none of them
  said so.

  Rather than touch 34 sites (the churn that keeps missing the next one -- see the fence above for
  the same lesson), observe whether the call narrated at all. Every honest refusal already writes to
  the task; a `false` with no write is by definition the silent class, and only that class gets this
  line. The message is diagnostic, not a verdict: it reports that remediation was declined without
  explanation, which is the fact an operator needs to know a card is not merely slow.

  Behaviour is unchanged -- this only observes and reports.
  */
  const baseStore = options.claim ? fenceStoreForClaim(deps.store, taskId, options.claim) : deps.store;
  let narrated = false;
  const narrationWitnesses = new Set(["logEntry", "addTaskComment"]);
  const watchedStore = new Proxy(baseStore, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (typeof property !== "string" || !narrationWitnesses.has(property)) return method.bind(target);
      return (...args: unknown[]) => {
        narrated = true;
        return method.apply(target, args);
      };
    },
  }) as typeof baseStore;
  const scopedDeps = { ...deps, store: watchedStore };
  let scheduled = false;
  let superseded = false;
  try {
    scheduled = await requestPreMergeOptionalStepFixInner(scopedDeps, taskId, fallbackTask, info, options);
    return scheduled;
  } catch (err: unknown) {
    if (err instanceof ClaimSupersededError) {
      superseded = true;
      return false;
    }
    throw err;
  } finally {
    /*
    FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:18 (RUFU-902):
    Fill the caller's report before every return. `narrated` folds in the appender's own outcome:
    a decline whose appender returned a narrating kind is NOT the silent class, so a card that
    already received its explanation is never told its producer refused without explanation.
    */
    const appenderExplained = options.report?.appenderOutcome !== undefined
      && appendReviewRemediationOutcomeNarrates(options.report.appenderOutcome);
    if (options.report) {
      options.report.scheduled = scheduled;
      options.report.narrated = narrated || appenderExplained;
    }
    if (!scheduled && !narrated && !superseded && !appenderExplained) {
      const gate = info.nodeId ?? info.stepName;
      const silentDecline = `Pre-merge remediation declined without explanation — no fix steps were produced for '${gate}'`;
      executorLog.warn(`${taskId}: ${silentDecline} (status=${info.status}, verdict=${info.verdict ?? "none"}, findings=${info.findings?.length ?? 0}, claimed=${Boolean(options.claim)})`);
      await deliverRemediationDiagnostic(deps.store, {
        taskId,
        workflowStepId: gate,
        message: silentDecline,
        remedy: `Gate: ${gate}\nReported status: ${info.status}\nReviewer verdict: ${info.verdict ?? "(none)"}\nFindings: ${info.findings?.length ?? 0}\n`
        + "The remediation producer refused this round without recording a reason. That is a defect in the "
        + "producer, not an operator action: a blocking review must never stop a card silently.",
        runContext: deps.getRunContextFor(taskId),
        agentId: "executor",
      });
    }
  }
}

async function requestPreMergeOptionalStepFixInner(
  deps: RequestPreMergeOptionalStepFixDeps,
  taskId: string,
  fallbackTask: Task,
  info: RequestPreMergeOptionalStepFixInfo,
  options: { claim?: ReviewRemediationAttemptDescriptor; report?: PreMergeRemediationDeclineReport } = {},
): Promise<boolean> {
  if (info.phase !== "pre-merge") return false;
  if (info.status !== "advisory_failure" && info.status !== "failed") return false;

  /*
  FNXC:LifecycleContainment 2026-08-30-13:36:
  FN-267: an admission claim taken by a CALLER only fences production if it is re-asserted inside
  this requester, immediately before the real hand-off. The graph-failure backstop wins its claim,
  then awaits this function; without the re-assert a newer review round landing in between would be
  remediated and bounced from the older round's findings. A refused re-assert aborts silently — no
  append, no send-back, no message — and the caller's fenced resolution then refuses too, so the
  overtaken attempt can neither clear nor condemn the newer round.
  */
  const holdsClaim = async (): Promise<boolean> => {
    if (!options.claim) return true;
    const reasserted = await reassertRemediationAttempt(deps.store, taskId, options.claim);
    return reasserted.applied;
  };
  /*
  FNXC:LifecycleContainment 2026-08-30-13:36:
  Validation runs BEFORE the first durable act, not only before the hand-off. A claimed run can
  legitimately reach a refusal or convergence branch instead of an append — an operator hold, the
  empty-content close, or the budget/repeat ladder — and each of those NARRATES on the task or
  routes escalation. A log entry cannot be withdrawn by a later fenced refusal, so a stale runner
  that reached those branches would permanently attribute an old round's outcome to a newer one.
  Each durable class re-validates immediately before acting; a lost claim aborts silently.
  */
  if (!await holdsClaim()) return false;

  const liveTask = await deps.store.getTask(taskId).catch(() => fallbackTask);
  /*
   * FNXC:SharedBranchMemberHold 2026-08-06-00:12:
   * An operator-authored task Off is a durable manual checkpoint, not merely
   * an auto-merge admission preference. Pre-merge remediation must not reopen
   * implementation and thereby bypass that checkpoint before the operator
   * releases or revises the held member.
   *
   * FNXC:SharedBranchMemberHold 2026-08-09-21:41:
   * FN-8910: remediation reopens implementation rather than merging. The
   * merge boundary independently enforces project Off, so this seam fences
   * only an operator-authored task-level Off and records every refusal.
   */
  if (hasPreMergeRemediationAutoMergeHold(liveTask, await deps.store.getSettings())) {
    const reason = "operator-authored task-level auto-merge Off holds pre-merge remediation";
    executorLog.warn(`${taskId}: pre-merge remediation NOT scheduled for step "${info.stepName}" — ${reason}. Card left parked.`);
    await deps.store.logEntry(
      taskId,
      "Pre-merge remediation not scheduled — operator task hold",
      `Step/node: ${info.nodeId ?? info.stepName}\nReason: ${reason}`,
      deps.getRunContextFor(taskId),
    );
    return false;
  }
  const missingArtifactKeys = parseRequiredArtifactMissingValue(info.failureValue);
  if (missingArtifactKeys) {
    await deps.recoverMissingRequiredArtifacts(liveTask, missingArtifactKeys, {
      source: "workflow-step",
      nodeId: info.nodeId,
    });
    return true;
  }
  /*
  FNXC:ReviewRecovery 2026-12-15-18:47:
  RUFU-1487 re-lands the FN-9442 source hunk (upstream commit 7f111ff3fe) that merge 4d7efff3bb
  declined: it kept the FN-9442 test hunks in workflow-graph-optional-step-fix.test.ts but dropped
  the production hunks here and in recover-failed-pre-merge-step.ts. This branch restores the
  deterministic spec-lock park contract — a Plan Review failure whose feedback carries
  PLAN_LOCK_UNAVAILABLE_DIAGNOSTIC (via the shared isUnavailablePlanLockResult predicate in
  merge/pre-merge-gate-reseed.ts, the sibling restoration site) never replans or sends back; it
  parks the card atomically with an operator-corrective error, and a race-lost park resolves
  false with no narration. The wrapper's silent-decline observer learns the `superseded` marker so
  a legitimately refused spec-lock park is not mislabeled an unexplained decline.
  */
  const failedResult = liveTask.workflowStepResults?.find((entry) => entry.workflowStepId === info.nodeId);
  if (isUnavailablePlanLockResult({ output: info.feedback })
    && (!failedResult || failedResult.status !== "failed" || failedResult.verdict !== undefined)) {
    throw new ClaimSupersededError();
  }
  if (info.verdict === undefined && failedResult?.status === "failed" && failedResult.verdict === undefined
    && (isUnavailablePlanLockResult(failedResult) || hasExhaustedNoVerdictRecovery(failedResult))) {
    /* FNXC:ReviewRecovery 2026-10-04-02:24: Parser rejection and exhausted transport retries are not REVISE authority. Keep recovery in its current lane with a visible remedy. */
    const error = `Review recovery stopped at '${info.nodeId ?? info.stepName}': ${failedResult.notes || failedResult.output || "no verdict after bounded recovery"} Correct the review input or provider failure before retrying.`;
    if (liveTask.error !== error) {
      const parked = await deps.store.updateTaskAtomic(taskId, (current) => {
        const result = current.workflowStepResults?.find((entry) => entry.workflowStepId === failedResult.workflowStepId);
        if (current.updatedAt !== liveTask.updatedAt || current.column !== liveTask.column
          || current.paused || current.userPaused || current.deletedAt || current.mergeDetails?.mergeConfirmed
          || !result || result.status !== "failed" || result.verdict !== undefined
          || result.startedAt !== failedResult.startedAt || result.completedAt !== failedResult.completedAt
          || result.output !== failedResult.output || result.notes !== failedResult.notes) return null;
        return { status: "failed", error };
      }, deps.getRunContextFor(taskId));
      if (!parked) throw new ClaimSupersededError();
      await deps.store.logEntry(taskId, error, undefined, deps.getRunContextFor(taskId));
    }
    return false;
  }
  const isPlanReview = info.nodeId === "plan-review" || info.stepName === "Plan Review";
  if (isPlanReview) {
    /*
     * FNXC:PlanReviewReplan 2026-07-05-17:32:
     * FN-7561: a malformed reviewer response arrives as `advisory_failure` with NO parsed verdict. That is an infra/formatting failure (e.g. the reviewer could not locate the spec, or fumbled its trailing JSON), not a plan defect — it must NEVER bounce the task to a triage replan. The graph already excludes malformed advisories from the fix handoff (shouldRequestPreMergeFix); this guard defends the explicit remediation-node path and any future caller so a malformed advisory can never drive the replan loop. A genuine REVISE (verdict === "REVISE", also carried as advisory_failure) still replans below.
     */
    if (info.status === "advisory_failure" && info.verdict !== "REVISE") return false;
    if (info.verdict !== undefined && info.verdict !== "REVISE") return false;
    /*
     * FNXC:PlanReviewReplan 2026-07-15-12:00:
     * FN-7977 / issue #2124: graph traversal is the primary guard, but this
     * compatibility seam also receives explicit remediation edges and future
     * callers. A provider/model/transport failure without a genuine REVISE must
     * be logged and left in its current execution column, never sent to replan.
     */
    if (isNonPlanDefectPlanReviewFailure({
      verdict: info.verdict,
      errorMessage: info.feedback,
      failureValue: info.failureValue,
    })) {
      await deps.store.logEntry(
        taskId,
        "Plan Review provider failure — task kept in place",
        `Plan Review failed without a REVISE verdict due to a provider, model, transport, or abort condition. The task remains in ${liveTask.column}; no automatic replan was scheduled.\n\nDiagnostic:\n${info.feedback}`,
        deps.getRunContextFor(taskId),
      );
      return false;
    }
    /*
     * FNXC:PlanReviewReplan 2026-06-29-00:41:
     * Plan Review is pre-execution spec validation, so a failed/revision result
     * must repair PROMPT.md through triage instead of reopening implementation
     * steps. Triage already advances an approved `needs-replan` task to `todo`,
     * which lets the scheduler continue execution after the planner fixes it.
     */
    const feedback = info.feedback?.trim()
      || "Plan Review failed before execution. Revise the task plan, then continue execution.";
    const settings = await mergeEffectiveSettings(deps.store, liveTask, await deps.store.getSettings());
    const maxRevisions = resolveOptionalReviewRevisionBudget({
      optionalGroupId: info.nodeId ?? "plan-review",
      workflowSettings: settings as Record<string, unknown>,
      nodeMaxRevisions: info.maxRevisions,
      fallbackMaxRevisions: settings.maxPostReviewFixes ?? DEFAULT_MAX_POST_REVIEW_FIXES,
    });
    const budget = resolveOptionalStepRevisionBudget(maxRevisions, settings.maxPostReviewFixes ?? DEFAULT_MAX_POST_REVIEW_FIXES);
    const revisionKey = info.nodeId ?? PLAN_REVIEW_GROUP_ID;
    // FNXC:PlanReviewConvergence 2026-08-04-06:35 (FN-8768): The terminal
    // result is persisted before remediation. Budget from the durable raw
    // same-episode count, not the capped prompt history or cross-episode log.
    const currentEpisodeAttemptCount = countPlanReviewRevisionAttempts(
      liveTask.workflowStepResults,
      { revisionKey },
    );
    const matchingProjection = liveTask.workflowStepResults?.find((result) =>
      result.workflowStepId === revisionKey
      || (revisionKey === PLAN_REVIEW_GROUP_ID && result.workflowStepName === "Plan Review"),
    );
    const hasEpisodeBoundary = matchingProjection?.supersededAt != null
      || matchingProjection?.priorAttempts?.some((attempt) => attempt.supersededAt != null) === true;
    const loggedAttemptCount = countOptionalStepRevisionAttempts(liveTask, revisionKey, info.stepName);
    /*
    FNXC:PlanReviewUnbilledRound 2026-11-30-07:18 (RUFU-954):
    The unbilled verdict is decided ONCE here, from the same durable row the ceiling comparison reads
    (`matchingProjection`, this round's terminal row, persisted before remediation), through the same
    shared predicate the biller applies to the row scalar. Two opinions about "was this round
    charged?" is exactly the defect this card exists to remove, so the seam asks the helper and never
    recomputes, and never reaches into `priorAttempts` by index.
    */
    const planReviewRoundUnbilled = matchingProjection !== undefined
      && isPlanReviewRoundUnbilled(matchingProjection, matchingProjection, false);
    /*
    FNXC:PlanReviewTwoLedgers 2026-11-30-07:18 (RUFU-954):
    The seam composes two ledgers: the persisted row scalar (`currentEpisodeAttemptCount`, advanced by
    the biller) and the History-prose ledger (`loggedAttemptCount`, one `attempt N/` marker per replan
    round). `currentCount` is what the ceiling comparison names in its park sentence, so it must mean
    ROUNDS ALREADY COUNTED, and this round may not enter it unless it was charged. The billed path is
    arithmetically identical to what this line did before (`max(row-1, logged)` = `max(row, logged+1) -
    1`), pinned by every cap case in `workflow-graph-optional-step-fix.test.ts`; the unbilled path
    simply declines the +1, because `loggedAttemptCount + 1` is the shape that bills a round through the
    prose leg while the row scalar stands still - Mission fact Three's "freezing only the durable scalar
    releases zero cards", reproduced inside one expression. A park that counted one fewer round than it
    names is as false as one that counted one more.
    */
    const countedPriorRounds = hasEpisodeBoundary
      ? Math.max(0, currentEpisodeAttemptCount - (planReviewRoundUnbilled ? 0 : 1))
      : Math.max(
          currentEpisodeAttemptCount - (planReviewRoundUnbilled ? 0 : 1),
          loggedAttemptCount,
        );
    const nextCount = countedPriorRounds + 1;
    const currentCount = countedPriorRounds;
    const configuredPlanReplanCap = typeof settings.planReviewReplanCap === "number"
      && Number.isInteger(settings.planReviewReplanCap)
      && settings.planReviewReplanCap >= 0
      ? settings.planReviewReplanCap
      : DEFAULT_PLAN_REVIEW_REPLAN_CAP;
    const effectivePlanReplanCap = budget.unbounded
      ? Math.min(budget.max, configuredPlanReplanCap)
      : budget.max;
    /*
     * RUFU-954 (rule transplanted from STAS-400): a round whose plan artifact is byte-identical to the
     * last comparable Plan Review round bills NOTHING, on either ledger, for at most
     * MAX_UNCHANGED_PLAN_REVIEW_ROUNDS consecutive rounds. `planReviewRoundUnbilled` (computed above,
     * through the shared predicate) is the only source of that verdict; its two effects are the ceiling
     * arithmetic above and the History line below.
     *
     * FNXC:PlanReviewArtifactIdentity 2026-11-30-07:18 (RUFU-954) - what this rule does NOT do:
     * - It does not PARK. The transplanted revision called `deps.parkPlanReviewReplanCapExhausted()` at
     *   this decision point, at a count below the ceiling by construction, so every hit stamped
     *   `awaitingApprovalReason: "plan-review-replan-cap"` and wrote "requested a planning revision N
     *   times without converging (cap 8)" directly above a sentence saying nothing had been billed.
     *   That is the cap-park-without-proof-of-consumption class RUFU-850 owns, and it made this seam a
     *   second author of a reason string this card's contract marks must-stay-untouched. The ceiling
     *   comparison below is the only author of that park, and it fires only when a count it names has
     *   really reached the cap.
     * - It does not write the `attempt N/` marker for an unbilled round. That grammar IS the counter
     *   grammar (`countOptionalStepRevisionAttempts` reads it), exactly as `docs/run-audit.md` records for
     *   `spec-complete-recycled`: "No marker is written for this shape, because the marker grammar is
     *   also the counter grammar." Writing it anyway would leave the prose ledger climbing while the row
     *   scalar stood still, so the card still parked at the same round count and the fix released nothing.
     *   The counter's grammar is NOT weakened to get here - only this one writer changes.
     * - It does not change the planner's round: the `AI spec revision requested` feedback entry, the
     *   `postReviewFixCount` bump, the replan move and the `needs-replan` write all stay as they were.
     *   Only the charge and its marker are withheld.
     *
     * The loop still terminates, by a named bound rather than by this rule: after
     * MAX_UNCHANGED_PLAN_REVIEW_ROUNDS consecutive identical-artifact rounds the exemption lapses, that
     * round bills and writes its marker on both ledgers exactly as before this card, and
     * `currentCount >= effectivePlanReplanCap` parks the card with a true sentence (measured shape on this
     * board: the binding member of the ceiling chain is ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS = 8, not
     * the operator-configurable planReviewReplanCap = 15). Identity absent on either side is unknown, and
     * unknown bills, so an un-instrumented history - which is all eleven frozen cards - keeps billing
     * exactly as today.
     */
    if (currentCount >= effectivePlanReplanCap) {
      const feedbackForPark = info.feedback?.trim()
        || "Plan Review requested another planning revision but the replan budget is exhausted.";
      await deps.parkPlanReviewReplanCapExhausted(
        taskId,
        String(effectivePlanReplanCap),
        currentCount,
        feedbackForPark,
      );
      return true;
    }
    const totalFixCount = (liveTask.postReviewFixCount ?? 0) + 1;
    const budgetLabel = budget.unbounded ? `unbounded (absolute cap ${budget.max})` : String(budget.max);
    await deps.store.updateTask(taskId, { postReviewFixCount: totalFixCount }, deps.getRunContextFor(taskId));
    deps.clearPausedAborted(taskId);
    await deps.store.logEntry(
      taskId,
      "AI spec revision requested",
      formatPlanReviewRevisionFeedback(revisionKey, info.status, feedback),
      deps.getRunContextFor(taskId),
    );
    /*
    FNXC:PlanReviewReplan 2026-07-12-23:20:
    The replan rebound is workflow-aware: workflows without a "triage" column (Coding
    (Ideas)) replan in place in their planner column ("todo") instead of being orphaned
    in an undeclared "triage" column, which the board rendered back in the intake lane.
    */
    const replanColumn = await resolveReplanTargetColumn(deps.store, taskId);
    /*
    FNXC:SpecReviseClaimability 2026-12-15-19:43 (RUFU-1274):
    The pre-move lines below state INTENT, never a completed move. The seam used to write
    `moved to '<replanColumn>'` BEFORE the move ran and ignore what the move achieved
    (K2's measured shape: log claimed "moved to 'triage'", column was still 'todo').
    Both branches now say `replanning in '<replanColumn>'`, and the post-move measurement
    below writes exactly one NAMED line when the card did not actually reach that column.
    */
    if (planReviewRoundUnbilled) {
      /*
      FNXC:PlanReviewTwoLedgers 2026-11-30-07:18 (RUFU-954):
      This line replaces the counted marker for an unbilled round, and its SHAPE is load-bearing:
      `countOptionalStepRevisionAttempts` counts a History entry on either of two legs - an
      `attempt <digits>/` in the action, or the `Workflow revision key:` marker / `step: <name>`
      fallback in the outcome. This action carries no `attempt N/`, and this outcome carries neither
      marker, so the prose ledger sees no round. The counter's grammar is not widened to get that
      property and the counter is not trusted to ignore a line it was written to find; the writer
      simply stops writing it, exactly as `spec-complete-recycled` does for its own shape. What the
      card is told instead is the thing the operator can act on: the round happened, it cost nothing,
      and only the ceiling can park it. `plan-review-unchanged-artifact-charge.test.ts` asserts the
      no-growth property by running the real counter over the recorded lines.
      */
      await deps.store.logEntry(
        taskId,
        liveTask.column === replanColumn
          ? `Plan Review replanned an unchanged plan artifact — task stays in '${replanColumn}' with no revision turn billed`
          : `Plan Review replanned an unchanged plan artifact — replanning in '${replanColumn}' with no revision turn billed`,
        `Plan Review rejected the same plan artifact bytes (${matchingProjection?.planReviewArtifactFingerprint ?? "unknown"}) as the previous round, so this round consumed no revision turn on either ledger. The planner still receives this round, and only the replan ceiling can park the card.\nLatest Plan Review feedback:\n${feedback}`,
        deps.getRunContextFor(taskId),
      );
    } else {
      await deps.store.logEntry(
        taskId,
        liveTask.column === replanColumn
          ? `Plan Review requested a plan revision — task stays in '${replanColumn}' (attempt ${nextCount}/${budgetLabel})`
          : `Plan Review requested a plan revision — replanning in '${replanColumn}' (attempt ${nextCount}/${budgetLabel})`,
        optionalStepRevisionLogOutcome(feedback, revisionKey),
        deps.getRunContextFor(taskId),
      );
    }
    deps.workflowLifecycleMovesInFlight.add(taskId);
    try {
      const replanResult = await moveTaskToReplanColumn(
        deps.store,
        { id: taskId, column: liveTask.column },
        "plan-review-revise-replan",
        replanColumn,
        { workflowMoveSource: "workflow-remediation" },
      );
      if (typeof replanResult === "object" && replanResult.reason === "review-lane-source") {
        return true;
      }
    } finally {
      deps.workflowLifecycleMovesInFlight.delete(taskId);
    }
    /*
    FNXC:SpecReviseClaimability 2026-12-15-19:43 (RUFU-1274):
    K2's measured sub-path. After the move the live row is read, and ONLY when its column is not
    the resolved replanning column, exactly ONE named line states the measured column and the
    refusal class. The line carries neither `attempt <digits>/` nor `Workflow revision key:` —
    the counter grammar is untouched, so a refused move bills the round exactly once (the marker
    line above, written before the move, still advances the ceiling and the absolute cap of 8
    stays reachable) and the extra line cannot charge either ledger. A card that reached the
    column needs no line here: its round ends in planner work, visible on the row itself.
    */
    const measured = await deps.store.getTask(taskId).catch(() => undefined);
    const measuredColumn = measured?.column;
    if (replanColumn === undefined || measuredColumn !== replanColumn) {
      await deps.store.logEntry(
        taskId,
        replanColumn === undefined
          ? `Plan Review spec revision did not reach a planning lane — card remains in '${measuredColumn ?? "unknown"}' (workflow declares no replanning column)`
          : `Plan Review spec revision did not reach planning lane '${replanColumn}' — card remains in '${measuredColumn ?? "unknown"}' (replan move refused)`,
        `The replan move toward '${replanColumn ?? "an unresolved lane"}' did not land; the round was billed by the marker line above and the card stays visible where it stands. A planning claimant or the plan-review ceiling must resolve it.`,
        deps.getRunContextFor(taskId),
      );
    }
    await deps.store.updateTask(taskId, {
      status: "needs-replan",
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      graphResumeRetryCount: 0,
    }, deps.getRunContextFor(taskId));
    return true;
  }

  /*
  FNXC:ReviewEmptyContent 2026-08-28-13:14:
  A definite empty Code Review rejection closes before the review-gated appender and every Code
  Review budget branch. The built-in budget is unbounded, and no revision count can create content;
  return false after the park because no remediation was scheduled. A declined CAS falls through to
  the existing path. The operator hold, artifact, and Plan Review routes intentionally remain first.
  */
  const emptyResult = liveTask.workflowStepResults?.find((result) =>
    result.workflowStepId === info.nodeId && isDefiniteEmptyCodeReviewRevise(result));
  const closeEmptyReviewContent = async (): Promise<boolean> => {
    if (!emptyResult) return false;
    if (!await holdsClaim()) return false;
    const outcome = await routeReviewConvergenceLadder(deps, taskId, {
      kind: "empty-review-input",
      workflowStepId: emptyResult.workflowStepId,
      stepName: emptyResult.workflowStepName || info.stepName,
      feedback: info.feedback,
      findings: emptyResult.findings,
      attempt: 1,
      emptyInputFence: {
        workflowStepId: emptyResult.workflowStepId,
        stepName: emptyResult.workflowStepName || info.stepName,
        expectedStartedAt: emptyResult.startedAt,
        expectedCompletedAt: emptyResult.completedAt,
        expectedVerdict: emptyResult.verdict,
        expectedReviewInputFingerprint: emptyResult.reviewInputFingerprint!,
      },
    });
    return outcome === "empty-content-terminalized";
  };

  /*
   * FNXC:ReviewGatedRemediation 2026-08-23-05:23:
   * Review-gated handoff runs only after the shared operator-hold, artifact, and provider-verdict
   * guards above. A deterministic Verification failure has no reviewer verdict; Code Review still
   * requires a genuine REVISE so transport failures cannot manufacture remediation work.
   *
   * FNXC:ReviewEmptyContent 2026-08-30-13:36:
   * FN-267 moves the empty-diff close BEHIND the producer for the shapes a producer serves. It kept
   * its original position ahead of every Code Review budget branch, so an empty-diff REVISE with no
   * usable findings parked terminally before the deterministic Fix step could ever be written — the
   * exact "a REVISE blocks the card because fix steps were absent" outcome the operator forbids. It
   * stays first for gates with no producer, and becomes the decline fallback for the rest.
   */
  const remediationGate = resolveReviewRemediationGate(info);
  const producesRemediation = remediationGate === "Verification"
    || (remediationGate === "Code Review" && info.verdict === "REVISE");
  if (!producesRemediation && await closeEmptyReviewContent()) return false;

  const workflowIr = await resolveWorkflowIrForTask(deps.store, taskId).catch(() => undefined);
  if (remediationGate === "Verification") {
    const verificationSettings = await mergeEffectiveSettings(deps.store, liveTask, await deps.store.getSettings());
    const maxRevisions = resolveOptionalReviewRevisionBudget({
      optionalGroupId: info.nodeId ?? info.stepName,
      workflowSettings: verificationSettings as Record<string, unknown>,
      nodeMaxRevisions: info.maxRevisions,
      fallbackMaxRevisions: verificationSettings.maxPostReviewFixes ?? DEFAULT_MAX_POST_REVIEW_FIXES,
    });
    const verificationBudget = resolveOptionalStepRevisionBudget(
      maxRevisions,
      verificationSettings.maxPostReviewFixes ?? DEFAULT_MAX_POST_REVIEW_FIXES,
    );
    const revisionKey = optionalStepRevisionKey(info.nodeId, info.stepName);
    if (!await holdsClaim()) return false;
    const remediationOutcome = await deps.appendReviewRemediationSteps(liveTask, info, {
      attemptClaim: {
        revisionKey,
        stepName: info.stepName,
        status: info.status,
        maxRevisions: verificationBudget.max,
        expectedWorkflowStepId: info.nodeId,
        runContext: deps.getRunContextFor(taskId),
      },
    });
    /* FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:18 (RUFU-902): thread the outcome to the caller's report. */
    if (options.report) options.report.appenderOutcome = remediationOutcome;
    if (remediationOutcome === "appended") return true;
    if (remediationOutcome === "budget-exhausted") {
      const current = await deps.store.getTask(taskId);
      const attempts = countOptionalStepRevisionAttempts(current, revisionKey, info.stepName);
      await routeReviewConvergenceLadder(deps, taskId, {
        kind: "budget-exhausted",
        workflowStepId: info.nodeId,
        stepName: info.stepName,
        feedback: info.feedback,
        findings: info.findings,
        attempt: attempts,
        max: verificationBudget.max,
      });
      return false;
    }
    if (await closeEmptyReviewContent()) return false;
    return false;
  }

  if (remediationGate === "Code Review" && info.verdict === "REVISE") {
    /*
    FNXC:ReviewGatedRemediation 2026-08-28-16:10:
    Unbounded waves still require changed evidence: singular review uses its review-input fingerprint,
    while workspace review compares the durable repository, scope revision, and input signature before
    the appender can overwrite that state. An optional group's authored `maxRevisions` is the only
    numeric bound, so every appended named-remediation wave writes the keyed attempt entry this route
    previously omitted; without that write its resolved budget remained permanently at zero attempts.
    */
    const codeReviewSettings = await mergeEffectiveSettings(deps.store, liveTask, await deps.store.getSettings());
    const maxRevisions = resolveOptionalReviewRevisionBudget({
      optionalGroupId: info.nodeId ?? info.stepName,
      workflowSettings: codeReviewSettings as Record<string, unknown>,
      nodeMaxRevisions: info.maxRevisions,
      fallbackMaxRevisions: codeReviewSettings.maxPostReviewFixes ?? DEFAULT_MAX_POST_REVIEW_FIXES,
    });
    const codeReviewBudget = resolveOptionalStepRevisionBudget(
      maxRevisions,
      codeReviewSettings.maxPostReviewFixes ?? DEFAULT_MAX_POST_REVIEW_FIXES,
    );
    const revisionKey = optionalStepRevisionKey(info.nodeId, info.stepName);
    const currentCount = countOptionalStepRevisionAttempts(liveTask, revisionKey, info.stepName);
    const reviewResult = (liveTask.workflowStepResults ?? []).find((result) =>
      (result.workflowStepId === info.nodeId || result.workflowStepName === info.stepName)
      && result.verdict === "REVISE",
    );
    const workspaceRemediation = liveTask.workspaceWorktrees && reviewResult
      ? deriveWorkspaceReviewRemediation(reviewResult)
      : undefined;
    const updateWorkspaceReviewState = (deps.store as Partial<Pick<TaskStore, "updateWorkspaceReviewState">>)
      .updateWorkspaceReviewState;
    const repeatedUnchanged = liveTask.workspaceWorktrees
      ? workspaceRemediation && updateWorkspaceReviewState
        ? hasDurableRepeatedWorkspaceReview(liveTask, workspaceRemediation)
        : hasRepeatedUnchangedReview(liveTask, info)
      : hasRepeatedUnchangedReview(liveTask, info);
    const routeStop = async (stop: { kind: "repeat-unchanged" | "budget-exhausted"; attempt: number }): Promise<boolean> => {
      /* Convergence routing and its narration are durable: never speak for a round we no longer own. */
      if (!await holdsClaim()) return false;
      const outcome = await routeReviewConvergenceLadder(deps, taskId, {
        ...stop,
        workflowStepId: info.nodeId,
        stepName: info.stepName,
        feedback: info.feedback,
        findings: info.findings,
        max: codeReviewBudget.max,
      });
      if (outcome === "escalated" || outcome === "arbitrated") return true;
      if (stop.kind === "repeat-unchanged") {
        await deps.store.logEntry(
          taskId,
          "Code Review did not converge — stopped for operator action",
          `The same Code Review revision was returned twice without a changed review input. Latest feedback:\n${info.feedback}`,
          deps.getRunContextFor(taskId),
        );
      } else {
        await deps.store.logEntry(
          taskId,
          "Pre-merge remediation not scheduled — revision budget exhausted",
          `Step/node: ${info.nodeId ?? info.stepName}\nAttempts: ${stop.attempt}\nMaximum revisions: ${String(codeReviewBudget.max)}\nIncrease the revision budget and retry, or use the privileged review bypass only when the failed gate is known to be non-blocking.`,
          deps.getRunContextFor(taskId),
        );
      }
      return false;
    };
    const stop = repeatedUnchanged
      ? { kind: "repeat-unchanged" as const, attempt: currentCount }
      : currentCount >= codeReviewBudget.max
        ? { kind: "budget-exhausted" as const, attempt: currentCount }
        : undefined;
    if (stop) return routeStop(stop);

    if (!await holdsClaim()) return false;
    const remediationOutcome = await deps.appendReviewRemediationSteps(liveTask, info, {
      attemptClaim: {
        revisionKey,
        stepName: info.stepName,
        status: info.status,
        maxRevisions: codeReviewBudget.max,
        runContext: deps.getRunContextFor(taskId),
      },
    });
    /* FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:18 (RUFU-902): thread the outcome to the caller's report. */
    if (options.report) options.report.appenderOutcome = remediationOutcome;
    if (remediationOutcome === "budget-exhausted") {
      const current = await deps.store.getTask(taskId);
      return routeStop({
        kind: "budget-exhausted",
        attempt: countOptionalStepRevisionAttempts(current, revisionKey, info.stepName),
      });
    }
    if (remediationOutcome === "appended") return true;
    /* The producer genuinely declined; only now may a provably empty round close terminally. */
    if (await closeEmptyReviewContent()) return false;
    return false;
  }

  /*
  FNXC:ReportingOnlyGroup 2026-08-26-06:56:
  A REPORTING group cannot reopen implementation. It observes accepted work and records what it
  found; it has no verdict to enforce, so a revision request from it is feedback, not a work order.

  Measured on a real card: the Documentation milestone returned an advisory REVISE asking for
  implementation work. This seam bounced the card to `in-progress` — where, under this workflow's
  named-remediation policy, `sendTaskBackForFix` reopens NOTHING. With no pending step the foreach
  answered `already-expanded`, the walk replayed Code Review over an UNCHANGED tree, and the card
  merged when the second Documentation pass happened to pass. The reviewer's demand was never
  implemented, and 2 model calls plus a worktree acquisition were spent proving nothing.

  Returning false routes traversal down the node's own failure edge, which for a reporter reaches
  the merge gate — the behaviour its contract always described. The feedback stays on the card.
  */
  if (workflowIr && isReportingOnlyOptionalGroup(workflowIr, info.nodeId)) {
    await deps.store.logEntry(
      taskId,
      `${info.stepName} recorded feedback but cannot reopen implementation`,
      `${info.stepName} reports on accepted work and carries no approval, so no executor remediation was scheduled. Feedback:\n${info.feedback}`,
      deps.getRunContextFor(taskId),
    );
    return false;
  }

  /*
  FNXC:EmptyBounceGuard 2026-08-26-06:56:
  Last line of defence for the named-remediation policy: under `none`, `sendTaskBackForFix` reopens
  no step, so every bounce that did not append named work is a card sent back with nothing to do.
  The two paths that CAN append have already returned above; anything still here would bounce empty.
  Refuse visibly instead — a parked card an operator can see beats a silent loop that re-reviews an
  unchanged tree until a non-deterministic verdict lets it through.
  */
  if (resolveStepReopenPolicy(workflowIr) === "none") {
    executorLog.warn(
      `${taskId}: pre-merge remediation NOT scheduled for step "${info.stepName}" — this workflow appends named remediation steps, and no gate owns that for node "${info.nodeId ?? "unknown"}". Card left parked.`,
    );
    await deps.store.logEntry(
      taskId,
      `${info.stepName} requested changes but no remediation owner exists for it`,
      `This workflow reopens implementation only through named remediation steps, which are produced by the Verification and Code Review gates. Node "${info.nodeId ?? "unknown"}" has no such owner, so the card was not bounced with an empty step list. Feedback:\n${info.feedback}`,
      deps.getRunContextFor(taskId),
    );
    return false;
  }

  if (info.verdict !== "REVISE") {
    // FNXC:RemediationVisibility 2026-07-26-19:20: a hard-failed gate with no parsed REVISE
    // verdict schedules nothing, so the remediation node fails and the card parks. Say so.
    executorLog.warn(
      `${taskId}: pre-merge remediation NOT scheduled for step "${info.stepName}" — status=${info.status}, verdict=${info.verdict ?? "none"}. Card left parked.`,
    );
    await deps.store.logEntry(
      taskId,
      "Pre-merge remediation not scheduled — no REVISE verdict",
      `Step/node: ${info.nodeId ?? info.stepName}\nStatus: ${info.status}\nVerdict: ${info.verdict ?? "none"}\nRetry the failed review to obtain a valid verdict, or use the privileged review bypass only when this failed gate is known to be non-blocking.`,
      deps.getRunContextFor(taskId),
    );
    return false;
  }
  const settings = await mergeEffectiveSettings(deps.store, liveTask, await deps.store.getSettings());
  const maxRevisions = resolveOptionalReviewRevisionBudget({
    optionalGroupId: info.nodeId ?? "",
    workflowSettings: settings as Record<string, unknown>,
    nodeMaxRevisions: info.maxRevisions,
    fallbackMaxRevisions: settings.maxPostReviewFixes ?? DEFAULT_MAX_POST_REVIEW_FIXES,
  });
  const budget = resolveOptionalStepRevisionBudget(maxRevisions, settings.maxPostReviewFixes ?? DEFAULT_MAX_POST_REVIEW_FIXES);
  const revisionKey = optionalStepRevisionKey(info.nodeId, info.stepName);
  if ((!Number.isFinite(budget.max) || budget.max <= 0)) {
    executorLog.warn(
      `${taskId}: pre-merge remediation NOT scheduled for step "${info.stepName}" — revision budget is zero/invalid (max=${String(budget.max)}). Card left parked.`,
    );
    await routeReviewConvergenceLadder(deps, taskId, {
      kind: "budget-exhausted",
      workflowStepId: info.nodeId,
      stepName: info.stepName,
      feedback: info.feedback,
      findings: info.findings,
      attempt: 0,
      max: budget.max,
    });
    return false;
  }

  /*
  FNXC:RepositoryScope 2026-08-21-01:53:
  Two identical Code Review rejections with unchanged durable review input cannot be repaired by
  another executor bounce. Park the task for an operator before a third session; new review output,
  a changed diff, or a scope revision naturally produces a different durable result and reopens it.
  */
  const reviewResult = (liveTask.workflowStepResults ?? []).find((result) =>
    (result.workflowStepId === info.nodeId || result.workflowStepName === info.stepName)
    && result.verdict === "REVISE",
  );
  const derivedRemediation = reviewResult ? deriveWorkspaceReviewRemediation(reviewResult) : undefined;
  // FNXC:WorkspaceFinalization 2026-08-21-09:09: structured outcomes can exist on legacy
  // single-repository flows; only a durable workspace map activates scoped routing and persistence.
  const remediation = derivedRemediation && liveTask.workspaceWorktrees ? derivedRemediation : undefined;
  const repeatedWorkspaceReview = hasDurableRepeatedWorkspaceReview(liveTask, remediation);
  const updateWorkspaceReviewState = (deps.store as Partial<Pick<TaskStore, "updateWorkspaceReviewState">>)
    .updateWorkspaceReviewState;
  if (remediation && !repeatedWorkspaceReview && updateWorkspaceReviewState) {
    const persisted = await updateWorkspaceReviewState.call(deps.store, taskId, remediation.scopeRevision, remediation);
    if (!persisted.updated) {
      executorLog.warn(`${taskId}: workspace Code Review remediation was superseded by a repository scope change.`);
      await deps.store.logEntry(
        taskId,
        "Workspace Code Review remediation not scheduled — repository scope changed",
        `Step/node: ${info.nodeId ?? info.stepName}\nExpected repository scope revision: ${remediation.scopeRevision}\nThe review no longer matches the live repository scope. Retry Code Review against the current scope before scheduling fixes.`,
        deps.getRunContextFor(taskId),
      );
      return false;
    }
  }
  if (repeatedWorkspaceReview || ((!remediation || !updateWorkspaceReviewState) && hasRepeatedUnchangedCodeReview(liveTask, info))) {
    const outcome = await routeReviewConvergenceLadder(deps, taskId, {
      kind: "repeat-unchanged", workflowStepId: info.nodeId, stepName: info.stepName,
      feedback: info.feedback, findings: info.findings, attempt: countOptionalStepRevisionAttempts(liveTask, revisionKey, info.stepName),
      max: budget.max,
    });
    if (outcome === "escalated" || outcome === "arbitrated") return true;
    await deps.store.logEntry(
      taskId,
      "Code Review did not converge — stopped for operator action",
      `The same Code Review revision was returned twice without a changed review input. Latest feedback:\n${info.feedback}`,
      deps.getRunContextFor(taskId),
    );
    return false;
  }
  const currentCount = countOptionalStepRevisionAttempts(liveTask, revisionKey, info.stepName);
  if (currentCount >= budget.max) {
    const outcome = await routeReviewConvergenceLadder(deps, taskId, {
      kind: "budget-exhausted", workflowStepId: info.nodeId, stepName: info.stepName,
      feedback: info.feedback, findings: info.findings, attempt: currentCount, max: budget.max,
    });
    if (outcome === "escalated" || outcome === "arbitrated") return true;
    executorLog.warn(`${taskId}: pre-merge remediation budget EXHAUSTED for step "${info.stepName}" (${currentCount}/${String(budget.max)}). Card left parked for operator action.`);
    await deps.store.logEntry(
      taskId,
      "Pre-merge remediation not scheduled — revision budget exhausted",
      `Step/node: ${info.nodeId ?? info.stepName}\nAttempts: ${currentCount}\nMaximum revisions: ${String(budget.max)}\nIncrease the revision budget and retry, or use the privileged review bypass only when the failed gate is known to be non-blocking.`,
      deps.getRunContextFor(taskId),
    );
    return false;
  }

  const nextCount = currentCount + 1;
  const totalFixCount = (liveTask.postReviewFixCount ?? 0) + 1;
  const budgetLabel = budget.unbounded ? `unbounded (absolute cap ${budget.max})` : String(budget.max);
  await deps.store.updateTask(taskId, { postReviewFixCount: totalFixCount }, deps.getRunContextFor(taskId));
  await deps.store.logEntry(
    taskId,
    `Pre-merge optional workflow step requested executor fixes (attempt ${nextCount}/${budgetLabel})`,
    optionalStepRevisionLogOutcome(`Step: ${info.stepName}\nStatus: ${info.status}\nFeedback:\n${info.feedback}`, revisionKey),
    deps.getRunContextFor(taskId),
  );
  const remediationCheckout = resolveRemediationCheckout(liveTask, reviewResult);
  if (!remediationCheckout) {
    await deps.store.logEntry(
      taskId,
      remediation
        ? "Workspace Code Review remediation released as non-blocking"
        : "Pre-merge remediation not scheduled — checkout unavailable",
      remediation
        ? `Remediation target ${remediation.repository} has no acquired worktree.`
        : `Step/node: ${info.nodeId ?? info.stepName}\nNo singular worktree or acquired workspace repository worktree is available. Retry after restoring the task checkout, or use the privileged review bypass when the failed gate is known to be non-blocking.`,
      deps.getRunContextFor(taskId),
    );
    return false;
  }
  const stepReopenPolicy = resolveStepReopenPolicy(workflowIr);
  if (stepReopenPolicy === "none" && !hasPendingReviewRemediationWork(liveTask, { stepReopenPolicy })) {
    await deps.store.logEntry(
      taskId,
      "Review revision released — no pending remediation work",
      "This workflow requires named remediation before returning to implementation.",
      deps.getRunContextFor(taskId),
    );
    return false;
  }
  const sendArgs = [
    liveTask,
    remediationCheckout.path,
    info.feedback,
    info.stepName,
    `Pre-merge optional workflow step "${info.stepName}" requested revision`,
    true,
    false,
    { attempt: nextCount, max: budget.max },
    info.findings,
  ] as const;
  if (!await holdsClaim()) return false;
  await deps.sendTaskBackForFix(...sendArgs, remediationCheckout.persist, stepReopenPolicy);
  return true;
}
