/*
FNXC:VerificationLeg 2026-12-18-19:44:
RUFU-1048 Step 2 unit coverage for the claim seam (withVerificationLeg): single-flight per card,
takeover of stale claims (dead pid, foreign hostname, past the age bound) with a recorded takeover,
unreadable-record refusal, pid capture upgrading the record, release removing the record, and the
cardless caller staying unaffected.
*/
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {mkdtempSync, mkdirSync, rmSync} from "node:fs";
import {writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {hostname} from "node:os";
import {
  VERIFICATION_LEG_DIRNAME,
  VERIFICATION_LEG_MAX_AGE_MS,
  canonicalizeVerificationLegPath,
} from "@fusion/core";

const tempRoots: string[] = [];

function makeTempWorktree(name: string): {root: string; worktreesDir: string; worktreePath: string} {
  const root = mkdtempSync(join(tmpdir(), "rufu-1048-leg-unit-"));
  tempRoots.push(root);
  const worktreesDir = join(root, ".worktrees");
  const worktreePath = join(worktreesDir, name);
  mkdirSync(worktreePath, {recursive: true});
  return {root, worktreesDir, worktreePath};
}

/** Write a raw record file directly into the container (for stale/hostile record fixtures). */
async function seedRecord(worktreesDir: string, worktreePath: string, record: unknown): Promise<void> {
  const canonical = canonicalizeVerificationLegPath(worktreePath);
  const key = createHash("sha256").update(canonical).digest("hex");
  const container = join(worktreesDir, VERIFICATION_LEG_DIRNAME);
  mkdirSync(container, {recursive: true});
  await writeFile(join(container, `${key}.json`), typeof record === "string" ? record : JSON.stringify(record));
}

const DEAD_PID = 2 ** 30 - 1;

beforeEach(async () => {
  const {resetVerificationLegClaimsForTests} = await import("../verification-leg.js");
  resetVerificationLegClaimsForTests();
});

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()!;
    try { rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ }
  }
});

describe("withVerificationLeg — claim basics", () => {
  it("runs a sequential leg and releases the record afterwards", async () => {
    const {withVerificationLeg} = await import("../verification-leg.js");
    const {lookupVerificationLegForPath} = await import("@fusion/core");
    const {worktreesDir, worktreePath} = makeTempWorktree("card-a");

    const first = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "deterministic"}, async () => "first");
    expect(first).toBe("first");
    // Released: the record is gone after the leg settles.
    expect(await lookupVerificationLegForPath({worktreesDir, path: worktreePath})).toEqual({status: "absent"});

    // A sequential claim after release always succeeds (the test/build pair).
    const second = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "deterministic"}, async () => "second");
    expect(second).toBe("second");
  });

  it("refuses an overlapping leg of the same card and never runs its body", async () => {
    const {withVerificationLeg, resetVerificationLegClaimsForTests} = await import("../verification-leg.js");
    const {isVerificationLegRefusal} = await import("../verification-leg-refusal.js");
    resetVerificationLegClaimsForTests();
    const {worktreePath} = makeTempWorktree("card-a");

    let firstBodyRan = false;
    let secondBodyRan = false;
    const first = withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "deterministic"}, async () => {
      firstBodyRan = true;
      // Hold the leg open long enough for the overlap.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return "first";
    });
    // Let the first claim land before the second attempt.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool"}, async () => {
      secondBodyRan = true;
      return "second";
    });

    expect(firstBodyRan).toBe(true);
    expect(secondBodyRan).toBe(false);
    expect(isVerificationLegRefusal(second)).toBe(true);
    if (isVerificationLegRefusal(second)) {
      expect(second.notice.refusalCode).toBe("verification-leg-already-live");
      expect(second.notice.taskId).toBe("RUFU-1048");
    }
    await first;
  });

  it("admits two different cards claiming concurrently", async () => {
    const {withVerificationLeg, resetVerificationLegClaimsForTests} = await import("../verification-leg.js");
    resetVerificationLegClaimsForTests();
    const {worktreePath: pathA} = makeTempWorktree("card-a");
    const {worktreePath: pathB} = makeTempWorktree("card-b");

    const run = (taskId: string, path: string) => withVerificationLeg({taskId, path, lane: "tool"}, async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return `${taskId}-done`;
    });
    const [a, b] = await Promise.all([run("CARD-A", pathA), run("CARD-B", pathB)]);
    expect(a).toBe("CARD-A-done");
    expect(b).toBe("CARD-B-done");
  });

  it("leaves a cardless caller (no taskId) unaffected: no claim, no record", async () => {
    const {withVerificationLeg} = await import("../verification-leg.js");
    const {lookupVerificationLegForPath} = await import("@fusion/core");
    const {worktreesDir, worktreePath} = makeTempWorktree("cardless");

    let ran = false;
    const result = await withVerificationLeg({path: worktreePath, lane: "mission"}, async () => {
      ran = true;
      return "ok";
    });
    expect(ran).toBe(true);
    expect(result).toBe("ok");
    expect(await lookupVerificationLegForPath({worktreesDir, path: worktreePath})).toEqual({status: "absent"});
  });

  it("captures the child pid into the record via noteChildPid", async () => {
    const {withVerificationLeg} = await import("../verification-leg.js");
    const {lookupVerificationLegForPath} = await import("@fusion/core");
    const {worktreesDir, worktreePath} = makeTempWorktree("card-pid");

    await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool"}, async (noteChildPid) => {
      noteChildPid(process.pid); // a real, alive pid (this test process).
      // The durable upgrade write is fire-and-forget by contract (the in-process claim is the
      // authority meanwhile); give the bounded write a settle window before reading it back.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const lookup = await lookupVerificationLegForPath({worktreesDir, path: worktreePath});
      expect(lookup.status).toBe("record");
      if (lookup.status === "record") expect(lookup.record.childPid).toBe(process.pid);
      return "done";
    });
  });
});

