/**
 * Embedded cluster ownership: one owner per data directory, a per-directory
 * lock over start/stop, and a pure decision over what a shutdown may do.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * The production outage this module exists for: a SIGTERMed dashboard reached
 * embedded-postgres `stop()` 22 minutes after its signal and stopped the
 * cluster anyway. `stop()`'s only guard was `ownsProcess`, a boolean recording
 * which process SPAWNED the postmaster. That is the wrong axis. `pg_ctl stop`
 * and `postmaster.pid` both resolve their target through the SHARED data
 * directory, so nothing on that axis can see that the cluster's only remaining
 * clients belong to a SURVIVING process. The signal put the postmaster into a
 * smart shutdown, a smart shutdown waits for every client backend, the
 * remaining backends never left because their owner was healthy, and every new
 * connection was refused with `FATAL: the database system is shutting down` for
 * 4 h 28 m.
 *
 * So ownership here is decided on EVIDENCE, from two sources:
 *  - a durable per-data-directory claim, which answers "who is entitled to
 *    signal this cluster", and
 *  - the client-backend census in `cluster-client-census.ts`, which answers
 *    "is anyone still using it".
 * `ownsProcess` survives as a NECESSARY condition and stops being a sufficient
 * one. The default answer of {@link decideClusterStopAction} when the evidence
 * is missing, stale, or inconclusive is to issue NO SIGNAL, because the two
 * failure modes are not symmetric: leaving a cluster running costs a stray
 * postmaster that the next boot joins or reclaims, while signalling a cluster
 * somebody else is using costs the outage above.
 *
 * Nothing in this file starts, stops, or signals a postmaster. It reads files,
 * writes one file atomically, serializes callers, and returns decisions.
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import type { ClusterClientCensus } from "./cluster-client-census.js";

/* ------------------------------------------------------------------ *
 * Shutdown mode
 * ------------------------------------------------------------------ */

/**
 * What a teardown is permitted to do to the embedded cluster.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * Before this enum, the mode was undelegated-but-assumed: `embedded-postgres`'s
 * `stop()` issues SIGINT (verified against `embedded-postgres@15.18.0-beta.17`),
 * which is PostgreSQL's SMART shutdown class, and the module header described
 * `stop()` as "SIGINT (pg_ctl semantics)" without anyone choosing it. Smart
 * shutdown waits for every client backend to leave, which is exactly the wait
 * that never finished in the outage. `fast` is the mode that cannot wait
 * forever: it disconnects clients instead of waiting for them.
 *  - `auto`: the census decides (the shipped default).
 *  - `never`: never signal. The in-process equivalent of pointing Fusion at an
 *    external database container, which is the mitigation operators applied
 *    manually to escape this outage.
 *  - `fast`: stop, in the bounded mode that terminates client connections.
 *  - `immediate`: SIGQUIT, operator-only. A DIRTY shutdown that leaves the
 *    cluster to crash-recover its WAL on next start. Never chosen
 *    automatically, and never chosen because a stop timed out.
 */
export type ClusterStopMode = "auto" | "never" | "fast" | "immediate";

/** The single environment value that pins the stop mode. */
export const CLUSTER_STOP_MODE_ENV = "FUSION_EMBEDDED_PG_STOP_MODE";

export const DEFAULT_CLUSTER_STOP_MODE: ClusterStopMode = "auto";

const STOP_MODE_VALUES: readonly ClusterStopMode[] = ["auto", "never", "fast", "immediate"];

export interface ClusterStopModeResolution {
  readonly mode: ClusterStopMode;
  /** True when the env value was present but not one of the four, so `auto` won. */
  readonly fellBack: boolean;
  /** The unrecognized raw value, trimmed and capped, for the log line. Never a URL or path. */
  readonly rejectedValue?: string;
}

/**
 * Resolve the operator's stop-mode pin from {@link CLUSTER_STOP_MODE_ENV}.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * One environment value resolved at one site. An unrecognized value falls back
 * to `auto` and says so rather than silently disabling shutdown or silently
 * escalating to immediate: the operator who typos `immediate` must not get a
 * dirty shutdown, and the operator who typos `never` must not get the outage
 * back. The rejected value is returned so the CALLER logs it; this module does
 * not own a logger, and a value read from the environment is not a credential
 * but is still not something to interpolate into an audit row.
 */
