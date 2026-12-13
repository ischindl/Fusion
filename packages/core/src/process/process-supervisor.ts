import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createLogger } from "./logger.js";

const log = createLogger("process-supervisor");

/*
FNXC:SystemPanel 2026-07-12-10:40:
Exit code contract for operator-requested in-place restarts (dashboard System
panel "Restart"/"Rebuild & restart"). A supervised fusion process exits with
this code to signal "respawn me immediately"; supervisors (`fn dashboard
--supervise`'s runDashboardSupervised loop and scripts/dev-with-memory.mjs,
which hardcodes 86 because plain .mjs cannot import TS) treat it as an
intentional restart — no crash-backoff, no restart-budget consumption. Any
other non-zero exit remains a crash. Keep the literal in sync with
scripts/dev-with-memory.mjs.
*/
export const FUSION_RESTART_EXIT_CODE = 86;

/* FNXC:ProjectPartitionMerge 2026-07-20-12:00: A classified unique-constraint startup failure is deterministic, so supervised dashboard boot must stop once rather than consume the crash-restart budget. */
export const FUSION_NON_RETRYABLE_EXIT_CODE = 87;

/*
FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
The planned-recycle exit code and the re-attach env marker. A recycle is a SUPERVISED, intentional
replacement: the parent signals the child (SIGUSR2), the child exits with this code through its normal
guarded shutdown, and the supervisor loop records cause "recycle" WITHOUT consuming the crash budget
(a planned swap is not a death) and respawns immediately with FUSION_RECYCLE_RESTART set. The child's
embedded engine reads the marker to skip the full startup-recovery (batch-1) sweep on a re-attach —
replaying that sweep on every recycle is the tradeoff the opt-in setting documents, and periodic
self-healing maintenance still covers anything the skipped sweep would have repaired.
The recycle path must never be confused with the external watchdog or deploy script that deliberately
kills this process: those write no exit code at all and stay out of this contract entirely.
*/
export const FUSION_RECYCLE_EXIT_CODE = 88;
export const FUSION_RECYCLE_RESTART_ENV = "FUSION_RECYCLE_RESTART";

/** True when this process was respawned by the supervisor for a planned recycle re-attach. */
export function isRecycleReattachEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env[FUSION_RECYCLE_RESTART_ENV] === "1";
}

const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_MAX_LIFETIME_MS = 600_000;

/*
FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
Spawn ceiling. The supervisor's registry is the set of live supervised children; an unbounded spawn
loop (a crash-restart bug, a caller that never releases) would otherwise grow it without limit. The
ceiling refuses a spawn BEFORE anything is created — the refusal is the existing error path (a
synchronous throw from superviseSpawn), nothing spawns, and the refusal is counted so a caller can
observe the bound actually firing instead of guessing. This bound is a COUNT; it is deliberately
independent of the per-child maxLifetimeMs kill, which bounds one child's age, not the registry's size.
*/
const DEFAULT_SUPERVISED_SPAWN_CEILING = 64;
let spawnCeiling = DEFAULT_SUPERVISED_SPAWN_CEILING;
let spawnRefusalCount = 0;

/** Test seam: set the spawn ceiling (0 refuses every spawn). Reset restores the default. */
export function __setSupervisedSpawnCeilingForTests(ceiling: number): void {
  spawnCeiling = ceiling;
}
const MAX_KILL_WAIT_MS = 1_000;

type ShutdownReason =
  | { kind: "signal"; signal: NodeJS.Signals }
  | { kind: "fatal"; source: "uncaughtException" | "unhandledRejection"; error: unknown }
  | { kind: "exit"; code: number }
  | { kind: "lifetime"; pid: number }
  | { kind: "test"; label: string };

export interface SuperviseSpawnOptions extends Omit<SpawnOptions, "detached"> {
  /** Override spawn for tests or alternate process factories. */
  spawnImpl?: typeof spawn;
  /**
   * Grace period between SIGTERM and SIGKILL when the supervisor tears a child
   * down because the parent is exiting or a lifetime limit expires.
   */
  killGraceMs?: number;
  /**
   * Maximum time a supervised child may live before the supervisor forces it
   * down. The timer is `unref()`'d so it never keeps the parent process alive.
   */
  maxLifetimeMs?: number;
}

