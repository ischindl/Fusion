/*
FNXC:VerificationLeg 2026-12-18-19:44:
RUFU-1048's single authority. One card has at most one live verification leg at a time: a second
overlapping attempt is REFUSED with a named reason before any spawn, while a legitimate sequential
leg (test then build) always runs. The durable record written here (see @fusion/core
verification-leg-record) is what the removal and reclaim passes read in Step 3/4 — the claim and the
fence are the same data.

Hard rules encoded here:
- The per-card claim is in-process FIRST and keyed by taskId; the process-wide slot (withVerificationSlot)
  stays exactly where it is and counts slots, never cards. Two policies live in two places on purpose.
- The claim is PER CARD, not per path: after the in-process map, the durable container scan refuses a
  live record of the SAME card at ANY path inside the worktrees root, so two engine processes cannot
  run two legs of one card in two different checkouts (review B2). The durable record is the only
  cross-process authority; the in-process map is process-local by construction.
- A caller with no taskId (mission verification, future cardless callers) is unaffected: no claim, no
  record, the process-wide slot still applies.
- A captured child pid upgrades the record; a MISSING pid never reads as "not live" — the in-process
  claim (enginePid is this live process) remains the authority in that case.
- A stale claim (dead pid, foreign hostname, past the age bound) is taken over and the takeover is
  recorded; a sequential claim after release always succeeds.
- The refusal is produced BEFORE any spawn and is a structured notice, never a thrown test failure.
*/
import {dirname} from "node:path";
import {
  canonicalizeVerificationLegPath,
  createVerificationLegRecord,
  isVerificationLegRecordLive,
  lookupVerificationLegForPath,
  listLiveVerificationLegsForTask,
  removeVerificationLegRecord,
  verificationLegRecordAgeMs,
  writeVerificationLegRecord,
  type VerificationLegRecord,
} from "@fusion/core";
import {
  emitVerificationLegRefusalAudit,
  isVerificationLegRefusal,
  makeVerificationLegRefusal,
  type VerificationLegRefusal,
  type VerificationLegRefusalNotice,
} from "./verification-leg-refusal.js";
import type {RunAuditSinkHost} from "../util/emit-bounded-run-audit.js";

export interface VerificationLegLogger {
  log?: (message: string, ...args: unknown[]) => void;
  debug?: (message: string, ...args: unknown[]) => void;
  warn?: (message: string, ...args: unknown[]) => void;
}

export interface VerificationLegClaimInput {
  /** The card whose leg is being claimed. Absent ⇒ no claim at all (cardless callers unaffected). */
  taskId?: string;
  /** The worktree path the leg runs in — the claim key and the record's path identity. */
  path: string;
  /** Lane tag for the record and refusal metadata (e.g. "deterministic", "tool", "merger"). */
  lane: string;
  /** Optional explicit worktrees root for the record container; defaults to the path's parent. */
  worktreesDir?: string;
  auditHost?: RunAuditSinkHost;
  log?: VerificationLegLogger;
}

/** Hands the spawned child's real pid to the claim once the backend reports it. */
export type NoteChildPid = (pid: number) => void;

/*
FNXC:VerificationLeg 2026-12-18-19:44:
In-process single-flight, keyed by taskId. The map is the authority while a leg runs even when no pid
has been captured yet (enginePid is this process, so the record probes live); the durable record extends
the same authority to other processes.
*/
const activeLegClaims = new Map<string, VerificationLegRecord>();

/** Test/diagnostic hook: drop every in-process claim. Never call from production lanes. */
export function resetVerificationLegClaimsForTests(): void {
  activeLegClaims.clear();
}

function resolveLegWorktreesDir(input: VerificationLegClaimInput): string {
  if (input.worktreesDir) return input.worktreesDir;
  // A task worktree is a direct child of the configured worktrees root
  // (resolveTaskWorktreePath joins the worktree name under it), so the parent of the claim path IS
  // the container's root — the same derivation every reclaim pass uses, with no settings plumbing.
  return dirname(canonicalizeVerificationLegPath(input.path));
}