export function resolveClusterStopMode(
  env: NodeJS.ProcessEnv = process.env,
): ClusterStopModeResolution {
  const raw = env[CLUSTER_STOP_MODE_ENV];
  if (raw === undefined || raw.trim() === "") {
    return { mode: DEFAULT_CLUSTER_STOP_MODE, fellBack: false };
  }
  const normalized = raw.trim().toLowerCase();
  if ((STOP_MODE_VALUES as readonly string[]).includes(normalized)) {
    return { mode: normalized as ClusterStopMode, fellBack: false };
  }
  return {
    mode: DEFAULT_CLUSTER_STOP_MODE,
    fellBack: true,
    rejectedValue: normalized.slice(0, 32),
  };
}

/* ------------------------------------------------------------------ *
 * Process liveness (tri-state)
 * ------------------------------------------------------------------ */

/**
 * Signal-0 liveness, as three answers rather than two.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * `embedded-lifecycle.ts` has `isPostmasterProcessAlive()` returning a boolean.
 * A boolean cannot express the claim's third case. `ESRCH` is a provably dead
 * pid, which licenses a takeover; `EPERM` is a live process owned by somebody
 * else, which forbids one; and any other errno says nothing about the process
 * at all, which must ALSO forbid one even though it reads like `ESRCH` to a
 * two-valued helper. Collapsing "unknown" into "dead" is how a reclaim steals a
 * claim from a healthy owner during a permissions or pid-namespace oddity.
 */
export type ProcessLiveness = "alive" | "dead" | "unknown";

export function probeProcessLiveness(
  pid: number,
  kill: (pid: number, signal: number) => void = process.kill,
): ProcessLiveness {
  if (!Number.isInteger(pid) || pid <= 0) return "dead";
  try {
    kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") return "dead";
    if (code === "EPERM") return "alive";
    return "unknown";
  }
}

/* ------------------------------------------------------------------ *
 * The durable per-data-directory claim
 * ------------------------------------------------------------------ */

/**
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * The claim lives BESIDE the data directory, never inside it. Two readers must
 * keep seeing an untouched PGDATA: `isDataDirInitialized()`, which decides
 * whether to run `initdb` from the presence of `PG_VERSION`, and PostgreSQL's
 * own startup reclaim of a stale `postmaster.pid`. An extra file in PGDATA is
 * also a file `pg_basebackup` and any future backup/restore path would carry
 * around as if it were cluster state, which it is not — it is process state
 * with a lifetime shorter than one boot.
 */
export function clusterClaimPath(dataDir: string): string {
  return join(dirname(dataDir), `.${basename(dataDir)}.fusion-cluster-claim.json`);
}

/** Current claim payload shape. */
export const CLUSTER_CLAIM_SCHEMA = 1;

export interface ClusterOwnerRecord {
  readonly schema: number;
  /** The Fusion process that holds the claim. */
  readonly pid: number;
  /** The postmaster that process started. */
  readonly postmasterPid: number | null;
  /** TCP port the cluster listens on. */
  readonly port: number | null;
  /** Fences release: only the claiming instance may release its own claim. */
  readonly instanceToken: string;
  /** ISO instant of the claim. */
  readonly claimedAt: string;
  /**
   * Generation identity of the postmaster this claim covers: its pid plus its
   * own start time from `postmaster.pid` line 3. Two postmasters can share a
   * pid across a reboot; they cannot share (pid, start time).
   */
  readonly postmasterGeneration: string | null;
}

export type ClusterClaimReadState =
  | "absent"
  | "mine"
  | "live-foreign"
  | "dead-foreign"
  | "unparseable";

export interface ClusterClaimSnapshot {
  readonly state: ClusterClaimReadState;
  readonly record: ClusterOwnerRecord | null;
  /** Path is a real filesystem location, so it is returned for the log line only. */
  readonly path: string;
}

function parseOwnerRecord(text: string): ClusterOwnerRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const raw = parsed as Record<string, unknown>;
  if (raw.schema !== CLUSTER_CLAIM_SCHEMA) return null;
  if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  if (typeof raw.instanceToken !== "string" || raw.instanceToken.length === 0) return null;
  return {
    schema: CLUSTER_CLAIM_SCHEMA,
    pid: raw.pid,
    postmasterPid:
      typeof raw.postmasterPid === "number" && Number.isInteger(raw.postmasterPid)
        ? raw.postmasterPid
        : null,
    port: typeof raw.port === "number" && Number.isInteger(raw.port) ? raw.port : null,
    instanceToken: raw.instanceToken,
    claimedAt: typeof raw.claimedAt === "string" ? raw.claimedAt : "",
    postmasterGeneration:
      typeof raw.postmasterGeneration === "string" ? raw.postmasterGeneration : null,
  };
}

