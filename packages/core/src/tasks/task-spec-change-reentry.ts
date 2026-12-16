import { buildPreservedPlanRespecifyPatch } from "../planner/plan-approval.js";
import { PLAN_REVIEW_GROUP_ID } from "../workflows/builtin-plan-review-group.js";
import { isSupersededStepResult } from "../workflows/workflow-step-results.js";
import type { WorkflowStepResult } from "../types/workflow/workflow-steps.js";

/*
FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
The second half of the comment-delivery contract. Routing a spec-change comment to a planner is inert
without re-entry: `todo` is a ready lane for EXECUTION, and nothing re-admits a card with an approved
plan and `status: "todo"` to planning. This module is the durable re-entry half — it writes the graph's
canonical replan signal (`status: "needs-replan"`, which triage's todo-column rediscovery already
consumes, so NO column move is required or performed) and records the request as ONE episode under a
single sourceMetadata key.

Three invariants this module owns:
1. ONE durable shape shared with the sanctioned `/spec/revise` route: the patch REUSES
   `buildPreservedPlanRespecifyPatch`, so the spec stays as revision source, the approval carriers
   (`approvedPlanFingerprint`, `awaitingApprovalReason`, superseded plan-review results) are retired,
   and a stale fingerprint alone can never pass as current approval again.
2. The status write and the episode land together in ONE `updateTask` call, so no half-state exists.
3. The episode carries ids and a timestamp only — never the comment body. A repeated delivery of the
   same comment is idempotent: an already-`needs-replan` card is `already-queued` and written again
   zero times.

The channel never moves a card. A workflow whose intake has `autoTriage: false` would strand a card
moved into it (the documented precedent on the `/spec/revise` route), so the re-entry target is the
status write IN PLACE.
*/

/** The single sourceMetadata key the request episode lives under. Fixed key, audit-visible. */
export const SPEC_CHANGE_REPLAN_EPISODE_KEY = "specChangeReplanRequest";

/**
 * The bounded repair budget: the self-healing sweep re-applies the idempotent patch at most this many
 * times per episode before it stops and reports the exhausted no-action row. Never an unbounded retry.
 */
export const SPEC_CHANGE_REPLAN_ATTEMPT_BOUND = 3;

/** Closed disposition set. Fixed enum, audit-visible. */
export type SpecChangeReplanOutcome = "requeue" | "already-queued" | "held" | "not-applicable";

/**
 * Fixed refusal codes for a disposition that wrote nothing. Never prose — the audit row and the
 * History line quote these tokens, and an error string never enters either.
 */
export type SpecChangeReentryRefusal =
  | "user-paused"
  | "live-session"
  | "terminal-lane"
  | "lane-unknown"
  | "already-queued"
  | "plan-never-approved"
  | "store-capability-missing"
  | "write-failed";

/** The task facts the disposition needs; a plain subset so a caller may pass a hydrated task or a row. */
export interface SpecChangeReentryTaskFacts {
  column: string;
  status?: string | null;
  userPaused?: boolean;
  paused?: boolean;
  sessionFile?: string | null;
  approvedPlanFingerprint?: string | null;
  awaitingApprovalReason?: string | null;
  workflowStepResults?: WorkflowStepResult[];
  /** Computed by the caller from lifecycle placement (complete/archived role); defaults to false. */
  terminalLane?: boolean;
}

/** The store capability the inline write needs. `TaskStore` satisfies it; fakes may omit it. */
export interface SpecChangeReentryStoreHost {
  updateTask?: (id: string, patch: Record<string, unknown>) => Promise<unknown>;
}

/** The card-log capability for the durable History line; optional, because delivery must not need it. */
export interface SpecChangeReentryLogSink {
  logEntryOnce?: (
    id: string,
    input: { action: string; outcome?: string; dedupeKey: string; windowMs: number },
  ) => Promise<unknown>;
}

