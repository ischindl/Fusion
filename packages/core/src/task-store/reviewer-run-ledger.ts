import { sql } from "drizzle-orm";
import type { DbTransaction } from "../postgres/data-layer.js";
import type { TaskStore } from "../store.js";

/*
FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205):
`task_reviewer_runs` had a schema and zero writers, so nothing could answer "has reviewer
work already begun for this card?" and a surfaced verdict could exist with no durable
attempt behind it. This module is the ledger's only writer. The open run row is the
idempotency key the dispatch sweep reads, so a restart re-derives dispatch state from
committed rows rather than process memory.
*/

/** `running` is the un-finished state; every other value is terminal for that attempt. */
export type ReviewerRunStatus = "running" | "approve" | "revise" | "skipped" | "failed";

export const TERMINAL_REVIEWER_RUN_STATUSES = ["approve", "revise", "skipped", "failed"] as const;

/*
FNXC:ReviewLaneDispatch 2026-10-05-00:25 (RUFU-559):
Closed by reconciliation, not by judgement. Owned here (the ledger is the table's only writer) rather than as a
string literal in each consumer, because the recovery write and the budget read live in different packages and a
drift between the two is exactly how a reconciliation stops unblocking anything: recovery writes this prefix, and
`unfinishedAttempts` exempts exactly this prefix. Distinct from the dispatch sweep's own `dispatch-failed:` prefix
so a refusal to even start a session never reads as engine loss.
*/
export const REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX = "engine-lost:";

/*
FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
The close-reason vocabulary a stranded-run close may claim. Two facts, one closed enum:

- `engine-lost` — the generic engine loss: the liveness triple proved no session behind the attempt. This is
  the pre-existing sentence; it stays byte-identical so existing rows and assertions keep their meaning.
- `checkout-unrecorded` — the SAME proof plus one metadata fact the row itself carries: the card the attempt
  belonged to records neither a `worktree` nor a `branch`. The name claims only that. Nothing in the startup
  or maintenance path proves WHO cleared those fields, so "the checkout was removed" and "the checkout never
  existed" are indistinguishable here and are deliberately NOT split into invented reasons (RUFU-425: a
  persisted path is a claim about the past, and its absence is a claim about nothing). The acquisition-time
  proof of the checkout class belongs to the wake's own named decline, which `containUndispatchedReviewAttempt`
  interpolates into its close reason; that writer draws its class from the SAME prefix and needs no arm here.

The token is namespaced by `REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX` at composition time, so it never collides
with the three pre-existing `no-checkout` vocabularies in other domains (checkoutIdentity, the zero-commit
landing proof, the execution-rearm verdicts) or with the `*Unrecorded` i18n key family in the WIP-admission
stall surface. Because `isEngineLossReviewerRun` is a prefix `startsWith`, any `engine-lost:`-prefixed value -
including this one - inherits the dispatch-budget exemption by construction, and the value stays countable in
`failure_reasons` without prose ever entering run-audit.
*/
export const REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN = "checkout-unrecorded";

/**
 * The CLOSED set of close-reason classes a reviewer-run close may record. Both writers of `engine-lost:`
 * closes (the stranded-run sweep and the dispatch containment) compose their reasons from this vocabulary via
 * the prefix constant, so a durable ledger row from either writer is countable by one query. Typed, not
 * re-typed: the sweep's audit mirror (`closeReason`) is typed as this enum, never as a fresh literal union.
 */
export const REVIEWER_RUN_CLOSE_REASONS = {
  engineLost: "engine-lost",
  checkoutUnrecorded: REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN,
} as const;

export type ReviewerRunCloseReason =
  (typeof REVIEWER_RUN_CLOSE_REASONS)[keyof typeof REVIEWER_RUN_CLOSE_REASONS];

/** Whether a card row records NO checkout at all. An empty or whitespace-only field counts as unset. */
export function isReviewerCheckoutUnrecorded(fields: {
  worktree?: string | null;
  branch?: string | null;
}): boolean {
  const unset = (value: string | null | undefined): boolean =>
    value == null || String(value).trim().length === 0;
  return unset(fields.worktree) && unset(fields.branch);
}

/**
 * Derive the close-reason class from the proven facts of the card row the sweep re-reads. Pure: the caller
 * supplies the already-fetched task, and the predicate reads only the two checkout fields.
 */
export function deriveReviewerRunCloseReason(task: {
  worktree?: string | null;
  branch?: string | null;
}): ReviewerRunCloseReason {
  return isReviewerCheckoutUnrecorded(task)
    ? REVIEWER_RUN_CLOSE_REASONS.checkoutUnrecorded
    : REVIEWER_RUN_CLOSE_REASONS.engineLost;
}

/**
 * Compose an `engine-lost:` close reason from the closed enum. The generic class keeps the pre-existing
 * sentence shape verbatim; the checkout class carries its token so `isEngineLossReviewerRun` (a prefix
 * `startsWith`) still exempts it from the dispatch budget and the class stays countable.
 */
export function composeEngineLossReviewerRunCloseReason(
  classification: ReviewerRunCloseReason,
  detail: string,
): string {
  return classification === REVIEWER_RUN_CLOSE_REASONS.checkoutUnrecorded
    ? `${REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX}${REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN}: ${detail}`
    : `${REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX} ${detail}`;
}

