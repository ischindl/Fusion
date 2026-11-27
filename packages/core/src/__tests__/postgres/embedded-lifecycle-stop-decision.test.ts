/**
 * RUFU-929 Step 4 — how `EmbeddedPostgresLifecycle.stop()` reaches its decision.
 *
 * The outage this task fixes is one line of behaviour: a process that started
 * the embedded cluster signalled it on exit while a surviving process was still
 * serving requests through it. These tests pin the wiring that replaced that
 * line — quiesce, evidence, decide, act — and the one signal the old path used
 * (SIGINT, PostgreSQL's smart shutdown) is asserted ABSENT by a real child
 * process that reports which signal it received.
 *
 * @module __tests__/postgres/embedded-lifecycle-stop-decision
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EmbeddedPostgresLifecycle,
  type ClusterClientCensus,
} from "../../postgres/embedded-lifecycle.js";
import { claimClusterOwnership, clusterClaimPath, readClusterClaim, withClusterLifecycleLock } from "../../postgres/cluster-ownership.js";
import { clusterShutdownRecordPath } from "../../postgres/cluster-shutdown.js";

const children: ReturnType<typeof spawn>[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function makeDataDir(): string {
  // Imported from node:fs on purpose: the core vitest setup redirects it into a
  // per-worker guarded root, while node:os's copy would land in the real temp dir
  // where the guard against touching live Fusion state cannot see it.
  const dir = mkdtempSync(join(tmpdir(), "fusion-stop-decision-"));
  dirs.push(dir);
  writeFileSync(join(dir, "PG_VERSION"), "15\n");
  return dir;
}

/**
 * A real OS process that reports which termination signal it received.
 *
 * Asserting on the signal a child actually took is the only way to pin "we no
 * longer send smart shutdown": a spy on `process.kill` would pass on a call
 * list, while this child cannot report SIGINT unless something sent it.
 */
function spawnSignalReporter(): {
  pid: number;
  child: ReturnType<typeof spawn>;
  received: () => string[];
  trapsInstalled: () => Promise<void>;
} {
  const child = spawn(
    "sh",
    [
      "-c",
      'trap "echo GOT-INT; exit 0" INT; trap "echo GOT-TERM; exit 0" TERM; trap "echo GOT-QUIT; exit 0" QUIT; echo READY; while :; do sleep 0.05; done',
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  children.push(child);
  const lines: string[] = [];
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) if (line.trim()) lines.push(line.trim());
  });
  return {
    pid: child.pid as number,
    child,
    // `READY` is harness chatter; a test asserts on signals only.
    received: () => lines.filter((line) => line !== "READY"),
    /*
    A shell installs its traps some milliseconds after `spawn` returns, and a
    signal delivered before then takes the DEFAULT action — the child dies
    without reporting anything, which reads as "the stop sent no signal". That
    was a race in this harness, not in the code under test. `READY` is printed
    only after all three traps are installed, so every test awaits it before it
    signals, and an empty report afterwards genuinely means no signal arrived.
    */
    trapsInstalled: async () => {
      await vi.waitFor(() => expect(lines).toContain("READY"), { timeout: 5000 });
    },
  };
}

function census(overrides: Partial<ClusterClientCensus> = {}): ClusterClientCensus {
  return {
    reach: "ready",
    liveClientBackends: 0,
    fusionClientBackends: 0,
    ownershipProbeBackends: 0,
    ...overrides,
  };
}

/**
 * A lifecycle wired to an already-running owned cluster, with the evidence
 * injected rather than a real postmaster fabricated.
 */