/*
FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
The durable History line, extracted so the inline delivery write AND the sanctioned spec-revision
channels (`POST /tasks/:id/spec/revise`, the plan-reject arm) all publish the SAME sentence under the
SAME dedupe key — one History vocabulary for one durable fact, no second wording per channel. A
missing writer or a throwing write is swallowed: the status write is the guarantee, the sentence is
the visibility.
*/
export async function writeSpecChangeReentryHistoryLine(
  logSink: SpecChangeReentryLogSink | null | undefined,
  taskId: string,
  commentId: string,
): Promise<void> {
  if (!logSink?.logEntryOnce) return;
  try {
    await logSink.logEntryOnce(taskId, {
      action: "Spec change requested - card re-queued for replanning",
      outcome: `request ${commentId}; status needs-replan written in place`,
      dedupeKey: `spec-change-reentry:${taskId}:${commentId}`,
      windowMs: 6 * 60 * 60 * 1000,
    });
  } catch {
    // A failed History write cannot undo the durable status write; the audit row still names it.
  }
}

/** True when the card carries CURRENT plan evidence: an approval carrier or an un-superseded plan-review row. */
export function hasCurrentPlanEvidence(task: SpecChangeReentryTaskFacts): boolean {
  if (task.approvedPlanFingerprint) return true;
  if (task.awaitingApprovalReason) return true;
  return Boolean(
    task.workflowStepResults?.some(
      (result) => result.workflowStepId === PLAN_REVIEW_GROUP_ID && !isSupersededStepResult(result),
    ),
  );
}

/*
FNXC:SpecChangeReentry 2026-12-16-15:37 (RUFU-816):
Code review P0: the bounded sweep must distinguish "the inline write did not stick" from "the request
was FULFILLED". The re-entry patch retires both approval carriers (`approvedPlanFingerprint`,
`awaitingApprovalReason`) and supersedes every current plan-review row IN THE SAME ATOMIC WRITE as
the episode, so any fresh read carrying a non-null approval carrier or a non-superseded plan-review
row necessarily POSTDATES the request: a completed replan cycle (or a fresh approval) already
fulfilled it. Without this predicate the sweep re-applied the patch to fulfilled cards, destroyed
their fresh approval, and burned two extra replan cycles per request — for every channel that writes
the episode (comment delivery, `/spec/revise`, the plan-reject arm), not just the comment shape.
A fulfilled card is skipped silently: the episode stays in place as evidence, and a NEW request
overwrites it atomically with a fresh `requestedAt` and `attempts: 1`.
*/
export function isSpecChangeRequestFulfilled(task: SpecChangeReentryTaskFacts): boolean {
  if (task.status === "needs-replan") return true;
  return hasCurrentPlanEvidence(task);
}

/**
 * The pure disposition. Guards first, then the idempotency check, then the plan-evidence premise.
 *
 * `requeue` means the card is eligible for the durable replan write; every other outcome writes
 * NOTHING, so a repeated delivery, a paused card, a live session, a terminal card, and a card whose
 * plan was never approved are all distinguishable in the audit row without reading any prose.
 */
export function specChangeReplanDisposition(input: {
  task: SpecChangeReentryTaskFacts;
  userPaused?: boolean;
  hasLiveSession?: boolean;
}): SpecChangeReplanOutcome {
  const { task } = input;
  if (input.userPaused || task.userPaused || task.paused) return "held";
  if (input.hasLiveSession || (typeof task.sessionFile === "string" && task.sessionFile.trim().length > 0)) return "held";
  if (task.terminalLane) return "held";
  if (task.status === "needs-replan") return "already-queued";
  if (!hasCurrentPlanEvidence(task)) return "not-applicable";
  return "requeue";
}

/** The refusal code a non-`requeue` disposition maps to, for the audit row's fixed enum. */
export function specChangeReentryRefusalFor(outcome: SpecChangeReplanOutcome): SpecChangeReentryRefusal | undefined {
  switch (outcome) {
    case "held": return "user-paused"; // refined by the caller when it knows which guard fired
    case "already-queued": return "already-queued";
    case "not-applicable": return "plan-never-approved";
    case "requeue": return undefined;
  }
}

/**
 * The re-entry patch. ONE atomic shape: the shared preserved-plan respecify patch (so the comment
 * channel and `/spec/revise` converge on one durable form) plus the episode under its single key.
 *
 * FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
 * The episode carries `requestedAt`, `commentId`, `source` and `attempts` — ids and a timestamp, never
 * the comment body. `attempts` starts at 1 on the inline write and grows only in the bounded sweep.
 */
