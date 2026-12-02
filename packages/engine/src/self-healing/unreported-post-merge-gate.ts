/*
FNXC:PostMergeRecovery 2026-12-02-06:30 (RUFU-465, code-review P1):
The sweep reports the ABSENCE of a report, so it may not hold its own opinion about what an absence is.
Its classifier used to read `task.workflowStepResults` directly and named `failed`, `skipped`, and
`not-approved` rows as findings — but those rows are answers the gate already gave, and every answer has an
owner (`FN-8492` rewrites an orphaned `pending` row, `FN-7720` waives a refused one, the convergence ladder
drives a `REVISE`). Naming them here made this pass a second, unowned claimant over a card another lane is
already working, and it inflated the count: a landed card whose verification ran and refused is not "a gate
nobody reported". Findings now come out of core's OWN decision — `resumable` (zero-record or honest not-run
carrier) and `pending` (dispatched, never answered) — so the sweep's vocabulary is exactly the two states for
which no answer exists, and the closed enum shrank to match.

FNXC:PostMergeRecovery 2026-12-02-02:02 (RUFU-465 Step 4):
Every recovery for a missing post-merge verification gate had a gate that the wedged card could never pass.
`isPostMergeGateRecoveryDue` requires a resumable decision or a due re-check; RUFU-611's terminal branch
returns without dispatching anything; the re-seed's four surfaces all stop at a card whose status is already
`failed`. So a card whose required gate refused and whose disposition the auto-replan arm already wrote off
had NO owner that would even say so — it was not repaired and it was not reported, which is the "the only
outcome is a wedge nobody reports" condition the original report named.

This module is the reporting owner, and it is deliberately THIN. It transitions nothing, parks nothing and
notifies nobody: it answers one question about one card — is a required post-merge gate unreported here, and
is nobody already working on it? — and hands the answer to one audit row. A card admitted here stays exactly
as it was, because the recovery that acts on it already exists and may simply not be due yet; what was
missing was the ability to count the cards that are waiting.

Three rules keep it from becoming a second opinion about recovery:
- **Admission ignores `status` on purpose.** A `failed` card is the population this sweep exists to see, and
  every existing owner refuses it. Excluding one status is how an ownerless class survives its own fix.
- **Admission requires a LANDING.** Post-merge evidence is owed only after the delivery, so a review-lane card
  with no confirmed merge is not this sweep's population at all — and skipping it before the per-card reads is
  also what keeps a board of unmerged review cards from costing one git probe each.
- **The ledger check is a suppression, never an admission.** A runnable, unclaimed successor means a pass is
  already queued, and reporting that is a count of sweeps rather than a count of wedges. Absent evidence
  (a store that cannot read the ledger) suppresses nothing — an unreadable ledger must not silence the only
  record that says a card was found waiting.
*/
import type { PostMergeEvidenceGateStatus, Task, WorkflowStepResult } from "@fusion/core";

/** The gate is owed a report and has none that counts as one. */
export const POST_MERGE_GATE_UNREPORTED_EVENT = "task:post-merge-gate-unreported";

/**
 * The two states this sweep reports, as a closed enum for the audit row.
 *
 * Both are the SAME fact from two directions: no report exists. `missing` is core's own state and covers a
 * gate that never wrote a row as well as the honest not-run carrier (RUFU-375's ladder); `pending` is a gate
 * that was dispatched and never answered. Anything else — `failed`, `REVISE`, an unwaived `skipped`, a
 * non-approval verdict — is a report that EXISTS, and the lane that owns answers (re-seed, convergence,
 * `FN-8492`'s orphaned-pending rewrite, `FN-7720`'s waiver) owns it exclusively.
 */
export const UNREPORTED_POST_MERGE_GATE_STATES = ["missing", "pending"] as const;

export type UnreportedPostMergeGateState = (typeof UNREPORTED_POST_MERGE_GATE_STATES)[number];

