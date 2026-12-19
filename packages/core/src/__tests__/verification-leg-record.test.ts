/*
FNXC:VerificationLeg 2026-12-18-19:33:
RUFU-1048 Step 1 acceptance for the durable verification-leg record: liveness is the OS pid probe
(a live pid, a dead pid, a foreign hostname), unreadable state fails closed for the removal path,
path identity canonicalizes through symlinks, writes refuse paths outside the worktrees root, and
the removal-facing helpers never throw at a hostile filesystem.
*/
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {execFileSync} from "node:child_process";
import {mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {
  VERIFICATION_LEG_DIRNAME,
  VERIFICATION_LEG_MAX_AGE_MS,
  canonicalizeVerificationLegPath,
  createVerificationLegRecord,
  isVerificationLegRecordLive,
  listLiveVerificationLegsForPath,
  listLiveVerificationLegsForTask,
  listVerificationLegRecords,
  lookupVerificationLegForPath,
  removeVerificationLegRecord,
  verificationLegRecordAgeMs,
  writeVerificationLegRecord,
  type VerificationLegRecord,
} from "../tasks/verification-leg-record.js";

const tempRoots: string[] = [];

function makeTempRoot(): {root: string; worktreesDir: string} {
  const root = mkdtempSync(join(tmpdir(), "rufu-1048-leg-"));
  tempRoots.push(root);
  const worktreesDir = join(root, ".worktrees");
  mkdirSync(worktreesDir, {recursive: true});
  return {root, worktreesDir};
}

function makeRecord(overrides: Partial<VerificationLegRecord> = {}): VerificationLegRecord {
  return createVerificationLegRecord({
    taskId: "RUFU-1048",
    cwd: "/somewhere/worktree",
    lane: "deterministic",
    ...overrides,
  });
}

/** A real, definitely-alive pid: this test process. */
const ALIVE_PID = process.pid;
/** A pid that cannot be alive: allocated-then-reaped children exhaust nothing here; use a very large pid. */
const DEAD_PID = 2 ** 30 - 1;

beforeEach(() => {
  // Each test builds its own root; nothing global to reset.
});

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()!;
    try { rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ }
  }
});

describe("isVerificationLegRecordLive", () => {
  it("treats a live pid on this hostname as live", () => {
    const record = makeRecord({enginePid: ALIVE_PID});
    expect(isVerificationLegRecordLive(record)).toBe(true);
  });

  it("prefers childPid over enginePid for the probe", () => {
    // enginePid is dead but the recorded child is alive: the leg IS live.
    const record = makeRecord({enginePid: DEAD_PID, childPid: ALIVE_PID});
    expect(isVerificationLegRecordLive(record)).toBe(true);
    // The mirror: a dead childPid with a live engine means the engine wrote but the child died —
    // the fallback probe (childPid present) reports dead, which is the takeover signal.
    const deadChild = makeRecord({enginePid: ALIVE_PID, childPid: DEAD_PID});
    expect(isVerificationLegRecordLive(deadChild)).toBe(false);
  });

  it("reports a dead pid as dead", () => {
    expect(isVerificationLegRecordLive(makeRecord({enginePid: DEAD_PID}))).toBe(false);
  });

  it("never treats a foreign hostname as live here", () => {
    const record = makeRecord({enginePid: ALIVE_PID, hostname: "some-other-host"});
    expect(isVerificationLegRecordLive(record)).toBe(false);
  });

  it("ages out a record past the hard bound even when its pid is alive", () => {
    const record = makeRecord({enginePid: ALIVE_PID});
    const future = Date.now() + VERIFICATION_LEG_MAX_AGE_MS + 1_000;
    expect(isVerificationLegRecordLive(record, future)).toBe(false);
    expect(isVerificationLegRecordLive(record)).toBe(true);
  });

  it("exposes the age as data, never as a verdict", () => {
    const record = makeRecord({enginePid: ALIVE_PID, startedAt: new Date(Date.now() - 5_000).toISOString()});
    const age = verificationLegRecordAgeMs(record, Date.now());
    expect(age).toBeGreaterThanOrEqual(4_000);
    expect(age).toBeLessThanOrEqual(10_000);
  });

  it("treats an unparseable startedAt as stale for direct callers (review A3)", () => {
    // Records from the JSON seam never reach this probe with a bad stamp (isValidRecord rejects
    // them as unreadable); a hand-built record must not skip the age bound either.
    const record = makeRecord({enginePid: ALIVE_PID, startedAt: "not-a-date"});
    expect(isVerificationLegRecordLive(record)).toBe(false);
  });
});

