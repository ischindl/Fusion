/*
FNXC:ReviewDispatchBudgetEpoch 2026-11-28-13:55 (RUFU-532):
Durable record for the two decisions the review dispatcher makes about an exhausted attempt budget.

`ReviewDispatchSweep` is the only thing that starts review work, and until RUFU-532 step 2 the only durable trace
of an exhausted budget was a `log.warn` on a bucket-change edge — so "why has this card in review had no reviewer
for two days?" was answerable only from a log buffer that rotates. The two rows below are the difference between
"the engine granted its one automatic second chance" and "the engine refused, and here is the door": the first
proves a card was handed a bounded revival, the second is the terminal state an operator has to be able to find.

Both are emitted ONLY when a card-level fact was written:

  * `revived` follows an accepted epoch close (the next pass cannot reach the arm again, so the rate is bounded by
    the state change itself), and
  * `exhausted` follows a `logEntryOnce` write that actually landed, the way RUFU-382 makes a marker prove an
    emission. The arm is reached on every 15 s tick for a card that stays `parked`, so a row keyed on nothing but
    the refusal would be one row per tick — the flood the decline recorder replaced, in a new place.

SEAM: the awaited outcome lane, for the reason `review-dispatch-decline-audit.ts` documents — this record's whole
value is being queryable after the fact, and since RUFU-453 the void lane hands rows to a buffered drain, so an
accepted emit is not yet a durable row. The await is bounded and adds no per-tick cost on the common path because
neither arm is reached unless a card is budget-exhausted.
*/

import type { ReviewerRunRow } from "@fusion/core";
import type { RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";
import { emitBoundedRunAuditWithOutcome } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";

/** One automatic epoch close was granted to this card. */
export const REVIEW_BUDGET_REVIVAL_MUTATION_TYPE = "task:review-dispatch-budget-revived";

/** The automatic budget is spent; the card stays `parked` until an operator acts. */
export const REVIEW_BUDGET_REVIVAL_EXHAUSTED_MUTATION_TYPE = "task:review-dispatch-budget-exhausted";

export type ReviewBudgetRevivalOutcome = "revived" | "exhausted";

/**
 * Attribution only, never a decision input: which class of failure the newest non-retired attempt carries.
 * `engine-lost` and `lane-declined` are exempt from the budget (RUFU-559, RUFU-682), so seeing them here means
 * the row is describing the card's history, not the reason it is parked.
 */
export type ReviewBudgetFailureKind = "dispatch-failed" | "engine-lost" | "lane-declined" | "unknown";

const DISPATCH_FAILED_PREFIX = "dispatch-failed:";
const ENGINE_LOSS_PREFIX = "engine-lost:";
const LANE_DECLINE_PREFIX = "lane-capability-declined:";

/** Reads the newest non-retired attempt's first reason. Never throws, never invents a class. */
export function reviewBudgetFailureKind(rows: readonly ReviewerRunRow[]): ReviewBudgetFailureKind {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row || row.invalidatedAt != null) continue;
    const first = (row.failureReasons ?? []).find((reason) => typeof reason === "string" && reason.length > 0);
    if (!first) return "unknown";
    if (first.startsWith(DISPATCH_FAILED_PREFIX)) return "dispatch-failed";
    if (first.startsWith(ENGINE_LOSS_PREFIX)) return "engine-lost";
    if (first.startsWith(LANE_DECLINE_PREFIX)) return "lane-declined";
    return "unknown";
  }
  return "unknown";
}

export interface ReviewBudgetRevivalAuditInput {
  readonly host: RunAuditSinkHost;
  readonly taskId: string;
  readonly projectId: string | null | undefined;
  readonly outcome: ReviewBudgetRevivalOutcome;
  /** The revival number this decision is about: 1 on the grant, the spent count + 1 on the refusal. */
  readonly attempt: number;
  readonly limit: number;
  readonly failureKind: ReviewBudgetFailureKind;
  /** Attempts retired by this epoch close; 0 on a refusal, which retires nothing. */
  readonly retiredRunCount: number;
}

/**
 * Record one review-budget decision for one card.
 *
 * Returns whether a row was attempted. Never throws and never rejects: a diagnostic may not break the dispatch
 * pass it observes, and the caller does not branch on the result — the await exists for durability, not control.
 */
export async function recordReviewBudgetRevival(input: ReviewBudgetRevivalAuditInput): Promise<boolean> {
  try {
    const mutationType = input.outcome === "revived"
      ? REVIEW_BUDGET_REVIVAL_MUTATION_TYPE
      : REVIEW_BUDGET_REVIVAL_EXHAUSTED_MUTATION_TYPE;
    await emitBoundedRunAuditWithOutcome(input.host, {
      agentId: "system",
      runId: generateSyntheticRunId("review-budget-revival", input.taskId),
      domain: "database",
      mutationType,
      target: input.taskId,
      taskId: input.taskId,
      metadata: {
        outcome: input.outcome,
        attempt: input.attempt,
        limit: input.limit,
        failureKind: input.failureKind,
        retiredRunCount: input.retiredRunCount,
      },
    } as never);
    return true;
  } catch {
    return false;
  }
}