describe("withVerificationLeg — per-card claim across the container (review B2)", () => {
  it("refuses a live leg of the SAME card at a DIFFERENT path (the second-engine-process shape)", async () => {
    const {withVerificationLeg, resetVerificationLegClaimsForTests} = await import("../verification-leg.js");
    const {isVerificationLegRefusal} = await import("../verification-leg-refusal.js");
    resetVerificationLegClaimsForTests();
    const {worktreesDir, worktreePath} = makeTempWorktree("card-a");
    const otherPath = join(worktreesDir, "card-b");
    mkdirSync(otherPath, {recursive: true});
    // A live durable record of the same card at another path: the shape a SECOND engine process
    // leaves when it verifies the same card in another checkout (workspace multi-repo or a
    // parallel session). The in-process map cannot see it; the container scan must.
    await seedRecord(worktreesDir, otherPath, {
      taskId: "RUFU-1048",
      legId: "other-process-leg",
      enginePid: process.pid, // alive on this host.
      hostname: hostname(),
      cwd: otherPath,
      lane: "merger",
      startedAt: new Date().toISOString(),
      token: "other-process-token",
    });

    let bodyRan = false;
    const result = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool"}, async () => {
      bodyRan = true;
      return "ran";
    });
    expect(bodyRan).toBe(false);
    expect(isVerificationLegRefusal(result)).toBe(true);
    if (isVerificationLegRefusal(result)) {
      expect(result.notice.refusalCode).toBe("verification-leg-already-live");
      expect(result.notice.priorLegId).toBe("other-process-leg");
      expect(result.notice.priorLane).toBe("merger");
    }
  });

  it("admits the claim when the only other live record belongs to a DIFFERENT card", async () => {
    const {withVerificationLeg, resetVerificationLegClaimsForTests} = await import("../verification-leg.js");
    resetVerificationLegClaimsForTests();
    const {worktreesDir, worktreePath} = makeTempWorktree("card-a");
    const otherPath = join(worktreesDir, "card-b");
    mkdirSync(otherPath, {recursive: true});
    await seedRecord(worktreesDir, otherPath, {
      taskId: "OTHER-CARD",
      legId: "other-card-leg",
      enginePid: process.pid,
      hostname: hostname(),
      cwd: otherPath,
      lane: "merger",
      startedAt: new Date().toISOString(),
      token: "other-card-token",
    });

    const result = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool"}, async () => "ran");
    expect(result).toBe("ran");
  });

  it("takes over a stale record of the same card at a different path instead of refusing", async () => {
    const {withVerificationLeg, resetVerificationLegClaimsForTests} = await import("../verification-leg.js");
    resetVerificationLegClaimsForTests();
    const {worktreesDir, worktreePath} = makeTempWorktree("card-a");
    const otherPath = join(worktreesDir, "card-b");
    mkdirSync(otherPath, {recursive: true});
    await seedRecord(worktreesDir, otherPath, {
      taskId: "RUFU-1048",
      legId: "stale-other-path-leg",
      enginePid: DEAD_PID,
      childPid: DEAD_PID,
      hostname: hostname(),
      cwd: otherPath,
      lane: "merger",
      startedAt: new Date().toISOString(),
      token: "stale-other-path-token",
    });

    const result = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool"}, async () => "ran");
    expect(result).toBe("ran");
  });
});