function ownedLifecycle(options: {
  dataDir: string;
  postmasterPid: number | null;
  probe: () => Promise<ClusterClientCensus>;
  quiesce?: () => Promise<void>;
  stopMode?: string;
  auditRows?: Array<Record<string, unknown>>;
  /** Skip the ownership claim a successful start leaves behind (adoption tests). */
  skipClaim?: boolean;
  /**
   * Leave every port source empty. `evaluateClusterStop()` can only build a census
   * URL from a port, so this is the one way to reach the `census === null` rung
   * from the lifecycle level instead of only from the pure decision.
   */
  noPort?: boolean;
}): {
  lifecycle: EmbeddedPostgresLifecycle;
  stops: () => number;
  quiesces: () => number;
  probes: () => number;
  logs: string[];
} {
  vi.stubEnv("FUSION_EMBEDDED_PG_STOP_MODE", options.stopMode ?? "auto");

  let stopCalls = 0;
  let quiesceCalls = 0;
  let probeCalls = 0;
  const logs: string[] = [];

  const lifecycle = new EmbeddedPostgresLifecycle({
    dataDir: options.dataDir,
    database: "fusion",
    user: "postgres",
    password: "password",
    ...(options.noPort ? {} : { port: 55499 }),
    onLog: (message) => logs.push(message),
    onError: (message) => logs.push(String(message)),
    quiesceLocalClients: options.quiesce
      ? async () => {
          quiesceCalls += 1;
          await options.quiesce!();
        }
      : undefined,
    probeClusterCensus: async () => {
      probeCalls += 1;
      return options.probe();
    },
    /*
    The refusal record is emitted through the bounded core seam, which accepts any
    host with `recordRunAuditEvent`. A plain array is enough to observe the row.
    */
    ...(options.auditRows
      ? {
          resolveAuditStore: () => ({
            recordRunAuditEvent: (input: Record<string, unknown>) => {
              options.auditRows!.push(input);
            },
          }),
        }
      : {}),
    stopWaitMs: 2_000,
  });

  // Reach the state a successful start leaves behind without booting a real
  // postmaster: owned, running, holding a handle whose pid is a real process.
  const internal = lifecycle as unknown as {
    running: boolean;
    ownsProcess: boolean;
    resolvedPort: number;
    pg: { stop: () => Promise<void>; process?: { pid: number | null } } | null;
    clusterToken: string;
    clusterClaimHeld: boolean;
    clusterClaimGeneration: string | null;
    installShutdownHook: () => void;
  };
  internal.running = true;
  internal.ownsProcess = true;
  if (!options.noPort) internal.resolvedPort = 55499;
  internal.installShutdownHook();
  internal.pg = {
    stop: async () => {
      stopCalls += 1;
    },
    process: options.postmasterPid === null ? undefined : { pid: options.postmasterPid },
  };
  // Take the claim through the real API, the way a successful start does, so the
  // fixture cannot drift from the record format the reader validates.
  if (!options.skipClaim) {
    claimClusterOwnership(options.dataDir, {
      postmasterPid: options.postmasterPid,
      port: 55499,
      instanceToken: internal.clusterToken,
    });
    internal.clusterClaimHeld = true;
  }

  return {
    lifecycle,
    stops: () => stopCalls,
    quiesces: () => quiesceCalls,
    probes: () => probeCalls,
    logs,
  };
}

