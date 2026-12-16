import { getTaskMergeBlocker, isPreMergeStepsNotRunBlocker } from "../merge/task-merge.js";
/*
FNXC:VerdictlessSkippedGate 2026-11-12-19:55 (RUFU-657):
The classifier now needs the owed-verdict gate finder to answer a question it could not ask before:
"is this card's silence a gate that refused to report?" The import is the core predicate, not a local
copy, so the classifier and the merge door can never disagree about the row shape (RUFU-217's
blocker-input parity, applied to a new class).
*/
import {
  countMergeGateReroutesInWindow,
  countOwedVerdictRequiredGateAttempts,
  findOwedVerdictRequiredPreMergeGates,
  OWED_VERDICT_GATE_RERUN_ATTEMPT_LIMIT,
} from "../merge/pre-merge-approval.js";
/* FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641): the ceiling is the engine's own re-route bound,
 * owned by core's types so the merge-lane park and this classifier cannot disagree about it. Imported from the
 * LEAF module, never the `../types.js` barrel: this file's only prior edge to types was `import type`, which
 * compiles away, and a runtime edge into the barrel makes the barrel re-enter this module mid-initialization --
 * measured immediately, `DEFAULT_IN_REVIEW_STALL_DEADLOCK_THRESHOLD` arrived `undefined` in `settings-defaults
 * .test.ts` and three of its cases went red. The ceiling is a constant; it does not earn a cycle. */
import { MAX_MERGE_GATE_REROUTES_PER_WINDOW } from "../types/task/task-core.js";
/* FNXC:HumanMergeApproval 2026-09-17-22:32: FN-514's delivery lock is a human WAIT, never a stall. */
/*
FNXC:HumanMergeApproval 2026-11-02-10:30 (RUFU-446):
`getHumanMergeApprovalBlocker` is now imported alongside its classifier, because the exemption needs
the LOCK itself rather than only the sentence the door returns for it. See the arm below the
`completed-review-status-none` block for why the door scan's copy of that check cannot reach the
shape it has to exempt.
*/
import { getHumanMergeApprovalBlocker, isHumanMergeApprovalBlocker } from "../merge/human-merge-approval.js";
/* FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615): projection-backed trailing-run count. */
import {
  countIdenticalStallFromProjection,
  projectionOverride,
  type TaskLogProjectionInput,
} from "../task-store/task-log-projections.js";
/* FNXC:ReviewRevisionWait 2026-09-29-14:12 (RUFU-280): one predicate decides "this card is working through an authored revision" for the stall ladder, the derived chip, and the dashboard copy. */
import {
  AWAITING_REVIEW_REVISION_STALL_REASON,
  isAwaitingReviewRevision,
} from "./review-revision-wait.js";
import type { Task, TaskLogEntry } from "../types.js";

/*
FNXC:WorkflowResolvedColumns 2026-07-31-14:40 (fleet — long-tail fallback arms):
DELIBERATE-LITERAL — the no-resolution fallback for the already-converted guard below.

A named set rather than an inline `=== "<id>"` arm. Behaviour is identical; the census counts an
inline comparison whether or not it sits in a fallback branch (its `traitFallback` hint is advisory
and never changes `kind`), so a correctly-converted guard with an inline legacy arm stays on the
backlog permanently and the number stops distinguishing real debt from documented degraded answers.
*/
const LEGACY_REVIEW_LANES: ReadonlySet<string> = new Set(["in-review"]);


/**
 * State-based in-review stall detection. This is complementary to FN-4168's
 * planned heuristic `stalledReview` signal.
 *
 * Returning a signal is diagnostic-only and does not trigger any mutation by
 * itself. Callers MUST NOT use this helper as an auto-completion signal.
 *
 * When `context.autoMerge === false`, the signal is unconditionally suppressed
 * because in-review tasks are expected to remain on the PR-based manual flow.
 */
export type InReviewStallCode =
  /*
  FNXC:VerdictlessSkippedGate 2026-11-12-19:55 (RUFU-657):
  A required gate that owes an authored verdict reported `skipped` with no verdict, no honest not-run
  reason and no audited waiver. The pair exists because SILENCE was the reachable terminal state:
  measured on RUFU-343 (since 2026-10-10) and RUFU-366 (since 2026-11-08), the merge door refused on
  the gate-named sentence while every recovery witness refused the row, so no badge, no park, no
  notice, and no lane ever claimed the card.

  WHAT EACH CODE DOES AND DOES NOT PROVE — read this before adding a consumer:
  - `rerun-armed`  — the gate's own attempt evidence still leaves room under
                     `OWED_VERDICT_GATE_RERUN_ATTEMPT_LIMIT`. It says a re-run is OWED; it never says
                     one was performed. Performing the in-place re-review is the review lane's
                     authority, NOT this classifier — there is exactly one seed authority per gate,
                     and this file is not it. Seeding a gate that never reported is FN-9243 / RUFU-276's;
                     recording a verdict from a woken review run is the heartbeat reviewer lane's, through
                     `review/record-review-verdict.ts` (shipped by RUFU-531, whose CARD ROW is purged from
                     the board while its commits are on `main` — see RUFU-1243's note in
                     `docs/architecture.md` before treating a missing id as missing work), and since
                     RUFU-1243 the candidacy question that lane asks is owned by
                     `review/review-verdict-surface.ts`, so this classifier and that seam cannot disagree
                     about which owed rows a woken reviewer may answer.
  - `rerun-exhausted` — the row's own attempts are spent. The card is now operator-owned, and the
                     reason sentence names the single remedy (the audited bypass, which
                     `deriveReviewBypassTarget` now resolves for this shape).
  Neither code claims a review happened, and neither claims delivery. Both are reportable, so neither
  is badge-suppressed: the whole defect being removed is an unreported terminal state.
  */
  | "rerun-armed"
  | "rerun-exhausted"
  /*
  FNXC:ReviewRevisionWait 2026-09-29-14:12 (RUFU-280):
  An authored `REVISE` verdict with unfinished named remediation. The signal still fires — a card parked
  in the review lane for days IS worth surfacing — but the deadlock ladder must not park on it. Returning
  `undefined` here instead would have been the tempting wrong fix: it resets the identical-entry count, so
  a card stuck at the boundary between remediation and re-review would never accumulate a park and would
  sit silently forever. Naming the state keeps the count alive and defers only the terminal action, so when
  remediation is exhausted the predicate's own second clause goes false and the pre-existing threshold
  becomes reachable again.
  */
  | "awaiting-review-revision"
  | "merge-blocker"
  | "transient-merge-status-no-owner"
  | "merge-retries-exhausted"
  | "completed-review-status-none"
  | "no-worktree-no-merge-confirmed"
  | "non-retryable-provider-error";

