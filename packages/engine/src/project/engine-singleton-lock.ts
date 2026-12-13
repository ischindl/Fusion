/**
 * Engine singleton lock — ensures only one engine per project per machine.
 *
 * Acquires two independent guards before the engine subsystems start:
 *
 *   1. A lockfile under `<workingDir>/.fusion/engine.lock` via `proper-lockfile`.
 *      Uses OS-level link()/atomic-rename semantics; auto-released on process
 *      death; stale locks are recovered after `STALE_MS` of no `mtime` updates.
 *
 *   2. A loopback listener on a per-project address. On POSIX this is a Unix
 *      domain socket under `os.tmpdir()`; on Windows it is a named pipe under
 *      `\\.\pipe\`. Node's `net.Server.listen(path)` abstracts both. If the
 *      address is already bound, another engine is live.
 *
 * Together the two guards cover the failure modes the other one misses:
 *   - Lockfile alone: file locks can survive an `rm -rf .fusion`.
 *   - Socket alone: stale UDS files survive crashes (we probe + unlink).
 *
 * If acquisition fails, both guards are unwound before throwing.
 *
 * The module also answers the read-only half of the same question —
 * `probeEngineSingletonPresence` — for a process that must know whether an engine is live without
 * ever trying to own it (see RUFU-938: a `--no-engine` dashboard reporting a live project as down).
 */

