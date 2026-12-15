/*
FNXC:PostMergeEvidenceContract 2026-10-08-04:14 (RUFU-319):
`getRequiredPostMergeEvidenceDecision` was origin's gate for this block (`outcome !== "finalizable"`), and the
`origin-sync 2026-10-05` merge (9ecab8cae6) kept the import while taking the fork's rewrite of the body, which
answers the same three questions through the contract-aware seam: the blocker sentence from
`getRequiredPostMergeEvidenceBlocker`, the deferral fact from the structured
`getPostMergeEvidenceGateStatuses(...).state === "missing"` instead of origin's `outcome === "resumable"`, and
the revisit schedule because `resumeMissingPostMergeGate` tests `isPostMergeGateRecoveryDue` INTERNALLY
(post-merge-gate-reseed.ts, FNXC:PostMergeRecovery 2026-10-05-09:31) — so origin's pre-check here was redundant,
not missing. The import was therefore dead code that failed `pnpm lint`; every origin guarantee it carried is
still asserted by `confirmed-merge-must-finalize.test.ts` (`deferredPostMergeEvidence`, and
`resumedPostMergeEvidence` firing on the first poll only). Do not read this deletion as removing the hold.
*/
import {
  getPostMergeFinalizeBlocker,
  getRequiredPostMergeEvidenceBlocker,
  planConfirmedMergeChecklistReconciliation,
  resolveWorkflowIrForTask,
  resolveWorkflowIrForTaskWithProvenance,
  resolveCompleteColumn,
  resolveMergeOrchestrationColumn,
  columnHasFlag,
  clearMergeConfirmedTransientStatus,
  type MergeResult,
  type Task,
  type TaskStore,
  getPostMergeEvidenceGateStatuses,
 } from "@fusion/core";
import {
  isTerminalPostMergeReseedRefusal,
  type PostMergeGateReseedReason,
} from "./post-merge-gate-reseed.js";
import { resolvePostMergeEvidenceContract } from "./post-merge-evidence-contract.js";
/*
FNXC:PostMergeProducerSurface 2026-11-02-18:16 (RUFU-450):
The observation is resolved once per finalize pass beside the contract and handed to every gate read, so the
blocker, the deferral fact, the fenced re-read, and the re-seed seam all answer from one measurement. The
episode seam beside it is what turns this lane's unsatisfiable refusal into a bounded record instead of a
restatement at the poll rate.
*/
import { resolvePostMergeProducerSurface } from "./post-merge-producer-surface.js";
import {
  POST_MERGE_EVIDENCE_REFUSAL_METADATA_KEY,
  POST_MERGE_EVIDENCE_REFUSAL_REFRESH_FLOOR_MS,
  decidePostMergeEvidenceRefusal,
  isPostMergeProducerUnreachable,
  readPostMergeEvidenceRefusalEpisode,
  type PostMergeEvidenceRefusalEpisode,
} from "@fusion/core";
import { deliverMailboxMessageOnce, type MailboxNoticeOutcome } from "../notification/mailbox-delivery.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { createRunAuditor, generateSyntheticRunId, type DatabaseMutationType, type RunAuditor } from "../util/run-audit.js";
/*
FNXC:PostMergeExemptionAudit 2026-12-15-12:54 (RUFU-1391):
The sibling diagnostic's cadence window, imported rather than copied: one row per additional 6-hour window
of the card's own landing age is the bound this block reuses for its exemption episodes, and a second
literal would let the two diagnostics drift into announcing at different rates for the same card.
*/
import { POST_MERGE_GATE_UNREPORTED_WINDOW_MS } from "../self-healing/unreported-post-merge-gate.js";
import { cleanupLandedTaskWorktree } from "./post-landing-worktree-cleanup.js";
import { DASHBOARD_USER_ID, type MessageStore } from "@fusion/core";
import type { MergeWriteFence } from "./merge-write-fence.js";
/*
FNXC:ZeroCommitDeliveryProof 2026-09-26-09:40 (RUFU-274):
This module is the shared finalize primitive every merge lane ends in, so it is the last place a
`mergeConfirmed` / no-op claim can be tested against git before a card becomes `done`. `hasDurableMergeProof`
below proves that a CLAIM is durable; it cannot prove the claim is TRUE — RUFU-262's card reached done with
a confirmed no-op claim while its deliverable sat uncommitted in the worktree. The landing-proof door is
therefore asked separately, and before any cleanup, because a cleanup would destroy the evidence it reads.
*/
import { enforceZeroCommitLandingProof } from "./zero-commit-finalization-guard.js";
/*
FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
The third door on this primitive asks a question neither neighbour asks. `enforceZeroCommitLandingProof`
proves a claim is DURABLE, `enforceDefaultBranchLandingProof` proves the landing TRUTH against a ref
resolved from settings, and this door proves the claim's own CITATIONS resolve: RUFU-355's message cited
commits `976a2034d`/`59c633591` that answer "Not a valid object name" in every repo and a
`packages/engine/src/prompts/heartbeat.ts` no ref ever carried, while the card sat `column=todo` with
`mergeDetails={}`. Door A (`fn_task_done`) only checks existence, because a pre-merge claim legitimately
cites branch commits that this repo's `git merge --squash` default never makes ancestral; corroboration is
asked HERE, at the one moment delivery becomes believed, and it is a ladder (ref ancestry -> recorded
landed commit -> the canonical `Fusion-Task-Id` squash-landing proof plus commit ownership) for exactly
that reason. Positioned after both neighbours so a card that never actually landed is answered by the
doors whose class names its recovery owner, and a card that DID land is never re-refused on a later
re-probe of the same persisted `task.summary`. Refusal is a human WAIT: no `status`, no column move, no
`mergeDetails` write, and it returns before `cleanupLandedWorktree` destroys the evidence. Workspace cards
are skipped: the workspace ROOT is not a repository, so probing there is RUFU-425's read of an enclosing
checkout, and per-sub-repo claim evidence is named follow-up work.
*/
import {
  completionClaimDoorApplies,
  enforceCompletionClaimEvidence,
} from "./completion-claim-evidence-guard.js";
import {
  enforceDefaultBranchLandingProof,
  LANDING_PROOF_UNPROVEN_ERROR_PREFIX,
  measureDefaultBranchLandingProof,
} from "./default-branch-landing-proof-evidence.js";
import { resumeMissingPostMergeGate } from "./post-merge-gate-reseed.js";
import { isBoundedFinalizationRefusal, shouldRecordFinalizationRefusal } from "./finalization-refusal-notice.js";

/*
FNXC:WorkflowMergeFinalization 2026-07-19-07:20 (U7 / R2/R3/KTD-1):
Finalization moves a confirmed-merged card to the workflow's COMPLETE-trait column
(not the literal "done"), and treats the merge-orchestration column (not literal
"in-review") as the normal pre-complete review column. builtin:coding resolves to
`done` / `in-review` so the default pipeline is byte-identical; a custom workflow
(the benchmark) lands in its own `Done` / `Merging` columns. Resolution failure
falls back to the legacy literals so a bad IR never strands a proven-merged task.
*/
async function resolveFinalizationColumns(
  store: TaskStore,
  taskId: string,
): Promise<{ completeColumn: string; mergeColumn: string; isCompleteColumn: (columnId: string) => boolean }> {
  try {
    const ir = await resolveWorkflowIrForTask(store, taskId);
    return {
      completeColumn: resolveCompleteColumn(ir) ?? "done",
      mergeColumn: resolveMergeOrchestrationColumn(ir) ?? "in-review",
      isCompleteColumn: (columnId: string) => columnHasFlag(ir, columnId, "complete"),
    };
  } catch {
    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-23:51 (DELIBERATE-LITERAL — the FAIL-SOFT arm of an
    already-converted resolver): the resolved path is the `try` above. This block runs only when the
    workflow IR cannot be read at all, and its whole job is to answer with the built-in vocabulary so
    finalization keeps working rather than throwing. Resolving here is impossible by construction —
    the resolver is what just failed — so this is not pending conversion work and is marked instead of
    being left to re-offer itself as available on every census.
    */
    return {
      completeColumn: "done",
      mergeColumn: "in-review",
      /* DELIBERATE-LITERAL — the degraded fallback arm; the live arm above calls `columnHasFlag`.
         Reached only when IR resolution throws, where the legacy id is the only answer left. */
      isCompleteColumn: (columnId: string) => columnId === "done",
    };
  }
}

/*
FNXC:WorkflowMergeFinalization 2026-07-19-09:40 (R2/R7b):
The transition-race classifier must match the workflow's resolved COMPLETE column,
not the literal "done". moveTask targets the resolved completeColumn, so a race
error for a custom complete column (e.g. the benchmark's "shipped") says
"→ 'shipped'"; hardcoding "→ 'done'" skipped the already-done recovery branch and
rethrew, stranding a proven-merged task. Default stays "done" for builtin:coding
and legacy fallbacks.
*/
export function isInvalidDoneTransitionError(error: unknown, targetColumn = "done"): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("Invalid transition:") && message.includes(`→ '${targetColumn}'`);
}

