/**
 * FNXC:CodeOrganization 2026-08-03-09:20:
 * reconcileStepsFromGitHistory peeled from TaskExecutor (U4).
 *
 * On resume (task already has a branch from a prior run), walk git history and mark steps as
 * done when a commit matching the step-completion convention is found
 * (`feat|chore|fix(<task-id>): complete Step N`, case-insensitive, the id in core's canonical
 * grammar — see {@link STEP_COMMIT_MATCHER_SOURCE}). Prevents the agent from
 * redoing already-committed work after an auto-requeue. Called after worktree acquire and
 * before the agent session starts.
 *
 * FNXC:WorkflowResume 2026-06-30-08:02:
 * Browser Verification and Code Review REVISE intentionally reopen the trailing implementation/verification suffix. FN-7273 showed git-history resume then found older `complete Step 5` commits from the previous attempt, tried to mark Step 5 done while Step 3 was active, and logged a false reconciliation after TaskStore rejected the out-of-order write. A reopened step may only be reconciled from a commit whose author time is newer than the latest `→ pending` transition for that step, and success is logged only after the store confirms the step is terminal.
 *
 * FNXC:EngineDiagnostics 2026-08-03-05:54:
 * parse-steps source read-through is diagnostic only.
 */
import type { TaskDetail, TaskStore, WorkflowIr } from "@fusion/core";
import { resolveWorkflowIrForTask } from "@fusion/core";
/*
FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104):
The task-id class of the step-completion matcher used to be the literal character class `[Ff][Nn]-\d+`,
so `feat(SANE-489): complete Step 3` — the exact commit shape this module's own writer produces on a
board whose `settings.taskPrefix` is SANE — never matched, and git-history step reconciliation was a
silent no-op on every non-`FN` board: a restarted card re-did steps it had already committed.
It now composes core's one dictionary. The grammar is taken through core's `@fusion/core/task-id-token`
LEAF export rather than the `@fusion/core` barrel for the measured reason recorded at
`execution/branch-attribution.ts:3-17` (a barrel import for this grammar turned a merge-gate test red),
and for consistency with the existing leaf importers (`branch-attribution.ts`,
`dashboard/src/routes/attribute-done-range-files.ts`); the barrel line above stays because it is a real
type-only import plus the one value this module needs from it.
*/
import { TASK_ID_TOKEN_SOURCE } from "@fusion/core/task-id-token";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { executorLog } from "../logger.js";
import type { EngineRunContext } from "../util/run-audit.js";

const execAsync = promisify(exec);

/*
FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104):
The step-completion matcher's SOURCE is exported, not just the built matcher, following the
`OWN_MENTION_SCAN_SOURCE` precedent in `execution/branch-attribution.ts`: a test that re-declares this
regex is a second source of truth, and that is exactly how the FN-only class above stayed green —
`__tests__/reconcile-step-regex.test.ts` kept a verbatim private copy of it and so asserted the bug.

Only the id character class widened. Unchanged by design and pinned by that suite: the `^` anchor (git
log's `%s` subject must start with the convention), the `feat|chore|fix` type list (`docs(...)` is still
not a step completion), the optional `(?:!)?` breaking-change marker, the `\s*complete\s+step\s+(\d+)`
tail (so `finished step`, the plural `steps`, and `step 3 done` still do not match), and the case-insensitive
flag alone — no `g`, because a global regex carries mutable `lastIndex` across this module's loop.

NON-CAPTURING GROUP IS LOAD-BEARING: capture group 1 must remain the STEP INDEX, because
`const stepIndex = parseInt(match[1], 10)` reads it. Wrapping the id in a capturing group would make
group 1 `SANE489`, turn every candidate `NaN`, and convert today's non-`FN`-only no-op into a no-op on
every board — a strictly worse bug than the one being fixed. `__tests__/reconcile-step-regex.test.ts`
pins the group count.
*/
export const STEP_COMMIT_MATCHER_SOURCE = `^(?:feat|chore|fix)\\((?:${TASK_ID_TOKEN_SOURCE})\\)(?:!)?:\\s*complete\\s+step\\s+(\\d+)`;

const STEP_COMMIT_RE = new RegExp(STEP_COMMIT_MATCHER_SOURCE, "i");

export type ReconcileStepsFromGitHistoryDeps = {
  store: TaskStore;
  getRunContextFor: (taskId: string) => EngineRunContext | undefined;
  resolveTaskStepSource: (ir: WorkflowIr | undefined) =>
    | { artifact: string; parser: string }
    | undefined;
};