function refusalNotice(input: VerificationLegClaimInput, record: VerificationLegRecord | null, unreadable: boolean): VerificationLegRefusalNotice {
  return {
    taskId: input.taskId ?? "",
    lane: input.lane,
    refusalCode: unreadable ? "verification-leg-record-unreadable" : "verification-leg-already-live",
    priorLegId: record?.legId,
    priorLane: record?.lane,
    priorLegAgeMs: record ? verificationLegRecordAgeMs(record) : undefined,
    priorChildPid: record?.childPid,
  };
}

/**
 * Claim one card's verification leg, run `fn` with the pid-capture hook, then release the claim and
 * the durable record in one `finally`.
 *
 * Returns `fn`'s result, or a branded `VerificationLegRefusal` when a live leg already holds the
 * card — the refusal is produced BEFORE any spawn. A cardless call (no taskId) never claims and
 * always runs `fn`.
 */
export async function withVerificationLeg<T>(
  input: VerificationLegClaimInput,
  fn: (noteChildPid: NoteChildPid) => Promise<T>,
): Promise<T | VerificationLegRefusal> {
  if (!input.taskId) {
    // Cardless caller: no per-card claim exists to make; the process-wide slot still applies.
    return await fn(() => undefined);
  }
  const taskId = input.taskId;
  const worktreesDir = resolveLegWorktreesDir(input);

  // ── 1. In-process claim first: same-process single-flight needs no filesystem read. ──
  const existing = activeLegClaims.get(taskId);
  if (existing && isVerificationLegRecordLive(existing)) {
    const refusal = makeVerificationLegRefusal(refusalNotice(input, existing, false));
    emitVerificationLegRefusalAudit(input.auditHost, refusal.notice);
    return refusal;
  }
  if (existing) {
    // Stale in-process claim (dead pid / foreign host / aged out): take over, and say so.
    input.log?.log?.(`[verification-leg] ${taskId}: took over stale in-process leg ${existing.legId} (dead pid, foreign hostname, or past the age bound)`);
    activeLegClaims.delete(taskId);
  }

  // ── 2. Durable record: cross-process single-flight. ──
  const lookup = await lookupVerificationLegForPath({worktreesDir, path: input.path});
  if (lookup.status === "unreadable") {
    // Fail closed: a record that cannot be parsed cannot prove its own death. The removal gate
    // refuses on the same state; an operator clears the container file.
    const refusal = makeVerificationLegRefusal(refusalNotice(input, null, true));
    emitVerificationLegRefusalAudit(input.auditHost, refusal.notice);
    return refusal;
  }
  if (lookup.status === "record" && isVerificationLegRecordLive(lookup.record)) {
    const refusal = makeVerificationLegRefusal(refusalNotice(input, lookup.record, false));
    emitVerificationLegRefusalAudit(input.auditHost, refusal.notice);
    return refusal;
  }

  // ── 2b. Per-card across the container: the durable record is the only CROSS-PROCESS authority and
  // the in-process map above is process-local. A live leg of the SAME card at a DIFFERENT path (a
  // second engine process, or a workspace multi-repo card verified in another checkout) refuses too —
  // the predicate is one live leg per card within the worktrees root, not per path (review B2). Any
  // record found here is necessarily at another path: a live same-path record was refused in step 2.
  const liveForTask = listLiveVerificationLegsForTask({worktreesDir, taskId});
  if (liveForTask.length > 0) {
    const refusal = makeVerificationLegRefusal(refusalNotice(input, liveForTask[0], false));
    emitVerificationLegRefusalAudit(input.auditHost, refusal.notice);
    return refusal;
  }

  if (lookup.status === "record") {
    // Stale durable record (dead pid, foreign host, aged out): take over and record it. Logged only
    // now, once the claim is actually proceeding — a per-task refusal above never prints a takeover.
    input.log?.log?.(`[verification-leg] ${taskId}: took over stale durable leg record ${lookup.record.legId} (dead pid, foreign hostname, or past the age bound)`);
  }

  // ── 3. Claim: fresh record, in-process entry, durable write (best-effort). ──
  const record = createVerificationLegRecord({taskId, cwd: input.path, lane: input.lane});
  activeLegClaims.set(taskId, record);
  await writeVerificationLegRecord({worktreesDir, path: input.path, record});

  const noteChildPid: NoteChildPid = (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 0) return;
    // Upgrade the claim in place: the in-process entry is the authority, and the durable record
    // gains the child pid so a removal pass can probe the ACTUAL process, not just the engine.
    const current = activeLegClaims.get(taskId);
    if (!current || current.legId !== record.legId) return; // a takeover replaced us; stay out.
    const updated: VerificationLegRecord = {...current, childPid: pid};
    activeLegClaims.set(taskId, updated);
    void writeVerificationLegRecord({worktreesDir, path: input.path, record: updated});
  };

  try {
    return await fn(noteChildPid);
  } finally {
    // Release the claim and the record in one finally. The token guard means a successor that
    // already took over keeps its own record; we only remove our own.
    const current = activeLegClaims.get(taskId);
    if (current && current.legId === record.legId) activeLegClaims.delete(taskId);
    await removeVerificationLegRecord({worktreesDir, path: input.path, token: record.token});
  }
}

