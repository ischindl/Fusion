/*
FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
An explicitly named port is a promise, and this module is the single place that decides what a
requested port means.

The measured defect it removes: `runDashboard`'s EADDRINUSE handler called `server.listen(0, host)`, so an
operator who typed `--port 4040` got an ephemeral port, one warn line nobody tails, a `/api/health` that
answered ok, and — because that process also booted a full engine — a second scheduler, prover, memory
keeper and self-healing pass writing the same Postgres. A deploy that changed nothing looked like a
successful one. `bin.ts` made this unavoidable: it collapsed "the operator typed `--port 4040`" and
"nobody typed anything" into the same number, so by the time a value reached `runDashboard` the *intent*
was gone. That is why intent is computed at the parse site and threaded down as `PortIntent`.

The verdict lives in exactly one function, {@link resolvePortBindingPolicy}, so the three shapes can
never drift:
- `refuse` — a fixed port the operator named (flag, `PORT` env, or an `--interactive` choice). Fatal,
  non-retryable, raised BEFORE the store opens and before any engine lane spawns.
- `rebind` — the unnamed default (decision D1). RUFU-513 shipped and pinned the opposite verdict for
  that shape (`resolveAddressInUseAction` → `"silent-rebind"`, pinned by
  `dashboard-self-respawn.test.ts`), it is shipped behaviour, so the rebind stays and only gains a named
  holder. Flipping it later is one line in this file plus one test.
- `defer-to-restart-ladder` — a restart-respawn child (decision D6). Its predecessor is releasing the
  port at that instant and RUFU-513's bounded retry ladder is the shipped fix; a pre-bind refusal placed
  ahead of that ladder would break restart.

Ephemeral booting stays available wherever it is genuinely chosen: `--port 0`, the desktop/dev/mission
harnesses, and the `--no-engine` companion. Only the *implicit* promise changes.
*/
import net from "node:net";
import { formatPortConflictMessage, resolvePortHolder, type PortHolder, type PortHolderDeps } from "./port-holder.js";

/** Where the requested port came from. Order of declaration is the precedence order. */
export type PortSource = "flag" | "env" | "prompt" | "default";

/** The single verdict for a request; see the module header for what each one means. */
export type PortBindingPolicy = "refuse" | "rebind" | "defer-to-restart-ladder";

export interface PortIntent {
  /** The port this process should bind. `0` means "the OS chooses", which is an explicit opt-in. */
  readonly requested: number;
  readonly source: PortSource;
  /** True when landing on a different port is legitimate for this request (`--port 0`, unnamed default). */
  readonly fallbackAllowed: boolean;
  /** True for a restart-respawn child: the retry ladder owns the collision, a probe may not refuse (D6). */
  readonly probeDeferred: boolean;
  /** The interface the bind targets; holder resolution and the refusal sentence both name it. */
  readonly host: string;
}

export interface PortIntentInput {
  /** The raw `--port`/`-p` value as typed (string or number), present only when the flag was parsed. */
  readonly flagValue?: string | number | null;
  /** Whether `--port`/`-p` appeared at all. This is the bit `bin.ts` used to throw away. */
  readonly flagPresent?: boolean;
  /** The inbound env value. `PORT` only — `FUSION_SERVER_PORT` is an outbound handoff, never a request (D3). */
  readonly envValue?: string | null;
  /** The command's default (4040 for dashboard/serve, 0 for daemon). */
  readonly defaultValue?: number;
  /** A port chosen in `--interactive` mode. */
  readonly promptValue?: number | null;
  readonly isRespawnChild?: boolean;
  readonly host?: string;
}

const HOST_FALLBACK = "127.0.0.1";

function toPort(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  // An empty flag value (`--port ""`) is the absence of a port, not an ephemeral request.
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed)) return null;
  // A port is a whole number in [0, 65535]; anything else is not a request, it is a typo, and the
  // caller's own parse error handling stays responsible for refusing the typo.
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return null;
  return parsed;
}