describe("write/read round trip", () => {
  it("writes under the dedicated container and reads the record back", async () => {
    const {worktreesDir} = makeTempRoot();
    const cwd = join(worktreesDir, "rufu-1048-card");
    mkdirSync(cwd, {recursive: true});
    const record = makeRecord({cwd, enginePid: ALIVE_PID});
    const written = await writeVerificationLegRecord({worktreesDir, path: cwd, record});
    expect(written).toEqual({ok: true});
    const lookup = await lookupVerificationLegForPath({worktreesDir, path: cwd});
    expect(lookup.status).toBe("record");
    if (lookup.status === "record") {
      expect(lookup.record.taskId).toBe(record.taskId);
      expect(lookup.record.token).toBe(record.token);
    }
  });

  it("reports absent for a path with no record", async () => {
    const {worktreesDir} = makeTempRoot();
    expect(await lookupVerificationLegForPath({worktreesDir, path: join(worktreesDir, "never-ran")})).toEqual({status: "absent"});
  });

  it("treats unreadable or truncated JSON as unreadable (fail closed for the removal path)", async () => {
    const {worktreesDir} = makeTempRoot();
    const cwd = join(worktreesDir, "corrupt-card");
    mkdirSync(cwd, {recursive: true});
    const canonical = canonicalizeVerificationLegPath(cwd);
    const {createHash} = await import("node:crypto");
    const key = createHash("sha256").update(canonical).digest("hex");
    const container = join(worktreesDir, VERIFICATION_LEG_DIRNAME);
    mkdirSync(container, {recursive: true});
    writeFileSync(join(container, `${key}.json`), "{ truncated json,,,");
    expect(await lookupVerificationLegForPath({worktreesDir, path: cwd})).toEqual({status: "unreadable"});
    // A valid JSON document that is not a record is unreadable too, not "absent".
    writeFileSync(join(container, `${key}.json`), JSON.stringify({hello: "world"}));
    expect((await lookupVerificationLegForPath({worktreesDir, path: cwd})).status).toBe("unreadable");
  });

  it("treats a non-ENOENT read failure as unreadable, never absent (review A2)", async () => {
    const {worktreesDir} = makeTempRoot();
    // Block the container directory with a regular file: the record read fails with ENOTDIR, the
    // same non-ENOENT class as ENOMEM. It must read as unreadable (fail closed), never absent.
    writeFileSync(join(worktreesDir, VERIFICATION_LEG_DIRNAME), "not a directory");
    const cwd = join(worktreesDir, "card");
    mkdirSync(cwd, {recursive: true});
    expect(await lookupVerificationLegForPath({worktreesDir, path: cwd})).toEqual({status: "unreadable"});
  });

  it("rejects a record with an unparseable startedAt as unreadable (review A3)", async () => {
    const {worktreesDir} = makeTempRoot();
    const cwd = join(worktreesDir, "bad-stamp-card");
    mkdirSync(cwd, {recursive: true});
    // The write seam stores records as-is; the READ seam is the validator.
    const record = makeRecord({cwd, enginePid: ALIVE_PID, startedAt: "not-a-date"});
    await writeVerificationLegRecord({worktreesDir, path: cwd, record});
    // Fail closed at the removal gate and at the claim seam: unreadable, never absent.
    expect((await lookupVerificationLegForPath({worktreesDir, path: cwd})).status).toBe("unreadable");
    // Enumeration skips it (unattributable), so it cannot hold a per-task claim either.
    expect(listVerificationLegRecords(worktreesDir)).toHaveLength(0);
    expect(listLiveVerificationLegsForTask({worktreesDir, taskId: "RUFU-1048"})).toHaveLength(0);
  });

  it("skips unparseable files in per-task enumeration (unattributable) but keeps valid records", async () => {
    const {worktreesDir} = makeTempRoot();
    const cwd = join(worktreesDir, "enumerated-card");
    mkdirSync(cwd, {recursive: true});
    await writeVerificationLegRecord({
      worktreesDir,
      path: cwd,
      record: makeRecord({cwd, enginePid: ALIVE_PID, taskId: "RUFU-1048"}),
    });
    // Corrupt a DIFFERENT record file so the enumeration has to skip something.
    const otherCwd = join(worktreesDir, "other-card");
    mkdirSync(otherCwd, {recursive: true});
    await writeVerificationLegRecord({worktreesDir, path: otherCwd, record: makeRecord({cwd: otherCwd, enginePid: ALIVE_PID, taskId: "RUFU-9999"})});
    const container = join(worktreesDir, VERIFICATION_LEG_DIRNAME);
    /*
    FNXC:VerificationLeg 2026-12-18-23:35 (RUFU-1048 review remediation):
    Corrupt the OTHER card's record by its hashed path, never by readdir order; directory order is
    not a fixture contract and could destroy the record the assertion still expects to be live.
    */
    const {createHash} = await import("node:crypto");
    const otherKey = createHash("sha256").update(canonicalizeVerificationLegPath(otherCwd)).digest("hex");
    writeFileSync(join(container, `${otherKey}.json`), "not json");
    expect(listVerificationLegRecords(worktreesDir)).toHaveLength(1);
    expect(listLiveVerificationLegsForTask({worktreesDir, taskId: "RUFU-1048"})).toHaveLength(1);
    expect(listLiveVerificationLegsForTask({worktreesDir, taskId: "RUFU-9999"})).toHaveLength(0);
  });
});

