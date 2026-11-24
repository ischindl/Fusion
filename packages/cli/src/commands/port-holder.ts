/*
FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
Names WHO holds a TCP port when a launch is about to be refused for wanting it.

The measured incident: four `bin.mjs dashboard` processes lived against one Postgres while the operator
believed a deploy had replaced the listener. The boot log said only `Port 4040 in use, using 34325
instead` — an anonymous sentence with no holder — so nobody could tell what to stop. This module turns
that sentence into an addressable fact.

Two rules are load-bearing and are the reason this is its own module rather than a log line:

1. The holder comes from the OS socket table AT FAILURE TIME, never from a pid file. In the original
   incident the live holder pid changed between two observations fifteen minutes apart, so any pid
   captured earlier was a wrong accusation, and a pid file is exactly that: an earlier capture.
2. Resolution is observation only. It runs `ss`/`lsof`/`netstat` read-only with a bounded timeout and
   never sends a signal, never terminates a process, and never touches the reserved operator port itself —
   the guard names holders, it does not remove them (the repo-wide reserved-port guard enforces that rule).

Absence of the tools is the honest `null` answer, which the caller renders as "holder unknown"; a
container without `ss`/`lsof`, a host without `NET_RAW`, and Windows all legitimately land there. The
test suite therefore never requires any of these binaries: every call goes through `deps.execCommand`.
*/
import { execFile } from "node:child_process";
import { platform } from "node:os";

/** One bounded shell-tool read. Long enough for a busy socket table, short enough to never gate a boot. */
export const PORT_HOLDER_PROBE_TIMEOUT_MS = 1_500;

export interface PortHolder {
  /** Process id that owns the listening socket, as the kernel reports it. */
  readonly pid: number;
  /** Executable/image name when the tool reported one. */
  readonly command?: string;
  /** Local socket address as printed by the tool (e.g. `0.0.0.0:3000`). */
  readonly address?: string;
}

export interface PortHolderDeps {
  /** Injectable command runner so tests never need `ss`/`lsof`/`netstat` on PATH. */
  execCommand?: (command: string, args: string[], timeoutMs: number) => Promise<string>;
  /** Injectable platform so the three tool branches are all testable here. */
  platform?: NodeJS.Platform;
  /** Injectable bound; defaults to {@link PORT_HOLDER_PROBE_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Real runner: async `execFile` (never a sync shellout) with the tool's own timeout plus a race bound. */
function execCommand(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

/**
 * `ss -ltnp` rows look like:
 *   LISTEN 0  511  0.0.0.0:5432  0.0.0.0:*  users:(("postgres",pid=1234,fd=5))
 * The pid is inside the `users:(...)` group and is absent for sockets owned by another user, which is
 * why a row without `pid=` yields no holder rather than a guess.
 */
export function parseSsOutput(stdout: string, port: number): PortHolder | null {
  const needle = `:${port}`;
  for (const line of stdout.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4 || columns[0] !== "LISTEN") continue;
    const localAddress = columns[3] ?? "";
    if (!localAddress.endsWith(needle)) continue;
    const pidMatch = /(?:^|[^a-zA-Z])pid=(\d+)/.exec(line);
    const commandMatch = /users:\(\("([^"]+)"/.exec(line);
    if (!pidMatch) return null;
    return {
      pid: Number(pidMatch[1]),
      ...(commandMatch ? { command: commandMatch[1] } : {}),
      address: localAddress,
    };
  }
  return null;
}

/**
 * `lsof -nP -iTCP:<port> -sTCP:LISTEN` prints a header plus one row per holder:
 *   COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME
 *   node    4321 user   22u  IPv4 ...      0t0  TCP 127.0.0.1:4040 (LISTEN)
 */
export function parseLsofOutput(stdout: string, port: number): PortHolder | null {
  const lines = stdout.split("\n").slice(1);
  for (const line of lines) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 9) continue;
    const name = columns[8] ?? "";
    if (!name.includes(`:${port}`)) continue;
    const pid = Number(columns[1]);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    return { pid, command: columns[0], address: name };
  }
  return null;
}

