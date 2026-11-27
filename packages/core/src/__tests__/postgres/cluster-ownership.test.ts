/**
 * RUFU-929 — one owner per cluster: the durable claim, the per-directory lock,
 * the operator mode pin, and the pure stop decision.
 *
 * The outage row is the first decision case, because it is the whole card:
 * `ownsProcess` true, claim mine, cluster ready, and a foreign backend still
 * connected. Pre-fix that combination delivered SIGINT and put the board into a
 * 4 h 28 m blackout. Here it must resolve to `detach-leave-running`.
 *
 * No case in this file starts, stops, or signals a postmaster. The claim is
 * exercised against temp directories, and every decision is a pure function
 * over a hand-built census.
 */
// `mkdtempSync` comes from `node:fs` on purpose: the core vitest setup patches a
// redirecting implementation onto that module namespace so temp dirs land inside
// a disposable worker root instead of the raw OS temp root (the same reason
// `embedded-lifecycle.test.ts` imports it from there).
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CLUSTER_CLAIM_SCHEMA,
  CLUSTER_STOP_MODE_ENV,
  ClusterLockTimeoutError,
  claimClusterOwnership,
  clusterClaimPath,
  decideClusterStopAction,
  probeProcessLiveness,
  readClusterClaim,
  readPostmasterGeneration,
  releaseClusterClaim,
  resolveClusterStopMode,
  withClusterLifecycleLock,
  type ClusterClaimReadState,
  type ClusterStopReason,
  type ProcessLiveness,
} from "../../postgres/cluster-ownership.js";

import type { ClusterClientCensus } from "../../postgres/cluster-client-census.js";

let dataDir = "";
let token = "";
let tokenB = "";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "fusion-cluster-claim-"));
  token = "tok-mine";
  tokenB = "tok-other";
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function writePidFile(pid: number, startedAt = "1700000000"): void {
  // Standard postmaster.pid field order: pid, data dir, start time, port.
  writeFileSync(
    join(dataDir, "postmaster.pid"),
    [String(pid), dataDir, startedAt, "55432", "/tmp", "localhost", "123456", "ready"].join("\n"),
  );
}

function writeClaim(record: Record<string, unknown>): void {
  writeFileSync(clusterClaimPath(dataDir), JSON.stringify(record));
}

function foreignRecord(pid: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: CLUSTER_CLAIM_SCHEMA,
    pid,
    postmasterPid: 4000,
    port: 55432,
    instanceToken: tokenB,
    claimedAt: "2026-11-23T00:00:00.000Z",
    postmasterGeneration: "4000:1700000000",
    ...overrides,
  };
}

const alwaysDead: (pid: number) => ProcessLiveness = () => "dead";
const alwaysAlive: (pid: number) => ProcessLiveness = () => "alive";

function census(partial: Partial<ClusterClientCensus> = {}): ClusterClientCensus {
  return {
    reach: "ready",
    liveClientBackends: 0,
    fusionClientBackends: 0,
    ownershipProbeBackends: 0,
    ...partial,
  };
}

describe("claim file placement (RUFU-929)", () => {
  it("lives beside the data directory, never inside PGDATA", () => {
    const path = clusterClaimPath(dataDir);
    // An extra file inside PGDATA is carried by backup paths and could confuse
    // the initdb guard, which decides from what PGDATA contains.
    expect(path.startsWith(`${dataDir}/`)).toBe(false);

    claimClusterOwnership(dataDir, { instanceToken: token, postmasterPid: 42, port: 55432 });
    expect(existsSync(path)).toBe(true);
    for (const entry of readdirSync(dataDir)) {
      expect(entry).not.toContain("fusion-cluster-claim");
    }
  });

  it("is not mistaken for an initialized data directory by the initdb guard", async () => {
    claimClusterOwnership(dataDir, { instanceToken: token });
    const { isDataDirInitialized } = await import("../../postgres/embedded-lifecycle.js");
    // The claim sits outside PGDATA precisely so this stays false until initdb
    // really has run: a claim must never look like an initialized cluster.
    expect(isDataDirInitialized(dataDir)).toBe(false);
  });
});

