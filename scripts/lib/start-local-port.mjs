/*
 * FNXC:PortPromise 2026-11-24-14:56 (RUFU-1166, code-review P2):
 * `pnpm local` is a launcher, and until now its launcher contract was "take the first free port at or
 * above the one you named" — including for a port the operator typed by hand. That is the same silent
 * fall-over this card removes from `fn dashboard`/`fn serve`/`fn daemon`: the operator asks for 4050,
 * gets 4073, and the only clue is a one-line warning that never says who took 4050. Here the difference
 * is whether the operator TYPED the number: a typed `--port` is honoured exactly or the launch stops and
 * names the holder; the untyped default (4050) keeps walking, because that is what `pnpm local` has
 * always promised and what a developer running a second instance relies on.
 *
 * Two rules are inherited from the CLI's own guard (`packages/cli/src/commands/port-holder.ts`) and are
 * why this file exists rather than an inline `net` call:
 *  1. The holder is read from the OS socket table AT FAILURE TIME, never from a cached value or a pid
 *     file — in the incident that motivated the card, the live holder changed between two observations.
 *  2. Resolution is OBSERVATION ONLY. These tools run read-only with a bounded timeout; this code never
 *     signals, never kills, and never touches the reserved operator port. A missing tool is the honest
 *     "holder unknown", so a container without `ss`/`lsof` still gets the refusal, just without a name.
 */

export const RESERVED_DASHBOARD_PORT = 4040;
export const DEFAULT_LOCAL_PORT = 4050;
export const PORT_SCAN_RANGE = 50;
const HOLDER_PROBE_TIMEOUT_MS = 1_500;

/**
 * Decide how to choose a listen port before touching a socket.
 *
 * `strict` means "bind exactly this port or refuse"; `scan` means "walk up from this port", which is the
 * script's documented behaviour for its own default and for the reserved-port shift.
 */
export function planPortSelection({ requestedPort, explicit, allowReserved = false, defaultPort = DEFAULT_LOCAL_PORT }) {
  if (explicit && requestedPort !== RESERVED_DASHBOARD_PORT) {
    return { mode: "strict", port: requestedPort };
  }
  if (explicit && !allowReserved) {
    // A typed 4040 collides with the operator's live board by definition; the shift is the documented
    // reserved-port rule, not a fall-over around a busy port, so it stays a scan and stays loud.
    return {
      mode: "scan",
      startPort: defaultPort,
      note: `Port ${RESERVED_DASHBOARD_PORT} is reserved for the live dashboard; starting from ${defaultPort} instead (pass --allow-4040 to override).`,
    };
  }
  // A typed port with --allow-4040 is a promise like any other typed port: the reserved-port question
  // was answered by the operator, so nothing here may walk away from the number they named.
  if (explicit) return { mode: "strict", port: requestedPort };
  return { mode: "scan", startPort: requestedPort };
}

/** Refusal sentence for a promised port. Names the holder and the remedies; it never offers to kill anything. */
export function formatPortRefusal({ port, host, holder }) {
  /*
   * FNXC:PortPromise 2026-11-24-14:56 (RUFU-1166, code-review P2):
   * A socket the current user cannot see is reported as exactly that. Rendering its owner as pid 0, or
   * dropping the address that WAS readable, would turn "we could not identify the owner" into a false
   * accusation - the failure mode the whole holder-naming rule exists to avoid.
   */
  let holderText;
  if (holder && holder.pid) {
    holderText = `held by pid ${holder.pid}${holder.command ? ` (${holder.command})` : ""}${holder.address ? ` at ${holder.address}` : ""}`;
  } else if (holder && holder.address) {
    holderText = `held by a process this user cannot identify at ${holder.address}`;
  } else {
    holderText = "holder unknown (no ss/lsof available to this process)";
  }
  return (
    `Port ${port} on ${host} is already in use (${holderText}). `
    + `You asked for it explicitly with --port, so this launcher refuses to start on a different port. `
    + `Stop the process holding ${port}, pass another --port, or drop --port to let \`pnpm local\` pick the first free port above ${DEFAULT_LOCAL_PORT}.`
  );
}

