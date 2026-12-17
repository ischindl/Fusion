import {
  CODE_REVIEW_GROUP_ID,
  completeReviewerRunForTask,
  formatReviewCapabilityDeclineReason,
  hasWorkflowRoleCapability,
  invalidateReviewerRunsForTask,
  IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
  isEphemeralAgent,
  laneCapabilityDeclinePolicy,
  listReviewerRunsForTask,
  latestTaskEnteredReviewAt,
  openReviewerRunForTask,
  resolveLifecycleColumns,
  resolveWorkflowIrForTaskWithProvenance,
  isEngineLossReviewerRun,
  isEpochClosedReviewerRun,
  isNoUsableModelReviewerRun,
  noUsableModelReprobeDelayMs,
  REVIEWER_RUN_BUDGET_REVIVAL_REASON_PREFIX,
  REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX,
  reviewerRunLaneDeclineSignature,
  hasRecordedCodeReviewVerdict,
  isCodeReviewExcluded,
  hasNoCommitReviewExclusion,
} from "@fusion/core";
import type {
  Agent,
  AgentHeartbeatRun,
  AgentStore,
  ReviewerRunRow,
  Task,
  TaskStore,
  WorkflowIr,
  WorkflowSelectionCache,
} from "@fusion/core";
import type { HeartbeatMonitor } from "../agent-heartbeat.js";
import { createLogger } from "../logger.js";
import { isTaskRoutedToThisNode } from "../node-task-scope.js";
import { classifyReviewVerdictSurface } from "../review/review-verdict-surface.js";
import {
  narratesWithheldVerdictSurface,
  withheldVerdictSurfaceParkLine,
} from "../review/review-verdict-surface-notice.js";
import {
  countOptionalStepRevisionAttempts,
  optionalStepRevisionLogOutcome,
  REVIEW_DISPATCH_BUDGET_KEY,
} from "../executor/optional-step-revision.js";
import { heartbeatWakeDeclinedBeforeSession } from "../agents/heartbeat-session-decline.js";
import { codeReviewWaiverSatisfiesGate } from "../workflows/review-gate-parity.js";
/*
FNXC:ReviewNothingToReview 2026-12-16-04:22 (RUFU-1263):
The delivery question the review lane was missing. The classifier module owns the ONE implementation; the
sweep and the wake seam both consume it so they cannot disagree about the same card. The audit emit and the
synthetic run id are the shipped bounded seams (FN-9175 / RUFU-430 domain discipline).
*/
import {
  resolveReviewDeliveryState,
  type ReviewDeliveryCensus,
  type ReviewDeliveryState,
} from "../review/review-delivery-state.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import {
  clearReviewDispatchDeclineSignature,
  recordReviewDispatchDecline,
} from "./review-dispatch-decline-audit.js";
import {
  recordReviewBudgetRevival,
  reviewBudgetFailureKind,
} from "./review-budget-revival-audit.js";

/** Re-exported so the sweep, its tests, and the restart route share one literal for the budget's History key. */
export { REVIEW_DISPATCH_BUDGET_KEY } from "../executor/optional-step-revision.js";

/*
FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205):
Before this sweep, review work began ONLY inside a reviewer agent's own heartbeat procedure, so
the start latency of every review was that agent's patrol interval (6 h for the live reviewer) —
and a card moved into review between patrols waited hours, or never, if no patrol ever saw it.
Eligibility here is derived from committed state each tick (lane + paused + ledger + live run),
never from process memory, so a restart re-derives the same decisions. The ledger row opened
before dispatch is the idempotency key: `task_reviewer_runs_live_unique` makes a second
concurrent attempt a no-op.
*/

const log = createLogger("ReviewDispatchSweep");

/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
The shared store-drop classifier: the review dispatcher, the scheduler sweep, and the heartbeat lane ask one
question about a caught error and must get one answer. `EMPTY_UNREADABLE` keeps `resolveReviewSlot` allocation
free on the overwhelmingly common tick where no probe failed.
*/
import { reportStoreDrop } from "../observability/store-drop-observation.js";

const EMPTY_UNREADABLE: ReadonlySet<string> = new Set<string>();

/**
 * FNXC:ReviewDispatch 2026-10-02-16:40: how often one project's reviewer-configuration gap may repeat. Five
 * minutes keeps a genuine gap visible (~60 lines/day/project) without drowning the per-card outcome lines.
 */
const DEFAULT_E4_LOG_COOLDOWN_MS = 5 * 60_000;

/** Matches the scheduler's own poll cadence; one shared tick, not a competing timer. */
export const DEFAULT_REVIEW_TICK_MS = 15_000;

/**
 * A card can be mid-handoff when a tick observes it (the completion handoff moves it into
 * review in its own transaction). Two ticks is enough to settle and is 2,880x below the
 * 86,400,000 ms observation threshold this sweep replaces.
 * FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review C5): the dispatch bound this
 * grace window feeds is grace + at most one tick — a card that enters right after a tick
 * waits up to 30 s + 15 s = 45 s, not one interval. The grace settles handoffs; the tick
 * cadence bounds discovery.
 */
export const DEFAULT_REVIEW_GRACE_MS = 30_000;

/**
 * `executeHeartbeat` inserts the backing `agent_runs` row in-process, so a live ledger row with
 * no visible session after this long means the dispatch never produced work (bucket B6). A
 * reviewer session that is genuinely working shows an active run, so it is never judged here.
 */
export const DEFAULT_REVIEW_START_LATENCY_MS = 120_000;

/** Bounded re-dispatch attempts per card before the sweep parks it and stops retrying. */
export const DEFAULT_REVIEW_MAX_ATTEMPTS = 3;

/*
FNXC:ReviewLanePool 2026-10-03-21:23 (RUFU-530):
This was 1, which combined with `resolveReviewerPool`'s old "exactly one reviewer" rule made the review lane's
host-wide concurrency exactly one. Measured on the saneca board: 18 cards sat in review behind a single enabled
reviewer (`Tester`), draining at 6 reviews/hour while `moves/30m` fell to 1. The real bound is not this number —
it is the pool of enabled reviewers, because a reviewer runs one session at a time (`startRun` fails the active
run before starting a new one). So this is now only a ceiling ABOVE the pool: a project with one reviewer still
dispatches at most one card per tick, a project with three gets three. Raising it changes nothing for the 12
projects that have one enabled reviewer and unblocks any project that configures more.
*/
export const DEFAULT_MAX_DISPATCHES_PER_TICK = 4;

export type ReviewDispatchClass =
  /** B1 — no ledger row at all: reviewer work never began. */
  | "never-dispatched"
  /** B2 — a verdict is recorded; applying it belongs to the lane, not to a new dispatch. */
  | "verdict-recorded"
  /** B3/B6 — an attempt ended unfinished, or began and produced no session. */
  | "stalled-attempt"
  /** B4 — an open attempt corroborated by a live reviewer session on this exact card. */
  | "review-in-flight"
  /*
  FNXC:ReviewDispatchRefusal 2026-10-15-17:24 (RUFU-682):
  A lane that REFUSES the card on capability grounds is not a lane that is busy. Before this bucket existed the
  refusal was reported as `reviewer-busy` (SANE-484: `Dispatching review of SANE-484 to agent-0031e775 (attempt 24…)`
  → `declined bound task … has roles "reviewer"; implementation task …` → `reviewer-busy … (attempts=24)`), so the
  board looked congested while the real state was a deterministic mismatch nobody could see, and every ~40 minutes
  the identical attempt repeated. This bucket is the named, countable refusal that stops routing to the declined
  binding; it is NOT a lifecycle move — the card stays in its lane with its branch, worktree, and step progress.
  */
  /** RUFU-682 — every enabled reviewer already refused this card on capability grounds; re-dispatch repeats it. */
  | "capability-declined"
  /** B5 — the residual when attempts ran out: surfaced, then left alone. */
  | "parked"
  /** E1 — deliberate no-code-review intent (review level 0 or an explicit step opt-out). */
  | "excluded-review-level"
  /** E2 — paused. */
  | "excluded-paused"
  /** E3 — the reviewer itself recorded that there was nothing to review. */
  | "nothing-reviewable"
  /*
  FNXC:ReviewNothingToReview 2026-12-16-04:24 (RUFU-1263):
  NO reviewer session was ever owed one: the card's branch is provably contained in the integration branch
  with zero outstanding commits AND its enabled pre-merge gates hold zero recorded results. E3
  `nothing-reviewable` means a reviewer RECORDED there was nothing to review; this means the payload never
  existed (measured: RUFU-1242, branch at the main tip, nine `reset: moving to <main tip>` reflog entries,
  zero commits ever authored, three reviewer sessions burned on 2026-11-30). It is NOT a lifecycle move: the
  card stays in its lane with its branch, worktree, and step progress, and its named recovery owner is
  execution re-entry (the operator Retry / `fn_task_retry` surface). Both buckets stay reachable and distinct.
  */
  | "nothing-to-review"
  /** E4 — no enabled reviewer exists to route to (zero pool; several is now supported). */
  | "no-reviewer"
  /** The reviewer is mid-session on a different card; a second start would kill it. */
  | "reviewer-busy"
  /*
  FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
  B7 — the provider answered EVERY candidate model with the same availability refusal ("Model is unavailable",
  measured on RUFU-540 / RUFU-366, 2026-11-08/09). This is infrastructure, not a review outcome: the card waits
  on a bounded, ANNOUNCED backoff derived from the terminal ledger rows that carry the no-usable-model witness,
  and the dispatch attempt budget is NEVER charged for it (the exemption in `unfinishedAttempts`). The bucket
  can never route to `parked` — RUFU-532's budget revival stays unreachable for this class by construction.
  Past the backoff window the card falls through to the ordinary exhausted-ledger arms and re-probes.
  */
  | "no-usable-model-backoff"
  /** Inside the grace window after the card entered the lane. */
  | "awaiting-handoff";

export interface ReviewDispatchDecision {
  /** The named bucket this card lands in; every review-lane card gets exactly one. */
  bucket: ReviewDispatchClass;
  /** Open a fresh attempt. Set for B1 and for an in-budget B3/B6. */
  dispatch: boolean;
  /** Supersede the current live row before dispatching, to free the live-slot index. */
  supersedeFirst: boolean;
  /** Next attempt number to record (1 for a never-dispatched card). */
  nextRound: number;
}

/*
FNXC:ReviewDispatchRefusal 2026-10-15-17:26 (RUFU-682):
The ledger already knew WHO refused and WHY (the decline witness names the lane and its policy signature); what
was missing is the derivation the routing decision needs. Matched per (lane, signature), never by signature alone:
two reviewers can share a policy signature, and a refusal by lane A is not a refusal by lane B — B has never been
asked. The signature comparison is what keeps the refusal liftable: an operator who edits the lane's roles or
assignment policy changes its signature, the recorded refusal stops matching, and the next tick routes again.
No timer, no manual row edit, and no state for a sweep to forget on restart.

FNXC:LaneCapabilityWake 2026-10-22-15:45 (RUFU-766):
Signature equality alone was not enough, because the refusal it honours was sometimes minted by the WRONG BAR.
Until RUFU-766 the heartbeat wake scored a review-lane card with the implementation predicate, so a reviewer-only
lane refused reviews it was fully capable of performing, and the witness then bound that refusal indefinitely:
measured on rtm3, KUBE-027/182/185/187 are `capability-declined` with zero new `declined bound task` lines in 45
minutes of logs — the sweep is honouring a refusal whose cause never existed, and the only signature change that
would lift it is granting the reviewer the executor role.

So a recorded refusal binds only while the lane still FAILS the bar it was refused by. A lane that carries the
`reviewer` tag today cannot be refusing this card on review-capability grounds, which voids the product-caused
witnesses without touching a row and without weakening the ratchet for a genuine refusal (a lane that truly
cannot review still binds, signature permitting).
*/
/**
 * The reviewers in `pool` whose CURRENT policy signature equals the one their refusal was recorded under AND
 * who still fail the review bar. `reviewCapableByAgent` is optional so a caller that has not resolved the
 * capability keeps the pre-RUFU-766 behaviour of honouring every signature-matched refusal.
 */
export function declinedReviewersForTask(
  rows: ReviewerRunRow[],
  policySignatureByAgent: ReadonlyMap<string, string>,
  reviewCapableByAgent?: ReadonlyMap<string, boolean>,
): Set<string> {
  const declined = new Set<string>();
  for (const row of rows) {
    const signature = reviewerRunLaneDeclineSignature(row);
    if (signature === null) continue;
    if (reviewCapableByAgent?.get(row.reviewerAgentId) === true) continue;
    if (policySignatureByAgent.get(row.reviewerAgentId) === signature) declined.add(row.reviewerAgentId);
  }
  return declined;
}

export interface ReviewDispatchTickResult {
  dispatched: string[];
  classes: Record<ReviewDispatchClass, number>;
}

/** A review-lane card plus the board its workflow resolution named, which the ledger row records. */
interface ReviewDispatchCandidate {
  task: Task;
  boardId: string;
  /** Committed `task:entered-review` time, or null for pre-0082 entries (updatedAt is the fallback then). */
  enteredReviewAt: string | null;
}