describe("claimClusterOwnership - the claim/refuse/takeover matrix (RUFU-929)", () => {
  it("claims an unclaimed cluster and records the generation it covers", () => {
    writePidFile(4000, "1700000000");
    const result = claimClusterOwnership(dataDir, {
      instanceToken: token,
      postmasterPid: 4000,
      port: 55432,
    });
    expect(result.outcome).toBe("claimed");
    expect(result.record?.postmasterGeneration).toBe("4000:1700000000");
    expect(readClusterClaim(dataDir, token).state).toBe("mine");
  });

  it("reports a second claim by the same instance as already-mine rather than double-claiming", () => {
    claimClusterOwnership(dataDir, { instanceToken: token });
    const again = claimClusterOwnership(dataDir, { instanceToken: token });
    expect(again.outcome).toBe("already-mine");
  });

  it("refuses a claim whose holder is alive, which is the joiner's path", () => {
    writeClaim(foreignRecord(4321));
    const result = claimClusterOwnership(dataDir, { instanceToken: token }, alwaysAlive);
    expect(result.outcome).toBe("refused-live-holder");
    // The live holder's record survives untouched.
    expect(readFileSync(clusterClaimPath(dataDir), "utf-8")).toContain(tokenB);
  });

  it("refuses a claim it cannot parse, because a half-read record may describe a healthy owner", () => {
    writeFileSync(clusterClaimPath(dataDir), "{ not json");
    const result = claimClusterOwnership(dataDir, { instanceToken: token }, alwaysDead);
    expect(result.outcome).toBe("refused-unparseable");
    expect(readClusterClaim(dataDir, token, alwaysDead).state).toBe("unparseable");
  });

  it("takes over a claim whose holder pid is provably dead", () => {
    writePidFile(4000);
    writeClaim(foreignRecord(4321));
    const result = claimClusterOwnership(dataDir, { instanceToken: token, postmasterPid: 4000 }, alwaysDead);
    expect(result.outcome).toBe("took-over-dead-holder");
    expect(readClusterClaim(dataDir, token).record?.instanceToken).toBe(token);
  });

  it("does NOT take over when the holder's liveness is unknowable", () => {
    // ESRCH and EPERM mean opposite things; any other errno means nothing, and
    // "nothing" must never license stealing a claim from a healthy owner.
    writeClaim(foreignRecord(4321));
    const result = claimClusterOwnership(
      dataDir,
      { instanceToken: token },
      () => "unknown" as ProcessLiveness,
    );
    expect(result.outcome).toBe("refused-live-holder");
  });

  it("takes over a record from a previous postmaster generation even though its pid is alive", () => {
    // The pid-recycling case: the recorded holder pid is now some unrelated
    // live process, and only the generation identity proves the postmaster that
    // claim covered is gone. Without this the claim would be immortal.
    writePidFile(9000, "1800000000");
    writeClaim(foreignRecord(4321, { postmasterGeneration: "4000:1700000000" }));
    const result = claimClusterOwnership(
      dataDir,
      { instanceToken: token, postmasterPid: 9000 },
      alwaysAlive,
    );
    expect(result.outcome).toBe("took-over-previous-generation");
  });

  it("will not call a generation match a takeover", () => {
    writePidFile(4000, "1700000000");
    writeClaim(foreignRecord(4321, { postmasterGeneration: "4000:1700000000" }));
    const result = claimClusterOwnership(
      dataDir,
      { instanceToken: token, postmasterPid: 4000 },
      alwaysAlive,
    );
    expect(result.outcome).toBe("refused-live-holder");
  });

  it("will not call an unreadable postmaster.pid a generation mismatch", () => {
    // No postmaster.pid means there is no on-disk generation to compare with, so
    // the only remaining evidence is the holder's liveness, which says alive.
    writeClaim(foreignRecord(4321, { postmasterGeneration: "4000:1700000000" }));
    const result = claimClusterOwnership(
      dataDir,
      { instanceToken: token },
      alwaysAlive,
    );
    expect(result.outcome).toBe("refused-live-holder");
  });

  it("claims an unclaimed cluster without ever reading first (no read-modify-write)", () => {
    // The exclusive-create flag is the mechanism: two boots cannot both win.
    claimClusterOwnership(dataDir, { instanceToken: token });
    const existingBefore = readFileSync(clusterClaimPath(dataDir), "utf-8");
    let caught: unknown;
    try {
      // A hand-built winner stands in for the process that lost the race.
      writeFileSync(clusterClaimPath(dataDir), "winner", { flag: "wx" });
    } catch (error) {
      caught = error;
    }
    expect((caught as NodeJS.ErrnoException).code).toBe("EEXIST");
    expect(readFileSync(clusterClaimPath(dataDir), "utf-8")).toBe(existingBefore);
  });

  it("leaves a dead record on disk under .stale rather than deleting the evidence", () => {
    writePidFile(4000);
    writeClaim(foreignRecord(4321));
    claimClusterOwnership(dataDir, { instanceToken: token, postmasterPid: 4000 }, alwaysDead);
    expect(existsSync(`${clusterClaimPath(dataDir)}.stale`)).toBe(true);
  });

  it("reclaims a hard-killed owner's claim while delivering NO signal to anything", () => {
    // The SIGKILL row of the acceptance matrix. A hard kill leaves no `stop()`
    // behind, so the claim can only be bounded by proof, and that proof must not
    // be bought by signalling: the whole outage was one process signalling a
    // cluster it did not own. The probe is allowed to ask the process table with
    // signal 0; it is never allowed to deliver a real signal.
    const delivered: Array<[number, number]> = [];
    const killSpy = (pid: number, sig: number): void => {
      delivered.push([pid, sig]);
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    };

    writePidFile(4000);
    writeClaim(foreignRecord(4321));

    const result = claimClusterOwnership(
      dataDir,
      { instanceToken: token, postmasterPid: 4000 },
      (pid) => probeProcessLiveness(pid, killSpy),
    );

    expect(result.outcome).toBe("took-over-dead-holder");
    expect(delivered).toEqual([[4321, 0]]);
    for (const [, sig] of delivered) {
      expect(sig).toBe(0);
    }
  });
});