export type ProviderErrorClassification = "non_retryable" | "retryable" | "unknown";

export interface InReviewStallSignal {
  reason: string;
  code: InReviewStallCode;
  observedAt: string;
}

export interface InReviewStallContext {
  now?: number;
  autoMerge?: boolean;
  activeMergeTaskId?: string | null;
  executingTaskIds?: ReadonlySet<string>;
  staleMergingMinAgeMs?: number;
  maxAutoMergeRetries?: number;
  engineActiveSinceMs?: number;
  engineActivationGraceMs?: number;
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-22:10 (the lane seam, MEMBERSHIP not one column):
  `reviewColumn` is `resolveLifecycleColumns().review` — the FIRST column carrying a review role. A
  board declaring a separate merge lane beside its human-review lane has TWO, and a card in the second
  read as not-in-review. This takes the SET.

  Optional, with today's behaviour preserved as the fallback, so a caller that does not pass it is
  byte-identical.
  */
  reviewColumns?: ReadonlySet<string>;
  /*
  FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC4 — blocker-input parity):
  RUFU-204's stall parked on a merge-blocker reason that the merge door would never have written.
  This classifier called `getTaskMergeBlocker(task, { reviewColumns })` — gate ids withheld — while
  the door, the queue, and `deriveTaskStallReason` all forward `requiredPreMergeStepIds`. On the same
  card the door answered the gate-named refusal, the chip showed it, and this deadlock classifier
  saw only the legacy results-only scan (or nothing at all): one row, three lane answers. The
  deadlock park then consumed log entries the door never produced, and the verdict-less class — the
  one shape with a bounded automatic re-run — terminalized instead of re-running.

  Call sites that resolve the card's gates (the self-healing sweep, the store hydration sites) MUST
  forward them so the stall reason is byte-identical to the door's refusal under the same evidence.
  Optional, with the results-only fallback byte-identical for callers that cannot resolve a workflow.

  Forwarding is paired with a deferral carve-out below (hazard 1: do not start parking what the door
  defers): a gate that has not run yet, or whose approval is waiting on content proof, is not a
  deadlock — those blockers name work the reseed and content-proof lanes are scheduled to do, and
  the door itself refuses to consume merge retries on them (`PreMergeStepsNotRunError`). Parking an
  in-flight pipeline at the stall threshold would be a new failure this parity change introduced.
  */
  requiredPreMergeStepIds?: ReadonlySet<string>;
  /*
  FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052):
  Measured merge-lane liveness inputs for the transient-merge arm only. The engine ladder's two owner
  signals (the in-process active-merge claim and the durable merge-queue peek) are both empty for a
  clean-room AI merge for the whole merge body: the standard dispatch path never writes the durable row
  (measured: only the merger.ts reuse handoff, the self-healing re-enqueue, and the reconcile lane
  write it), and the in-process claim empties at the abort/deadline/restart/deferral seams while the
  merger's observable footprint — durable agent-log rows and spawned verification subprocesses under
  `.ai-merge/` — survives them. `mergeLanePending` is the broader pending answer (queued OR
  dequeue-to-land OR cross-node dispatch lease) and `mergeAgentLastActivityMs` is the last merger
  agent-log activity instant; both are OPTIONAL and absent/null/older keeps today's behavior, so a
  genuinely ownerless merge is still badged, observed, and parkable.
  */
  mergeLanePending?: boolean;
  mergeAgentLastActivityMs?: number | null;
  /** Silence bound the merger agent-log liveness check compares against. Default DEFAULT_MERGE_AGENT_LIVENESS_FLOOR_MS. */
  mergeAgentLivenessFloorMs?: number;
}

/** Keep aligned with engine DEFAULT_STALE_MERGING_STATUS_MIN_AGE_MS. */
export const DEFAULT_STALE_MERGING_MIN_AGE_MS = 5 * 60_000;
/*
FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052):
Keep aligned with engine DEFAULT_MERGING_PHASE_SILENCE_FLOOR_MS (merge-reclaim-policy.ts), which
re-exports this constant so the number exists once: the stall ladder and the wedged-merge reclaim lane
must never disagree about whether a merge is alive. 45 minutes is the bound the reclaim lane already
refuses to cross for a `merging*` status, chosen because a monorepo clean-room suite can legitimately
run for tens of minutes (the motivating incident carried a `timeout 3000` = 50 min verification).
*/
export const DEFAULT_MERGE_AGENT_LIVENESS_FLOOR_MS = 45 * 60_000;
export const DEFAULT_IN_REVIEW_STALL_DEADLOCK_THRESHOLD = 10;
export function resolveInReviewStallDeadlockThreshold(settings?: { inReviewStallDeadlockThreshold?: unknown } | null): number {
  return resolveNonNegativeInteger(
    settings?.inReviewStallDeadlockThreshold,
    DEFAULT_IN_REVIEW_STALL_DEADLOCK_THRESHOLD,
  );
}
/** Historical default for the configurable auto-merge conflict retry cap. */
export const DEFAULT_MAX_AUTO_MERGE_RETRIES = 3;
export const DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURE_RETRIES = 2;
export const DEFAULT_CONSECUTIVE_TOOL_FAILURE_RETRY_BACKOFF_MS = 2_000;
/*
FNXC:ExecutorToolFailureRetry 2026-08-06-14:56:
One terminal tool_error after an execute-family run cursor must qualify for the
existing bounded same-model recovery. Explicit thresholds, retry budgets, and
cursor ownership remain the operator-controlled safety fences.
*/
export const CONSECUTIVE_TOOL_FAILURE_RETRY_THRESHOLD = 1;