export interface SupervisedExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface SupervisedChild {
  pid: number | undefined;
  /**
   * POSIX process-group id (same as child pid when `detached: true`).
   * Windows cannot target negative PIDs, so `pgid` is `null` there.
   */
  pgid: number | null;
  child: ChildProcess;
  kill(signal?: NodeJS.Signals): void;
  waitExit(): Promise<SupervisedExit>;
}

interface RegistryEntry {
  child: ChildProcess;
  pid: number | undefined;
  pgid: number | null;
  /**
   * FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
   * Closed-vocabulary classification computed once at registration from the spawn command. The
   * kind is the ONLY spawn-derived string that may ever reach a metric label: command text,
   * arguments, paths, and pids must never do so, because the label set is rendered on the
   * unauthenticated /metrics endpoint.
   */
  kind: SupervisedProcessKind;
  killGraceMs: number;
  waitExit: Promise<SupervisedExit>;
  lifetimeTimer: NodeJS.Timeout | null;
  settled: boolean;
  closeResult: SupervisedExit | null;
}

/*
FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
The CLOSED kind vocabulary for supervised-child classification. A closed set is mandatory: this
string becomes a Prometheus label value on the unauthenticated /metrics endpoint, so an open set
(or the raw command) would leak command text into an unauthenticated body.
*/
export type SupervisedProcessKind =
  | "git"
  | "node"
  | "package-manager"
  | "shell"
  | "systemd-run"
  | "test-runner"
  | "other";

/**
 * Classify a spawn command into the closed kind vocabulary.
 *
 * The rule: skip a leading `exec` token (the resource-bound wrapper replaces the spawn shell with
 * `exec systemd-run ...`, so the wrapper's own payload must not decide the kind), take the
 * basename of the first remaining token, and map it through the closed set. Everything unknown is
 * `other` — never the command text itself.
 */
export function classifySupervisedCommand(command: string): SupervisedProcessKind {
  const tokens = command.trim().split(/\s+/).filter((token) => token.length > 0);
  let index = 0;
  if (tokens[index] === "exec") {
    index += 1;
  }
  const first = tokens[index];
  if (!first) return "other";
  const slash = first.lastIndexOf("/");
  const base = slash >= 0 ? first.slice(slash + 1) : first;
  switch (base) {
    case "git":
      return "git";
    case "node":
      return "node";
    case "pnpm":
    case "npm":
    case "yarn":
    case "bun":
    case "npx":
    case "corepack":
      return "package-manager";
    case "sh":
    case "bash":
    case "zsh":
    case "dash":
    case "fish":
      return "shell";
    case "systemd-run":
      return "systemd-run";
    case "vitest":
    case "jest":
    case "mocha":
      return "test-runner";
    default:
      return "other";
  }
}

const registry = new Map<number, RegistryEntry>();
let handlersInstalled = false;
let activeShutdown: Promise<void> | null = null;
const cleanupHandlers = new Map<string, (...args: unknown[]) => void>();

function currentPlatform(): NodeJS.Platform {
  return process.platform;
}