describe("path identity", () => {
  it("canonicalizes through symlinks so a /var-style host cannot hide a live leg", async () => {
    const {root, worktreesDir} = makeTempRoot();
    const realCard = join(worktreesDir, "real-card");
    mkdirSync(realCard, {recursive: true});
    const linkCard = join(root, "linked-card");
    try {
      symlinkSync(realCard, linkCard, "dir");
    } catch {
      return; // Symlink creation unavailable on this host; identity test is inapplicable.
    }
    await writeVerificationLegRecord({
      worktreesDir,
      path: realCard,
      record: makeRecord({cwd: realCard, enginePid: ALIVE_PID}),
    });
    // Looking up through the symlink resolves to the same record.
    const viaLink = await listLiveVerificationLegsForPath({worktreesDir, path: linkCard});
    expect(viaLink).toHaveLength(1);
    expect(canonicalizeVerificationLegPath(linkCard)).toBe(canonicalizeVerificationLegPath(realCard));
  });

  it("refuses a write for a path outside the worktrees root", async () => {
    const {root} = makeTempRoot();
    const outside = join(root, "elsewhere");
    mkdirSync(outside, {recursive: true});
    const result = await writeVerificationLegRecord({
      worktreesDir: join(root, ".worktrees"),
      path: outside,
      record: makeRecord({cwd: outside}),
    });
    expect(result).toEqual({ok: false, reason: "path-outside-worktrees-root"});
  });
});

describe("removal-path hostility", () => {
  it("removeVerificationLegRecord never throws on an unreadable container or missing path", async () => {
    const {root} = makeTempRoot();
    // No container exists at all.
    await expect(removeVerificationLegRecord({
      worktreesDir: join(root, ".worktrees"),
      path: join(root, ".worktrees", "gone"),
    })).resolves.toBeUndefined();
    // The token guard: a replaced record is not deleted by the old owner.
    const {worktreesDir} = makeTempRoot();
    const cwd = join(worktreesDir, "guarded-card");
    mkdirSync(cwd, {recursive: true});
    const first = makeRecord({cwd, enginePid: ALIVE_PID});
    await writeVerificationLegRecord({worktreesDir, path: cwd, record: first});
    const successor = makeRecord({cwd, enginePid: ALIVE_PID});
    await writeVerificationLegRecord({worktreesDir, path: cwd, record: successor});
    await removeVerificationLegRecord({worktreesDir, path: cwd, token: first.token});
    const after = await lookupVerificationLegForPath({worktreesDir, path: cwd});
    expect(after.status).toBe("record");
    if (after.status === "record") expect(after.record.token).toBe(successor.token);
    // The successor's own removal lands.
    await removeVerificationLegRecord({worktreesDir, path: cwd, token: successor.token});
    expect((await lookupVerificationLegForPath({worktreesDir, path: cwd})).status).toBe("absent");
  });

  it("writeVerificationLegRecord never throws when the container cannot be created", async () => {
    const {root, worktreesDir} = makeTempRoot();
    // Block the container with a regular file so mkdir fails.
    writeFileSync(join(root, "blocker"), "x");
    rmSync(worktreesDir, {recursive: true, force: true});
    writeFileSync(worktreesDir, "not a directory");
    const cwd = join(worktreesDir, "card");
    const result = await writeVerificationLegRecord({worktreesDir, path: cwd, record: makeRecord({cwd})});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("write-failed");
  });
});