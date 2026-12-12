/*
FNXC:VanishedTaskDetection 2026-09-24-00:12:
RUFU-225 proved that a task can be alive on disk and dead on every board read at the same time, and
that the board stays silent about it. Its mirror at `.fusion/tasks/RUFU-225/task.json` still carried
an APPROVE_WITH_NOTES code-review verdict, an `in-review` column and an `updatedAt` of
2026-09-17T14:08Z, while `fusion/rufu-225` held 3 commits that exist on no other ref. Nothing
surfaced it: `detectTaskIdIntegrityAnomalies` is row-only (active/archived duplicates, collisions,
sequence gaps) and reported `status: "ok"` throughout, a board query cannot return a row that is not
there, and FN-6783's orphan re-import needs BOTH a fully absent row and a 7-day age window the
mirror never reached. The operator found the card by hand.

This module is the inverse read: the disk directory is the authority for what work EXISTED, and the
row plus the branch are consulted to explain what happened to it. The classifier is pure — the
caller supplies the disk mirror, the row-presence branch (`TaskStore.resolveTaskIdPresence`) and the
branch probe (`git rev-list --count <branch> --not <base>`) — so the taxonomy is unit-testable
without a database or a checkout, and the engine sweep stays thin glue.
*/

import type { TaskIdPresence } from "./task-id-integrity.js";
import type { WorkflowStepResult } from "../types.js";
import { requiresAuthoredReviewVerdict } from "../merge/pre-merge-approval.js";

/** The persisted step-result fields the classifier needs to judge "was a gate already approved". */
export type VanishedTaskGateRow = Pick<
  WorkflowStepResult,
  "workflowStepId" | "status" | "reviewKind" | "verdictRequired" | "remediationArchivedAt"
>;

/*
FNXC:VanishedTaskDetection 2026-09-24-00:40:
The row evidence is the store's own `TaskIdPresence` shape, not a parallel interface. A copied shape
is a drift invitation: the day the presence authority gains a column, a copy silently stops carrying
it and the classifier keeps reasoning with stale facts while every test still passes.
*/
export type VanishedTaskRowPresence = TaskIdPresence;

/** One directory's observed evidence. The caller owns every I/O; this module owns the verdict. */
export interface VanishedTaskDirInput {
  /** Task id taken from the directory name. */
  taskId: string;
  /** Disk-mirror mtime in epoch milliseconds — used only by the caller's age bound. */
  mirrorMtimeMs: number;
  /** Row evidence, or `null` when the id resolves in no table at all. */
  row: VanishedTaskRowPresence | null;
  /**
   * Commits on the task branch that are not proven delivered on the integration base, from
   * `createUnmergedCommitProbe`. `null` means a read the verdict needed could not run; an
   * un-probeable branch is reported as `state-unresolved` instead of being classified as lost.
   * `0` is a POSITIVE delivery claim about the whole branch (it is contained by ancestry, every one of
   * its commits is patch-equivalent on the base, or its net delta arrived as one landed commit), and it
   * can only come from a ref that exists — the probe's existence guard answers `null` for a missing ref.
   */
  unmergedCommitCount: number | null;
  /** Fields copied verbatim from the `task.json` mirror; `null` when the mirror is unreadable. */
  mirror: {
    column?: string | null;
    status?: string | null;
    workflowStepResults?: VanishedTaskGateRow[] | null;
    summary?: string | null;
    stalled?: boolean | null;
  } | null;
}

/** Why this directory counts as vanished work. Fixed enum — it is persisted in run-audit. */
export type VanishedTaskDirReason =
  /** No row anywhere; the branch still carries commits. Real unmerged work at risk. */
  | "row-missing-branch-unmerged"
  /** No row anywhere and nothing found undelivered on the branch — the card RECORD is what is lost. */
  | "row-missing-branch-missing"
  /** Tombstoned row whose branch still holds unmerged commits: the RUFU-225 net. */
  | "row-tombstoned-branch-unmerged"
  /*
  FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
  The two tombstone-negative values (`row-tombstoned-branch-missing`, `row-tombstoned-branch-unprobed`)
  are DELETED, not merely deprecated: under the positive-evidence invariant no classifier path can
  produce them (a tombstone is silent unless its branch holds unmerged commits), and a dead enum value
  with a dead salvage-hint case and a dead suppression entry is drift, not history. Historical
  `task:vanished-approved-work` rows keep their recorded reason strings verbatim — run-audit metadata
  is jsonb, unconstrained by this union — so no durable record is lost by the narrowing.
  */
  /** No row anywhere and the branch could not be probed; the unexplained unknown stays visible. */
  | "state-unresolved";

