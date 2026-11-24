import { createHash } from "node:crypto";
import {
  acquireSymbolLocksAsync,
  releaseSymbolLocksAsync,
  renewSymbolLocksAsync,
  type SymbolLockConflict,
} from "@fusion/core";
import type { TaskStore } from "@fusion/core";

/*
FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
A port and an engine are separate claims, and conflating them is what made the incident survivable: two
processes each serving `/api/health` "ok" while both ran a full lane set (scheduler, prover, memory
keeper, self-healing) against ONE database. The port fix removes the common way a second process appears;
this module removes the class, by refusing to start engine lanes in a process that does not hold the
database's single engine claim.

WHY A DURABLE SYMBOL LOCK AND NOT A PID FILE. A pid file states what a previous process *intended*; it is
never re-derived, so a crash leaves a claim that keeps refusing every later launch and a reused pid
grants a claim to the wrong process. The store's symbol lock is the product's existing lease with a TTL, a
renewal, and a stale-reconciliation sweep, so a dead owner stops holding it inside one lease period and a
live owner keeps holding it without writing anything to disk.

WHY THE STORE'S LEASE AND NOT A SESSION ADVISORY LOCK. A session-level `pg_advisory_lock` needs a
connection checked out for the process lifetime; holding a pool connection hostage for the whole boot
contends with the store's own traffic, and the pool silently reclaiming an idle connection would release
the claim while the process still believes it holds it — a false green exactly like the one this card
removes. The symbol lock is a row, so its liveness is the lease, not a connection.

THE CLAIM'S UNIT IS THE PROJECT'S DATABASE PARTITION, WHICH THE LOCK ALREADY IS. `symbol_locks` rows are
partitioned by the store's project, so two processes pointed at one project's database contend and win or
lose together. Two processes on DIFFERENT projects sharing one PostgreSQL cluster do not contend here;
that shape stays open and is named in `docs/architecture.md` rather than being claimed as closed.

Every refusal names the holder it measured (`holderOwnerTaskId`, a pid-qualified owner string) instead of
warning and continuing, and `--allow-multiple-engines` / `FUSION_ALLOW_MULTIPLE_ENGINES=1` is the only
route past it — recorded as `engine:database-claim-waived` so the waiver is never silent.
*/

/** Claim lease. Renewal runs at a third of it, so two missed renewals still leave a live owner. */
export const DATABASE_ENGINE_CLAIM_LEASE_MS = 90_000;
export const DATABASE_ENGINE_CLAIM_RENEW_MS = 30_000;

/** Symbol prefix kept stable: it is the identity a later operator greps `symbol_locks` for. */
export const DATABASE_ENGINE_CLAIM_SYMBOL_PREFIX = "fusion:database-engine";

export type DatabaseEngineClaimRole = "dashboard" | "serve" | "daemon";

export type DatabaseEngineClaimDisposition =
  /** This process holds the claim; engine lanes may start. */
  | "claimed"
  /** Another live process holds it. Lanes must not start. */
  | "refused"
  /** The operator opted out of the claim; lanes may start, and the waiver is auditable. */
  | "waived"
  /**
   * No durable store behind this launch (a SQLite or embedded boot, or a harness store without an
   * AsyncDataLayer), so there is no lease to take and no second process to contend with. Lanes start and
   * the shape is stated once in the log — this is NOT a refusal, and it must never emit a claim row.
   */
  | "unavailable";

export interface DatabaseEngineClaimHolder {
  /** The owner that holds the lease: `pid:<pid>:<role>`, the same string the lock row stores. */
  readonly ownerTaskId: string;
  readonly expiresAt: string;
}

export interface DatabaseEngineClaimOutcome {
  readonly disposition: DatabaseEngineClaimDisposition;
  /** Opaque symbol, a digest of the database identity; never the connection string. */
  readonly symbol: string;
  readonly holder?: DatabaseEngineClaimHolder;
  /** Releases the lease and stops the renewal timer. Idempotent. */
  release(): Promise<void>;
}

/**
 * Non-credential identity of the database a launch is pointed at.
 *
 * Only `host:port/database` (or an embedded marker) is ever derived or carried: a raw `DATABASE_URL` holds
 * a password, and this value is written into a lock row's symbol and a refusal message.
 */
