import { describe, expect, it, vi } from "vitest";
import type { SymbolLockConflict, TaskStore } from "@fusion/core";
import {
  claimDatabaseEngineExecution,
  databaseEngineClaimOwner,
  databaseEngineClaimSymbol,
  describeDatabaseEngineIdentity,
  formatDatabaseEngineClaimRefusalMessage,
  parseDatabaseEngineClaimHolderPid,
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
    async renew(_store, symbol) { return { renewed: [symbol], lost: [] }; },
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
      // The scenario is a LIVE owner. The liveness verdict is named here rather than inherited from
      // whether pid 4242 happens to exist on the machine running the suite (RUFU-1220).
      probeHolderLiveness: () => "alive",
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
      // The predecessor this window exists for is exiting, not gone: its liveness stays asserted.
      probeHolderLiveness: () => "alive",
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
  /*
  FNXC:DatabaseEngineClaim 2026-11-26-17:02 (RUFU-1220):
  The TTL is a backstop, not the only recovery. Measured 2026-11-26: `fn serve` pid 2367910 exited cleanly
  at 17:30:14 without releasing, and five successors were refused until 17:31:05 with "pid 2367910 (a running
  `fn serve`) holds the engine claim" while the engine stayed down 17:30:14 → 17:32:42. A lease whose named
  pid is proven dead is therefore reclaimed on the spot, because a live holder's own pid is by definition
  alive and no recycling can fake that verdict.
  */
  it("reclaims a lease whose holder pid is proven dead instead of waiting out the TTL", async () => {
    const released: string[] = [];
    let holder: string | null = "pid:4242:serve";
    const host: DatabaseEngineClaimHost = {
      async acquire() {
        return holder
          ? { acquired: false, conflicts: [{ symbolKey: "x", ownerTaskId: holder, expiresAt: new Date(Date.now() + 60_000).toISOString() }] }
          : { acquired: true, conflicts: [] };
      },
      async renew(_store, symbol) { return { renewed: [symbol], lost: [] }; },
      async release(_store, _symbol, owner) { released.push(owner); holder = null; },
    };
    const logs: string[] = [];
    const outcome = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "serve", host,
      probeHolderLiveness: (pid) => (pid === 4242 ? "dead" : "alive"),
      log: (message) => logs.push(message),
    });

    expect(outcome.disposition).toBe("claimed");
    // Only the dead holder's own row is released — the reclaim is owner-scoped, never symbol-wide.
    expect(released).toEqual(["pid:4242:serve"]);
    expect(logs.join("\n")).toContain("reclaimed from a dead holder");
    expect(logs.join("\n")).toContain("4242");
    await outcome.release();
  });

  it("attempts the dead-holder reclaim once, so a lease that survives it stays a refusal", async () => {
    let acquireCalls = 0;
    let releaseCalls = 0;
    // The row refuses to go away: the reclaim is attempted, fails to free anything, and the refusal stands.
    const host: DatabaseEngineClaimHost = {
      async acquire() {
        acquireCalls += 1;
        return { acquired: false, conflicts: [{ symbolKey: "x", ownerTaskId: "pid:4242:serve", expiresAt: new Date(Date.now() + 60_000).toISOString() }] };
      },
      async renew(_store, symbol) { return { renewed: [symbol], lost: [] }; },
      async release() { releaseCalls += 1; },
    };
    const outcome = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "serve", host,
      probeHolderLiveness: () => "dead",
    });
    expect(outcome.disposition).toBe("refused");
    expect(releaseCalls).toBe(1);
    expect(acquireCalls).toBe(2);
    expect(outcome.holder?.liveness).toBe("dead");
  });

  it("keeps the refusal when it cannot prove the holder dead, rather than guessing a lease away", async () => {
    const host = stubHost("held");
    const outcome = await claimDatabaseEngineExecution({
      store: durableStore, identity: "127.0.0.1:5432/fusion", role: "dashboard", host,
      // EPERM-shaped: the process exists, only the probe's permission is missing. Guessing `dead` here is
      // what would boot a second scheduler beside a live one.
      probeHolderLiveness: () => "unknown",
    });
    expect(outcome.disposition).toBe("refused");
    expect(outcome.holder?.liveness).toBe("unknown");
    expect(host.releaseCalls).toBe(0);
  });

  it("says what it measured about the holder, instead of calling a dead pid running", () => {
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const alive = formatDatabaseEngineClaimRefusalMessage({
      identityLabel: "host:5432/fusion", holder: { ownerTaskId: "pid:4242:serve", expiresAt, liveness: "alive" },
    });
    expect(alive).toContain("a running `fn serve`");

    const unproven = formatDatabaseEngineClaimRefusalMessage({
      identityLabel: "host:5432/fusion", holder: { ownerTaskId: "pid:4242:serve", expiresAt, liveness: "unknown" },
    });
    expect(unproven).toContain("could not prove");
    expect(unproven).not.toContain("a running");

    const dead = formatDatabaseEngineClaimRefusalMessage({
      identityLabel: "host:5432/fusion", holder: { ownerTaskId: "pid:4242:serve", expiresAt, liveness: "dead" },
    });
    expect(dead).toContain("already exited");
    expect(dead).not.toContain("a running");
  });

  it("parses only a pid-shaped lease owner, so an unowned row is never read as a dead process", () => {
    expect(parseDatabaseEngineClaimHolderPid("pid:4242:dashboard")).toBe(4242);
    expect(parseDatabaseEngineClaimHolderPid("legacy-owner")).toBeNull();
    expect(parseDatabaseEngineClaimHolderPid("pid:0:serve")).toBeNull();
    expect(parseDatabaseEngineClaimHolderPid(null)).toBeNull();
  });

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
      async renew(_store, symbol) { return { renewed: [symbol], lost: [] }; },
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