/*
FNXC:ReviewDispatchBudgetEpoch 2026-11-28-12:05 (RUFU-532):
A supersession and an epoch close are two different facts, and the dispatch budget must see them apart.
`invalidateReviewerRunsForTask` without a reason means "this attempt is evidence about an older tip, and a new
attempt is opening now" — the sweep's own `supersedeFirst` path, which must keep spending the anti-loop budget or
`maxAttempts` becomes inert (RUFU-381's opposite polarity: unbounded re-dispatch). A REASONED invalidation means
"the board withdrew the evidence those attempts were made against" — the operator Retry that discards the
`code-review` gate row. Counting those would leave the card holding a budget it can no longer show a reason for:
zero gate rows and no dispatcher, which is the RUFU-452 silence.

Owned here for the same reason as the `engine-lost:` prefix: the writer and the budget read live in different
packages, and a drifted literal between them silently returns every epoch-closed card to `parked`.
*/
export const REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX = "operator-epoch-closed:";

/**
 * Whether an invalidated attempt was retired by an operator epoch close. BOTH facts are required: the marker alone
 * cannot tell supersession from epoch close, and invalidation alone is the sweep's ordinary re-dispatch.
 */
export function isOperatorEpochClosedReviewerRun(row: {
  failureReasons?: string[] | null;
  invalidatedAt?: string | null;
}): boolean {
  return row.invalidatedAt != null
    && (row.failureReasons ?? []).some((reason) => reason.startsWith(REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX));
}

/*
FNXC:ReviewDispatchBudgetEpoch 2026-11-28-13:50 (RUFU-532):
The second author of an epoch close: the dispatcher itself, granting its one bounded revival of an exhausted
budget (RUFU-532 step 2). Kept a SEPARATE prefix from the operator's because the two facts are not
interchangeable to an operator reading the card — one says "a human withdrew the evidence", the other says
"the engine spent its single automatic second chance" — and the revival must be auditable as the engine's own
action. A close is a close for the budget, which is why `isEpochClosedReviewerRun` accepts exactly these two
prefixes and nothing else: inventing a third prefix must never buy a discount on `maxAttempts`.
*/
export const REVIEWER_RUN_BUDGET_REVIVAL_REASON_PREFIX = "review-budget-revival:";

/** Whether an invalidated attempt was retired by the dispatcher's own bounded budget revival. */
export function isBudgetRevivalReviewerRun(row: {
  failureReasons?: string[] | null;
  invalidatedAt?: string | null;
}): boolean {
  return row.invalidatedAt != null
    && (row.failureReasons ?? []).some((reason) => reason.startsWith(REVIEWER_RUN_BUDGET_REVIVAL_REASON_PREFIX));
}

/**
 * Whether an invalidated attempt belongs to an EPOCH the board has withdrawn, rather than to the epoch now open.
 * This is the closed list of the two authors above; `dispatch()`'s unreasoned supersession is deliberately NOT
 * in it, so the anti-loop budget keeps spending on every ordinary re-dispatch.
 */
export function isEpochClosedReviewerRun(row: {
  failureReasons?: string[] | null;
  invalidatedAt?: string | null;
}): boolean {
  return isOperatorEpochClosedReviewerRun(row) || isBudgetRevivalReviewerRun(row);
}

/** Whether a closed attempt was orphaned by the process rather than judged by a reviewer. */
export function isEngineLossReviewerRun(row: { failureReasons?: string[] | null }): boolean {
  return (row.failureReasons ?? []).some((reason) => reason.startsWith(REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX));
}

/*
FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
The FOURTH cause-shaped exemption beside `engine-lost:`, the lane-capability decline signature, and the two
epoch-closure prefixes — and the first one written by the reviewer lane ITSELF. A provider that answers every
candidate model with the same 400 "Model is unavailable" is an infrastructure outage, the third instance of the
class RUFU-286 opened for `429` throttles and RUFU-288 for planning-fence refusals: it self-clears without anyone
touching the card, and the card cannot repair it. Measured 2026-11-08/09 (RUFU-540, RUFU-366): the cause sentence
lived only on the gate row — ZERO ledger rows carried it table-wide — so the dispatch sweep's anti-loop budget
could neither charge nor exempt it, and the card waited 5 h 18 m with nothing on its History naming the wait.

Owned here for the reason this module already states for every sibling prefix: the writer (the reviewer
escalation seam), the budget read (`unfinishedAttempts`), and the backoff clock (the dispatch sweep) live in
different packages, and a drifted literal between them silently re-charges the outage class to the card's budget.
The detail text is fixed and carries NO model identifiers: the row witnesses the CLASS, never the candidates.
*/
export const REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX = "no-usable-model:";

/** Fixed witness detail — never contains a model identifier, provider URL, or the cause sentence. */
export const NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL = "no usable model for the reviewer lane (provider availability refusal)";

/** Whether a terminal attempt died on the no-usable-model lane outage class. */
export function isNoUsableModelReviewerRun(row: { failureReasons?: string[] | null }): boolean {
  return (row.failureReasons ?? []).some((reason) => reason.startsWith(REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX));
}