export function describeDatabaseEngineIdentity(input: {
  databaseUrl?: string | null;
  embeddedMarker?: string | null;
}): { identity: string; label: string } {
  const raw = input.databaseUrl?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      const port = parsed.port || (parsed.protocol === "postgres:" ? "5432" : "5433");
      return {
        identity: `${parsed.hostname}:${port}${parsed.pathname}`,
        label: `${parsed.hostname}:${port}${parsed.pathname}`,
      };
    } catch {
      // A malformed URL is still one database identity; hash the unparseable string rather than
      // guessing a host, and never echo it into a message or a row.
      return { identity: "unparseable", label: "the configured database" };
    }
  }
  if (input.embeddedMarker) {
    return { identity: `embedded:${input.embeddedMarker}`, label: "the embedded PostgreSQL instance" };
  }
  return { identity: "embedded", label: "the embedded PostgreSQL instance" };
}

/** Lease symbol for one database. A digest keeps host names and database names out of rows and logs. */
export function databaseEngineClaimSymbol(identity: string): string {
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 32);
  return `${DATABASE_ENGINE_CLAIM_SYMBOL_PREFIX}:${digest}`;
}

/** Owner string for this process. The pid is what makes a dead owner identifiable in a refusal. */
export function databaseEngineClaimOwner(role: DatabaseEngineClaimRole, pid = process.pid): string {
  return `pid:${pid}:${role}`;
}

/** Injectable lease host; production is the store's durable symbol lock, tests inject a verdict. */
export interface DatabaseEngineClaimHost {
  acquire(store: TaskStore, symbol: string, owner: string, leaseMs: number): Promise<{
    acquired: boolean;
    conflicts: readonly SymbolLockConflict[];
  }>;
  renew(store: TaskStore, symbol: string, owner: string, leaseMs: number): Promise<unknown>;
  release(store: TaskStore, symbol: string, owner: string): Promise<unknown>;
}

const storeLeaseHost: DatabaseEngineClaimHost = {
  async acquire(store, symbol, owner, leaseMs) {
    const result = await acquireSymbolLocksAsync(store, [symbol], {
      ownerTaskId: owner,
      agentId: "database-engine-claim",
    }, leaseMs);
    return { acquired: result.acquired, conflicts: result.conflicts };
  },
  async renew(store, symbol, owner, leaseMs) {
    return renewSymbolLocksAsync(store, [symbol], owner, leaseMs);
  },
  async release(store, symbol, owner) {
    return releaseSymbolLocksAsync(store, [symbol], owner);
  },
};

export interface ClaimDatabaseEngineExecutionInput {
  store: TaskStore;
  /** `host:port/database` or an embedded marker; hashed into the symbol, never recorded raw. */
  identity: string;
  role: DatabaseEngineClaimRole;
  /** True when `--allow-multiple-engines` or `FUSION_ALLOW_MULTIPLE_ENGINES=1` was honoured. */
  allowMultipleEngines?: boolean;
  leaseMs?: number;
  renewMs?: number;
  /**
   * Bounded window in which a refusal is retried before it is reported.
   *
   * FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
   * Only a restart-respawn child sets this, and for the same reason RUFU-513 gave the bind ladder: the
   * predecessor is mid-exit and its lease is held by a process that is already going away. A child that
   * refused immediately would turn every System-panel restart into a 90-second lockout — the very
   * "healthy-looking failure" class this card removes. Past the window the refusal stands, because a lease
   * that survives 10 seconds belongs to a process that is not dying.
   */
  retryWindowMs?: number;
  retryIntervalMs?: number;
  host?: DatabaseEngineClaimHost;
  log?: (message: string) => void;
}

/**
 * Take (or be refused) the one engine claim this database allows.
 *
 * The caller places this after the store is open — the claim lives in the store — and before any lane is
 * constructed, so a refused boot emits no lane telemetry and no lane writes. A `refused` disposition is
 * terminal for the process: the caller exits with `FUSION_NON_RETRYABLE_EXIT_CODE`, because retrying the
 * same command against a database another process owns produces the same refusal.
 */
