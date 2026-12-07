/*
FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
A review-lane card whose every workflow continuation is terminal has NO claimant by construction: the
dispatch sweep dispatches from live continuations' gates, `reconcile-stranded-continuations` enumerates only
ACTIVE rows, `reconcile-stranded-workflow-continuations` reclaims rows in active states, the unrun-gate lanes
require a `missing` gate row (zero rows) or a `failed` STATUS plus a not-run refusal sentence, and
`reconcile-orphaned-pending-step-results` hands its residue to a recovery whose premise these cards do not
match. Measured 2026-12-01: 26 cards sat exactly there, engine silent for two days, and the only write that
ever moved one was an operator Retry. Silent stranding was the worst of the available dispositions; this
module is the classifier that gives the shape an owner.

The owner's ladder is RUFU-532's, not a new invention: AT MOST ONE automatic episode reopen per card and
gate (the lane-owned sibling of the board Retry's `[verdictless-gate-episode]` reopen, recorded durably under
its own key so the two markers stay distinguishable), then an explicit engine-authored park with a named
`pausedReason`, one History sentence naming both sanctioned exits (board Retry — which clears an engine
auto-pause AND re-arms the reseed budget — and the audited review bypass), and one mailbox notice per window.
Never both actions for one card, never neither.

Deliberately PURE and store-free: every branch is testable without a database, and the sweep owns all reads
and writes. Admission requires the caller to have resolved the review lane and the required gate identity;
this module decides nothing from prose, paths, or error sentences.
*/
import {
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  REVIEW_STRANDING_PARK_PAUSE_REASON,
  type Task,
  type WorkflowStepResult,
} from "@fusion/core";

/*
FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
The park reason is core's constant, re-exported so the literal has exactly one spelling across the two
packages and the Retry allow-list in `manual-retry-reset.ts` consumes the SAME exported literal this lane
writes (the RefusalOwnership rule: a repeated string on the matching side is a drift that silently
orphans every parked card).
*/
export { REVIEW_STRANDING_PARK_PAUSE_REASON };

/** The durable episode key recording this lane's own revivals. Key-level `sourceMetadataPatch` writes only. */
export const REVIEW_STRANDING_METADATA_KEY = "reviewContinuationStranding" as const;

/** The History marker prefix of this lane's automatic episode reopen. Deliberately NOT a prefix of the
 * operator's `[verdictless-gate-episode]` marker: the two doors stay distinguishable in the durable log,
 * and a strike tally keyed on the operator marker can never count this lane's line. */
export const REVIEW_STRANDING_EPISODE_MARKER_PREFIX = "[review-stranding-episode]" as const;

/**
 * The fixed per-gate episode-reset marker this lane's revive History line opens with. It joins the
 * reseed budget's episode vocabulary (core's `countGateReseedStrikesInLog` scans the newest boundary
 * of ANY named episode marker), so a lane-owned reopening resets the engine's own episode-scoped tally
 * exactly as an operator restart does — through a marker no other lane writes and no operator door
 * claims. The revival write and the History line must share this spelling; the sentence builder below
 * is the only producer.
 */
export function reviewStrandingGateEpisodeResetMarker(gateId: string): string {
  return `${REVIEW_STRANDING_EPISODE_MARKER_PREFIX} gate '${gateId}'`;
}

/** RUFU-532's sibling value: one automatic reopen per card and gate, then a park. Never infinite; the
 * operator door re-opens again beyond it (Retry re-arms the budget and clears this lane's pause). */
export const MAX_AUTO_STRANDING_EPISODE_REVIVALS = 1;

/** Run-audit event names, declared once here so the emitter, the tests, and the docs share one spelling. */
export const REVIEW_STRANDING_REVIVED_EVENT = "task:review-continuation-stranding-revived" as const;
export const REVIEW_STRANDING_PARKED_EVENT = "task:review-continuation-stranding-parked" as const;

/**
 * The closed refusal vocabulary. Every value is produced by a branch below; nothing may be added that no
 * branch can produce (the card's own rule), and no success value is expressible here.
 */
