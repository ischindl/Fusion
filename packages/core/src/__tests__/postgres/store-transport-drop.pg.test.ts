/**
 * FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
 * Two-directional contract for the ONE store-transport classifier.
 *
 * The defect this pins: a production `write CONNECTION_ENDED 127.0.0.1:54321` burst aborted a whole scheduler
 * pass, a heartbeat tick, and both a heartbeat run close and its safety net, because every lane treated the
 * error as an ordinary fault. The fix is only safe if the classifier answers in BOTH directions:
 *  (a) every Class A token — the ones postgres.js throws when the transport is dead — matches, bare and nested
 *      inside a `DrizzleQueryError.cause`, because Drizzle re-wraps the driver error and the outer message
 *      ("Failed query: select …") does not contain the token;
 *  (b) Class B — a cancelled advisory-lock wait (`55P03`, `canceling statement due to lock timeout`,
 *      `SchemaMutationLockTimeoutError`) — does NOT match, because that statement reached the server: the
 *      transport was alive, and folding the two classes together would make every lock refusal look like an
 *      outage and would hide the holder the operator is hunting (RUFU-1235/RUFU-496 own that seam).
 *
 * The last case is a real mechanism probe against the repo's PostgreSQL harness. It names which of the three
 * pg-lane states it measured (executed / skipped for want of a database / refused by provisioning); a green
 * skipped lane is not evidence, which is why the case prints its own disposition.
 */
import { describe, expect, it } from "vitest";

import {
  classifyStoreTransportFailure,
  isStoreTransportFailure,
  DEFAULT_IDLE_TIMEOUT_LABEL_SECONDS,
  STORE_TRANSPORT_TOKENS,
} from "../../postgres/transport-failure.js";
import { DEFAULT_IDLE_TIMEOUT_SECONDS } from "../../postgres/connection.js";
import { SchemaMutationLockTimeoutError } from "../../postgres/advisory-locks.js";
import {
  createEmptyPgTestDatabase,
  PG_AVAILABLE,
  PG_LANE,
  pgDescribe,
} from "../../__test-utils__/pg-test-harness.js";

/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
The shape `drizzle-orm` exposes at a failing query: the driver error travels in `.cause` while the outer message
names the failed query. Reproduced structurally rather than by importing `QueryError` — the classifier consumes
the `cause` chain and nothing else, so this fixture cannot drift into asserting a third party's constructor
signature. The SQL text is deliberately distinctive so the no-leak assertion below means something.
*/
class FakeDrizzleQueryError extends Error {
  constructor(sql: string, params: unknown[], cause: unknown) {
    super(`Failed query: ${sql} params=`, { cause });
    this.name = "DrizzleQueryError";
    void params;
  }
}

function wrappedInDrizzle(driverError: unknown, sql = 'select "next_id" from "project"."config"'): Error {
  return new FakeDrizzleQueryError(sql, [1], driverError);
}

function droppedTransport(message: string): Error {
  const error = new Error(message) as Error & { syscall?: string; code?: string };
  error.syscall = message.startsWith("write") ? "write" : "connect";
  return error;
}

describe("classifyStoreTransportFailure — Class A (dead transport) matches", () => {
  const classA = [
    "write CONNECTION_ENDED 127.0.0.1:54321",
    "read CONNECTION_ENDED 127.0.0.1:54321",
    "CONNECTION_ENDED",
    "write CONNECTION_DESTROYED 127.0.0.1:54321",
    "Error: ECONNRESET",
    "connect ECONNREFUSED 127.0.0.1:5432",
    "Connection terminated unexpectedly",
  ];

  for (const message of classA) {
    it(`matches the bare token in ${JSON.stringify(message)}`, () => {
      expect(isStoreTransportFailure(droppedTransport(message))).toBe(true);
    });
    it(`matches ${JSON.stringify(message)} nested in a DrizzleQueryError cause`, () => {
      const wrapped = wrappedInDrizzle(droppedTransport(message));
      expect(isStoreTransportFailure(wrapped)).toBe(true);
      // The token never comes from the SQL text: the match names a closed-set token only.
      const match = classifyStoreTransportFailure(wrapped)!;
      expect((STORE_TRANSPORT_TOKENS as readonly string[]).includes(match.token)).toBe(true);
      expect(JSON.stringify(match)).not.toContain("project.config");
    });
  }

  it("parses the syscall from the token text alone", () => {
    expect(classifyStoreTransportFailure(droppedTransport("write CONNECTION_ENDED x"))!.syscall).toBe("write");
    expect(classifyStoreTransportFailure(droppedTransport("read CONNECTION_ENDED x"))!.syscall).toBe("read");
    expect(classifyStoreTransportFailure(droppedTransport("connect ECONNREFUSED x"))!.syscall).toBe("connect");
    expect(classifyStoreTransportFailure(droppedTransport("CONNECTION_DESTROYED"))!.syscall).toBe("unknown");
  });

  it("walks a nested cause chain and an AggregateError sibling", () => {
    const deep = new Error("outer", { cause: new Error("middle", { cause: droppedTransport("write CONNECTION_ENDED x") }) });
    expect(isStoreTransportFailure(deep)).toBe(true);
    const aggregate = new AggregateError([new Error("noise"), droppedTransport("ECONNRESET")], "many");
    expect(isStoreTransportFailure(aggregate)).toBe(true);
  });

  it("returns an object with no SQL, host, or connection-string surface", () => {
    const match = classifyStoreTransportFailure(wrappedInDrizzle(droppedTransport("write CONNECTION_ENDED 10.0.0.7:5432")))!;
    expect(Object.keys(match).sort()).toEqual(["syscall", "token"]);
  });
});