/** One report-only finding: the card, the gate, and the fixed-enum reason it is unreported. */
export interface UnreportedPostMergeGateFinding {
  gateId: string;
  /** Fixed enum, never the row's prose. Only the two no-answer states are representable. */
  state: UnreportedPostMergeGateState;
  /**
   * How long the card has owed this report, measured from the EARLIEST durable instant that proves the debt
   * — the landing, or the gate row's own dispatch when it is older. Never `0` for a card that landed in the
   * past: a constant zero pins the dedupe bucket at `:0` forever, which turns "one row per window of
   * waiting" into "one row per process" for the sweep's most common shape.
   */
  ageMs: number;
}

/**
 * The slice of core's `RequiredPostMergeEvidenceDecision` this classifier consumes.
 *
 * Structural rather than imported so the function stays a pure unit-testable seam, and deliberately widened
 * on `reason`: core owns the vocabulary, and this sweep may only ever distinguish `pending` from everything
 * else, so a new reason core adds is an ANSWER by default here — the safe direction for a witness that must
 * not become a second claimant over a gate somebody already refused.
 */
export type PostMergeGateDecisionLike =
  | { outcome: "finalizable" }
  | { outcome: "resumable"; gateId: string }
  | { outcome: "blocked"; gateId: string; reason: string };

/** The instant a gate row was produced, or `null` when the row carries no readable clock. */
function gateRowInstantMs(row: WorkflowStepResult | undefined): number | null {
  const text = row?.completedAt ?? row?.startedAt ?? "";
  const instant = Date.parse(text);
  return Number.isFinite(instant) ? instant : null;
}

/** The single row for one gate, when exactly one exists. */
function singleGateRow(gateId: string, results: readonly WorkflowStepResult[]): WorkflowStepResult | undefined {
  const rows = results.filter((entry) => entry.workflowStepId === gateId);
  return rows.length === 1 ? rows[0] : undefined;
}

/**
 * Classify core's decision about one card into a reportable finding.
 *
 * The gate is decided by the merge door's own authority, not by rows this sweep reads: `resumable` is the
 * zero-record / refused-to-run absence, and `blocked:pending` is a dispatch that never answered. Every other
 * arm — approval, waiver, duplicate, `failed`, `skipped`, a negative verdict, or nothing owed — returns
 * `undefined`, because a gate that SPOKE is another lane's business.
 */
export function classifyUnreportedPostMergeGate(
  decision: PostMergeGateDecisionLike,
  results: readonly WorkflowStepResult[],
  nowMs: number,
  claimAgeMs: number,
): UnreportedPostMergeGateFinding | undefined {
  if (decision.outcome === "finalizable") return undefined;
  const gateId = decision.gateId;
  if (decision.outcome === "blocked" && decision.reason !== "pending") return undefined;
  if (decision.outcome !== "resumable" && !(decision.outcome === "blocked" && decision.reason === "pending")) {
    return undefined;
  }
  /*
   * The debt began at the EARLIEST durable proof of it. For a zero-record gate that is the landing — the
   * moment the card started owing the report — because a never-run gate has no row clock to consult. When a
   * carrier row exists (a not-run skip, or a row still `pending`), its own instant is the other candidate,
   * and the older of the two wins so the wait is never understated into a bucket that has already been
   * announced.
   */
  const rowInstant = gateRowInstantMs(singleGateRow(gateId, results));
  const rowAgeMs = rowInstant === null ? 0 : Math.max(0, nowMs - rowInstant);
  return { gateId, state: decision.outcome === "resumable" ? "missing" : "pending", ageMs: Math.max(claimAgeMs, rowAgeMs) };
}

/**
 * The card's own age as a claim on the missing report, taken from durable landing facts.
 *
 * The landing stamp is the primary instant because post-merge evidence is owed from the moment the delivery
 * is confirmed. `updatedAt` and `createdAt` are the fallbacks for a card whose merge record carries no stamp
 * (an older row, a lane that recorded the confirmation without the clock); when none is readable the age is
 * honestly `0` — the absence of a clock is not evidence of a long wait, and inventing one would announce a
 * wedge as older than the card.
 */
export function postMergeGateClaimAgeMs(
  task: Pick<Task, "mergeDetails" | "updatedAt" | "createdAt">,
  nowMs: number,
): number {
  for (const candidate of [task.mergeDetails?.mergedAt, task.updatedAt, task.createdAt]) {
    if (!candidate) continue;
    const instant = Date.parse(String(candidate));
    if (Number.isFinite(instant)) return Math.max(0, nowMs - instant);
  }
  return 0;
}