/**
 * FNXC:AutoMergeRetries 2026-06-17-04:20:
 * Every engine, self-healing, dashboard, and core display surface must resolve the same project setting with defensive fallback semantics. Invalid persisted values intentionally fall back to 3 so old configs and hand-edits preserve the prior hardcoded behavior.
 */
export function resolveMaxAutoMergeRetries(settings?: { maxAutoMergeRetries?: unknown } | null): number {
  const configured = Number(settings?.maxAutoMergeRetries);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  return DEFAULT_MAX_AUTO_MERGE_RETRIES;
}

/**
 * FNXC:ExecutorToolFailureRetry 2026-08-06-14:56:
 * Normalize project policy identically in engine and settings UI. Invalid or
 * undefined thresholds fall back to the first-error default; finite explicit
 * thresholds at or above one retain operator intent.
 */
function resolveNonNegativeInteger(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && Math.floor(numeric) >= 0 ? Math.floor(numeric) : fallback;
}
export function resolveMaxConsecutiveToolFailureRetries(settings?: { executorToolFailureRetryCount?: unknown } | null): number {
  return resolveNonNegativeInteger(settings?.executorToolFailureRetryCount, DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURE_RETRIES);
}
export function resolveConsecutiveToolFailureRetryBackoffMs(settings?: { executorToolFailureRetryBackoffMs?: unknown } | null): number {
  return resolveNonNegativeInteger(settings?.executorToolFailureRetryBackoffMs, DEFAULT_CONSECUTIVE_TOOL_FAILURE_RETRY_BACKOFF_MS);
}
export function resolveConsecutiveToolFailureThreshold(settings?: { executorToolFailureThreshold?: unknown } | null): number {
  const numeric = Number(settings?.executorToolFailureThreshold);
  return Number.isFinite(numeric) && Math.floor(numeric) >= 1 ? Math.floor(numeric) : CONSECUTIVE_TOOL_FAILURE_RETRY_THRESHOLD;
}

export interface ExecutorEscalationTarget {
  enabled: boolean;
  provider?: string;
  modelId?: string;
  nodeId?: string;
}

/**
 * FNXC:ExecutorEscalation 2026-07-16-21:00:
 * Escalation remains opt-in and only accepts a complete model pair or a node target. Keeping this resolver in core makes engine and settings surfaces agree that incomplete targets silently preserve FN-7996 terminal behavior.
 */
export function resolveExecutorEscalationTarget(settings?: {
  executorModelEscalationEnabled?: unknown;
  executorEscalationProvider?: unknown;
  executorEscalationModelId?: unknown;
  executorEscalationNodeId?: unknown;
} | null): ExecutorEscalationTarget {
  const provider = typeof settings?.executorEscalationProvider === "string" ? settings.executorEscalationProvider.trim() : "";
  const modelId = typeof settings?.executorEscalationModelId === "string" ? settings.executorEscalationModelId.trim() : "";
  const nodeId = typeof settings?.executorEscalationNodeId === "string" ? settings.executorEscalationNodeId.trim() : "";
  const hasModelTarget = Boolean(provider && modelId);
  const hasNodeTarget = Boolean(nodeId);
  return {
    enabled: settings?.executorModelEscalationEnabled === true && (hasModelTarget || hasNodeTarget),
    ...(hasModelTarget ? { provider, modelId } : {}),
    ...(hasNodeTarget ? { nodeId } : {}),
  };
}

/** FNXC:ReviewConvergence 2026-08-22-05:42: a target is usable only with a complete provider/model pair, preventing half-configured recovery from claiming a rung. */
export function resolveReviewConvergenceEscalationTarget(settings?: {
  reviewConvergenceEscalationEnabled?: unknown;
  reviewConvergenceEscalationProvider?: unknown;
  reviewConvergenceEscalationModelId?: unknown;
} | null): ExecutorEscalationTarget {
  const provider = typeof settings?.reviewConvergenceEscalationProvider === "string" ? settings.reviewConvergenceEscalationProvider.trim() : "";
  const modelId = typeof settings?.reviewConvergenceEscalationModelId === "string" ? settings.reviewConvergenceEscalationModelId.trim() : "";
  return { enabled: settings?.reviewConvergenceEscalationEnabled === true && Boolean(provider && modelId), ...(provider && modelId ? { provider, modelId } : {}) };
}

export function resolveReviewArbitrationTarget(settings?: {
  reviewArbitrationEnabled?: unknown;
  reviewArbitrationProvider?: unknown;
  reviewArbitrationModelId?: unknown;
} | null): ExecutorEscalationTarget {
  const provider = typeof settings?.reviewArbitrationProvider === "string" ? settings.reviewArbitrationProvider.trim() : "";
  const modelId = typeof settings?.reviewArbitrationModelId === "string" ? settings.reviewArbitrationModelId.trim() : "";
  return { enabled: settings?.reviewArbitrationEnabled !== false && Boolean(provider && modelId), ...(provider && modelId ? { provider, modelId } : {}) };
}