import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { access, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import lockfile from "proper-lockfile";
/*
FNXC:BuildIdentity 2026-12-10-20:15:
The engine singleton holder publishes its build identity (pid + build stamp + start time) beside the
lockfile so a board process on the same filesystem can show WHICH build the engine is actually running.
Best-effort in both directions: a failed publish never blocks acquisition, and release removes the claim.
*/
import {
  annotateEnospcError,
  removeEngineBuildInfoFile,
  writeEngineBuildInfoFile,
  type TempFsDiagnosticDeps,
} from "@fusion/core";

const STALE_MS = 30_000;
const UPDATE_MS = 10_000;
const PROBE_TIMEOUT_MS = 500;

export interface EngineSingletonLock {
  /** Idempotent release of both the lockfile and the loopback listener. */
  release(): Promise<void>;
  /** Address of the loopback listener (UDS path or named pipe). */
  readonly socketPath: string;
  /** Path of the lockfile target. */
  readonly lockFilePath: string;
}

export class EngineAlreadyRunningError extends Error {
  constructor(
    public readonly projectId: string,
    public readonly reason: "lockfile" | "socket",
    cause?: unknown,
  ) {
    super(
      `Another engine is already running for project ${projectId} on this machine (blocked by ${reason})`,
    );
    this.name = "EngineAlreadyRunningError";
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

function projectHash(projectId: string): string {
  return createHash("sha1").update(projectId).digest("hex").slice(0, 16);
}

/**
 * Cross-platform local address for the loopback listener.
 *   - POSIX: UDS path under `os.tmpdir()`. macOS caps sun_path at 104 bytes,
 *     so we hash the project id to keep it short.
 *   - Windows: named pipe under `\\.\pipe\`. No length issue but we hash
 *     for symmetry and to avoid leaking project ids into the pipe namespace.
 */
export function computeEngineSocketPath(projectId: string): string {
  const hash = projectHash(projectId);
  if (platform() === "win32") {
    return `\\\\.\\pipe\\fusion-engine-${hash}`;
  }
  return join(tmpdir(), `fusion-engine-${hash}.sock`);
}

export function computeEngineLockFilePath(workingDir: string): string {
  return join(workingDir, ".fusion", "engine.lock");
}

/*
FNXC:EngineHeartbeat 2026-12-13-15:32 (RUFU-1185):
The singleton address above is env-derived (`os.tmpdir()` reads TMPDIR/TMP/TEMP, and a systemd unit may
also see a private /tmp), so a board process and an engine process can resolve - or see - DIFFERENT
addresses for the same project (measured 2026-11-23: `:4040` answered engine.available:false for
>45 min while the engine answered 200 on :4041 and kept working). The project working directory is
the one path both processes provably agree on (`.fusion/engine.lock` already lives there), so the
holder publishes a heartbeat THERE, re-written on its own interval, naming the address it actually
bound. Readers judge freshness against `ENGINE_HEARTBEAT_STALE_MS` on the consuming side.
*/
export const ENGINE_HEARTBEAT_FILENAME = "engine-heartbeat.json";

/** What the engine singleton holder publishes under `<workingDir>/.fusion/` while it lives. */
export interface EngineHeartbeatRecord {
  /** The project whose engine singleton this process holds. */
  projectId: string;
  /** PID of the publishing process. */
  pid: number;
  /** The loopback address this process ACTUALLY bound (may differ from a reader's computed one). */
  socketPath: string;
  /** The `os.tmpdir()` value the owner resolved when it derived the address. */
  tmpdir: string;
  /** ISO instant of the latest publish; refreshed on every heartbeat interval. */
  at: string;
  /** Which clock proved `at`: the record's own instant, or the file mtime fallback. */
  atSource?: "record" | "file-mtime";
}

export function computeEngineHeartbeatPath(workingDir: string): string {
  return join(workingDir, ".fusion", ENGINE_HEARTBEAT_FILENAME);
}

/**
 * Read the published heartbeat. Fail-closed: missing, unreadable, unparseable, or project-less
 * records resolve `null` ("not proven"), never a throw. When the record's own `at` is unusable the
 * file mtime proves the recency instead (`atSource: "file-mtime"`), because a rewritten file moves
 * its mtime even when the record body cannot be trusted.
 */
export function readEngineHeartbeatFile(workingDir: string): EngineHeartbeatRecord | null {
  try {
    const path = computeEngineHeartbeatPath(workingDir);
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed === null || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.projectId !== "string" || record.projectId.trim().length === 0) return null;
    let at: string;
    let atSource: "record" | "file-mtime" = "record";
    if (typeof record.at === "string" && Number.isFinite(Date.parse(record.at))) {
      at = record.at;
    } else {
      const mtimeMs = statSync(path).mtimeMs;
      if (!Number.isFinite(mtimeMs)) return null;
      at = new Date(mtimeMs).toISOString();
      atSource = "file-mtime";
    }
    return {
      projectId: record.projectId,
      pid: typeof record.pid === "number" && Number.isFinite(record.pid) ? record.pid : 0,
      socketPath: typeof record.socketPath === "string" ? record.socketPath : "",
      tmpdir: typeof record.tmpdir === "string" ? record.tmpdir : "",
      at,
      atSource,
    };
  } catch {
    return null;
  }
}

/*
FNXC:EngineHeartbeat 2026-12-13-15:32 (RUFU-1185):
A heartbeat publish failure (ENOSPC, EACCES, read-only project dir, vanished directory) must NEVER
abort an acquisition, throw out of release(), or surface as EngineAlreadyRunningError /
EngineStartupEnvironmentError: RUFU-397's classification invariant depends on those classes being
honest about the SINGLETON guards, and the heartbeat is a downstream visibility artifact. "Unpublished
heartbeat" is the honest failure; it is logged once per process so a broken publish is not silent.
*/
let heartbeatWriteFailureLogged = false;

/** Test seam for the hostile-filesystem case; defaults to the synchronous file write. */
export type EngineHeartbeatWriter = (path: string, data: string) => void;

function heartbeatRecord(projectId: string, socketPath: string): EngineHeartbeatRecord {
  return {
    projectId,
    pid: process.pid,
    socketPath,
    tmpdir: tmpdir(),
    at: new Date().toISOString(),
  };
}

function writeEngineHeartbeat(
  workingDir: string,
  projectId: string,
  socketPath: string,
  writer: EngineHeartbeatWriter = writeFileSync,
): void {
  try {
    mkdirSync(join(workingDir, ".fusion"), { recursive: true });
    writer(computeEngineHeartbeatPath(workingDir), `${JSON.stringify(heartbeatRecord(projectId, socketPath))}\n`);
  } catch {
    if (!heartbeatWriteFailureLogged) {
      heartbeatWriteFailureLogged = true;
      console.warn(
        `[engine-singleton] engine heartbeat publish failed for ${workingDir}; the singleton is still held, but board processes cannot see this engine's heartbeat`,
      );
    }
  }
}

function removeEngineHeartbeatFile(workingDir: string): void {
  try {
    unlinkSync(computeEngineHeartbeatPath(workingDir));
  } catch {
    // Missing or unremovable: nothing to do. A stale heartbeat past the stale bound proves nothing.
  }
}

/**
 * Probe an arbitrary loopback address (UDS path or named pipe) with the acquire path's own timeout
 * bound. Read-only: connects and disconnects, never binds or unlinks. This is the published-address
 * arm's engine-side primitive - the address comes from a heartbeat record, not from a recomputation,
 * which is exactly what repairs the tmpdir-namespace divergence.
 */
export async function probeEngineSocketAddress(
  address: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (!address) return false;
  return await isAddressLive(address, opts.timeoutMs ?? PROBE_TIMEOUT_MS);
}

/*
FNXC:TempFsDiagnostics 2026-11-03-08:11 (RUFU-397):
Engine boot acquires TWO filesystem-backed guards: a lockfile under `<workingDir>/.fusion/` and a Unix
socket under `os.tmpdir()`. Either creation can fail with errno 28, and `acquireEngineSingleton` used
to fold ANY creation error into `EngineAlreadyRunningError` — whose consumer
(`project-engine-manager.ts`) treats it as POSITIVE "the engine is already live here" evidence and
skips the project silently, so the operator saw a clean startup log and no engine.

This is the one lane where annotating the message is not enough: the wrong message is not the only
loss, the wrong CONTROL FLOW is. An ENOSPC-shaped creation failure therefore throws a distinct error
that is NOT `EngineAlreadyRunningError`, so the consumer's `instanceof` leg cannot swallow it and the
project lands on its honest `Engine start failed:` warning leg instead. Every other creation error
keeps the existing class and reason verbatim.
*/
export class EngineStartupEnvironmentError extends Error {
  constructor(
    public readonly projectId: string,
    public readonly reason: "lockfile" | "socket",
    cause?: unknown,
  ) {
    super(
      `Engine startup for project ${projectId} could not create its ${reason} guard: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "EngineStartupEnvironmentError";
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

/**
 * Wraps a guard-creation failure. Returns `EngineAlreadyRunningError` for every failure the probe
 * cannot classify as a temp-filesystem failure (the pre-existing leg: unchanged object type and
 * message), and `EngineStartupEnvironmentError` when the errno-28 class IS provable — because
 * "already running" is a claim about another process, and a filesystem refusal disproves it.
 *
 * Exported for unit testing: the invariant under test is a class identity (`instanceof
 * EngineAlreadyRunningError`), which is exactly what the consumer branches on. `deps` exists so the
 * probe stays fake-based; production call sites pass nothing.
 */
/*
FNXC:TempFsDiagnostics 2026-11-03-08:52 (RUFU-397):
The target path passed to the probe is the path the failed creation ACTUALLY targeted, and it is
recorded only as a locator — `classifyTempFs` reads the nearest existing ancestor, because a creation
failure's own target was never created. That matters most here: when `net.Server.listen()` dies with
errno 28 the `.sock` file does not exist, and an earlier revision that statfs'd the socket path got
ENOENT back, produced no opinion, and therefore produced the OLD misclassification in production
while every path-blind fake-based test stayed green. The containing tmpfs is the resource that
refused, and that is the mount the record now names.

On Windows the address is a named pipe, not a filesystem path; every probe on it fails and the helper
degrades to the original sentence, which is the card's sanctioned behaviour for that branch.
*/
export function guardCreationError(
  err: unknown,
  projectId: string,
  reason: "lockfile" | "socket",
  targetPath: string,
  deps: TempFsDiagnosticDeps = {},
): Error {
  const annotated = annotateEnospcError(err, targetPath, deps);
  if (annotated === err) {
    return new EngineAlreadyRunningError(projectId, reason, err);
  }
  return new EngineStartupEnvironmentError(projectId, reason, annotated);
}

async function ensureLockTargetExists(lockPath: string): Promise<void> {
  try {
    await access(lockPath);
  } catch {
    await writeFile(lockPath, "");
  }
}

async function acquireLockfile(
  workingDir: string,
  onCompromised: (err: Error) => void,
): Promise<{ release: () => Promise<void>; path: string }> {
  const dir = join(workingDir, ".fusion");
  mkdirSync(dir, { recursive: true });
  const path = computeEngineLockFilePath(workingDir);
  await ensureLockTargetExists(path);
  const release = await lockfile.lock(path, {
    stale: STALE_MS,
    update: UPDATE_MS,
    retries: 0,
    realpath: false,
    onCompromised,
  });
  return { release, path };
}

function listen(server: net.Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(path);
  });
}

/**
 * Probe the loopback address — true if another process accepts connections.
 *
 * FNXC:EngineAvailability 2026-11-12-16:14 (RUFU-938):
 * The timeout became a parameter because the same probe now answers an operator-facing
 * liveness question (`probeEngineSingletonPresence`) as well as the acquire path's
 * stale-socket check. The default stays `PROBE_TIMEOUT_MS`, so no caller can wait longer
 * than the acquire path already tolerates.
 */
async function isAddressLive(path: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(path);
    const done = (live: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(live);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    setTimeout(() => done(false), timeoutMs).unref();
  });
}

/**
 * Read-only presence probe: is a live engine holding this project's singleton on this machine?
 *
 * FNXC:EngineAvailability 2026-11-12-16:14 (RUFU-938):
 * A dashboard started with `--no-engine` beside a real engine host on one shared database had no
 * way to learn that an engine is live: `ProjectEngineManager.hasRunningEngine()` only sees engines
 * THIS process knows about, and `externalEngines` is filled only as a side effect of a start
 * attempt that hit `EngineAlreadyRunningError` — an attempt a UI-only host never makes. The UI
 * therefore told the operator to stop the server and run `fn serve`/`pnpm local`, actions that
 * would break the split deployment it describes.
 *
 * The bound of this function is the contract its callers rely on: it connects to the address the
 * engine binds and reads nothing else. It never acquires the lockfile, never binds, never unlinks
 * a stale socket, and never constructs an engine — a probe that could start the thing it is asking
 * about would reintroduce the exact failure it measures. `true` means a process accepted a
 * connection on this project's loopback address; every other outcome, including an unreadable
 * address, is `false` ("not proven"), never an error, so a liveness answer cannot fail a request.
 */
export async function probeEngineSingletonPresence(
  projectId: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (!projectId) return false;
  return await isAddressLive(computeEngineSocketPath(projectId), opts.timeoutMs ?? PROBE_TIMEOUT_MS);
}

async function bindLoopback(socketPath: string): Promise<net.Server> {
  const server = net.createServer((socket) => {
    socket.end();
  });
  // Don't let the listener itself keep the process alive — the engine has
  // its own refs (scheduler timers, db handles) that determine lifetime.
  server.unref();

  try {
    await listen(server, socketPath);
    return server;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE" && platform() !== "win32") {
      // POSIX: stale UDS file from a crashed engine. Probe first, unlink, retry.
      const live = await isAddressLive(socketPath);
      if (!live) {
        await unlink(socketPath).catch(() => {});
        const retryServer = net.createServer((s) => s.end());
        retryServer.unref();
        await listen(retryServer, socketPath);
        return retryServer;
      }
    }
    throw err;
  }
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Acquire both guards. On any failure throws {@link EngineAlreadyRunningError}
 * (or the underlying error) and releases whatever was partially acquired.
 *
 * @param projectId  Stable per-project id (used to derive the socket address).
 * @param workingDir Project root — must exist; `.fusion/` is created if missing.
 * @param onCompromised Called if the lockfile is lost mid-flight. Defaults to a no-op.
 */
export interface EngineSingletonAcquireOptions {
  /*
  FNXC:EngineHeartbeat 2026-12-13-15:32 (RUFU-1185):
  Test seam for the hostile-filesystem case: replaces the heartbeat file writer. A writer that throws
  must still leave the acquisition successful and the singleton held - asserted in
  `engine-singleton-heartbeat.test.ts`. Production never passes this.
  */
  heartbeatWriter?: EngineHeartbeatWriter;
}

export async function acquireEngineSingleton(
  projectId: string,
  workingDir: string,
  onCompromised: (err: Error) => void = () => {},
  opts: EngineSingletonAcquireOptions = {},
): Promise<EngineSingletonLock> {
  let lock: { release: () => Promise<void>; path: string } | undefined;
  let server: net.Server | undefined;
  const socketPath = computeEngineSocketPath(projectId);
  try {
    try {
      lock = await acquireLockfile(workingDir, onCompromised);
    } catch (err) {
      throw guardCreationError(err, projectId, "lockfile", workingDir);
    }
    try {
      server = await bindLoopback(socketPath);
    } catch (err) {
      throw guardCreationError(err, projectId, "socket", socketPath);
    }
  } catch (err) {
    if (server) {
      await closeServer(server).catch(() => {});
    }
    if (lock) {
      await lock.release().catch(() => {});
    }
    throw err;
  }

  /*
  FNXC:BuildIdentity 2026-12-10-20:15:
  Publish the engine identity only AFTER both guards are held, so a file that exists always describes a
  live singleton holder (and release retires it). The write is best-effort: visibility must never become
  an acquisition dependency — an unpublished engine renders as "engine build unknown" on the board.
  */
  writeEngineBuildInfoFile(workingDir, projectId);

  /*
  FNXC:EngineHeartbeat 2026-12-13-15:32 (RUFU-1185):
  Publish and REFRESH the heartbeat after both guards are held, on an interval no wider than the
  lockfile's own update cadence, so a reader that judges freshness by `at` is measuring a live holder.
  The timer is unref'd (never holds the process open) and is stopped by `release()` together with the
  file, which is what lets the flag fall on its own when the engine dies.
  */
  writeEngineHeartbeat(workingDir, projectId, socketPath, opts.heartbeatWriter);
  const heartbeatTimer = setInterval(() => {
    writeEngineHeartbeat(workingDir, projectId, socketPath, opts.heartbeatWriter);
  }, UPDATE_MS);
  heartbeatTimer.unref?.();

  let released = false;
  const lockPath = lock.path;
  const release = lock.release;
  const boundServer = server;
  return {
    socketPath,
    lockFilePath: lockPath,
    async release() {
      if (released) return;
      released = true;
      clearInterval(heartbeatTimer);
      removeEngineBuildInfoFile(workingDir);
      removeEngineHeartbeatFile(workingDir);
      await closeServer(boundServer).catch(() => {});
      await release().catch(() => {});
    },
  };
}