/*
FNXC:ReviewLaneDispatch 2026-12-17-12:44 (RUFU-916):
The re-probe backoff, code-owned beside the prefix it keys on. Chosen in Step 1's probe against the measured
`DEFAULT_REVIEW_TICK_MS = 15_000` (60x the tick) and the measured 5 h 18 min recovery interval (RUFU-540):
BASE 15 min makes a short blip cost one extra dispatch; CEILING 4 h bounds a long outage to 6 re-probes/day
and still re-probes IN-WINDOW for an outage of the measured length (15 min, +30 min, +1 h, +2 h, then 4 h
 cadence). The clock is the ledger's own `completedAt` values, so the backoff survives a process restart
with no new task column and no per-card volatile state (RUFU-871's read-projection constraint).
*/
export const NO_USABLE_MODEL_REPROBE_BASE_MS = 15 * 60 * 1000;
export const NO_USABLE_MODEL_REPROBE_CEILING_MS = 4 * 60 * 60 * 1000;

/** Exponential re-probe horizon: `min(BASE * 2^(witnessedAttempts - 1), CEILING)`, floored at one witnessed attempt. */
export function noUsableModelReprobeDelayMs(witnessedAttempts: number): number {
  const n = Math.max(1, Math.floor(witnessedAttempts));
  // 2^(n-1) reaches Infinity only past ~1024 attempts; Math.min with the ceiling keeps the horizon finite.
  return Math.min(NO_USABLE_MODEL_REPROBE_BASE_MS * 2 ** (n - 1), NO_USABLE_MODEL_REPROBE_CEILING_MS);
}

/*
FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
Whether an open attempt's own lease window still defends it, which is the ONLY question RUFU-1222's lease
column is allowed to answer: `claim_run_id` is deliberately NOT read here. Attributing a row and defending a
row are different facts, and conflating them is what made the zombie class permanent instead of slow — the
reap became the one operation that could see a row's attribution, so a row written by a caller that had no
run id (which, until the change above, was every row the dispatch sweep wrote) could never be reaped by the
sweep whose whole job is reaping it. Measured 2026-11-29: 10 rows held the entire RunFusion review lane with
expired leases, zero sessions, and no claim, and the lane approved nothing all day.

Three shapes, one rule — a window that cannot state a future deadline defends nothing:
- `leaseExpiresAt == null` → not defended. Covers both a pre-0100 row and a row whose caller opted out of a
  window; an absent deadline is an absence of a claim, never a claim of liveness.
- unparseable → not defended, and that is reported rather than trusted: a lease the reader cannot read is
  evidence of nothing, and defaulting it to "defended" would make a malformed value a permanent shield.
- in the future → defended, by a holder this process may not be able to observe. That is the cross-instance
  protection RUFU-1222 added, and it stays byte-for-byte.

Owned HERE rather than inlined in the sweeper for the reason this module already states for the `engine-lost:`
prefix: the writer, the reap, and the budget read live in different packages, and a drifted predicate between
them silently returns every parked card to the lane.
*/
export function isReviewerRunLeaseDefended(
  row: { leaseExpiresAt?: string | null },
  nowMs: number,
): boolean {
  if (row.leaseExpiresAt == null) return false;
  const expiresAt = Date.parse(row.leaseExpiresAt);
  return Number.isFinite(expiresAt) && expiresAt > nowMs;
}

export interface ReviewerRunRow {
  id: string;
  taskId: string;
  reviewerAgentId: string;
  status: ReviewerRunStatus;
  reworkRound: number;
  startedAt: string;
  completedAt: string | null;
  /**
   * Set by supersession. Invalidation marks history without completing it, so the live-row
   * predicate needs this column explicitly: an invalidated row keeps `completedAt = null` and
   * must not be mistaken for the live attempt (#3619 review round 3).
   */
  invalidatedAt: string | null;
  /**
   * FNXC:WorkItemClaimLease 2026-11-26-10:50 (RUFU-1222): WHO opened the attempt and until WHEN it is
   * defended. `null` on every row written before migration 0100 — those rows are UNATTRIBUTED, which the
   * reconciliation lane classifies by the same proofs as before rather than invalidating. Optional so row
   * fixtures written before this field existed stay comparable.
   */
  claimRunId?: string | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  /**
   * Why a terminal attempt ended, when it recorded one. Optional and `undefined` (not `[]`) when the row
   * carries none, so the row shape stays comparable against fixtures written before this field existed.
   *
   * FNXC:ReviewLaneDispatch 2026-10-05-00:25 (RUFU-559): the dispatch sweep's anti-loop budget counts
   * unfinished attempts, and an attempt the engine itself orphaned was never an attempted review. Without
   * this field the sweep cannot tell "the reviewer judged and failed" from "the reviewer died with the
   * process", and reconciling a zombie would burn the card's budget instead of unblocking it.
   */
  failureReasons?: string[];
}