export interface AutoMergeFinalizationResult {
  outcome: "done" | "already-done" | "blocked" | "missing";
  task: Task | null;
  previousColumn: string | null;
  reason?: string;
  /** True only for the graph-owned post-merge gate that must run before retrying finalization. */
  deferredPostMergeEvidence?: boolean;
  /*
  FNXC:MergePublishBeforeFinalize 2026-10-10-00:20 (RUFU-346):
  Names WHY the pass is blocked. `outcome: "blocked"` also covers a blocking task status, a column the
  lane may not write, and a failed landing-proof door, and those blockers do NOT mean the landed work is
  ready for the remote. The publish-before-blocked-finalization owner therefore needs the cause, not just
  the refusal: this flag is set only by the required-post-merge-evidence blocker, which is the one blocker
  that coexists with a durable landing. `deferredPostMergeEvidence` stays the resumability axis (can the
  graph still produce the gate?), so the two booleans answer different questions and are not redundant.
  */
  /** True when the block was raised by required post-merge evidence, i.e. the landing itself is durable. */
  postMergeEvidenceBlocked?: boolean;
  /** True when this invocation installed the missing graph-owned post-merge continuation. */
  resumedPostMergeEvidence?: boolean;
}

export interface FinalizeProvenAutoMergeTaskOptions {
  store: TaskStore;
  taskId: string;
  result?: MergeResult;
  rootDir?: string;
  audit?: RunAuditor;
  auditAgentId?: string;
  auditPhase?: string;
  source: "direct-ai-merge" | "merge-confirmed-fast-path" | "self-healing" | "workflow-graph-merge-finalize";
  log?: (message: string) => void | Promise<void>;
  fence?: MergeWriteFence;
  /*
  FNXC:UnrunPostMergeGateRecovery 2026-09-28-07:34 (RUFU-370):
  Optional by design. The mailbox lives on `MessageStore`, which `TaskStore` does not expose, so a finalizer
  only hands off through the mailbox where the caller already holds one (self-healing, project-engine).
  Every other caller still gets the durable audit row, and `deliverMailboxMessageOnce` reports
  `unavailable` rather than failing finalization when no store is wired.
  */
  messageStore?: Pick<MessageStore, "sendMessageOnce"> | null;
}

export type WorkflowDoneMergeProofVerdict =
  | { ok: true }
  | { ok: false; reason: string; metadata?: Record<string, unknown> };

function mergeProofLandedFiles(task: Task, result?: MergeResult): string[] {
  const files = result?.landedFiles ?? task.mergeDetails?.landedFiles ?? [];
  return Array.from(new Set(files.map((file) => file.trim()).filter(Boolean)));
}

function hasIncompleteWorkflowSteps(task: Task): boolean {
  return (task.steps ?? []).some((step) => step.status !== "done" && step.status !== "skipped");
}

export async function validateWorkflowDoneMergeProof(
  task: Task,
  options: {
    result?: MergeResult;
    checkWorkflowSteps?: boolean;
    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-23:20:
    The RESOLVED complete test, supplied by the caller. Omitted → the `done` literal, i.e. today's
    behaviour, which is the same default-to-legacy contract the lane-parameter vocabulary uses
    elsewhere. `resolveFinalizationColumns` in this file already builds exactly this predicate for
    its own guard; the two callers below now hand it down instead of re-asking with an id.
    */
    isCompleteColumn?: (columnId: string) => boolean;
  } = {},
): Promise<WorkflowDoneMergeProofVerdict> {
  const hasProof = hasDurableMergeProof(task, options.result);
  /*
  FNXC:WorkflowResolvedColumns 2026-07-31-23:25 (the deferral is now paid — see the note above):
  This literal selects which REASON STRING is reported, not which branch runs. Both arms return
  `{ ok: false }`, so on a renamed board a card sitting in the complete lane was refused with the
  generic `missing-merge-confirmation` instead of the specific `done-without-merge-confirmation`.

  The earlier note recorded this as "REAL but DIAGNOSTIC-ONLY" and declined it on the grounds that
  widening a signature to improve an error string is a poor trade. That undersold the consequence:
  this reason is not a log line. It is asserted as run-audit metadata alongside `previousColumn`
  (`merger-merge-lifecycle.test.ts`), so the audit trail — the record an operator reads to find out
  why a merge was refused — carried the wrong classification for every renamed board.

  The trade is also cheaper than it looked. This function is ALREADY async and ALREADY takes an
  options bag, and `resolveFinalizationColumns` two functions up ALREADY builds this exact predicate
  for its own guard. Nothing new is resolved; the answer that existed is handed down instead of
  being re-asked with an id — which is the half-conversion shape this program keeps finding, here
  within one file.
  */
  /* DELIBERATE-LITERAL: the fallback arm of the conversion described directly above — reached only
     when a caller passes no resolved predicate. The resolved path is `options.isCompleteColumn`. */
  const isCompleteLane = options.isCompleteColumn ? options.isCompleteColumn(task.column) : task.column === "done";
  if (!hasProof) return { ok: false, reason: isCompleteLane ? "done-without-merge-confirmation" : "missing-merge-confirmation" };
  if (options.checkWorkflowSteps !== false && hasIncompleteWorkflowSteps(task)) {
    return { ok: false, reason: "incomplete-workflow-steps" };
  }

  const noOp = options.result?.noOp === true || task.mergeDetails?.noOpMerge === true;
  const landedFiles = mergeProofLandedFiles(task, options.result);
  if (noOp && landedFiles.length > 0) {
    return { ok: false, reason: "noop-merge-with-landed-files", metadata: { landedFiles: landedFiles.length } };
  }
  /*
   * FNXC:AutoMergeFinalization 2026-07-01-10:22:
   * Finalization cares whether the task patch landed on the integration branch, not whether the task branch history is clean after squash merges. Historical task branches can retain patch-equivalent foreign commits whose SHAs are not ancestors of main; once durable merge proof exists, branch residue must not strand the task in review.
   */

  return { ok: true };
}

function buildMismatchMetadata(task: Task, reason: string): Record<string, unknown> {
  return {
    taskId: task.id,
    previousColumn: task.column,
    targetColumn: "done",
    commitSha: task.mergeDetails?.commitSha ?? null,
    status: task.status ?? null,
    blockedBy: task.blockedBy ?? null,
    overlapBlockedBy: task.overlapBlockedBy ?? null,
    reason,
  };
}

/**
 * FNXC:UnrunPostMergeGateRecovery 2026-09-28-07:34 (RUFU-370):
 * One operator-visible notice per (task, gate, refusal) per cooldown window. The key carries a time
 * bucket so repeats of the same refusal collapse to one mailbox row while a genuinely new refusal (or a
 * refusal still unaddressed after the window) announces again — the same discipline as RUFU-283's
 * `system:vanished-work:*` notice, chosen because this class has no wedge row to hang dedupe off. The
 * write goes through `deliverMailboxMessageOnce`, so a missing, throwing, or stalled mailbox store cannot
 * delay or change finalization: it returns `unavailable` and the deferral stands on its own.
 */
const POST_MERGE_GATE_NOTICE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/*
FNXC:PostMergeRefusalEscalation 2026-12-14-13:20 (RUFU-1442):
How many records of ONE unchanged non-terminal refusal signature escalate the transient-defer arm to the
bounded operator handoff. At the shipped 15-minute refresh floor, 6 records is roughly 1.5 h of unchanged
refusal - long enough that a slow legitimate wait never escalates, short enough that the measured STAS-552
trace (10+ hours of identical `task-state-changed` deferrals) escalates within one workday. Engine-owned
constant: the core episode module stays read-only and counts, this bound only reads its count.
*/
export const POST_MERGE_EVIDENCE_REFUSAL_ESCALATION_COUNT = 6;

/**
 * The bracketed terminal marker's opening, single-sourced so the producer below and every consumer that has
 * to recognise a terminal refusal classify it from ONE string rather than re-typing a sentence fragment.
 * Declared as the full opening bracket (not the bare words) so a consumer cannot match the phrase inside an
 * unrelated sentence and call it terminal.
 *
 * FNXC:UnreachableGateNoticeBounded 2026-11-06-10:15 (RUFU-408):
 * RUFU-370 authored this suffix so the retry router could tell "deferred, try again" from "this seam can
 * never produce the evidence", but the router never consumed it: a terminal refusal still reached
 * `route-graph-merge-failure-to-retry.ts` as an ordinary rejection and spent `mergeRetries` before parking
 * `AUTO_MERGE_RETRY_REJECTED:` + `status:"failed"` - the shape SANE-452 was found in.
 */
export const POST_MERGE_GATE_UNREACHABLE_MARKER = "[post-merge gate unreachable: ";

/**
 * The blocker sentence plus the machine-readable terminal marker. The suffix is what lets the merge-retry
 * router and an operator tell "deferred, try again" from "this seam can never produce the evidence" —
 * RUFU-370's whole point is that the two used to be one indistinguishable warn line.
 */
export function unreachablePostMergeGateReason(
  evidenceBlocker: string,
  refusal: PostMergeGateReseedReason,
): string {
  return `${evidenceBlocker} ${POST_MERGE_GATE_UNREACHABLE_MARKER}${refusal}]`;
}

/*
FNXC:UnreachableGateNoticeBounded 2026-11-06-10:15 (RUFU-408):
Wrap-aware (`includes`, not `startsWith`) for the same reason core's `isPreMergeStepsNotRunRefusal` is:
by the time this sentence reaches a consumer it is usually embedded - `AiMergeFinalizationBlockedError`
prefixes it with `AI merge finalization blocked for <id>: `, the merge queue re-emits it as an
`error`/`reason` field, and a terminal park prefixes it with `AUTO_MERGE_RETRY_REJECTED: `. One
predicate, so the router's deferral and any later park classifier can never disagree about which
class a refusal is.
*/
/** True when a blocker, rejection, or parked error reports a post-merge gate that can never be re-seeded. */
export function isUnreachablePostMergeGateReason(refusal: string | null | undefined): boolean {
  return typeof refusal === "string" && refusal.includes(POST_MERGE_GATE_UNREACHABLE_MARKER);
}