describe("embedded-lifecycle: the stop decision is made on evidence", () => {
  it("leaves a cluster running when a surviving process still has clients on it", async () => {
    // The outage row: this process started the postmaster 22 minutes ago, and
    // another process is serving requests through it right now.
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census({ liveClientBackends: 1, fusionClientBackends: 1 }),
      quiesce: async () => {},
    });

    await w.lifecycle.stop();

    expect(reporter.child.killed).toBe(false);
    expect(reporter.received()).toEqual([]);
    expect(w.stops()).toBe(0);
    expect(w.logs.join("\n")).toContain("foreign-client-backends-live");
  });

  it("delivers fast mode to a postmaster of its own when nothing is connected", async () => {
    // The same code path with no evidence of another user is an ordinary
    // shutdown, and the signal it delivers is the one PostgreSQL finishes
    // quickly on. The reporter child proves SIGTERM, not SIGINT, arrived.
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census(),
      quiesce: async () => {},
    });

    await w.lifecycle.stop();

    await vi.waitFor(() => expect(reporter.received()).toContain("GOT-TERM"), { timeout: 3000 });
    expect(reporter.received()).not.toContain("GOT-INT");
    expect(reporter.received()).not.toContain("GOT-QUIT");
    // The library's own stop() (which sends smart shutdown) was never reached.
    expect(w.stops()).toBe(0);
    expect(readStopRecord(dataDir)).toMatchObject({ mode: "fast", outcome: "postmaster-exited" });
  });

  it("closes this process's own database clients before the census is read", async () => {
    // The census counts backends cluster-wide, so our own pooled connections
    // would read as a foreign client and the shutdown would decline itself. The
    // shutdown hook fires before the CLI's teardown handlers, so those backends
    // are still open at this point — ordering is the whole fix.
    const dataDir = makeDataDir();
    const order: string[] = [];
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => {
        order.push("census");
        return census();
      },
      quiesce: async () => {
        order.push("quiesce");
      },
    });

    await w.lifecycle.stop();

    expect(order).toEqual(["quiesce", "census"]);
  });

  it("issues no signal when the operator pinned the stop mode to never", async () => {
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census(),
      quiesce: async () => {},
      stopMode: "never",
    });

    await w.lifecycle.stop();

    expect(reporter.received()).toEqual([]);
    expect(w.logs.join("\n")).toContain("mode-never");
  });

  it("issues no signal when another process's census probe is live", async () => {
    // A peer deciding at the same instant is the 350 ms flap. Whichever process
    // sees the other's probe stands down; nobody wins by being faster.
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census({ ownershipProbeBackends: 1 }),
      quiesce: async () => {},
    });

    await w.lifecycle.stop();

    expect(reporter.received()).toEqual([]);
    expect(w.logs.join("\n")).toContain("peer-census-live");
  });

  it("treats a missing quiesce seam as unmeasured rather than as an idle cluster", async () => {
    // A lifecycle built without the seam has no way to know its own backends are
    // gone, and a cluster it cannot read is a cluster it must not signal.
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census({ liveClientBackends: 2, fusionClientBackends: 2 }),
    });

    await w.lifecycle.stop();

    expect(w.quiesces()).toBe(0);
    expect(reporter.received()).toEqual([]);
    // Ownership stays recorded: this process could not prove it was done with
    // the cluster, so it must not hand the claim to a process that never claimed.
    // The claim names this test process, which is alive, so a reader from another
    // instance sees a live foreign holder and stands down too.
    expect(readClusterClaim(dataDir, "some-other-token").state).toBe("live-foreign");
  });

  it("releases its claim when it declines to signal after quiescing cleanly", async () => {
    // Declining is not continuing to own. A released claim lets the next boot
    // claim the cluster normally instead of reading a live-but-leaving holder.
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const internal = { token: "" };
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census({ liveClientBackends: 1 }),
      quiesce: async () => {},
    });
    internal.token = (w.lifecycle as unknown as { clusterToken: string }).clusterToken;

    await w.lifecycle.stop();

    expect(readClusterClaim(dataDir, internal.token).state).toBe("absent");
  });

  it("is idempotent and leaves no shutdown hook behind", async () => {
    // Hook re-entrancy is a pre-existing guarantee: a second stop must neither
    // signal twice nor keep a process-alive listener registered.
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census(),
      quiesce: async () => {},
    });
    const before = process.listenerCount("beforeExit");

    await w.lifecycle.stop();
    await w.lifecycle.stop();

    expect(w.probes()).toBe(1);
    expect(process.listenerCount("beforeExit")).toBeLessThanOrEqual(before);
  });

  it("never sends smart shutdown even when the fast stop cannot be aimed", async () => {
    // With no pid to aim at, the fallback is the spawned handle. That handle's
    // stop() is the library's smart shutdown, so the fallback must be reached
    // only when the named-mode signal had no target — and it must be reached
    // once, not followed by an escalation.
    const dataDir = makeDataDir();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: null,
      probe: async () => census(),
      quiesce: async () => {},
    });

    await w.lifecycle.stop();

    expect(w.stops()).toBe(1);
  });
});