/**
 * Count EVERY required post-merge gate with no report, not just the one the decision stopped at.
 *
 * The decision returns the first blocking gate in IR order, while the audit row claims a COUNT. Deriving it
 * from core's per-gate states keeps one authority for what is owed; a `not-approved` state whose row is
 * literally `pending` joins the count because that is the one `not-approved` shape with no answer in it.
 * Zero is representable and means nothing is owed, which the caller reports rather than clamps.
 */
export function countUnreportedPostMergeGates(
  statuses: readonly Pick<PostMergeEvidenceGateStatus, "gateId" | "state">[],
  results: readonly WorkflowStepResult[],
): number {
  let unreported = 0;
  for (const status of statuses) {
    if (status.state === "missing") {
      unreported += 1;
      continue;
    }
    if (status.state !== "not-approved") continue;
    if (singleGateRow(status.gateId, results)?.status === "pending") unreported += 1;
  }
  return unreported;
}

/**
 * Is somebody already going to run this gate?
 *
 * A `runnable` or `retrying` continuation for this exact gate that no lane has claimed yet is a queued pass,
 * so the card is not waiting unreported. Any other ledger state — terminal, held, running under a live lease,
 * or an empty ledger — says nothing is queued.
 *
 * `ledgerReadable: false` is the honest-absence shape: it suppresses nothing, because a sweep that silenced
 * the only record of a wedge whenever its own read failed would report a healthy board precisely when the
 * board became unreadable.
 */
export function isPostMergeGatePassAlreadyQueued(
  gateId: string,
  ledger: ReadonlyArray<{ nodeId: string; state: string; leaseOwner?: string | null }>,
  ledgerReadable: boolean,
): boolean {
  if (!ledgerReadable) return false;
  return ledger.some((item) => item.nodeId === gateId
    && (item.state === "runnable" || item.state === "retrying")
    && !item.leaseOwner);
}

/**
 * Dedupe window keyed on the CARD's own age, not on wall clock.
 *
 * A wall-clock bucket re-announces a wedge on every calendar window whether or not anything changed, so a
 * card that has waited 30 days produces a row per window forever. Dividing the FINDING's age by the window
 * makes the record advance only as the wait itself advances: one row per additional window of waiting, and a
 * card whose gate finally reports stops producing rows because it stops being a finding at all.
 */
export const POST_MERGE_GATE_UNREPORTED_WINDOW_MS = 6 * 60 * 60_000;

export function unreportedPostMergeGateKey(taskId: string, finding: UnreportedPostMergeGateFinding): string {
  const bucket = Math.floor(finding.ageMs / POST_MERGE_GATE_UNREPORTED_WINDOW_MS);
  return `${taskId}:${finding.gateId}:${finding.state}:${bucket}`;
}

/**
 * The exact metadata shape of one row. It is a closed type with no free-text field so prose is
 * unrepresentable by construction: a verdict's notes, the gate's prompt text, and any error sentence have no
 * parameter through which they could arrive.
 */
export interface UnreportedPostMergeGateMetadata {
  taskId: string;
  column: string;
  workflowStepId: string;
  state: UnreportedPostMergeGateState;
  /** The card's own disposition at read time, reported rather than used as an admission filter. */
  taskStatus: string;
  ageMs: number;
  /** Fixed enum: whether an acting recovery exists for this shape and is not yet due. */
  recoveryDue: "due" | "not-due" | "unknown";
  /** Number of required post-merge gates with no accepted report on this card (>= 1). */
  unreportedGateCount: number;
}

/**
 * A task with the fields this sweep reads, so a slimmed row cannot silently pass as complete.
 *
 * `mergeDetails` is not incidental: landedness is an admission condition and the landing stamp is the primary
 * clock for the finding's age, so a projection that drops it would both admit unmerged cards and collapse
 * every age claim to the card clock.
 */
export type UnreportedPostMergeGateTask = Pick<
  Task,
  | "id"
  | "column"
  | "status"
  | "workflowStepResults"
  | "enabledWorkflowSteps"
  | "mergeDetails"
  | "updatedAt"
  | "createdAt"
>;