export function unreachablePostMergeGateNoticeKey(
  taskId: string,
  gateId: string | undefined,
  refusal: PostMergeGateReseedReason,
  now: number,
): string {
  const bucket = Math.floor(now / POST_MERGE_GATE_NOTICE_COOLDOWN_MS);
  return `system:unrun-post-merge-gate:${taskId}:${gateId ?? "unknown"}:${refusal}:${bucket}`;
}

/*
FNXC:UnreachableGateNoticeBounded 2026-11-06-09:34 (RUFU-408):
RUFU-370's block above claimed "one operator-visible notice per (task, gate, refusal) per cooldown window".
Only HALF of that was true. The MAILBOX row deduped, but the run-audit row and the deferred sentence were
emitted unconditionally on every auto-merge pass, and every one of them still reported `notice: delivered`, so
SANE-452 wrote a fresh `task:auto-merge-finalize-post-merge-gate-unreachable` row about every 28 seconds from
12:07 onward with nothing changing between rows. The bound could not be written before RUFU-408 because the
helper could not tell a fresh insert from a suppressed repeat; it can be written now.

`recorded` is the answer to "did THIS pass create a new operator-visible record?":
- `inserted` — yes, the mailbox row is new.
- `deduped` — no, and the durable idempotency key is what keeps it no across restarts, so this class needs no
  process-local memory at all.
- `unavailable` — nothing can be delivered durably, so the only record this pass can add is the audit row
  itself. Bounded by the SHIPPED refusal authority (`shouldRecordFinalizationRefusal` in
  `finalization-refusal-notice.ts`), over the mutation type this refusal already owns in
  `BOUNDED_REFUSAL_TYPES` — the same guard shape `recordFinalizationAudit` in this file applies, so this class
  grows no suppression map of its own and inherits `clearFinalizationNotice`'s audit-keyspace reset for free.
  The signature is the notice key, which already embeds the card, the gate, the refusal and the cooldown
  bucket, so a rolled window is a different refusal state and announces again; a restart re-announces at
  most once, which is what an in-process bound is allowed to claim.
The audit row, the deferred sentence, and the operator handoff therefore all key off one verdict instead of
each re-deriving its own bound, and the card stays countable as a stalled wait through the review-stall/wedge
authority — bounding the repeat is what makes the surviving record mean something, never what hides the card.
*/
export interface UnreachablePostMergeGateNotice {
  /** What the mailbox actually did with this pass's notice. */
  notice: MailboxNoticeOutcome;
  /** True only when this pass added a new operator-visible record; false on a suppressed repeat. */
  recorded: boolean;
}

/*
FNXC:UnreachableGateNoticeBounded 2026-11-28-03:20 (RUFU-408):
Named once so the audit row and the bound it is gated by cannot disagree about which type they name. The
string must stay identical to the member of `BOUNDED_REFUSAL_TYPES` in `finalization-refusal-notice.ts`, and
`isBoundedFinalizationRefusal` below is what enforces that at run time: should the two ever drift, the guard
fails toward re-announcing (loud) rather than toward never recording the refusal (silent).
*/
export const UNREACHABLE_POST_MERGE_GATE_TYPE = "task:auto-merge-finalize-post-merge-gate-unreachable";

export async function notifyUnreachablePostMergeGate(args: {
  store: TaskStore;
  messageStore?: Pick<MessageStore, "sendMessageOnce"> | null;
  taskId: string;
  gateId?: string;
  refusal: PostMergeGateReseedReason;
  evidenceBlocker: string;
  /** Injectable clock so the cooldown bucket is testable without waiting for a window to roll. */
  now?: number;
  /** Bound on the optional mailbox write; forwarded to `deliverMailboxMessageOnce`. */
  timeoutMs?: number;
}): Promise<UnreachablePostMergeGateNotice> {
  const now = args.now ?? Date.now();
  const noticeKey = unreachablePostMergeGateNoticeKey(args.taskId, args.gateId, args.refusal, now);
  const sentence = `Auto-merge cannot finish ${args.taskId}: ${args.evidenceBlocker}, and the post-merge gate `
    + `cannot be re-seeded (${args.refusal}). The landed work is preserved — this card needs a human decision, `
    + `either an operator bypass of the gate or a workflow whose post-merge node can run.`;
  const notice = await deliverMailboxMessageOnce(
    args.messageStore ?? undefined,
    {
      fromId: "system",
      fromType: "system",
      toId: DASHBOARD_USER_ID,
      toType: "user",
      type: "system",
      content: sentence,
      metadata: {
        kind: "unreachable-post-merge-gate",
        taskId: args.taskId,
        workflowStepId: args.gateId ?? null,
        refusal: args.refusal,
      },
    },
    noticeKey,
    args.timeoutMs,
  );
  /*
  The notice key is the identity of the announcement (card + gate + refusal + cooldown bucket), so a
  namespace prefix on the shared sighting map is all the discrimination this surface needs — no window
  arithmetic, because a rolled bucket is a different key and therefore a genuinely new announcement.
  */
  const recorded = notice === "inserted"
    || (notice === "unavailable"
      // Same guard shape as `recordFinalizationAudit` in this file: only a refusal type the shipped
      // authority classifies as bounded is bounded, and the signature is the notice key, so a rolled
      // cooldown bucket is a different refusal state and is news again.
      && isBoundedFinalizationRefusal(UNREACHABLE_POST_MERGE_GATE_TYPE)
      && shouldRecordFinalizationRefusal(args.taskId, UNREACHABLE_POST_MERGE_GATE_TYPE, noticeKey));
  if (recorded) {
    // Best-effort telemetry must never become a finalization dependency (FN-9175).
    await emitBoundedRunAudit(args.store, {
      taskId: args.taskId,
      agentId: "merger",
      runId: generateSyntheticRunId("auto-merge-finalize", args.taskId),
      domain: "database",
      mutationType: UNREACHABLE_POST_MERGE_GATE_TYPE as DatabaseMutationType,
      target: args.taskId,
      metadata: {
        taskId: args.taskId,
        workflowStepId: args.gateId ?? null,
        refusal: args.refusal,
        notice,
      },
    });
  }
  return { notice, recorded };
}

/*
FNXC:PostMergeEvidenceRefusalEpisode 2026-11-02-18:16 (RUFU-450):
The card's own History is the third surface of a bounded refusal — episode, audit row, History line — and it
goes through the durable once-seam keyed by the refusal SIGNATURE, the shape RUFU-382 settled for the planning
mirror: one changed condition announces once, an unchanged wait re-announces at most once per window. A store
without `logEntryOnce` keeps the shipped `logEntry` fallback inside the same path, and every failure is
swallowed: an unwriteable History line must never become a finalization dependency.

The sentence names the gate, the evidence state, the disposition this pass applied, and what the mailbox
actually did. An arm that sends no message says so rather than implying a hand-off — a History line claiming
a notice nobody sent is the same defect as a refusal nobody was told about.
*/
/*
FNXC:MailboxNoticeOutcome 2026-11-06-09:34 (RUFU-408):
This arm set used to name the helper's retired `delivered` value, which is why a suppressed repeat could be
rendered as "was not sent (this refusal is still retryable)" — a false sentence on a card whose notice HAD
been delivered earlier in the same window. The set now derives from the shared exported union so it cannot
fall behind the helper again, and `not-sent` stays reserved for the transient arm that sends no message at all.
*/
type PostMergeEvidenceNoticeOutcome = "not-sent" | MailboxNoticeOutcome;

async function announcePostMergeEvidenceRefusal(
  store: TaskStore,
  taskId: string,
  episode: PostMergeEvidenceRefusalEpisode,
  evidenceBlocker: string,
  notification: PostMergeEvidenceNoticeOutcome,
): Promise<void> {
  const stateWord = episode.state === "not-approved" ? "was not approved" : "has not reported";
  const action = `Post-merge evidence refused for ${taskId}: gate '${episode.gateId ?? "?"}' ${stateWord}; `
    + `re-seed ${episode.reseedReason ? `refused (${episode.reseedReason})` : "was accepted"}; `
    + `operator notification ${describePostMergeEvidenceNotice(notification)}. ${evidenceBlocker}`;
  await logPostMergeEvidenceOnce(store, taskId, action, `post-merge-evidence-refusal:${episode.signature}`);
}

/** What the mailbox actually did, in words a card reader can act on. */
function describePostMergeEvidenceNotice(notification: PostMergeEvidenceNoticeOutcome): string {
  if (notification === "inserted") return "was delivered to the operator mailbox";
  /*
  FNXC:MailboxNoticeOutcome 2026-11-06-09:34 (RUFU-408):
  A deduped pass must claim neither a new hand-off (there was none) nor silence (there was one, earlier in
  this window). Both previous renderings were wrong: the collapsed value routed a suppressed repeat into the
  `not-sent` sentence below, so the card asserted the operator was never told about a refusal they had already
  been told about.
  */
  if (notification === "deduped") return "was already delivered earlier in this notification window (no new message was written)";
  if (notification === "unavailable") return "could not be delivered (no mailbox store wired)";
  return "was not sent (this refusal is still retryable)";
}