describe("withVerificationLeg — takeover of stale records", () => {
  it("takes over a dead-pid record and records the takeover", async () => {
    const {withVerificationLeg} = await import("../verification-leg.js");
    const {worktreesDir, worktreePath} = makeTempWorktree("card-stale");
    await seedRecord(worktreesDir, worktreePath, {
      taskId: "RUFU-1048",
      legId: "stale-leg",
      childPid: DEAD_PID,
      enginePid: DEAD_PID,
      hostname: hostname(),
      cwd: worktreePath,
      lane: "tool",
      startedAt: new Date().toISOString(),
      token: "stale-token",
    });

    const log = {log: vi.fn()};
    const result = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool", log}, async () => "ran");
    expect(result).toBe("ran");
    expect(log.log).toHaveBeenCalledWith(expect.stringContaining("took over stale durable leg record stale-leg"));
  });

  it("takes over a foreign-hostname record (never live here)", async () => {
    const {withVerificationLeg} = await import("../verification-leg.js");
    const {worktreesDir, worktreePath} = makeTempWorktree("card-foreign");
    await seedRecord(worktreesDir, worktreePath, {
      taskId: "RUFU-1048",
      legId: "foreign-leg",
      enginePid: process.pid,
      hostname: "some-other-host",
      cwd: worktreePath,
      lane: "tool",
      startedAt: new Date().toISOString(),
      token: "foreign-token",
    });
    const result = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool"}, async () => "ran");
    expect(result).toBe("ran");
  });

  it("takes over a record past the age bound even when its pid is alive", async () => {
    const {withVerificationLeg} = await import("../verification-leg.js");
    const {worktreesDir, worktreePath} = makeTempWorktree("card-aged");
    await seedRecord(worktreesDir, worktreePath, {
      taskId: "RUFU-1048",
      legId: "aged-leg",
      enginePid: process.pid, // alive — but past the bound.
      hostname: hostname(),
      cwd: worktreePath,
      lane: "tool",
      startedAt: new Date(Date.now() - VERIFICATION_LEG_MAX_AGE_MS - 1_000).toISOString(),
      token: "aged-token",
    });
    const result = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool"}, async () => "ran");
    expect(result).toBe("ran");
  });

  it("refuses when the durable record is unreadable (fail closed)", async () => {
    const {withVerificationLeg, resetVerificationLegClaimsForTests} = await import("../verification-leg.js");
    const {isVerificationLegRefusal} = await import("../verification-leg-refusal.js");
    resetVerificationLegClaimsForTests();
    const {worktreesDir, worktreePath} = makeTempWorktree("card-corrupt");
    await seedRecord(join(worktreePath, "..", "..", ".worktrees"), worktreePath, "{ truncated,,,");

    let bodyRan = false;
    const result = await withVerificationLeg({taskId: "RUFU-1048", path: worktreePath, lane: "tool"}, async () => {
      bodyRan = true;
      return "ran";
    });
    expect(bodyRan).toBe(false);
    expect(isVerificationLegRefusal(result)).toBe(true);
    if (isVerificationLegRefusal(result)) {
      expect(result.notice.refusalCode).toBe("verification-leg-record-unreadable");
    }
  });
});