export const IN_REVIEW_STALL_LOG_PREFIX = "In-review stall surfaced [";
export const IN_REVIEW_STALL_DEADLOCK_LOG_PREFIX = "In-review stall auto-disposed [";
export const IN_REVIEW_STALL_TERMINAL_LOG_PREFIX = "In-review stall terminal disposed [";

const TRANSIENT_MERGE_STATUSES = new Set(["merging", "merging-pr", "merging-fix"]);

/*
FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052):
Exported so the read-side badge hydration (task-store/reads.ts) consults the SAME transient status
set as this classifier instead of re-spelling it. One definition, two consumers.
*/
export function isTransientMergeStatus(status: string | undefined | null): boolean {
  return status != null && TRANSIENT_MERGE_STATUSES.has(status);
}
const FAILED_TASK_MERGE_BLOCKER_PREFIX = "task is marked 'failed':";

export function classifyProviderError(error: string): ProviderErrorClassification {
  const normalized = error.trim().toLowerCase();
  if (!normalized) return "unknown";

  if (
    (/\b400\b/.test(normalized) && normalized.includes("invalid_request_error"))
    || /model\b.*\bis not supported/.test(normalized)
    || /model\b.*\bnot found/.test(normalized)
    || normalized.includes("was not found in the pi model registry")
    || normalized.includes("invalid model")
    || normalized.includes("model does not exist")
    || (/\b401\b/.test(normalized) && normalized.includes("unauthorized"))
    || (/\b403\b/.test(normalized) && normalized.includes("forbidden"))
    || (/permission denied/.test(normalized) && /model|access/.test(normalized))
  ) {
    return "non_retryable";
  }

  if (
    /\b429\b/.test(normalized)
    || normalized.includes("too many requests")
    || normalized.includes("rate limit")
    || /\b5\d\d\b/.test(normalized)
    || normalized.includes("overloaded")
    || normalized.includes("econnreset")
    || normalized.includes("etimedout")
    || normalized.includes("timed out")
    || normalized.includes("timeout")
  ) {
    return "retryable";
  }

  return "unknown";
}

/*
FNXC:InReviewStallProgress 2026-09-10-08:09:
Identical merge-blocker text is not an episode identity: a newly started or completed top-level
pre-merge failure proves that correction work advanced even when the blocker sentence is unchanged.
Only valid durable timestamps reset the suffix; missing or malformed evidence keeps the conservative
historical count, and priorAttempts never substitutes for the active result.
*/
export function getLatestFailedPreMergeStepProgressAt(
  task: Pick<Task, "workflowStepResults">,
): number | undefined {
  let latest: number | undefined;
  for (const result of task.workflowStepResults ?? []) {
    if ((result.phase ?? "pre-merge") !== "pre-merge" || result.status !== "failed") continue;
    for (const timestamp of [result.startedAt, result.completedAt]) {
      if (!timestamp) continue;
      const parsed = Date.parse(timestamp);
      if (Number.isFinite(parsed) && (latest === undefined || parsed > latest)) latest = parsed;
    }
  }
  return latest;
}

export function countRecentIdenticalStallEntries(
  task: Pick<Task, "log">,
  signal: Pick<InReviewStallSignal, "code" | "reason">,
  progressAt?: number,
  /*
  FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615):
  Optional, and every existing caller stays on the log walk. The envelope can answer this WITHOUT the
  log because the walk stops at the first non-matching entry: the run is therefore a property of the
  trailing entries alone, so the writer keys it on the newest trailing stall entry's own code+reason and
  the reader only has to test the live signal against that stored identity. When they agree, "count of
  entries matching the signal" and "count of entries in the stored run" are the same number.
  */
  logProjections?: TaskLogProjectionInput,
): number {
  const trimmedReason = signal.reason.trim();
  const projection = projectionOverride(logProjections);
  if (projection) {
    return countIdenticalStallFromProjection(projection, signal, progressAt).count;
  }
  const reversed = [...(task.log ?? [])].reverse();
  let count = 0;

  for (const entry of reversed) {
    if (!entry.action.startsWith(IN_REVIEW_STALL_LOG_PREFIX)) break;
    if (!matchesStallEntry(entry, signal.code, trimmedReason)) break;
    const observedAt = Date.parse(entry.timestamp);
    if (progressAt !== undefined && Number.isFinite(observedAt) && progressAt > observedAt) break;
    count += 1;
  }

  return count;
}

/**
 * The clause the engine's stall-deadlock park sentence puts before the reason it froze the card on.
 *
 * Kept as a named constant because a second copy of this fragment would silently blind the prior-park
 * counter below: the counter reads the reason back OUT of a park line, so a reworded park sentence is a
 * measurement change wearing an authoring change's clothes.
 */
const IN_REVIEW_STALL_DEADLOCK_REASON_MARKER = "last reason: ";