/** `logEntryOnce` with the shipped `logEntry` fallback; failures degrade to a missing line, never a throw. */
/*
FNXC:PostMergeEvidenceRefusalEpisode 2026-11-02-18:16 (RUFU-450):
The fallback exists for a store without the once-seam, and such a store cannot dedupe — so the fallback keeps
its own process-local bound, the same shape `recordFinalizationAudit` already uses in this file. It is bounded
because it is a fallback, not instead of the durable episode: across a restart the durable episode resumes the
bound, which is precisely what the in-process gate alone could not do.
*/
const historyFallbackBound = new Map<string, number>();

async function logPostMergeEvidenceOnce(
  store: TaskStore,
  taskId: string,
  action: string,
  dedupeKey: string,
): Promise<void> {
  const seam = store as unknown as {
    logEntryOnce?: (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => Promise<boolean>;
    logEntry?: (id: string, action: string, outcome?: string) => Promise<unknown>;
  };
  try {
    if (typeof seam.logEntryOnce === "function") {
      await seam.logEntryOnce(taskId, {
        action,
        dedupeKey,
        windowMs: POST_MERGE_EVIDENCE_REFUSAL_REFRESH_FLOOR_MS,
      });
      return;
    }
    /*
    FNXC:RefusalLineScopePerCard 2026-11-04-00:56 (RUFU-873):
    `historyFallbackBound` is module-level and was keyed by the bare `dedupeKey`, which at every call site is
    built from the refusal EPISODE SIGNATURE (gate + state + reason) and names no card. Two cards refusing the
    same gate for the same reason therefore shared one bound, and the card that happened to lose the race lost
    its History line entirely — while the `logEntryOnce` path above is naturally per-card because the store
    scopes the once-window by `taskId`. The asymmetry only bites stores without `logEntryOnce`, which is why it
    went unseen: measured here as `store.logEntry` called 2 times instead of 3 across three polls once a sibling
    case in the same file had already written the same signature. Scoping the fallback key by the card makes the
    two paths agree and keeps the churn bound exactly where it was designed to live: per card, per refusal.
    */
    const boundedKey = `${taskId}|${dedupeKey}`;
    const lastAt = historyFallbackBound.get(boundedKey) ?? 0;
    if (Date.now() - lastAt < POST_MERGE_EVIDENCE_REFUSAL_REFRESH_FLOOR_MS) return;
    historyFallbackBound.set(boundedKey, Date.now());
    await seam.logEntry?.(taskId, action);
  } catch {
    // Degraded History only — the durable episode and its audit row are already committed.
  }
}

/*
FNXC:PostMergeExemptionAudit 2026-12-15-12:54 (RUFU-1391):
The cadence register for the audited exemption release. One row per (card, gate, reason, surface) episode per
6-hour window of the card's own landing age — the sibling diagnostic's bound, keyed on the episode signature
with the bucket INSIDE the gate so a rolled window is a new, nameable wait while an unchanged exemption stays
one row per window instead of one per finalize pass at the poll rate. The register is process-lifetime and
grows per distinct episode only; a restart re-announces the current bucket once, the same accepted cost the
in-process refusal bounds in this file already carry. The bucket advances only when the card's own waiting
advances, so a card whose gate finally reports stops producing rows by stopping to be exempted.
*/
const postMergeGateExemptionBuckets = new Map<string, number>();

/**
 * The card's own landing age in ms — the clock the exemption bucket divides. An unparseable or absent
 * landing stamp yields 0 (the first window), never a negative age that would pin the register below its
 * own floor.
 */
function postMergeLandingAgeMs(task: Task): number {
  const mergedAt = task.mergeDetails?.mergedAt;
  if (!mergedAt) return 0;
  const parsed = Date.parse(mergedAt);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Date.now() - parsed);
}

/**
 * The bounded audit record of one exemption release (or of one withheld identification attempt). Metadata
 * is ids/enums/booleans only: the gate the ladder exempted, the ladder's own closed
 * `notApplicableReason`, the git surface and landing confirmation the producer-surface observation already
 * measured, and the closed `outcome`. Prose has no parameter through which it could arrive. Emission is the
 * FN-9175 bounded seam, so an absent, throwing, or hanging sink can never alter or delay finalization.
 */
async function recordPostMergeGateExemptionRelease(
  store: TaskStore,
  args: {
    taskId: string;
    column: string;
    outcome: "exempted" | "withheld";
    workflowStepId?: string;
    notApplicableReason?: string;
    reason?: string;
    surface: string;
    mergeConfirmed: boolean;
    landingAgeMs: number;
  },
): Promise<void> {
  const gate = args.workflowStepId ?? args.reason ?? "?";
  const reason = args.outcome === "exempted" ? args.notApplicableReason : args.reason;
  const signature = `${args.taskId}:${gate}:${reason}:${args.surface}`;
  const bucket = Math.floor(args.landingAgeMs / POST_MERGE_GATE_UNREPORTED_WINDOW_MS);
  const lastBucket = postMergeGateExemptionBuckets.get(signature);
  if (lastBucket !== undefined && bucket <= lastBucket) return;
  postMergeGateExemptionBuckets.set(signature, bucket);
  const metadata = args.outcome === "exempted"
    ? {
        taskId: args.taskId,
        column: args.column,
        workflowStepId: args.workflowStepId,
        notApplicableReason: args.notApplicableReason,
        surface: args.surface,
        mergeConfirmed: args.mergeConfirmed,
        outcome: "exempted" as const,
      }
    : {
        taskId: args.taskId,
        column: args.column,
        outcome: "withheld" as const,
        reason: args.reason,
        surface: args.surface,
        mergeConfirmed: args.mergeConfirmed,
      };
  await emitBoundedRunAudit(store, {
    taskId: args.taskId,
    agentId: "auto-merge-finalize",
    runId: generateSyntheticRunId("auto-merge-finalize", args.taskId),
    domain: "database",
    mutationType: "task:post-merge-gate-exempted",
    target: args.taskId,
    metadata,
  });
}

async function recordFinalizationAudit(args: {
  store: TaskStore;
  audit?: RunAuditor;
  task: Task;
  type: DatabaseMutationType;
  reason: string;
  auditAgentId?: string;
  auditPhase?: string;
}): Promise<void> {
  /*
  FNXC:FinalizationRefusalBounded 2026-10-07-09:10 (RUFU-431):
  A refusal is a state, not an event. The auto-merge sweep re-attempts a blocked finalization every
  pass, so without this gate the SAME (task, refusal) was re-recorded forever — measured 5,356 rows
  for 7 cards in one day, and 61 rows from one card in 30 minutes. Terminal outcomes (`…-reconciled`,
  successful finalization) are not in the bounded set and always write their row.

  FNXC:FinalizationRefusalBounded 2026-10-07-09:20 (RUFU-431):
  The refusal's IDENTITY is the discriminating metadata the row itself carries — which lane the card
  was refused in, its status, its blockers, and why. Keying on the reason sentence alone collapsed two
  genuinely different refusals of one card (refused in the default `done` lane vs refused in a board's
  renamed complete lane, identical sentence) into one row, caught by
  `merge-proof-reason-renamed-complete-lane.test.ts`. A card that moved lanes, changed status, or
  gained a blocker is refusing for a NEW reason and must be recorded again — bounding a restatement
  may never mask a state change.
  */
  if (isBoundedFinalizationRefusal(args.type)
    && !shouldRecordFinalizationRefusal(
      args.task.id,
      args.type,
      JSON.stringify(buildMismatchMetadata(args.task, args.reason)),
    )) {
    return;
  }
  try {
    const auditor = args.audit ?? createRunAuditor(args.store, {
      runId: generateSyntheticRunId("auto-merge-finalize", args.task.id),
      agentId: args.auditAgentId ?? "merger",
      taskId: args.task.id,
      taskLineageId: args.task.lineageId,
      phase: args.auditPhase ?? "auto-merge-finalize",
    });
    await auditor.database({
      type: args.type,
      target: args.task.id,
      metadata: buildMismatchMetadata(args.task, args.reason),
    });
  } catch {
    // Best effort: audit persistence must never strand a proven landed task.
  }
}

function buildFinalizationMergeDetails(task: Task, result?: MergeResult): NonNullable<Task["mergeDetails"]> {
  const mergedAt = task.mergeDetails?.mergedAt ?? new Date().toISOString();
  /*
   * FNXC:WorkflowMerge 2026-06-29-09:04:
   * Workflow graph merge finalization must never promote loose `merged:true` or `noOp:true` results into durable merge proof. A task can reach `done` only when the merger records `mergeConfirmed:true`; otherwise replay/recovery must block so the branch is merged instead of bypassed.
   */
  const mergeConfirmed =
    result?.mergeConfirmed === true || task.mergeDetails?.mergeConfirmed === true;
  return {
    ...(task.mergeDetails ?? {}),
    ...(result?.commitSha ? { commitSha: result.commitSha } : {}),
    ...(result?.rebaseBaseSha ? { rebaseBaseSha: result.rebaseBaseSha } : {}),
    ...(result?.landedFiles ? { landedFiles: result.landedFiles } : {}),
    ...(typeof result?.filesChanged === "number" ? { filesChanged: result.filesChanged } : {}),
    ...(typeof result?.insertions === "number" ? { insertions: result.insertions } : {}),
    ...(typeof result?.deletions === "number" ? { deletions: result.deletions } : {}),
    ...(result?.mergeCommitMessage ? { mergeCommitMessage: result.mergeCommitMessage } : {}),
    mergedAt,
    mergeConfirmed,
    ...(result?.noOp && mergeConfirmed ? { noOpMerge: true, noOpReason: result.reason } : {}),
  };
}