export type ReviewStrandingRefusalCode =
  /** The card does not resolve to a review lane — outside every review-lane owner by construction. */
  | "not-review-lane"
  /** Soft-deleted: no owner acts on a tombstone. */
  | "deleted"
  /** An operator hold. Retry-and-unpause is the operator's door; this lane never lifts it. */
  | "user-paused"
  /** Any standing pause, including this lane's own park from an earlier pass: already dispositioned. */
  | "paused-other-owner"
  /** Project auto-merge processing is withheld (project `autoMerge: false` or the card's own). */
  | "auto-merge-off"
  /** A confirmed landing is terminal; its close-out belongs to the landed-review lanes. */
  | "already-landed"
  /** A live continuation exists — work is in flight and this lane is invisible to it by design. */
  | "active-continuation"
  /** A live executing session owns the card. */
  | "live-session"
  /** A work-item claim lease is still within its expiry — an owner is defending it. */
  | "live-lease"
  /** The card holds no required pre-merge gate at all. */
  | "no-required-gate"
  /** The target gate's latest row is `passed`/approved: the gate is satisfied, nothing is owed. */
  | "gate-satisfied"
  /** The target gate's latest row carries an operator `bypassedBy` waiver: an audited human decision. */
  | "gate-bypassed"
  /** The target gate's latest row is a verdict-bearing refusal (e.g. REVISE): the remediation lane owns it. */
  | "gate-verdict-bearing"
  /** The target gate has no result row: the FN-9243 unrun-gate lanes own that shape, not this one. */
  | "gate-row-missing"
  /** Any other latest-row shape (`skipped` without waiver, `pending`, ...): no claimable fact here. */
  | "gate-not-verdictless-failed";

/** One gate's automatic-revival record inside the durable episode. */
export interface ReviewStrandingGateEpisode {
  revivals: number;
  firstAt: string;
  lastAt: string;
}

export interface ReviewStrandingEpisode {
  gates: Record<string, ReviewStrandingGateEpisode>;
}

/**
 * Reads this lane's own episode. Absent, `null`, or malformed reads as "no revival spent" — the tolerant
 * direction: an unreadable episode costs one extra automatic chance on a card that was ownerless anyway,
 * while a false "spent" would strand it again, which is the defect this module exists to remove.
 */
export function readReviewStrandingEpisode(
  task: Pick<Task, "sourceMetadata"> | null | undefined,
): ReviewStrandingEpisode | undefined {
  const raw = task?.sourceMetadata?.[REVIEW_STRANDING_METADATA_KEY];
  if (!raw || typeof raw !== "object") return undefined;
  const gates = (raw as Partial<ReviewStrandingEpisode>).gates;
  if (!gates || typeof gates !== "object") return undefined;
  return { gates: gates as Record<string, ReviewStrandingGateEpisode> };
}

/** Key-level patch fragment charging one automatic revival for `gateId`. Merged into the caller's write. */
export function reviewStrandingRevivalPatch(
  gateId: string,
  now: number,
  prior?: ReviewStrandingEpisode,
): { sourceMetadataPatch: Record<string, unknown> } {
  const at = new Date(now).toISOString();
  const gates = { ...(prior?.gates ?? {}) };
  const previous = gates[gateId];
  gates[gateId] = {
    revivals: (previous?.revivals ?? 0) + 1,
    firstAt: previous?.firstAt ?? at,
    lastAt: at,
  };
  return { sourceMetadataPatch: { [REVIEW_STRANDING_METADATA_KEY]: { gates } } };
}

export type ReviewContinuationStrandingDecision =
  | {
    action: "revive";
    gateId: string;
    /** 1-based ordinal of this automatic revival within the card's episode. */
    revivalAttempt: number;
    revivalLimit: number;
  }
  | {
    action: "park";
    gateId: string;
    /** How many automatic revivals this gate's episode already holds. */
    revivalCount: number;
  }
  | {
    action: "none";
    code: ReviewStrandingRefusalCode;
    /** The target gate when the refusal is gate-shaped, else undefined. */
    gateId?: string;
  };

