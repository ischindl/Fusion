/**
 * RUFU-929 — the census evidence layer: what PostgreSQL says about live clients,
 * and which refusal class a failed census reported.
 *
 * The outage this guards: a process that spawned a postmaster was SIGTERMed and
 * reached `stop()` 22 minutes later, delivering SIGINT (smart shutdown, which
 * waits for every client). The remaining clients belonged to a surviving
 * process, so the wait was forever. No code in the shutdown path could see a
 * client at all. This file pins the evidence layer that makes clients visible,
 * and pins the three refusals that `isClusterStartingUpError` collapses into one
 * retryable blob — because a cluster that is ALREADY shutting down must never
 * receive a second signal.
 *
 * Every case here drives an injected session, so no postmaster is started and no
 * cluster is signalled (see the Lane-safety rule in the task's Symptom
 * Verification). The real-server leg lives in `cluster-client-census.pg.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

import {
  CLUSTER_CENSUS_APPLICATION_NAME,
  isClusterShuttingDownError,
  probeClusterClients,
  type CensusSession,
  type CensusSessionFactory,
} from "../../postgres/cluster-client-census.js";

function sessionReturning(rows: unknown[]): CensusSession & { queries: string[]; ended: number } {
  const state = { queries: [] as string[], ended: 0, rows };
  return {
    queries: state.queries,
    get ended() {
      return state.ended;
    },
    async query<Row>(text: string) {
      state.queries.push(text);
      return state.rows as unknown as Row[];
    },
    async end() {
      state.ended += 1;
    },
  };
}

function sessionThrowing(error: unknown): CensusSession & { ended: number } {
  const state = { ended: 0 };
  return {
    get ended() {
      return state.ended;
    },
    async query<Row>() {
      throw error;
    },
    async end() {
      state.ended += 1;
    },
  };
}

function censusFactory(session: CensusSession, seen?: Array<Parameters<CensusSessionFactory>[1]>): CensusSessionFactory {
  return (_url, opts) => {
    seen?.push(opts);
    return session;
  };
}

const SECRET_URL = "postgresql://postgres:Sup3rSecret@127.0.0.1:55432/fusion";

describe("probeClusterClients - live client counts (RUFU-929)", () => {
  it("reports the live client backend counts the cluster answers with", async () => {
    const census = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(
        sessionReturning([
          {
            live_client_backends: 4,
            fusion_client_backends: 3,
            ownership_probe_backends: 1,
          },
        ]),
      ),
    });

    expect(census).toEqual({
      reach: "ready",
      liveClientBackends: 4,
      fusionClientBackends: 3,
      ownershipProbeBackends: 1,
    });
  });

  it("counts cluster-wide, over every database, over client backends only, and never its own session", async () => {
    const session = sessionReturning([{ live_client_backends: 0 }]);
    await probeClusterClients(SECRET_URL, { openSession: censusFactory(session) });

    const sqlText = session.queries[0] ?? "";
    // Cluster-wide: the query must not filter on datname, or a client attached
    // to another database of the same postmaster would be invisible - which is
    // exactly the shape of the outage (the surviving process held a different
    // database of one shared cluster).
    expect(sqlText).not.toMatch(/datname\s*=/i);
    // Background workers are always attached; counting them would make every
    // census non-zero and every shutdown refuse forever.
    expect(sqlText).toMatch(/backend_type\s*=\s*'client backend'/);
    // Own backend must not be counted as a client keeping the cluster alive.
    expect(sqlText).toMatch(/pid\s*<>\s*pg_backend_pid\(\)/);
    // Other processes' probes must be subtracted, or two simultaneous censuses
    // each refuse forever waiting for the other's probe to leave.
    expect(sqlText).toMatch(/application_name\s+IS\s+DISTINCT\s+FROM\s+\$1/i);
  });

  it("names its session with a probe name outside the three Fusion role classes", async () => {
    const seen: Array<Parameters<CensusSessionFactory>[1]> = [];
    await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(sessionReturning([{ live_client_backends: 0 }]), seen),
    });

    expect(seen[0]?.applicationName).toBe(CLUSTER_CENSUS_APPLICATION_NAME);
    expect(CLUSTER_CENSUS_APPLICATION_NAME).not.toMatch(/^fusion-(runtime|health|migration)(:|$)/);
  });

  it("bounds both the connect and the statement so a census cannot outlive the shutdown that asked for it", async () => {
    const seen: Array<Parameters<CensusSessionFactory>[1]> = [];
    await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(sessionReturning([{ live_client_backends: 0 }]), seen),
    });

    expect(seen[0]?.connectTimeoutSeconds).toBeGreaterThan(0);
    expect(seen[0]?.connectTimeoutSeconds).toBeLessThanOrEqual(5);
    expect(seen[0]?.statementTimeoutMs).toBeGreaterThan(0);
    expect(seen[0]?.statementTimeoutMs).toBeLessThanOrEqual(5_000);
  });

  it("closes the session on the success path", async () => {
    const session = sessionReturning([{ live_client_backends: 1 }]);
    await probeClusterClients(SECRET_URL, { openSession: censusFactory(session) });
    expect(session.ended).toBe(1);
  });
});

describe("isClusterShuttingDownError - the discriminator (RUFU-929)", () => {
  it("reads the shutdown phase off the message, not off SQLSTATE 57P03", () => {
    // 57P03 `cannot_connect_now` is shared by three lifecycle phases; the code
    // alone cannot tell them apart, so the predicate is message-scoped.
    expect(
      isClusterShuttingDownError(
        Object.assign(new Error("the database system is shutting down"), { code: "57P03" }),
      ),
    ).toBe(true);
  });

  it("does not call a starting-up or recovering cluster a shutting-down one", () => {
    // A false positive here would deliver no signal to a cluster that is merely
    // booting and, worse, tell the operator it was already going down.
    for (const message of [
      "the database system is starting up",
      "the database system is in recovery mode",
      "the database system is in archive recovery or standby mode",
    ]) {
      expect(isClusterShuttingDownError(Object.assign(new Error(message), { code: "57P03" }))).toBe(
        false,
      );
    }
  });

  it("does not read a transport refusal as a shutdown phase", () => {
    expect(
      isClusterShuttingDownError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:55432"), {
        code: "ECONNREFUSED",
      })),
    ).toBe(false);
  });

  it("keeps the broad retryability predicate it did not replace", async () => {
    const { isClusterStartingUpError } = await import("../../postgres/embedded-lifecycle.js");
    // The old predicate still answers "not queryable yet" for all three phases;
    // this card narrows nothing that a readiness wait depends on.
    for (const message of [
      "the database system is starting up",
      "the database system is shutting down",
    ]) {
      expect(isClusterStartingUpError(Object.assign(new Error(message), { code: "57P03" }))).toBe(
        true,
      );
    }
  });
});

describe("probeClusterClients - refusal classes (RUFU-929)", () => {
  it("separates 'refused while shutting down' from 'refused while starting up'", async () => {
    const shuttingDown = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(
        sessionThrowing(
          Object.assign(new Error("the database system is shutting down"), { code: "57P03" }),
        ),
      ),
    });
    const startingUp = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(
        sessionThrowing(Object.assign(new Error("the database system is starting up"), { code: "57P03" })),
      ),
    });

    expect(shuttingDown.reach).toBe("shutting-down");
    expect(startingUp.reach).toBe("starting-up");
    // The whole point of the split: a consumer can branch on them.
    expect(shuttingDown.reach).not.toBe(startingUp.reach);
  });

  it("separates 'nothing answered the socket' from both lifecycle refusals", async () => {
    const unreachable = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(
        sessionThrowing(
          Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:55432"), { code: "ECONNREFUSED" }),
        ),
      ),
    });
    expect(unreachable.reach).toBe("unreachable");

    /*
    FNXC:ClusterClientCensus 2026-11-24-18:46 (RUFU-929):
    A reset or a connect timeout used to classify as `unreachable`, and this is the
    assertion that carries the fix. `unreachable` is the census class the stop
    decision reads as "nothing is listening, therefore no client backend exists",
    which licenses a fast shutdown. A reset or a timeout only says this probe got
    no answer: the session died, the host stalled, the accept queue backed up.
    Treating that as absence would let a machine sick enough to stall a loopback
    connect SIGTERM a postmaster that a surviving process is still using — the
    outage this card exists to close, arriving through a timing hole instead of a
    logic hole. Silence is inconclusive, so it decides as "no signal".
    */
    for (const [name, message, code] of [
      ["reset mid-flight", "connect ECONNRESET", "ECONNRESET"],
      ["connect timeout", "connection timeout expired", "CONNECT_TIMEOUT"],
      ["ETIMEDOUT", "connect ETIMEDOUT 127.0.0.1:55432", "ETIMEDOUT"],
      ["socket exists but denies us", "permission denied on unix socket", "EACCES"],
      ["no route to host", "connect EHOSTUNREACH 127.0.0.1:55432", "EHOSTUNREACH"],
    ] as const) {
      const coded = await probeClusterClients(SECRET_URL, {
        openSession: censusFactory(sessionThrowing(Object.assign(new Error(message), { code }))),
      });
      // Some transports carry the sentence without the SQLSTATE/errno code, so the
      // classification must not depend on the code being present.
      const messageOnly = await probeClusterClients(SECRET_URL, {
        openSession: censusFactory(sessionThrowing(new Error(message))),
      });
      expect(coded.reach, name).toBe("unknown");
      expect(messageOnly.reach, `${name} (no code)`).not.toBe("unreachable");
    }
  });

  it("names 'reached it but could not count' as its own class rather than as unreachable", async () => {
    // Mislabelling this as `unreachable` would tell a stop decision the cluster
    // is gone when it is actually up and refusing the read.
    const denied = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(
        sessionThrowing(Object.assign(new Error("permission denied for view pg_stat_activity"), {
          code: "42501",
        })),
      ),
    });
    expect(denied.reach).toBe("unknown");

    const timedOut = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(
        sessionThrowing(Object.assign(new Error("canceling statement due to statement timeout"), {
          code: "57014",
        })),
      ),
    });
    expect(timedOut.reach).toBe("unknown");
  });

  it("reports zero counts beside a refusal so a consumer cannot read a blank census as an empty cluster", async () => {
    const census = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(sessionThrowing(new Error("the database system is shutting down"))),
    });
    expect(census).toEqual({
      reach: "shutting-down",
      liveClientBackends: 0,
      fusionClientBackends: 0,
      ownershipProbeBackends: 0,
    });
  });

  it("answers a census whose query returned no row instead of throwing", async () => {
    const census = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(sessionReturning([])),
    });
    expect(census.reach).toBe("unknown");
  });

  it("survives a session factory that itself throws, and a close that throws", async () => {
    await expect(
      probeClusterClients(SECRET_URL, {
        openSession: () => {
          throw new Error("cannot open session");
        },
      }),
    ).resolves.toMatchObject({ liveClientBackends: 0 });

    const session = sessionReturning([{ live_client_backends: 2 }]);
    session.end = async () => {
      throw new Error("close failed");
    };
    await expect(probeClusterClients(SECRET_URL, { openSession: censusFactory(session) })).resolves.toEqual({
      reach: "ready",
      liveClientBackends: 2,
      fusionClientBackends: 0,
      ownershipProbeBackends: 0,
    });
  });

  it("never throws for a URL whose host is unreachable, without any injected seam", async () => {
    // Port 1 on loopback refuses immediately; the point is that the real
    // transport path returns a refusal class rather than raising into a
    // shutdown path that has no handler for it.
    const census = await probeClusterClients("postgresql://postgres:pw@127.0.0.1:1/fusion", {
      connectTimeoutSeconds: 1,
    });
    expect(census.reach).toBe("unreachable");
  });
});

