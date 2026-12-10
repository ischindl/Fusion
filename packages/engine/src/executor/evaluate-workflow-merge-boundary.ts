/**
 * FNXC:CodeOrganization 2026-08-03-17:00:
 * evaluateWorkflowMergeBoundary + getWorkflowMergeImplementationProofFailure peeled (U4).
 *
 * Graph merge admission: node-result presence/terminality, foreach coverage, and
 * skip-bypass taint / implementation-proof failures.
 */
import type { TaskDetail, TaskStep, TaskStore, WorkflowIr, WorkflowIrResolverStore, WorkflowStepResult as CoreWorkflowStepResult } from "@fusion/core";
import { evaluateForeachMergeProof, evaluateSkipBypassTaint, resolveTaskMergeTarget, resolveWorkflowIrForTask } from "@fusion/core";
import { findAlreadyMergedTaskCommit } from "../merge/already-merged-detector.js";

export type EvaluateWorkflowMergeBoundaryDeps = {
  store: TaskStore;
  loadMergeBoundaryInstances: (taskId: string, runId?: string) => Promise<Array<{ foreachNodeId: string; stepIndex: number; pinnedStepCount: number }>>;
};

export type WorkflowMergeBoundaryProof = {
  resolved: boolean;
  hasRelevantNodeResult: boolean;
  allResultsTerminal: boolean;
  coverageComplete: boolean;
  hasLiveStepImplementationProof: boolean;
  hasForeachStepExecute: boolean;
  missingInstanceIds: string[];
  nonTerminalResult?: CoreWorkflowStepResult;
  complete: boolean;
};

export async function evaluateWorkflowMergeBoundary(
  deps: EvaluateWorkflowMergeBoundaryDeps,
  task: TaskDetail,
  runId?: string,
): Promise<WorkflowMergeBoundaryProof> {
  const relevant = (task.workflowStepResults ?? []).filter((result) =>
    result.source === "node" && (result.phase ?? "pre-merge") === "pre-merge",
  );
  // FNXC:WorkflowMerge 2026-07-27-12:30: FN-8601 keeps required presence
  // independent from terminality: a failed node result proves execution occurred,
  // while allResultsTerminal separately rejects it at the merge boundary.
  const hasRelevantNodeResult = relevant.length > 0;
  const nonTerminalResult = relevant.find((result) => result.status !== "passed" && result.status !== "skipped");
  const allResultsTerminal = nonTerminalResult === undefined;
  let ir: WorkflowIr | undefined;
  try { ir = await resolveWorkflowIrForTask(deps.store, task.id); } catch { /* preserve legacy behavior for unresolved IRs */ }
  if (!ir) return { resolved: false, hasRelevantNodeResult, allResultsTerminal, coverageComplete: true, hasLiveStepImplementationProof: false, hasForeachStepExecute: false, missingInstanceIds: [], nonTerminalResult, complete: false };

  let persistedInstances: Array<{ foreachNodeId: string; stepIndex: number; pinnedStepCount: number }> = [];
  try { persistedInstances = await deps.loadMergeBoundaryInstances(task.id, runId); } catch { /* persistence is additive */ }
  const coverage = evaluateForeachMergeProof({ ir, steps: task.steps, workflowStepResults: task.workflowStepResults, persistedInstances });
  const coverageComplete = coverage.missingInstanceIds.length === 0;
  /*
  FNXC:WorkflowMerge 2026-08-20-00:50:
  FN-9157 accepts terminal live step-execute coverage as implementation proof for
  Review Level 0, whose explicit optional-group opt-out creates no node results.
  Require at least one expected instance and every identity to be live-step
  satisfied: zero parsed steps still need a node result, and any pending step
  remains incomplete.
  */
  const hasLiveStepImplementationProof = coverage.expectedInstanceIds.length > 0
    && coverage.expectedInstanceIds.every((id) => coverage.liveStepSatisfiedInstanceIds.includes(id));
  const complete = allResultsTerminal && coverageComplete && (hasRelevantNodeResult || hasLiveStepImplementationProof);
  return { resolved: true, hasRelevantNodeResult, allResultsTerminal, coverageComplete, hasLiveStepImplementationProof, hasForeachStepExecute: coverage.hasForeachStepExecute, missingInstanceIds: coverage.missingInstanceIds, nonTerminalResult, complete };
}