export interface ReviewDispatchSweepOptions {
  store: TaskStore;
  agentStore: AgentStore;
  heartbeatMonitor: HeartbeatMonitor;
  tickMs?: number;
  /*
  FNXC:ReviewDispatch 2026-10-02-16:40 (RUFU-479 follow-up on RUFU-478):
  The sweep runs once per project runtime, but its log line carried no project, so a production log with 68
  `E4: no enabled reviewer agent exists` lines could not be read as either "the review lane is dead" or "half
  the projects are unconfigured" — and it was filed as the former. Measured: 12 of 24 projects on this host
  have no enabled reviewer agent at all, so E4 is true for them and irrelevant for the other 12. Attribution
  is the whole difference, so the sweep now names its project on every line.
  */
  /** Project identity for log attribution; defaults to the store's own project. */
  projectId?: string;
  /** Injectable clock, so the E4 rate limit is testable without waiting out a cooldown. */
  now?: () => number;
  /** How often a reviewer-configuration gap may repeat in the log. Default 5 minutes. */
  e4LogCooldownMs?: number;
  graceMs?: number;
  startLatencyMs?: number;
  maxAttempts?: number;
  maxDispatchesPerTick?: number;
  /**
   * How many times the sweep may retire an exhausted verdict-less epoch on its own (RUFU-532 step 2).
   * Default 1 — one automatic second chance per review episode; an operator Retry re-arms it.
   */
  maxBudgetRevivals?: number;
}

/**
 * A finished attempt that left no verdict — a crash, a refused start, or a superseded zombie —
 * is what the retry budget counts. Approve/revise/skipped attempts achieved their purpose, so
 * counting them would let a long-lived card exhaust its budget on healthy reviews.
 *
 * FNXC:ReviewLaneDispatch 2026-10-05-00:24 (RUFU-559):
 * An attempt the engine orphaned was never an attempted review, so it must not spend the card's anti-loop
 * budget. Without this exemption the RUFU-559 reconcile would be worse than leaving the zombie: closing the row
 * turns "stranded, cannot dispatch" into "attempts spent, parked forever". The exemption is keyed on the shared
 * `engine-lost:` reason prefix that sweep writes, not on status or age, and deliberately does NOT exempt the
 * dispatch sweep's own `dispatch-failed:` refusals, which were attempts that reached the point of failing.
 *
 * FNXC:ReviewDispatchRefusal 2026-10-15-17:25 (RUFU-682):
 * A lane-capability refusal is exempt for the same reason, and the exemption is what makes the new bucket the
 * operative authority instead of the counter. The refusal happens BEFORE any session starts, so counting it would
 * (a) burn the card's budget on policy the reviewer never got to exercise, and (b) let the card land in `parked`
 * — "attempts spent" — when the true fact is "this lane cannot take this card", which is the mislabel this card
 * was filed against. Refusals are read as refusals by the binding-routing check below, not as attempts.
 *
 * FNXC:ReviewDispatchBudgetEpoch 2026-11-28-12:08 (RUFU-532):
 * The third exemption is an operator epoch close: attempts made against an evidence set the board has since
 * withdrawn. The dashboard Retry already deletes the `code-review` gate row, so without this the card keeps a
 * budget spent on a review nobody can point to — zero gate rows, `parked`, no dispatcher, no owner. It is keyed on
 * the reasoned invalidation the Retry writes, NOT on `invalidatedAt`: `dispatch()` supersedes the previous attempt
 * on every re-dispatch, so exempting invalidation generally would make `maxAttempts` inert and re-open the
 * unbounded-dispatch polarity RUFU-381 measured. Both guards are asserted in `review-lane-dispatch-sweep.test.ts`.
 *
 * FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
 * Another exemption is the no-usable-model witness, and it is the only one written by the reviewer lane
 * itself rather than by a sweep or an operator. The same reasoning as RUFU-682's lane decline: the attempt died
 * BEFORE any model could be reached, on infrastructure nobody can repair from the card, so charging it would
 * (a) spend the card's budget on an outage and (b) land it in `parked` — "attempts spent" — when the true fact
 * is "the provider refused every model". The exemption keeps the existing clauses byte-identical; the
 * re-probe cadence is the sweep's own announced backoff, not the budget.
 */
function unfinishedAttempts(rows: ReviewerRunRow[]): number {
  return rows.filter(
    (row) =>
      !isVerdictRecorded(row)
      && row.status !== "skipped"
      && !isEngineLossReviewerRun(row)
      && reviewerRunLaneDeclineSignature(row) === null
      && !isEpochClosedReviewerRun(row)
      && !isNoUsableModelReviewerRun(row),
  ).length;
}

/*
FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
The no-usable-model backoff, derived ONLY from terminal ledger rows that carry the witness prefix — never from
a task field, because a field would be reset by paths that must not reset the outage clock (Retry, epoch close).
BASE 15 min, CEILING 4 h, and the doubling formula live in the core ledger module beside the prefix they key on
(SINGLE authority — this resolver consumes them, it does not restate them): an outage costs roughly 6 re-probes
a day at the ceiling instead of 4 a minute, and a card that keeps dying keeps stretching the wait instead of
burning budget. `resolveNoUsableModelBackoff` returns null unless the NEWEST terminal row is itself a witnessed
failure: a later non-witnessed terminal row is a newer fact (a dispatch reached the reviewer and failed for
another reason) and must keep its existing disposition.
*/
export interface NoUsableModelBackoff {
  /** Terminal witnessed rows for this card (the budget the backoff doubles against). */
  attempts: number;
  backoffMs: number;
  /** Wall-clock instant the next re-probe is eligible at (newest witnessed completion + backoff). */
  nextEligibleMs: number;
}

export function resolveNoUsableModelBackoff(
  rows: ReviewerRunRow[],
): NoUsableModelBackoff | null {
  const newest = newestRow(rows);
  if (!newest || newest.completedAt === null || !isNoUsableModelReviewerRun(newest)) return null;
  const witnessed = rows.filter(
    (row) => row.completedAt !== null && isNoUsableModelReviewerRun(row),
  );
  const attempts = witnessed.length;
  const lastCompletedMs = Math.max(
    ...witnessed.map((row) => Date.parse(row.completedAt as string)),
  );
  const backoffMs = noUsableModelReprobeDelayMs(attempts);
  return { attempts, backoffMs, nextEligibleMs: lastCompletedMs + backoffMs };
}

/*
FNXC:ReviewDispatchCapacityWait 2026-11-30-05:04 (review-attempt-accounting):
`reviewer-busy` is a WAIT, and the classifier must answer it with the one thing the caller actually handed it:
the reviewer run the routing layer attached to this card, which belongs to a DIFFERENT card. That is proof no
reviewer in the pool is free this tick — it is not evidence about the card at all.

Measured on RunFusion (`proj_9326d74a133b421a`) 2026-11-30 over a 30-minute window: 38 `reviewer-busy` lines
across 9 cards and 42 `parked` lines across the same 9 cards, highest `attempts=65`, against a pool of TWO
reviewers. The cards flipped between the two dispositions tick by tick, and the flip is the defect: a card with
a live attempt row hit the live-row branch and reported the honest wait, while the same card one tick later —
its row now closed — fell to the exhausted-ledger branch, which consulted no pool state at all and called the
same capacity wait `parked`. `parked` is terminal-until-a-human-retries, so a two-reviewer pool with nine cards
wanting review stopped reviewing them permanently, on a charge it had been accumulating for a queue wait.

The rule this predicate exists to serve: an attempt is charged only for a dispatch that actually reached a
reviewer. A capacity wait must not open a ledger row, must not advance the retry count the budget reads, and
must not be able to produce `parked`. A refusal from a reviewer that DID receive the work (`dispatch-failed:`,
a failed attempt) keeps charging — otherwise `maxAttempts` has no counting class left, which is RUFU-381's
unbounded-dispatch polarity.

Identity, not liveness: `run.taskId` is the same field the live-row arm above compares, and
`resolveReviewSlot` passes `activeRun: null` whenever it found a free reviewer, so `activeRun` naming another
card is exactly "the pool had nobody to give this card to". A run bound to THIS card is not a wait and is
excluded here, which keeps the pre-existing dispositions of the exhausted-ledger branch byte-identical.
*/
function isCapacityWait(activeRun: AgentHeartbeatRun | null, taskId: string): boolean {
  return activeRun !== null && activeRun.taskId !== taskId;
}

/*
FNXC:ReviewDispatchBudgetEpoch 2026-11-28-13:58 (RUFU-532 step 2):
An engine-authored park must not be a dead end (RUFU-380's norm, the one this card's acceptance block cites).
Before this arm the ONLY code able to retire ledger rows was `dispatch()`'s supersession, which a
budget-exhausted card can never satisfy — the park was structurally unescapable, and the card sat in the review
lane with no reviewer, no record and no owner.

The bound is ONE epoch close per review episode, counted from the card's own append-only History under
`REVIEW_DISPATCH_BUDGET_KEY`, and it is deliberately read from a task the caller RE-READS:
`findReviewLaneCandidates` lists with `excludeLog: true` (the `log` jsonb is 42.7% of live row bytes measured
live, RUFU-201), so a bound derived from `candidate.task.log` would read zero attempts on every tick and hand out
a fresh epoch 4 times a minute forever — which is not a bounded revival but the deletion of the budget.
`decideReviewBudgetRevival` refuses an absent or log-less re-read for the same reason: an absent log is not an
empty log.

The operator's Retry re-arms the bound by appending a reset marker (`task-restart-stage.ts`), so the human exit
and the automatic one stay distinguishable in the card's own history.
*/
export const DEFAULT_REVIEW_BUDGET_REVIVALS = 1;

export type ReviewBudgetRevivalDecision =
  | { action: "revive"; attempt: number; limit: number }
  | { action: "refuse"; reason: "paused" | "task-unreadable" | "exhausted"; attempt: number; limit: number };

/**
 * The whole decision, over the re-read card and the revivals already spent. Pure, because the per-tick failure
 * mode it exists to prevent is only assertable without I/O.
 */
export function decideReviewBudgetRevival(input: {
  /** The re-read card, or null when the read failed. `{}` (a listed row with no `log`) is unreadable, not empty. */
  freshTask: Pick<Task, "log"> | null | undefined;
  /** `countOptionalStepRevisionAttempts(freshTask, REVIEW_DISPATCH_BUDGET_KEY, CODE_REVIEW_GROUP_ID)`. */
  attempts: number;
  maxRevivals: number;
}): ReviewBudgetRevivalDecision {
  const limit = Math.max(0, input.maxRevivals);
  const attempt = input.attempts + 1;
  // A re-read carrying no `log` array cannot answer the bound; refusing keeps the budget intact.
  if (!input.freshTask || !Array.isArray(input.freshTask.log)) {
    return { action: "refuse", reason: "task-unreadable", attempt: 1, limit };
  }
  // Both pause authorities mean "do not start reviewer work", so neither is a moment to grant more of it.
  const pausable = input.freshTask as Pick<Task, "log" | "userPaused" | "paused">;
  if (pausable.userPaused === true || pausable.paused === true) {
    return { action: "refuse", reason: "paused", attempt, limit };
  }
  if (input.attempts >= limit) return { action: "refuse", reason: "exhausted", attempt, limit };
  return { action: "revive", attempt, limit };
}

function isVerdictRecorded(row: ReviewerRunRow): boolean {
  return row.completedAt !== null && (row.status === "approve" || row.status === "revise");
}

function newestRow(rows: ReviewerRunRow[]): ReviewerRunRow | null {
  return rows.length > 0 ? rows[rows.length - 1]! : null;
}

/**
 * Pure classification over committed state, in the matrix's first-match order. Keeping it out of
 * the I/O path is what makes every bucket assertable without a live reviewer or engine restart.
 */
