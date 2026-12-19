/*
FNXC:VerificationLegLiveness 2026-12-18-20:20:
RUFU-1048 Step 4 — the reclaim-side reader of the verification-leg record. The claim (Step 2) and the
removal gate (Step 3) write and refuse; every prune/reclaim pass reads THIS module so the four passes
(idle sweep, cap enforcement, orphan cleanup, boot reap) plus the deleted-task cleanup share ONE path
identity and ONE fail-closed rule instead of four private derivations.

The invariant this serves: a removal or reclaim pass may not delete a checkout a live leg names; the
leg record is a pointer and the OS pid probe is the authority. Unreadable records fail CLOSED (a
destructive decision without evidence must refuse); dead-pid, foreign-host and aged-out records are
stale data, never a removal blocker, and are released by the readers that meet them.
*/
import {dirname} from "node:path";
import {
  canonicalizeVerificationLegPath,
  isVerificationLegRecordLive,
  listLiveVerificationLegsForTask,
  lookupVerificationLegForPath,
  type VerificationLegRecord,
} from "@fusion/core";

export interface VerificationLegPathLiveness {
  /** True when a live leg (or an unreadable record — fail closed) names this path. */
  blocked: boolean;
  /** The record that made the verdict, when one exists. */
  record: VerificationLegRecord | null;
  /** True when a record exists but could not be parsed (fail-closed refusal, no usable evidence). */
  unreadable: boolean;
}

/**
 * The worktrees root a leg record for this path lives under: the canonicalized parent of the path,
 * the SAME derivation the claim seam uses (see resolveVerificationLegRootForPath in verification-leg.ts),
 * so gate, claim, and every reclaim reader share one path identity with no settings plumbing.
 */
export function resolveVerificationLegWorktreesRoot(path: string): string {
  return dirname(canonicalizeVerificationLegPath(path));
}

/**
 * Read the live-leg verdict for one candidate path. Never throws: a lookup failure degrades to
 * blocked=false only when the record is genuinely absent; an unreadable record is a refusal.
 */
export async function readVerificationLegPathLiveness(path: string): Promise<VerificationLegPathLiveness> {
  const worktreesDir = resolveVerificationLegWorktreesRoot(path);
  const lookup = await lookupVerificationLegForPath({worktreesDir, path});
  if (lookup.status === "unreadable") return {blocked: true, record: null, unreadable: true};
  if (lookup.status === "absent") return {blocked: false, record: null, unreadable: false};
  return {blocked: isVerificationLegRecordLive(lookup.record), record: lookup.record, unreadable: false};
}

/**
 * The deleted-task cleanup's question: does this card still own a live verification leg under ANY
 * configured worktrees root? Synchronous by design — the container read is a bounded directory scan
 * and taskHasLiveWork's existing callers mix sync and async arms.
 */
export function verificationLegsLiveForTask(taskId: string, worktreesDirs: readonly string[]): boolean {
  return worktreesDirs.some((worktreesDir) => listLiveVerificationLegsForTask({worktreesDir, taskId}).length > 0);
}

/**
 * The operator-visible skip sentence. Names the card, the leg, and the recorded pid when evidence
 * exists; an unreadable record says so instead of inventing evidence.
 */
export function describeVerificationLegBlock(pass: string, path: string, liveness: VerificationLegPathLiveness): string {
  if (liveness.unreadable) {
    return `${pass}: skipping ${path} — verification-leg record unreadable (fail closed)`;
  }
  const record = liveness.record;
  const pid = typeof record?.childPid === "number" ? record.childPid : record?.enginePid;
  return `${pass}: skipping ${path} — live verification leg ${record?.legId ?? "(unknown)"} for task ${record?.taskId ?? "(unknown)"} (pid ${pid ?? "unknown"})`;
}