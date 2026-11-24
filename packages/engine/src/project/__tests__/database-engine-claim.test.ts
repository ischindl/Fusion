import { describe, expect, it, vi } from "vitest";
import type { SymbolLockConflict, TaskStore } from "@fusion/core";
import {
  claimDatabaseEngineExecution,
  databaseEngineClaimOwner,
  databaseEngineClaimSymbol,
  describeDatabaseEngineIdentity,
  formatDatabaseEngineClaimRefusalMessage,
  type DatabaseEngineClaimHost,
} from "@fusion/engine";

/*
FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
The decision table for "may this process run engine lanes against this database". The lease backend is
injected — what is under test is the disposition each lease verdict produces, not PostgreSQL's behaviour.
A second claimant must be REFUSED rather than warned, because the pre-existing shape was two lane sets
booting side by side with no error anywhere: each process health-checked only its own listener.
*/

/** A store carrying a durable layer is the precondition for a durable lease (the guard under test). */
const durableStore = { getAsyncLayer: () => ({}) } as unknown as TaskStore;

function heldConflict(ownerTaskId = "pid:4242:dashboard"): SymbolLockConflict {
  return {
    symbolKey: databaseEngineClaimSymbol("127.0.0.1:5432/fusion"),
    ownerTaskId,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

interface StubHost extends DatabaseEngineClaimHost {
  acquireCalls: number;
  releaseCalls: number;
}

function stubHost(verdict: "acquired" | "held" | "throws", holder = heldConflict()): StubHost {
  const host: StubHost = {
    acquireCalls: 0,
    releaseCalls: 0,
    async acquire() {
      host.acquireCalls += 1;
      if (verdict === "throws") throw new Error("lease backend unreachable");
      if (verdict === "held") return { acquired: false, conflicts: [holder] };
      return { acquired: true, conflicts: [] };
    },
    async renew() { return true; },
    async release() { host.releaseCalls += 1; },
  };
  return host;
}

describe("claimDatabaseEngineExecution", () => {
  it("claims the database when the lease is free and releases it on shutdown", async () => {
    const host = stubHost("acquired");
    const outcome = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "dashboard", host,
    });
    expect(outcome.disposition).toBe("claimed");
    await outcome.release();
    expect(host.releaseCalls).toBe(1);
    // Releasing twice must not reach the backend again (a double release could cut a successor's lease).
    await outcome.release();
    expect(host.releaseCalls).toBe(1);
  });

  it("refuses a second lane set rather than booting beside the owner", async () => {
    const host = stubHost("held");
    const outcome = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "dashboard", host,
    });
    expect(outcome.disposition).toBe("refused");
    expect(outcome.holder?.ownerTaskId).toBe("pid:4242:dashboard");
    // A refused process has nothing to release — releasing would cut the OWNER's lease short.
    await outcome.release();
    expect(host.releaseCalls).toBe(0);
  });

  it("waives the claim only on the explicit opt-out, and says so without touching the lease", async () => {
    const host = stubHost("held");
    const outcome = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "dashboard",
      allowMultipleEngines: true, host,
    });
    expect(outcome.disposition).toBe("waived");
    expect(host.acquireCalls).toBe(0);
  });

  it("refuse-opens when the lease backend cannot be asked", async () => {
    const log = vi.fn();
    const outcome = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "dashboard",
      host: stubHost("throws"), log,
    });
    // Infrastructure trouble is not a competitor: a launch must not be parked because the lease was unaskable.
    expect(outcome.disposition).toBe("unavailable");
    expect(log.mock.calls.join(" ")).toContain("unavailable");
  });

  it("refuse-opens a store with no durable layer (embedded or harness boot)", async () => {
    const outcome = await claimDatabaseEngineExecution({
      store: {} as unknown as TaskStore,
      identity: "127.0.0.1:5432/fusion",
      role: "dashboard",
      host: stubHost("acquired"),
    });
    expect(outcome.disposition).toBe("unavailable");
  });

  it("retries a refusal only inside the bounded restart-respawn window", async () => {
    const host = stubHost("held");
    const outcome = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "dashboard", host,
      retryWindowMs: 250, retryIntervalMs: 50,
    });
    // The respawn child may find the lease still held by the process exiting in its favour; past the
    // window the refusal stands, because a lease that outlives 10s belongs to a process that is not dying.
    expect(outcome.disposition).toBe("refused");
    expect(host.acquireCalls).toBeGreaterThan(1);
  });

  /*
  FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0):
  The invariant a clean restart depends on. `fn daemon` used to discard the claim outcome, so its lease
  stayed `held` with up to 90 seconds left after the process exited and the next launch was refused with
  exit 87 - under `Restart=always` that is a refusal loop and a real outage. The lease is a row with an
  expiry, so a released claim must be admitted immediately, not after the TTL: a restart of a
  cleanly-stopped process is the common case, not the exception.
  */
  it("admits the next claimant as soon as the holder releases, not when its lease would expire", async () => {
    // A host that models the row: one holder at a time, freed only by release().
    let heldBy: string | null = null;
    const live: DatabaseEngineClaimHost = {
      async acquire(_store, _symbol, owner) {
        if (heldBy && heldBy !== owner) {
          return { acquired: false, conflicts: [{ symbolKey: "x", ownerTaskId: heldBy, expiresAt: new Date(Date.now() + 90_000).toISOString() }] };
        }
        heldBy = owner;
        return { acquired: true, conflicts: [] };
      },
      async renew() { return true; },
      async release(_store, _symbol, owner) {
        if (heldBy === owner) heldBy = null;
      },
    };
    const first = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "daemon", host: live,
    });
    expect(first.disposition).toBe("claimed");

    // A second live process on the same database is refused and can name the owner it is waiting for.
    const contended = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "serve", host: live,
    });
    expect(contended.disposition).toBe("refused");
    expect(contended.holder?.ownerTaskId).toContain("daemon");

    // The owner stops cleanly: the lease goes back, and the successor is admitted with ~90 s still on it.
    await first.release();
    const successor = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "daemon", host: live,
    });
    expect(successor.disposition).toBe("claimed");
    await successor.release();
  });
});