describe("releaseClusterClaim - the token fence (RUFU-929)", () => {
  it("releases its own claim", () => {
    claimClusterOwnership(dataDir, { instanceToken: token });
    expect(releaseClusterClaim(dataDir, token)).toBe(true);
    expect(readClusterClaim(dataDir, token).state).toBe("absent");
  });

  it("cannot delete a newer claim written by another instance", () => {
    // This is the exiting-process hazard in file form: the process that decides
    // to stop is not the process that owns the cluster any more.
    claimClusterOwnership(dataDir, { instanceToken: token });
    const newer = foreignRecord(7777);
    writeFileSync(clusterClaimPath(dataDir), JSON.stringify(newer));

    expect(releaseClusterClaim(dataDir, token, alwaysAlive)).toBe(false);
    expect(readFileSync(clusterClaimPath(dataDir), "utf-8")).toContain(tokenB);
  });

  it("refuses to release an unparseable claim rather than clearing an unknown owner", () => {
    writeFileSync(clusterClaimPath(dataDir), "{ broken");
    expect(releaseClusterClaim(dataDir, token)).toBe(false);
    expect(existsSync(clusterClaimPath(dataDir))).toBe(true);
  });

  it("is a no-op when nothing is claimed", () => {
    expect(releaseClusterClaim(dataDir, token)).toBe(false);
  });
});

describe("readPostmasterGeneration (RUFU-929)", () => {
  it("reads the generation from pid plus the postmaster's own start time", () => {
    writePidFile(4000, "1700000000");
    expect(readPostmasterGeneration(dataDir)).toBe("4000:1700000000");
  });

  it("answers null rather than guessing when the file is missing or unreadable", () => {
    expect(readPostmasterGeneration(dataDir)).toBeNull();
    writeFileSync(join(dataDir, "postmaster.pid"), "not-a-pid\n");
    expect(readPostmasterGeneration(dataDir)).toBeNull();
  });

  it("refuses to call two postmasters sharing one pid the same generation", () => {
    // A pid alone cannot distinguish a reboot; pid + start time can, and the
    // takeover rule depends on that distinction to avoid an immortal claim.
    writePidFile(4000, "1700000000");
    const first = readPostmasterGeneration(dataDir);
    writePidFile(4000, "1900000000");
    expect(readPostmasterGeneration(dataDir)).not.toBe(first);
  });
});