export type GetWorkflowMergeImplementationProofFailureDeps = {
  store: TaskStore;
  evaluateWorkflowMergeBoundary: (task: TaskDetail, runId?: string) => Promise<WorkflowMergeBoundaryProof>;
};

/**
 * FNXC:LandedReviewRecovery 2026-09-25-20:03:
 * An ownership-anchored landed commit plus a passed APPROVE code review is a
 * narrow exception for an empty historical checklist. Empty steps alone never
 * prove implementation: unreadable, foreign, unlanded, or unreviewed tasks
 * continue through the implementation-proof failure path.
 */
export async function hasLandedEmptyStepApprovedCodeReview(
  task: TaskDetail,
  rootDir: string,
  /*
  FNXC:CommitOwnership 2026-11-19-15:48: this narrow exception credits a card as implemented because
  a commit proves its work landed, so the lookup is asked in this board's namespace and against the
  card's birth time. Unknown ⇒ the check skips; it never refuses on absence of evidence.
  */
  ownership?: { projectNamespace?: string | null; taskCreatedAtMs?: number | null },
): Promise<boolean> {
  if (!Array.isArray(task.steps) || task.steps.length !== 0) return false;
  const hasApprovedCodeReview = (task.workflowStepResults ?? []).some((result) =>
    result.workflowStepId === "code-review"
    && result.status === "passed"
    && result.verdict === "APPROVE",
  );
  if (!hasApprovedCodeReview) return false;

  try {
    const target = resolveTaskMergeTarget(task);
    return (await findAlreadyMergedTaskCommit({
      taskId: task.id,
      lineageId: task.lineageId,
      repoDir: rootDir,
      baseBranch: target.branch,
      taskBranch: task.branch,
      baseCommitSha: task.baseCommitSha,
      ownership,
    })) !== null;
  } catch {
    return false;
  }
}

export async function getWorkflowMergeImplementationProofFailure(
  deps: GetWorkflowMergeImplementationProofFailureDeps,
  task: TaskDetail,
): Promise<string | undefined> {
  /*
  FNXC:Lifecycle 2026-07-16-21:40:
  FN-8141 — the graph merge boundary is another AUTO-promotion path. If the task is
  skip-bypass tainted (steps skipped after a bulk-step-completion refusal with no
  accepted fn_task_done), treat it as missing implementation proof so the merge is
  blocked with `implementation-incomplete` rather than laundered through a no-op merge.
  Runs before the noCommitsExpected exemption so a tainted task cannot slip past it.
  */
  const taint = evaluateSkipBypassTaint(task);
  if (taint.blocked) return "implementation did not run: steps were skipped after a bulk-step-completion refusal without an accepted fn_task_done";
  if (task.noCommitsExpected === true) return undefined;
  let ir: WorkflowIr | undefined;
  try { ir = await resolveWorkflowIrForTask(deps.store, task.id); } catch { ir = undefined; }
  if (!ir) return undefined;
  const usesParsedSteps = ir.nodes.some((node) => node.kind === "parse-steps");
  const usesExecuteSeam = ir.nodes.some((node) => node.kind === "prompt" && node.config?.seam === "execute");
  if (!usesParsedSteps && !usesExecuteSeam) return undefined;
  const steps = Array.isArray(task.steps) ? task.steps : [];
  const hasTerminalParsedSteps = steps.length > 0 && steps.every((step) => step.status === "done" || step.status === "skipped");
  const hasModifiedFiles = (task.modifiedFiles?.length ?? 0) > 0;
  const proof = await deps.evaluateWorkflowMergeBoundary(task);
  const hasGraphNativeImplementationProof = proof.hasRelevantNodeResult && proof.allResultsTerminal && proof.coverageComplete;
  if (usesParsedSteps) {
    if (hasTerminalParsedSteps || hasGraphNativeImplementationProof) return undefined;
    return proof.hasForeachStepExecute && !proof.coverageComplete
      ? `implementation did not run: foreach step instances are incomplete (missing ${proof.missingInstanceIds.join(", ")})`
      : "implementation did not run: parsed coding steps are missing or incomplete";
  }
  if (usesExecuteSeam) return hasTerminalParsedSteps || hasModifiedFiles || hasGraphNativeImplementationProof ? undefined : "implementation did not run: execute seam has no completion proof";
  return undefined;
}