/**
 * Resolve what the operator actually asked for. Precedence is flag > env > prompt > default; the
 * fallback question (`fallbackAllowed`) is decided here, not at the listen site, so every surface
 * answers "was this port promised?" the same way.
 */
export function parsePortIntent(input: PortIntentInput = {}): PortIntent {
  const host = input.host ?? HOST_FALLBACK;
  const probeDeferred = input.isRespawnChild === true;
  const defaultValue = input.defaultValue ?? 4040;

  const flagPort = input.flagPresent ? toPort(input.flagValue) : null;
  if (flagPort !== null) {
    return { requested: flagPort, source: "flag", fallbackAllowed: flagPort === 0, probeDeferred, host };
  }

  const envPort = toPort(input.envValue);
  if (envPort !== null) {
    return { requested: envPort, source: "env", fallbackAllowed: envPort === 0, probeDeferred, host };
  }

  const promptPort = toPort(input.promptValue);
  if (promptPort !== null) {
    return { requested: promptPort, source: "prompt", fallbackAllowed: promptPort === 0, probeDeferred, host };
  }

  // Unnamed default: the operator never made a promise, so a rebind stays legal (D1).
  return {
    requested: defaultValue,
    source: "default",
    fallbackAllowed: true,
    probeDeferred,
    host,
  };
}

/** True exactly when this request is a promise: a fixed port the operator named. */
export function isExplicitFixedPort(intent: PortIntent): boolean {
  return intent.requested > 0 && !intent.fallbackAllowed;
}

/*
FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
An `--interactive` port choice is made INSIDE the command (it needs a TTY), so the parse site cannot
know it. Folding the chosen number back into the intent here - rather than recomputing a second verdict
at the listen site - is what keeps an interactively chosen port a promise like any other explicit one.
*/
export function withPromptedPort(intent: PortIntent, promptedPort: number): PortIntent {
  if (promptedPort === intent.requested && intent.source === "prompt") return intent;
  return {
    ...intent,
    requested: promptedPort,
    source: "prompt",
    fallbackAllowed: promptedPort === 0,
  };
}

export function resolvePortBindingPolicy(intent: PortIntent): PortBindingPolicy {
  if (intent.probeDeferred) return "defer-to-restart-ladder";
  if (isExplicitFixedPort(intent)) return "refuse";
  return "rebind";
}

/** Fatal, non-retryable: the port the operator named belongs to somebody else. */
export class ExplicitPortInUseError extends Error {
  constructor(
    public readonly requestedPort: number,
    public readonly host: string,
    public readonly source: PortSource,
    public readonly holder: PortHolder | null,
  ) {
    super(formatPortConflictMessage({ port: requestedPort, host, source, holder }));
    this.name = "ExplicitPortInUseError";
  }
}

export interface AssertPortFreeDeps {
  /** Injectable bind probe; production binds a real socket, tests answer with a verdict. */
  probeBind?: (port: number, host: string) => Promise<boolean>;
  /** Injectable holder resolver, forwarded straight to {@link resolvePortHolder}. */
  holderDeps?: PortHolderDeps;
}

/**
 * Bind exactly `host:port` and release it again. Deliberately the same bind the server will perform —
 * a `/proc` read or a connect probe answers a different question (an unreachable interface, or a
 * listener with a different backlog) than "can THIS process bind THIS address".
 */
export function probePortBindable(port: number, host: string, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createServer();
    let settled = false;
    const done = (bindable: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      try {
        socket.close();
      } catch {
        /* already closing */
      }
      socket.unref();
      resolve(bindable);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    socket.once("error", () => done(false));
    socket.once("listening", () => done(true));
    try {
      socket.listen(port, host);
    } catch {
      done(false);
    }
  });
}

/**
 * Fail before anything is opened when an explicitly requested fixed port is not bindable.
 *
 * The call sites place this ahead of the store factory and the engine manager, so a doomed boot opens
 * no pool, writes no `store:open` provenance row, and spawns no lane. `rebind` and
 * `defer-to-restart-ladder` return immediately: this function refuses exactly the promise it is asked
 * to check and has no opinion on the other two policies.
 */