/** Salvage guidance, derived so the operator never re-derives the ref or the command. */
export interface VanishedTaskSalvage {
  /** Canonical branch ref derived from the id — the ref a purge path would drop. */
  branchRef: string;
  /** Ref to salvage FROM. Always the canonical branch ref, so a lost branch is named, not hidden. */
  salvageTarget: string;
  /** Command that lists exactly the commits at risk. */
  salvageCommand: string;
  /** Plain-language next step, gated on whether an approved gate had already passed. */
  hint: string;
}

/** One classified finding: the taxonomy verdict plus everything needed to act on it. */
export interface VanishedTaskFinding {
  taskId: string;
  reason: VanishedTaskDirReason;
  branchRef: string;
  /** `null` when the probe could not run; the finding then carries `state-unresolved`. */
  unmergedCommitCount: number | null;
  /** True when a required review gate held an authored, passing, un-archived verdict. */
  gateApproved: boolean;
  /** Mirror `column` at the time of the last write, for the notice line. */
  mirrorColumn: string | null;
  salvage: VanishedTaskSalvage;
}

/** Derive the canonical task branch from its id — the same rule the merge and cleanup lanes use. */
export function taskBranchRefFor(taskId: string): string {
  return `fusion/${taskId.toLowerCase()}`;
}

/*
FNXC:VanishedTaskDetection 2026-09-24-00:12:
"An authored verdict already exists" is a stronger claim than "the step passed": it survives the
session that produced it, and it is exactly the evidence that turns a vanished directory into work
worth salvaging urgently rather than a housekeeping note. `requiresAuthoredReviewVerdict` is the
shared authority for that predicate — reusing it keeps this detector from drifting from the merge
gate it is describing (it also refuses an authored approval sitting on a step that never required
one). `remediationArchivedAt` is FN-295's veto: a row archived by a later remediation had its
verdict superseded, so it cannot claim salvage priority.
*/
/*
FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555): exported so the engine sweep can order probe
priority by the SAME approved-gate predicate this classifier uses — a copied check in the sweep is a
drift invitation, and the ordering exists to keep the always-report class from starving behind a
tombstone backlog past the probe budget.
*/
export function hasApprovedReviewGate(results: VanishedTaskGateRow[] | null | undefined): boolean {
  if (!Array.isArray(results)) return false;
  return results.some((row) => {
    if (!row || typeof row !== "object") return false;
    if (row.remediationArchivedAt) return false;
    const stepId = typeof row.workflowStepId === "string" ? row.workflowStepId : "";
    return requiresAuthoredReviewVerdict(stepId, row) && row.status === "passed";
  });
}

/*
FNXC:VanishedTaskDetection 2026-09-24-00:12:
The hint exists because "row missing, branch unmerged" still leaves the operator to work out whether
this is salvage worth chasing. An approved gate plus unmerged commits means the review already
happened and only delivery was lost, so the hint says salvage-or-resurrect rather than re-plan; a
lost branch moves recovery to the disk mirror and names the remaining clock (the reflog).
*/
function buildSalvageHint(input: {
  reason: VanishedTaskDirReason;
  gateApproved: boolean;
  unmergedCommitCount: number | null;
  mirrorColumn: string | null;
}): string {
  const column = input.mirrorColumn ?? "its last known column";
  const count = input.unmergedCommitCount;
  const commitWord = count === 1 ? "commit" : "commits";

  switch (input.reason) {
    case "row-missing-branch-unmerged":
      // FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170): "on no other ref" was only ever
      // true of a branch NONE of whose commits had landed. A part-delivered branch reaches this case
      // too (its delivered half shows `-` in `git cherry`), so the count is named for what the probe
      // actually measured: commits not proven delivered on the integration branch.
      return input.gateApproved
        ? `A review gate had already APPROVED and the card sat in ${column}; ${count} unmerged ${commitWord} are not proven delivered on the integration branch. Salvage the commits below or resurrect the id with deleteTask(id, { allowResurrection: true }) before re-running merge — do not re-plan the work from scratch.`
        : `${count} unmerged ${commitWord} are not proven delivered on the integration branch and no approving verdict was recorded. Salvage the commits below, then re-create the card if the work is still wanted.`;
    case "row-missing-branch-missing":
      // FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170): this case is reached both when
      // the ref is gone AND when the probe PROVED its content is on the integration branch, so the hint
      // may no longer assert that the branch was deleted — it names the disk mirror and the reflog for
      // the row half, which is what remains unrecoverable either way.
      return "No undelivered commit was found on the branch, so the card's CODE is not at risk (its content may already be on the integration branch, or the ref may be gone). What is lost is the card record itself: recover it from the disk mirror at .fusion/tasks/<ID>/task.json and any surviving worktree or reflog before those expire.";
    case "row-tombstoned-branch-unmerged":
      return `The row is a soft-delete tombstone, so its id stays reserved and no board read can resolve it, while ${count} unmerged ${commitWord} remain on the branch.${input.gateApproved ? " An approved gate had already passed." : ""} Resurrect the id with deleteTask(id, { allowResurrection: true }) or salvage the commits below before any purge path hard-deletes the tombstone.`;
    case "state-unresolved":
    default:
      return "Branch state could not be probed, so unmerged work cannot be ruled out. Run the command below by hand before any cleanup touches this id.";
  }
}