/**
 * Read the claim and classify it against the live process table.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * A claim whose holder is dead is `dead-foreign`, which licenses a takeover;
 * one whose holder is alive is `live-foreign`, which does not. An UNPARSEABLE
 * claim classifies as neither mine nor reclaimable, because a half-read record
 * could describe a healthy owner: the safe answer is the same as for a live
 * holder, which is to leave the cluster alone. This is also why the crash/kill
 * path cannot immortalize a cluster: a hard kill leaves no `stop()` behind, so
 * the claim is reclaimed on the next boot from the holder's proven death.
 */
export function readClusterClaim(
  dataDir: string,
  instanceToken: string,
  probeLiveness: (pid: number) => ProcessLiveness = probeProcessLiveness,
): ClusterClaimSnapshot {
  const path = clusterClaimPath(dataDir);
  let text: string;
  try {
    if (!existsSync(path)) return { state: "absent", record: null, path };
    text = readFileSync(path, "utf-8");
  } catch {
    return { state: "unparseable", record: null, path };
  }
  const record = parseOwnerRecord(text);
  if (!record) return { state: "unparseable", record: null, path };
  if (record.instanceToken === instanceToken) {
    return { state: "mine", record, path };
  }
  const liveness = probeLiveness(record.pid);
  return {
    state: liveness === "dead" ? "dead-foreign" : "live-foreign",
    record,
    path,
  };
}

export type ClusterClaimOutcome =
  | "claimed"
  | "already-mine"
  | "refused-live-holder"
  | "refused-unparseable"
  | "took-over-dead-holder"
  | "took-over-previous-generation";

export interface ClusterClaimResult {
  readonly outcome: ClusterClaimOutcome;
  readonly record: ClusterOwnerRecord | null;
}

/**
 * Read the postmaster generation identity: `(pid, start time)` from
 * `postmaster.pid`. Returns null when the file is absent or unreadable, which
 * is never treated as a match for any recorded generation.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * Line 3 is PostgreSQL's own postmaster start timestamp. It is what lets a
 * takeover prove "the postmaster this claim describes is gone" without proving
 * anything about a pid that may since have been recycled to an unrelated
 * process — the case where `probeProcessLiveness` rightly answers `alive` and
 * a pid-only comparison would wrongly refuse the reclaim forever.
 */
export function readPostmasterGeneration(dataDir: string): string | null {
  try {
    const lines = readFileSync(join(dataDir, "postmaster.pid"), "utf-8").split("\n");
    const pid = parseInt((lines[0] ?? "").trim(), 10);
    const startedAt = (lines[2] ?? "").trim();
    if (!Number.isFinite(pid) || pid <= 0 || startedAt === "") return null;
    return `${pid}:${startedAt}`;
  } catch {
    return null;
  }
}

/**
 * Atomically claim the cluster. Never a read-modify-write.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * The write is an exclusive create (`wx`): two concurrent boots cannot both
 * think they won, because the loser gets `EEXIST` rather than a merged view of
 * a file it half-wrote. A takeover is a rename-aside of the proven-dead record
 * followed by a fresh exclusive create, so even the takeover path never edits a
 * record in place. Takeover is permitted on exactly two proofs — the recorded
 * holder process is provably DEAD, or the recorded postmaster generation is
 * provably not the generation now on disk — and on nothing else.
 */