export function buildSpecChangeReentryPatch(input: {
  task: Pick<SpecChangeReentryTaskFacts, "workflowStepResults">;
  commentId: string;
  source: string;
  requestedAt: string;
  attempts?: number;
}): Record<string, unknown> & { sourceMetadataPatch: Record<string, unknown> } {
  return {
    ...buildPreservedPlanRespecifyPatch(input.task, input.requestedAt),
    sourceMetadataPatch: {
      [SPEC_CHANGE_REPLAN_EPISODE_KEY]: {
        requestedAt: input.requestedAt,
        commentId: input.commentId,
        source: input.source,
        attempts: input.attempts ?? 1,
      },
    },
  };
}

export interface SpecChangeReentryResult {
  applied: boolean;
  outcome: SpecChangeReplanOutcome;
  /** Fixed refusal code when nothing was written. Never prose. */
  refusal?: SpecChangeReentryRefusal;
}

/** The episode shape the sweep reads back; ids and a timestamp only, never prose. */
export interface SpecChangeReplanEpisode {
  requestedAt: string;
  commentId: string;
  source: string;
  attempts: number;
}

/*
FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
The ONE reader of the episode key, shared by the bounded sweep and its tests. A malformed episode
(missing/non-string ids, a non-numeric attempt count) reads as absent: the sweep never repairs from a
shape it cannot fully quote, and a corrupt episode is left for the next human pass rather than being
reinterpreted.
*/
export function readSpecChangeReplanEpisode(task: {
  sourceMetadata?: Record<string, unknown> | null;
}): SpecChangeReplanEpisode | undefined {
  const raw = task.sourceMetadata?.[SPEC_CHANGE_REPLAN_EPISODE_KEY];
  if (!raw || typeof raw !== "object") return undefined;
  const episode = raw as Record<string, unknown>;
  if (typeof episode.requestedAt !== "string" || typeof episode.commentId !== "string" || typeof episode.source !== "string") {
    return undefined;
  }
  if (typeof episode.attempts !== "number" || !Number.isFinite(episode.attempts)) return undefined;
  return {
    requestedAt: episode.requestedAt,
    commentId: episode.commentId,
    source: episode.source,
    attempts: episode.attempts,
  };
}

/**
 * Apply the re-entry inline: decide, then write status + episode in ONE `updateTask` call, then make
 * the fact visible on the card itself through the deduped History seam.
 *
 * Fail-soft by construction: a missing capability or a throwing write is REPORTED (`write-failed`),
 * never thrown — the comment body is already durable in the recipient's inbox by the time this runs,
 * and a failed re-entry write must not turn a delivered comment into a failed delivery. The bounded
 * self-healing sweep is the named recovery owner when the inline write does not land.
 */
export async function applySpecChangeReentry(input: {
  store: SpecChangeReentryStoreHost;
  taskId: string;
  task: SpecChangeReentryTaskFacts;
  commentId: string;
  source: string;
  requestedAt?: string;
  userPaused?: boolean;
  hasLiveSession?: boolean;
  logSink?: SpecChangeReentryLogSink | null;
}): Promise<SpecChangeReentryResult> {
  const outcome = specChangeReplanDisposition({
    task: input.task,
    userPaused: input.userPaused,
    hasLiveSession: input.hasLiveSession,
  });
  if (outcome !== "requeue") {
    // A held disposition must not report a guard it did not measure: the caller's facts decide which
    // guard fired, and the audit vocabulary stays a closed set either way.
    const refusal = outcome === "held"
      ? (input.userPaused || input.task.userPaused || input.task.paused
        ? "user-paused"
        : input.hasLiveSession || (typeof input.task.sessionFile === "string" && input.task.sessionFile.trim())
          ? "live-session"
          : "terminal-lane")
      : specChangeReentryRefusalFor(outcome);
    return { applied: false, outcome, refusal };
  }
  if (!input.store.updateTask) {
    return { applied: false, outcome, refusal: "store-capability-missing" };
  }
  const requestedAt = input.requestedAt ?? new Date().toISOString();
  try {
    await input.store.updateTask(input.taskId, buildSpecChangeReentryPatch({
      task: input.task,
      commentId: input.commentId,
      source: input.source,
      requestedAt,
    }));
  } catch {
    // The sweep is the recovery owner; report the failure, never throw it into the delivery funnel.
    return { applied: false, outcome, refusal: "write-failed" };
  }
  // The durable History line on the card itself: the evidence exists on the card, not only in the
  // audit store. Deduped per (card, comment) so a replay never repeats the sentence.
  await writeSpecChangeReentryHistoryLine(input.logSink, input.taskId, input.commentId);
  return { applied: true, outcome };
}