export function classifyReviewCard(input: {
  task: Task;
  rows: ReviewerRunRow[];
  activeRun: AgentHeartbeatRun | null;
  reviewerFound: boolean;
  /**
   * RUFU-682 — every reviewer the sweep could route this card to has already declined it on capability grounds.
   * Computed by the caller from the ledger's decline witnesses (`declinedReviewersForTask`), never from a guess.
   */
  capabilityDeclinedForPool?: boolean;
  /**
   * RUFU-872 — the merge authority's OWN verdict that this card's automatic stale-callback waiver satisfies its
   * `code-review` gate over current content. Resolved by `runPass` through `codeReviewWaiverSatisfiesGate`, which
   * asks `evaluatePreMergeApprovals`; never inferable from the step-result field, which is a claim. Absent means
   * "not asked", and not-asked keeps the card a candidate.
   */
  codeReviewWaiverSatisfied?: boolean;
  /**
   * RUFU-1263 — the delivery census for this card, resolved by `runPass` through `resolveReviewDeliveryState`
   * once per candidate per tick. ABSENT means "not asked", and not-asked keeps the card a candidate - exactly
   * RUFU-872's `codeReviewWaiverSatisfied` convention. `proven-zero` is emitted only when BOTH legs were
   * proven (the resolver's zero-I/O gate makes a recorded row answer `has-delivery` before any git read), so
   * the arm below cannot swallow a card that executed or delivered anything.
   */
  reviewDeliveryCensus?: ReviewDeliveryCensus;
  now: number;
  graceMs: number;
  startLatencyMs: number;
  maxAttempts: number;
  /** Committed review-entry time (epoch ms); null falls back to `task.updatedAt` for pre-0082 entries. */
  reviewEnteredAt?: number | null;
}): ReviewDispatchDecision {
  const skip = (bucket: ReviewDispatchClass): ReviewDispatchDecision => ({
    bucket,
    dispatch: false,
    supersedeFirst: false,
    nextRound: 1,
  });

  /*
  FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review C6):
  Every pause authority lands in the same bucket before any dispatch logic: `paused` (engine/
  automation pause) and `userPaused` (the human's own hold) are both "do not start reviewer work".

  FNXC:ReviewLaneDispatch 2026-09-28-08:06 (RUFU-380):
  That blanket made the engine's OWN in-review stall-deadlock park self-sustaining, and on the saneca
  board it is the dominant wedge: 27 `in-review` cards sit `failed` with `completed-review-status-none
  repeated 3× without progress` while their Code Review row is `failed` / `NOT_REVIEWED`, and every tick
  logs `[ReviewDispatchSweep] excluded-paused: SANE-509 (attempts=1) — no reviewer work dispatched`
  (same for SANE-510/512/513). Nothing can produce the missing verdict, so nothing reaches the merge
  door, so the park is re-confirmed forever — 1 lifecycle move in 40 minutes across the whole project.
  A park the engine authored is not an operator stop, the invariant `1da1e59381` already encodes for
  capacity eligibility and stall-park recovery. A human hold (`userPaused`) and every other engine pause
  keep the old meaning. A card whose review genuinely produced a verdict is still protected — the
  recorded-verdict rule below outranks the ledger, so relaxing the pause filter only ever lets through
  cards with NO verdict, which is exactly the work the reviewer lane owes.
  */
  if (input.task.userPaused === true
    || (input.task.paused === true && input.task.pausedReason !== IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON)) {
    return skip("excluded-paused");
  }
  if (!input.reviewerFound) return skip("no-reviewer");
  /*
  FNXC:ReviewVerdictState 2026-10-19-12:20 (RUFU-369):
  E1 is the "this card never asked to be reviewed" bucket, and it now carries a second durable intent: a card
  whose own plan declares `**No commits expected:** true` has, by that contract, no diff to review — the same
  authorization `merge/zero-commit-landing-proof.ts` accepts as "git has nothing to show" and the same flag
  `merge/no-commits-finalize-guard.ts` lets a zero-diff lane finalize WITHOUT an approved code review. RUFU-365
  and RUFU-366 measured the cost of missing it: both carried the flag with zero steps run, were dispatched to
  the reviewer lane anyway, and burned a full session on a review whose subject cannot exist.
  */
  if (isCodeReviewExcluded(input.task) || hasNoCommitReviewExclusion(input.task)) return skip("excluded-review-level");

  const rows = input.rows;
  // An invalidated attempt is history, not work in flight: supersession clears `invalidated_at`
  // but never completes the row, so the live predicate must exclude it explicitly (#3619 review D).
  const live = rows.find((row) => row.completedAt === null && row.invalidatedAt === null) ?? null;
  const nextRound = rows.length + 1;

  /*
  FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205):
  A recorded verdict outranks every ledger signal: the review already happened, so dispatching a
  second one would duplicate a verdict instead of fixing missing work. `pending` is excluded on
  purpose — a step that was dispatched but never received a verdict callback is the defect shape
  (Fusion#1946), and treating it as a verdict would make the sweep blind to exactly the cards it
  exists to rescue.
  */
  /*
  FNXC:HeartbeatReviewVerdict 2026-11-12-20:36 (RUFU-531):
  This line is the contract the new `fn_record_review_verdict` tool is written against, and it is the
  reason that tool must stay the ONLY heartbeat verdict writer. `hasRecordedCodeReviewVerdict` is the
  exact predicate the tool re-checks against the LIVE row before it writes, so the sweep cannot skip a
  card the reviewer failed to record (a refusal leaves the row `pending`, which this predicate excludes
  on purpose) and cannot dispatch a second reviewer over a verdict the lane did record. The tool also
  closes this card's live reviewer-run row, which is what releases the `ledger-*` branches below; when it
  refuses, that row stays live so the next wake re-dispatches instead of parking.
  */
  /*
  FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
  A waived gate counts as verdict-recorded ONLY on the merge authority's own answer, which `runPass` resolves
  once per card per tick before calling this classifier. The lane and the door had drifted apart in both
  directions: `hasRecordedCodeReviewVerdict` could not see a waiver the door had accepted, so this line kept
  handing cards to reviewer sessions whose gate had no surface left to record a verdict on (RUFU-281, RUFU-343,
  post-U10), and RUFU-369's fix closed the other three skip sites and simply missed this one. The boolean
  cannot be forged from the step-result field — the carrier is only consulted inside the predicate, and only
  beside `true` from the merge authority.

  What stays a candidate with a carrier present, all still reaching this line: a card whose content capture
  fails (`git-diff-too-large`, `git-diff-failed`, a reclaimed worktree), a card whose receipt row is missing or
  `revoked`, and a carrier copied onto a newer attempt. The first class is RUFU-475's and gets no deadline here.
  Skip ORDER is load-bearing and unchanged: this arm still outranks every ledger signal, and a `nothing-reviewable`
  from a skipped row with no carrier is still reported as `nothing-reviewable`, never laundered into
  `verdict-recorded`.
  */
  if (hasRecordedCodeReviewVerdict(input.task, input.codeReviewWaiverSatisfied === true)) return skip("verdict-recorded");

  /*
  FNXC:ReviewNothingToReview 2026-12-16-04:26 (RUFU-1263):
  The delivery arm, placed after the recorded-verdict line and BELOW the one condition it must not outrank:
  a live attempt corroborated by a live session on THIS exact card is still `review-in-flight` even under a
  `proven-zero` census - a review demonstrably running is not a refusal. Below that check it outranks every
  ledger arm, so the class cannot spend `unfinishedAttempts` / `DEFAULT_REVIEW_MAX_ATTEMPTS` and cannot land
  the card in `parked` (a false "attempts spent" charge for a review that was never owed).

  The row check restates the resolver's execution-leg gate at this seam too: `proven-zero` is only ever
  EMITTED for a card with zero non-superseded rows, but a classifier that re-checks the conjunction locally
  cannot be fed an inconsistent census by a future caller, and the positive control (a card with one recorded
  gate row still dispatches) then holds at THIS level, not only at the resolver's. Same `supersededAt != null`
  convention as the resolver; zero I/O, the rows are already projected.
  */
  if (input.reviewDeliveryCensus === "proven-zero"
    && !(live && input.activeRun && input.activeRun.taskId === input.task.id)
    && !(input.task.workflowStepResults ?? []).some((row) => row.supersededAt == null)) {
    return skip("nothing-to-review");
  }

  if (live) {
    // B4 requires corroboration by the live session itself, not merely the ledger row.
    if (input.activeRun && input.activeRun.taskId === input.task.id) return skip("review-in-flight");
    /*
    FNXC:ReviewDispatchRefusal 2026-10-15-17:26 (RUFU-682):
    The refusal is checked BEFORE `reviewer-busy`, and the order is the whole point of the card. A busy reviewer
    is a wait that ends; a capability refusal is the same verdict forever, and reporting it as a wait is what made
    24 attempts look like congestion. The corroborated-session arm above still outranks it: a review that is
    demonstrably running is not a refusal.
    */
    if (input.capabilityDeclinedForPool) return skip("capability-declined");
    if (isCapacityWait(input.activeRun, input.task.id)) return skip("reviewer-busy");
    if (input.now - Date.parse(live.startedAt) < input.startLatencyMs) return skip("awaiting-handoff");
    if (unfinishedAttempts(rows) >= input.maxAttempts) return skip("parked");
    return { bucket: "stalled-attempt", dispatch: true, supersedeFirst: true, nextRound };
  }

  const newest = newestRow(rows);
  if (newest) {
    if (isVerdictRecorded(newest)) return skip("verdict-recorded");
    if (newest.status === "skipped") return skip("nothing-reviewable");
    if (input.capabilityDeclinedForPool) return skip("capability-declined");
    /*
    FNXC:ReviewDispatchCapacityWait 2026-11-30-05:04 (review-attempt-accounting):
    The arm the live-row branch has always had, missing here — and this is the branch a card with a spent
    ledger sits in once its last attempt row closes, so it is where a capacity wait became `parked`. Ordering
    matches the live branch: a capability refusal is permanent and outranks a wait that ends, so it stays
    first; the wait outranks the budget, because the budget's own count is unchanged by waiting and the park
    would spend the card's ONE bounded revival (`reviveExhaustedReviewBudget` is reached only on `parked`) on
    a queue instead of on a review. Remove this arm and the anti-loop budget keeps its bound while nine cards
    on a two-reviewer pool are told, permanently, that nobody will review them.
    */
    if (isCapacityWait(input.activeRun, input.task.id)) return skip("reviewer-busy");
    /*
    FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
    The no-usable-model wait, placed after the capacity wait and BEFORE the budget arms. While the window is
    open the card is a named wait (B7), never `parked`: RUFU-532's revival would spend the card's ONE bounded
    epoch on an outage nobody can fix, and the exemption in `unfinishedAttempts` already keeps the budget whole.
    When the window closes this arm stops matching and the card falls through to the ordinary exhausted-ledger
    arms — a re-probe at the ceiling cadence, never a terminal park authored by this class.
    */
    const noUsableModel = resolveNoUsableModelBackoff(rows);
    if (noUsableModel && input.now < noUsableModel.nextEligibleMs) return skip("no-usable-model-backoff");
    if (unfinishedAttempts(rows) >= input.maxAttempts) return skip("parked");
    return { bucket: "stalled-attempt", dispatch: true, supersedeFirst: false, nextRound };
  }

  /*
  FNXC:ReviewLaneDispatch 2026-09-16-16:20 (#3619 review E):
  The handoff grace keys on the committed `task:entered-review` event, NOT `task.updatedAt`:
  any unrelated edit (a comment, a description bump) advances updatedAt, so a card that keeps
  receiving edits could sit in the grace window forever and never dispatch. updatedAt remains
  the fallback only for cards that entered review before migration 0082 wrote no event.
  */
  const enteredMs = input.reviewEnteredAt ?? Date.parse(input.task.updatedAt);
  if (input.now - enteredMs < input.graceMs) return skip("awaiting-handoff");
  if (input.capabilityDeclinedForPool) return skip("capability-declined");
  return { bucket: "never-dispatched", dispatch: true, supersedeFirst: false, nextRound: 1 };
}

/*
FNXC:ReviewVerdictState 2026-10-19-12:20 (RUFU-369):
`isCodeReviewExcluded`, `hasRecordedCodeReviewVerdict` and `carriesAuthoredReviewOutcome` moved verbatim to
`packages/core/src/workflows/review-verdict-state.ts`. They were private to this DISPATCH authority, but the
reviewer lane's heartbeat wake has to answer the identical question, and an unshared copy is how RUFU-350 got
woken to "supply your verdict" on a card whose code-review gate had already been approved for 19 minutes: the
wake seam had no verdict authority at all. Both authorities now read one implementation, so a card cannot be
"already reviewed" to the merge door and "needs a reviewer" to the wake.
*/

/**
 * Which reviewer slot a card gets, and which run the classifier must see.
 *
 * FNXC:ReviewLanePool 2026-10-03-21:23 (RUFU-530):
 * Pulled out of the tick loop so the pool's routing rules are assertable without a store, a heartbeat, or a
 * Postgres fixture. The rules are the whole contract of the pool:
 * 1. a reviewer already running THIS card keeps it (its run is handed over, so classification is `review-in-flight`);
 * 2. otherwise the first unallocated reviewer with no run takes the card, and is told `activeRun: null` — that
 *    null is what authorises a dispatch, so passing a busy run here would serialise the pool back to one;
 * 3. when every reviewer is busy elsewhere, a busy run is handed over so the card is counted as `reviewer-busy`
 *    rather than vanishing from the sweep's accounting.
 *
 * FNXC:ReviewDispatchRefusal 2026-10-15-17:27 (RUFU-682): a reviewer that has ALREADY refused this card on
 * capability grounds is excluded from arms 2 and 3 — that is what "stop further dispatch to the same binding"
 * means while a second, capable reviewer still gets the card. Arm 1 is deliberately unfiltered: a lane running
 * THIS card is a fact about a live session, and misreporting real work as a refusal is the worse error.
 */