export async function assertExplicitPortFree(intent: PortIntent, deps: AssertPortFreeDeps = {}): Promise<void> {
  if (resolvePortBindingPolicy(intent) !== "refuse") return;
  const bindable = await (deps.probeBind ?? probePortBindable)(intent.requested, intent.host);
  if (bindable) return;
  const holder = await resolvePortHolder({ port: intent.requested, host: intent.host }, deps.holderDeps);
  throw new ExplicitPortInUseError(intent.requested, intent.host, intent.source, holder);
}

/* ── Inspector port (the same class of lie on a different socket) ─────────────────────────────── */

export const DEFAULT_INSPECT_HOST = "127.0.0.1";
export const DEFAULT_INSPECT_PORT = 9229;

/**
 * The inspector has no detectable bind error: measured on this host, a second process with the same
 * `--inspect` port logs `Starting inspector on <host>:<port> failed: address already in use` and
 * keeps running with exit code 0, and Node does NOT auto-increment. So detection keys on
 * `inspector.url() === null` versus a requested flag — never a log scan and never a port probe.
 */
export class InspectorPortUnavailableError extends Error {
  constructor(
    public readonly requestedPort: number,
    public readonly host: string,
    public readonly holder: PortHolder | null,
  ) {
    const holderText = holder
      ? ` held by pid ${holder.pid}${holder.command ? ` (${holder.command})` : ""}`
      : " (holder unknown)";
    super(
      `--inspect was requested but the inspector is not listening on ${host}:${requestedPort}${holderText}. ` +
      `Fusion refuses to run with a requested debugger silently absent; stop the holder or pass --inspect=${DEFAULT_INSPECT_HOST}:<another port>.`,
    );
    this.name = "InspectorPortUnavailableError";
  }
}

export interface InspectorFlags {
  requested: boolean;
  host: string;
  port: number;
}

/** Read `--inspect` / `--inspect-brk` out of `execArgv` and `NODE_OPTIONS`, including the `[[host:]port]` form. */
export function parseInspectorFlags(
  execArgv: readonly string[] = process.execArgv,
  nodeOptions: string | undefined = process.env.NODE_OPTIONS,
): InspectorFlags {
  const tokens = [...execArgv, ...(nodeOptions ? nodeOptions.split(/\s+/) : [])];
  let requested = false;
  let host = DEFAULT_INSPECT_HOST;
  let port = DEFAULT_INSPECT_PORT;
  for (const token of tokens) {
    const match = /^--inspect(?:-brk|-port)?(?:=|$)(.*)$/.exec(token);
    if (!match) continue;
    requested = true;
    const value = match[1];
    if (!value) continue;
    const hostPort = value.startsWith(":") ? ["", value.slice(1)] : value.split(":");
    const rawPort = hostPort.length > 1 ? hostPort[hostPort.length - 1] : hostPort[0];
    const parsedPort = Number(rawPort);
    if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) port = parsedPort;
    if (hostPort.length > 1 && hostPort[0]) host = hostPort[0];
  }
  return { requested, host, port };
}

export interface AssertInspectorHealthyDeps {
  /** Injectable current inspector URL; production passes `node:inspector`'s `url()`. */
  currentUrl?: () => string | null | undefined;
  holderDeps?: PortHolderDeps;
  parseFlags?: () => InspectorFlags;
}

/**
 * A requested inspector that never bound is a fatal condition, not a warning: the operator's whole
 * reason for the flag is gone and the process looks healthy without it.
 */
export async function assertInspectorPortHealthy(deps: AssertInspectorHealthyDeps = {}): Promise<void> {
  const flags = (deps.parseFlags ?? (() => parseInspectorFlags()))();
  if (!flags.requested) return;
  const currentUrl = deps.currentUrl ?? (async () => {
    // Imported lazily so a process that never asks for a debugger pays nothing for the module.
    const inspector = await import("node:inspector");
    return inspector.url();
  });
  const url = await currentUrl();
  if (url) return;
  const holder = await resolvePortHolder({ port: flags.port, host: flags.host }, deps.holderDeps);
  throw new InspectorPortUnavailableError(flags.port, flags.host, holder);
}