/*
FNXC:ReviewStallDisposition 2026-11-04-05:26 (RUFU-398):
Answers one operator question that was previously answerable only by reading task mirrors by hand: did
THIS stall episode already park this card, and was a merge ever attempted since the last park?

DELIBERATELY the opposite walk of `countRecentIdenticalStallEntries` above, and that is not an oversight.
The counter there breaks at the first non-matching entry because a *run* is a property of the trailing
entries (its own RUFU-615 block records why the log projection can answer it). A park is not a run: park
lines sit far apart, separated by the surfaced lines of the following episode, so a trailing-run walk
over park lines can only ever answer 0 or 1. This helper therefore scans the ENTIRE log and counts every
match, and takes no `progressAt` reset and no projection envelope — the only caller reads the fenced
row, which carries the whole log, and an episode's park history must survive whatever surfaced since.

Matching mirrors the private surfaced-entry matcher's strictness on purpose (same code, and the reason
compared after trim by STRICT equality), and deliberately does not reuse or widen it: that matcher is
gated on the surfaced prefix, and a park line carries a count-varying clause between the code and the
reason, so the reason is neither the start of the tail nor the whole tail. The marker is located with
`lastIndexOf` so a reason that itself quotes the phrase cannot shift the split. It is NOT a release
detector: clearing the pause is not a release — a release counts only once a merge attempt actually ran,
which is what the caller's `mergeRetriesAtPark` half of the same reading records.

The caller-side drift guard is behavioral: the engine's episode test counts the engine's OWN authored
park line, so a park sentence that stopped carrying this marker fails a test rather than quietly
under-counting.
*/
export function countPriorStallDeadlockParks(
  task: Pick<Task, "log">,
  signal: Pick<InReviewStallSignal, "code" | "reason">,
): number {
  const prefix = `${IN_REVIEW_STALL_DEADLOCK_LOG_PREFIX}${signal.code}]: `;
  const trimmedReason = signal.reason.trim();
  let count = 0;

  for (const entry of task.log ?? []) {
    if (!entry.action.startsWith(prefix)) continue;
    const markerAt = entry.action.lastIndexOf(IN_REVIEW_STALL_DEADLOCK_REASON_MARKER);
    if (markerAt < 0) continue;
    const recordedReason = entry.action.slice(markerAt + IN_REVIEW_STALL_DEADLOCK_REASON_MARKER.length).trim();
    if (recordedReason !== trimmedReason) continue;
    count += 1;
  }

  return count;
}

function matchesStallEntry(entry: TaskLogEntry, code: InReviewStallCode, reason: string): boolean {
  const prefix = `${IN_REVIEW_STALL_LOG_PREFIX}${code}]:`;
  if (!entry.action.startsWith(prefix)) return false;
  const rawReason = entry.action.slice(prefix.length).trim();
  return rawReason === reason;
}