function usesProcessGroup(platform = currentPlatform()): boolean {
  return platform !== "win32";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatReason(reason: ShutdownReason): string {
  switch (reason.kind) {
    case "signal":
      return reason.signal;
    case "fatal":
      return reason.source;
    case "exit":
      return `exit:${reason.code}`;
    case "lifetime":
      return `maxLifetime:${reason.pid}`;
    case "test":
      return `test:${reason.label}`;
  }
}

function clearLifetimeTimer(entry: RegistryEntry): void {
  if (entry.lifetimeTimer) {
    clearTimeout(entry.lifetimeTimer);
    entry.lifetimeTimer = null;
  }
}

function deregister(entry: RegistryEntry, result: SupervisedExit): void {
  if (entry.settled) {
    return;
  }
  entry.settled = true;
  entry.closeResult = result;
  clearLifetimeTimer(entry);
  if (typeof entry.pid === "number") {
    registry.delete(entry.pid);
    // FNXC:EngineDiagnostics 2026-07-26-09:45: natural close pairs with spawn chatter — debug-only.
    log.debug(`child pid=${entry.pid} exited naturally code=${result.code ?? "null"} signal=${result.signal ?? "null"}`);
  }
}

function killEntry(entry: RegistryEntry, signal: NodeJS.Signals = "SIGTERM"): void {
  if (typeof entry.pid !== "number") {
    return;
  }

  try {
    if (entry.pgid !== null && usesProcessGroup()) {
      process.kill(-entry.pgid, signal);
      return;
    }
    entry.child.kill(signal);
  } catch {
    // Child or process group may already be gone.
  }
}

async function terminateEntry(entry: RegistryEntry, reason: ShutdownReason): Promise<void> {
  if (entry.settled) {
    return;
  }

  log.warn(`terminating pid=${entry.pid ?? "unknown"} pgid=${entry.pgid ?? "n/a"} reason=${formatReason(reason)}`);
  killEntry(entry, "SIGTERM");

  const exitedWithinGrace = await Promise.race([
    entry.waitExit.then(() => true),
    sleep(entry.killGraceMs).then(() => false),
  ]);

  if (exitedWithinGrace || entry.settled) {
    return;
  }

  log.warn(`grace expired for pid=${entry.pid ?? "unknown"}; escalating to SIGKILL`);
  killEntry(entry, "SIGKILL");
  log.warn(`sent SIGKILL to pid=${entry.pid ?? "unknown"} pgid=${entry.pgid ?? "n/a"}`);
  await Promise.race([entry.waitExit, sleep(MAX_KILL_WAIT_MS)]);
}

async function terminateAll(reason: ShutdownReason): Promise<void> {
  if (registry.size === 0) {
    return;
  }

  if (!activeShutdown) {
    activeShutdown = Promise.allSettled(
      [...registry.values()].map((entry) => terminateEntry(entry, reason)),
    ).then(() => undefined).finally(() => {
      activeShutdown = null;
    });
  }

  await activeShutdown;
}

function installHandlers(): void {
  if (handlersInstalled) {
    return;
  }
  handlersInstalled = true;

  const onExit = (code: number) => {
    for (const entry of registry.values()) {
      killEntry(entry, "SIGTERM");
    }
    void code;
  };

  const makeSignalHandler = (signal: NodeJS.Signals) => {
    const handler = () => {
      void terminateAll({ kind: "signal", signal }).finally(() => {
        const listener = cleanupHandlers.get(signal);
        if (listener) {
          process.removeListener(signal, listener as () => void);
        }
        process.kill(process.pid, signal);
      });
    };
    return handler;
  };

  const handleFatal = (source: "uncaughtException" | "unhandledRejection", error: unknown) => {
    void terminateAll({ kind: "fatal", source, error }).finally(() => {
      const listener = cleanupHandlers.get(source);
      if (listener) {
        process.removeListener(source, listener as (value: unknown) => void);
      }
      if (source === "uncaughtException") {
        throw error instanceof Error ? error : new Error(String(error));
      }
      throw error instanceof Error ? error : new Error(`Unhandled rejection: ${String(error)}`);
    });
  };

  cleanupHandlers.set("exit", onExit as (...args: unknown[]) => void);
  process.on("exit", onExit);

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const handler = makeSignalHandler(signal);
    cleanupHandlers.set(signal, handler as (...args: unknown[]) => void);
    process.on(signal, handler);
  }

  const uncaughtHandler = (error: unknown) => {
    handleFatal("uncaughtException", error);
  };
  cleanupHandlers.set("uncaughtException", uncaughtHandler as (...args: unknown[]) => void);
  process.on("uncaughtException", uncaughtHandler);

  const rejectionHandler = (reason: unknown) => {
    handleFatal("unhandledRejection", reason);
  };
  cleanupHandlers.set("unhandledRejection", rejectionHandler as (...args: unknown[]) => void);
  process.on("unhandledRejection", rejectionHandler);
}