/**
 * Classify one task directory against row + branch evidence.
 *
 * Invariant (RUFU-555): a finding requires EITHER `unmergedCommitCount > 0` (positive proof of commits
 * that live nowhere else) OR an id that resolves on no board surface at all. Archived and tombstoned
 * ids are accounted-for inventory — a recorded archive or delete explains them — so they are silent
 * unless the branch still holds unmerged commits.
 *
 * Returns `null` when there is nothing to report: the row is live (the card is simply on a lane the
 * current query did not show), the id belongs to the archive — normal archived history whose branch
 * and mirror survive by design — or the id is a soft-delete tombstone with nothing proven on its
 * branch (its own recorded delete accounts for the row).
 */
export function classifyVanishedTaskDir(input: VanishedTaskDirInput): VanishedTaskFinding | null {
  const row = input.row;
  if (row?.liveRowExists) return null;

  const branchRef = taskBranchRefFor(input.taskId);
  const gateApproved = hasApprovedReviewGate(input.mirror?.workflowStepResults);
  const mirrorColumn = input.mirror?.column ?? null;
  const unmerged = input.unmergedCommitCount;
  const branchHasWork = typeof unmerged === "number" && unmerged > 0;

  /*
  FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
  The old ladder reported EVERY tombstone unconditionally (`row-tombstoned-branch-missing` /
  `row-tombstoned-branch-unprobed`) and let an un-probeable branch past the probe budget fall through
  to `state-unresolved`, so a soft-deleted card with a cleaned-up branch produced an audit row every
  pass and alternated mailbox keys between passes (RUFU-437's flip-flop: 14x one reason, 16x the
  other across passes for one card). A tombstone is proof of deletion intent, not of content
  deletion, so the RUFU-225 net stays: a tombstone whose branch holds unmerged commits is still a
  finding. Everything else the row accounts for — tombstone with a `0` (proven delivery) or an
  unmeasured branch, and the archive snapshot (which since the Step 1 presence fix can coexist with
  a tombstone) — is now silent. `unmergedCommitCount: null` means UNMEASURED and never makes a
  tombstone an alarm (RUFU-437 requirement 3); it alarms only for the id no board surface holds.

  FNXC:VanishedWorkTombstoneTaxonomy 2026-10-15-21:50 (RUFU-690) is preserved in its ordering
  instinct — row evidence is consulted before branch evidence — while its two tombstone-negative
  reason values are deleted: under this invariant no classifier path can produce them, and a dead
  enum value with a dead salvage-hint case and a dead suppression entry is exactly the drift this
  repo's ratchet rules refuse. Historical `task:vanished-approved-work` rows keep their recorded
  reason strings verbatim (run-audit metadata is jsonb, unconstrained by this union).
  */
  let reason: VanishedTaskDirReason;
  if (row?.tombstoned) {
    if (!branchHasWork) return null;
    reason = "row-tombstoned-branch-unmerged";
  } else if (row?.inArchive) {
    return null;
  } else if (unmerged === null) {
    reason = "state-unresolved";
  } else {
    reason = branchHasWork ? "row-missing-branch-unmerged" : "row-missing-branch-missing";
  }

  return {
    taskId: input.taskId,
    reason,
    branchRef,
    unmergedCommitCount: unmerged,
    gateApproved,
    mirrorColumn,
    salvage: {
      branchRef,
      salvageTarget: branchRef,
      salvageCommand: `git log main..${branchRef} --oneline`,
      hint: buildSalvageHint({ reason, gateApproved, unmergedCommitCount: unmerged, mirrorColumn }),
    },
  };
}