export function getInReviewStallReason(
  task: Pick<Task, "column" | "paused" | "status" | "error" | "steps" | "workflowStepResults" | "worktree" | "mergeDetails" | "mergeRetries" | "updatedAt">
    /* FNXC:ZeroCommitWorkspaceDelivery 2026-09-30-20:52 (RUFU-451): forwards the zero-commit delivery
    authorization to the merge authority below so this classifier and the door cannot disagree. */
    & Partial<Pick<Task, "humanMergeApproval" | "noCommitsExpected">>
    /* FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641): the re-route register the owed-verdict arm
     * reads below. OPTIONAL on purpose: every existing caller keeps its exact input shape, and a caller that
     * passes no `sourceMetadata` gets today's row-ledger-only answer rather than a false exhaustion. */
    & Partial<Pick<Task, "sourceMetadata">>
    & { id?: string },
  context: InReviewStallContext = {},
): InReviewStallSignal | undefined {
  /*
  This classifier had NO seam while its two siblings did, so one decorated row could have
  `inReviewStalled` resolved and `inReviewStall` literal — one row, two lane answers.
  */
  const inReviewLane = (context.reviewColumns ?? LEGACY_REVIEW_LANES).has(task.column);
  if (!inReviewLane || task.paused === true) {
    return undefined;
  }

  if (context.autoMerge === false) {
    return undefined;
  }

  const now = context.now ?? Date.now();
  const observedAt = new Date(now).toISOString();
  const staleMergingMinAgeMs = context.staleMergingMinAgeMs ?? DEFAULT_STALE_MERGING_MIN_AGE_MS;
  const maxAutoMergeRetries = resolveMaxAutoMergeRetries(context);
  /*
  FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052): set only inside the transient-merge arm
  below, and consumed by the generic `merge-blocker` fallthrough for the SAME status. Declared here
  because two arms of one question must share one measurement — see the arm's FNXC block.
  */
  let mergeLaneLive = false;

  if (task.mergeDetails?.mergeConfirmed === true) {
    return undefined;
  }

  if (task.id && (context.activeMergeTaskId === task.id || context.executingTaskIds?.has(task.id))) {
    return undefined;
  }

  if (task.status === "awaiting-user-review" || task.status === "awaiting-approval") {
    return undefined;
  }

  if (task.status && TRANSIENT_MERGE_STATUSES.has(task.status)) {
    /*
    FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052):
    ARM-SCOPED suppression — only the two merge-owner answers for a transient-status card are
    conditioned (the `transient-merge-status-no-owner` return below AND the generic
    `merge-blocker` fallthrough for this same status, whose sentence is the same false owner claim
    phrased as the door's blocking-status refusal); every OTHER arm keeps its answer, and this is
    deliberately not an early return above the ladder (the `merge-retries-exhausted` arm below is the
    in-file precedent for arm-scoped suppression). Measured incident (STAS-458, 2026-11-15):
    a live clean-room merge — merger agent-log tool rows seconds old and a live `pytest` process under
    `.ai-merge/` — still surfaced `transient-merge-status-no-owner`, because `updatedAt` is untouched
    for a whole clean-room suite and both owner queue signals were empty for the whole body (Step 1
    measurement: the durable row is never written by the standard dispatch path, and the in-process
    claim empties at the abort/deadline/restart seams while the footprint survives).

    The liveness answer is a MEASUREMENT, not a presumption: the broader pending predicate
    (`mergeLanePending`) or a merger agent-log row younger than the shared merging-phase silence
    bound. The bound is the same one the wedged-merge reclaim lane refuses to cross
    (DEFAULT_MERGE_AGENT_LIVENESS_FLOOR_MS = engine DEFAULT_MERGING_PHASE_SILENCE_FLOOR_MS), so the
    two lanes can never disagree about whether a merge is alive. Absent, null, unparseable, or older
    input keeps today's behavior: a genuinely ownerless merge still surfaces.
    */
    const mergeAgentLivenessFloorMs = context.mergeAgentLivenessFloorMs ?? DEFAULT_MERGE_AGENT_LIVENESS_FLOOR_MS;
    const lastMergeActivityMs = context.mergeAgentLastActivityMs;
    mergeLaneLive =
      context.mergeLanePending === true
      || (
        typeof lastMergeActivityMs === "number"
        && Number.isFinite(lastMergeActivityMs)
        && lastMergeActivityMs > 0
        && now - lastMergeActivityMs < mergeAgentLivenessFloorMs
      );
    const updatedAtMs = Date.parse(task.updatedAt);
    const activationFloorMs = getActivationFloorMs(context);
    const effectiveUpdatedAtMs = Number.isFinite(updatedAtMs)
      ? activationFloorMs !== undefined ? Math.max(updatedAtMs, activationFloorMs) : updatedAtMs
      : Number.NaN;
    if (!mergeLaneLive
      && Number.isFinite(effectiveUpdatedAtMs) && Math.max(0, now - effectiveUpdatedAtMs) >= staleMergingMinAgeMs) {
      const minutes = Math.max(1, Math.floor(staleMergingMinAgeMs / 60_000));
      return {
        code: "transient-merge-status-no-owner",
        reason: `In transient '${task.status}' state with no active merger for >= ${minutes} min`,
        observedAt,
      };
    }
  }

  const mergeRetries = task.mergeRetries ?? 0;
  if (mergeRetries >= maxAutoMergeRetries) {
    return {
      code: "merge-retries-exhausted",
      reason: `Auto-merge retries exhausted (${mergeRetries}/${maxAutoMergeRetries}) without confirmed merge`,
      observedAt,
    };
  }

  /*
  FNXC:MergeRetryAdmission 2026-09-20-02:17:
  A fully completed review card with no status, active owner, admitted retry, or
  terminal error is not an idle healthy state. Wait for the existing stale-merge
  threshold so a normal handoff is not badged, then expose the board/engine
  disagreement through the shared hydration signal rather than a dashboard-only
  inference. Zero-step cards remain excluded because they do not prove execution.
  */
  /*
  FNXC:HumanMergeApproval 2026-11-02-10:30 (RUFU-446): the operator wait outranks the completed arm.

  Requirement (unchanged since FN-514 `1c26d7a8ee`, restated in `merge/human-merge-approval.ts`:
  "It is a typed human WAIT, never a failure: callers classify it with `isHumanMergeApprovalBlocker`
  and must not park the card, burn a retry budget or trigger an automatic replan"): a card whose only
  outstanding fact is an armed delivery lock, a rejection owing corrections, or an unsettled `create-pr`
  transfer hold may never be counted toward the deadlock ladder. The same contract ships as operator
  documentation — `docs/workflow-steps.md` -> "Human delivery hold (FN-514)" -> **It is not a stall.**
  names this exemption and predicts this exact failure ("the sweep would record the same blocker every
  poll and eventually pause and fail a card") — written by `1c26d7a8ee` and never amended since, so the
  drift below contradicted a written contract, not an inference.

  Why the exemption below was not enough: it sits inside `if (mergeBlocker)`, so it is only ever
  consulted after every structural arm has already answered. The completed arm added by FN-9317
  `706c155609` (a line that is NOT a descendant of FN-514) landed ABOVE that scan in the sync merge
  `2c09516986`, and an armed lock satisfies the completed arm verbatim — all steps done, `status:
  null`, no error, `mergeRetries: 0`, stale `updatedAt`. So a deliberately patient operator's card was
  badged `completed-review-status-none` every `taskStuckTimeoutMs` and terminalized at
  `inReviewStallDeadlockThreshold`, which is the exact ~100-minute failure this file was written
  against. No commit ever ruled on that precedence; the merge produced it.

  SCOPE OF THE EXEMPTION — arm-scoped, deliberately NOT an early return above the completed block:
  a context-free `return undefined` there would also pre-empt every arm below it, and those arms are
  reachable for a locked card TODAY because `getTaskMergeBlocker` evaluates the lock LAST, after the
  lane / pause / blocking-status / incomplete-steps / pre-merge-approval arms. A locked card therefore
  KEEPS its current classification whenever the door refusal is stronger than the lock: `status:
  "failed"` carrying a terminal provider error still reports `non-retryable-provider-error`, a missing
  checkout still reports `no-worktree-no-merge-confirmed`, an exhausted retry budget still reports
  `merge-retries-exhausted`, and a non-human refusal still reports `merge-blocker`. An operator cannot
  act on any of those by deciding; the wait is exempt only where the wait IS the whole refusal. The
  boundary is pinned, not implied, by `packages/core/src/__tests__/in-review-stall.test.ts`.
  */
  const operatorWaitIsTheWholeRefusal = isHumanMergeApprovalBlocker(getHumanMergeApprovalBlocker(task));

  /*
  FNXC:VerdictlessSkippedGate 2026-11-12-19:55 (RUFU-657):
  Which required gates reported `skipped` while owing an authored verdict. Resolved once here because
  two consumers need it: the completed-review arm below must not answer first, and the refusal branch
  must name the gate. With no gate ids resolved (the results-only fallback callers keep) this is the
  empty set, so every such caller stays byte-identical.
  */
  const owedVerdictGates = findOwedVerdictRequiredPreMergeGates(task, { requiredPreMergeStepIds: context.requiredPreMergeStepIds });

  const updatedAtMs = Date.parse(task.updatedAt);
  const completedSteps = task.steps.length > 0
    && task.steps.every((step) => step.status === "done" || step.status === "skipped");
  if (
    !operatorWaitIsTheWholeRefusal
    && owedVerdictGates.length === 0
    && completedSteps
    && task.status == null
    && !task.error
    && mergeRetries === 0
    && Number.isFinite(updatedAtMs)
    && Math.max(0, now - updatedAtMs) >= staleMergingMinAgeMs
  ) {
    const minutes = Math.max(1, Math.floor(staleMergingMinAgeMs / 60_000));
    return {
      code: "completed-review-status-none",
      reason: `Completed review task has no merge owner or status for >= ${minutes} min`,
      observedAt,
    };
  }

  if (!task.worktree && task.mergeDetails?.noOpMerge !== true) {
    return {
      code: "no-worktree-no-merge-confirmed",
      reason: "No worktree on disk and merge not confirmed",
      observedAt,
    };
  }

  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-21:05 (this reported EVERY healthy review card as stalled):
  Forward the resolved lanes. This function had already satisfied its OWN lane check above using
  `context.reviewColumns`, then called getTaskMergeBlocker without them — so the helper re-ran its
  identity check against the literal `in-review` and, on a renamed board, returned
  `task is in 'signoff', must be in 'in-review'` for a perfectly healthy card.

  That string was then surfaced as `{ code: "merge-blocker" }`, i.e. a stall reason naming a column
  the board does not have — for every card in review. Worse than silence: the operator gets a wall of
  false stalls, each citing a lane that does not exist.

  The outer question was resolved and the inner one was not — the same half-conversion recorded at the
  helper itself for moves.ts, and fixed in #2963/#2964 for the merge paths.
  */
  const mergeBlocker = getTaskMergeBlocker(task, {
    reviewColumns: context.reviewColumns,
    requiredPreMergeStepIds: context.requiredPreMergeStepIds,
  });
  if (mergeBlocker) {
    /*
    FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217 hazard 1 — deferral classes never park):
    With gate ids forwarded, the approval-evaluation blockers become visible to this classifier for
    the first time. The not-run sentence must not become a stall signal: the door raises
    `PreMergeStepsNotRunError` (a deferral that never burns merge retries) and FN-9243's reseed lane
    owns seeding the gate — a card whose earliest gate simply has not run yet is waiting on
    scheduled work, not deadlocked. Without this arm, forwarding ids would have made every card
    between "entered review" and "first gate ran" accumulate stall counts toward the deadlock park.
    */
    if (isPreMergeStepsNotRunBlocker(mergeBlocker)) {
      return undefined;
    }
    /*
    FNXC:HumanMergeApproval 2026-09-17-22:32:
    FN-514 P0 remediation — A CARD WAITING FOR ITS OPERATOR IS NOT STALLED.

    This classifier already exempts `awaiting-user-review`, `awaiting-approval` and `autoMerge:false`
    for exactly this reason, but the new per-card delivery lock arrives as a merge BLOCKER, so a
    locked card fell through to `{ code: "merge-blocker" }`. `surfaceInReviewStalls` then logged an
    identical observation every `taskStuckTimeoutMs` (10 min by default) and, at
    `inReviewStallDeadlockThreshold` (10), applied `paused: true` + `status: "failed"` — so a card
    deliberately held for a human decision failed itself after roughly 100 minutes of patience, and
    the decision panel then disappeared because a paused task reports `blocked`.

    Both waits are exempt: « awaiting a decision » (including the `create-pr` transfer hold, which
    reports the same blocker) and « a rejection owes corrections ». Neither is a deadlock: each ends
    on an operator action or on the correction the graph publishes, and neither may be auto-paused,
    auto-failed, or counted toward the deadlock ladder.
    */
    if (isHumanMergeApprovalBlocker(mergeBlocker)) return undefined;
    /*
    FNXC:ReviewRevisionWait 2026-09-29-14:12 (RUFU-280):
    A REVIEW THAT AUTHORED A `REVISE` VERDICT CREATED WORK; IT DID NOT STOP THE CARD.

    `isHumanMergeApprovalBlocker` above exempts only the two OPERATOR rejection sentences, so the
    review-agent revision lane fell straight through to `{ code: "merge-blocker" }` below. This classifier
    is not the only consumer of that code — `self-healing.ts`'s in-review stall ladder logs one identical
    observation per `taskStuckTimeoutMs` (10 min by default) and at `inReviewStallDeadlockThreshold` (10)
    writes `paused: true` + `pausedReason: "in-review-stall-deadlock"` + `status: "failed"`. Measured at
    defaults, an authored revision terminalized its own card after ~100 minutes of the executor doing
    exactly what the reviewer asked for.

    Unlike the two exemptions around it, this arm RETURNS rather than suppressing the signal: the state is
    genuinely reportable, only the park is withheld (see `InReviewStallCode`). The bound is this predicate's
    own second clause rather than a new counter — the moment no step is pending any more, or the authored
    row ages past `REVIEW_REVISION_PARK_DEFER_HORIZON_MS`, this arm falls through to the ordinary
    classification and the already-accumulated count parks on the next pass. A card whose remediation was
    silently dropped is therefore still terminalized; it is only ever terminalized later than the
    corrections it is waiting on.

    FNXC:ReviewRevisionWaitHorizon 2026-11-05-18:05 (RUFU-447): the second clause now reads ANY pending
    step, not only a step carrying `remediation` provenance, because a reviewer who named the work in the
    verdict's notes — or an executor that died before the remediation append landed — leaves exactly this
    card with work owed and no provenance. The horizon is what keeps that widening from becoming an
    indefinite reprieve, and the clock threaded in below is the classifier's own `now`, so the horizon and
    `observedAt` are one measurement rather than two.

    `getTaskMergeBlocker` is evaluated first so the awaiting state is still anchored to a real refusal — a
    card with pending remediation and a clear merge door needs no explanation at all.
    */
    if (isAwaitingReviewRevision(task, { nowMs: now })) {
      return {
        code: "awaiting-review-revision",
        reason: AWAITING_REVIEW_REVISION_STALL_REASON,
        observedAt,
      };
    }

    /*
    FNXC:VerdictlessSkippedGate 2026-11-12-19:55 (RUFU-657):
    THE REFUSAL THAT HAD NO OWNER. A required gate whose latest row is `skipped` with no verdict, no
    honest not-run reason and no audited waiver produces the gate-named approval refusal above — the
    door refuses, so the card is genuinely blocked, and the completed-review arm above is a lie about
    it ("review finished, nothing merged" describes a card whose review never reported).

    ORDER, and why each arm above still outranks this one:
    - the not-run suppression stays first: with TWO required gates, one never run and one owed, the
      door names the never-run gate and FN-9243's seed lane owns that crossing. Naming a stall for the
      owed gate while the real refusal is a scheduled crossing would re-create the false-stall class
      that suppression was written to stop.
    - FN-514's human wait outranks it: an operator decision pending is not an engine problem.
    - an authored `REVISE` outranks it: a review that asked for corrections created work, and the owed
      row here carries no verdict, so the two cannot describe the same row.
    Everything below this point (the provider-error arm, the plain `merge-blocker` fallthrough) is what
    this arm replaces FOR THIS SHAPE ONLY — the fallthrough is why silence looked like a routine
    merge-blocker that every lane had already decided to ignore.
    */
    if (owedVerdictGates.length > 0) {
      const gateId = owedVerdictGates[0]!;
      /*
      FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641): TWO ledgers, because a verdict-less gate row can
      carry its own history only if the waiver lane wrote it. `countOwedVerdictRequiredGateAttempts` grows from
      `priorAttempts`, which the seed lane never writes (the re-route bound forbids touching a gate result row),
      so a `skipped` row the waiver never touched answers 1 and would stay `rerun-armed` forever while the engine
      re-seeded it at the register's cadence. The register is that half's only charge, so exhaustion is proven by
      EITHER ledger.

      FNXC:OwedVerdictSkipExhaustion 2026-12-02-13:16 (RUFU-641 round 12, measured correction): an earlier draft
      of this note claimed both live exemplars counted 1 forever, and that was wrong. Measured 2026-12-02T13:14Z:
      RUFU-641's `code-review` row (skipped, verdict-less, no `bypassedBy`, since 2026-11-30T05:25:49Z) carries an
      `automatedStaleCallbackWaiver` plus TWO verdict-less `failed` priors, so the row ledger already answers 3,
      at the limit, and `rerun-exhausted` fires from the row alone; RUFU-947 (since 2026-11-23T17:02:05Z) carries
      one prior, answers 2, and is correctly `rerun-armed`. The register therefore binds the waiver-less half, not
      the exemplars. The wording says "budget spent inside the current window" rather than "attempts exhausted"
      because the window rolls: a card that stops re-routing is released by time, and this arm must never imply a
      lifetime ceiling ran out.
      */
      const rowAttempts = countOwedVerdictRequiredGateAttempts(task, gateId);
      const reRoutesInWindow = countMergeGateReroutesInWindow(task, now);
      const exhausted = rowAttempts >= OWED_VERDICT_GATE_RERUN_ATTEMPT_LIMIT
        || reRoutesInWindow >= MAX_MERGE_GATE_REROUTES_PER_WINDOW;
      return {
        code: exhausted ? "rerun-exhausted" : "rerun-armed",
        reason: exhausted
          ? `Required pre-merge gate '${gateId}' refused to report a verdict and carries no waiver; its bounded re-run budget is spent (${Math.max(rowAttempts, reRoutesInWindow)} attempts or accepted re-seeds inside the current window) — the operator's audited bypass is the remaining remedy`
          : `Required pre-merge gate '${gateId}' refused to report a verdict and carries no waiver; a bounded re-run of that gate is owed`,
        observedAt,
      };
    }
    if (mergeBlocker.startsWith(FAILED_TASK_MERGE_BLOCKER_PREFIX)) {
      const error = mergeBlocker.slice(FAILED_TASK_MERGE_BLOCKER_PREFIX.length).trim();
      if (classifyProviderError(error) === "non_retryable") {
        return {
          code: "non-retryable-provider-error",
          reason: `Terminal provider error: ${error}`,
          observedAt,
        };
      }
    }

    /*
    FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052):
    The generic fallthrough for a transient-status card whose merge lane is measurably live reports
    the SAME false owner claim as the suppressed transient arm — `task is marked 'merging'` IS the
    door's blocking-status refusal of the in-flight status, i.e. "this merge status has no owner",
    phrased by the merge door instead of by the stall ladder. Suppressing only the transient return
    would move the false observation to this code and park the healthy card at the threshold exactly
    as before, so the two merge-owner answers for this status are suppressed together, on the one
    measurement computed in the transient arm above. The specific arms above keep their answers for
    every card (human wait, authored revision, owed-verdict gates, terminal provider error), and
    `merge-retries-exhausted` — which sits ABOVE this point — still fires on an exhausted budget.
    */
    if (task.status && TRANSIENT_MERGE_STATUSES.has(task.status) && mergeLaneLive) {
      return undefined;
    }

    return {
      code: "merge-blocker",
      reason: mergeBlocker,
      observedAt,
    };
  }

  return undefined;
}

function getActivationFloorMs(context: InReviewStallContext): number | undefined {
  if (typeof context.engineActiveSinceMs !== "number" || !Number.isFinite(context.engineActiveSinceMs)) {
    return undefined;
  }

  return context.engineActiveSinceMs + Math.max(0, context.engineActivationGraceMs ?? 0);
}