function hasDurableMergeProof(task: Task, result?: MergeResult): boolean {
  return task.mergeDetails?.mergeConfirmed === true || result?.mergeConfirmed === true;
}

/**
 * FNXC:AutoMergeLifecycle 2026-06-22-19:28:
 * Proven auto-merge completion must refresh the authoritative row before moving to done because the merge CAS and queue retry paths can leave a landed task in todo with stale queued/overlap state. Use TaskStore recovery rehome for those column mismatches so completion remains idempotent without direct database surgery.
 */
export async function finalizeProvenAutoMergeTask({
  store,
  taskId,
  result,
  rootDir,
  audit,
  auditAgentId,
  auditPhase,
  source,
  log,
  fence,
  messageStore,
}: FinalizeProvenAutoMergeTaskOptions): Promise<AutoMergeFinalizationResult> {
  const initialTask = await store.getTask(taskId).catch(() => null);
  if (!initialTask) {
    return { outcome: "missing", task: null, previousColumn: null, reason: "task-not-found" };
  }
  let latest: Task = initialTask;

  // U7: resolve the workflow's complete/merge columns once (byte-identical to
  // done/in-review for builtin:coding).
  const { completeColumn, mergeColumn, isCompleteColumn } = await resolveFinalizationColumns(store, taskId);

  /*
  FNXC:PostMergeRecovery 2026-09-30-04:56:
  A successful integration write is irreversible and its proof must become durable before an enabled
  post-merge gate can defer the terminal move. Previously the evidence check returned first, leaving
  merge confirmation only in the caller's in-memory MergeResult; a restart then saw no worktree and
  no proof, so self-healing could only surface and eventually pause the card as a deadlock. Persist
  only the merge evidence here—never completion or approval—so graph traversal can still produce the
  required gate result and restart recovery can distinguish landed work from an unmerged branch.
  */
  if (result?.mergeConfirmed === true && latest.mergeDetails?.mergeConfirmed !== true) {
    const persistProof = () => store.updateTaskAtomic(taskId, (current) => ({
      mergeDetails: buildFinalizationMergeDetails(current, result),
    }));
    const persisted = fence
      ? await fence.write("finalization", persistProof)
      : await persistProof();
    if (persisted) latest = persisted;
  }

  /*
  FNXC:PostMergeEvidenceContract 2026-09-30-22:29 (RUFU-430):
  Which evidence reporter this PROJECT has is a precondition to asking for a GitHub Actions delivery record
  at all. It is resolved once per finalize pass (cached per project root in the resolver, so no shellout
  enters the retry loop) and handed to every read of the gate below, so the blocker, the deferral fact, and
  the fenced re-read answer the same question. An unresolvable contract keeps today's demand unchanged.
  */
  const evidenceContract = await resolvePostMergeEvidenceContract(store, { auditHost: store });
  /*
  FNXC:PostMergeProducerSurface 2026-11-02-18:16 (RUFU-450):
  Resolved ONCE per pass, beside the contract, and handed to every read below — the same discipline RUFU-430
  states for the contract, for the same reason: a blocker, a deferral fact, and a fenced re-read that each
  ask their own question can disagree. An unresolvable observation keeps today's demand unchanged.
  */
  const producerSurface = await resolvePostMergeProducerSurface(store, latest);

  const evidenceBlocker = await getRequiredPostMergeEvidenceBlocker(store, latest, evidenceContract, producerSurface);
  if (evidenceBlocker) {
    /*
    FNXC:PostMergeEvidence 2026-09-30-09:57:
    Whether the active graph traversal can still produce the required post-merge gate result is a STRUCTURED
    fact (`state === "missing"`), not a property of the blocker sentence. The flag used to be derived by
    matching "has not reported" in prose, so any wording change upstream silently converted a claimable
    deferral into a fatal block at `merger-ai`'s `!deferredPostMergeEvidence` throw. FN-9422 makes the merge
    proof durable before the deferral, so every absent-gate deferral below is a deferral with proof, and a
    pending / non-approval stays fatal.
    */
    const postMergeIr = await resolveWorkflowIrForTask(store, latest.id).catch(() => null);
    /*
    FNXC:PostMergeProducerSurface 2026-11-02-18:16 (RUFU-450):
    The statuses are read ONCE and kept, rather than collapsed to a boolean at the call site: Half 1 needs
    the same `gateId`/`state` the deferral fact needs, and a second derivation of the same question is what
    this module's own history keeps calling a defect.
    */
    const postMergeGateStatuses = postMergeIr
      ? getPostMergeEvidenceGateStatuses(latest, postMergeIr, evidenceContract, producerSurface)
      : null;
    const deferredPostMergeEvidence = postMergeGateStatuses
      ? postMergeGateStatuses.some((status) => status.state === "missing") || undefined
      : evidenceBlocker.includes("has not reported") || undefined;
    /*
    FNXC:PostMergeRecovery 2026-10-01-09:01 (upstream FN-9442 adopted; RUFU-306 / RUFU-370 kept on top):
    Upstream hands an absent gate back to the graph through the idle continuation fence, and the fence write
    is the part our seam lacked: a resume that races the finalize fence is the race FN-9442 was written
    against. Two things are layered onto their call rather than kept as a second implementation. The prose
    trigger is replaced by the structured flag above, so a PENDING or non-approved result never seeds a
    second run over a result that already exists. And the refusal is classified: a refusal that can never
    produce evidence goes to the operator once instead of deferring forever (SANE-452 and STAS-288 were
    re-announced seconds apart indefinitely), while every other refusal keeps the transient-defer shape.
    Seeding is not a verdict — the blocker still stands and this path never completes a card itself.
    */
    // RUFU-319: hand the lane's fence to the seam. The seam defaults to a fresh, never-orphaned fence, so
    // the outer `fence.write` below only checks ownership on ENTRY — an abort that lands DURING the resume
    // (between the work-item read and the continuation insert) would otherwise still schedule a reviewer
    // run on a card this merge body no longer owns.
    const resume = () => resumeMissingPostMergeGate(store, latest, {
      source: "auto-merge",
      contract: evidenceContract,
      fence,
      producerSurface,
    });
    const reseed = (fence ? await fence.write("finalization", resume) : await resume())
      // A fenced write that was suppressed means this lane no longer owns the card: nothing was seeded.
      ?? { outcome: "not-seeded" as const, reason: "finalize-blocked" as const };
    // Hoisted above both refusal arms: the terminal arm names the owed gate in its History line and the
    // pending-evidence arm keys its episode by the same gate/state pair, so one read answers both.
    const owedGate = postMergeGateStatuses?.find((status) => status.state !== "not-applicable");
    if (reseed.outcome !== "seeded" && isTerminalPostMergeReseedRefusal(reseed.reason)) {
      const handoff = await notifyUnreachablePostMergeGate({
        store,
        messageStore,
        taskId,
        gateId: reseed.workflowStepId,
        refusal: reseed.reason,
        evidenceBlocker,
      });
      /*
      FNXC:UnreachableGateNoticeBounded 2026-11-06-09:34 (RUFU-408):
      One sentence per announcement, not one per pass. Be exact about what this bounds: for the
      merge-confirmed fast-path caller this callback is `runtimeLog.warn` (`project-engine.ts`), i.e. the ENGINE
      log, and it never reaches the card - so the deliverable here is one engine-log line per cooldown window
      instead of one every ~28 s. The per-task card log is bounded by `noteFinalizationPass` plus
      `logDiagnosticOnce` and by `logPostMergeEvidenceOnce` below, not by this callback.
      */
      if (handoff.recorded) {
        await log?.(`Auto-merge finalization deferred for ${taskId}: ${evidenceBlocker}`
          + ` [post-merge gate reseed: ${reseed.reason}; operator handoff: ${handoff.notice}]`);
      }
      /*
      FNXC:PostMergeEvidenceRefusalEpisode 2026-11-02-18:16 (RUFU-450, Step 5):
      This arm already tells the operator, but it told them on the mailbox while the CARD kept only a merged
      engine-log sentence. The card's own History now names this card by its own id — never a summary that
      lets one card's name stand for four separate observations — states the git/producer observation that
      produced the exemption decision, and repeats the notification outcome the mailbox actually returned.
      */
      /*
      FNXC:UnreachableGateNoticeBounded 2026-11-06-09:34 (RUFU-408):
      The dedupe key used to end `:${notice}`, so the identity of a refusal episode was partly decided by what
      the mailbox did THIS pass. One unchanged refusal therefore wrote TWO durable History rows the moment the
      vocabulary distinguished `inserted` from `deduped` - the first pass under one key, every later pass under
      another - which is the opposite of the one-row-per-refusal this arm exists to guarantee. The episode's
      identity is the refusal: gate + terminal + reason. The notice stays in the SENTENCE, where it describes
      this pass, and out of the KEY, where it must not.
      */
      await logPostMergeEvidenceOnce(
        store,
        taskId,
        `Post-merge evidence needs a human decision for ${taskId}: gate '${reseed.workflowStepId ?? owedGate?.gateId ?? "?"}'`
        + ` has not reported and cannot be re-seeded (${reseed.reason}); delivery surface read as `
        + `${producerSurface?.surface ?? "unreadable"}, landing `
        + `${producerSurface?.mergeConfirmed ? "confirmed" : "unconfirmed"}, producer `
        + `${producerSurface?.producerCanRun === false ? "cannot run" : producerSurface?.producerCanRun === true ? "can still run" : "not measured"}; `
        + `operator notification ${describePostMergeEvidenceNotice(handoff.notice)}. ${evidenceBlocker}`,
        `post-merge-evidence-refusal:${reseed.workflowStepId ?? "gate"}:terminal:${reseed.reason}`,
      );
      return {
        outcome: "blocked",
        task: latest,
        previousColumn: latest.column,
        reason: unreachablePostMergeGateReason(evidenceBlocker, reseed.reason),
        deferredPostMergeEvidence,
        postMergeEvidenceBlocked: true,
      };
    }
    /*
    FNXC:PostMergeEvidenceRefusalEpisode 2026-11-02-18:16 (RUFU-450, Half 1):
    THIS is the arm VLLM-081 churned: a refusal the lane cannot satisfy, restated at the poll rate (5 audit
    rows inside the single minute 19:44), with the shipped in-process gate holding nothing across a restart.
    The refusal is now a durable episode keyed by which gate, which state, and which re-seed refusal, so an
    unchanged refusal records at most once per the shipped 15-minute floor while any real change — the gate
    finally reporting, a different refusal — records immediately. A failed episode write degrades to today's
    in-process-bounded record rather than silencing the refusal.
    */
    const refusalObservation = owedGate
      ? {
        gateId: owedGate.gateId,
        state: owedGate.state,
        reseedReason: reseed.outcome === "seeded" ? null : reseed.reason,
      }
      : undefined;
    const episodeDecision = refusalObservation
      ? decidePostMergeEvidenceRefusal(
        readPostMergeEvidenceRefusalEpisode(latest.sourceMetadata?.[POST_MERGE_EVIDENCE_REFUSAL_METADATA_KEY]),
        refusalObservation,
      )
      : undefined;
    /*
    A suppressed fenced write (`finalize-blocked`) means this merge body no longer owns the card, so this pass
    records an episode or a History line for a card it cannot describe — the audit row stays, bounded as today,
    because a withheld finalization is still worth counting. Ownership is the fence's fact, never a guess.
    */
    const recordsOwnership = reseed.reason !== "finalize-blocked";
    const recordedEpisode = recordsOwnership ? episodeDecision?.episode : undefined;
    /*
    FNXC:PostMergeRefusalEscalation 2026-12-14-13:20 (RUFU-1442):
    The transient-defer arm could repeat the SAME non-terminal refusal without bound: `task-state-changed`
    is not in TERMINAL_POST_MERGE_RESEED_REFUSALS and refusals charge no dispatch budget, so the measured
    STAS-552 trace deferred forever on one unchanged reason with no escalation. The durable episode already
    counts records per unchanged signature (15-minute refresh floor); this bound is the reader that was
    missing. At the escalation count the arm routes to the SAME bounded operator handoff the terminal arm
    uses - mailbox once per episode, `handoff.recorded` gating the engine log - plus one loud History line.
    The pass still returns the existing blocked shape: no lifecycle move, no fabricated verdict, and no new
    terminal reason (post-merge-gate-reseed.ts stays untouched).
    */
    const escalationEpisode = recordedEpisode
      ?? readPostMergeEvidenceRefusalEpisode(latest.sourceMetadata?.[POST_MERGE_EVIDENCE_REFUSAL_METADATA_KEY]);
    const escalatePostMergeRefusal = reseed.outcome !== "seeded"
      && !isTerminalPostMergeReseedRefusal(reseed.reason)
      && Boolean(escalationEpisode)
      && (escalationEpisode?.refusalCount ?? 0) >= POST_MERGE_EVIDENCE_REFUSAL_ESCALATION_COUNT;
    if (!episodeDecision || episodeDecision.write) {
      if (recordedEpisode) {
        await store.updateTask(taskId, {
          sourceMetadataPatch: { [POST_MERGE_EVIDENCE_REFUSAL_METADATA_KEY]: recordedEpisode },
        }).catch(() => undefined);
      }
      await recordFinalizationAudit({
        store,
        audit,
        task: latest,
        type: "task:auto-merge-finalize-column-mismatch-no-action",
        reason: evidenceBlocker,
        auditAgentId,
        auditPhase,
      });
      if (recordedEpisode) {
        await announcePostMergeEvidenceRefusal(store, taskId, recordedEpisode, evidenceBlocker, "not-sent");
      }
    }
    /*
    FNXC:PostMergeRefusalEscalation 2026-12-14-13:20 (RUFU-1442):
    The escalation itself. Loud by contract: mailbox handoff (bounded by the notice key's cooldown bucket,
    so one delivery per episode window) plus one History line per 15-minute window naming the escalation and
    its record count. This is NOT a fallback that swallows the deferral - the transient-defer sentence and
    the blocked return shape below stay byte-identical.
    */
    if (escalatePostMergeRefusal && reseed.outcome !== "seeded") {
      const handoff = await notifyUnreachablePostMergeGate({
        store,
        messageStore,
        taskId,
        gateId: reseed.workflowStepId,
        refusal: reseed.reason,
        evidenceBlocker,
      });
      if (handoff.recorded) {
        await log?.(`Auto-merge finalization deferred for ${taskId}: ${evidenceBlocker}`
          + ` [post-merge gate reseed: ${reseed.reason}; refusal escalated to operator after ${escalationEpisode?.refusalCount} records]`);
      }
      await logPostMergeEvidenceOnce(
        store,
        taskId,
        `Post-merge evidence refusal for ${taskId} escalated after ${escalationEpisode?.refusalCount} unchanged records: `
        + `gate '${reseed.workflowStepId ?? escalationEpisode?.gateId ?? owedGate?.gateId ?? "?"}' refused re-seed `
        + `(${reseed.reason}); operator notification ${describePostMergeEvidenceNotice(handoff.notice)}. ${evidenceBlocker}`,
        `post-merge-evidence-refusal-escalated:${escalationEpisode?.signature ?? reseed.reason}`,
      );
    }
    await log?.(`Auto-merge finalization deferred for ${taskId}: ${evidenceBlocker}`
      + ` [post-merge gate reseed: ${reseed.outcome === "seeded" ? `seeded '${reseed.workflowStepId}'` : reseed.reason}]`);
    return {
      outcome: "blocked",
      task: latest,
      previousColumn: latest.column,
      reason: evidenceBlocker,
      deferredPostMergeEvidence,
      postMergeEvidenceBlocked: true,
      /*
      FNXC:PostMergeRecovery 2026-10-02-20:31 (upstream FN-9442 field kept on our seam):
      `resumedPostMergeEvidence` is upstream's signal that THIS pass claimed the missing post-merge gate, so
      the confirmed-merge recovery in `project-engine.ts` / `self-healing.ts` can tell a pass that advanced
      the card from a pass that only re-stated the blocker. Our seam answers in the reseed vocabulary it owns
      (`PostMergeGateReseedResult.outcome` is `seeded | not-seeded`), so `seeded` is the exact translation of
      upstream's `resumed`: a new idle continuation was installed. It must not be true when the reseed
      returned `not-seeded` for `active-continuation`, because `confirmed-merge-must-finalize.test.ts` asserts
      the flag fires on the FIRST poll only - repeated finalization polls must not look like progress.
      */
      resumedPostMergeEvidence: reseed.outcome === "seeded" || undefined,
    };
  }

  /*
  FNXC:PostMergeProducerSurface 2026-11-02-18:16 (RUFU-450, Step 5):
  An exemption that completes a card silently is an exemption nobody can audit after the fact. When the
  producer-surface observation is what released the card, the card's own History says which gate it released,
  on which git verdict, and that no notification was needed — naming THIS card by its own id, never a
  roll-up under one card's name for four separate observations. The IR read is gated on the observation being
  CONCLUSIVE, so the common path pays nothing for a sentence it will never write.

  FNXC:PostMergeExemptionAudit 2026-12-15-12:54 (RUFU-1391):
  RUFU-654 made "nobody can audit" concrete: the card merged with a zero-row post-merge gate, the finalize
  lane never re-seeded it, and the only durable trace of WHY was one History sentence under a log that later
  rolls up. The History sentence stays byte-identical for the census-named state, and every release this
  block can now name is also one bounded audit row: `exempted` quoting the ladder's own `notApplicableReason`,
  the gate, the git surface, and the landing confirmation the observation already measured; `withheld` when
  the observation is conclusive but the gate set is unidentifiable (the selection read failed). A withheld
  pass writes no History sentence, grants nothing, and denies nothing — today's behavior byte-identical —
  and a block that finds no `not-applicable` status stays silent, because absence of a row is never read as
  an exemption claim.
  */
  if (isPostMergeProducerUnreachable(producerSurface)) {
    /*
    FNXC:PostMergeExemptionAudit 2026-12-15-12:54 (RUFU-1391):
    The provenance form, because `resolveWorkflowIrForTask` NEVER throws — a failed selection read or a
    malformed definition degrades to the default coding IR, and an exemption read against that degraded
    graph would name a gate set the card's own workflow may never have declared. `source: "default"`
    WITHOUT `selectionAbsent` is the unresolvable shape: a selection was expected and could not be read
    or loaded. A genuinely selection-absent card rides the default graph legitimately, so it is resolved
    against that graph like any other card and is never withheld.
    */
    const exemptResolution = await resolveWorkflowIrForTaskWithProvenance(store, latest.id).catch(() => null);
    if (!exemptResolution || (exemptResolution.source === "default" && !exemptResolution.selectionAbsent)) {
      await recordPostMergeGateExemptionRelease(store, {
        taskId,
        column: latest.column,
        outcome: "withheld",
        reason: "ir-unresolvable",
        surface: producerSurface?.surface ?? "unreadable",
        mergeConfirmed: producerSurface?.mergeConfirmed ?? false,
        landingAgeMs: postMergeLandingAgeMs(latest),
      });
    } else {
      /*
      The first `not-applicable` status is the ladder's own answer, so the row quotes the same decision the
      blocker already consumed. The History sentence stays pinned to `producer-unreachable` — the census-
      named state and the sentence's own subject — while other reasons get the row alone: a sentence invented
      for a reason this site never measured would be prose the measurement cannot back.
      */
      const exempted = getPostMergeEvidenceGateStatuses(latest, exemptResolution.ir, evidenceContract, producerSurface)
        .find((status) => status.state === "not-applicable");
      if (exempted) {
        if (exempted.notApplicableReason === "producer-unreachable") {
          await logPostMergeEvidenceOnce(
            store,
            taskId,
            `Post-merge evidence was not required for ${taskId}: gate '${exempted.gateId}' has no report because the `
            + `delivery surface can no longer produce one (git surface ${producerSurface?.surface}, landing confirmed, `
            + `no producer left to dispatch); no operator notification was needed.`,
            `post-merge-evidence-refusal:${exempted.gateId}:producer-unreachable:${producerSurface?.surface}`,
          );
        }
        await recordPostMergeGateExemptionRelease(store, {
          taskId,
          column: latest.column,
          outcome: "exempted",
          workflowStepId: exempted.gateId,
          notApplicableReason: exempted.notApplicableReason,
          surface: producerSurface?.surface ?? "unreadable",
          mergeConfirmed: producerSurface?.mergeConfirmed ?? false,
          landingAgeMs: postMergeLandingAgeMs(latest),
        });
      }
    }
  }

  const validationMergeDetails = buildFinalizationMergeDetails(latest, result);
  const cleanupLandedWorktree = async (task: Task, mergeDetails: NonNullable<Task["mergeDetails"]>): Promise<void> => {
    if (!rootDir) return;
    await cleanupLandedTaskWorktree({
      store,
      taskId,
      worktreePath: task.worktree,
      rootDir,
      landedSha: mergeDetails.commitSha ?? result?.commitSha,
      // RUFU-274 Step 5: the row is passed so cleanup can see a durable delivery-unproven hold.
      task,
      source,
      audit,
      log: async (message) => {
        if (fence) {
          await fence.write("log", () => store.logEntry(taskId, message).catch(() => undefined));
        } else {
          await store.logEntry(taskId, message).catch(() => undefined);
        }
        await log?.(message);
      },
      fence,
    });
  };
  /*
   * FNXC:WorkflowMerge 2026-06-29-10:35:
   * Workflow-owned completion requires current merge proof, not just a stale `mergeConfirmed` flag. A task cannot reach or remain accepted as `done` when workflow steps are still pending or a no-op claims landed files. Branch-only residue is ignored because squash landing validates the task patch, not branch-history cleanliness.
   */
  if (isCompleteColumn(latest.column)) {
    const proofVerdict = await validateWorkflowDoneMergeProof({ ...latest, mergeDetails: validationMergeDetails } as Task, { result, isCompleteColumn });
    if (!proofVerdict.ok) {
      await recordFinalizationAudit({
        store,
        audit,
        task: latest,
        type: "task:auto-merge-finalize-column-mismatch-no-action",
        reason: proofVerdict.reason,
        auditAgentId,
        auditPhase,
      });
      await log?.(`Auto-merge finalization blocked for ${taskId}: ${proofVerdict.reason}`);
      return { outcome: "blocked", task: latest, previousColumn: latest.column, reason: proofVerdict.reason };
    }
    /*
    FNXC:WorkflowMergeFinalization 2026-08-29-01:06:
    This is convergence, not the ordering gate: a task that reached complete before FN-251 still
    receives proof-gated cleanup when the finalizer sees its durable landing again. No root directory
    means there is no trustworthy cleanup boundary, so preserve the historical no-op finalization.
    */
    await cleanupLandedWorktree(latest, validationMergeDetails);
    const converged = await store.getTask(taskId).catch(() => latest);
    if (result) result.task = converged;
    return { outcome: "already-done", task: converged, previousColumn: latest.column };
  }

  const mergeDetails = validationMergeDetails;
  const hasProof = hasDurableMergeProof({ ...latest, mergeDetails } as Task, result);
  if (!hasProof) {
    const reason = "missing-merge-confirmation";
    await recordFinalizationAudit({
      store,
      audit,
      task: latest,
      type: "task:auto-merge-finalize-column-mismatch-no-action",
      reason,
      auditAgentId,
      auditPhase,
    });
    return { outcome: "blocked", task: latest, previousColumn: latest.column, reason };
  }

  /*
  FNXC:ZeroCommitDeliveryProof 2026-09-26-09:45 (RUFU-274):
  The delivery-proof door on the shared finalize primitive. It runs only when both facts needed to probe are
  on the row: a repository root, and the integration branch the landing claims to have reached. Without
  either there is nothing to corroborate against, and inventing a ref (or trusting a `mergeConfirmed` flag
  to substitute for a probe) is the failure mode this door exists to remove — so the historical behaviour
  stands for those cards. A `held` refusal has already written its durable hold, row sentence, and bounded
  audit row inside the guard; here the only job is to stop — before cleanup and before the complete-column
  move — and to report a deferral, the same non-burning `blocked` class `missing-merge-confirmation` uses.
  A `retry` is the opposite case: the probe could not see the content, which is not evidence that work is at
  risk, so finalizing proceeds on today's rules rather than wedging a card over an unreadable checkout. The
  guard's own deferred row records that abstention, and this lane adds no audit event of its own: the
  refusal's forensic record and its fixed reason codes belong to the one writer.
  */
  const landingProofBranch = mergeDetails.mergeTargetBranch;
  if (rootDir && landingProofBranch) {
    const landingProof = await enforceZeroCommitLandingProof({
      store,
      task: latest,
      repoDir: rootDir,
      integrationBranch: landingProofBranch,
      source: "finalize-proven-auto-merge",
      fence,
    });
    if (landingProof.disposition === "held") {
      const reason = landingProof.refusal;
      await log?.(`Auto-merge finalization refused for ${taskId}: ${reason}`);
      return { outcome: "blocked", task: latest, previousColumn: latest.column, reason };
    }
    if (landingProof.disposition === "retry") {
      await log?.(`Auto-merge finalization proceeding without a zero-commit delivery probe for ${taskId}: ${landingProof.reason}`);
    }
  }

  /*
  FNXC:DefaultBranchLandingProof 2026-11-05-16:44 (RUFU-702):
  The TRUTH half of the door beside the durability half above, and the check RUFU-294 defeatively lacked.
  Note which ref the guard above was handed: `mergeDetails.mergeTargetBranch`, the field the landing lane
  writes about ITSELF. RUFU-294 recorded `fusion/rufu-293` there, so that probe measured the branch-ref
  advance it was being asked to validate and found nothing wrong — a durability proof measured against the
  claim it is meant to test. This door therefore resolves the integration branch from the repository and
  project settings and NEVER from `mergeDetails`, which is the difference between "a write happened"
  (RUFU-294's `mergeConfirmed: true`, 1 459 landed files) and "`main` can show this card's work".

  Only a REFUSAL withholds the move. `deferred` (no readable integration ref, no recorded claim, a
  repository this process cannot inspect) keeps today's behavior and records a diagnostic row: demanding
  positive proof-of-main before finalizing would wedge every card hosted by a bare repo, a mid-rebase
  worktree, or a board with no `origin/HEAD` — the mass-refusal failure this card must not introduce. A
  refusal is a WAIT, not a failure: like the neighbouring blockers it returns `blocked` and the door writes
  no `status` and never touches `mergeRetries`, so the card stays in review without spending a budget. The
  History row, audit row, and operator notice are written inside the door; this lane only stops.
  */
  if (rootDir) {
    const landingTruth = await enforceDefaultBranchLandingProof({
      store,
      task: latest,
      repoDir: rootDir,
      mergeDetails,
      source: "finalize-proven-auto-merge",
      messageStore,
    });
    if (landingTruth.disposition === "deferred") {
      await log?.(`Auto-merge finalization proceeding on unmeasurable landing truth for ${taskId} (${landingTruth.reason})`);
    }
    if (landingTruth.disposition === "refused") {
      await recordFinalizationAudit({
        store,
        audit,
        task: latest,
        type: "task:auto-merge-finalize-column-mismatch-no-action",
        reason: `${LANDING_PROOF_UNPROVEN_ERROR_PREFIX} ${landingTruth.refusalCode}`,
        auditAgentId,
        auditPhase,
      });
      await log?.(`Auto-merge finalization withheld for ${taskId}: ${landingTruth.refusal}`);
      return {
        outcome: "blocked",
        task: await store.getTask(taskId).catch(() => latest) ?? latest,
        previousColumn: latest.column,
        reason: landingTruth.refusal,
      };
    }
  }

  /*
  FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
  Door B: validate the citations inside the claim this lane is about to believe. The claim text is
  `task.summary` — whatever the executor's `fn_task_done` summary or the graph's completion projection
  persisted — and every cited SHA or path is resolved against the integration branch the landing names.
  The three dispositions match the neighbouring doors so a lane reads one grammar: `held` refuses before
  any cleanup or terminal move and has already written its History row, bounded audit row, and operator
  notice inside the guard, so this lane only stops and reports the canonical sentence as its lane reason
  (the same non-burning `blocked` class as `missing-merge-confirmation`: no `status`, no column move, no
  `mergeDetails` write, nothing approved or bypassed); `retry` proceeds on today's rules, because a probe
  this process could not evaluate is not evidence that work is at risk; `inert`/`allow` pass through
  silently, which is why every existing suite sees byte-identical behavior. `landedSha` and the task
  identity are forwarded so rung C can still prove the squash landing after branch cleanup.
  */
  if (completionClaimDoorApplies(latest, rootDir, landingProofBranch)) {
    const claimEvidence = await enforceCompletionClaimEvidence({
      store,
      task: latest,
      claimText: latest.summary,
      repoDir: rootDir as string,
      integrationRef: landingProofBranch,
      landedFiles: mergeDetails.landedFiles,
      landedSha: mergeDetails.commitSha,
      source: "delivery-finalize",
      fence,
      messageStore,
    });
    if (claimEvidence.disposition === "held") {
      await log?.(`Auto-merge finalization refused for ${taskId}: ${claimEvidence.refusal}`);
      return { outcome: "blocked", task: latest, previousColumn: latest.column, reason: claimEvidence.refusal };
    }
    if (claimEvidence.disposition === "retry") {
      await log?.(`Auto-merge finalization proceeding without a completion-claim probe for ${taskId}: ${claimEvidence.reason}`);
    }
  }

  /*
  FNXC:ConfirmedMergeFinalization 2026-08-23-07:25:
  FN-180 forbids re-running the pre-merge checklist after durable merge proof.
  A concurrent review bounce can leave that checklist stale, so reconcile it
  before moving to complete; only an independent status may still defer.
  */
  const postMergeBlocker = getPostMergeFinalizeBlocker({
    status: clearMergeConfirmedTransientStatus(latest.status),
    error: undefined,
  });
  if (postMergeBlocker) {
    await recordFinalizationAudit({
      store,
      audit,
      task: latest,
      type: "task:auto-merge-finalize-column-mismatch-no-action",
      reason: postMergeBlocker,
      auditAgentId,
      auditPhase,
    });
    return { outcome: "blocked", task: latest, previousColumn: latest.column, reason: postMergeBlocker };
  }
  const proofVerdict = await validateWorkflowDoneMergeProof({ ...latest, mergeDetails } as Task, {
    result,
    checkWorkflowSteps: false,
    isCompleteColumn,
  });
  if (!proofVerdict.ok) {
    await recordFinalizationAudit({
      store,
      audit,
      task: latest,
      type: "task:auto-merge-finalize-column-mismatch-no-action",
      reason: proofVerdict.reason,
      auditAgentId,
      auditPhase,
    });
    await log?.(`Auto-merge finalization blocked for ${taskId}: ${proofVerdict.reason}`);
    return { outcome: "blocked", task: latest, previousColumn: latest.column, reason: proofVerdict.reason };
  }

  const shouldRecoveryRehome = latest.column !== mergeColumn;
  if (shouldRecoveryRehome) {
    await log?.(
      `Auto-merge finalization repairing ${taskId}: authoritative row is ${latest.column}; clearing stale lifecycle blockers and moving to ${completeColumn}`,
    );
  }

  /*
  FNXC:WorkflowMergeFinalization 2026-08-29-01:06:
  For a proven single-repository landing, resolve cleanup before the complete-column move. Preserved
  deliverable, unverifiable, and active-session outcomes are logged but never reclassify a durable
  landing as a merge failure, because blocking this transition would permanently wedge the card.
  */
  await cleanupLandedWorktree(latest, mergeDetails);

  try {
    fence?.assertOwned("finalization");
    /*
    FNXC:AutoMergeMoveAttribution 2026-08-29-07:37:
    Proven merge finalization advances review to the complete lane. Use a dedicated neutral
    provenance instead of workflow-graph, workflow-remediation, or plan-approval: those literals
    carry in-review-entry and reopen semantics. The value is also forwarded to plugin move policies.
    */
    /*
    FNXC:PostMergeEvidenceFence 2026-09-23-08:10:
    Post-merge approval is mutable graph state, so the optimistic evidence read above cannot
    authorize a later terminal move. Re-read it under moveTaskIf's task-row fence: a superseded
    result refuses this move instead of allowing a done card without durable evidence.
    */
    let finalizationBlocker: string | undefined;
    const move = await store.moveTaskIf(taskId, completeColumn, async (live) => {
      const liveMergeDetails = buildFinalizationMergeDetails(live, result);
      if (!hasDurableMergeProof({ ...live, mergeDetails: liveMergeDetails } as Task, result)) {
        finalizationBlocker = "missing-merge-confirmation";
        return false;
      }
      finalizationBlocker = await getRequiredPostMergeEvidenceBlocker(store, live, evidenceContract, producerSurface);
      if (finalizationBlocker) return false;
      finalizationBlocker = getPostMergeFinalizeBlocker({
        status: clearMergeConfirmedTransientStatus(live.status),
        error: undefined,
      });
      if (finalizationBlocker) return false;
      /*
      FNXC:DefaultBranchLandingProof 2026-11-05-16:44 (RUFU-702):
      The fence is the last authority before the terminal move, so it re-measures the git fact rather than
      trusting the pre-move verdict — the same reason RUFU-430 re-reads post-merge evidence here. Measure
      only, and refuse only on a positive `refused`: the durable hold, History row, and notice were already
      written by the door above, and an unmeasurable repository must not block the move.
      */
      if (rootDir) {
        const liveLanding = await measureDefaultBranchLandingProof({ repoDir: rootDir, mergeDetails: liveMergeDetails });
        if (liveLanding.verdict.disposition === "refused") {
          finalizationBlocker = `${LANDING_PROOF_UNPROVEN_ERROR_PREFIX} ${liveLanding.verdict.refusalCode}`;
          return false;
        }
      }
      const liveProofVerdict = await validateWorkflowDoneMergeProof({ ...live, mergeDetails: liveMergeDetails } as Task, {
        result,
        checkWorkflowSteps: false,
        isCompleteColumn,
      });
      if (!liveProofVerdict.ok) {
        finalizationBlocker = liveProofVerdict.reason;
        return false;
      }
      return true;
    }, shouldRecoveryRehome
      ? { moveSource: "engine", workflowMoveSource: "auto-merge-finalization", recoveryRehome: true, preserveProgress: true }
      : { moveSource: "engine", workflowMoveSource: "auto-merge-finalization", preserveProgress: true });
    if (!move.moved) {
      const currentBlocker = finalizationBlocker
        ?? await getRequiredPostMergeEvidenceBlocker(store, move.task, evidenceContract, producerSurface)
        ?? "finalization-fence-refused";
      await recordFinalizationAudit({
        store,
        audit,
        task: move.task,
        type: "task:auto-merge-finalize-column-mismatch-no-action",
        reason: currentBlocker,
        auditAgentId,
        auditPhase,
      });
      return { outcome: "blocked", task: move.task, previousColumn: latest.column, reason: currentBlocker };
    }
    const finalized = await store.updateTaskAtomic(taskId, (current) => {
      const reconciliation = planConfirmedMergeChecklistReconciliation(current);
      return {
        paused: false,
        status: null,
        error: null,
        blockedBy: null,
        overlapBlockedBy: null,
        mergeRetries: 0,
        mergeDetails: buildFinalizationMergeDetails(current, result),
        steps: current.steps.map((step, index) =>
          reconciliation.skippedStepIndexes.includes(index) ? { ...step, status: "skipped" as const } : step,
        ),
        workflowStepResults: (current.workflowStepResults ?? []).map((entry) =>
          reconciliation.reconciledWorkflowStepIds.includes(entry.workflowStepId)
            ? { ...entry, status: "skipped" as const }
            : entry,
        ),
      } as Pick<Task, "steps" | "workflowStepResults">;
    });
    if (result) result.task = finalized;
    if (shouldRecoveryRehome) {
      await recordFinalizationAudit({
        store,
        audit,
        task: latest,
        type: "task:auto-merge-finalize-column-mismatch-reconciled",
        reason: `${source}:recovery-rehome`,
        auditAgentId,
        auditPhase,
      });
      fence?.assertOwned("finalization");
      await store.logEntry(
        taskId,
        `Auto-merge finalization repaired column mismatch: ${latest.column} → ${completeColumn} after proven merge; cleared stale status/blockers`,
      ).catch(() => undefined);
    }
    const finalTask = finalized;
    return { outcome: shouldRecoveryRehome ? "done" : "done", task: finalTask, previousColumn: latest.column };
  } catch (error) {
    if (isInvalidDoneTransitionError(error, completeColumn)) {
      const refreshed = await store.getTask(taskId).catch(() => null);
      if (refreshed && isCompleteColumn(refreshed.column)) {
        if (result) result.task = refreshed;
        return { outcome: "already-done", task: refreshed, previousColumn: latest.column };
      }
      if (refreshed) {
        await recordFinalizationAudit({
          store,
          audit,
          task: refreshed,
          type: "task:auto-merge-finalize-column-mismatch-no-action",
          reason: `invalid-done-transition:${refreshed.column}`,
          auditAgentId,
          auditPhase,
        });
      }
    }
    throw error;
  }
}