export async function reconcileStepsFromGitHistory(
  deps: ReconcileStepsFromGitHistoryDeps,
  taskId: string,
  detail: TaskDetail,
  worktreePath: string,
): Promise<void> {
  const baseCommitSha = detail.baseCommitSha;
  if (!baseCommitSha) return;

  // Step-inversion read-through (KTD-12, U12): for graph-owned tasks, resolve
  // which artifact/parser governs the step list from the workflow's parse-steps
  // declaration so reconcile knows the step source. The `complete step N`
  // commit convention is parser-agnostic (every parser yields the same step
  // ordering the agent commits against), so the git-history reconcile below is
  // unchanged — this read-through records the governing source for diagnostics
  // and is the seam a future parser-specific reconcile would consult. Legacy
  // tasks (no parse-steps node) resolve to undefined and are untouched.
  try {
    const ir = await resolveWorkflowIrForTask(deps.store, taskId);
    const stepSource = deps.resolveTaskStepSource(ir);
    if (stepSource) {
      executorLog.debug(`${taskId}: reconcile step source governed by parse-steps(artifact=${stepSource.artifact}, parser=${stepSource.parser})`);
    }
  } catch {
    // Read-through is diagnostic only; never block reconcile on it.
  }

  const pendingOrInProgressSteps = detail.steps.filter(
    (s, i) => (s.status === "pending" || s.status === "in-progress") && i > 0,
  );
  if (pendingOrInProgressSteps.length === 0) return;

  let logOutput: string;
  try {
    const { stdout } = await execAsync(
      `git log "${baseCommitSha}..HEAD" --format=%ct%x09%s`,
      { cwd: worktreePath },
    );
    logOutput = stdout;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    executorLog.warn(`${taskId}: reconcileStepsFromGitHistory — git log failed: ${msg}`);
    return;
  }

  if (!logOutput.trim()) return;

  const latestPendingByStep = new Map<number, number>();
  for (const entry of detail.log ?? []) {
    const action = entry.action ?? "";
    const match = action.match(/^Step (\d+) \(.+\) → pending$/);
    if (!match) continue;
    const stepIndex = Number.parseInt(match[1], 10);
    const pendingAt = Date.parse(entry.timestamp);
    if (!Number.isInteger(stepIndex) || !Number.isFinite(pendingAt)) continue;
    latestPendingByStep.set(stepIndex, Math.max(latestPendingByStep.get(stepIndex) ?? -1, pendingAt));
  }

  // Single module-level matcher built from STEP_COMMIT_MATCHER_SOURCE: no second literal at the call
  // site, so the drift ratchet in `__tests__/task-id-token-source-single-dictionary.test.ts` and the
  // source this module exports are necessarily the same grammar.
  // Match: feat(RUFU-1104): complete Step 3  /  chore(sane-489)!: Complete step 3
  const reconciledStepIndices = new Set<number>();

  for (const line of logOutput.split("\n")) {
    const [commitSecondsRaw, ...messageParts] = line.split("\t");
    const commitMs = Number.parseInt(commitSecondsRaw ?? "", 10) * 1000;
    const message = messageParts.join("\t").trim();
    const match = message.match(STEP_COMMIT_RE);
    if (!match) continue;
    const stepIndex = parseInt(match[1], 10);
    if (Number.isNaN(stepIndex) || stepIndex < 0 || stepIndex >= detail.steps.length) continue;
    const latestPendingAt = latestPendingByStep.get(stepIndex);
    if (latestPendingAt !== undefined && (!Number.isFinite(commitMs) || commitMs <= latestPendingAt)) continue;
    const step = detail.steps[stepIndex];
    if (step.status === "pending" || step.status === "in-progress") {
      reconciledStepIndices.add(stepIndex);
    }
  }

  for (const stepIndex of reconciledStepIndices) {
    const updated = await deps.store.updateStep(taskId, stepIndex, "done");
    const updatedStepStatus = updated.steps?.[stepIndex]?.status;
    if (updatedStepStatus !== "done" && updatedStepStatus !== "skipped") {
      executorLog.warn(
        `${taskId}: skipped git-history reconciliation log for Step ${stepIndex}; store kept status ${updatedStepStatus ?? "missing"}`,
      );
      continue;
    }
    await deps.store.logEntry(
      taskId,
      `Reconciled Step ${stepIndex} as done from git history (resume)`,
      undefined,
      deps.getRunContextFor(taskId),
    );
    executorLog.log(`${taskId}: reconciled Step ${stepIndex} as done from git history`);
  }

  if (reconciledStepIndices.size > 0) {
    // Refresh task and update currentStep to the lowest pending index
    const updated = await deps.store.getTask(taskId);
    const lowestPending = updated.steps.findIndex((s) => s.status === "pending" || s.status === "in-progress");
    if (lowestPending >= 0 && lowestPending !== updated.currentStep) {
      await deps.store.updateTask(taskId, { currentStep: lowestPending });
      executorLog.log(`${taskId}: set currentStep to ${lowestPending} after step reconciliation`);
    }
  }
}