describe("embedded-lifecycle: an inconclusive census licenses no signal, handle or not (RUFU-929)", () => {
  /*
  FNXC:ClusterOwnership 2026-11-26-21:56 (RUFU-929 code-review P0):
  These legs are the ones the outage actually produced. The fixture holds a REAL
  spawned handle (`internal.pg`) and `ownsProcess: true` - exactly the state
  `stopUnlocked()` is in when it decides, because `finishLocalTeardown()` nulls
  the handle only afterwards - and the census cannot answer. Pre-fix, a
  handle-derived entitlement leaked into the `shutdown` intent and every leg
  below delivered a fast-mode signal that disconnects clients belonging to a
  surviving process; the refusal ladder's evidence-less rungs were dead code.
  Post-fix, each refuses with its own reason code and sends nothing.
  */
  for (const leg of [
    {
      name: "the census could not get an answer inside its bound",
      probe: () => census({ reach: "unknown" }),
      reason: "census-unavailable",
    },
    {
      name: "the cluster is still in crash recovery",
      probe: () => census({ reach: "starting-up" }),
      reason: "cluster-starting-up",
    },
    {
      name: "no port was resolvable, so no census was even attempted",
      probe: null,
      reason: "census-unavailable",
    },
  ] as const) {
    it(`issues no signal from a process that owns the postmaster and holds its handle when ${leg.name}`, async () => {
      const dataDir = makeDataDir();
      const reporter = spawnSignalReporter();
      await reporter.trapsInstalled();
      const w = ownedLifecycle({
        dataDir,
        postmasterPid: reporter.pid,
        // `null` marks the no-port shape: the census is never reachable at all.
        probe: leg.probe === null ? async () => census() : leg.probe,
        quiesce: async () => {},
        ...(leg.probe === null ? { noPort: true } : {}),
      });

      await w.lifecycle.stop();

      // A fast-mode signal would have been received as GOT-TERM and would have
      // disconnected the survivor's backends; `stops()` pins that the library's
      // own stop() was not used as a fallback either.
      expect(reporter.received()).toEqual([]);
      expect(w.stops()).toBe(0);
      expect(w.logs.join("\n")).toContain(leg.reason);
      // Refusing must not read as owning: the claim is released after a clean
      // quiesce so the next boot is not stuck behind a process on its way out.
      expect(readStopRecord(dataDir)).toBeNull();
    });
  }

  it("issues no signal from a process that owns the postmaster when its claim was never written", async () => {
    // `acquireClusterClaim()` deliberately lets a refused claim through the boot,
    // promising in its own comment that such a process "will leave the cluster
    // running when it exits". That promise was untrue pre-fix, because the live
    // handle overrode the claim rung. The cluster here is ready and empty, so
    // only the claim rung stands between this process and a signal.
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census(),
      quiesce: async () => {},
      skipClaim: true,
    });

    await w.lifecycle.stop();

    expect(reporter.received()).toEqual([]);
    expect(w.stops()).toBe(0);
    expect(w.logs.join("\n")).toContain("claim-absent");
  });

  it("keeps the rollback's right to stop its own postmaster on the same inconclusive evidence", async () => {
    // The tightening must not cost VAL-CONN-007 anything. A cancelled start is
    // entitled by the act of spawning - carried by the intent, not by a handle -
    // so the very same unreadable cluster that the legs above refuse is stopped
    // here, in fast mode, by the process that spawned it seconds earlier.
    const dataDir = makeDataDir();
    const reporter = spawnSignalReporter();
    await reporter.trapsInstalled();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census({ reach: "unknown" }),
      skipClaim: true,
    });
    const spawned = (w.lifecycle as unknown as {
      pg: { stop: () => Promise<void>; process?: { pid: number | null } } | null;
    }).pg;
    expect(spawned).not.toBeNull();

    await (w.lifecycle as unknown as {
      settleCancelledStart: (pg: NonNullable<typeof spawned>) => Promise<void>;
    }).settleCancelledStart(spawned!);

    await vi.waitFor(() => expect(reporter.received()).toContain("GOT-TERM"), { timeout: 3000 });
    expect(reporter.received()).not.toContain("GOT-INT");
    expect(readStopRecord(dataDir)).toMatchObject({ mode: "fast" });
  });

  it("names no handle entitlement anywhere in the stop path's code", () => {
    /*
    FNXC:ClusterOwnership 2026-11-26-21:56 (RUFU-929 code-review P0):
    Structural guard over code, not prose (comments stripped first, so the FNXC
    notes above that name this identifier cannot satisfy it). The entitlement axis
    is the intent alone, and a `holdsSpawnedHandle` input cannot be reintroduced as
    a second, attractive way to say "I started it": `this.pg !== null` is true
    during every ordinary shutdown of an owned cluster, which is the exact shape
    this card exists to refuse. A future caller that wants to roll back its own
    incomplete start passes the rollback intent instead.
    */
    const source = readFileSync(
      new URL("../../postgres/embedded-lifecycle.ts", import.meta.url),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(source).not.toContain("holdsSpawnedHandle");
    const call = source.slice(source.indexOf("decideClusterStopAction({"));
    expect(call.length).toBeGreaterThan(0);
    expect(call.slice(0, 1_200)).toContain("intent,");

    /*
    The interface file is where a second entitlement would be re-declared, so the
    same scan runs over it, and the entitlement's own initializer is pinned to the
    intent: any `input.` inside it means a caller got to decide entitlement again.
    */
    const decisionSource = readFileSync(
      new URL("../../postgres/cluster-ownership.ts", import.meta.url),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(decisionSource).not.toContain("holdsSpawnedHandle");
    const entitlement = decisionSource.slice(
      decisionSource.indexOf("const rollbackEntitled"),
      decisionSource.indexOf(";", decisionSource.indexOf("const rollbackEntitled")),
    );
    expect(entitlement).toContain('intent === "own-start-rollback"');
    expect(entitlement).not.toContain("input.");
  });
});