describe("database engine claim identity and refusal text", () => {
  it("hashes the database identity so a connection string can never reach a row", () => {
    const symbol = databaseEngineClaimSymbol("postgres://user:secret@host:5432/fusion");
    expect(symbol).toMatch(/^fusion:database-engine:[0-9a-f]{16,}$/);
    expect(symbol).not.toContain("secret");
    expect(symbol).not.toContain("host");
  });

  it("names the process, not a task, as the lease owner", () => {
    expect(databaseEngineClaimOwner("serve")).toMatch(/^pid:\d+:serve$/);
  });

  it("treats an unset DATABASE_URL as the embedded instance, never as no database", () => {
    const embedded = describeDatabaseEngineIdentity({ databaseUrl: null });
    expect(embedded.identity).toContain("embedded");
    expect(embedded.label).toContain("embedded");
    const explicit = describeDatabaseEngineIdentity({ databaseUrl: "postgres://user@host:5432/fusion" });
    expect(explicit.identity).toBe("host:5432/fusion");
    expect(explicit.label).toBe("host:5432/fusion");
    expect(explicit.label).not.toContain("user");
  });

  it("names the holder as a process in the refusal", () => {
    const message = formatDatabaseEngineClaimRefusalMessage({
      identityLabel: "host:5432/fusion",
      holder: { ownerTaskId: "pid:4242:dashboard", expiresAt: new Date(Date.now() + 30_000).toISOString() },
    });
    expect(message).toContain("pid 4242");
    expect(message).toContain("fn dashboard");
    expect(message).toContain("host:5432/fusion");
    expect(message).not.toMatch(/postgres:\/\//);
    expect(message).toContain("--allow-multiple-engines");
  });

  it("says another process holds the claim, instead of inventing a pid, when the lease names none", () => {
    const message = formatDatabaseEngineClaimRefusalMessage({ identityLabel: "embedded", holder: undefined });
    expect(message).toContain("another live process");
    expect(message).not.toMatch(/pid \d+/);
  });
});
