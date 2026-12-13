/*
FNXC:MergeLaneDecline 2026-11-24-20:29 (RUFU-604):
A merge-lane refusal becomes a record on the card, not a console line.

The defect this exists for: the refusal and the green were two unrelated writes. RUFU-558's merge lane
refused with `AUTO_MERGE_RETRY_REJECTED: pre-merge approval recorded against different content` at
2026-11-21T23:48:08Z, and four seconds later, at 23:48:12, its review work item closed `succeeded` - on
unchanged `workflow_step_results`, with zero reviewer sessions recorded anywhere. RUFU-760 repeated the pair
at 00:00:45 and 00:00:49. Six greens across the two cards, zero sessions, and every following merge item
`failed`. A refusal that only reaches the log cannot contradict a green, so the green stood.

Two rules are load-bearing here and both were learned the hard way in this repo:

1. THE HISTORY LINE IS A RECORD OF A REFUSAL; THE FIELD IS ITS CURRENT STATE. The sentence is written once
   per refusal episode; the record is what a surface reads to answer "is this card still refused, and by
   which gate, over which row?" A card that went green by another route while a decline stands reads as what
   it is: the refusal of that green (`declineContradictsRecordedGreen`).
2. THE RECORD MUST NOT DEPEND ON AN EDITORIAL SENTENCE. Every consumer reads the closed `code` enum, never
   the prose. The reason codes exist because `stale-content` was ONE sentence in two git shapes - RUFU-558's
   reviewed `9d51254ead` IS an ancestor of tip `df1f59956a`, RUFU-760's `5e173f47ba` is NOT an ancestor of
   `0034d0cb97` - and an operator's remedy differs even though the refusal does not.

The record rides `sourceMetadata` at KEY level, the same vehicle as the other admission episodes: no schema
change, and a key-level patch cannot disturb the sibling episodes that share the blob.
*/

import { isCompleteColumnRole, isReviewColumnRole } from "../column-roles.js";
import type { GateReleaseDecision, GateReleaseReasonCode } from "./pre-merge-approval.js";

/** Where the record lives on the card. Key-level writes only. */
export const MERGE_LANE_DECLINE_METADATA_KEY = "mergeLaneDecline";

/**
 * Why a merge lane declined. A closed vocabulary so a surface, a notice, and a query all name the same
 * thing; `stale-content` and `history-diverged` are split because the operator remedy differs (re-review
 * the new commits versus reconcile the branch first), not because the refusal differs.
 */
export type MergeLaneDeclineCode =
  | "gate-not-approved"
  | "stale-content"
  | "history-diverged"
  | "unprovable-content"
  | "waiver-unverified"
  | "reroute-declined"
  | "revision-budget-zero-or-invalid"
  | "revision-budget-exhausted";

/** The row's shape at refusal time - enough to tell later whether anything was actually authored since. */
export type MergeLaneDeclineRow = {
  startedAt?: string;
  status?: string;
};

export type MergeLaneDecline = {
  code: MergeLaneDeclineCode;
  /** The gate the refusal is about, by workflow node / step id. Never a guess: absent means unnamed. */
  gate?: string;
  /** ISO instant of the refusal. */
  at: string;
  /** Identity of the row the refusal was about, so a later authored row clears it honestly. */
  row?: MergeLaneDeclineRow;
  /** Content shape of the card at refusal time. */
  topology?: "singular" | "workspace";
  /** The failing repository of a workspace card, where the descriptor named one. */
  repository?: string;
  /** The last authored verdict carried by the row, when it carried one. */
  lastVerdict?: string;
  /** Stable per refusal episode: what bounds the notice, so a sustained refusal stays countable, not screaming. */
  episodeId: string;
};

type DeclineSubject = {
  id?: string;
  sourceMetadata?: Record<string, unknown> | null;
  workflowStepResults?: Array<{
    workflowStepId: string;
    startedAt?: string;
    status?: string;
    verdict?: string;
    supersededAt?: string | null;
  }> | null;
};

/** Gate-release reason codes -> decline codes. A release maps to nothing: a release is not a decline. */
const DECLINE_BY_RELEASE_REASON: Partial<Record<GateReleaseReasonCode, MergeLaneDeclineCode>> = {
  "row-not-approved": "gate-not-approved",
  "row-missing": "gate-not-approved",
  "row-superseded": "gate-not-approved",
  "content-mismatch-tip-advanced": "stale-content",
  "content-mismatch-history-diverged": "history-diverged",
  "content-mismatch-ancestry-unprobed": "stale-content",
  "content-unprovable": "unprovable-content",
  "row-terminal-plan-close": "gate-not-approved",
};

/**
 * The refusal-authoring mapping: the shared admission decision becomes a card record. Returns undefined when
 * the decision releases, because writing a decline for a release would manufacture the very disagreement
 * this record exists to detect.
 */
export function declineFromGateRelease(
  decision: GateReleaseDecision,
  context: {
    taskId: string;
    at: string;
    row?: MergeLaneDeclineRow;
    topology?: MergeLaneDecline["topology"];
    repository?: string;
    lastVerdict?: string;
    /** A caller that refused a re-review rather than a gate passes its own code; it wins over the mapping. */
    code?: MergeLaneDeclineCode;
  },
): MergeLaneDecline | undefined {
  if (decision.releases && !context.code) return undefined;
  const code = context.code ?? DECLINE_BY_RELEASE_REASON[decision.reasonCode];
  if (!code) return undefined;
  return {
    code,
    gate: decision.workflowStepId,
    at: context.at,
    ...(context.row ? { row: context.row } : {}),
    ...(context.topology ? { topology: context.topology } : {}),
    ...(context.repository ? { repository: context.repository } : {}),
    ...(context.lastVerdict ? { lastVerdict: context.lastVerdict } : {}),
    episodeId: mergeLaneDeclineEpisodeId({
      taskId: context.taskId,
      code,
      gate: decision.workflowStepId,
      rowStartedAt: context.row?.startedAt,
    }),
  };
}