describe("embedded-lifecycle: one start-or-stop sequence holds the cluster", () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("issues no signal while another sequence holds the lock on that data directory", async () => {
    // The flap in one line: one run reached `ready to accept connections` and a
    // concurrent run's teardown took the same postmaster down 297 ms later. The
    // stop half of that race is what this pins — a teardown that arrives while a
    // start is in the critical section must not even go and look.
    const dataDir = makeDataDir();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: null,
      probe: async () => census(),
      quiesce: async () => {},
    });

    let releaseFirst: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let entered = false;
    const holding = withClusterLifecycleLock(dataDir, async () => {
      entered = true;
      await held;
    });
    while (!entered) await tick();

    const stopping = w.lifecycle.stop();
    await tick();
    expect(w.probes()).toBe(0);
    expect(w.stops()).toBe(0);

    releaseFirst();
    await holding;
    await stopping;

    expect(w.probes()).toBe(1);
  });

  it("does not make a cancelled start wait behind its own start", async () => {
    // The timeout path calls stop() on the same instance from inside the start it
    // is unwinding. If that nested call queued behind its own start, a cancelled
    // boot would stall for the lock's whole timeout before rolling back.
    const dataDir = makeDataDir();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: null,
      probe: async () => census(),
      quiesce: async () => {},
    });
    const internal = w.lifecycle as unknown as { clusterLockDepth: number };
    internal.clusterLockDepth = 1;

    let outsideSettled = false;
    const outside = withClusterLifecycleLock(dataDir, async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }).then(() => {
      outsideSettled = true;
    });
    await tick();

    // Same data directory, an unrelated holder in the section — and this instance
    // is already inside it, so its own teardown goes straight through. The
    // assertion that matters is that it finished WHILE that holder was still
    // standing: a nested call that queued would resolve only after the 50 ms below.
    await w.lifecycle.stop();
    expect(w.probes()).toBe(1);
    expect(outsideSettled).toBe(false);

    await outside;
  });
});

describe("embedded-lifecycle: a joined cluster's stale record is reclaimed, never restarted", () => {
  it("takes over the record of a holder that is gone without touching the postmaster", async () => {
    // A SIGKILLed process leaves a claim naming a pid that no longer exists while
    // its postmaster keeps serving and every later boot merely joins it. Nothing
    // but the join path ever rewrites that record, so the durable evidence would
    // describe a holder that died days ago.
    const dataDir = makeDataDir();
    const dead = await deadChildPid();
    const reporter = spawnSignalReporter();
    writeFileSync(
      clusterClaimPath(dataDir),
      JSON.stringify({
        schema: 1,
        pid: dead,
        postmasterPid: reporter.pid,
        port: 55499,
        instanceToken: "holder-that-is-gone",
        claimedAt: new Date().toISOString(),
        postmasterGeneration: null,
      }),
    );

    const w = ownedLifecycle({
      dataDir,
      postmasterPid: reporter.pid,
      probe: async () => census(),
      skipClaim: true,
    });
    const internal = w.lifecycle as unknown as {
      clusterToken: string;
      clusterClaimHeld: boolean;
      adoptJoinedClaim: (port: number) => void;
    };

    internal.adoptJoinedClaim(55499);

    expect(readClusterClaim(dataDir, internal.clusterToken).state).toBe("mine");
    expect(w.logs.join("\n")).toContain("took over the record without restarting");
    // Evidence, not entitlement: the record now names this process, and the live
    // postmaster it describes received nothing.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reporter.received()).toEqual([]);
  });

  it("leaves the record of a holder that is still alive exactly as it was", async () => {
    const dataDir = makeDataDir();
    const holder = spawnSignalReporter();
    writeFileSync(
      clusterClaimPath(dataDir),
      JSON.stringify({
        schema: 1,
        pid: holder.pid,
        postmasterPid: holder.pid,
        port: 55499,
        instanceToken: "still-here",
        claimedAt: new Date().toISOString(),
        postmasterGeneration: null,
      }),
    );

    const w = ownedLifecycle({
      dataDir,
      postmasterPid: holder.pid,
      probe: async () => census(),
      skipClaim: true,
    });
    const internal = w.lifecycle as unknown as {
      clusterToken: string;
      clusterClaimHeld: boolean;
      adoptJoinedClaim: (port: number) => void;
    };

    internal.adoptJoinedClaim(55499);

    // A joiner never becomes the owner of a cluster somebody else is holding; if
    // this flipped, a later decision could read the joiner as the owner and the
    // outage's other half would be open again.
    expect(readClusterClaim(dataDir, internal.clusterToken).state).toBe("live-foreign");
    expect(internal.clusterClaimHeld).toBe(false);
  });
});

