/**
 * RUFU-929 — the shutdown mode is named, bounded, and recorded.
 *
 * The library default this replaces is the bug: `embedded-postgres`'s `stop()`
 * issues SIGINT, which is PostgreSQL's SMART shutdown, which waits for every
 * client backend to leave of its own accord. In the outage those backends
 * belonged to a healthy surviving process and never left, so the postmaster sat
 * in smart shutdown refusing connections for 4 h 28 m.
 *
 * Every case injects its own signal delivery and process table. Nothing here
 * signals a real process or starts a real cluster.
 */
// `mkdtempSync` from `node:fs`: the core vitest setup patches a redirecting
// implementation onto that module namespace so temp dirs land in a disposable
// worker root instead of the raw OS temp root.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  SHUTDOWN_SIGNAL_BY_MODE,
  clearClusterShutdownRecord,
  clusterShutdownRecordPath,
  deliverClusterShutdown,
  readClusterShutdownRecord,
  type DeliveredShutdownMode,
} from "../../postgres/cluster-shutdown.js";
import type { ProcessLiveness } from "../../postgres/cluster-ownership.js";

let dataDir = "";
const POSTMASTER = 4242;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "fusion-cluster-stop-"));
  writeFileSync(join(dataDir, "PG_VERSION"), "15\n");
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

interface Harness {
  signals: NodeJS.Signals[];
  evidence: Awaited<ReturnType<typeof deliverClusterShutdown>>;
}

/**
 * Drive one delivery against a simulated process table.
 *
 * `exitsAfter` is how many probes may see the postmaster alive before it goes
 * away; `Infinity` models a postmaster that never exits, which is the outage.
 */
async function run(input: {
  mode: DeliveredShutdownMode;
  postmasterPid?: number | null;
  exitsAfter?: number;
  live?: ProcessLiveness;
  waitMs?: number;
  killThrows?: NodeJS.ErrnoException;
}): Promise<Harness> {
  const signals: NodeJS.Signals[] = [];
  let probes = 0;
  const exitsAfter = input.exitsAfter ?? 0;

  const evidence = await deliverClusterShutdown({
    dataDir,
    postmasterPid: input.postmasterPid === undefined ? POSTMASTER : input.postmasterPid,
    mode: input.mode,
    waitMs: input.waitMs ?? 200,
    pollMs: 1,
    platform: "linux",
    kill: (pid, signal) => {
      signals.push(signal);
      if (input.killThrows) throw input.killThrows;
      void pid;
    },
    probeLiveness: () => {
      if (input.live) return input.live;
      // The pre-signal probe is the first look; it must see a live postmaster.
      return probes++ <= exitsAfter ? "alive" : "dead";
    },
    sleep: async () => {},
    now: (() => {
      let t = 0;
      return () => (t += 5);
    })(),
  });

  return { signals, evidence };
}

describe("the mode is named, not inherited (RUFU-929)", () => {
  it("maps fast to SIGTERM and immediate to SIGQUIT, and offers no smart mode", () => {
    // SIGINT is smart shutdown in PostgreSQL's signal table and is the mode the
    // library was quietly choosing. Its absence from this table is the fix.
    expect(SHUTDOWN_SIGNAL_BY_MODE).toEqual({
      fast: "SIGTERM",
      immediate: "SIGQUIT",
    });
    expect(Object.values(SHUTDOWN_SIGNAL_BY_MODE)).not.toContain("SIGINT");
  });

  it("delivers SIGTERM for fast", async () => {
    const { signals, evidence } = await run({ mode: "fast" });
    expect(signals).toEqual(["SIGTERM"]);
    expect(evidence.signal).toBe("SIGTERM");
    expect(evidence.outcome).toBe("postmaster-exited");
    expect(evidence.signalDelivered).toBe(true);
  });

  it("delivers SIGQUIT only when the mode says immediate", async () => {
    // Dirty: the cluster crash-recovers its WAL on next start. Nothing reaches
    // this signal except an explicit operator pin, which Step 4 enforces by
    // being the only caller able to name the mode.
    const { signals } = await run({ mode: "immediate" });
    expect(signals).toEqual(["SIGQUIT"]);
  });

  it("records the exact mode and signal per data directory", async () => {
    await run({ mode: "fast" });
    const record = readClusterShutdownRecord(dataDir);
    expect(record).toMatchObject({ mode: "fast", signal: "SIGTERM" });
    expect(record?.postmasterPid).toBe(POSTMASTER);
    expect(typeof record?.at).toBe("string");
  });

  it("keeps the record outside PGDATA, like the claim", async () => {
    await run({ mode: "fast" });
    expect(clusterShutdownRecordPath(dataDir).startsWith(`${dataDir}/`)).toBe(false);
    expect(existsSync(clusterShutdownRecordPath(dataDir))).toBe(true);
  });

  it("records the last stop for the directory, then clears on request", async () => {
    await run({ mode: "fast" });
    await run({ mode: "immediate" });
    expect(readClusterShutdownRecord(dataDir)?.mode).toBe("immediate");
    clearClusterShutdownRecord(dataDir);
    expect(readClusterShutdownRecord(dataDir)).toBeNull();
  });

  it("still reports a completed shutdown when the record cannot be written", async () => {
    // The record is diagnostic. A filesystem that refuses it must not convert a
    // shutdown that worked into one that reports failure.
    rmSync(dataDir, { recursive: true, force: true });
    dataDir = join(tmpdir(), "fusion-cluster-stop-missing", "pgdata");
    const { evidence } = await run({ mode: "fast" });
    expect(evidence.outcome).toBe("postmaster-exited");
  });
});