/** The pure input: the sweep reads all of it; this module derives nothing from a store or a clock. */
export interface ReviewStrandingClassificationInput {
  /** The card resolves to a review lane (the sweep resolves lanes through the project vocabulary). */
  inReviewLane: boolean;
  /** All work-item rows for the card, any state. */
  workItems: readonly Pick<import("@fusion/core").WorkflowWorkItem, "state" | "leaseOwner" | "leaseExpiresAt">[];
  /** A live executing session owns the card (the sweep's in-process liveness probe). */
  hasLiveSession: boolean;
  /** The card's own pause/auto-merge/landing fields plus its episode, as read from the durable row. */
  task: Pick<Task, "sourceMetadata" | "userPaused" | "paused" | "pausedReason" | "deletedAt" | "autoMerge" | "mergeDetails">;
  /** Core's `allowsAutoMergeProcessing` answer for the resolved settings. */
  autoMergeProcessingAllowed: boolean;
  /** Required pre-merge gate ids (the sweep resolves them through core's gate resolver). */
  requiredPreMergeStepIds: readonly string[];
  /** The card's gate result rows; the latest row per gate is resolved here, once. */
  workflowStepResults: readonly WorkflowStepResult[] | undefined;
  /**
   * Core's reseed re-arm boundary for this card (`readGateReseedReArmFloorMs`), which an operator Retry
   * stamps. A revival record older than the boundary belongs to a PRIOR episode and no longer spends the
   * current one's single automatic reopening — this is what keeps the operator door from being narrowed by
   * this lane's bound (the RUFU-1294 Step 5 S2 fourth act). `undefined` = never re-armed; the record is
   * then lifetime-scoped.
   */
  operatorEpisodeFloorMs?: number;
}

/** Core's ONE latest-row resolution restated purely: filter by id, take the last. */
function latestResultForStep(
  results: readonly WorkflowStepResult[] | undefined,
  workflowStepId: string,
): WorkflowStepResult | undefined {
  return results?.filter((candidate) => candidate.workflowStepId === workflowStepId).at(-1);
}

/**
 * The classification. Order matters and each clause is a named refusal: suppression checks come before
 * budget checks so a user-paused card never spends a revival it cannot use, and the structural stranding
 * checks (zero active rows) come before the gate facts so a card with work in flight is never classified.
 */
export function classifyReviewContinuationStranding(
  input: ReviewStrandingClassificationInput,
  now: number = Date.now(),
): ReviewContinuationStrandingDecision {
  if (!input.inReviewLane) return { action: "none", code: "not-review-lane" };
  if (input.task.deletedAt) return { action: "none", code: "deleted" };
  if (input.task.userPaused) return { action: "none", code: "user-paused" };
  // Any standing pause — this lane's own park, an engine stall park, or another owner's — is a
  // disposition already on the card. This lane parks once and never re-parks or re-revives over it.
  if (input.task.paused) return { action: "none", code: "paused-other-owner" };
  if (input.task.autoMerge === false || !input.autoMergeProcessingAllowed) {
    return { action: "none", code: "auto-merge-off" };
  }
  if (input.task.mergeDetails?.mergeConfirmed === true) return { action: "none", code: "already-landed" };

  const active = input.workItems.filter((item) =>
    (ACTIVE_WORKFLOW_WORK_ITEM_STATES as readonly string[]).includes(item.state));
  if (active.length > 0) return { action: "none", code: "active-continuation" };
  if (input.hasLiveSession) return { action: "none", code: "live-session" };
  const liveLease = input.workItems.some((item) =>
    !!item.leaseOwner && Date.parse(item.leaseExpiresAt ?? "") > now);
  if (liveLease) return { action: "none", code: "live-lease" };

  if (input.requiredPreMergeStepIds.length === 0) return { action: "none", code: "no-required-gate" };
  // The earliest required gate decides the target, in the order the caller resolved them (IR order).
  for (const gateId of input.requiredPreMergeStepIds) {
    const row = latestResultForStep(input.workflowStepResults, gateId);
    if (!row) continue; // a missing row belongs to the FN-9243 lanes; keep scanning for a verdict-less one.
    if (row.status === "failed" && row.verdict === undefined) {
      /*
      The claimable fact: a required gate whose latest row died without a verdict, on a card with no
      runnable continuation. One automatic revival per card and gate PER EPISODE, then the park. The
      operator's re-arm boundary (Retry) ends an episode: a revival recorded before the boundary was spent
      in a prior episode and does not deny the current one its automatic reopening.
      */
      const episode = readReviewStrandingEpisode(input.task);
      const record = episode?.gates[gateId];
      const spentInCurrentEpisode = !!record
        && (input.operatorEpisodeFloorMs === undefined
          || Date.parse(record.lastAt) >= input.operatorEpisodeFloorMs);
      const revivals = spentInCurrentEpisode ? (record?.revivals ?? 0) : 0;
      if (revivals >= MAX_AUTO_STRANDING_EPISODE_REVIVALS) {
        return { action: "park", gateId, revivalCount: revivals };
      }
      return {
        action: "revive",
        gateId,
        revivalAttempt: revivals + 1,
        revivalLimit: MAX_AUTO_STRANDING_EPISODE_REVIVALS,
      };
    }
  }
  /*
  No verdict-less-failed required gate exists. Name the closest true refusal rather than a generic one:
  an absent row is another lane's shape, a satisfied or waived gate is a decision this lane must not
  reopen, and a verdict-bearing row is the remediation lane's input.
  */
  for (const gateId of input.requiredPreMergeStepIds) {
    const row = latestResultForStep(input.workflowStepResults, gateId);
    if (!row) continue;
    if (row.status === "passed" || row.verdict === "APPROVE" || row.verdict === "APPROVE_WITH_NOTES") {
      return { action: "none", code: "gate-satisfied", gateId };
    }
    if (row.status === "skipped" && row.bypassedBy) return { action: "none", code: "gate-bypassed", gateId };
    if (row.status === "failed" && row.verdict !== undefined) {
      return { action: "none", code: "gate-verdict-bearing", gateId };
    }
  }
  for (const gateId of input.requiredPreMergeStepIds) {
    const row = latestResultForStep(input.workflowStepResults, gateId);
    if (!row) return { action: "none", code: "gate-row-missing", gateId };
  }
  return { action: "none", code: "gate-not-verdictless-failed" };
}