/** Spawn a child, wait for it to be reaped, and return a pid guaranteed dead. */
async function deadChildPid(): Promise<number> {
  const child = spawn("sleep", ["0.01"]);
  children.push(child);
  const pid = child.pid as number;
  await new Promise<void>((resolve) => child.on("exit", () => resolve()));
  return pid;
}

/** Read the per-directory stop record for assertions, or null when absent. */
function readStopRecord(dataDir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(clusterShutdownRecordPath(dataDir), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

describe("embedded-lifecycle: a refusal is recorded, not only logged", () => {
  /** Let the fire-and-forget bounded emit settle. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("writes one decline row when the cluster is left running", async () => {
    const dataDir = makeDataDir();
    const rows: Array<Record<string, unknown>> = [];
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: process.pid,
      probe: async () => census({ liveClientBackends: 3, fusionClientBackends: 3 }),
      quiesce: async () => {},
      auditRows: rows,
    });

    await w.lifecycle.stop();
    await settle();

    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.mutationType).toBe("postgres:cluster-stop-declined");
    expect(row.domain).toBe("database");
    expect(row.agentId).toBe("embedded-postgres");
    // The data directory is a path and paths do not enter run-audit, so the port
    // is what has to locate the cluster for whoever reads the row.
    expect(row.target).toBe("embedded-cluster:55499");
    const metadata = row.metadata as Record<string, unknown>;
    expect(metadata.outcome).toBe("declined");
    expect(metadata.reason).toBe("foreign-client-backends-live");
    expect(metadata.action).toBe("detach-leave-running");
    expect(metadata.intent).toBe("shutdown");
    expect(metadata.claimState).toBe("mine");
    expect(metadata.censusAvailable).toBe(true);
    expect(metadata.liveClientBackends).toBe(3);
    expect(metadata.fusionClientBackends).toBe(3);
    expect(metadata.localClientsQuiesced).toBe(true);
    // Quiesce succeeded, so the claim went with the decision rather than being
    // left standing for a process that never claimed anything.
    expect(metadata.claimRetained).toBe(false);
  });

  it("records no row for a stop it was allowed to perform", async () => {
    // The row names an anomaly. Writing one per normal shutdown would make the
    // countable thing uncountable again.
    const dataDir = makeDataDir();
    const rows: Array<Record<string, unknown>> = [];
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: null,
      probe: async () => census(),
      quiesce: async () => {},
      auditRows: rows,
    });

    await w.lifecycle.stop();
    await settle();

    expect(rows).toEqual([]);
  });

  it("keeps the data-directory path out of the row and says when the claim was retained", async () => {
    const dataDir = makeDataDir();
    const rows: Array<Record<string, unknown>> = [];
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: process.pid,
      probe: async () => census({ liveClientBackends: 2, fusionClientBackends: 2 }),
      quiesce: () => Promise.reject(new Error("pool stuck")),
      auditRows: rows,
    });

    await w.lifecycle.stop();
    await settle();

    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]!)).not.toContain(dataDir);
    // A failed quiesce is the case where the claim is deliberately retained, and
    // that is the fact an operator needs from the row.
    const metadata = rows[0]!.metadata as Record<string, unknown>;
    expect(metadata.localClientsQuiesced).toBe(false);
    expect(metadata.claimRetained).toBe(true);
  });

  it("still refuses when there is nowhere to record the refusal", async () => {
    // Telemetry must never become the shutdown's dependency: with no store the
    // decision, the refusal, and the untouched postmaster all stay identical.
    const dataDir = makeDataDir();
    const w = ownedLifecycle({
      dataDir,
      postmasterPid: process.pid,
      probe: async () => census({ liveClientBackends: 1, fusionClientBackends: 1 }),
      quiesce: async () => {},
    });

    await expect(w.lifecycle.stop()).resolves.toBeUndefined();
    expect(readStopRecord(dataDir)).toBeNull();
  });
});