describe("a stop that does not land is a failure, not an escalation (RUFU-929)", () => {
  it("reports postmaster-alive when the postmaster outlives the wait", async () => {
    const { evidence, signals } = await run({ mode: "fast", exitsAfter: Number.POSITIVE_INFINITY });
    expect(evidence.outcome).toBe("postmaster-alive");
    expect(evidence.signalDelivered).toBe(true);
    // One signal. A postmaster still running under fast shutdown is a postmaster
    // with live clients, and "one more signal, harsher" is the outage.
    expect(signals).toEqual(["SIGTERM"]);
  });

  it("does not escalate fast -> immediate when the fast stop times out", () => {
    // The closed outcome set has no "escalated" member, and the delivery path
    // emits exactly one signal per call. Asserted directly on the signal list so
    // a future retry loop cannot slip in unnoticed.
    const seen: NodeJS.Signals[] = [];
    const kill = (_pid: number, signal: NodeJS.Signals): void => {
      seen.push(signal);
    };
    return deliverClusterShutdown({
      dataDir,
      postmasterPid: POSTMASTER,
      mode: "fast",
      waitMs: 50,
      pollMs: 1,
      platform: "linux",
      kill,
      probeLiveness: () => "alive",
      sleep: async () => {},
    }).then((evidence) => {
      expect(seen).toEqual(["SIGTERM"]);
      expect(seen).not.toContain("SIGQUIT");
      expect(evidence.outcome).toBe("postmaster-alive");
    });
  });

  it("writes the failure into the record so the refusal survives the process", async () => {
    await run({ mode: "fast", exitsAfter: Number.POSITIVE_INFINITY });
    expect(readClusterShutdownRecord(dataDir)).toMatchObject({
      mode: "fast",
      outcome: "postmaster-alive",
    });
  });
});

describe("it will not signal a pid it cannot prove is a postmaster (RUFU-929)", () => {
  it("sends nothing when no pid resolved", async () => {
    const { signals, evidence } = await run({ postmasterPid: null, mode: "fast" });
    expect(signals).toEqual([]);
    expect(evidence.outcome).toBe("postmaster-already-gone");
    expect(evidence.signalDelivered).toBe(false);
  });

  it("sends nothing for a pid the process table does not know", async () => {
    const { signals } = await run({ postmasterPid: 999_999, live: "dead", mode: "fast" });
    expect(signals).toEqual([]);
  });

  it("refuses rather than guessing when liveness is unprovable", async () => {
    // A recycled pid under an uninterpretable errno is exactly the case where
    // SIGQUIT would kill an unrelated process.
    const { signals, evidence } = await run({ live: "unknown", mode: "immediate" });
    expect(signals).toEqual([]);
    expect(evidence.outcome).toBe("postmaster-alive");
    expect(evidence.reason).toBe("postmaster liveness unprovable");
  });

  it("treats a postmaster that died before the signal as already gone", async () => {
    const esrch = Object.assign(new Error("no such process"), { code: "ESRCH" });
    const { signals, evidence } = await run({ mode: "fast", killThrows: esrch });
    expect(signals).toEqual(["SIGTERM"]);
    expect(evidence.outcome).toBe("postmaster-already-gone");
    expect(evidence.signalDelivered).toBe(false);
  });

  it("reports a real delivery failure without retrying", async () => {
    const eperm = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const { evidence } = await run({ mode: "fast", killThrows: eperm });
    expect(evidence.outcome).toBe("signal-failed");
    expect(evidence.signalDelivered).toBe(false);
  });
});

describe("platform that cannot take these signals (RUFU-929)", () => {
  it("reports platform-unsupported on win32 rather than faking a signal", async () => {
    // Windows has no SIGTERM/SIGQUIT for a postmaster. The caller's existing
    // `pg_ctl -m fast` path is the mode-named mechanism there.
    const { signals, evidence } = await deliverWin();
    expect(signals).toEqual([]);
    expect(evidence.outcome).toBe("platform-unsupported");
  });
});

async function deliverWin(): Promise<Harness> {
  const signals: NodeJS.Signals[] = [];
  const evidence = await deliverClusterShutdown({
    dataDir,
    postmasterPid: POSTMASTER,
    mode: "fast",
    platform: "win32",
    kill: (pid, signal) => {
      signals.push(signal);
      void pid;
    },
    probeLiveness: () => "alive",
    sleep: async () => {},
  });
  return { signals, evidence };
}