/**
 * Spawn a child process under parent-death supervision.
 *
 * On POSIX, the child is spawned with `detached: true`, which makes it the
 * leader of a new process group. That lets the supervisor tear down the full
 * subtree via `process.kill(-pgid, signal)` when the parent exits, receives a
 * termination signal, throws an uncaught error, or hits `maxLifetimeMs`.
 *
 * On Windows, Node cannot signal a negative PID process group, so this falls
 * back to a normal attached spawn plus direct `child.kill(signal)` tracking.
 * That still reaps the immediate child on parent shutdown, but grandchildren
 * are subject to platform limitations unless the child cooperatively forwards
 * termination.
 */
export function superviseSpawn(
  command: string,
  args: readonly string[] = [],
  options: SuperviseSpawnOptions = {},
): SupervisedChild {
  installHandlers();

  const {
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    maxLifetimeMs = DEFAULT_MAX_LIFETIME_MS,
    spawnImpl = spawn,
    ...spawnOptions
  } = options;

  /*
  FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
  Refuse at the ceiling BEFORE spawning anything, through the existing error path. The count is the
  registry size at the moment of the request, so a caller that releases children can spawn again and
  the bound never permanently locks a legitimate caller out.
  */
  if (registry.size >= spawnCeiling) {
    spawnRefusalCount += 1;
    log.warn(
      `supervised spawn refused: registry at ceiling ${registry.size}/${spawnCeiling}; nothing spawned (refusal #${spawnRefusalCount})`,
    );
    throw new Error(
      `Supervised spawn ceiling reached: ${registry.size}/${spawnCeiling} live supervised children. ` +
        "Refusing to spawn another; release a supervised child or raise the ceiling.",
    );
  }

  const processGroup = usesProcessGroup();
  const child = spawnImpl(command, [...args], {
    ...spawnOptions,
    detached: processGroup,
  });

  let resolveExit: ((result: SupervisedExit) => void) | null = null;
  const waitExit = new Promise<SupervisedExit>((resolve) => {
    resolveExit = resolve;
  });

  const entry: RegistryEntry = {
    child,
    pid: child.pid,
    pgid: processGroup && typeof child.pid === "number" ? child.pid : null,
    kind: classifySupervisedCommand(command),
    killGraceMs,
    waitExit,
    lifetimeTimer: null,
    settled: false,
    closeResult: null,
  };

  child.once("close", (code, signal) => {
    const result = { code, signal };
    deregister(entry, result);
    resolveExit?.(result);
  });

  if (typeof child.pid === "number") {
    registry.set(child.pid, entry);
    /*
    FNXC:EngineDiagnostics 2026-07-26-09:45:
    Every supervised subprocess (verification, scripts, tools) logged spawn+exit at info and flooded the TUI. Keep on debug (FUSION_DEBUG=process-supervisor). Terminations, lifetime kills, and missing-pid stay warn.
    */
    log.debug(`spawned pid=${child.pid} pgid=${entry.pgid ?? "n/a"} command=${command}`);
  } else {
    log.warn(`spawned child without pid for command=${command}`);
  }

  if (Number.isFinite(maxLifetimeMs) && maxLifetimeMs > 0) {
    entry.lifetimeTimer = setTimeout(() => {
      log.warn(`maxLifetime exceeded for pid=${entry.pid ?? "unknown"} after ${maxLifetimeMs}ms`);
      void terminateEntry(entry, { kind: "lifetime", pid: entry.pid ?? -1 });
    }, maxLifetimeMs);
    entry.lifetimeTimer.unref();
  }

  return {
    pid: child.pid,
    pgid: entry.pgid,
    child,
    kill(signal = "SIGTERM") {
      killEntry(entry, signal);
    },
    waitExit() {
      return waitExit;
    },
  };
}