export function claimClusterOwnership(
  dataDir: string,
  input: {
    readonly pid?: number;
    readonly postmasterPid?: number | null;
    readonly port?: number | null;
    readonly instanceToken: string;
  },
  probeLiveness: (pid: number) => ProcessLiveness = probeProcessLiveness,
  now: () => Date = () => new Date(),
): ClusterClaimResult {
  const record: ClusterOwnerRecord = {
    schema: CLUSTER_CLAIM_SCHEMA,
    pid: input.pid ?? process.pid,
    postmasterPid: input.postmasterPid ?? null,
    port: input.port ?? null,
    instanceToken: input.instanceToken,
    claimedAt: now().toISOString(),
    postmasterGeneration: readPostmasterGeneration(dataDir),
  };
  const path = clusterClaimPath(dataDir);

  const write = (): ClusterClaimResult | null => {
    try {
      writeFileSync(path, JSON.stringify(record), { flag: "wx" });
      return { outcome: "claimed", record };
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") return null;
      throw error;
    }
  };

  const first = write();
  if (first) return first;

  const existingText = (() => {
    try {
      return readFileSync(path, "utf-8");
    } catch {
      return null;
    }
  })();
  const existing = existingText === null ? null : parseOwnerRecord(existingText);
  if (!existing) return { outcome: "refused-unparseable", record: null };
  if (existing.instanceToken === record.instanceToken) {
    return { outcome: "already-mine", record: existing };
  }

  const holderDead = probeLiveness(existing.pid) === "dead";
  const currentGeneration = readPostmasterGeneration(dataDir);
  const previousGeneration =
    currentGeneration !== null &&
    existing.postmasterGeneration !== null &&
    existing.postmasterGeneration !== currentGeneration;

  if (!holderDead && !previousGeneration) {
    return {
      outcome: existing.pid === process.pid ? "already-mine" : "refused-live-holder",
      record: existing,
    };
  }

  // Rename the dead record aside rather than deleting it, so a crash between
  // the rename and the new create leaves the evidence on disk instead of a
  // hole. The `.stale` suffix is overwritten by the next such rename.
  try {
    renameSync(path, `${path}.stale`);
  } catch {
    // Lost the race for the rename; the exclusive create below decides.
  }
  const again = write();
  if (again) {
    return {
      outcome: holderDead ? "took-over-dead-holder" : "took-over-previous-generation",
      record,
    };
  }
  const lost = readClusterClaim(dataDir, record.instanceToken, probeLiveness);
  return {
    outcome: lost.state === "mine" ? "already-mine" : "refused-live-holder",
    record: lost.record,
  };
}

/**
 * Release the claim, fenced to its own token.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * Release reads first and unlinks only when the recorded token is THIS
 * instance's, so an exiting process can never delete a claim a newer boot wrote
 * after it decided to stop. The window between that read and the unlink needs
 * the holder to die mid-statement, and its consequence is a stale claim the
 * dead-holder reclaim already handles, so it is bounded without a second
 * filesystem primitive the platform may not offer.
 */