describe("probeProcessLiveness - three answers, not two (RUFU-929)", () => {
  const throwing = (code: string) => (): void => {
    throw Object.assign(new Error(code), { code });
  };

  it("reads ESRCH as provably dead, which is what licenses a reclaim", () => {
    expect(probeProcessLiveness(4321, throwing("ESRCH") as never)).toBe("dead");
  });

  it("reads EPERM as alive, because a foreign-owned process is still a process", () => {
    expect(probeProcessLiveness(4321, throwing("EPERM") as never)).toBe("alive");
  });

  it("reads any other errno as unknown rather than borrowing ESRCH's meaning", () => {
    // Collapsing unknown into dead is how a reclaim steals a live owner's claim.
    for (const code of ["EACCES", "EPERM-X", "EINVAL"]) {
      expect(probeProcessLiveness(4321, throwing(code) as never)).toBe("unknown");
    }
  });

  it("treats a non-pid as dead without consulting the process table", () => {
    let called = false;
    const kill = (): void => {
      called = true;
    };
    expect(probeProcessLiveness(0, kill)).toBe("dead");
    expect(probeProcessLiveness(-1, kill)).toBe("dead");
    expect(probeProcessLiveness(Number.NaN, kill)).toBe("dead");
    expect(called).toBe(false);
  });
});

describe("resolveClusterStopMode (RUFU-929)", () => {
  it("defaults to auto when nothing is pinned", () => {
    expect(resolveClusterStopMode({})).toEqual({ mode: "auto", fellBack: false });
  });

  it("accepts each of the four documented values", () => {
    for (const mode of ["auto", "never", "fast", "immediate"] as const) {
      expect(resolveClusterStopMode({ [CLUSTER_STOP_MODE_ENV]: mode }).mode).toBe(mode);
    }
  });

  it("normalizes case and surrounding space", () => {
    expect(resolveClusterStopMode({ [CLUSTER_STOP_MODE_ENV]: "  FAST " }).mode).toBe("fast");
  });

  it("falls back to auto on an unrecognized value and reports it, never escalating", () => {
    // A typo for `immediate` must not buy a dirty shutdown, and a typo for
    // `never` must not buy back the outage. Both get the shipped default and a
    // loggable reason.
    const result = resolveClusterStopMode({ [CLUSTER_STOP_MODE_ENV]: "immidiate" });
    expect(result.mode).toBe("auto");
    expect(result.fellBack).toBe(true);
    expect(result.rejectedValue).toBe("immidiate");
  });

  it("does not treat an empty value as a pin", () => {
    expect(resolveClusterStopMode({ [CLUSTER_STOP_MODE_ENV]: "   " }).mode).toBe("auto");
  });

  it("caps the reported rejected value so it cannot carry an oversized blob into a log", () => {
    const result = resolveClusterStopMode({ [CLUSTER_STOP_MODE_ENV]: "x".repeat(200) });
    expect(result.rejectedValue?.length).toBeLessThanOrEqual(32);
  });
});

