import { createHash } from "node:crypto";
import {
  acquireSymbolLocksAsync,
  releaseSymbolLocksAsync,
  renewSymbolLocksAsync,
  inspectSymbolLockConflictsAsync,
  type RenewSymbolLocksResult,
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

/*
FNXC:DatabaseEngineClaim 2026-12-19-08:09 (RUFU-1200):
The during-run half is owned here as well as at boot. Every renewal tick reads the real lease result
and the pure evaluateDatabaseEngineClaimRenewal ladder: a proven foreign owner stops the surface's
lanes, a lapsed lease that re-acquires keeps them running, and an unaskable backend keeps them running
because no competitor was proven. The accepted counter-case is deliberate: a database blip must not
become an outage without evidence of a second owner. The CLI guard turns that verdict into one
best-effort audit row and the surface-owned teardown; no connection string or backend error enters it.
*/

/** Claim lease. Renewal runs at a third of it, so two missed renewals still leave a live owner. */
export const DATABASE_ENGINE_CLAIM_LEASE_MS = 90_000;
export const DATABASE_ENGINE_CLAIM_RENEW_MS = 30_000;

/*
FNXC:DatabaseEngineClaim 2026-12-19-07:48 (RUFU-1200):
Renewal runs at one third of the lease, so three consecutive unrenewed ticks mean a whole lease has
elapsed without the row being renewed. Two misses still leave a live owner and are only a waiting state.
The renewal ladder is pure and exported so the runtime tick and its tests share one decision authority.
*/
export const DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD = 3;

/** Closed audit vocabulary for a terminal runtime claim-loss episode. */
export const DATABASE_ENGINE_CLAIM_LOSS_OUTCOMES = [
  "lost-to-foreign-owner",
  "lapsed-reacquired",
  "lease-unaskable",
] as const;
export type DatabaseEngineClaimLossOutcome = (typeof DATABASE_ENGINE_CLAIM_LOSS_OUTCOMES)[number];

export interface DatabaseEngineClaimRenewalInput {
  readonly symbol: string;
  readonly owner: string;
  readonly renewed: readonly string[];
  readonly lost: readonly string[];
  readonly probeFailed: boolean;
  readonly foreignHolderOwnerTaskId: string | null;
  readonly consecutiveUnrenewed: number;
}

export type DatabaseEngineClaimRenewalVerdict =
  | { readonly verdict: "held"; readonly consecutiveUnrenewed: 0 }
  | { readonly verdict: "waiting"; readonly consecutiveUnrenewed: number }
  | { readonly verdict: "unaskable"; readonly consecutiveUnrenewed: number }
  | {
      readonly verdict: "lost-to-foreign-owner";
      readonly consecutiveUnrenewed: number;
      readonly foreignHolderOwnerTaskId: string;
    }
  | {
      readonly verdict: "lapsed";
      readonly consecutiveUnrenewed: number;
      readonly foreignHolderOwnerTaskId: null;
    };

/**
 * Classify one renewal tick without performing I/O.
 *
 * A probe failure is an unknown, not evidence that another owner exists. It becomes a terminal
 * unaskable verdict only after the same streak threshold as a lapse; a live foreign holder remains
 * decisive on the first tick when the probe actually answered.
 */
export function evaluateDatabaseEngineClaimRenewal(
  input: DatabaseEngineClaimRenewalInput,
): DatabaseEngineClaimRenewalVerdict {
  if (input.renewed.includes(input.symbol)) {
    return { verdict: "held", consecutiveUnrenewed: 0 };
  }

  const consecutiveUnrenewed = Math.max(0, input.consecutiveUnrenewed) + 1;
  const foreignHolder = input.foreignHolderOwnerTaskId !== null
    && input.foreignHolderOwnerTaskId !== input.owner
    ? input.foreignHolderOwnerTaskId
    : null;

  if (input.probeFailed && consecutiveUnrenewed >= DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD) {
    return { verdict: "unaskable", consecutiveUnrenewed };
  }
  if (foreignHolder !== null) {
    return { verdict: "lost-to-foreign-owner", consecutiveUnrenewed, foreignHolderOwnerTaskId: foreignHolder };
  }
  if (consecutiveUnrenewed >= DATABASE_ENGINE_CLAIM_LOSS_THRESHOLD) {
    return { verdict: "lapsed", consecutiveUnrenewed, foreignHolderOwnerTaskId: null };
  }
  return { verdict: "waiting", consecutiveUnrenewed };
}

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
  /**
   * What the pid inside `ownerTaskId` measured as when this refusal was formed. Absent means the outcome
   * was built by a caller that never probed — never "it is not a process".
   */
  readonly liveness?: DatabaseEngineClaimHolderLiveness;
}

