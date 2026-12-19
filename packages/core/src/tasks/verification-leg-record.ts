/*
FNXC:VerificationLeg 2026-12-18-19:33:
RUFU-1048 defect 1+2 share one missing object: the engine has no record that says "this card has a
verification process running right now, in this directory, under this pid". Without it a second leg of
one card races the first (the process-wide slot counts slots, never cards), and every reclaim pass
decides a checkout is disposable from task metadata and in-process session records alone, so a live
verification child can be left in a removed directory.

This module is the record. It deliberately copies the shape proven in worktree-path-reservation.ts
(small JSON record + hostname-scoped `process.kill(pid, 0)` probe, EPERM counts as alive) WITHOUT
reusing that module's exclusive claim: a 900-second leg holding a path claim would make acquisition
and archive wait 30 seconds and then fail. The leg is a READABLE RECORD, not a claim.

Hard rules encoded here:
- The record is a POINTER; the OS pid probe is the authority. A record whose pid is dead, foreign,
  or past VERIFICATION_LEG_MAX_AGE_MS never preserves a checkout.
- Unreadable/truncated JSON fails CLOSED for the removal path (a destructive decision made without
  evidence must refuse, matching preReleaseWorktreeLiveness's reservation arm), and fails OPEN for
  per-task enumeration (an unparseable file cannot be attributed to a task, so it must not hold one).
- Write and remove NEVER throw: a hostile filesystem may degrade the record, never break the
  verification run or the removal gate that consults it.
*/
import {createHash, randomUUID} from "node:crypto";
import {hostname as osHostname} from "node:os";
import {join, resolve} from "node:path";
import {mkdir, readFile, rename, unlink, writeFile} from "node:fs/promises";
import {readFileSync, readdirSync, realpathSync} from "node:fs";

/** Container directory name inside the configured worktrees root (sibling of `.fusion-worktree-locks`). */
export const VERIFICATION_LEG_DIRNAME = ".fusion-verification-legs";

/*
FNXC:VerificationLeg 2026-12-18-19:33:
Age bound so a record left by a DEAD HOST (or a killed engine whose pid space this host reused
differently) cannot preserve a checkout forever. It is deliberately far above the 1800 s verification
hard cap so a legitimately running leg is never aged out, and the age is exposed as DATA
(verificationLegRecordAgeMs), never as a verdict: only the pid probe decides liveness.
*/
export const VERIFICATION_LEG_MAX_AGE_MS = 3 * 60 * 60_000;

export interface VerificationLegRecord {
  taskId: string;
  legId: string;
  /** The verification child's pid once captured; absent until the spawn reports it. */
  childPid?: number;
  /** The engine process that wrote the record — the fallback liveness probe. */
  enginePid: number;
  hostname: string;
  cwd: string;
  lane: string;
  startedAt: string;
  token: string;
}

/** Outcome of reading a record: absent, unreadable (fail-closed), or a parsed record. */
export type VerificationLegLookup =
  | {status: "absent"}
  | {status: "unreadable"}
  | {status: "record"; record: VerificationLegRecord};

export type VerificationLegRecordWriteResult =
  | {ok: true}
  | {ok: false; reason: "path-outside-worktrees-root" | "write-failed"};

/** Canonicalize a leg path: resolve, then follow symlinks (/var → /private/var) best-effort. */
export function canonicalizeVerificationLegPath(path: string): string {
  const resolved = resolve(path);
  try { return realpathSync(resolved); } catch { return resolved; }
}

/** Container directory for a worktrees root. */
export function resolveVerificationLegContainerDir(worktreesDir: string): string {
  return join(resolve(worktreesDir), VERIFICATION_LEG_DIRNAME);
}

function recordFilePath(worktreesDir: string, canonicalPath: string): string {
  const key = createHash("sha256").update(canonicalPath).digest("hex");
  return join(resolveVerificationLegContainerDir(worktreesDir), `${key}.json`);
}

function isRecordFile(name: string): boolean {
  return name.endsWith(".json") && !name.startsWith(".");
}

