/**
 * RUFU-929 Step 7 — the stop invariant measured against a real postmaster.
 *
 * The unit files reason about injected evidence. This file asks the question an
 * injected session cannot answer: when a SECOND real client backend is genuinely
 * attached to a real cluster, does the decision refuse? The outage was exactly
 * that state, and every layer between `pg_stat_activity` and the signal had to be
 * right for it to be caught — the census query, the reach classification, the
 * claim read, and the decision ladder.
 *
 * LANE SAFETY, mandated by the task's Symptom Verification:
 * The lane cluster is SHARED with every other `.pg.test.ts` in this directory.
 * Nothing here issues a shutdown, a restart, an OS signal, `pg_ctl`, or
 * `pg_terminate_backend` against it. Assertions are PRESENCE or LOWER BOUNDS
 * (`>=`), never exact census counts, because an exact count would move with
 * unrelated worker traffic — and a count widened until it cannot fail is not an
 * assertion. Where a stop would have to be aimed, the target is a throwaway
 * reporter process that this file spawned and can safely observe.
 *
 * @module __tests__/postgres/cluster-stop-evidence.pg.test
 */

import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
// `mkdtempSync` is imported from `node:fs` on purpose: the core vitest setup redirects
// it into a per-worker guarded root, so a temp data dir lands where the guard against
// touching live Fusion state can see it. `node:os`'s `tmpdir()` copy would not.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import postgres from "postgres";

import {
  PG_AVAILABLE,
  createEmptyPgTestDatabase,
} from "../../__test-utils__/pg-test-harness.js";
import { probeClusterClients } from "../../postgres/cluster-client-census.js";
import {
  decideClusterStopAction,
  type ClusterStopMode,
} from "../../postgres/cluster-ownership.js";

const describeWhenPg = PG_AVAILABLE ? describe : describe.skip;

/*
FNXC:ClusterClientCensus 2026-11-24-18:46 (RUFU-929):
Why the decision legs probe under a private name. `ownershipProbeBackends` is a
CLUSTER-WIDE count of sessions carrying `CLUSTER_CENSUS_APPLICATION_NAME`, and on
this lane another `.pg.test.ts` file runs in a parallel worker that holds exactly
such a session open (`cluster-client-census.pg.test.ts` names its peer probe on
purpose). Measured: a decision leg read `ownershipProbeBackends: 1` from that
sibling and answered `no-signal / peer-census-live` instead of the outage row's
`detach-leave-running`. The exclusion the product implements is correct — a real
peer census means a real concurrent decision — but a test cannot claim to be the
only census on a postmaster every test shares, in the same run as a file whose
subject is that very name. Asking under a name only this process uses makes the
column mean what the leg asserts (self-exclusion, provably zero) while every
client count stays a real cluster-wide read. The peer-probe refusal itself is
owned by the table-driven `peer-census-live` row in `cluster-ownership.test.ts`.
*/
let probeNameSeq = 0;
function privateProbeName(purpose: string): string {
  probeNameSeq += 1;
  return `fusion-cluster-census-e2e-${purpose}-${process.pid}-${probeNameSeq}`;
}

const children: ReturnType<typeof spawn>[] = [];
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const fn of cleanup.splice(0)) await fn().catch(() => undefined);
});

/**
 * A live process that reports any termination signal it received.
 *
 * Stands in for a postmaster wherever a test would otherwise have to point a
 * signal at the shared lane cluster: the assertion "nothing was signalled" needs
 * a witness that would have noticed.
 */
function spawnSignalReporter(): {
  pid: number;
  received: () => string[];
} {
  const child = spawn(
    "sh",
    [
      "-c",
      'trap "echo GOT-INT" INT; trap "echo GOT-TERM" TERM; trap "echo GOT-QUIT" QUIT; echo READY; while :; do sleep 0.05; done',
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  children.push(child);
  const lines: string[] = [];
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) if (line.trim() && line.trim() !== "READY") lines.push(line.trim());
  });
  return { pid: child.pid as number, received: () => [...lines] };
}