/**
 * The automatic episode-reopen History line. Deliberately NOT the operator marker's sentence: it names
 * itself as the lane-owned revival, states the bound (one automatic reopening, then a park), and names both
 * sanctioned exits in the words RUFU-532's `announceBudgetExhaustion` already uses.
 */
export function reviewStrandingReviveHistoryLine(gateId: string, attempt: number, limit: number): string {
  /*
  The line OPENS with the lane's fixed episode-reset marker: the reseed budget's episode scan treats the
  newest boundary of any named episode marker as the window start, so this line is what actually resets
  the engine's episode-scoped tally for the reopened gate. Changing its opening spelling breaks the
  reopen's budget effect, not merely its prose.
  */
  return `${reviewStrandingGateEpisodeResetMarker(gateId)} verdict-less re-run budget reopened by the `
    + `review-continuation owner (automatic revival ${attempt} of ${limit}): the card had no runnable continuation `
    + `and its '${gateId}' row died without a verdict, so a fresh gated review run is seeded for this card. `
    + `A second exhaustion parks this card with a notice; operator exits remain Retry and the audited review bypass.`;
}

/**
 * The park's History sentence: names what stopped, the durable disposition, and BOTH sanctioned exits —
 * the board Retry (which clears an engine auto-pause and re-arms the reseed budget) and the audited review
 * bypass. No blocker prose, no verdict, no path, no error sentence.
 */
export function reviewStrandingParkHistoryLine(gateId: string, revivalCount: number): string {
  return `[review-stranding-park] card holds no runnable continuation and required pre-merge gate '${gateId}' `
    + `died without a verdict after ${revivalCount} automatic reopening(s); automatic review recovery is stopped `
    + `for this card and it is parked under '${REVIEW_STRANDING_PARK_PAUSE_REASON}'. Operator exits: Retry `
    + `(reopens the budget and lifts this park) or the audited review bypass.`;
}

/** True only for the park THIS lane authored: the named pause reason and no operator hold over it. */
export function isReviewStrandingPark(
  task: Pick<Task, "paused" | "userPaused" | "pausedReason">,
): boolean {
  return task.paused === true
    && task.userPaused !== true
    && task.pausedReason === REVIEW_STRANDING_PARK_PAUSE_REASON;
}

/**
 * The deduped History sentence a consumer writes when the no-verdict re-seed lane refuses a stranded
 * card with `rerun-budget-exhausted` (or short-circuits on `hasExhaustedNoVerdictRecovery`), so the
 * refusal leaves a durable record on the card instead of a silent `continue` (RUFU-1294 Step 4's
 * narration requirement). Names both sanctioned exits; carries no blocker prose or error text.
 */
export function strandedBudgetExhaustedHistoryLine(
  gateId: string,
  refusal: "rerun-budget-exhausted" | "no-verdict-recovery-exhausted",
): string {
  const why = refusal === "rerun-budget-exhausted"
    ? "its rerun budget is spent"
    : "three prior deaths of the same recorded review input are already on the gate's row";
  return `[stranding-owner] no-verdict re-seed of gate '${gateId}' was refused (${refusal}): ${why};`
    + " the card keeps its gate row and the merge door stays shut. Operator exits: Retry the card (reopens"
    + " one episode) or run the audited review bypass.";
}