describe("decideClusterStopAction - the refusal rungs (RUFU-929)", () => {
  const allowed = {
    mode: "auto" as const,
    ownsProcess: true,
    claimState: "mine" as const,
    census: census(),
  };

  it("THE OUTAGE ROW: owns the process, claim mine, cluster ready, a foreign client live", () => {
    // Every condition that pre-fix satisfied `ownsProcess` and delivered SIGINT.
    const decision = decideClusterStopAction({
      ...allowed,
      census: census({ liveClientBackends: 14, fusionClientBackends: 14 }),
    });
    expect(decision).toEqual({
      action: "detach-leave-running",
      reason: "foreign-client-backends-live",
    });
  });

  it("honours the operator's `never` pin above every other consideration", () => {
    expect(
      decideClusterStopAction({ ...allowed, mode: "never", census: census() }).action,
    ).toBe("no-signal");
    expect(
      decideClusterStopAction({
        ...allowed,
        mode: "never",
        census: census({ liveClientBackends: 3 }),
      }),
    ).toEqual({ action: "no-signal", reason: "mode-never" });
  });

  it("keeps ownsProcess a necessary condition, ahead of the claim", () => {
    // A joiner that read a live cluster must never claim its way into stopping
    // it, so this rung stays first among the ownership checks.
    expect(decideClusterStopAction({ ...allowed, ownsProcess: false })).toEqual({
      action: "no-signal",
      reason: "not-process-owner",
    });
    expect(
      decideClusterStopAction({
        ...allowed,
        ownsProcess: false,
        claimState: "live-foreign",
        census: census(),
      }).reason,
    ).toBe("not-process-owner");
  });

  it("refuses on every claim state that does not prove this process may signal", () => {
    for (const [claimState, reason] of [
      ["absent", "claim-absent"],
      ["unparseable", "claim-unparseable"],
      ["dead-foreign", "claim-held-by-dead-foreign"],
    ] as const) {
      expect(
        decideClusterStopAction({ ...allowed, claimState, census: census() }),
      ).toEqual({ action: "no-signal", reason });
    }
  });

  it("walks away from a live foreign holder rather than signalling over it", () => {
    expect(
      decideClusterStopAction({ ...allowed, claimState: "live-foreign", census: census() }),
    ).toEqual({ action: "detach-leave-running", reason: "claim-held-by-live-foreign" });
  });

  it("issues no signal to a cluster that is already shutting down", () => {
    // A second signal into a postmaster mid-shutdown is how a data directory
    // gets corrupted, and the wait that needs a second signal is not the fix.
    expect(
      decideClusterStopAction({ ...allowed, census: census({ reach: "shutting-down" }) }),
    ).toEqual({ action: "no-signal", reason: "cluster-shutting-down" });
  });

  it("stops a cluster that is not listening, because nothing can be connected to it", () => {
    // ECONNREFUSED is evidence of zero client backends, not an absence of
    // evidence. Refusing here would strand a postmaster this process spawned.
    expect(
      decideClusterStopAction({ ...allowed, census: census({ reach: "unreachable" }) }),
    ).toEqual({ action: "stop-fast", reason: "cluster-unreachable" });
  });

  it("issues no signal when no census could be attempted", () => {
    // Absence of evidence is not evidence of an empty cluster.
    expect(decideClusterStopAction({ ...allowed, census: null })).toEqual({
      action: "no-signal",
      reason: "census-unavailable",
    });
  });

  it("treats a reached-but-uncountable cluster as inconclusive, not empty", () => {
    expect(
      decideClusterStopAction({ ...allowed, census: census({ reach: "unknown" }) }),
    ).toEqual({ action: "no-signal", reason: "census-unavailable" });
  });

  it("refuses a shutdown while another process is running its own census", () => {
    // Two teardowns deciding at once is the flap's shape; neither can see what
    // the other is about to deliver.
    expect(
      decideClusterStopAction({
        ...allowed,
        census: census({ ownershipProbeBackends: 1, liveClientBackends: 0 }),
      }),
    ).toEqual({ action: "no-signal", reason: "peer-census-live" });
  });

  it("names a starting-up cluster as its own refusal for an ordinary shutdown", () => {
    expect(
      decideClusterStopAction({ ...allowed, census: census({ reach: "starting-up" }) }),
    ).toEqual({ action: "no-signal", reason: "cluster-starting-up" });
  });
});