export interface OpenReviewerRunInput {
  projectId: string;
  taskId: string;
  /**
   * The board (workflow definition id) the card sat on when the review opened, and the value the
   * column requires. The schema's own "no board" value is `""` (its default), which is what a card
   * running the default fallback gets — provenance names a board only for a resolved selection, and
   * inventing one would misattribute the attempt. Nullable here once meant "live tasks carry no
   * board", but the column is NOT NULL: passing null failed the INSERT (caught by
   * review-lane-cli-entry-dispatch.pg.test.ts, the first caller this table ever had).
   */
  boardId: string;
  reviewerAgentId: string;
  reworkRound: number;
  /** ISO-8601 review start time; recorded even if the attempt never finishes. */
  at: string;
  /**
   * FNXC:WorkItemClaimLease 2026-11-26-10:50 (RUFU-1222): the claiming run, when the caller has one. This
   * is the minimum attribution the ledger was missing: without it a `running` row cannot be connected to
   * any session, and a lane that cannot attribute a run can only wait for it forever.
   */
  claimRunId?: string | null;
  /** Defaults to `reviewerAgentId` (the lane the review was routed to) when the caller names no holder. */
  leaseOwner?: string | null;
  /** Defaults to `at + REVIEWER_RUN_CLAIM_LEASE_MS`. */
  leaseExpiresAt?: string | null;
}

/**
 * One live row per (project, task): the partial unique index `task_reviewer_runs_live_unique`
 * rejects a second unfinished attempt instead of letting a second sweep tick double-dispatch.
 * "Live" means neither completed nor invalidated — an attempt that can still become a verdict —
 * which is the same definition the sweep classifier uses, so an index conflict and a classifier
 * "already dispatched" verdict can never disagree. A conflict returns `created: false`, which the
 * caller reads as "already dispatched" rather than as an error.
 */
export async function openReviewerRunInTransaction(
  tx: DbTransaction,
  input: OpenReviewerRunInput,
): Promise<{ created: boolean; id: string | null }> {
  const id = `revrun_${input.taskId}_r${input.reworkRound}_${input.at}`;
  /*
  FNXC:WorkItemClaimLease 2026-11-26-10:50 (RUFU-1222): every claim writes its owner AND its expiry, at
  the moment it is authored. Both default rather than staying NULL, because the failure this removes was
  precisely an open attempt with nothing on it to ask about: an attempt with no named holder and no
  defended window reads to every consumer as "someone is reviewing" forever.
  */
  const leaseOwner = input.leaseOwner ?? input.reviewerAgentId;
  const leaseExpiresAt = input.leaseExpiresAt
    ?? new Date(Date.parse(input.at) + REVIEWER_RUN_CLAIM_LEASE_MS).toISOString();
  const rows = await tx.execute(sql`
    INSERT INTO project.task_reviewer_runs
      (project_id, id, task_id, board_id, status, rework_round, reviewer_agent_id, started_at, created_at, updated_at,
       claim_run_id, lease_owner, lease_expires_at)
    VALUES
      (${input.projectId}, ${id}, ${input.taskId}, ${input.boardId}, 'running', ${input.reworkRound},
       ${input.reviewerAgentId}, ${input.at}, ${input.at}, ${input.at},
       ${input.claimRunId ?? null}, ${leaseOwner}, ${leaseExpiresAt})
    ON CONFLICT (project_id, task_id) WHERE invalidated_at IS NULL AND completed_at IS NULL DO NOTHING
    RETURNING id
  `) as unknown as Array<{ id: string }>;
  return { created: rows.length > 0, id: rows[0]?.id ?? null };
}

/** Terminal transition for the attempt, so the outcome survives restart and rework. */
export async function completeReviewerRunInTransaction(
  tx: DbTransaction,
  input: {
    projectId: string;
    id: string;
    /** The completion is additionally bound to this task: a caller that pairs a card with another card's run id completes nothing (#3619 review round 3). */
    taskId: string;
    status: Exclude<ReviewerRunStatus, "running">;
    at: string;
    summary?: string | null;
    failureReasons?: string[] | null;
  },
): Promise<boolean> {
  /*
  FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review C4):
  Completion is a ONE-WAY transition, guarded in the UPDATE itself: only a still-running, still-
  live row may take a terminal status. Without the guard, a late or duplicate completion (a stalled
  reviewer session whose callback finally lands after the sweep already superseded the attempt and
  dispatched a replacement) could overwrite a recorded approve/revise verdict or resurrect an
  invalidated attempt — rewriting review history from a straggling callback. `false` means the row
  had already left the running state; callers treat it as an already-settled attempt, not an error.
  */
  /*
  FNXC:WorkItemClaimLease 2026-11-26-10:50 (RUFU-1222): a settled attempt defends nothing, so its lease
  window is DROPPED by the same statement that settles it, while lease_owner and claim_run_id stay — who
  performed the attempt is history the ledger keeps, and what must stop asserting liveness is the window.
  (The prose lives outside the sql template because a backtick inside it would close the template.)
  */
  const rows = await tx.execute(sql`
    UPDATE project.task_reviewer_runs
       SET status = ${input.status},
           completed_at = ${input.at},
           lease_expires_at = NULL,
           updated_at = ${input.at},
           summary = COALESCE(${input.summary ?? null}, summary),
           failure_reasons = COALESCE(${input.failureReasons ? JSON.stringify(input.failureReasons) : null}, failure_reasons)
     WHERE project_id = ${input.projectId} AND id = ${input.id}
       AND task_id = ${input.taskId}
       AND status = 'running'
       AND invalidated_at IS NULL
       AND completed_at IS NULL
    RETURNING id
  `) as unknown as Array<{ id: string }>;
  return rows.length > 0;
}

