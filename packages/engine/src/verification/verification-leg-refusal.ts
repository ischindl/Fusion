/*
FNXC:VerificationLeg 2026-12-18-19:44:
RUFU-1048 defect 1: a second verification leg of one card must be REFUSED, and the refusal must be
impossible to misread as a test verdict. This module owns the refusal vocabulary: a structured notice
each lane renders in its own shape (tool lane: a refusal string; deterministic lane: a structured
`verificationLegRefusal` field beside the existing `laneLegRefusal` precedent; merger lane: a thrown
typed error that reports and stops without terminalizing), plus the one bounded audit emitter.

The refusal is the ABSENCE of a measurement — the same class as a timeout or an infrastructure fault —
so it never carries an exit code, stdout, or stderr, and no lane may map it onto `success: false`
arithmetic that reads as a failing test.
*/
import type { RunAuditEventInput } from "@fusion/core";
import { generateSyntheticRunId } from "../util/run-audit.js";
import { emitBoundedRunAudit, type RunAuditSinkHost } from "../util/emit-bounded-run-audit.js";

/** Closed refusal vocabulary for a verification-leg claim. Fixed enums only — never prose. */
export type VerificationLegRefusalCode =
  /** Another live leg of the same card already holds the claim. */
  | "verification-leg-already-live"
  /** The durable record for the path exists but cannot be parsed: fail closed, refuse. */
  | "verification-leg-record-unreadable";

/** The structured refusal notice handed to each lane's reader. */
export interface VerificationLegRefusalNotice {
  taskId: string;
  /** The refusing seam's lane tag (e.g. "deterministic", "tool", "merger"). */
  lane: string;
  refusalCode: VerificationLegRefusalCode;
  /** The leg that holds the claim, when a parseable record exists. */
  priorLegId?: string;
  priorLane?: string;
  /** Age of the holding leg as data; NaN when unparseable. Never a verdict. */
  priorLegAgeMs?: number;
  /** The holding leg's recorded child pid, when captured. */
  priorChildPid?: number;
  /** True when the holding claim was taken over once already (diagnostic only). */
  takeover?: boolean;
}

const REFUSAL_BRAND = Symbol.for("fusion.verificationLegRefusal");

export interface VerificationLegRefusal {
  [REFUSAL_BRAND]: true;
  notice: VerificationLegRefusalNotice;
}

/** Type guard distinguishing a refusal from a normal verification outcome. */
export function isVerificationLegRefusal(value: unknown): value is VerificationLegRefusal {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[REFUSAL_BRAND] === true;
}

/** Construct a branded refusal so a plain result object can never masquerade as one. */
export function makeVerificationLegRefusal(notice: VerificationLegRefusalNotice): VerificationLegRefusal {
  return {[REFUSAL_BRAND]: true, notice};
}

/*
FNXC:VerificationLeg 2026-12-18-19:44:
The merger lane stops with a typed error rather than a returned result: an unhandled throw is an
infra-class stop by construction (no VerificationError is produced, so no red test verdict and no
terminalization), while `runDeterministicVerification` catches this exact class, reports the refusal
once on the card, and returns an explicit not-run result.
*/
export class VerificationLegRefusalError extends Error {
  readonly notice: VerificationLegRefusalNotice;

  constructor(notice: VerificationLegRefusalNotice) {
    super(`Verification leg refused for ${notice.taskId}: ${notice.refusalCode}`);
    this.name = "VerificationLegRefusalError";
    this.notice = notice;
  }
}

/** One operator-facing sentence for a refusal, shared by every lane's reader. */
export function verificationLegRefusalSentence(notice: VerificationLegRefusalNotice): string {
  const holder = notice.priorLegId
    ? `leg ${notice.priorLegId}${notice.priorLane ? ` (lane ${notice.priorLane})` : ""}`
    : "an unreadable leg record";
  const pid = typeof notice.priorChildPid === "number" ? `, pid ${notice.priorChildPid}` : "";
  return `Verification refused: card ${notice.taskId} already has a live verification leg (${holder}${pid}). No command was spawned; wait for the running leg to finish, then retry.`;
}

const LEG_REFUSAL_AUDIT_AGENT_ID = "verification-leg";

/*
FNXC:VerificationLeg 2026-12-18-23:09 (RUFU-1048 review A1):
The run id is a PER-EPISODE synthetic id (generateSyntheticRunId carries timestamp + random
suffix), never a constant: refusal rows must be correlatable with a concrete dispatch episode,
per the RUFU-765 synthetic-run-id convention.
 */

/**
 * Emit one run-audit row per refusal through the bounded seam (FN-9175): an absent, throwing,
 * rejecting, or hanging sink can never fail or hang the refused call.
 *
 * Metadata is ids/counts/fixed enums ONLY: `taskId`, `lane`, `refusalCode`, `priorLegAgeMs`,
 * `hadChildPid`. Command text, cwd, holder leg ids, and error prose never enter the row.
 */
export function emitVerificationLegRefusalAudit(
  auditHost: RunAuditSinkHost | undefined,
  notice: VerificationLegRefusalNotice,
): void {
  const input: RunAuditEventInput = {
    taskId: notice.taskId,
    agentId: LEG_REFUSAL_AUDIT_AGENT_ID,
    runId: generateSyntheticRunId("verification-leg-refusal", notice.taskId),
    domain: "sandbox",
    mutationType: "verification:leg-refused",
    target: notice.taskId,
    metadata: {
      taskId: notice.taskId,
      lane: notice.lane,
      refusalCode: notice.refusalCode,
      priorLegAgeMs: typeof notice.priorLegAgeMs === "number" && Number.isFinite(notice.priorLegAgeMs)
        ? Math.max(0, Math.round(notice.priorLegAgeMs))
        : undefined,
      hadChildPid: typeof notice.priorChildPid === "number",
    },
  };
  void emitBoundedRunAudit(auditHost, input);
}