export function releaseClusterClaim(
  dataDir: string,
  instanceToken: string,
  probeLiveness: (pid: number) => ProcessLiveness = probeProcessLiveness,
): boolean {
  const snapshot = readClusterClaim(dataDir, instanceToken, probeLiveness);
  if (snapshot.state !== "mine") return false;
  try {
    unlinkSync(snapshot.path);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * The per-data-directory lock
 * ------------------------------------------------------------------ */

/**
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * The 350 ms flap is the same blindness in a faster clock: one boot's teardown
 * landed on another boot's just-started cluster. Cross-process ordering is the
 * claim's job; this map is the in-process half, and it is what stops a single
 * process from interleaving its own boot and teardown against one data dir
 * (the transient capacity probes do exactly this: construct a store, shut it
 * down a few hundred ms later, sometimes twice in one tick).
 *
 * One chain per resolved data directory. Entries persist for the process
 * lifetime, which is bounded by the number of distinct data directories a
 * process touches — for the dashboard, one.
 */
const lifecycleChains = new Map<string, Promise<unknown>>();

export interface ClusterLockOptions {
  /** Bound on the operation inside the lock. Defaults to 30s. */
  readonly timeoutMs?: number;
  /** Injectable clock for tests. */
  readonly setTimeoutImpl?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeoutImpl?: (handle: unknown) => void;
}

export class ClusterLockTimeoutError extends Error {
  constructor(dataDir: string, timeoutMs: number) {
    super(
      `embedded postgres: cluster operation on ${basename(dirname(dataDir)) || basename(dataDir)} exceeded ${timeoutMs}ms and was released from the cluster lock`,
    );
    this.name = "ClusterLockTimeoutError";
  }
}

/**
 * Run `operation` as the only start/stop sequence for this data directory.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * The lock is released in a `finally` even when the operation is still running:
 * a stop that hangs must not also block the next boot forever, which would
 * recreate the outage with a lock instead of a postmaster. The timeout is a
 * RELEASE of the lock, not a cancellation of the operation, and the operation's
 * own result is still awaited by its caller — it is simply no longer exclusive.
 * A timeout NEVER escalates the shutdown mode; escalation is the operator's
 * choice through {@link CLUSTER_STOP_MODE_ENV} and nobody else's.
 */
export async function withClusterLifecycleLock<T>(
  dataDir: string,
  operation: () => Promise<T>,
  options: ClusterLockOptions = {},
): Promise<T> {
  const key = join(dataDir);
  const previous = lifecycleChains.get(key) ?? Promise.resolve();

  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  // The chain entry settles when the lock is RELEASED (timeout included), not
  // when the operation finishes, so a hung operation cannot hold the queue.
  const chained = previous.then(() => gate);
  lifecycleChains.set(key, chained.catch(() => undefined));

  await previous.catch(() => undefined);
  try {
    return await runBounded(operation, dataDir, options);
  } finally {
    // Unconditional release, including on the timeout path: the queue advances
    // even while a hung operation is still running behind it.
    releaseGate();
    if (lifecycleChains.get(key) === chained) {
      lifecycleChains.delete(key);
    }
  }
}

/** Await `operation` under a wall-clock bound, without cancelling it. */
async function runBounded<T>(
  operation: () => Promise<T>,
  dataDir: string,
  options: ClusterLockOptions,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return await operation();

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const fireTimeout = (): void => {
      if (settled) return;
      settled = true;
      reject(new ClusterLockTimeoutError(dataDir, timeoutMs));
    };
    const injected = options.setTimeoutImpl !== undefined;
    const handle = injected
      ? options.setTimeoutImpl!(fireTimeout, timeoutMs)
      : setTimeout(fireTimeout, timeoutMs);
    const disarm = (): void => {
      if (injected) options.clearTimeoutImpl?.(handle);
      else clearTimeout(handle as ReturnType<typeof setTimeout>);
    };
    operation().then(
      (value) => {
        if (settled) return;
        settled = true;
        disarm();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        disarm();
        reject(error);
      },
    );
  });
}

/* ------------------------------------------------------------------ *
 * The decision
 * ------------------------------------------------------------------ */

/**
 * Why a shutdown is stopping the cluster.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * `shutdown` is an ordinary teardown: the caller is leaving and wants the
 * cluster stopped if and only if nothing else is using it.
 * `own-start-rollback` is a start that never completed and is undoing the
 * postmaster ITSELF just spawned, inside the cluster lock, milliseconds after
 * launching it. The census cannot enumerate clients during that window because
 * the cluster is still in recovery, and refusing there would orphan a
 * postmaster this process started and nobody else can identify — which is the
 * VAL-CONN-007 guarantee this card must not break. The two intents genuinely
 * need different answers on the same `starting-up` evidence, so the intent is an
 * input rather than something inferred from a timestamp.
 */
export type ClusterStopIntent = "shutdown" | "own-start-rollback";

/** Closed action set. Nothing in it is a smart-mode stop, because smart is gone. */
export type ClusterStopAction =
  /** Signal the postmaster this process holds, in fast mode. */
  | "stop-fast"
  /** Signal in immediate (SIGQUIT) mode. Operator-selected only. */
  | "stop-immediate"
  /** Walk away: release the claim, issue no signal, leave the cluster running. */
  | "detach-leave-running"
  /** Issue no signal because the evidence did not license one. */
  | "no-signal";

/** Fixed reason codes. Every refusal the operator can see is one of these. */
export type ClusterStopReason =
  | "mode-never"
  | "not-process-owner"
  | "claim-absent"
  | "claim-unparseable"
  | "claim-held-by-live-foreign"
  | "claim-held-by-dead-foreign"
  | "cluster-shutting-down"
  | "cluster-unreachable"
  | "cluster-starting-up"
  | "census-unavailable"
  | "peer-census-live"
  | "foreign-client-backends-live"
  | "own-start-rollback"
  | "no-live-client-backends"
  | "mode-immediate";