/*
FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
The store-level entry point re-declared a NARROWER field list than the writer it forwards to. RUFU-1222 added
`claim_run_id` / `lease_owner` / `lease_expires_at` to `OpenReviewerRunInput` and to the INSERT, but left this
signature listing five fields, so the only production caller — `review-dispatch-sweep.ts`'s `dispatch()` —
physically could not attribute the row it opened. Every row it wrote carried `claim_run_id IS NULL` (5 071
rows table-wide measured 2026-11-29), which is the shape no consumer can answer a question about.

The entry point now takes `Omit<OpenReviewerRunInput, "projectId">` rather than a second hand-written list:
the writer's shape IS the contract, and re-typing a subset of it is how a column that exists for attribution
ends up unreachable from the lane that needs it. `projectId` stays excluded because the bound data layer, not
the caller, owns it.
*/
/**
 * Store-level entry point for callers outside task-store (the dispatch sweep), which have a
 * TaskStore rather than a transaction. `asyncLayer` is the same accessor the move path uses,
 * so ledger writes commit through one data layer instead of a second one.
 */
export async function openReviewerRunForTask(
  store: TaskStore,
  input: Omit<OpenReviewerRunInput, "projectId">,
): Promise<{ created: boolean; id: string | null }> {
  const projectId = requireProjectId(store, "openReviewerRunForTask", input.taskId);
  return projectId.layer.transactionImmediate((tx: DbTransaction) =>
    openReviewerRunInTransaction(tx, { ...input, projectId: projectId.projectId }),
  );
}

/**
 * Store-level counterpart of `completeReviewerRunInTransaction` for engine callers.
 * Returns whether this call performed the transition (`false` = the attempt had already settled).
 */
export async function completeReviewerRunForTask(
  store: TaskStore,
  input: {
    taskId: string;
    id: string;
    status: Exclude<ReviewerRunStatus, "running">;
    at: string;
    summary?: string | null;
    failureReasons?: string[] | null;
  },
): Promise<boolean> {
  const { layer, projectId } = requireProjectId(store, "completeReviewerRunForTask", input.taskId);
  return layer.transactionImmediate((tx: DbTransaction) => completeReviewerRunInTransaction(tx, { ...input, projectId }));
}

/**
 * Store-level counterpart of `findLiveReviewerRun` for engine callers holding a TaskStore.
 */
export async function findLiveReviewerRunForTask(store: TaskStore, taskId: string): Promise<ReviewerRunRow | null> {
  const { layer, projectId } = requireProjectId(store, "findLiveReviewerRunForTask", taskId);
  return layer.transactionImmediate((tx: DbTransaction) => findLiveReviewerRun(tx, { projectId, taskId }));
}

/*
FNXC:LaneCapabilityReviewRefusal 2026-10-15-17:22 (RUFU-682):
The review dispatch authority could not see that a dispatched attempt had been REFUSED, only that one had been
opened. A wake declined for lane capability (`… has roles "reviewer"; implementation task …`) left its attempt row
`running`, so `reconcile-stranded-reviewer-runs` closed it as `engine-lost:` — the one reason class the anti-loop
budget exempts — and the sweep dispatched the same deterministic mismatch again (SANE-484: attempts 20…25 across
one afternoon, zero sessions, zero merge rows). Refusing a binding requires the refusal to be a FACT on the row the
dispatch owns, so the decline writes it here, at the moment the decline happens, through the ledger's own one-way
completion guard.

Keyed on (task, this reviewer): a decline from lane A must never settle lane B's in-flight attempt, and no row is
ever invented — a decline with no live attempt (a timer wake on a bound card) witnesses nothing and changes nothing,
which is what makes calling this from every wake safe. Takes no lifecycle action and moves no column.
*/
export async function declineReviewerRunForLane(
  store: TaskStore,
  input: { taskId: string; reviewerAgentId: string; reason: string; at: string },
): Promise<boolean> {
  const { layer, projectId } = requireProjectId(store, "declineReviewerRunForLane", input.taskId);
  return layer.transactionImmediate(async (tx: DbTransaction) => {
    const live = await findLiveReviewerRun(tx, { projectId, taskId: input.taskId });
    // (card, lane) is the whole identity here: the live slot is one row per card, and the row names the lane the
    // dispatch routed it to. A row held by ANOTHER lane is not ours to settle, and a wake with no open attempt (a
    // timer wake on a bound card) writes nothing — which is what makes calling this from every wake safe. The
    // heartbeat's run id is deliberately not compared: it is a different identifier space from `revrun_*`.
    if (!live || live.reviewerAgentId !== input.reviewerAgentId) return false;
    return completeReviewerRunInTransaction(tx, {
      projectId,
      id: live.id,
      taskId: input.taskId,
      status: "failed",
      at: input.at,
      failureReasons: [input.reason],
    });
  });
}

