/**
 * RUFU-929 — the census against a real postmaster, over the loopback socket.
 *
 * The unit file (`cluster-client-census.test.ts`) proves the refusal classes and
 * the credential hygiene against an injected session. This file proves the one
 * thing an injected session cannot: that `pg_stat_activity` really reports a
 * backend this session did not open, that the cluster-wide scope really spans
 * databases, and that a peer census session is really identified by name.
 *
 * ISOLATION AND LANE SAFETY, both mandated by the task's Symptom Verification:
 * The lane cluster is SHARED. `pg-test-harness.ts` isolates by CREATE/DROP
 * DATABASE over ONE postmaster, so every `.pg.test.ts` file in this directory is
 * a concurrent client of the same postmaster this census reads. Therefore:
 *  - every assertion here is a PRESENCE or a LOWER BOUND (`>=`), never an exact
 *    cluster census. An exact count would fail whenever an unrelated worker holds
 *    a backend, and would be vacuous the moment it was widened to tolerate that.
 *  - this file issues NO shutdown, NO restart, NO OS signal, NO `pg_ctl`, and NO
 *    `pg_terminate_backend` against the lane cluster. It only SELECTs. The
 *    stop-path tests that must observe a delivered shutdown mode drive an
 *    injected recording stop-delivery seam instead, in
 *    `embedded-cluster-stop-decision.test.ts`.
 *  - the probe-name SUBTRACTION itself (a peer census counted in
 *    `ownershipProbeBackends` and absent from `liveClientBackends`) is pinned by
 *    the SQL-predicate assertions in the unit file rather than by a differential
 *    count here: on a shared postmaster the two samples of such a differential
 *    would each move with unrelated traffic, so the count could only be flaky or
 *    widened into vacuity. What IS observable here is that the peer is named.
 */
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";

import {
  createEmptyPgTestDatabase,
  PG_AVAILABLE,
  pgDescribe,
} from "../../__test-utils__/pg-test-harness.js";
import {
  CLUSTER_CENSUS_APPLICATION_NAME,
  probeClusterClients,
} from "../../postgres/cluster-client-census.js";

const describeWhenPg = PG_AVAILABLE ? describe : describe.skip;

describeWhenPg("cluster client census over a real postmaster (RUFU-929)", () => {
  const sessions: postgres.Sql[] = [];
  const drops: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const s of sessions.splice(0)) await s.end({ timeout: 2 }).catch(() => undefined);
    for (const d of drops.splice(0)) await d().catch(() => undefined);
  });

  it("counts a client backend that the census session did not open, across databases", async () => {
    const holderDb = await createEmptyPgTestDatabase("fusion_census_hold");
    drops.push(holderDb.drop);

    // A separately-opened session held across the census. In production this is
    // the surviving Fusion process's pooled backend; the outage was precisely
    // that nobody could see it.
    const hold = postgres(holderDb.testUrl, {
      max: 1,
      // `application_name` is a connection parameter: postgres.js forwards
      // whatever is under `connection` in the startup packet and ignores an
      // unrecognised top-level key. Set it at the top level and the backend
      // reports the server default, the census sees a client it cannot name,
      // and this leg asserts against a fixture that never existed. Same
      // nesting production uses at `connection.ts:280`.
      connection: { application_name: "fusion-runtime:census-holder" },
      onnotice: () => {},
    });
    sessions.push(hold);
    await hold`SELECT 1`;

    // The census attaches to a DIFFERENT database of the same postmaster. A
    // census filtered to its own database would report zero clients and the
    // shutdown would proceed onto a cluster still in use.
    const probeDb = await createEmptyPgTestDatabase("fusion_census_probe");
    drops.push(probeDb.drop);
    const census = await probeClusterClients(probeDb.testUrl, { connectTimeoutSeconds: 5 });

    expect(census.reach).toBe("ready");
    expect(census.liveClientBackends).toBeGreaterThanOrEqual(1);
    expect(census.fusionClientBackends).toBeGreaterThanOrEqual(1);
    expect(census.fusionClientBackends).toBeLessThanOrEqual(census.liveClientBackends);
  });

  it("identifies a peer census session by name so two simultaneous censuses cannot each wait forever", async () => {
    const db = await createEmptyPgTestDatabase("fusion_census_peer");
    drops.push(db.drop);

    const peer = postgres(db.testUrl, {
      max: 1,
      // Nesting rule as above: the peer probe is only identifiable by name if
      // its name actually reaches the server.
      connection: { application_name: CLUSTER_CENSUS_APPLICATION_NAME },
      onnotice: () => {},
    });
    sessions.push(peer);
    await peer`SELECT 1`;

    const census = await probeClusterClients(db.testUrl, { connectTimeoutSeconds: 5 });

    expect(census.reach).toBe("ready");
    expect(census.ownershipProbeBackends).toBeGreaterThanOrEqual(1);
  });

  it("answers a refusal class instead of throwing when nothing is listening", async () => {
    // Port 1 on loopback refuses instantly. No lane cluster is involved: this
    // targets a port the lane server cannot occupy, so the case stays honest
    // whether or not a lane is up.
    const census = await probeClusterClients("postgresql://postgres:pw@127.0.0.1:1/postgres", {
      connectTimeoutSeconds: 2,
    });
    expect(census.reach).toBe("unreachable");
    expect(census.liveClientBackends).toBe(0);
  });
});
