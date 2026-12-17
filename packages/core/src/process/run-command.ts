import { superviseSpawn } from "./process-supervisor.js";

export interface RunCommandOptions {
  cwd?: string;
  timeoutMs?: number;
  /**
   * Maximum bytes captured per stream. Output beyond this is dropped and
   * `bufferExceeded` is set — the child process is NOT killed, so commands
   * that produce huge output (e.g. test runners) still complete normally.
   */
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  bufferExceeded: boolean;
  timedOut: boolean;
  spawnError?: Error;
}

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const FORCE_KILL_DELAY_MS = 5_000;
const NORMAL_CLEANUP_FORCE_KILL_DELAY_MS = 500;

/*
FNXC:GitArgvBoundary 2026-12-17-18:19:
Runner selection is one decision, documented on both public runners below:
  - `runCommandAsync` (shell: true) is for USER-CONFIGURED commands (test/build/lint
    scripts written in settings), which legitimately need shell parsing. Values inside
    such a command are the OPERATOR's own text, not stored data.
  - `runArgvCommandAsync` (no shell) is for every call that carries a value the calling
    function did not invent — git invocations with stored branches, shas, paths, and
    commit messages MUST use it, because a shell string expands `$(...)`, backticks,
    and `$VAR` inside double quotes on POSIX, and `cmd.exe` does not honor the POSIX
    single-quote idiom at all. With argv there is nothing to quote on either platform:
    each element reaches the child as inert data.
Neither runner may be re-pointed at the other's job: routing user-configured commands
through argv loses shell parsing they depend on, and routing data-carrying git calls
through the shell path re-opens the injection class this pair exists to close.
*/

/**
 * Run a shell command without blocking the Node.js event loop.
 *
 * Use this for USER-CONFIGURED commands (settings-provided test/build scripts) from
 * paths reachable by HTTP/WebSocket handlers — execSync would freeze every concurrent
 * request for the full duration of the child process. spawn yields back to the event
 * loop while the child runs.
 *
 * For git calls (or any call carrying stored/configured data as arguments) use
 * {@link runArgvCommandAsync} instead: this path expands shell metacharacters
 * (`$(...)`, backticks, `$VAR`) inside the command string, so interpolated values
 * become code. See the FNXC:GitArgvBoundary note above.
 *
 * The promise always resolves (never rejects) so callers can branch on
 * `spawnError`, `timedOut`, and `exitCode` without try/catch.
 */
export function runCommandAsync(
  command: string,
  options: RunCommandOptions = {},
): Promise<RunCommandResult> {
  return runSupervised(command, [], options, true);
}

/**
 * Run an executable with an argument vector and NO shell.
 *
 * The mutating partner of `runCommandAsync`: same `RunCommandResult` contract
 * (exit code, stdout, stderr, timeout, force-kill, buffer overflow, spawn error),
 * same supervised-spawn lifecycle, but every argument is inert data. This is the
 * injection boundary for git calls that carry values the calling function did not
 * invent — a value containing `$(touch PWNED)` or backticks reaches the child as
 * exactly one argv element and is never expanded, on POSIX or `cmd.exe` (where the
 * POSIX quoting idiom was never a defense anyway).
 *
 * The promise always resolves (never rejects) so callers can branch on
 * `spawnError`, `timedOut`, and `exitCode` without try/catch.
 */
export function runArgvCommandAsync(
  file: string,
  args: readonly string[],
  options: RunCommandOptions = {},
): Promise<RunCommandResult> {
  return runSupervised(file, args, options, false);
}

function runSupervised(
  command: string,
  args: readonly string[],
  options: RunCommandOptions,
  shell: boolean,
): Promise<RunCommandResult> {
  return new Promise((resolve) => {
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    let stdout = "";
    let stderr = "";
    let bufferExceeded = false;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | null = null;

    const supervised = superviseSpawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell,
      stdio: ["ignore", "pipe", "pipe"],
      maxLifetimeMs: (options.timeoutMs ?? 0) > 0 ? options.timeoutMs! + FORCE_KILL_DELAY_MS + 1_000 : undefined,
    });
    const child = supervised.child;

    const signalProcessGroup = (signal: NodeJS.Signals): void => {
      supervised.kill(signal);
    };

    const scheduleForceKill = (delayMs: number): void => {
      if (forceKillTimer) return;
      forceKillTimer = setTimeout(() => {
        signalProcessGroup("SIGKILL");
      }, delayMs);
      forceKillTimer.unref();
    };

    const append = (current: string, chunk: Buffer): string => {
      const s = chunk.toString("utf-8");
      if (current.length + s.length > maxBuffer) {
        const remaining = Math.max(0, maxBuffer - current.length);
        bufferExceeded = true;
        return current + s.slice(0, remaining);
      }
      return current + s;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          signalProcessGroup("SIGTERM");
          scheduleForceKill(FORCE_KILL_DELAY_MS);
        }, options.timeoutMs)
      : null;

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      resolve({
        stdout,
        stderr,
        exitCode: null,
        signal: null,
        bufferExceeded,
        timedOut,
        spawnError: err,
      });
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      // A shell command can exit successfully while leaving background children
      // in its process group (for example test runners, qmd indexers, or dev
      // servers launched with `&`). Clean the group after every run so Fusion
      // agents do not leak processes beyond the command lifecycle.
      signalProcessGroup("SIGTERM");
      scheduleForceKill(NORMAL_CLEANUP_FORCE_KILL_DELAY_MS);
      resolve({
        stdout,
        stderr,
        exitCode: code,
        signal,
        bufferExceeded,
        timedOut,
      });
    });
  });
}