/**
 * `netstat -ano -p tcp` prints a trailing pid column and no process name:
 *   TCP    0.0.0.0:4040    0.0.0.0:0    LISTENING    11480
 * `tasklist` then supplies the image name; see {@link parseTasklistOutput}.
 */
export function parseNetstatOutput(stdout: string, port: number): PortHolder | null {
  const needle = `:${port}`;
  for (const line of stdout.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4) continue;
    const localAddress = columns[1] ?? "";
    const state = columns[columns.length - 2] ?? "";
    if (!localAddress.endsWith(needle)) continue;
    if (!/LISTEN/i.test(state)) continue;
    const pid = Number(columns[columns.length - 1]);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    return { pid, address: localAddress };
  }
  return null;
}

/** `tasklist /FI "PID eq 11480" /NH` → `node.exe","11480",...`; the image name is the first CSV field. */
export function parseTasklistOutput(stdout: string, pid: number): string | undefined {
  for (const line of stdout.split("\n")) {
    if (!line.includes(String(pid))) continue;
    const first = line.split(",")[0]?.trim().replace(/^"|"$/g, "");
    return first ? first : undefined;
  }
  return undefined;
}

/**
 * Resolve the live owner of `port`, or null when the OS cannot name one.
 *
 * Every failure mode — missing binary, permission refusal, timeout, an unparsable table, a port that
 * freed between the probe and this read — converges on null so a caller can never block on it.
 */
export async function resolvePortHolder(
  target: { port: number; host?: string },
  deps: PortHolderDeps = {},
): Promise<PortHolder | null> {
  const run = deps.execCommand ?? execCommand;
  const os = deps.platform ?? platform();
  const timeoutMs = deps.timeoutMs ?? PORT_HOLDER_PROBE_TIMEOUT_MS;
  const { port } = target;
  if (!Number.isFinite(port) || port <= 0) return null;

  const attempt = async (command: string, args: string[], parse: (stdout: string) => PortHolder | null)
    : Promise<PortHolder | null> => {
    try {
      return parse(await run(command, args, timeoutMs));
    } catch {
      return null;
    }
  };

  if (os === "darwin") {
    return await attempt("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], (out) => parseLsofOutput(out, port));
  }
  if (os === "win32") {
    const holder = await attempt("netstat", ["-ano", "-p", "tcp"], (out) => parseNetstatOutput(out, port));
    if (!holder) return null;
    const named = await attempt("tasklist", ["/FI", `PID eq ${holder.pid}`, "/NH"], (out) => {
      const command = parseTasklistOutput(out, holder.pid);
      return command ? { pid: holder.pid, command, address: holder.address } : null;
    });
    return named ?? holder;
  }
  return await attempt("ss", ["-ltnp"], (out) => parseSsOutput(out, port));
}

/**
 * The one sentence an operator reads when a launch is refused: the port, the interface, who owns it,
 * and the three ways out. It names a remedy the operator can act on instead of a stack trace.
 */
export function formatPortConflictMessage(input: {
  port: number;
  host: string;
  source: string;
  holder: PortHolder | null;
}): string {
  const holderText = input.holder
    ? `held by pid ${input.holder.pid}${input.holder.command ? ` (${input.holder.command})` : ""}${input.holder.address ? ` at ${input.holder.address}` : ""}`
    : "holder unknown (no ss/lsof/netstat available to this process)";
  return (
    `Port ${input.port} on ${input.host} is already in use (${holderText}). ` +
    `It was requested explicitly via ${input.source}, so Fusion refuses to serve on a different port. ` +
    `Stop the process holding ${input.port}, pass another --port, or use --port 0 to choose an ephemeral port deliberately.`
  );
}