function isValidRecord(value: unknown): value is VerificationLegRecord {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<VerificationLegRecord>;
  return typeof candidate.taskId === "string"
    && typeof candidate.legId === "string"
    && typeof candidate.enginePid === "number"
    && Number.isInteger(candidate.enginePid)
    && typeof candidate.hostname === "string"
    && typeof candidate.cwd === "string"
    && typeof candidate.lane === "string"
    && typeof candidate.startedAt === "string"
    /*
    FNXC:VerificationLeg 2026-12-18-23:09 (RUFU-1048 review A3):
    The start stamp must PARSE. A record whose startedAt cannot be parsed joins the unreadable
    class (fail closed at the removal gate, refuse at the claim seam, skipped by enumeration)
    instead of silently disabling the age bound — an unparseable stamp must never let a record
    live past VERIFICATION_LEG_MAX_AGE_MS.
    */
    && Number.isFinite(Date.parse(candidate.startedAt))
    && typeof candidate.token === "string"
    && (candidate.childPid === undefined || (typeof candidate.childPid === "number" && Number.isInteger(candidate.childPid)));
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Liveness verdict for one record. The OS pid probe is the authority: hostname must match this
 * host, the probed pid (childPid, falling back to enginePid) must exist, and the record must not
 * be past the age bound. A record from a foreign host is never live HERE — and never proof of
 * absence of a removal elsewhere either.
 */
export function isVerificationLegRecordLive(record: VerificationLegRecord, nowMs: number = Date.now()): boolean {
  if (record.hostname !== osHostname()) return false;
  const startedAtMs = Date.parse(record.startedAt);
  /*
  FNXC:VerificationLeg 2026-12-18-23:09 (RUFU-1048 review A3):
  Records reaching this probe have already passed isValidRecord (parseable startedAt), so this
  branch is defensive for direct callers only. An unparseable start stamp is treated as STALE —
  the age bound is never skipped by corruption, and the JSON seam classifies such records as
  unreadable before they can reach a destructive decision here.
  */
  if (!Number.isFinite(startedAtMs)) return false;
  if (nowMs - startedAtMs > VERIFICATION_LEG_MAX_AGE_MS) return false;
  return pidAlive(typeof record.childPid === "number" ? record.childPid : record.enginePid);
}

/** Age of a record as data (NaN when the start stamp is unparseable). Never a verdict. */
export function verificationLegRecordAgeMs(record: VerificationLegRecord, nowMs: number = Date.now()): number {
  const startedAtMs = Date.parse(record.startedAt);
  return Number.isFinite(startedAtMs) ? nowMs - startedAtMs : Number.NaN;
}

/**
 * Build a fresh record; the caller (the engine claim seam) owns identity fields. `overrides` lets
 * tests and takeover flows pin any field (childPid, hostname, startedAt, token) without
 * re-deriving identity.
 */
export function createVerificationLegRecord(input: {
  taskId: string;
  cwd: string;
  lane: string;
} & Partial<Omit<VerificationLegRecord, "taskId" | "cwd" | "lane">>): VerificationLegRecord {
  return {
    taskId: input.taskId,
    legId: input.legId ?? randomUUID(),
    childPid: input.childPid,
    enginePid: input.enginePid ?? process.pid,
    hostname: input.hostname ?? osHostname(),
    cwd: input.cwd,
    lane: input.lane,
    startedAt: input.startedAt ?? new Date().toISOString(),
    token: input.token ?? randomUUID(),
  };
}

/**
 * Read the record for one canonical path. ENOENT is "absent"; ANY other read/parse failure is
 * "unreadable" — the fail-closed state the removal gate refuses on. Never throws.
 */
export async function lookupVerificationLegForPath(options: {
  worktreesDir: string;
  path: string;
}): Promise<VerificationLegLookup> {
  const canonicalPath = canonicalizeVerificationLegPath(options.path);
  try {
    const raw = await readFile(recordFilePath(options.worktreesDir, canonicalPath), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isValidRecord(parsed) ? {status: "record", record: parsed} : {status: "unreadable"};
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    /*
    FNXC:VerificationLeg 2026-12-18-23:09 (RUFU-1048 review A2):
    ONLY ENOENT is "absent". A read that fails for any other reason — ENOMEM included — is
    "unreadable" (fail closed). Mapping a resource-exhaustion read failure onto "absent" would
    fail OPEN on the removal path, the exact hole the fail-closed doctrine exists to close.
    */
    if (code === "ENOENT") return {status: "absent"};
    return {status: "unreadable"};
  }
}

/** Enumerate every parseable record in a root's container. Unparseable files are skipped (unattributable). */
export function listVerificationLegRecords(worktreesDir: string): VerificationLegRecord[] {
  const container = resolveVerificationLegContainerDir(worktreesDir);
  let names: string[];
  try {
    names = readdirSync(container);
  } catch {
    return [];
  }
  const records: VerificationLegRecord[] = [];
  for (const name of names) {
    if (!isRecordFile(name)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(container, name), "utf8"));
      if (isValidRecord(parsed)) records.push(parsed);
    } catch {
      // Unparseable records are skipped here by design: an enumeration cannot attribute them to
      // a task, and the per-path lookup fails closed on them where a destructive decision awaits.
    }
  }
  return records;
}