export interface ClusterStopDecisionInput {
  /** The resolved operator mode. */
  readonly mode: ClusterStopMode;
  /** Necessary condition, no longer sufficient: this process spawned the postmaster. */
  readonly ownsProcess: boolean;
  /** Result of {@link readClusterClaim} for this instance's token. */
  readonly claimState: ClusterClaimReadState;
  /** Census result, or null when no census could be attempted. */
  readonly census: ClusterClientCensus | null;
  /**
   * Why this stop is happening, and the ONLY axis that can carry an entitlement.
   *
   * FNXC:ClusterShutdown 2026-11-23-08:05 (RUFU-929):
   * The distinction that matters lives in the seconds around a start, where the
   * claim does not exist yet and the cluster is not yet queryable, but a cancelled
   * start must still stop what it spawned (VAL-CONN-007). `own-start-rollback`
   * names exactly that situation and satisfies the ENTITLEMENT rungs.
   *
   * FNXC:ClusterShutdown 2026-11-26-21:56 (RUFU-929 code-review P0):
   * This input used to have a second, parallel entitlement — a
   * `holdsSpawnedHandle` flag — and it was the wrong axis. "I still hold the
   * handle" is true for EVERY owned instance at the moment an ordinary teardown
   * decides, because `finishLocalTeardown()` nulls the handle only AFTER the
   * decision runs. It therefore silently overrode every evidence-less refusal rung
   * in production: a census that timed out, a claim the boot never wrote, and a
   * cluster still in crash recovery all resolved to a fast-mode signal at a
   * postmaster whose clients might belong to a surviving process — which is the
   * outage this card exists to close, made worse, because fast mode disconnects
   * those clients instead of merely waiting. The unit tests for those rungs stayed
   * green because a pure function has no live handle to pass, so the tested input
   * shape was not production's. There is now no way to express "I hold it" without
   * also saying which kind of stop that is.
   */
  readonly intent?: ClusterStopIntent;
}

export interface ClusterStopDecision {
  readonly action: ClusterStopAction;
  readonly reason: ClusterStopReason;
}

/**
 * Decide what a teardown may do to the cluster. Pure over observed evidence.
 *
 * FNXC:ClusterOwnership 2026-11-23-06:35 (RUFU-929):
 * The ladder below is the whole card in fifteen lines. The order is load
 * bearing and each rung is a distinct refusal an operator can grep for.
 *  1. The operator can always pin `never`, which is the container mitigation
 *     expressed in-process: no signal, ever, from this code path.
 *  2. `ownsProcess` stays as rung 2. It must stay FIRST among the ownership
 *     checks or a joiner that read a live cluster could claim its way into
 *     stopping it — the guarantee VAL-CONN-007 was written for.
 *  3. The claim decides entitlement. Absent/unparseable/live-foreign all refuse,
 *     because none of them PROVES this process may signal the cluster.
 *  4. Cluster reach decides whether a signal would even do anything. Already
 *     `shutting-down` means a signal is in flight and a second one is how a
 *     data directory gets corrupted; `unreachable` means there is no
 *     postmaster to receive one.
 *  5. `peer-census-live` refuses while ANOTHER process is running its own
 *     census. Two teardowns deciding concurrently is the flap's shape, and
 *     neither can see what the other is about to do.
 *  6. Live client backends are the outage row: `ownsProcess` true, claim mine,
 *     cluster ready, and someone else connected. The answer is
 *     `detach-leave-running`, which is precisely what would have turned a 4 h
 *     28 m blackout into one log line.
 *  7. Only now, with the cluster ready and empty of foreign clients, does the
 *     mode choose the signal, and the only mode it can choose is fast (or
 *     immediate when the operator pinned it).
 *
 * KNOWN NARROW RESIDUE, stated rather than papered over: a surviving process
 * whose pools have all idled out presents ZERO client backends at the instant
 * of the census, and the claim cannot show it either (a joiner never claims).
 * Such a stop is allowed and is self-recovering — the survivor's next query
 * fails, it reconnects, and an embedded cluster restarted on an intact data
 * directory serves it again — which is a restart, not the permanent wedge this
 * card removes. Closing that window needs a cross-process live-lease heartbeat,
 * which is bigger than this card and is recorded as a follow-up.
 */