/*
FNXC:ClusterOwnership 2026-11-26-21:56 (RUFU-929 code-review P0):
Every refusal rung above was UNREACHABLE from the production exit path until this
revision. `evaluateClusterStop()` derived `holdsSpawnedHandle` from a still-live
spawned handle, and `stopUnlocked()` runs the decision BEFORE `finishLocalTeardown()`
nuls that handle, so the flag was true for every owned instance and `spawnedEntitled`
came out true whatever the intent had been. A census that timed out, a claim the boot
never wrote, and a cluster still in crash recovery therefore all resolved to
`stop-fast own-start-rollback` in production, while the rungs above stayed green: a
unit test has no live handle to pass, so its input shape was not production's shape.
This block is the half that can only be written from the decision side - for each
evidence-less shape, the intent production really sends (`shutdown`) must refuse and
`own-start-rollback` must still be allowed. The half WITH a live handle in the
fixture lives in `embedded-lifecycle-stop-decision.test.ts`.
*/
describe("decideClusterStopAction - entitlement is the intent, never a live handle (RUFU-929)", () => {
  interface InconclusiveShape {
    shape: string;
    claimState: ClusterClaimReadState;
    census: ClusterClientCensus | null;
    shutdownReason: ClusterStopReason;
  }

  // Each row is a state the exiting dashboard could genuinely have been in during
  // the 4 h 28 m outage: an owned postmaster, a claim or a census that cannot
  // answer, and a surviving process with 14 backends on it.
  const inconclusiveShapes: InconclusiveShape[] = [
    { shape: "no claim was ever written", claimState: "absent", census: census(), shutdownReason: "claim-absent" },
    { shape: "the claim cannot be parsed", claimState: "unparseable", census: census(), shutdownReason: "claim-unparseable" },
    { shape: "no census could be attempted", claimState: "mine", census: null, shutdownReason: "census-unavailable" },
    { shape: "the census timed out", claimState: "mine", census: census({ reach: "unknown" }), shutdownReason: "census-unavailable" },
    { shape: "the cluster is still starting up", claimState: "mine", census: census({ reach: "starting-up" }), shutdownReason: "cluster-starting-up" },
  ];

  it.each(inconclusiveShapes)(
    "issues no signal on an ordinary shutdown with a live spawned handle: $shape",
    (shape) => {
      expect(
        decideClusterStopAction({
          mode: "auto",
          ownsProcess: true,
          claimState: shape.claimState,
          census: shape.census,
          // Explicit, because omitting it is what let the bug read as covered.
          intent: "shutdown",
        }),
      ).toEqual({ action: "no-signal", reason: shape.shutdownReason });
    },
  );

  it.each(inconclusiveShapes)(
    "still rolls back its own unfinished start on the same evidence: $shape",
    (shape) => {
      // The other half of the rule: tightening `shutdown` must not cost
      // VAL-CONN-007 its rollback. The rollback needs no handle to prove itself -
      // the intent is the whole entitlement.
      expect(
        decideClusterStopAction({
          mode: "auto",
          ownsProcess: true,
          claimState: shape.claimState,
          census: shape.census,
          intent: "own-start-rollback",
        }),
      ).toEqual({ action: "stop-fast", reason: "own-start-rollback" });
    },
  );
});