/** Re-exported so lanes can branch on a withVerificationLeg outcome without a second import. */
export {isVerificationLegRefusal};

/*
FNXC:VerificationLeg 2026-12-18-21:20 (RUFU-1048 Step 3):
The worktrees root a removal gate measures. A task worktree is a direct child of the configured
worktrees root, so the canonicalized parent of the removal target IS the container's root — the same
derivation the claim uses, giving the removal gate and the claim one path identity with no settings
plumbing.
*/
export function resolveVerificationLegRootForPath(path: string): string {
  return dirname(canonicalizeVerificationLegPath(path));
}

function pidAliveSync(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const DEFAULT_TERMINATE_GRACE_MS = 500;

/**
 * Terminate a recorded leg's child process tree before a forced-over removal deletes its checkout.
 * Only the RECORDED CHILD pid is ever signalled — never enginePid (the engine itself must survive a
 * reclaim). Verification children are spawned detached (their own process group), so the pid doubles
 * as the group id and the SIGTERM/SIGKILL ladder reaches the whole tree, mirroring the process
 * supervisor's group-kill semantics for children this process did not spawn. Best-effort by
 * contract: a missing (ESRCH) or un-signallable (EPERM) pid is reported, never thrown.
 */
export async function terminateVerificationLegProcessTree(
  record: Pick<VerificationLegRecord, "childPid">,
  options: {graceMs?: number} = {},
): Promise<{terminated: boolean; signalOutcome: "no-pid" | "signalled" | "already-dead" | "un-signallable"}> {
  const pid = typeof record.childPid === "number" ? record.childPid : undefined;
  if (typeof pid !== "number" || pid <= 0) return {terminated: false, signalOutcome: "no-pid"};
  if (!pidAliveSync(pid)) return {terminated: false, signalOutcome: "already-dead"};
  const graceMs = options.graceMs ?? DEFAULT_TERMINATE_GRACE_MS;
  try {
    process.kill(pid, "SIGTERM");
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return {terminated: false, signalOutcome: "already-dead"};
    return {terminated: false, signalOutcome: "un-signallable"};
  }
  // Bounded wait for the group to exit; no unbounded polling, no real-time dependency beyond the grace.
  const deadline = Date.now() + graceMs;
  while (pidAliveSync(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (pidAliveSync(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* raced with exit */ }
  }
  return {terminated: true, signalOutcome: "signalled"};
}