export function resolveReviewSlot(input: {
  pool: Agent[];
  busyRunByReviewer: Map<string, AgentHeartbeatRun | null>;
  allocatedThisTick: Set<string>;
  taskId: string;
  /** Reviewers whose refusal is on record for this card; never offered the card again this tick. */
  declined?: ReadonlySet<string>;
  /**
   * Reviewers whose busy verdict this tick could NOT be read (a store-transport drop, RUFU-1196). Unknown is
   * its own state: such a lane is neither free nor provably busy, so it is offered nothing and is never the
   * evidence behind a `reviewer-busy` verdict.
   */
  unreadable?: ReadonlySet<string>;
}): {
  chosen: Agent | null;
  free: Agent | null;
  activeRun: AgentHeartbeatRun | null;
  /**
   * True when nothing could be dispatched AND at least one unallocated lane's verdict is unknown — the caller
   * must wait rather than call the pool busy. A pool with one readable busy lane and one unreadable lane is NOT
   * "all reviewers busy": the unknown half is exactly the half that might be free.
   */
  probeUnreadable: boolean;
} {
  const unreadable = input.unreadable ?? EMPTY_UNREADABLE;
  const routable = input.declined
    ? input.pool.filter((agent) => !input.declined!.has(agent.id))
    : input.pool;
  const onThisCard = input.pool.find((agent) => input.busyRunByReviewer.get(agent.id)?.taskId === input.taskId) ?? null;
  const free = routable.find((agent) =>
    !input.allocatedThisTick.has(agent.id)
    && !unreadable.has(agent.id)
    && !input.busyRunByReviewer.get(agent.id)) ?? null;
  const chosen = onThisCard ?? free ?? routable.find((agent) =>
    !unreadable.has(agent.id) && input.busyRunByReviewer.get(agent.id)) ?? null;
  const busyRun = chosen ? input.busyRunByReviewer.get(chosen.id) ?? null : null;
  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
  The unreadable flag answers "would this tick have had a reviewer if the verdict had been readable?" — only
  then is the drop the CAUSE of the non-dispatch. A pool where every readable verdict genuinely says busy is
  reported honestly as busy, because the operator's remedy there is a capacity decision, not a store repair.
  */
  const probeUnreadable = free === null
    && onThisCard === null
    && routable.some((agent) => unreadable.has(agent.id) && !input.allocatedThisTick.has(agent.id));
  return { chosen, free, activeRun: free && !onThisCard ? null : busyRun, probeUnreadable };
}

/*
FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
The identity the dispatcher owns. `claim_run_id` was added by RUFU-1222 for "the run that opened the attempt",
but a review dispatch has no run row of its own: the heartbeat run is created INSIDE `executeHeartbeat`, which
the ledger row must already exist before. So the claim is named by the dispatch event itself, deterministically
from the same three values that key the attempt — the card, its rework round, and the open instant — which makes
the id reproducible from the row alone (no second place to look it up) and unique per attempt (no collision
between two rounds of one card).

The same string is stamped onto the wake it authorises (`contextSnapshot.reviewDispatchClaimRunId`), so the
attribution is a join rather than an assertion: `agent_runs` cannot carry a new column for this, and a claim id
that nothing else ever repeated could not be checked against the session it was supposed to describe.
*/
export function reviewDispatchClaimRunId(taskId: string, reworkRound: number, at: string): string {
  return `review-dispatch:${taskId}:r${reworkRound}:${at}`;
}

/*
FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
Did the wake the sweep fired actually put a session behind this card? A review session binds the card in one of
two places, and both are checked because the run row is written before the binding is resolved:
- `run.taskId`, the field the routing layer and the dashboard read;
- `run.contextSnapshot.taskId`, which `executeHeartbeat` stamps from the resolved task on `startRun` and again
  when inbox selection resolves the task later — the field the wake's own capability gate compares against.
Anything else — no run, a run for another card, a run bound to no card — is proof that no reviewer session ever
started for this attempt. Owned as a pure predicate so the dispatch sweep, its tests, and any later consumer ask
the same question rather than each inventing a shape test on a nullable object.
*/
export function reviewerWakeStartedSessionFor(
  run: AgentHeartbeatRun | null | undefined,
  taskId: string,
): boolean {
  if (!run) return false;
  return run.taskId === taskId || run.contextSnapshot?.taskId === taskId;
}

export class ReviewDispatchSweep {
  private timer?: NodeJS.Timeout;
  /** How far apart two History refusals for one unchanged episode may be. */
  private static readonly REFUSAL_HISTORY_WINDOW_MS = 6 * 60 * 60_000;
  private running = false;
  /** Suppresses repeat lines when a card sits in the same state across ticks (15 s cadence). */
  private lastLoggedBucket = new Map<string, ReviewDispatchClass>();
  /** Prefix naming the owning project on every line; empty only when the store has no project id. */
  private readonly projectTag: string;
  /**
   * The same project identity `projectTag` renders, kept raw because the durable decline record needs a
   * `target`, not a log prefix. Resolved once: the store's project binding never changes for a runtime.
   */
  private readonly projectId: string | null;
  private readonly now: () => number;
  private readonly e4LogCooldownMs: number;
  private lastE4LogAt = 0;
  private e4Suppressed = 0;
  /*
  FNXC:ReviewDispatchRefusal 2026-10-15-17:29 (RUFU-682): the refusal is announced to the card ONCE per episode, not
  every 15 s tick. `logEntryOnce`'s window is the durable bound; this set is what stops the sweep from taking the
  card's advisory lock four times a minute while the misconfiguration stands.
  */
  private readonly refusalAnnounced = new Map<string, string>();
  /*
  Fallback bound for the exhausted-budget History line when the store has no `logEntryOnce` seam (RUFU-382's
  duck-typed pattern). Process-volatile on purpose: the durable bound is `logEntryOnce`'s window, and a store
  without that seam gets one line per engine lifetime instead of one per 15 s tick.
  */
  private readonly budgetExhaustionAnnounced = new Set<string>();
  /*
  FNXC:ReviewNothingToReview 2026-12-16-04:36 (RUFU-1263): the same process-volatile fallback bound as
  `budgetExhaustionAnnounced`, for the store-without-`logEntryOnce` shape. The durable bound is
  `logEntryOnce`'s window; this set only stops a seam-less store from taking the card's advisory lock four
  times a minute over an unchanged state.
  */
  private readonly nothingToReviewAnnounced = new Set<string>();
  /*
  FNXC:ReviewVerdictSurface 2026-11-28-07:19 (RUFU-1243): the park attribution is announced once per
  (card, withheld-class) episode for the same reason `refusalAnnounced` exists — the sweep ticks every 15 s and
  `logEntryOnce`'s window is the durable bound, while this map is what stops the sweep taking the card's
  advisory lock four times a minute over a state that is not changing.
  */
  private readonly parkAttributionAnnounced = new Map<string, string>();

  public constructor(private readonly options: ReviewDispatchSweepOptions) {
    const projectId = options.projectId ?? options.store.getProjectId?.() ?? null;
    this.projectId = projectId;
    this.projectTag = projectId ? `[${projectId}] ` : "";
    this.now = options.now ?? Date.now;
    this.e4LogCooldownMs = options.e4LogCooldownMs ?? DEFAULT_E4_LOG_COOLDOWN_MS;
  }

  /**
   * A reviewer-configuration gap is steady state, not an event: at a 15 s cadence it wrote 68 identical lines
   * while the four lines that actually described cards were buried under them. The first occurrence is always
   * written; later ones repeat only after the cooldown and report how many were suppressed in between.
   */
  private logReviewerConfigurationGap(message: string, level: "warn" | "log" = "warn"): void {
    const at = this.now();
    if (this.lastE4LogAt !== 0 && at - this.lastE4LogAt < this.e4LogCooldownMs) {
      this.e4Suppressed += 1;
      return;
    }
    const suffix = this.e4Suppressed > 0 ? ` (${this.e4Suppressed} repeats suppressed since the last line)` : "";
    this.lastE4LogAt = at;
    this.e4Suppressed = 0;
    const line = `${this.projectTag}${message}${suffix}`;
    if (level === "log") log.log(line);
    else log.warn(line);
  }