describe("decideClusterStopAction - the allowed stop (RUFU-929)", () => {
  it("stops in fast mode once the cluster is ready and no foreign client remains", () => {
    const decision = decideClusterStopAction({
      mode: "auto",
      ownsProcess: true,
      claimState: "mine",
      census: census(),
    });
    expect(decision).toEqual({ action: "stop-fast", reason: "no-live-client-backends" });
  });

  it("delivers immediate only when the operator pinned it", () => {
    expect(
      decideClusterStopAction({
        mode: "immediate",
        ownsProcess: true,
        claimState: "mine",
        census: census(),
      }),
    ).toEqual({ action: "stop-immediate", reason: "mode-immediate" });
  });

  it("never escalates to immediate on its own, whatever the evidence says", () => {
    // The census seeing nothing must not read as "SIGQUIT it"; auto resolves to
    // fast, and only the operator's env value can produce stop-immediate.
    for (const c of [census(), census({ liveClientBackends: 1 }), census({ reach: "unknown" })]) {
      const d = decideClusterStopAction({
        mode: "auto",
        ownsProcess: true,
        claimState: "mine",
        census: c,
      });
      expect(d.action).not.toBe("stop-immediate");
    }
  });

  it("keeps a foreign client a refusal even under the fast pin", () => {
    // `fast` names the mode, never the permission: the census still decides.
    expect(
      decideClusterStopAction({
        mode: "fast",
        ownsProcess: true,
        claimState: "mine",
        census: census({ liveClientBackends: 2 }),
      }),
    ).toEqual({ action: "detach-leave-running", reason: "foreign-client-backends-live" });
  });

  it("rolls back its own unfinished start where an ordinary shutdown would refuse", () => {
    // VAL-CONN-007: a start that never completed must still stop the postmaster
    // it spawned, even though the cluster is mid-recovery and uncountable.
    for (const reach of ["starting-up", "unknown"] as const) {
      expect(
        decideClusterStopAction({
          mode: "auto",
          ownsProcess: true,
          claimState: "mine",
          census: census({ reach }),
          intent: "own-start-rollback",
        }),
      ).toEqual({ action: "stop-fast", reason: "own-start-rollback" });
    }
  });

  it("does not roll back a start onto a cluster a foreign client already reached", () => {
    expect(
      decideClusterStopAction({
        mode: "auto",
        ownsProcess: true,
        claimState: "mine",
        census: census({ liveClientBackends: 1 }),
        intent: "own-start-rollback",
      }).action,
    ).toBe("detach-leave-running");
  });

  it("never rolls back when this process did not spawn the postmaster", () => {
    expect(
      decideClusterStopAction({
        mode: "auto",
        ownsProcess: false,
        claimState: "mine",
        census: census({ reach: "starting-up" }),
        intent: "own-start-rollback",
      }).reason,
    ).toBe("not-process-owner");
  });

  it("returns every action it can name from a closed set, with no free text", () => {
    const decision = decideClusterStopAction({
      mode: "auto",
      ownsProcess: true,
      claimState: "mine",
      census: census(),
    });
    expect(Object.keys(decision).sort()).toEqual(["action", "reason"]);
    expect(typeof decision.action).toBe("string");
    expect(JSON.stringify(decision)).not.toMatch(/(postgres:\/\/|password|\/home\/|\/tmp\/)/i);
  });
});