describe("classifyStoreTransportFailure — Class B (live transport) and ordinary faults do NOT match", () => {
  it("refuses SchemaMutationLockTimeoutError", () => {
    const error = new SchemaMutationLockTimeoutError("fusion:sqlite-migration-state", 20_000, new Error("timeout"));
    expect(isStoreTransportFailure(error)).toBe(false);
  });

  it("refuses a wrapped PostgreSQL 55P03 lock cancellation", () => {
    const driverError = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    expect(isStoreTransportFailure(wrappedInDrizzle(driverError))).toBe(false);
  });

  it("refuses the lock sentence even when it only appears several causes down", () => {
    const deep = new Error("applySchema failed", {
      cause: new Error("wrapper", {
        cause: Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }),
      }),
    });
    expect(isStoreTransportFailure(deep)).toBe(false);
  });

  it("the lock-wait negative arm wins over a transport token in the same chain", () => {
    // A wrapped chain that mentions both must be decided as Class B: a cancelled wait reached the server.
    const both = new Error("canceling statement due to lock timeout", { cause: droppedTransport("CONNECTION_ENDED") });
    expect(isStoreTransportFailure(both)).toBe(false);
  });

  it("refuses ordinary programming faults and nullish input", () => {
    expect(isStoreTransportFailure(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isStoreTransportFailure(new Error("row not found"))).toBe(false);
    expect(isStoreTransportFailure(null)).toBe(false);
    expect(isStoreTransportFailure(undefined)).toBe(false);
    expect(isStoreTransportFailure("write CONNECTION_ENDED")).toBe(true);
  });
});

describe("DEFAULT_IDLE_TIMEOUT_LABEL_SECONDS", () => {
  it("equals the pool's real idle timeout (value equality, not a source scan)", () => {
    // Drift guard: the audit label must name the window that actually closes an idle socket.
    expect(DEFAULT_IDLE_TIMEOUT_LABEL_SECONDS).toBe(DEFAULT_IDLE_TIMEOUT_SECONDS);
  });
});

/**
 * Mechanism evidence, not an assertion about behavior: what does the client report when a connection is
 * recycled while the loop is blocked? Both answers are recorded verbatim as console output for the solution
 * record; the assertion is only that a graceful idle recycle is survivable (it is NOT the incident).
 */
pgDescribe("postgres.js idle_timeout mechanism (RUFU-1196 causal evidence)", () => {
  it("reports its lane state, survives a graceful idle recycle, and records what a blocked loop reports", async () => {
    expect(PG_AVAILABLE).toBe(true);
    const db = await createEmptyPgTestDatabase("fusion_1196_idle");
    try {
      const { default: postgres } = await import("postgres");
      const sql = postgres(db.testUrl, { max: 1, idle_timeout: 1, prepare: false });
      try {
        const before = await sql`select 1 as n`;
        expect(Number(before[0]!.n)).toBe(1);

        // (a) Idle past the 1 s window with the loop free: the client closes its own socket, and the next
        // query must simply succeed. A graceful self-close is never the incident.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const afterIdle = await sql`select 2 as n`;
        expect(Number(afterIdle[0]!.n)).toBe(2);

        // (b) Idle past the window while the loop is blocked synchronously, then write. Whatever the client
        // answers is the mechanism the adjudication records; nothing here asserts a particular token.
        const blockedUntil = Date.now() + 3_000;
        while (Date.now() < blockedUntil) { /* deliberate synchronous block: this is the stall being measured */ }
        let observed = "no error — the write succeeded after the blocked idle window";
        try {
          const rows = await sql`select 3 as n`;
          expect(Number(rows[0]!.n)).toBe(3);
        } catch (error) {
          observed = `${(error as Error).name}: ${(error as Error).message} | transport=${isStoreTransportFailure(error)}`;
        }
        console.info(
          `[RUFU-1196 pg mechanism] lane=${PG_LANE.reasonCode ?? "executed"} idle_timeout=1s blocked_ms=3000 observed=${observed}`,
        );
      } finally {
        await sql.end({ timeout: 2 });
      }
    } finally {
      await db.drop();
    }
  });
});