/*
FNXC:PortPromise 2026-11-24-13:58 (RUFU-1166, code-review P1):
The three engine-owning commands used to each inline their own `parsePortIntent({...})` call at their parse
site, which left the thing this card depends on - the WIRING, not the table - unproven: whether `bin.ts`
actually reads `FUSION_RESTART_RESPAWN_CHILD` into `isRespawnChild` (decision D6, without which a System-panel
restart probe-refuses itself and restart breaks) and whether a typed `--port` really arrives as
`source: "flag"` could only be checked by booting a server. One exported function over the raw argv is both
the single place the three surfaces compute their verdict and a seam a test can call directly, which is why
the defaults and the respawn env name live here rather than being restated per case.
*/
export const RESTART_RESPAWN_CHILD_ENV = "FUSION_RESTART_RESPAWN_CHILD";

/** Each command's own default: daemon has always been ephemeral, the other two name 4040. */
export const LAUNCH_PORT_DEFAULTS = { dashboard: 4040, serve: 4040, daemon: 0 } as const;

export type LaunchPortCommand = keyof typeof LAUNCH_PORT_DEFAULTS;

export interface LaunchPortParseResult {
  readonly intent: PortIntent;
  /** The raw `--port`/`-p` value when the flag appeared, for {@link rejectInvalidPortFlag}. */
  readonly rawFlagValue: string | null;
  /** The raw `--host` value when the flag appeared; `undefined` means the command's own default applies. */
  readonly host: string | undefined;
}

/**
 * Read a launch surface's port request straight out of argv plus env. `PORT` is an inbound request only for
 * `serve` (D3): the dashboard does not honour it as a listen source, so treating it as one there would
 * invent a promise the command itself never makes.
 */
export function parseLaunchPortIntent(
  command: LaunchPortCommand,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): LaunchPortParseResult {
  const flagIdx = args.indexOf("--port");
  const shortIdx = args.indexOf("-p");
  const pi = flagIdx !== -1 ? flagIdx : shortIdx;
  const rawFlagValue = pi !== -1 ? (args[pi + 1] ?? null) : null;
  const hostIdx = args.indexOf("--host");
  const host = hostIdx !== -1 && hostIdx + 1 < args.length ? args[hostIdx + 1] : undefined;
  const intent = parsePortIntent({
    flagPresent: pi !== -1,
    flagValue: rawFlagValue,
    envValue: command === "serve" ? env.PORT ?? null : null,
    defaultValue: LAUNCH_PORT_DEFAULTS[command],
    host,
    isRespawnChild: env[RESTART_RESPAWN_CHILD_ENV] === "1",
  });
  return { intent, rawFlagValue, host };
}

/**
 * A `--port` flag whose value is not a port number must never reach `app.listen`.
 *
 * FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
 * The pre-existing parse site was `parseInt(args[i + 1], 10)`, so `fn dashboard --port abc` produced NaN
 * and a missing value produced the default. A promise this surface cannot represent is refused on the spot
 * instead of quietly becoming "whatever the default was" — the same class of lie this card removes.
 * `fail` is injectable so the verdict is testable without killing the process.
 */
export function rejectInvalidPortFlag(
  command: string,
  rawFlagValue: string | null | undefined,
  intent: PortIntent,
  deps: { fail?: (message: string) => void } = {},
): void {
  if (rawFlagValue === null || rawFlagValue === undefined) return;
  if (intent.source === "flag") return;
  const fail = deps.fail ?? ((message: string) => {
    console.error(message);
    process.exit(1);
  });
  fail(`Invalid --port value "${rawFlagValue}" for \`fn ${command}\`. Expected an integer port in 0-65535 (0 = let the OS choose).`
    + ` An explicitly requested port is honoured exactly or the launch stops; see \`fn ${command} --help\`.`);
}