/**
 * FNXC:RemoteAccess 2026-09-01-02:54:
 * Hand a supervised child OVER to the machine, so this process exiting no longer kills it.
 *
 * `installHandlers()` registers a `process.on("exit")` hook that SIGTERMs the process group of every
 * registered child, plus signal handlers that do the same. That is correct for the children this
 * process owns — verification runs, dev servers, tools — but it is exactly wrong for the Tailscale
 * funnel across a SUPERVISED RESTART: the dashboard exits with FUSION_RESTART_EXIT_CODE and the
 * supervisor relaunches it seconds later, so killing remote access on the way out takes the operator's
 * only route to the box down with it (measured twice on the operator's container: dashboard healthy
 * after restart, public URL dead). Releasing removes the entry from the kill registry WITHOUT
 * signalling anything, so the detached child (its own process group leader) is simply reparented to
 * the supervisor and keeps running.
 *
 * Returns false when the pid is unknown — nothing was released and the caller must not claim it was.
 *
 * Callers own the released process from here on: `waitExit()` still settles on close, but no
 * lifetime timer and no parent-death teardown apply any more.
 */
export function releaseSupervisedChild(pid: number | undefined): boolean {
  if (typeof pid !== "number") {
    return false;
  }
  const entry = registry.get(pid);
  if (!entry) {
    return false;
  }
  clearLifetimeTimer(entry);
  registry.delete(pid);
  log.debug(`released pid=${pid} pgid=${entry.pgid ?? "n/a"} from parent-death supervision`);
  return true;
}

export const ProcessSupervisor = {
  superviseSpawn,
  releaseSupervisedChild,
  listSupervisedProcesses,
} as const;

/**
 * FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
 * Census source for the dashboard's child-usage families: a synchronous, O(size) snapshot of the
 * LIVE supervised registry, one flat row per child (pid, pgid, closed-vocabulary kind), exposing
 * no ChildProcess reference and never throwing. The registry IS the authoritative live set —
 * `deregister` deletes the entry on close, so a listed pid is alive-and-supervised and a child
 * that exited between reads is simply absent; this is a liveness listing, NOT an accounting of
 * exited children. Precedent for a core-owned registry read consumed cross-package: the RUFU-871
 * `retention-host-sources.ts` contract (read is synchronous and caller-degrades). The caller owns
 * all degradation: an empty array means "nothing supervised right now", never a measurement of
 * zero consumption.
 */
export function listSupervisedProcesses(): Array<{
  pid: number;
  pgid: number | null;
  kind: SupervisedProcessKind;
}> {
  const rows: Array<{ pid: number; pgid: number | null; kind: SupervisedProcessKind }> = [];
  try {
    for (const entry of registry.values()) {
      if (typeof entry.pid !== "number") continue;
      rows.push({ pid: entry.pid, pgid: entry.pgid, kind: entry.kind });
    }
  } catch {
    // Never throws: a registry read fault degrades to an empty listing (honest absence).
    return [];
  }
  return rows;
}

export function __getProcessSupervisorStateForTests(): {
  registrySize: number;
  handlersInstalled: boolean;
  spawnCeiling: number;
  spawnRefusalCount: number;
} {
  return {
    registrySize: registry.size,
    handlersInstalled,
    spawnCeiling,
    spawnRefusalCount,
  };
}

export async function __terminateSupervisedChildrenForTests(label = "test"): Promise<void> {
  await terminateAll({ kind: "test", label });
}

export function __resetProcessSupervisorForTests(): void {
  for (const entry of registry.values()) {
    clearLifetimeTimer(entry);
    killEntry(entry, "SIGKILL");
  }
  registry.clear();
  activeShutdown = null;
  for (const [event, handler] of cleanupHandlers.entries()) {
    process.removeListener(event as NodeJS.Signals | "uncaughtException" | "unhandledRejection" | "exit", handler as (...args: unknown[]) => void);
  }
  cleanupHandlers.clear();
  handlersInstalled = false;
  spawnCeiling = DEFAULT_SUPERVISED_SPAWN_CEILING;
  spawnRefusalCount = 0;
}