describe("withClusterLifecycleLock (RUFU-929)", () => {
  it("serializes two operations against one data directory", async () => {
    const events: string[] = [];
    const slow = async (name: string, holdMs: number) => {
      events.push(`${name}:start`);
      await new Promise((r) => setTimeout(r, holdMs));
      events.push(`${name}:end`);
    };

    await Promise.all([
      withClusterLifecycleLock(dataDir, () => slow("a", 30)),
      withClusterLifecycleLock(dataDir, () => slow("b", 5)),
    ]);

    expect(events).toEqual(["a:start", "a:end", "b:start", "b:end"]);
  });

  it("does not serialize operations against different data directories", async () => {
    const other = mkdtempSync(join(tmpdir(), "fusion-cluster-claim-other-"));
    try {
      const order: string[] = [];
      await Promise.all([
        withClusterLifecycleLock(dataDir, async () => {
          await new Promise((r) => setTimeout(r, 20));
          order.push("a");
        }),
        withClusterLifecycleLock(other, async () => {
          order.push("b");
        }),
      ]);
      expect(order).toEqual(["b", "a"]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("releases the lock when the operation times out, so a hung stop cannot block the next boot", async () => {
    let hung = false;
    await expect(
      withClusterLifecycleLock(
        dataDir,
        () =>
          new Promise<void>((resolve) => {
            hung = true;
            void resolve;
          }),
        { timeoutMs: 20 },
      ),
    ).rejects.toBeInstanceOf(ClusterLockTimeoutError);
    expect(hung).toBe(true);

    // The queue advanced despite the operation still never having settled: a
    // timeout releases the lock, it does not add a longer wait beside it.
    await expect(withClusterLifecycleLock(dataDir, async () => "next")).resolves.toBe("next");
  });

  it("propagates an operation failure and still releases the lock", async () => {
    await expect(
      withClusterLifecycleLock(dataDir, async () => {
        throw new Error("start failed");
      }),
    ).rejects.toThrow("start failed");
    await expect(withClusterLifecycleLock(dataDir, async () => "ok")).resolves.toBe("ok");
  });

  it("honours an injected timer so the bound is testable without real waiting", async () => {
    let fire: (() => void) | null = null;
    let cleared = false;
    // The bound is armed after the lock's own await on the previous holder, so
    // wait for registration instead of guessing at a microtask count.
    let armed = false;
    let signalArmed: () => void = () => {};
    const armedPromise = new Promise<void>((resolve) => {
      signalArmed = resolve;
    });

    const pending = withClusterLifecycleLock(
      dataDir,
      () => new Promise<string>(() => undefined),
      {
        timeoutMs: 5_000,
        setTimeoutImpl: (fn) => {
          fire = fn;
          armed = true;
          signalArmed();
          return "t";
        },
        clearTimeoutImpl: () => {
          cleared = true;
        },
      },
    );

    await armedPromise;
    expect(armed).toBe(true);
    // No real clock has run. Firing the captured callback is what the injected
    // 5000ms timer would do on its own.
    fire!();
    await expect(pending).rejects.toBeInstanceOf(ClusterLockTimeoutError);
    // A timer that already fired has nothing to disarm; the lock is still
    // released, which the next assertion proves against the same data directory.
    expect(cleared).toBe(false);
    await expect(withClusterLifecycleLock(dataDir, async () => "after")).resolves.toBe("after");
  });

  it("disarms the timer when the operation settles first", async () => {
    let cleared = false;
    let scheduledCallbacks = 0;
    const value = await withClusterLifecycleLock(dataDir, async () => "done", {
      timeoutMs: 5_000,
      setTimeoutImpl: (fn) => {
        // Captured and counted but never invoked: the operation finishes well
        // inside the bound, so the only honest expectation is that the bound was
        // taken down rather than left armed to fire into a settled promise.
        scheduledCallbacks += 1;
        void fn;
        return "t";
      },
      clearTimeoutImpl: () => {
        cleared = true;
      },
    });
    expect(value).toBe("done");
    expect(scheduledCallbacks).toBe(1);
    expect(cleared).toBe(true);
  });

  it("lets an unbounded setting disable the timeout entirely", async () => {
    await expect(
      withClusterLifecycleLock(dataDir, async () => "value", { timeoutMs: 0 }),
    ).resolves.toBe("value");
  });
});

describe("barrel surface of the cluster-lifecycle vocabulary", () => {
  /**
   * RUFU-929: `postgres/index.ts` is re-exported eagerly by `src/index.ts`, while
   * `src/index.gate.ts` reaches postgres submodules by name and never through that
   * barrel. An `export *` of the cluster modules added there would publish this
   * vocabulary on ONE of the two package barrels — the half-edit the merge-gate
   * alias exposes as a runtime `TypeError` that a local typecheck cannot see.
   *
   * Nothing outside core imports these symbols: both producers (`embedded-lifecycle.ts`,
   * `startup-factory.ts`) and every test reach the modules by relative path, and an
   * operator learns about a refusal through the log line, the card's History line and
   * the `postgres:cluster-stop-declined` audit row rather than through an import. So
   * the honest default is that these modules stay internal to core. Should a real
   * consumer outside core ever need one, this failure names the remedy: a mirrored
   * lazy re-export in BOTH `src/index.ts` and `src/index.gate.ts`.
   */
  const clusterRuntimeSymbols = [
    "CLUSTER_STOP_MODE_ENV",
    "DEFAULT_CLUSTER_STOP_MODE",
    "CLUSTER_CLAIM_SCHEMA",
    "CLUSTER_CENSUS_APPLICATION_NAME",
    "SHUTDOWN_SIGNAL_BY_MODE",
    "resolveClusterStopMode",
    "claimClusterOwnership",
    "decideClusterStopAction",
    "withClusterLifecycleLock",
    "probeClusterClients",
    "isClusterShuttingDownError",
    "deliverClusterShutdown",
  ];

  it.each(clusterRuntimeSymbols)(
    "is not re-exported from the eager postgres barrel: %s",
    async (symbol) => {
      const barrel = (await import("../../postgres/index.js")) as Record<string, unknown>;
      expect(barrel[symbol]).toBeUndefined();
    },
  );
});