/**
 * What a liveness probe can honestly answer about the pid a lease names.
 *
 * `unknown` is a third answer, not a hedge: `process.kill(pid, 0)` cannot tell "no such process" from
 * "this process may not ask", and an unknown must keep the refusal standing rather than round down to
 * `dead` — taking a lease from a live owner is the exact two-schedulers failure the claim prevents.
 */
export type DatabaseEngineClaimHolderLiveness = "alive" | "dead" | "unknown";

/** The pid a lease owner string names, or null when the owner is not a `pid:<pid>:<role>` shape. */
export function parseDatabaseEngineClaimHolderPid(ownerTaskId?: string | null): number | null {
  const match = ownerTaskId ? /^pid:(\d+):([a-z-]+)$/.exec(ownerTaskId) : null;
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Is the process this lease names still running? Signal 0 asks without touching it.
 *
 * `EPERM` counts as alive — the process exists and only our permission to signal it is missing. Any other
 * failure answers `unknown` and keeps the refusal.
 */
export function probeProcessLiveness(pid: number): DatabaseEngineClaimHolderLiveness {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "alive";
    return "unknown";
  }
}

export interface DatabaseEngineClaimOutcome {
  readonly disposition: DatabaseEngineClaimDisposition;
  /** Opaque symbol, a digest of the database identity; never the connection string. */
  readonly symbol: string;
  readonly holder?: DatabaseEngineClaimHolder;
  /** Releases the lease and stops the renewal timer. Idempotent. */
  release(): Promise<void>;
}

/** One terminal runtime claim-loss episode, with no connection or error text. */
export interface DatabaseEngineClaimRuntimeLoss {
  readonly outcome: DatabaseEngineClaimLossOutcome;
  readonly consecutiveUnrenewed: number;
  readonly holderOwnerTaskId: string | null;
  readonly leaseMs: number;
  readonly renewMs: number;
  readonly symbol: string;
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
  renew(store: TaskStore, symbol: string, owner: string, leaseMs: number): Promise<RenewSymbolLocksResult>;
  release(store: TaskStore, symbol: string, owner: string): Promise<unknown>;
}