/*
FNXC:ReviewGateImplementationAdmission 2026-12-10-00:20 (RUFU-905):
The store arm is typed as the IR resolver's minimal surface, NOT the full TaskStore: the only store
call this admission makes is `resolveWorkflowIrForTask`, and the production wiring lives in the
task runner, whose store type (`WorkflowGraphRunnerStore`) deliberately stays fake-friendly and
smaller than TaskStore. Typing the whole TaskStore here would force a cast at the one production
wiring site for no type-safety gain — every other read (live steps, persisted instances) arrives
through the injectable callbacks below.
*/
export type PreMergeReviewGateAdmissionDeps = {
  store: WorkflowIrResolverStore;
  /** The run id persisted step-instance rows are keyed by; absent keeps the boundary's own behavior. */
  runId?: string;
  /** Same loader the merge boundary uses; absent reads no persisted instances (persisted rows only widen). */
  loadMergeBoundaryInstances?: (taskId: string, runId?: string) => Promise<Array<{ foreachNodeId: string; stepIndex: number; pinnedStepCount: number }>>;
  /** Live step accessor; defaults to the task object's own steps. */
  getTaskSteps?: (task: TaskDetail) => Promise<TaskStep[]> | TaskStep[];
};

/**
 * FNXC:ReviewGateImplementationAdmission 2026-12-09-23:10 (RUFU-905):
 * ONE question for the pre-merge content-review dispatch site: may this gate run over this card right
 * now? Returns the missing step-execute instance ids when the merge door would refuse the content this
 * gate would review, or `undefined` when the gate is admitted.
 *
 * The question is answered with the merge door's OWN coverage authority — `evaluateForeachMergeProof`,
 * the same function `evaluateWorkflowMergeBoundary` calls over the same inputs — so the dispatch site
 * and the boundary can never disagree about what "unfinished implementation" means. The ordering is
 * inherited from `getWorkflowMergeImplementationProofFailure` verbatim, and the gate invents no
 * exemptions of its own:
 * - `noCommitsExpected === true` admits: the merge door declines to call such a card incomplete, and
 *   a withheld row would name a refusal the door would never issue.
 * - An unresolvable IR admits (fail open): a store hiccup must never destroy a healthy card; the
 *   merge boundary stays the authority that refuses.
 * - A shape with no foreach step-execute template has zero expected instances and admits vacuously
 *   (legacy cards, custom IRs, a review group upstream of the foreach that has not run yet).
 * - Skip-bypass taint is deliberately NOT consulted here: the withheld row's vocabulary names missing
 *   instance ids, and taint is a different refusal class with its own recovery owner.
 * Persisted step-instance rows widen the expectation exactly as they widen the boundary's (a completed
 * row never satisfies an identity by itself), so an empty live-steps array against persisted rows is
 * withheld, not admitted.
 */
export async function evaluatePreMergeReviewGateImplementationAdmission(
  deps: PreMergeReviewGateAdmissionDeps,
  task: TaskDetail,
): Promise<string[] | undefined> {
  if (task.noCommitsExpected === true) return undefined;
  let ir: WorkflowIr | undefined;
  try { ir = await resolveWorkflowIrForTask(deps.store, task.id); } catch { ir = undefined; }
  if (!ir) return undefined;
  let persistedInstances: Array<{ foreachNodeId: string; stepIndex: number; pinnedStepCount: number }> = [];
  if (deps.loadMergeBoundaryInstances) {
    try { persistedInstances = await deps.loadMergeBoundaryInstances(task.id, deps.runId); } catch { persistedInstances = []; }
  }
  const steps = deps.getTaskSteps ? await deps.getTaskSteps(task) : (task.steps ?? []);
  const coverage = evaluateForeachMergeProof({ ir, steps, workflowStepResults: task.workflowStepResults, persistedInstances });
  if (!coverage.hasForeachStepExecute) return undefined;
  if (coverage.missingInstanceIds.length === 0) return undefined;
  return coverage.missingInstanceIds;
}