/*
FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916):
The no-usable-model witness, mirroring `declineReviewerRunForLane`'s guarantees exactly: keyed on
(card, this reviewer), closes only the live row this reviewer owns, returns false when no live row exists or
another lane owns it, writes no column, takes no lifecycle action, and is safe to call from every wake. The
one addition is the identity refusal: the graph seam can legitimately pass `agentId: undefined`, and a witness
that GUESSED an identity would settle another lane's row or misattribute the close — an unknown reviewer
identity refuses the write instead.

A missing ledger row is a legitimate state, not an error: the sweep's `never-dispatched` path then owns the
card, and the reviewer's audit row records that honest absence (`witness: "absent"`).
*/
export async function witnessNoUsableModelReviewerRunFailure(
  store: TaskStore,
  input: { taskId: string; reviewerAgentId: string | null | undefined; at: string },
): Promise<boolean> {
  if (!input.reviewerAgentId) return false;
  const { layer, projectId } = requireProjectId(store, "witnessNoUsableModelReviewerRunFailure", input.taskId);
  return layer.transactionImmediate(async (tx: DbTransaction) => {
    const live = await findLiveReviewerRun(tx, { projectId, taskId: input.taskId });
    if (!live || live.reviewerAgentId !== input.reviewerAgentId) return false;
    return completeReviewerRunInTransaction(tx, {
      projectId,
      id: live.id,
      taskId: input.taskId,
      status: "failed",
      at: input.at,
      failureReasons: [`${REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX} ${NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL}`],
    });
  });
}

/**
 * Every attempt this card has ever had, oldest first, superseded rows included. The dispatch
 * sweep derives its anti-loop budget from these committed rows rather than from counters in
 * process memory, so a restart cannot hand a wedged card a fresh budget.
 */
export async function listReviewerRunsForTask(store: TaskStore, taskId: string): Promise<ReviewerRunRow[]> {
  const { layer, projectId } = requireProjectId(store, "listReviewerRunsForTask", taskId);
  return layer.transactionImmediate((tx: DbTransaction) => listReviewerRuns(tx, { projectId, taskId }));
}

/**
 * Store-level entry point for taking a stalled attempt out of the live slot. Callers must
 * supersede the stale row before opening its replacement: the partial unique index allows only
 * one live attempt per card, so an undispatchable zombie would otherwise block every retry.
 */
export async function invalidateReviewerRunsForTask(
  store: TaskStore,
  taskId: string,
  at: string,
  reason?: string,
): Promise<number> {
  const { layer, projectId } = requireProjectId(store, "invalidateReviewerRunsForTask", taskId);
  return layer.transactionImmediate((tx: DbTransaction) =>
    invalidateReviewerRunsInTransaction(tx, { projectId, taskId, at, reason }),
  );
}

/**
 * Ledger rows are project-scoped, and an unbound data layer would write rows no reader can
 * query. Both facts are required, so they fail loud instead of defaulting.
 */
function requireProjectId(store: TaskStore, fnName: string, taskId: string): { layer: NonNullable<TaskStore["asyncLayer"]>; projectId: string } {
  const layer = store.asyncLayer;
  if (!layer) throw new Error(`${fnName} requires the async data layer (task ${taskId})`);
  const projectId = layer.projectId;
  if (!projectId) throw new Error(`${fnName} requires a project-bound data layer (task ${taskId})`);
  return { layer, projectId };
}

/**
 * A newer commit makes prior attempts evidence about an older tip, not the current one.
 * Invalidation marks history rather than deleting it, so the rework round can advance and
 * the pre-existing attempts stay attributable.
 *
 * FNXC:ReviewDispatchBudgetEpoch 2026-11-28-12:05 (RUFU-532): a `reason` turns the marking into an epoch close
 * that the budget can read, so it is written into the SAME `failure_reasons` column the two existing budget
 * exemptions (`engine-lost:`, the lane-decline signature) are keyed on — a fourth parallel marker column would be
 * a third authority nobody joins. The reasons are merged in JS rather than with a `jsonb` merge expression because
 * `parseFailureReasons` deliberately tolerates unreadable text: casting that text in SQL would ERROR where the
 * reader only gives up, and a budget marker must never be the thing that breaks the write.
 */