/** Live leg records for one canonical path (0 or 1 entries; unreadable ⇒ one synthetic live marker is NOT produced here). */
export async function listLiveVerificationLegsForPath(options: {
  worktreesDir: string;
  path: string;
}): Promise<VerificationLegRecord[]> {
  const lookup = await lookupVerificationLegForPath(options);
  if (lookup.status !== "record") return [];
  return isVerificationLegRecordLive(lookup.record) ? [lookup.record] : [];
}

/** Live leg records for one task across a root's container (the deleted-task cleanup's question). */
export function listLiveVerificationLegsForTask(options: {
  worktreesDir: string;
  taskId: string;
}): VerificationLegRecord[] {
  return listVerificationLegRecords(options.worktreesDir)
    .filter((record) => record.taskId === options.taskId)
    .filter((record) => isVerificationLegRecordLive(record));
}

/**
 * Write (or replace) the record for one canonical path. Refuses a path outside the configured
 * worktrees root and never throws — a failed write degrades to "no record", which the claim seam
 * covers with its in-process authority.
 */
export async function writeVerificationLegRecord(options: {
  worktreesDir: string;
  path: string;
  record: VerificationLegRecord;
}): Promise<VerificationLegRecordWriteResult> {
  const canonicalPath = canonicalizeVerificationLegPath(options.path);
  const root = resolve(options.worktreesDir);
  if (!canonicalPath.startsWith(`${root}/`)) {
    return {ok: false, reason: "path-outside-worktrees-root"};
  }
  const statePath = recordFilePath(options.worktreesDir, canonicalPath);
  const temp = join(resolveVerificationLegContainerDir(options.worktreesDir), `.record-${process.pid}-${randomUUID()}.tmp`);
  try {
    await mkdir(resolveVerificationLegContainerDir(options.worktreesDir), {recursive: true});
    await writeFile(temp, JSON.stringify(options.record), "utf8");
    await rename(temp, statePath);
    return {ok: true};
  } catch {
    await unlink(temp).catch(() => undefined);
    return {ok: false, reason: "write-failed"};
  }
}

/**
 * Remove the record for one canonical path, optionally only when the token still matches (a
 * takeover replaced the record; the old owner must not delete the successor). Best-effort: never
 * throws, so a removal gate may call it on its success path unconditionally.
 */
export async function removeVerificationLegRecord(options: {
  worktreesDir: string;
  path: string;
  token?: string;
}): Promise<void> {
  try {
    const canonicalPath = canonicalizeVerificationLegPath(options.path);
    const statePath = recordFilePath(options.worktreesDir, canonicalPath);
    if (options.token !== undefined) {
      let current: VerificationLegRecord | null = null;
      try {
        const parsed: unknown = JSON.parse(await readFile(statePath, "utf8"));
        if (isValidRecord(parsed)) current = parsed;
      } catch { /* unreadable or absent: nothing to gate on */ }
      if (current && current.token !== options.token) return;
    }
    await unlink(statePath);
  } catch {
    // Best-effort by contract: a stale record ages out via VERIFICATION_LEG_MAX_AGE_MS at worst.
  }
}