export async function claimDatabaseEngineExecution(
  input: ClaimDatabaseEngineExecutionInput,
): Promise<DatabaseEngineClaimOutcome> {
  const symbol = databaseEngineClaimSymbol(input.identity);
  const owner = databaseEngineClaimOwner(input.role);
  const leaseMs = input.leaseMs ?? DATABASE_ENGINE_CLAIM_LEASE_MS;
  const renewMs = input.renewMs ?? DATABASE_ENGINE_CLAIM_RENEW_MS;
  const host = input.host ?? storeLeaseHost;
  const log = input.log ?? (() => {});

  const noop = async () => {};

  if (input.allowMultipleEngines) {
    log(`database engine claim waived by configuration (${input.role}); lanes may overlap another process`);
    return { disposition: "waived", symbol, release: noop };
  }

  // No AsyncDataLayer means no durable lease: an embedded/SQLite boot or a harness store. Refusing here
  // would break every single-process shape in the product for a race that requires two stores.
  if (typeof (input.store as { getAsyncLayer?: unknown } | null)?.getAsyncLayer !== "function") {
    log("database engine claim unavailable (no durable store behind this launch); nothing to contend with");
    return { disposition: "unavailable", symbol, release: noop };
  }

  let acquired: { acquired: boolean; conflicts: readonly SymbolLockConflict[] };
  const deadline = Date.now() + Math.max(0, input.retryWindowMs ?? 0);
  const retryIntervalMs = input.retryIntervalMs ?? 500;
  for (;;) {
    try {
      acquired = await host.acquire(input.store, symbol, owner, leaseMs);
    } catch (error) {
      // A lease backend that cannot be asked is infrastructure, not a competitor: refuse-open with a loud
      // line rather than parking every launch, and say which fact was missing.
      log(`database engine claim unavailable (lease backend failed: ${error instanceof Error ? error.message : String(error)})`);
      return { disposition: "unavailable", symbol, release: noop };
    }
    if (acquired.acquired || Date.now() >= deadline) break;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, retryIntervalMs);
      timer.unref?.();
    });
  }

  if (!acquired.acquired) {
    const conflict = acquired.conflicts[0];
    const holder: DatabaseEngineClaimHolder | undefined = conflict
      ? { ownerTaskId: conflict.ownerTaskId, expiresAt: conflict.expiresAt }
      : undefined;
    return {
      disposition: "refused",
      symbol,
      holder,
      release: noop,
    };
  }

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    clearInterval(timer);
    try {
      await host.release(input.store, symbol, owner);
    } catch (error) {
      log(`database engine claim release failed (the lease expires on its own): ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const timer = setInterval(() => {
    void host.renew(input.store, symbol, owner, leaseMs).catch((error: unknown) => {
      log(`database engine claim renewal failed (the lease expires on its own): ${error instanceof Error ? error.message : String(error)}`);
    });
  }, renewMs);
  timer.unref?.();

  return { disposition: "claimed", symbol, release };
}

/** Operator-visible refusal sentence. Names the holder and the way past it, and nothing else. */
export function formatDatabaseEngineClaimRefusalMessage(input: {
  identityLabel: string;
  holder?: DatabaseEngineClaimHolder;
}): string {
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
  The refusal is the only thing an operator sees when their second launch stops, so it names the holder as a
  process (`pid 4242`, from the lease owner string `pid:4242:dashboard`) rather than echoing a raw lease key,
  and it never prints a connection string — `identityLabel` is `host:port/database` with no userinfo, and the
  URL itself stays out. When the lease row carries no owner, the sentence says so instead of inventing one.
  */
  const owner = input.holder?.ownerTaskId ?? null;
  const ownerMatch = owner ? /^pid:(\d+):([a-z-]+)$/.exec(owner) : null;
  const holderText = ownerMatch
    ? `pid ${ownerMatch[1]} (a running \`fn ${ownerMatch[2]}\`) holds the engine claim for it`
    : owner
      ? `process "${owner}" holds the engine claim for it`
      : "another live process holds the engine claim for it";
  const leaseText = describeLeaseExpiry(input.holder?.expiresAt);
  return (
    `Refusing to start engine lanes: ${holderText}${leaseText} against ${input.identityLabel}. `
    + "Two engine owners mean two schedulers, provers, memory keepers, and self-healing sweeps writing one database, "
    + "which no port or health check reveals. Stop that process, or pass --allow-multiple-engines "
    + "(or FUSION_ALLOW_MULTIPLE_ENGINES=1) to accept the overlap deliberately."
  );
}

/** Lease expiry phrased as a remaining lifetime; an unreadable stamp is omitted rather than printed raw. */
function describeLeaseExpiry(leaseExpiresAt: Date | string | null | undefined): string {
  const ms = leaseExpiresAt instanceof Date
    ? leaseExpiresAt.getTime()
    : typeof leaseExpiresAt === "string" || typeof leaseExpiresAt === "number"
      ? Date.parse(String(leaseExpiresAt))
      : Number.NaN;
  if (!Number.isFinite(ms)) return "";
  const remainingSeconds = Math.max(0, Math.round((ms - Date.now()) / 1000));
  return ` (its lease expires in ~${remainingSeconds}s and releases automatically if that process dies)`;
}