describe("probeClusterClients - credential hygiene (RUFU-929)", () => {
  it("carries no free-text field at all, so a URL cannot ride out in a result", async () => {
    const census = await probeClusterClients(SECRET_URL, {
      openSession: censusFactory(sessionReturning([{ live_client_backends: 1 }])),
    });
    // The shape is three counts plus one closed enum. There is no message, no
    // target, and no URL field to forget to redact, which is stronger than a
    // redaction step that a later contributor can skip.
    expect(Object.keys(census).sort()).toEqual([
      "fusionClientBackends",
      "liveClientBackends",
      "ownershipProbeBackends",
      "reach",
    ]);
    expect(typeof census.reach).toBe("string");
    for (const [key, value] of Object.entries(census)) {
      if (key === "reach") continue;
      expect(typeof value).toBe("number");
    }
    expect(JSON.stringify(census)).not.toContain("Sup3rSecret");
  });

  it("leaks neither the password nor the host when the census fails, and logs nothing", async () => {
    const spies = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];
    try {
      const census = await probeClusterClients(SECRET_URL, {
        openSession: censusFactory(
          sessionThrowing(
            new Error(`connection to ${SECRET_URL} failed: password authentication failed`),
          ),
        ),
      });
      const serialized = JSON.stringify(census);
      expect(serialized).not.toContain("Sup3rSecret");
      expect(serialized).not.toMatch(/55432/);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