export async function invalidateReviewerRunsInTransaction(
  tx: DbTransaction,
  input: { projectId: string; taskId: string; at: string; reason?: string },
): Promise<number> {
  /* FNXC:WorkItemClaimLease 2026-11-26-10:50 (RUFU-1222): supersession ends the defended window too —
     an invalidated attempt keeps its attribution as history and stops asserting that anyone is in it.
     Both write paths below (the no-reason bulk UPDATE and the per-row reason merge) clear the lease. */
  if (!input.reason) {
    const rows = await tx.execute(sql`
      UPDATE project.task_reviewer_runs
         SET invalidated_at = ${input.at}, lease_expires_at = NULL, updated_at = ${input.at}
       WHERE project_id = ${input.projectId} AND task_id = ${input.taskId} AND invalidated_at IS NULL
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    return rows.length;
  }

  const open = await tx.execute(sql`
    SELECT id, failure_reasons
      FROM project.task_reviewer_runs
     WHERE project_id = ${input.projectId} AND task_id = ${input.taskId} AND invalidated_at IS NULL
  `) as unknown as Array<{ id: string; failure_reasons: unknown }>;

  let closed = 0;
  for (const row of open) {
    const merged = mergeFailureReasons(row.failure_reasons, input.reason);
    const updated = await tx.execute(sql`
      UPDATE project.task_reviewer_runs
         SET invalidated_at = ${input.at}, lease_expires_at = NULL, updated_at = ${input.at}, failure_reasons = ${JSON.stringify(merged)}
       WHERE id = ${row.id} AND invalidated_at IS NULL
      RETURNING id
    `) as unknown as Array<{ id: string }>;
    closed += updated.length;
  }
  return closed;
}

/** Existing readable reasons are preserved; unparseable text is replaced, since no reader could use it anyway. */
function mergeFailureReasons(existing: unknown, reason: string): string[] {
  const prior = parseFailureReasons(existing) ?? [];
  return prior.includes(reason) ? prior : [...prior, reason];
}

/**
 * The question the pre-fix build could not ask: does this card already have an open
 * reviewer attempt? `null` means never dispatched.
 */
export async function findLiveReviewerRun(
  tx: DbTransaction,
  input: { projectId: string; taskId: string },
): Promise<ReviewerRunRow | null> {
  const rows = await tx.execute(sql`
    SELECT id, task_id, reviewer_agent_id, status, rework_round, started_at, completed_at, invalidated_at, failure_reasons,
           claim_run_id, lease_owner, lease_expires_at
      FROM project.task_reviewer_runs
     WHERE project_id = ${input.projectId} AND task_id = ${input.taskId}
       AND invalidated_at IS NULL AND completed_at IS NULL
     ORDER BY started_at DESC
     LIMIT 1
  `) as unknown as Array<Record<string, unknown>>;
  return reviewerRunRow(rows[0]);
}

/**
 * The full attempt history for one card. Deliberately includes invalidated and terminal rows:
 * the questions the sweep asks ("how many attempts never finished?") are about history, not
 * just the open slot.
 */
export async function listReviewerRuns(
  tx: DbTransaction,
  input: { projectId: string; taskId: string },
): Promise<ReviewerRunRow[]> {
  const rows = await tx.execute(sql`
    SELECT id, task_id, reviewer_agent_id, status, rework_round, started_at, completed_at, invalidated_at, failure_reasons,
           claim_run_id, lease_owner, lease_expires_at
      FROM project.task_reviewer_runs
     WHERE project_id = ${input.projectId} AND task_id = ${input.taskId}
     ORDER BY started_at, id
  `) as unknown as Array<Record<string, unknown>>;
  return rows.map(reviewerRunRow).filter((row): row is ReviewerRunRow => row !== null);
}

/*
FNXC:ReviewLaneDispatch 2026-10-05-00:20 (RUFU-559):
The ledger could ask two questions only: "is THIS card's attempt open?" and "what history does THIS card
have?". Both are keyed `WHERE task_id = ?`, so nothing in the repo could enumerate the fleet's unfinished
attempts — which is how 275 rows sat `status='running'` with no live session behind them (oldest 19 days),
holding 20 in-review cards. Measured 2026-10-04: not a single reviewer run in the system was actually live.
The row is never closed when its session dies with the engine, so every deploy converts live reviews into
stranded ones, and the dispatch sweep then reads the zombie as an unfinished attempt.

This is the missing scan, deliberately bounded and floor-gated: a reviewer session legitimately runs for
many minutes, so "old" is not yet "dead". 30 minutes is the code-owned floor below which a still-`running`
row is treated as a candidate for proof-of-death (the proof itself is the caller's liveness triple; this
query never asserts death). It returns candidates, never closes anything.
*/
export const REVIEWER_RUN_LIVENESS_FLOOR_MS = 30 * 60 * 1000;

/*
FNXC:WorkItemClaimLease 2026-11-26-10:50 (RUFU-1222):
The attempt row's own claim lease, armed at open. It MIRRORS the liveness floor rather than inventing a
second cadence, because the two must never disagree: a row whose lease is armed to anything SHORTER than
the floor would be reaped by its own scan while the floor still calls it young, and one armed LONGER would
carry an unexpired lease into a reap that already proved the holder dead. Importing the floor is what
keeps them one fact.

This lease is attribution plus the reap's floor made durable on the row; it is NOT a second authority to
kill a live attempt. A review attempt has no independent heartbeat to renew from, so expiry alone closes
nothing — the closer remains the proof of death (the caller's in-process liveness triple). What the column
buys is that an attempt left behind by a dead process can be ANSWERED: `reconcile-stranded-reviewer-runs`
reads it, names it, and refuses to close a row whose lease is still ahead of the clock.
*/
export const REVIEWER_RUN_CLAIM_LEASE_MS = REVIEWER_RUN_LIVENESS_FLOOR_MS;

/**
 * Attempts that are still occupying a card's live slot after the liveness floor has passed.
 * `started_at` is TEXT ISO-8601, so the cutoff is compared as text like every other time window here.
 */
export async function listStrandedLiveReviewerRuns(
  store: TaskStore,
  input: { floorMs?: number; limit: number },
): Promise<ReviewerRunRow[]> {
  const { layer, projectId } = requireProjectId(store, "listStrandedLiveReviewerRuns", "*");
  const cutoff = new Date(Date.now() - (input.floorMs ?? REVIEWER_RUN_LIVENESS_FLOOR_MS)).toISOString();
  return layer.transactionImmediate((tx: DbTransaction) =>
    listStrandedLiveReviewerRunsInTransaction(tx, { projectId, cutoff, limit: input.limit }),
  );
}

/** Transaction-level scan behind {@link listStrandedLiveReviewerRuns}. */
export async function listStrandedLiveReviewerRunsInTransaction(
  tx: DbTransaction,
  input: { projectId: string; cutoff: string; limit: number },
): Promise<ReviewerRunRow[]> {
  const rows = await tx.execute(sql`
    SELECT id, task_id, reviewer_agent_id, status, rework_round, started_at, completed_at, invalidated_at, failure_reasons,
           claim_run_id, lease_owner, lease_expires_at
      FROM project.task_reviewer_runs
     WHERE ${strandedReviewerRunCandidateWhere(input.projectId, input.cutoff)}
     ORDER BY started_at, id
     LIMIT ${input.limit}
  `) as unknown as Array<Record<string, unknown>>;
  return rows.map(reviewerRunRow).filter((row): row is ReviewerRunRow => row !== null);
}

/*
FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
The ONE candidate predicate. The list, the count, and the per-card grouped count below are three projections
of this single fragment, never three hand-written opinions: a second predicate is how a metric starts
claiming a population the sweep does not select (and the sweep's own registrations are source-pinned, so
moving them would break a tested contract). Text comparison of `started_at` matches every other time window
in this module.
*/
function strandedReviewerRunCandidateWhere(projectId: string, cutoff: string) {
  return sql`project_id = ${projectId}
       AND status = 'running'
       AND invalidated_at IS NULL
       AND completed_at IS NULL
       AND started_at < ${cutoff}`;
}

/*
FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
The operator-visible count beside the shipped list. ONE aggregate `count(*)` over the SAME extracted WHERE
fragment - never a list plus `.length`, because RUFU-871's note in the dashboard's store resolver documents
what a per-project 5 s read costs when it hydrates rows it then reduces to a number. Claim boundary, stated
for the metric's help text as well: this counts CANDIDATES past the age floor, never liveness-proved deaths -
the liveness triple is in-process engine state this reader does not own. Like the list, it returns candidates
and closes nothing.
*/
export async function countStrandedLiveReviewerRuns(
  store: TaskStore,
  input: { floorMs?: number } = {},
): Promise<number> {
  const { layer, projectId } = requireProjectId(store, "countStrandedLiveReviewerRuns", "*");
  const cutoff = new Date(Date.now() - (input.floorMs ?? REVIEWER_RUN_LIVENESS_FLOOR_MS)).toISOString();
  return layer.transactionImmediate(async (tx: DbTransaction) => {
    const rows = await tx.execute(sql`
      SELECT count(*)::int AS count
        FROM project.task_reviewer_runs
       WHERE ${strandedReviewerRunCandidateWhere(projectId, cutoff)}
    `) as unknown as Array<Record<string, unknown>>;
    return Number(rows[0]?.count ?? 0);
  });
}

/*
FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
The per-card concentration of the same population: `GROUP BY task_id` over the SAME extracted WHERE fragment,
one aggregate query, no list and no second predicate. This is what lets the dashboard tell a project whose
stranded rows sit on ONE looping card from one whose rows are spread thin - a project total cannot. The
result is keyed by task id and counted in rows; the dashboard derives its closed bucket set from it.
*/
export async function countStrandedLiveReviewerRunsByTask(
  store: TaskStore,
  input: { floorMs?: number } = {},
): Promise<Record<string, number>> {
  const { layer, projectId } = requireProjectId(store, "countStrandedLiveReviewerRunsByTask", "*");
  const cutoff = new Date(Date.now() - (input.floorMs ?? REVIEWER_RUN_LIVENESS_FLOOR_MS)).toISOString();
  return layer.transactionImmediate(async (tx: DbTransaction) => {
    const rows = await tx.execute(sql`
      SELECT task_id, count(*)::int AS count
        FROM project.task_reviewer_runs
       WHERE ${strandedReviewerRunCandidateWhere(projectId, cutoff)}
       GROUP BY task_id
    `) as unknown as Array<Record<string, unknown>>;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      if (row?.task_id == null) continue;
      counts[String(row.task_id)] = Number(row.count ?? 0);
    }
    return counts;
  });
}

function reviewerRunRow(row: Record<string, unknown> | undefined): ReviewerRunRow | null {
  if (!row) return null;
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    reviewerAgentId: String(row.reviewer_agent_id ?? ""),
    status: String(row.status) as ReviewerRunStatus,
    reworkRound: Number(row.rework_round ?? 0),
    startedAt: String(row.started_at),
    completedAt: row.completed_at == null ? null : String(row.completed_at),
    invalidatedAt: row.invalidated_at == null ? null : String(row.invalidated_at),
    claimRunId: row.claim_run_id == null ? null : String(row.claim_run_id),
    leaseOwner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseExpiresAt: row.lease_expires_at == null ? null : String(row.lease_expires_at),
    failureReasons: parseFailureReasons(row.failure_reasons),
  };
}

/** TEXT column holding a JSON string array; anything unreadable reads as "no recorded reason". */
function parseFailureReasons(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  if (Array.isArray(value)) return value.map(String);
  try {
    const parsed: unknown = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.map(String) : undefined;
  } catch {
    return undefined;
  }
}