const probeStoreRuntimeOwner = async (
  store: TaskStore,
  symbol: string,
): Promise<{ ownerTaskId: string | null }> => {
  const conflicts = await inspectSymbolLockConflictsAsync(store, [symbol]);
  return { ownerTaskId: conflicts[0]?.ownerTaskId ?? null };
};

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
  /** Optional owner probe used after a tick did not renew; production reads held lease rows. */
  probeRuntimeOwner?: (store: TaskStore, symbol: string) => Promise<{ ownerTaskId: string | null }>;
  log?: (message: string) => void;
  /** Error channel for a proven runtime loss; the boot warning channel is deliberately warn-only. */
  logError?: (message: string) => void;
  /** One report per active loss episode; a proven foreign owner is terminal for the process. */
  onRuntimeLoss?: (report: DatabaseEngineClaimRuntimeLoss) => void | Promise<void>;
  /**
   * Liveness probe over a lease holder's pid; production is `probeProcessLiveness`.
   *
   * FNXC:DatabaseEngineClaim 2026-11-26-17:02 (RUFU-1220):
   * Injectable so a test names the scenario instead of depending on whether pid 4242 happens to exist on
   * the machine running the suite — a liveness verdict carried over from the host clock is exactly the
   * flake this seam refuses.
   */
  probeHolderLiveness?: (pid: number) => DatabaseEngineClaimHolderLiveness;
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
  const probeLiveness = input.probeHolderLiveness ?? probeProcessLiveness;
  /*
  FNXC:DatabaseEngineClaim 2026-11-26-17:02 (RUFU-1220):
  A lease whose named pid is PROVEN DEAD is reclaimed on the spot, once, instead of being waited out.

  Measured 2026-11-26: a `fn serve` (pid 2367910) stopped cleanly at 17:30:14 without releasing its claim,
  and five successor boots between 17:30:19 and 17:31:05 were each refused with "pid 2367910 (a running
  `fn serve`) holds the engine claim … expires in ~67s". Engine outage: 17:30:14 → 17:32:42. The guard
  asserted a fact it had never measured — by the last refusal the holder had been dead for two minutes —
  and the TTL was its only recovery mechanism, so every shutdown that fails to release costs a full lease
  plus a start-limit burn against the unit.

  Liveness is sound here where a pid-based timeout generally is not: a live holder's own pid is by
  definition alive, so pid recycling measures `alive` and keeps the refusal. The reclaim deletes only the
  row whose owner string matches the dead holder (`releaseSymbolLocksAsync` is owner-scoped), so a live
  engine that has since retaken the symbol can never lose its lease through this path.

  One attempt per claim, and `unknown` is not an invitation to guess.
  */
  let deadHolderReclaimAttempted = false;
  for (;;) {
    try {
      acquired = await host.acquire(input.store, symbol, owner, leaseMs);
    } catch (error) {
      // A lease backend that cannot be asked is infrastructure, not a competitor: refuse-open with a loud
      // line rather than parking every launch, and say which fact was missing.
      log(`database engine claim unavailable (lease backend failed: ${error instanceof Error ? error.message : String(error)})`);
      return { disposition: "unavailable", symbol, release: noop };
    }
    if (acquired.acquired) break;

    const blockedBy = acquired.conflicts[0];
    const blockedPid = parseDatabaseEngineClaimHolderPid(blockedBy?.ownerTaskId);
    if (!deadHolderReclaimAttempted && blockedPid !== null && probeLiveness(blockedPid) === "dead") {
      deadHolderReclaimAttempted = true;
      try {
        await host.release(input.store, symbol, blockedBy!.ownerTaskId);
        log(`database engine claim reclaimed from a dead holder (pid ${blockedPid}); its process is gone, so its lease does not wait out its TTL`);
      } catch (error) {
        // A reclaim that cannot be written leaves the pre-existing verdict — budget included — standing.
        log(`database engine claim dead-holder reclaim failed (the lease expires on its own): ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }

    if (Date.now() >= deadline) break;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, retryIntervalMs);
      timer.unref?.();
    });
  }

  if (!acquired.acquired) {
    const conflict = acquired.conflicts[0];
    const conflictPid = parseDatabaseEngineClaimHolderPid(conflict?.ownerTaskId);
    const holder: DatabaseEngineClaimHolder | undefined = conflict
      ? {
          ownerTaskId: conflict.ownerTaskId,
          expiresAt: conflict.expiresAt,
          liveness: conflictPid === null ? "unknown" : probeLiveness(conflictPid),
        }
      : undefined;
    return {
      disposition: "refused",
      symbol,
      holder,
      release: noop,
    };
  }

  let released = false;
  let timerStopped = false;
  let terminalLossReported = false;
  let lossEpisodeReported = false;
  let renewalInFlight = false;
  let consecutiveUnrenewed = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stopTimer = () => {
    timerStopped = true;
    if (timer) clearInterval(timer);
  };

  const armRenewalTimer = () => {
    timer = setInterval(() => {
      void renewalTick();
    }, renewMs);
    timer.unref?.();
  };

  const release = async () => {
    if (released) return;
    released = true;
    stopTimer();
    try {
      await host.release(input.store, symbol, owner);
    } catch (error) {
      log(`database engine claim release failed (the lease expires on its own): ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /*
  FNXC:DatabaseEngineClaim 2026-12-19-10:30 (RUFU-1200, code-review B1/B2):
  Only a proven foreign owner is terminal. It is latched for the process lifetime and stops the
  interval. lapsed-reacquired and lease-unaskable are non-terminal: one report per active loss
  episode, with the interval kept alive so a later foreign owner still reaches the guard and
  teardown. A healthy renewal closes the episode; repeated unaskable ticks stay quiet without
  abandoning monitoring.
  */
  const reportRuntimeLoss = (report: DatabaseEngineClaimRuntimeLoss) => {
    if (released || terminalLossReported) return;
    if (report.outcome === "lost-to-foreign-owner") {
      terminalLossReported = true;
      stopTimer();
    } else {
      if (lossEpisodeReported) return;
      lossEpisodeReported = true;
      if (report.outcome === "lapsed-reacquired") {
        // Re-acquire proved the claim held again; renew it on a fresh interval while lanes keep running.
        if (timer) clearInterval(timer);
        timerStopped = false;
        armRenewalTimer();
      }
      // lease-unaskable deliberately leaves the interval armed: an unknown backend is not a reason
      // to stop watching for a competitor that may appear after the database recovers.
    }
    try {
      input.logError?.(formatDatabaseEngineClaimLostMessage({
        outcome: report.outcome,
        holderOwnerTaskId: report.holderOwnerTaskId,
        identityLabel: "the configured database",
      }));
    } catch {
      // Logging is telemetry, never a reason to change the claim decision.
    }
    if (!input.onRuntimeLoss) return;
    try {
      void Promise.resolve(input.onRuntimeLoss(report)).catch(() => undefined);
    } catch {
      // A teardown callback cannot turn a measured loss into an unhandled rejection.
    }
  };

  const renewalTick = async (): Promise<void> => {
    if (released || timerStopped || renewalInFlight) return;
    renewalInFlight = true;
    try {
      let renewal: RenewSymbolLocksResult | undefined;
      let renewalFailed = false;
      try {
        renewal = await host.renew(input.store, symbol, owner, leaseMs);
      } catch {
        // A transport failure is unknown, never proof of a foreign owner.
        renewalFailed = true;
      }
      if (released || timerStopped) return;

      const renewed = !renewalFailed && Array.isArray(renewal?.renewed) ? renewal.renewed : [];
      const lost = !renewalFailed && Array.isArray(renewal?.lost) ? renewal.lost : [symbol];
      if (renewed.includes(symbol)) {
        consecutiveUnrenewed = 0;
        lossEpisodeReported = false;
        return;
      }

      /*
      FNXC:DatabaseEngineClaim 2026-12-19-11:30 (RUFU-1200, code-review B3):
      The owner probe's own result decides probeFailed and foreignHolderOwnerTaskId, independent
      of whether host.renew threw. A renew rejection is a transport unknown, not proof that the
      probe cannot answer; when the probe succeeds it is authoritative for who holds the row now,
      so a proven foreign holder still reaches lost-to-foreign-owner even after a renew rejection.
      */
      let probeFailed = false;
      let foreignHolderOwnerTaskId: string | null = null;
      try {
        const probe = await (input.probeRuntimeOwner ?? probeStoreRuntimeOwner)(input.store, symbol);
        probeFailed = false;
        foreignHolderOwnerTaskId = probe?.ownerTaskId ?? null;
      } catch {
        probeFailed = true;
      }
      if (released || timerStopped) return;

      const verdict = evaluateDatabaseEngineClaimRenewal({
        symbol,
        owner,
        renewed,
        lost,
        probeFailed,
        foreignHolderOwnerTaskId,
        consecutiveUnrenewed,
      });
      consecutiveUnrenewed = verdict.consecutiveUnrenewed;
      if (verdict.verdict === "held" || verdict.verdict === "waiting") return;

      if (verdict.verdict === "unaskable") {
        reportRuntimeLoss({
          outcome: "lease-unaskable",
          consecutiveUnrenewed: verdict.consecutiveUnrenewed,
          holderOwnerTaskId: null,
          leaseMs,
          renewMs,
          symbol,
        });
        return;
      }
      if (verdict.verdict === "lost-to-foreign-owner") {
        reportRuntimeLoss({
          outcome: "lost-to-foreign-owner",
          consecutiveUnrenewed: verdict.consecutiveUnrenewed,
          holderOwnerTaskId: verdict.foreignHolderOwnerTaskId,
          leaseMs,
          renewMs,
          symbol,
        });
        return;
      }

      // The row expired without a live competitor. One owner-scoped re-acquire decides whether
      // this was a lapse we can prove we recovered or a foreign-owner collision.
      let reacquire: Awaited<ReturnType<DatabaseEngineClaimHost["acquire"]>>;
      try {
        reacquire = await host.acquire(input.store, symbol, owner, leaseMs);
      } catch {
        if (!released && !timerStopped) {
          reportRuntimeLoss({
            outcome: "lease-unaskable",
            consecutiveUnrenewed: verdict.consecutiveUnrenewed,
            holderOwnerTaskId: null,
            leaseMs,
            renewMs,
            symbol,
          });
        }
        return;
      }

      if (released || timerStopped) {
        // release() won while the re-acquire was in flight. Do not leave a freshly acquired row
        // behind after the owner handed the lease back; the release is owner-scoped and safe.
        if (reacquire.acquired) {
          try {
            await host.release(input.store, symbol, owner);
          } catch {
            // The lease TTL remains the backstop.
          }
        }
        return;
      }

      if (reacquire.acquired) {
        consecutiveUnrenewed = 0;
        reportRuntimeLoss({
          outcome: "lapsed-reacquired",
          consecutiveUnrenewed: verdict.consecutiveUnrenewed,
          holderOwnerTaskId: null,
          leaseMs,
          renewMs,
          symbol,
        });
        return;
      }

      const foreignConflict = reacquire.conflicts.find((conflict) => conflict.ownerTaskId !== owner);
      if (foreignConflict) {
        reportRuntimeLoss({
          outcome: "lost-to-foreign-owner",
          consecutiveUnrenewed: verdict.consecutiveUnrenewed,
          holderOwnerTaskId: foreignConflict.ownerTaskId,
          leaseMs,
          renewMs,
          symbol,
        });
      } else {
        reportRuntimeLoss({
          outcome: "lease-unaskable",
          consecutiveUnrenewed: verdict.consecutiveUnrenewed,
          holderOwnerTaskId: null,
          leaseMs,
          renewMs,
          symbol,
        });
      }
    } finally {
      renewalInFlight = false;
    }
  };

  armRenewalTimer();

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
  /*
  FNXC:DatabaseEngineClaim 2026-11-26-17:02 (RUFU-1220):
  "a running `fn serve`" was printed from the lease row alone, which is how a holder that had already
  exited cleanly was described as running while its dead lease refused five boots. The sentence now states
  what the guard measured, and says so when it could not measure.
  */
  const holderRoleText = ownerMatch ? `\`fn ${ownerMatch[2]}\`` : "process";
  const holderText = ownerMatch
    ? input.holder?.liveness === "alive"
      ? `pid ${ownerMatch[1]} (a running ${holderRoleText}) holds the engine claim for it`
      : input.holder?.liveness === "dead"
        ? `pid ${ownerMatch[1]} (a ${holderRoleText} that has already exited, whose lease outlived it and whose reclaim this launch could not complete) holds the engine claim for it`
        : `pid ${ownerMatch[1]} (a ${holderRoleText} whose liveness this launch could not prove) holds the engine claim for it`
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

/*
FNXC:DatabaseEngineClaim 2026-12-19-07:48 (RUFU-1200):
The runtime loss line names the measured owner and the disposition, never the lease backend's error
text. A URL-shaped identity label is rejected here just as it is in the refusal formatter: the symbol
is the digest that belongs in durable rows, and a connection URL is never a safe log label.
*/
export function formatDatabaseEngineClaimLostMessage(input: {
  outcome: DatabaseEngineClaimLossOutcome;
  holderOwnerTaskId?: string | null;
  identityLabel?: string;
}): string {
  const owner = input.holderOwnerTaskId ?? null;
  const ownerMatch = owner ? /^pid:(\d+):([a-z-]+)$/.exec(owner) : null;
  const holderText = ownerMatch
    ? `pid ${ownerMatch[1]} (a \`fn ${ownerMatch[2]}\`)`
    : owner
      ? `process "${owner}"`
      : "a foreign owner";
  const safeIdentity = input.identityLabel
    && !input.identityLabel.includes("://")
    && !input.identityLabel.includes("@")
    ? ` against ${input.identityLabel}`
    : "";
  if (input.outcome === "lost-to-foreign-owner") {
    return `Database engine claim was lost to ${holderText}; engine lanes are being stopped${safeIdentity}.`;
  }
  if (input.outcome === "lapsed-reacquired") {
    return `Database engine claim lapsed and was re-acquired; engine lanes may continue${safeIdentity}.`;
  }
  return `Database engine claim became unaskable; engine lanes may continue because no foreign owner was proven${safeIdentity}.`;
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