export function decideClusterStopAction(input: ClusterStopDecisionInput): ClusterStopDecision {
  const intent: ClusterStopIntent = input.intent ?? "shutdown";

  if (input.mode === "never") return { action: "no-signal", reason: "mode-never" };
  if (!input.ownsProcess) return { action: "no-signal", reason: "not-process-owner" };

  const rollbackEntitled =
    /*
    FNXC:ClusterShutdown 2026-11-26-21:56 (RUFU-929 code-review P0):
    The intent is the whole entitlement, and nothing else may carry it. A rolled
    back start is undoing work THIS call spawned, so it may act on evidence an
    ordinary shutdown must not wait for; an ordinary shutdown has to prove the
    cluster is empty of anyone else before a signal is owed to it. The previous
    `|| input.holdsSpawnedHandle === true` clause read as harmless ("it did spawn
    it") and was the outage: the handle is live during every ordinary shutdown of
    an owned instance, so it made the rungs below unreachable in production.
    */
    intent === "own-start-rollback";

  switch (input.claimState) {
    case "absent":
      if (!rollbackEntitled) return { action: "no-signal", reason: "claim-absent" };
      break;
    case "unparseable":
      if (!rollbackEntitled) return { action: "no-signal", reason: "claim-unparseable" };
      break;
    case "live-foreign":
      return { action: "detach-leave-running", reason: "claim-held-by-live-foreign" };
    case "dead-foreign":
      // Someone else's claim, held by a process now proven dead. It is not this
      // process's entitlement to signal, and the reason code must not claim the
      // holder is live when the probe proved the opposite. This process issues
      // no signal; whoever claims next reclaims it through the dead-holder path.
      return { action: "no-signal", reason: "claim-held-by-dead-foreign" };
    case "mine":
      break;
  }

  const census = input.census;
  if (!census) {
    // No census at all. An unmeasured cluster is left running; the one exception
    // is the rollback of this process's own start, which is entitled by its
    // intent and must not leave a postmaster only it can identify.
    if (!rollbackEntitled) return { action: "no-signal", reason: "census-unavailable" };
    return input.mode === "immediate"
      ? { action: "stop-immediate", reason: "own-start-rollback" }
      : { action: "stop-fast", reason: "own-start-rollback" };
  }

  if (census.reach === "shutting-down") {
    return { action: "no-signal", reason: "cluster-shutting-down" };
  }
  /*
  FNXC:ClusterOwnership 2026-11-23-08:05 (RUFU-929):
  `unreachable` is the census saying NOTHING IS LISTENING (ECONNREFUSED), which
  is positive evidence of zero client backends rather than an absence of
  evidence: a cluster that accepts no connections cannot be holding anyone's
  session. Refusing here would leave a postmaster this process spawned and no
  process able to identify it as its owner — the one case where fail-closed
  creates an orphan instead of preventing a blackout. `starting-up` is the
  opposite case and stays a refusal: during recovery the postmaster IS listening
  and refusing clients with 57P03, so a joiner may be mid-retry, and stopping it
  is the 350 ms flap. `unknown` is a genuine inability to see and stays a refusal.
  */
  if (census.reach === "unreachable") {
    return input.mode === "immediate"
      ? { action: "stop-immediate", reason: "cluster-unreachable" }
      : { action: "stop-fast", reason: "cluster-unreachable" };
  }
  if (census.reach === "unknown" || census.reach === "starting-up") {
    // During a rollback of our OWN start the cluster is legitimately not yet
    // queryable, and the postmaster is ours by construction (this call spawned it
    // and is undoing that start). Undoing it is the VAL-CONN-007 guarantee.
    if (rollbackEntitled) {
      return input.mode === "immediate"
        ? { action: "stop-immediate", reason: "own-start-rollback" }
        : { action: "stop-fast", reason: "own-start-rollback" };
    }
    return {
      action: "no-signal",
      reason: census.reach === "unknown" ? "census-unavailable" : "cluster-starting-up",
    };
  }

  // reach === "ready" from here: the counts are real reads.
  if (census.ownershipProbeBackends > 0) {
    return { action: "no-signal", reason: "peer-census-live" };
  }
  if (census.liveClientBackends > 0) {
    return { action: "detach-leave-running", reason: "foreign-client-backends-live" };
  }

  if (input.mode === "immediate") {
    return { action: "stop-immediate", reason: "mode-immediate" };
  }
  return {
    action: "stop-fast",
    reason: intent === "own-start-rollback" ? "own-start-rollback" : "no-live-client-backends",
  };
}

/** A fresh per-instance claim token. */
export function newClusterInstanceToken(): string {
  return randomUUID();
}