/*
FNXC:VanishedWorkNoticeGating 2026-10-15-21:50 (RUFU-690):
Which findings justify waking an operator. The sweep is report-only by design, but its notice is the
surface the operator actually reads, and it was firing ~700 times a day (15,101 system messages since
2026-09-24, latest measured 2026-10-15T19:02Z) for cards that a recorded delete already accounts for:
`row-tombstoned-branch-missing` and `row-tombstoned-branch-unprobed` describe a soft-deleted card whose
branch is gone or unresolvable, so there is nothing on a branch to lose and the disappearance is not
silent — the delete is audited, the id stays reserved, and `deleteTask(id, { allowResurrection: true })`
undoes it. Alarm is kept for exactly two situations: unmerged commits are PROVEN to exist on the task
branch, or no row exists anywhere, which is the RUFU-225 shape this event was written for. The run-audit
row is emitted for every finding either way, so the suppressed classes remain queryable and countable —
the gate changes who is paged, never what is recorded.

FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170):
The reason list alone cannot express "nothing is at risk", because the class an operator lands in is
authored from the ROW evidence, not from the delivery verdict. Two facts make the count clause below
correct and it is not optional:
1. A `0` can only come from a ref that EXISTS and was provably delivered — the probe's existence guard
   answers `null` for a missing ref, so `0` is never read as "could not tell". `null` stays alarming.
2. For the `row-missing-*` half of the taxonomy the reason list suppresses NOTHING today, and that is
   exactly where a delivered card with no row anywhere now lands: it moves from
   `row-missing-branch-unmerged` to `row-missing-branch-missing` and would keep paging under a new
   label. A renamed alarm is not a fixed one, so the count clause — not the reason list — is what makes
   this card's fix real for the operator.

The suppressions stay an explicit named list, never a negation, so a new reason class defaults to
alarming rather than to silence (RUFU-690's rule, mirrored by the exhaustive-coverage test).

FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
The list is now EMPTY and the count clause carries every suppression, because the classifier no
longer produces the two tombstone-negative classes it used to name here (RUFU-690's
`row-tombstoned-branch-missing` / `row-tombstoned-branch-unprobed`): a tombstone with a `0` or an
unmeasured branch returns `null` from `classifyVanishedTaskDir` and never reaches the gate. The list
stays a declared structure rather than disappearing so the "new class defaults to alarming" ratchet
survives the narrowing — a future reason must be added here explicitly to be quiet.
*/
export function vanishedFindingRequiresOperatorNotice(
  reason: VanishedTaskDirReason,
  unmergedCommitCount: number | null,
): boolean {
  if (NOTICE_SUPPRESSED_REASONS.includes(reason)) return false;
  // Proven delivery pages nobody, whatever the row evidence says about the card.
  return unmergedCommitCount !== 0;
}

/*
FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
Empty by design — see the note above. Every finding that reaches the gate now carries either proven
unmerged commits or an unexplained absence, and the `0`-count clause below is the only suppression.
*/
const NOTICE_SUPPRESSED_REASONS: readonly VanishedTaskDirReason[] = [];

/** Operator-facing notice title for a finding (mailbox subject line). */export function buildVanishedTaskNoticeTitle(finding: VanishedTaskFinding): string {
  const work = finding.unmergedCommitCount === null
    ? "branch state unknown"
    : `${finding.unmergedCommitCount} unmerged ${finding.unmergedCommitCount === 1 ? "commit" : "commits"}`;
  return `Vanished task ${finding.taskId}: off every board read with ${work}`;
}

/** Build the operator-facing mailbox body for a finding. */
export function buildVanishedTaskNotice(finding: VanishedTaskFinding): string {
  const branchState = finding.unmergedCommitCount === null
    ? "unprobed"
    : `${finding.unmergedCommitCount} commit(s) not on main`;
  return [
    `**${finding.taskId}** exists on disk but resolves on no board read.`,
    "",
    `- Reason: \`${finding.reason}\``,
    `- Branch: \`${finding.branchRef}\` (${branchState})`,
    `- Approved gate already recorded: ${finding.gateApproved ? "yes" : "no"}`,
    `- Last known column on disk: ${finding.mirrorColumn ?? "unknown"}`,
    "",
    "A board query cannot return a row that is not there, so this notice is the only signal that this card ever existed.",
    "",
    "Salvage:",
    "```",
    finding.salvage.salvageCommand,
    "```",
    "",
    finding.salvage.hint,
  ].join("\n");
}