  public start(): void {
    const tickMs = this.options.tickMs ?? DEFAULT_REVIEW_TICK_MS;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
      log.error(`${this.projectTag}Review dispatch tick failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, tickMs);
    this.timer.unref?.();
    log.log(`${this.projectTag}Review dispatch sweep started (tick ${tickMs}ms)`);
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass. Returns per-bucket counts plus the ids it dispatched, so a test asserts real decisions. */
  public async tick(now = new Date()): Promise<ReviewDispatchTickResult> {
    // Re-entrancy guard only. It is not the dedup: the durable dedup is the ledger row.
    if (this.running) return { dispatched: [], classes: emptyClasses() };
    this.running = true;
    try {
      return await this.runPass(now);
    } finally {
      this.running = false;
    }
  }

  private async runPass(now: Date): Promise<ReviewDispatchTickResult> {
    const classes = emptyClasses();
    const dispatched: string[] = [];
    /*
    FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review C6):
    Global/engine pause suppresses the whole pass — starting a reviewer session is engine work,
    and dispatching reviewer sessions while the operator has paused the engine would violate the
    pause the same way executing a task would. Unpause needs no event: the next tick re-reads
    settings and proceeds.

    FNXC:ReviewLaneDispatch 2026-09-16-16:20 (#3619 review A / greptile P1):
    An unreadable settings row ABORTS the pass — dispatching while unable to prove the engine is
    not paused would start reviewer sessions against an operator pause, and the heartbeat source
    this sweep uses does not re-check `enginePaused` downstream. A transient DB failure costs at
    most one skipped tick; a stray session during a pause costs the operator's guarantee.
    */
    const settings = await this.options.store.getSettings();
    if (settings?.globalPause || settings?.enginePaused) {
      return { dispatched, classes };
    }
    const candidates = (await this.findReviewLaneCandidates()).filter((candidate) =>
      /*
      FNXC:SlaveLaneScope 2026-12-10-01:30 (RUFU-1412):
      Measured on the shared database 2026-12-10: the slave engine dispatched review attempts
      (attempt 4!) for an UNROUTED in-review card (RUFU-677) while the central owned the same
      review lane. A slave reviews only tasks routed to itself; the master keeps every candidate.
      */
      isTaskRoutedToThisNode(candidate.task),
    );
    if (candidates.length === 0) return { dispatched, classes };

    /*
    FNXC:ReviewLanePool 2026-10-03-21:23 (RUFU-530):
    Every enabled reviewer is a slot, so a card is routed to whichever slot is free instead of the whole lane
    switching itself off because two reviewers exist. Attribution is not weakened by the pool: the ledger row
    written by `openReviewerRunForTask` carries `reviewerAgentId`, and the dispatch line names the reviewer id,
    so "which session produced this verdict" is answered from durable state, not from log ordering — which is
    what the old single-reviewer rule was really protecting.
    */
    const pool = await this.resolveReviewerPool();
    /*
    FNXC:ReviewLaneDeclineAttribution 2026-11-19-22:55 (RUFU-478):
    An empty pool is a configuration gap that until now existed only as a warn line, so "which projects can
    nobody review?" was unanswerable after log rotation and a 24-project host read as one dead engine. The
    durable row is written HERE, at the one place the decline is decided, for two reasons the warn inside
    `resolveReviewerPool()` cannot serve:

    1. It reads the SAME `pool` array the warn was derived from, so the row and the line cannot disagree,
       and `waitingCount` is a measured queue depth rather than an estimate.
    2. Reachability here proves a card is waiting: the `candidates.length === 0` return above means an idle
       lane never reaches this line at all, so the row is never noise.

    WHY THE WARN STAYS: it is the human-facing surface with its own 5-minute cooldown, while this row is the
    durable surface deduped per project episode. Two different cadences for two different readers, not one
    authority duplicated. And why the record is AWAITED while the neighbouring `dispatch-latency` recorder
    hands off: post-RUFU-453 the void lane's accepted emit is not yet a row, and this record's whole value is
    being queryable after the fact — see the module header of `review-dispatch-decline-audit.ts`.

    An honest infrastructure failure must never look like a configuration gap: `runPass()` has no try/catch
    around `resolveReviewerPool()`, so a rejected `listAgents()` leaves `tick()` before this line runs.
    */
    if (pool.length === 0) {
      await recordReviewDispatchDecline({
        host: this.options.store,
        projectId: this.projectId,
        reasonCode: "no-enabled-reviewer",
        enabledReviewerCount: 0,
        waitingCount: candidates.length,
        // Already sorted oldest-review-entry-first by the candidate scan, so the cap keeps the most
        // starved cards rather than an arbitrary 20.
        candidateTaskIds: candidates.map((candidate) => candidate.task.id),
      });
    } else {
      // Recovery re-arm: a project that gets a reviewer and later loses one must produce a fresh row
      // instead of staying suppressed by its own first episode. Uses the pool already in hand.
      clearReviewDispatchDeclineSignature(this.projectId);
    }
    const busyRunByReviewer = new Map<string, AgentHeartbeatRun | null>();
    /*
    FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
    Lanes whose busy verdict this tick could not be read. The set is the difference between an honest "unknown"
    and the two lies available without it: a missing map entry reads as FREE and starts a second reviewer
    session on a lane that is working, while a swallowed error recorded as busy keeps the card waiting behind a
    reviewer that is idle. Measured on the production board: 134 `agent_runs` rows with `ended_at IS NULL` over
    four days, 61 reviewer ticks in one 24 h window at most one live — a lane that reported busy while it was
    doing nothing, and this sweep was the reader that kept believing it.
    */
    const unreadableReviewers = new Set<string>();
    const policyByReviewer = new Map<string, string>();
    /*
    FNXC:LaneCapabilityWake 2026-10-22-16:04 (RUFU-766):
    A review refusal now binds only while the refusing lane still fails the REVIEW bar. The pool is by definition
    the lanes carrying the `reviewer` tag, so no pool member fails it — which is the honest statement of what
    RUFU-682's `capability-declined` bucket was actually withholding: never a lane genuinely unable to review,
    always the wake's implementation-bar refusal of a lane it had just asked to review. The bucket and
    `announceCapabilityDecline` stay for the caller shapes that resolve no capability (`declinedReviewersForTask`
    keeps honouring signature-matched refusals for them) and as the fail-closed default; the genuine refusal
    lives at the wake seam, in review vocabulary, and is covered by `heartbeat-executor.test.ts`.
    */
    const reviewCapableByReviewer = new Map<string, boolean>();
    for (const reviewer of pool) {
      /*
      FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
      The busy probe is a store read like any other. On a transport drop the lane is recorded as UNREADABLE and
      the sweep keeps going for every other reviewer; any other error keeps its old loud behavior, because a
      reviewer-slot refusal read from a lock timeout would be recorded as an outage (RUFU-1235/RUFU-496 own that
      class) and a programming fault must not become a wait.
      */
      try {
        busyRunByReviewer.set(reviewer.id, await this.options.agentStore.getActiveHeartbeatRun(reviewer.id));
      } catch (busyProbeError) {
        const drop = reportStoreDrop({
          store: this.options.store,
          lane: "review-dispatch",
          error: busyProbeError,
          target: reviewer.id,
        });
        if (!drop.isTransport) throw busyProbeError;
        unreadableReviewers.add(reviewer.id);
        log.warn(
          `${this.projectTag}reviewer-busy-probe-unreadable reviewer=${reviewer.id}`
          + ` token=${drop.dropToken ?? "unknown"} burst=${drop.dropBurstCount} lagMaxMs=${drop.lagMaxMs ?? "unmeasured"}`
          + ' — verdict unknown, neither dispatched onto nor counted busy this tick',
        );
      }
      policyByReviewer.set(reviewer.id, laneCapabilityDeclinePolicy(reviewer));
      reviewCapableByReviewer.set(reviewer.id, hasWorkflowRoleCapability(reviewer, "reviewer"));
    }
    /*
     * A reviewer given work during this tick is busy for the remainder of it: the snapshot above was taken
     * before `executeHeartbeat` ran, and a second start on the same agent would fail the session just begun.
     */
    const allocatedThisTick = new Set<string>();
    /*
    FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
    One memo per tick, so a waived card's git-backed content capture costs one capture per pass and not one per
    classification site or per re-poll. Every card pays only a boolean: the resolver does zero store or git work
    until a live row CLAIMS a waiver.
    */
    const waiverVerdicts = new Map<string, boolean>();
    /*
    FNXC:ReviewNothingToReview 2026-12-16-04:28 (RUFU-1263):
    One memo per tick, same shape as `waiverVerdicts` beside it: the git-backed delivery census costs one
    probe pair per card per pass, and the resolver's zero-I/O gate means a card that recorded anything never
    reaches git at all.
    */
    const deliveryStates = new Map<string, ReviewDeliveryState>();
    /*
    Read ONCE per pass and defensively. `getRootDir` is not part of the surface every `TaskStore` double or legacy
    embedder implements, and an eager call here sits on the path of every candidate: left unguarded, one missing
    accessor threw out of the whole pass and silenced reviewer dispatch for the project — a stricter failure than
    the waiver question it was read for. An empty root degrades only the capture, and a failed capture resolves to
    `false`, which leaves cards as findable as they were.
    */
    let workspaceRootDir = "";
    try {
      workspaceRootDir = this.options.store.getRootDir?.() ?? "";
    } catch {
      workspaceRootDir = "";
    }

    let dispatches = 0;
    const maxDispatches = this.options.maxDispatchesPerTick ?? DEFAULT_MAX_DISPATCHES_PER_TICK;
    for (const candidate of candidates) {
      const rows = await listReviewerRunsForTask(this.options.store, candidate.task.id);
      /*
       * Three routing cases, in this order, chosen so `classifyReviewCard` keeps its exact meaning:
       * 1. a reviewer already working on THIS card → hand it its own run (bucket `review-in-flight`);
       * 2. a reviewer with no run at all → hand it `null`, which is what authorises a dispatch;
       * 3. every reviewer busy on other cards → hand over a busy run (bucket `reviewer-busy`), which keeps
       *    the wait countable in the sweep's accounting instead of dropping the card from it.
       *
       * FNXC:ReviewDispatchRefusal 2026-10-15-17:28 (RUFU-682): a lane that refused THIS card is not a candidate
       * for it, so the refusal is resolved before routing rather than after — dispatching to a refused binding to
       * then refuse it in the classifier would keep writing attempts, which is the loop this closes.
       */
      const declined = declinedReviewersForTask(rows, policyByReviewer, reviewCapableByReviewer);
      /*
      FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
      Asked BEFORE classification, once per card per tick, because the answer is the merge authority's and cannot
      be derived from the row. A card with no waiver carrier costs one boolean; only a card whose live row claims
      a waiver pays the receipt read and the content capture, and the per-tick memo bounds even that to one.
      A failure to ask resolves to `false`, which leaves the card as findable as it was.
      */
      let codeReviewWaiverSatisfied = false;
      try {
        codeReviewWaiverSatisfied = await codeReviewWaiverSatisfiesGate(
          this.options.store,
          candidate.task,
          settings,
          { workspaceRootDir, memo: waiverVerdicts },
        );
      } catch {
        /*
        The resolver resolves `false` for every failure it can name, so reaching here means a fault it did not
        expect. A waived card then stays a candidate, which is the same disposition a refused waiver gives; what
        this catch actually buys is that the fault cannot abort the pass. An exception thrown from inside the loop
        propagates out of `tick`, and the settings-abort contract above shows what that costs: reviewer dispatch
        stops for every card in the project over a question asked about one of them.
        */
        codeReviewWaiverSatisfied = false;
      }
      /*
      FNXC:ReviewNothingToReview 2026-12-16-04:30 (RUFU-1263):
      Asked once per candidate per tick, beside the waiver question, through the composed resolver. An
      exception must never abort the pass: a fault that stops reviewer dispatch for the whole project over
      one card is the settings-abort cost the waiver catch above already names, so the census degrades to
      "not asked" and the card keeps its pre-existing candidacy.
      */
      let reviewDeliveryState: ReviewDeliveryState | undefined;
      try {
        reviewDeliveryState = await resolveReviewDeliveryState(candidate.task, settings, {
          workspaceRootDir,
          memo: deliveryStates,
        });
      } catch {
        reviewDeliveryState = undefined;
      }
      const { free, activeRun, probeUnreadable } = resolveReviewSlot({
        pool,
        busyRunByReviewer,
        allocatedThisTick,
        taskId: candidate.task.id,
        declined,
        unreadable: unreadableReviewers,
      });
      /*
      FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
      The drop, not the reviewer, is what stopped this dispatch — so the card is LEFT WHERE IT IS for one tick.
      Classifying it here would call `skip("reviewer-busy")` on a verdict the sweep never read, and the
      `reviewer-busy` decline record tells the operator to add reviewer capacity when the store dropped a
      connection. Nothing is recorded against the card: no attempt burn, no decline signature, no History line.
      */
      if (!free && probeUnreadable) {
        log.warn(
          `${this.projectTag}review-dispatch-deferred-store-probe task=${candidate.task.id}`
          + ` unreadableReviewers=${unreadableReviewers.size} — no verdict, no dispatch, no decline record`,
        );
        continue;
      }
      const classify = (rowList: ReviewerRunRow[]) => classifyReviewCard({
        task: candidate.task,
        rows: rowList,
        activeRun,
        reviewerFound: pool.length > 0,
        capabilityDeclinedForPool: pool.length > 0 && declined.size >= pool.length,
        codeReviewWaiverSatisfied,
        reviewDeliveryCensus: reviewDeliveryState?.census,
        now: now.getTime(),
        reviewEnteredAt: candidate.enteredReviewAt === null ? null : Date.parse(candidate.enteredReviewAt),
        graceMs: this.options.graceMs ?? DEFAULT_REVIEW_GRACE_MS,
        startLatencyMs: this.options.startLatencyMs ?? DEFAULT_REVIEW_START_LATENCY_MS,
        maxAttempts: this.options.maxAttempts ?? DEFAULT_REVIEW_MAX_ATTEMPTS,
      });
      const decision = classify(rows);
      /*
      FNXC:ReviewDispatchBudgetEpoch 2026-11-28-14:02 (RUFU-532 step 2):
      The one automatic exit from a park the sweep authored itself. Reached ONLY on `parked`, and the pass
      re-classifies from the post-close rows so the revived card is dispatched in THIS pass rather than on the
      next tick — the same pass is where RUFU-380's norm says an engine-authored park stops being a dead end.
      The class count and the log line are taken from the FINAL decision, so a revived card is never counted as
      both parked and dispatched.
      */
      let effectiveRows = rows;
      let effective = decision;
      if (decision.bucket === "parked") {
        const revived = await this.reviveExhaustedReviewBudget(candidate, rows);
        if (revived) {
          effectiveRows = revived;
          effective = classify(effectiveRows);
        }
      }
      classes[effective.bucket] += 1;
      this.logBucketChange(candidate.task.id, effective.bucket, effectiveRows);
      /*
      FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
      The B7 announcement: the card's wait is named on the card itself (cause class + next eligible instant),
      deduped per episode window, plus one deduped run-audit row through the bounded seam. The sweep is the
      wait's owner, so the sentence it writes is the only place the operator can read WHY a review is waiting
      without querying the ledger — which is exactly what RUFU-540's 5 h 18 m wait had nowhere to record.
      */
      if (effective.bucket === "no-usable-model-backoff") {
        await this.announceNoUsableModelBackoff(candidate.task, effectiveRows);
      }
      if (effective.bucket === "capability-declined") {
        await this.announceCapabilityDecline(
          candidate.task,
          pool.filter((lane) => declined.has(lane.id)),
          policyByReviewer,
        );
      } else {
        this.refusalAnnounced.delete(candidate.task.id);
      }
      /*
      FNXC:ReviewVerdictSurface 2026-11-28-07:19 (RUFU-1243):
      The park is attributed on the same pass that observes it, and it is READ-only: the withheld class comes
      from the one candidacy classifier (`review/review-verdict-surface.ts`) applied to the candidate row this
      sweep already loaded, so dispatch, the attempt budget, the `parked` arm, and the ledger close are all
      untouched. RUFU-532 owns that budget and explicitly disclaims the write surface, so this lane adds no
      counter and no skip arm — it only says, durably and on the card, why the attempts it already spent could
      not deliver a gate row.

      FNXC:ReviewVerdictSurface 2026-12-02-03:39 (RUFU-1243 code-review P1):
      The arm keys on the POST-REVIVAL bucket (`effective`), not on `decision`, because RUFU-532 step 2 sits
      directly above it and can turn a `parked` classification into a dispatch in this same pass. Attributing
      on the pre-revival bucket announced "Review attempts for X are spent" — a durable History line plus a
      run-audit row — on a card whose epoch the sweep had just retired and which it was dispatching RIGHT NOW,
      i.e. a park that never stood. RUFU-532's own block takes the class count and the log line from the FINAL
      decision for the same reason ("a revived card is never counted as both parked and dispatched"); a
      narration placed beside it must read the same variable it reads, or the two authorities disagree about
      whether the card is parked on the one surface an operator actually reads.
      */
      if (effective.bucket === "parked") {
        await this.announceParkedVerdictSurface(candidate.task);
      }

      /*
      FNXC:ReviewNothingToReview 2026-12-16-04:32 (RUFU-1263):
      Name the withheld class on the card itself, once per window, with the audit row following only when the
      History line actually landed (RUFU-382's marker rule). Read-only over the classification: no column,
      no status, no pause, no stall field, no budget write.
      */
      if (effective.bucket === "nothing-to-review") {
        await this.announceNothingToReview(candidate.task, reviewDeliveryState);
      }

      // A dispatch needs a reviewer that is genuinely free — never the one already holding a run.
      if (!effective.dispatch || dispatches >= maxDispatches || !free) continue;
      dispatches += 1;
      allocatedThisTick.add(free.id);
      if (await this.dispatch(candidate, free, effective, now)) dispatched.push(candidate.task.id);
    }
    return { dispatched, classes };
  }

  /**
   * Oldest review ENTRY first: the sweep dispatches one card per tick, so the card that has
   * waited longest for review must be the one it acts on. Entry time is the committed
   * `task:entered-review` event, not `task.updatedAt` — unrelated edits must not reshuffle the
   * queue (#3619 review E). Pre-0082 cards have no event and fall back to updatedAt.
   *
   * Each candidate carries the board id its resolution named, because the dispatch has to record
   * it and cannot recover it later: `WorkflowIr` has no id field (an id present on an IR is the
   * author's, not the store's row id), so the provenance of the resolution is the only honest
   * source for "which board is this card on".
   */
  private async findReviewLaneCandidates(): Promise<ReviewDispatchCandidate[]> {
    const selectionCache: WorkflowSelectionCache = new Map();
    /*
    FNXC:ReviewSweepResolutionReuse 2026-11-05-22:33 (RUFU-584, last hot sweep left behind by it):
    The IR cache was `undefined` here while the selection cache right next to it was passed, so every
    card re-resolved its workflow IR from scratch. `resolveWorkflowIrForTaskWithProvenance` documents
    `irCache` as "keyed by workflowId so each distinct workflow's [IR is resolved once]", and a board has
    a handful of distinct workflows while this sweep walks every card on it — so the reuse available here
    was (cards) : (workflows), and it was being thrown away every 15 s tick.

    This is the site the read-attribution sampler named as the dominant producer of workflow-selection
    reads: one 5-minute window recorded `361/6581` and `252/5280` calls whose stack was
    `findReviewLaneCandidates < runPass < tick`. That is also why the two heap fixes that narrowed what a
    read SELECTS (RUFU-883, RUFU-756) measured null: the retained mass is not the row bodies, it is the
    locals of ~thousands of `await` frames pinned while they wait — a suspended `async` frame is a
    `Generator` in a snapshot, and the retainer chain of every sampled board string ends in
    `Array < Array Iterator < Generator`. Cutting the number of awaits per pass is therefore the lever;
    cutting columns was not.
    */
    const irCache: Map<string, WorkflowIr> = new Map();
    /*
    FNXC:ListTasksDeriveOptOut 2026-10-09-20:25 (RUFU-201 follow-through):
    This sweep ticks every 15 s (DEFAULT_REVIEW_TICK_MS) and it reads ONLY persisted columns —
    `column`, `enabledWorkflowSteps`, `id`, `paused`, `pausedReason`, `reviewLevel`,
    `updatedAt`, `userPaused`, `workflowStepResults` — here, in `classifyReviewCard`, and in
    `dispatch`. It never reads a derived board badge (`stalledReview`, `inReviewStall*`,
    `retrySummary`, `stallReason`, `reviewBypass`, `ageStaleness`, `timedExecutionMs`), yet with
    derivation on it paid nine per-row derivations AND the full `log` jsonb column every tick.
    Measured live: `log` is 42.7% of every live row's bytes (31.4 MB of 73.6 MB, 12.7 KiB/card
    over 2 417 cards), and ~91% of the server's allocation churn sits in this one row→Task read
    path, which is what drives board latency and the RSS climb to the watchdog's 16 GiB kill.

    `derive: false` keeps every persisted field byte-identical (it is `workflow_step_results`
    that routes this sweep, and it stays), drops `log` from the SQL projection, and skips the
    derivation prelude (settings read, merge-queue set, selection + IR prefetch). If a future
    edit here starts reading a derived badge, `derive` has to come back — and the read should
    move to the detail fetch instead of the 15 s sweep.
    */
    // FNXC:ListTasksExcludeLog 2026-10-12-16:20 (RUFU-615 tranche 4): this scan never reads task log or markers (no non-logger `.log` token in the file), so `slim` must not pay for hydrating the whole board's log. See list-tasks-slim-excludes-log.test.ts.
    /*
    FNXC:ReviewSweepReadColumnProjection 2026-11-08-07:55 (RUFU-871):
    `log` was only one column of this read. Allocation sampling over 60 s of ordinary production traffic
    measured 788 MB allocated, 90 % of it inside the PostgreSQL driver — `DataRow` 417 MB (53 %) for whole
    materialized rows and `fromJson` 276 MB (35 %) for their jsonb columns — against 66 MB (8 %) for
    `rowToTask`. This sweep is a whole-board, unfiltered read on a 15 s tick, so after `log` the remaining
    transfer is the rest of the heavy set, and none of it is consumed here.

    The declaration names `workflowStepResults` — the one wide member this file genuinely reads, via
    `review-verdict-state.ts`'s three predicates — and therefore drops `comments`/`steeringComments`,
    `description`, `summary`, `steps`, `attachments` and the thirteen-column `source` family (including
    `sourceMetadata`). On the shaped fixture in
    `packages/core/src/task-store/__tests__/read-column-cost.test.ts` that is 4 094 B/row of jsonb plus
    1 204 B/row of description/summary text, per card, every 15 s.

    Consumer enumeration (the safety half, and the reason `steps` is droppable too): this file
    dereferences `column`, `id`, `updatedAt`, `paused`, `pausedReason`, `userPaused`; `classifyReviewCard`
    adds nothing; `review-verdict-state.ts` adds `reviewLevel`, `enabledWorkflowSteps`,
    `noCommitsExpected` and `workflowStepResults`. Of those, only `workflowStepResults` is declarable — the
    rest stay in every projection whatever a caller names. `steps` has ZERO dereferences in this file, so
    the `slim` PROMPT.md re-parse (`finalizeSlimListTask`, gated on the declaration) now also stops
    running per card here; that re-parse existed to fill a field this sweep never reads.

    No write consumes these rows: `dispatch` persists only `task.id` into the reviewer-run ledger and the
    heartbeat wake, so no read-modify-write path can lose a column this SELECT stops sending.
    */
    const tasks = await this.options.store.listTasks({
      slim: true,
      derive: false,
      includeArchived: false,
      excludeLog: true,
      fields: ["workflowStepResults"],
    });
    /*
    FNXC:ReviewSweepSelectionBatch 2026-11-05-22:33 (RUFU-584):
    `selectionCache` is keyed per TASK, so an empty cache still means one `task_workflow_selection` read
    per card even though it is “cached” — which is how `task_workflow_selection` got to 615 index scans/s
    against 58/s for the whole `tasks` table (the ratio is recorded in `read-attribution.ts`). Prefill it
    with the batch API the scheduler already uses, turning (cards) round trips into one. Per-pass and
    freshly allocated each tick, so no epoch guard is needed: a pass cannot serve a selection older than
    itself. If the batch read fails the loop simply resolves per card as it always has — this is an
    optimisation on top of the existing path, not a replacement for it.
    */
    const taskIds = [...new Set(tasks.map((task) => task.id))];
    try {
      const store = this.options.store as TaskStore & {
        getTaskWorkflowSelectionsAsync?: (
          ids: string[],
        ) => Promise<Map<string, { workflowId: string; stepIds: string[] } | undefined>>;
      };
      if (store.getTaskWorkflowSelectionsAsync) {
        const selections = await store.getTaskWorkflowSelectionsAsync(taskIds);
        for (const id of taskIds) selectionCache.set(id, selections.get(id));
      }
    } catch {
      // The per-task resolution below is the fallback; a failed prefill costs this pass its reuse.
    }
    const candidates: ReviewDispatchCandidate[] = [];
    for (const task of tasks) {
      // Paused cards stay candidates: the classifier buckets them as excluded-paused (E2), so a
      // paused card remains VISIBLE in the sweep's accounting instead of silently vanishing from
      // it (#3619 review G4 — pre-filtering here made the E2 bucket unreachable from a real tick).
      const provenance = await resolveWorkflowIrForTaskWithProvenance(this.options.store, task.id, irCache, selectionCache);
      const lanes = resolveLifecycleColumns(provenance.ir);
      // An unresolvable review lane is not a licence to assume the historical column name.
      if (!lanes?.review) continue;
      if (task.column !== lanes.review) continue;
      candidates.push({
        task,
        // A default-fallback card has no selected board; "" is the ledger column's own no-board value.
        boardId: provenance.workflowId ?? "",
        enteredReviewAt: await latestTaskEnteredReviewAt(this.options.store, task.id),
      });
    }
    return candidates.sort(
      (a, b) =>
        Date.parse(a.enteredReviewAt ?? a.task.updatedAt) - Date.parse(b.enteredReviewAt ?? b.task.updatedAt),
    );
  }


/**
 * The lane's reviewer pool: every enabled, non-ephemeral agent carrying the `reviewer` role.
   *
   * FNXC:ReviewLanePool 2026-10-03-21:23 (RUFU-530):
   * This used to require EXACTLY one such agent and returned `null` for two or more, so enabling a second
   * reviewer turned the review lane off entirely (`E4 … refusing to pick one`) — the configuration an operator
   * would write to speed reviews up was the configuration that stopped them. Pool semantics are honest about
   * the thing the old rule could not see anyway: nothing in the store names which agent owns a given card's
   * review, so routing is first-free-wins and the durable ledger row (`reviewerAgentId`) is what records who
   * actually did the work. Zero enabled reviewers remains bucket E4 — a real configuration gap, surfaced and
   * left undispatched.
   */
  private async resolveReviewerPool(): Promise<Agent[]> {
    const agents = await this.options.agentStore.listAgents();
    const reviewers = agents.filter(
      (agent) => !isEphemeralAgent(agent) && agent.runtimeConfig?.enabled !== false && agent.roles.includes("reviewer"),
    );
    if (reviewers.length === 0) {
      this.logReviewerConfigurationGap(
        "E4: no enabled reviewer agent exists; review-lane cards stay undispatched by design.",
      );
      return reviewers;
    }
    if (reviewers.length > 1) {
      // Steady state, not an event: rate-limited, and it names the ceiling so a reader can tell the
      // configured concurrency from the observed one.
      this.logReviewerConfigurationGap(
        `Review lane pool: ${reviewers.length} enabled reviewers, so up to ${reviewers.length} concurrent reviews (one session per reviewer).`,
        "log",
      );
    }
    return reviewers;
  }

  private async dispatch(
    candidate: ReviewDispatchCandidate,
    reviewer: Agent,
    decision: ReviewDispatchDecision,
    now: Date,
  ): Promise<boolean> {
    const task = candidate.task;
    const at = now.toISOString();
    const claimRunId = reviewDispatchClaimRunId(task.id, decision.nextRound, at);
    if (decision.supersedeFirst) {
      await invalidateReviewerRunsForTask(this.options.store, task.id, at);
    }

    const opened = await openReviewerRunForTask(this.options.store, {
      taskId: task.id,
      boardId: candidate.boardId,
      reviewerAgentId: reviewer.id,
      reworkRound: decision.nextRound,
      at,
      /*
      FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
      The attempt row is now attributable to the dispatch that authored it. See `reviewDispatchClaimRunId` for
      why the identity is the sweep's own and why the same token is stamped onto the wake.
      */
      claimRunId,
    });
    // `created: false` means another tick or process won the race — the card is dispatched already.
    if (!opened.created || !opened.id) return false;

    log.log(`Dispatching review of ${task.id} to ${reviewer.id} (attempt ${decision.nextRound}, run ${opened.id})`);
    void this.options.heartbeatMonitor
      .executeHeartbeat({
        agentId: reviewer.id,
        source: "automation",
        taskId: task.id,
        triggerDetail: "review-lane dispatch sweep",
        /*
        FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
        One token, two rows. `agent_runs` cannot gain a column for a reviewer attempt, so the claim id travels in
        the wake's own persisted `contextSnapshot`: the attempt row names the claim, the run row that satisfies it
        carries the same string, and "did the session behind this attempt ever exist?" becomes a lookup instead of
        a guess. The heartbeat forwards `contextSnapshot` into `runContextSnapshot` and writes it with the run.
        */
        contextSnapshot: { reviewDispatchClaimRunId: claimRunId },
        /*
        FNXC:LaneCapabilityWake 2026-10-22-15:45 (RUFU-766):
        The wake's purpose travels as data, never as a `triggerDetail` string match downstream: it selects which
        capability bar scores this card, not which card is bound. Without it the wake gate re-ran the
        implementation predicate over a review-lane card and the reviewer declined its own assignment.
        */
        wakePurpose: "review",
      })
      /*
      FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
      The `then` arm comes FIRST because settling and rejecting are two different failures and the row must be
      closed for both. Before it, containment lived only in the `catch`: a wake that RESOLVED without ever
      starting a session left its attempt `running` forever, which is the state that killed the lane (see
      `containUndispatchedReviewAttempt`). The rejection arm below keeps its own `dispatch-failed:` reason and its
      own budget meaning, unchanged.
      */
      .then((wake) => this.containUndispatchedReviewAttempt(task.id, opened.id!, reviewer.id, wake))
      .catch((error: unknown) => {
        this.closeUnfinishedRun(
          task.id,
          opened.id!,
          reviewer.id,
          `dispatch-failed: ${error instanceof Error ? error.message : String(error)}`,
        ).catch((closeError: unknown) => {
          /*
          FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review C7):
          The close is best-effort AND its own failure must not escape as an unhandled rejection
          (this catch handler sits on a promise with no upstream handler). If the close itself
          failed, the row stays live and the stalled-attempt path supersedes it on a later tick —
          bookkeeping never crashes the engine.
          */
          log.error(
            `Review run ${opened.id} for ${task.id} could not be closed after a dispatch failure: ${
              closeError instanceof Error ? closeError.message : String(closeError)
            }`,
          );
        });
      });
    return true;
  }

  /*
  FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
  An open attempt row is a CLAIM that a reviewer session is running behind it. The wake can settle without ever
  having opened one, and that path does not reject: it returns nothing, or a run that belongs to no card, or a
  run bound to a DIFFERENT card (the recovery-completion arm hands back the run that proves the agent is alive,
  which is another card's run). Containment lived only in the `.catch`, so each of those left the row `running`.

  Measured on RunFusion 2026-11-29: five attempts opened at 20:55-21:03Z were still `running` with an expired
  lease 30 minutes later, none had an `agent_task_sessions` row, none had a session-creation audit row, and
  three of RUFU-588's four attempts opened inside five minutes with no lease window armed at all. The review
  lane produced zero approvals that day because the live-slot index was held by attempts with no session behind
  them, and every re-dispatch spent another unit of `maxAttempts` on a review nobody was asked to perform.

  The proof is the identity the wake hands back — see `reviewerWakeStartedSessionFor`. The rule is deliberately
  about IDENTITY and not about completion: a wake that returns a run bound to this card and recorded nothing about
  closing its own run early is left to `reconcile-stranded-reviewer-runs`, which owns the proof of death. Closing an
  attempt whose session ran is a different decision from the one below, and the one this card was filed for is
  the attempt that was never answered at all.

  FNXC:ReviewDispatchSessionDecline 2026-11-30-06:01 (review-budget-waste): this paragraph originally claimed that
  a run bound to this card PROVED a session, naming "the budget and pause arms" as cases to tolerate. That claim was
  the defect: those arms bind the card from the sweep's own `contextSnapshot` stamp and then close the run before
  any session exists, so identity could not distinguish them. The named-decline gate below is what replaces it.

  Doing it here rather than waiting for that sweep is what makes the fix worth anything: its floor is
  `REVIEWER_RUN_LIVENESS_FLOOR_MS` and the lease is armed to the same length, so a session-less attempt costs the
  card up to half an hour of lane plus two budget-spending `stalled-attempt` re-dispatches before anyone notices.

  Swallows its own errors like the sibling close does: this handler sits on a promise with no upstream handler,
  and a failed close leaves a row the stalled-attempt path supersedes on a later tick.
  */
  private async containUndispatchedReviewAttempt(
    taskId: string,
    runId: string,
    reviewerAgentId: string,
    wake: AgentHeartbeatRun | null | undefined,
  ): Promise<void> {
    /*
    FNXC:ReviewDispatchSessionDecline 2026-11-30-06:01 (review-budget-waste):
    Identity alone was NOT the proof, and the row that proves it is the one this sweep stamped itself.
    `dispatch()` passes `contextSnapshot` into the wake, `runContextSnapshot` adds `taskId` to it, and `startRun`
    persists that snapshot on the run it creates — so EVERY run this dispatch opens carries
    `contextSnapshot.taskId === taskId` from the instant it exists, before any session and whatever happens after.
    `agent-heartbeat.ts` has twelve arms that close their own run BEFORE the provider session is constructed (the
    reviewer does not hold the card's checkout, the lane is over budget, a global pause landed, the worktree
    acquisition parked, …) and each returns `getRunDetail(...)` for that just-opened run. `reviewerWakeStartedSessionFor`
    therefore answers "a session started" for a wake that never started one: the attempt row stays `running`, holds
    the live slot, and holds one unit of `unfinishedAttempts` for its whole 30-minute lease window. Measured on
    RunFusion `proj_9326d74a133b421a` 2026-11-30: nine cards sat `in-review` with status null and no `error` while
    the journal repeated `parked: <id> (attempts=66) — no reviewer work dispatched`; EVERY `failed` row on those
    cards was already closed `engine-lost:` (budget-exempt), and the entire charge was 3-4 rows per card still
    `status='running'` with `claim_run_id` set, a future `lease_expires_at`, and zero `agent_task_sessions` rows —
    attempts with nothing behind them, which `maxAttempts=3` parks permanently once the card's one bounded budget
    revival is spent.

    So the second question is the wake's own named refusal: see `heartbeatWakeDeclinedBeforeSession`, whose closed
    list is written by the very arms that produce it. It is asked only after the identity matched, because a run
    bound to a DIFFERENT card is already explained by the branch below. Null means "this wake did not prove the
    absence of a session" and the row is left exactly as it was: a still-`active` run, a run that recorded no
    `reason`, or a run that ended for anything outside that named list (a model-unavailable throw after a session
    had run, a superseded wake whose other owner may be mid-review) is never judged here.
    `reconcile-stranded-reviewer-runs` keeps the proof of death and `isReviewerRunLeaseDefended` is untouched — this
    close reaches ONLY the row the current pass opened, never a row defended by a lease this process did not write.

    `engine-lost:` is the honest family, not a discount: the attempt was never judged by a reviewer, because no
    reviewer ever received the card. `dispatch-failed:` stays reserved for a wake that reached the point of
    launching and threw — the class that legitimately spends the budget (RUFU-559, RUFU-381's counting polarity).
    */
    if (reviewerWakeStartedSessionFor(wake, taskId)) {
      const declinedBeforeSession = heartbeatWakeDeclinedBeforeSession(wake);
      if (declinedBeforeSession === null) return;
      try {
        await this.closeUnfinishedRun(
          taskId,
          runId,
          reviewerAgentId,
          `${REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX} no reviewer session opened behind the attempt `
            + `(the wake closed its own run before a session: ${declinedBeforeSession})`,
        );
      } catch (closeError) {
        log.error(
          `Review run ${runId} for ${taskId} could not be closed after a pre-session wake decline: ${
            closeError instanceof Error ? closeError.message : String(closeError)
          }`,
        );
      }
      return;
    }
    const boundTo = wake?.taskId ?? wake?.contextSnapshot?.taskId ?? null;
    const detail = wake
      ? `run ${wake.id} is bound to ${boundTo ?? "no card"}`
      : "the wake returned no run";
    try {
      await this.closeUnfinishedRun(
        taskId,
        runId,
        reviewerAgentId,
        `${REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX} no reviewer session started behind the attempt (${detail})`,
      );
    } catch (closeError) {
      log.error(
        `Review run ${runId} for ${taskId} could not be closed after a session-less wake: ${
          closeError instanceof Error ? closeError.message : String(closeError)
        }`,
      );
    }
  }

  /**
   * FNXC:HeartbeatReviewVerdict 2026-11-12-20:36 (RUFU-531):
   * This close is now the NON-DELIVERY fallback, not the only writer. A reviewed wake delivers through
   * `fn_record_review_verdict`, which settles this same attempt `approve`/`revise` only after its
   * `code-review` row is durable; this failed-only close remains for the attempts that delivered nothing
   * (dispatch refused, session died, verdict refused by the candidacy gate). The one-way ledger transition
   * makes the two mutually exclusive, so a delivered verdict is never rewritten as a failed attempt.
   *
   * Leaving a row `running` would claim reviewer work is still happening and suppress every future
   * dispatch for the card — the stuck state this sweep exists to remove. Closing it as a failed attempt
   * keeps the attempt attributable AND lets a later tick re-dispatch.
   */
  private async closeUnfinishedRun(taskId: string, runId: string, reviewerAgentId: string, reason: string): Promise<void> {
    const transitioned = await completeReviewerRunForTask(this.options.store, {
      id: runId,
      taskId,
      status: "failed",
      at: new Date().toISOString(),
      failureReasons: [reason],
    });
    if (!transitioned) {
      // The attempt settled between the dispatch rejection and this close (e.g. the sweep already
      // superseded it). One-way completion keeps the earlier record; nothing to repair.
      log.debug(`Review run ${runId} for ${taskId} had already settled — late close skipped (${reason})`);
      return;
    }
    log.warn(`${this.projectTag}Closed review run ${runId} for ${taskId} as failed (${reason}, reviewer ${reviewerAgentId})`);
  }

  /*
  FNXC:ReviewDispatchBudgetEpoch 2026-11-28-14:05 (RUFU-532 step 2):
  Grant (or refuse) the one automatic epoch close for a card the sweep has exhausted on verdict-less attempts.

  WHY THE CLOSE COMES BEFORE THE HISTORY LINE. The invalidation is the state change; the History entry is the
  narration and the counter. If the close lands and the entry is refused, the card gets its review and the next
  exhaustion may revive once more — a missing narration and at most one extra chance across a write failure. If
  the order were reversed and the close threw, the card would sit at 1/1 spent with its epoch still open, which
  is the terminal dead end this whole card exists to remove. The worse failure wins the second position.

  WHY THE RE-READ. `candidate.task` was listed with `derive: false, excludeLog: true`, so its `log` is absent by
  contract and the bound would read zero on every tick (see the FNXC on `DEFAULT_REVIEW_BUDGET_REVIVALS`).

  Returns the post-close rows when the epoch actually closed — the caller re-classifies from them and dispatches
  in the same pass — and null on every refusal, which changes nothing.
  */
  private async reviveExhaustedReviewBudget(
    candidate: ReviewDispatchCandidate,
    rows: ReviewerRunRow[],
  ): Promise<ReviewerRunRow[] | null> {
    const store = this.options.store;
    const taskId = candidate.task.id;
    const maxRevivals = this.options.maxBudgetRevivals ?? DEFAULT_REVIEW_BUDGET_REVIVALS;
    const freshTask = await store.getTask(taskId).catch(() => null);
    const attempts = freshTask?.log
      ? countOptionalStepRevisionAttempts(freshTask, REVIEW_DISPATCH_BUDGET_KEY, CODE_REVIEW_GROUP_ID)
      : 0;
    const decided = decideReviewBudgetRevival({ freshTask, attempts, maxRevivals });
    const failureKind = reviewBudgetFailureKind(rows);

    if (decided.action === "refuse") {
      if (decided.reason === "exhausted") {
        await this.announceBudgetExhaustion(freshTask ?? candidate.task, decided, failureKind);
      } else {
        // A pause needs no new record (the classifier already buckets it), and an unreadable re-read must not
        // spend a budget it cannot see. Both stay engine-log only.
        log.debug(`${this.projectTag}review budget revival withheld for ${taskId}: ${decided.reason}`);
      }
      return null;
    }

    const reason = `${REVIEWER_RUN_BUDGET_REVIVAL_REASON_PREFIX} attempt ${decided.attempt}/${decided.limit}: `
      + "verdict-less epoch retired by the review dispatcher; the gate still holds no verdict";
    let retired = 0;
    try {
      retired = await invalidateReviewerRunsForTask(store, taskId, new Date().toISOString(), reason);
    } catch (error) {
      log.warn(`${this.projectTag}could not retire the exhausted reviewer epoch for ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (retired === 0) return null;

    /*
    The counter's own shape is a binding constraint: `countOptionalStepRevisionAttempts` reads the `attempt N/M`
    form from `entry.action` and the key marker from the FIRST marker line of `entry.outcome`, so the two halves
    go in the two separate arguments — both in one argument is unreadable and re-arms nothing.
    */
    await store.logEntry(
      taskId,
      `Auto-reviving exhausted reviewer dispatch budget for '${CODE_REVIEW_GROUP_ID}' (attempt ${decided.attempt}/${decided.limit})`,
      optionalStepRevisionLogOutcome(
        `Retired ${retired} verdict-less attempt(s) whose evidence the lane no longer holds; review is re-dispatchable.`,
        REVIEW_DISPATCH_BUDGET_KEY,
      ),
    ).catch((error: unknown) => {
      log.warn(`${this.projectTag}could not record the reviewer budget revival for ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
    });
    await recordReviewBudgetRevival({
      host: store,
      taskId,
      projectId: this.projectId,
      outcome: "revived",
      attempt: decided.attempt,
      limit: decided.limit,
      failureKind,
      retiredRunCount: retired,
    });
    log.log(`${this.projectTag}reviewer dispatch budget revived for ${taskId} (attempt ${decided.attempt}/${decided.limit}, ${retired} attempt(s) retired)`);
    return await listReviewerRunsForTask(store, taskId).catch(() => null);
  }

  /**
   * FNXC:ReviewDispatchBudgetEpoch 2026-11-28-14:06 (RUFU-532 step 2):
   * The terminal refusal is the state an operator has to be able to find without reading engine logs, which is
   * what the pre-fix card was not: `parked`, three spent attempts, no badge, no owner, for hours. One durable
   * History line names both sanctioned exits — the dashboard Retry (which closes the epoch AND re-arms this
   * bound) and the FN-7720 audited review bypass — and the run-audit row follows only when that line actually
   * landed, so the arm that is reached on every 15 s tick cannot emit a row per tick.
   *
   * `task.stallReason` is deliberately NOT set: RUFU-559's stranded-runs row and the review-stall notification
   * already own alerting, and a second alerting authority for one wait is how a board gets two notices per stall.
   */
  private async announceBudgetExhaustion(
    task: Task,
    decided: Extract<ReviewBudgetRevivalDecision, { action: "refuse" }>,
    failureKind: string,
  ): Promise<void> {
    const action = `Reviewer dispatch budget exhausted for '${CODE_REVIEW_GROUP_ID}' `
      + `(${decided.attempt - 1}/${decided.limit} automatic revivals spent): no reviewer is dispatched while the attempt ledger holds verdict-less attempts. `
      + "Operator exits: Retry (retires the attempts and re-arms this budget) or the audited review bypass.";
    let announced = false;
    try {
      if (this.options.store.logEntryOnce) {
        announced = await this.options.store.logEntryOnce(task.id, {
          action,
          outcome: `refused (${failureKind})`,
          dedupeKey: `review-dispatch-budget-exhausted:${task.id}`,
          windowMs: ReviewDispatchSweep.REFUSAL_HISTORY_WINDOW_MS,
        });
      } else if (!this.budgetExhaustionAnnounced.has(task.id)) {
        this.budgetExhaustionAnnounced.add(task.id);
        await this.options.store.logEntry(task.id, action, `refused (${failureKind})`);
        announced = true;
      }
    } catch (error) {
      log.debug(`${this.projectTag}could not record the exhausted reviewer budget for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // The row proves the emission, so a deduplicated (unwritten) line emits no row: RUFU-382's marker rule.
    if (!announced) return;
    await recordReviewBudgetRevival({
      host: this.options.store,
      taskId: task.id,
      projectId: this.projectId,
      outcome: "exhausted",
      attempt: decided.attempt,
      limit: decided.limit,
      failureKind: failureKind as "dispatch-failed" | "engine-lost" | "lane-declined" | "unknown",
      retiredRunCount: 0,
    });
  }

  /**
   * FNXC:ReviewDispatchRefusal 2026-10-15-17:30 (RUFU-682):
   * The refusal is worth one line on the card, because the alternative is the operator reading engine logs to learn
   * why a review never happened. SANE-484 sat in `in-review` with no run, no merge, and 24 attempts while every
   * fact about it lived in a warn line nobody scrolls. The sentence is the shared decline contract (never local
   * prose), the write is append-only History — no column, no status, no pause — and `logEntryOnce`'s window plus
   * this sweep's episode key bound it to one line per (card, declined-lane-set).
   *
   * Reached duck-typed the way RUFU-382 reaches the once-seam: a store without `logEntryOnce` keeps the refusal in
   * the log line and the ledger witness rather than failing the tick.
   */
  private async announceCapabilityDecline(
    task: Task,
    declinedLanes: Agent[],
    policyByReviewer: ReadonlyMap<string, string>,
  ): Promise<void> {
    const lanes = [...declinedLanes].sort((a, b) => a.id.localeCompare(b.id));
    const episode = lanes.map((lane) => `${lane.id}=${policyByReviewer.get(lane.id) ?? "?"}`).join(",");
    if (this.refusalAnnounced.get(task.id) === episode) return;
    this.refusalAnnounced.set(task.id, episode);

    const [first, ...rest] = lanes;
    // The sentence names the lane, its roles, the card, and the review remedy; siblings are listed by id.
    // RUFU-766: this is the review decline, so it must never read like the implementation refusal — the
    // implementation sentence told operators waiting on a review to grant the reviewer the executor role.
    const sentence = first
      ? formatReviewCapabilityDeclineReason(first, task)
      : `Review dispatch refused for ${task.id}: the lane that declined it is no longer configured.`;
    const action = rest.length > 0
      ? `${sentence} Also declined by: ${rest.map((lane) => lane.id).join(", ")}.`
      : sentence;
    try {
      await this.options.store.logEntryOnce?.(task.id, {
        action,
        outcome: "refused",
        dedupeKey: `review-dispatch-capability-declined:${episode}`,
        windowMs: ReviewDispatchSweep.REFUSAL_HISTORY_WINDOW_MS,
      });
    } catch (error) {
      // Announcing is never the point; the refusal already stands in the ledger and the sweep's own line.
      log.debug(`${this.projectTag}Could not record the review refusal for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /*
  FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
  The B7 announcement and its deduped audit companion. Two deliveries, one episode:
    1. ONE History sentence per (card, window) through `logEntryOnce` at the shared refusal window, naming the
       cause class, the witnessed-attempt count, and the next eligible instant (ISO) — the two facts an operator
       needs to tell "waiting on the provider" from "nobody will review this".
    2. ONE run-audit row per (card, window) through the FN-9175 bounded seam, emitted only when the History line
       was actually written (the dedupe is the announcement's), so a sustained outage stays countable at the
       announce cadence instead of once per 15-second tick. Metadata is ids/counts/fixed enums only; the cause
       sentence, model identifiers, and provider prose never enter it.
  Both are non-fatal: a store without `logEntryOnce` keeps the log line (duck-typed, RUFU-382 convention) and a
  hostile audit sink cannot alter the classification, the exemption, or the backoff.
  */
  private async announceNoUsableModelBackoff(task: Task, rows: ReviewerRunRow[]): Promise<void> {
    const backoff = resolveNoUsableModelBackoff(rows);
    if (!backoff) return;
    const nextEligibleIso = new Date(backoff.nextEligibleMs).toISOString();
    const sentence = `Review of ${task.id} is waiting on a provider availability refusal (no usable model - infrastructure class, self-clearing without operator action). ${backoff.attempts} witnessed attempt(s); next review re-probe eligible at ${nextEligibleIso} (backoff ${Math.round(backoff.backoffMs / 60_000)} min). The dispatch attempt budget is not charged for this class.`;
    let announced = false;
    try {
      if (typeof this.options.store.logEntryOnce === "function") {
        announced = await this.options.store.logEntryOnce(task.id, {
          action: sentence,
          outcome: "waiting",
          dedupeKey: `review-no-usable-model-backoff:${task.id}`,
          windowMs: ReviewDispatchSweep.REFUSAL_HISTORY_WINDOW_MS,
        });
      } else {
        await this.options.store.logEntry?.(task.id, sentence);
        announced = true;
      }
    } catch (error) {
      log.debug(`${this.projectTag}Could not record the no-usable-model wait for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!announced) return;
    try {
      await emitBoundedRunAudit(this.options.store, {
        runId: `review-no-usable-model:${task.id}`,
        agentId: "review-dispatch-sweep",
        taskId: task.id,
        domain: "database",
        mutationType: "task:review-no-usable-model",
        target: task.id,
        metadata: {
          taskId: task.id,
          source: "dispatch-sweep-deferral",
          outcome: "deferred",
          witnessedAttempts: backoff.attempts,
          backoffMs: backoff.backoffMs,
        },
      });
    } catch (error) {
      // Bounded-seam telemetry can never alter the deferral it reports.
      log.debug(`${this.projectTag}Could not record the no-usable-model audit row for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * FNXC:ReviewVerdictSurface 2026-11-28-07:19 (RUFU-1243):
   * Name WHY a card's review attempts are spent with no gate row, on the card itself.
   *
   * The two authorities this card reconciles used to disagree in an unobservable way: the dispatch authority
   * woke a reviewer for a row `hasRecordedCodeReviewVerdict` does not count as answered, while the offer
   * authority withheld the verdict tool from that same row. Each disagreement consumed one of
   * `DEFAULT_REVIEW_MAX_ATTEMPTS = 3`, and the terminal `parked` warn line reported only the total. That is the
   * RUFU-466 shape one step on: a class the code could name but no reader could, which is how a capacity-style
   * park gets blamed on an unavailable reviewer while the real owner is another lane's seed or waiver.
   *
   * Scope discipline, stated because the tempting version of this change is the wrong one:
   * - NO new skip arm and NO new `ReviewDispatchClass` bucket: a withheld class whose automatic owner is not
   *   proven to run on this board (RUFU-532's measured ledger) would make the card ownerless, which this
   *   repo's rules refuse. So the sweep keeps dispatching and the narration carries the cause.
   * - NO budget, park, or ledger-close change: those are RUFU-532's, and it disclaims this surface.
   * - Silent-by-contract classes (excluded code review, `No commits expected`, an unreadable row) announce
   *     nothing — the shared `narratesWithheldVerdictSurface` predicate is what keeps this arm and the
   *     wake-side arm answering one question, and AC4 is the reason it stays silent for an excluded card.
   * - Called only on the POST-REVIVAL bucket, so a card RUFU-532's revival just re-armed is never narrated as
   *     parked. See the FNXC at the call site for the measured false-attribution this removes.
   *
   * The write reuses the capability-declined narration seam: `logEntryOnce` at the shared refusal window,
   * reached duck-typed (RUFU-382) so a store without the seam keeps the attribution in the log line instead of
   * failing the tick. Narration writes no column, status, pause, or stall field.
   */
  private async announceParkedVerdictSurface(task: Task): Promise<void> {
    const surface = classifyReviewVerdictSurface(task);
    if (!narratesWithheldVerdictSurface(surface)) return;
    const episode = `${surface.code}:${surface.owner}`;
    if (this.parkAttributionAnnounced.get(task.id) === episode) return;
    this.parkAttributionAnnounced.set(task.id, episode);

    const sentence = withheldVerdictSurfaceParkLine(task.id, surface);
    log.warn(`${this.projectTag}${sentence}`);
    try {
      await this.options.store.logEntryOnce?.(task.id, {
        action: sentence,
        outcome: "refused",
        dedupeKey: `review-dispatch-parked-withheld:${task.id}:${surface.code}`,
        windowMs: ReviewDispatchSweep.REFUSAL_HISTORY_WINDOW_MS,
      });
    } catch (error) {
      // As with the decline narration: the park already stands, so a failed announcement is a log detail.
      log.debug(`${this.projectTag}Could not record the parked-verdict attribution for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * FNXC:ReviewNothingToReview 2026-12-16-04:34 (RUFU-1263):
   * Name the `nothing-to-review` state on the card, once per card per window. Measured instance (RUFU-1242,
   * 2026-11-30): the card sat `in-review` with its branch at the main tip, zero commits ever authored, zero
   * recorded step results, and reviewer sessions were still burned on it three times in one day; the only
   * surviving signal was a branch reflog of `reset: moving to <main tip>` entries that base refresh rewrites
   * every time main moves. One History line plus one audit row replace that reflog-only signal with something
   * no `reset --hard` can rewrite.
   *
   * Containment discipline (AGENTS lifecycle containment): the sentence names the sanctioned exits in
   * operator words - the re-entry an operator triggers with Retry (and the agent-side `fn_task_retry`), plus
   * the audited review bypass for an operator who decides to close the gate instead - and writes NOTHING
   * else. No column, no status, no pause, no `stallReason`, no `workflowStepResults` row, no attempt-budget
   * write: only the named recovery owner (execution re-entry) may re-enter execution, this card adds no
   * automatic mover, and `NotificationService` stays the single notifier.
   *
   * The write reuses the shipped narration seam: `logEntryOnce` at the shared refusal window, duck-typed
   * (RUFU-382) with a `logEntry` fallback and a process-volatile episode set, exactly as
   * `announceCapabilityDecline` does. The audit row follows only when the History line actually appended.
   */
  private async announceNothingToReview(task: Task, state: ReviewDeliveryState | undefined): Promise<void> {
    const action = `Review dispatch withheld for ${task.id}: nothing-to-review. The card's branch carries zero own commits ` +
      "(it sits at the integration branch tip) and its enabled pre-merge gates hold zero recorded results, " +
      "so no reviewer session is owed for this card. Sanctioned exits: an operator Retry (or the agent-side " +
      "fn_task_retry) re-enters execution for a card whose steps never ran, or the audited review bypass closes " +
      "the gate instead. This line writes no lane move, status, pause, or attempt-budget change.";
    let announced = false;
    try {
      if (this.options.store.logEntryOnce) {
        announced = await this.options.store.logEntryOnce(task.id, {
          action,
          outcome: "refused",
          dedupeKey: `review-nothing-to-review:${task.id}`,
          windowMs: ReviewDispatchSweep.REFUSAL_HISTORY_WINDOW_MS,
        });
      } else if (!this.nothingToReviewAnnounced.has(task.id)) {
        this.nothingToReviewAnnounced.add(task.id);
        await this.options.store.logEntry(task.id, action, "refused");
        announced = true;
      }
    } catch (error) {
      // The withhold already stands in the classification, so a failed announcement is a log detail.
      log.debug(`${this.projectTag}Could not record the nothing-to-review line for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // The row proves the emission, so a deduplicated (unwritten) line emits no row: RUFU-382's marker rule.
    if (!announced) return;
    log.warn(`${this.projectTag}nothing-to-review: ${task.id} - no reviewer work dispatched`);
    await emitBoundedRunAudit(this.options.store, {
      taskId: task.id,
      agentId: "review-dispatch-sweep",
      runId: generateSyntheticRunId("review-dispatch-sweep", task.id),
      // RUFU-430: an out-of-enum domain silently destroys every row; `database` is the enum member this family uses.
      domain: "database",
      mutationType: "task:review-nothing-to-review",
      target: task.id,
      metadata: {
        taskId: task.id,
        deliveryCensus: state?.census ?? "unknown",
        stepCensus: state?.stepCensus ?? 0,
        ...(state?.gateCount !== undefined ? { gateCount: state.gateCount } : {}),
        ...(state?.branchPresence !== undefined ? { branchPresence: state.branchPresence } : {}),
        outcome: "announced",
      },
    });
  }

  /** Every classification is actionable or surfaced exactly once, never once per 15 s tick. */
  private logBucketChange(taskId: string, bucket: ReviewDispatchClass, rows: ReviewerRunRow[]): void {
    if (bucket === "review-in-flight" || bucket === "awaiting-handoff") {
      this.lastLoggedBucket.delete(taskId);
      return;
    }
    if (this.lastLoggedBucket.get(taskId) === bucket) return;
    this.lastLoggedBucket.set(taskId, bucket);
    const detail = `attempts=${rows.length}`;
    if (bucket === "never-dispatched" || bucket === "stalled-attempt") {
      log.log(`${this.projectTag}${bucket}: ${taskId} (${detail})`);
      return;
    }
    /*
    FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
    The B7 log line names the next eligible instant, because a bare bucket count cannot answer "when will this
    be tried again" — the question this card was filed with. The instant is re-derived from the same pure
    resolver the classifier used, so the line and the disposition cannot disagree.
    */
    if (bucket === "no-usable-model-backoff") {
      const backoff = resolveNoUsableModelBackoff(rows);
      const waitDetail = backoff
        ? `${detail}, nextProbe=${new Date(backoff.nextEligibleMs).toISOString()}, witnessed=${backoff.attempts}`
        : detail;
      log.warn(`${this.projectTag}${bucket}: ${taskId} (${waitDetail}) - provider availability refusal, budget not charged`);
      return;
    }
    log.warn(`${this.projectTag}${bucket}: ${taskId} (${detail}) — no reviewer work dispatched`);
  }
}

function emptyClasses(): Record<ReviewDispatchClass, number> {
  return {
    "never-dispatched": 0,
    "capability-declined": 0,
    "verdict-recorded": 0,
    "stalled-attempt": 0,
    "review-in-flight": 0,
    parked: 0,
    "excluded-review-level": 0,
    "excluded-paused": 0,
    "nothing-reviewable": 0,
    "nothing-to-review": 0,
    "no-reviewer": 0,
    "reviewer-busy": 0,
    "no-usable-model-backoff": 0,
    "awaiting-handoff": 0,
  };
}