describeWhenPg("stop decision over a real cluster with a real second client (RUFU-929)", () => {
  it("refuses the stop on every mode while another backend is attached", async () => {
    const holder = await createEmptyPgTestDatabase("fusion_e2e_hold");
    cleanup.push(holder.drop);
    // A session this process does not own from the decision's point of view: in
    // production it is the surviving dashboard's pooled backend, and the outage
    // was a stop issued while it stood.
    const foreign = postgres(holder.testUrl, {
      max: 1,
      // Set as a connection parameter, the way `connection.ts` sets it. Passed as
      // a top-level option postgres.js would silently drop, and the census reads
      // the name the SERVER reports, not the one the caller intended.
      connection: { application_name: "fusion-e2e-foreign-holder" },
      onnotice: () => {},
    });
    cleanup.push(async () => {
      await foreign.end({ timeout: 2 }).catch(() => undefined);
    });
    await foreign`SELECT 1`;

    const census = await probeClusterClients(holder.testUrl, {
      applicationName: privateProbeName("foreign"),
      connectTimeoutSeconds: 5,
    });
    expect(census.reach).toBe("ready");
    // Lower bound, not an equality: the lane is shared, so unrelated workers may
    // be attached too. `>= 1` is the claim that cannot be true by accident.
    expect(census.liveClientBackends).toBeGreaterThanOrEqual(1);

    /*
    The operator's mode names HOW a permitted stop is delivered. It is never an
    answer to "somebody else is using this database", so `immediate` — the harshest
    mode a configuration can select — must still walk away here. A mode that could
    outvote a live client would put the outage one environment value away.
    */
    for (const mode of ["auto", "fast", "immediate"] satisfies ClusterStopMode[]) {
      const decision = decideClusterStopAction({
        mode,
        ownsProcess: true,
        claimState: "mine",
        census,
      });
      expect(decision.action, `mode ${mode}`).toBe("detach-leave-running");
      expect(decision.reason, `mode ${mode}`).toBe("foreign-client-backends-live");
    }

    // The operator pin that forbids signalling at all outranks everything above,
    // including the presence of evidence that would otherwise license a stop.
    const pinned = decideClusterStopAction({
      mode: "never",
      ownsProcess: true,
      claimState: "mine",
      census,
    });
    expect(pinned.action).toBe("no-signal");
    expect(pinned.reason).toBe("mode-never");
  });

  it("names a Fusion-named backend as ours, from the cluster's own view", async () => {
    // The census must distinguish "a Fusion process is connected" from "a
    // stranger is connected", because that distinction is what lets an ordinary
    // shutdown of an idle cluster proceed at all. The application_name the pools
    // carry is the only thing that makes it readable, and this proves the real
    // server reports it the way the census query reads it.
    const mine = await createEmptyPgTestDatabase("fusion_e2e_named");
    cleanup.push(mine.drop);
    const session = postgres(mine.testUrl, {
      max: 1,
      // A connection parameter, not a top-level option: see the holder above.
      connection: { application_name: "fusion-runtime-e2e" },
      onnotice: () => {},
    });
    cleanup.push(async () => {
      await session.end({ timeout: 2 }).catch(() => undefined);
    });
    await session`SELECT 1`;

    const census = await probeClusterClients(mine.testUrl, {
      applicationName: privateProbeName("named"),
      connectTimeoutSeconds: 5,
    });

    expect(census.reach).toBe("ready");
    expect(census.fusionClientBackends).toBeGreaterThanOrEqual(1);
    // A census session must never be counted as a client of interest. Asked under
    // a name this process alone uses, the column can only report this session, so
    // zero here IS the self-exclusion (`pid <> pg_backend_pid()`) rather than a
    // claim that no other Fusion process is probing right now — which this shared
    // lane cannot support. See `privateProbeName` for the measured collision.
    expect(census.ownershipProbeBackends).toBe(0);
  });

  it("classifies a cluster that has stopped answering as unreachable, not as empty", async () => {
    // `reach` is the field a consumer must branch on. A closed port returns zero
    // counts, and reading those zeros as "nobody is connected" is what licenses a
    // signal against whatever the data directory is about to become.
    const census = await probeClusterClients("postgresql://fusion:fusion@127.0.0.1:1/postgres");

    expect(census.reach).toBe("unreachable");
    expect(census.liveClientBackends).toBe(0);
    const decision = decideClusterStopAction({
      mode: "auto",
      ownsProcess: true,
      claimState: "mine",
      census,
    });
    // Unreachable means nothing is listening, so an owned postmaster can still be
    // brought down; the reason must say the census proved nothing about clients.
    expect(decision.action).toBe("stop-fast");
    expect(decision.reason).toBe("cluster-unreachable");
  });
});

describeWhenPg("a hard-killed holder's claim is reclaimed while the cluster keeps serving (RUFU-929)", () => {
  it("takes over the record of a SIGKILLed process and signals nothing", async () => {
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { claimClusterOwnership, probeProcessLiveness, readClusterClaim } = await import(
      "../../postgres/cluster-ownership.js"
    );

    const dataDir = mkdtempSync(join(tmpdir(), "fusion-e2e-reclaim-"));
    cleanup.push(async () => {
      rmSync(dataDir, { recursive: true, force: true });
    });
    writeFileSync(join(dataDir, "PG_VERSION"), "15\n");

    const postmaster = spawnSignalReporter();
    const holder = spawn("sleep", ["30"]);
    children.push(holder);
    const holderPid = holder.pid as number;

    // The record a killed process leaves behind, written by that process while it
    // was alive and naming the postmaster it was serving.
    const leftBehind = claimClusterOwnership(dataDir, {
      pid: holderPid,
      postmasterPid: postmaster.pid,
      port: 55432,
      instanceToken: "killed-holder-token",
    });
    expect(leftBehind.outcome).toBe("claimed");

    // SIGKILL, the one exit that runs no teardown and no `stop()`.
    holder.kill("SIGKILL");
    await new Promise<void>((resolve) => holder.on("exit", () => resolve()));

    expect(probeProcessLiveness(holderPid)).toBe("dead");
    const beforeReclaim = readClusterClaim(dataDir, "a-different-process");
    expect(beforeReclaim.state).toBe("dead-foreign");

    const reclaim = claimClusterOwnership(dataDir, {
      postmasterPid: postmaster.pid,
      port: 55432,
      instanceToken: "the-next-process-token",
    });
    expect(reclaim.outcome).toBe("took-over-dead-holder");
    expect(readClusterClaim(dataDir, "the-next-process-token").state).toBe("mine");

    // The reclaim joined a cluster rather than restarting one: the postmaster it
    // now records received no signal of any kind.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(postmaster.received()).toEqual([]);
  });
});