/** `ss -ltnp` row: `LISTEN 0 511 127.0.0.1:4050 0.0.0.0:* users:(("node",pid=4242,fd=22))`. */
export function parseSsHolder(stdout, port) {
  for (const line of String(stdout).split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4 || columns[0] !== "LISTEN") continue;
    const address = columns[3] ?? "";
    if (!address.endsWith(`:${port}`)) continue;
    const pid = /(?:^|[^a-zA-Z])pid=(\d+)/.exec(line)?.[1];
    // No pid in the row means the socket belongs to another user: report the address that IS readable
    // and leave the owner unnamed rather than inventing one.
    if (!pid) return { pid: null, address };
    const command = /users:\(\("([^"]+)"/.exec(line)?.[1];
    return { pid: Number(pid), ...(command ? { command } : {}), address };
  }
  return null;
}

/** `lsof -nP -iTCP:<port> -sTCP:LISTEN`: header row, then `COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME`. */
export function parseLsofHolder(stdout, port) {
  for (const line of String(stdout).split("\n").slice(1)) {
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
 * Who owns `port` right now, or null when the OS cannot say. Read-only by construction: the tool list is
 * fixed here and contains no signal, kill, or fuser invocation.
 */
export async function resolveListeningHolder(
  { port, host },
  { execCommand, platform = process.platform, timeoutMs = HOLDER_PROBE_TIMEOUT_MS } = {},
) {
  const run = execCommand ?? defaultExecCommand;
  const tools = platform === "darwin"
    ? [["lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], parseLsofHolder]]
    : [["ss", ["-ltnp"], parseSsHolder]];
  for (const [command, args, parse] of tools) {
    try {
      const holder = parse(await run(command, args, timeoutMs), port);
      if (holder) return { ...holder, host };
    } catch {
      // A missing or unpermitted tool is an honest unknown, not a reason to withhold the refusal.
    }
  }
  return null;
}

function defaultExecCommand(command, args, timeoutMs) {
  return new Promise((resolveResult, rejectResult) => {
    // Async spawn only: `execFileSync` on a launcher path is how a boot blocks on its own diagnostics.
    import("node:child_process").then(({ execFile }) => {
      execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) rejectResult(error);
        else resolveResult(stdout);
      });
    });
  });
}

/**
 * Pick the listen port, honouring a typed `--port` exactly.
 *
 * `canListen` and `holderFor` are injectable so the whole verdict — including the refusal text — is
 * testable without a real socket table, and so the scan path stays the cheap bind-and-release it always
 * was. A strict refusal throws {@link PortRefusalError} rather than printing, so the caller decides how
 * loudly to fail.
 */
export class PortRefusalError extends Error {
  constructor(message, { port, host, holder }) {
    super(message);
    this.name = "PortRefusalError";
    this.port = port;
    this.host = host;
    this.holder = holder;
  }
}

export async function selectStartupPort({
  requestedPort,
  explicit,
  host,
  allowReserved = false,
  canListen,
  holderFor = resolveListeningHolder,
  plan = planPortSelection,
}) {
  const decision = plan({ requestedPort, explicit, allowReserved });

  if (decision.mode === "strict") {
    if (await canListen(decision.port, host)) {
      return { port: decision.port, scanned: false, note: null };
    }
    const holder = await holderFor({ port: decision.port, host });
    throw new PortRefusalError(formatPortRefusal({ port: decision.port, host, holder }), {
      port: decision.port,
      host,
      holder,
    });
  }

  const start = decision.startPort;
  for (let port = start; port < start + PORT_SCAN_RANGE && port <= 65535; port++) {
    if (port === RESERVED_DASHBOARD_PORT && !allowReserved) continue;
    if (await canListen(port, host)) return { port, scanned: true, note: decision.note ?? null };
  }
  return { port: null, scanned: true, note: decision.note ?? null };
}