/**
 * Episode identity: one card + one code + one gate + one row. Deliberately NOT the wall clock - a bound
 * whose key changes every cycle is not a bound - and deliberately not the prose either, so rewording a
 * refusal cannot restart an episode.
 */
export function mergeLaneDeclineEpisodeId(input: {
  taskId: string;
  code: MergeLaneDeclineCode;
  gate?: string;
  rowStartedAt?: string;
}): string {
  return [
    "merge-lane-decline",
    input.taskId,
    input.code,
    input.gate ?? "unnamed-gate",
    input.rowStartedAt ?? "no-row",
  ].join(":");
}

/** The current decline on the card, or undefined when none stands. */
export function readMergeLaneDecline(task: DeclineSubject): MergeLaneDecline | undefined {
  const raw = task.sourceMetadata?.[MERGE_LANE_DECLINE_METADATA_KEY];
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Partial<MergeLaneDecline>;
  if (typeof record.code !== "string" || typeof record.at !== "string" || typeof record.episodeId !== "string") {
    return undefined;
  }
  return record as MergeLaneDecline;
}

/**
 * The read surface: the record a refusal wrote, re-read against the card's CURRENT evidence. `open` means
 * the gate still carries the very row the refusal was about, so the refusal still stands and nothing may
 * treat that gate as satisfied. A newly authored row closes it, which is what lets a genuine re-review
 * clear the record without any lane having to remember to.
 */
export function mergeLaneDeclineState(task: DeclineSubject): { decline: MergeLaneDecline; open: boolean } | undefined {
  const decline = readMergeLaneDecline(task);
  if (!decline) return undefined;
  return { decline, open: declineIsAboutCurrentRow(task, decline) };
}

function declineIsAboutCurrentRow(task: DeclineSubject, decline: MergeLaneDecline): boolean {
  if (!decline.gate) return true;
  const rows = task.workflowStepResults ?? [];
  const latest = [...rows]
    .filter((row) => row.workflowStepId === decline.gate && row.supersededAt == null)
    .at(-1);
  if (!latest) return true;
  if (decline.row?.startedAt) return latest.startedAt === decline.row.startedAt;
  return latest.status === decline.row?.status;
}

/**
 * A green that did not earn it. When a card claims completion while an OPEN decline stands, the claim is
 * the refusal's subject, not its cure: the gate still holds the row the door refused. This is the predicate
 * that makes "the card went green by another route" readable as what happened, which the log-only refusal
 * could never express.
 *
 * FNXC:LifecycleColumnCensus 2026-12-12-22:52 (RUFU-915):
 * The done/in-review pair moved from inline column literals to the role predicates, which with no
 * resolved trait flags degrade to EXACTLY those legacy ids — same answer, byte-identical behavior for
 * this minimal subject. The strict column ratchet refuses to carry the literals as backlog, and the
 * role predicates are the sanctioned resolution (RUFU-546's conversion pattern), not a marker.
 */
export function declineContradictsRecordedGreen(task: DeclineSubject & { column?: string }): boolean {
  const state = mergeLaneDeclineState(task);
  return Boolean(state?.open
    && (isCompleteColumnRole(undefined, task.column ?? "") || isReviewColumnRole(undefined, task.column ?? "")));
}

/**
 * Idempotence for the writer: a repeat refusal over the same code, gate, and row is the SAME episode and
 * must not re-notice. Returns undefined when the card already carries exactly this decline.
 */
export function withMergeLaneDecline(
  task: DeclineSubject,
  decline: MergeLaneDecline,
): { sourceMetadataPatch: Record<string, unknown> } | undefined {
  const existing = readMergeLaneDecline(task);
  if (existing?.episodeId === decline.episodeId) return undefined;
  return { sourceMetadataPatch: { [MERGE_LANE_DECLINE_METADATA_KEY]: decline } };
}

/** The patch that retires a decline once its gate has fresh evidence, written by whoever authors that evidence. */
export function clearedMergeLaneDeclinePatch(task: DeclineSubject): { sourceMetadataPatch: Record<string, unknown> } | undefined {
  if (!readMergeLaneDecline(task)) return undefined;
  return { sourceMetadataPatch: { [MERGE_LANE_DECLINE_METADATA_KEY]: null } };
}

/** Operator-facing label key family. One key per code, so a locale file is the whole translation surface. */
export function mergeLaneDeclineLabelKey(code: MergeLaneDeclineCode): string {
  return `mergeLaneDecline.${code}.label`;
}

/** Operator-facing remedy. Named per code because the remedy IS the difference between the codes. */
export function mergeLaneDeclineRemedy(code: MergeLaneDeclineCode): string {
  switch (code) {
    case "stale-content":
      return "re-review the current content to re-earn the approval";
    case "history-diverged":
      return "reconcile the branch, then re-review - the approved content is no longer in the branch";
    case "unprovable-content":
      return "re-review: the standing approval recorded no content identity, so nothing proves it covers this content";
    case "waiver-unverified":
      return "the waiver cannot be verified against its receipt; an operator must waive it again or the gate must run";
    case "reroute-declined":
      return "a re-review was refused by this lane's own rule; raise or clear that rule, or run the gate";
    case "revision-budget-zero-or-invalid":
      return "the re-review budget is zero or invalid; set it above zero or run the gate once";
    case "revision-budget-exhausted":
      return "the re-review budget is spent; raise it or run the gate once";
    case "gate-not-approved":
    default:
      return "run the gate and record an approval";
  }
}
