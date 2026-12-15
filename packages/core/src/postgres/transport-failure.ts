/**
 * The ONE classifier that decides whether a store error means "the database transport is dead".
 *
 * FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
 * A dropped PostgreSQL connection surfaced in every engine lane at once and each lane invented its own
 * reaction, because nothing could answer "is this error a dead transport or a real defect?" in one place.
 * Measured on the production engine over one 24 h window (12-01 20:14 - 12-02 20:00 UTC, 943 drop lines):
 * 317 `write CONNECTION_DESTROYED`, 241 `write CONNECTION_ENDED`, 385 bare `CONNECTION_ENDED`, arriving as
 * bursts of up to 19 within one second. Both tokens are thrown by postgres.js ITSELF — `CONNECTION_DESTROYED`
 * only from its own `destroy()` path (`node_modules/.pnpm/postgres@3.4.9/.../src/connection.js`, the
 * `queries.shift()/queryError(...)` arm), whose trigger is the client's own `idle_timeout` timer. So a drop
 * here is a client-side recycle of a socket the lane still believed was warm: transient, expected, and
 * survivable. It is not a reason to abort a scheduler pass, a heartbeat tick, a run's terminal state, or a
 * reviewer slot.
 *
 * Two rules make this classifier safe to put in front of every lane:
 *
 * 1. CLOSED POSITIVE SET. Only the tokens below match, unwrapped through a bounded `cause`/`errors` chain
 *    (Drizzle re-wraps the driver error in `DrizzleQueryError.cause`, so an outer message alone lies).
 *    A programming error, a missing row, or a constraint violation never matches.
 * 2. THE LOCK-WAIT NEGATIVE ARM WINS. `canceling statement due to lock timeout` (PostgreSQL `55P03`,
 *    `lock_not_available`, what `SchemaMutationLockTimeoutError` carries) is a LIVE transport whose statement
 *    reached the server and was cancelled by the client's own bound. Calling it a drop would make every lock
 *    refusal look like an outage and would hide the lock holder that the operator is trying to find. It is a
 *    different class with a different owner (RUFU-1235 / RUFU-496 own the boot schema seam), so the check is
 *    evaluated across the whole chain BEFORE any positive token can match.
 *
 * Nothing here returns or logs SQL text, a host:port, or a connection string: the matched token, its syscall,
 * and the matched error's own name are the entire output surface.
 */

/** The closed set of transport tokens. Anything outside it is not a transport failure. */
export const STORE_TRANSPORT_TOKENS = [
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "Connection terminated unexpectedly",
  "ECONNRESET",
  "ECONNREFUSED",
] as const;

export type StoreTransportToken = (typeof STORE_TRANSPORT_TOKENS)[number];

/** Which socket operation the token text itself names. Parsed from the token, never from a guess. */
export type StoreTransportSyscall = "read" | "write" | "connect" | "unknown";

export interface StoreTransportFailureMatch {
  /** One of the closed-set tokens. Never the surrounding sentence. */
  token: StoreTransportToken;
  /** `write`/`read` come from the token's own prefix; `connect` is a refused connect; else `unknown`. */
  syscall: StoreTransportSyscall;
}

/**
 * Class B literals: a statement that REACHED the server and was cancelled while waiting for a lock.
 * Kept as data (not a regex) so the negative arm is greppable and its own test can enumerate it.
 */
const NON_TRANSPORT_LITERALS = [
  "canceling statement due to lock timeout",
] as const;
const NON_TRANSPORT_CODES = ["55P03"] as const;
const NON_TRANSPORT_NAMES = ["SchemaMutationLockTimeoutError"] as const;

/** Bounded so a hostile or cyclic `cause` chain cannot make the classifier spin. */
const MAX_CAUSE_DEPTH = 8;

interface ErrorLike {
  message?: unknown;
  name?: unknown;
  code?: unknown;
  cause?: unknown;
  errors?: unknown;
}

function collectChain(error: unknown, out: ErrorLike[], seen: Set<unknown>): void {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null || seen.has(current)) return;
    seen.add(current);
    const like = current as ErrorLike;
    out.push(like);
    if (Array.isArray(like.errors)) {
      for (const nested of like.errors) collectChain(nested, out, seen);
      if (out.length > 64) return;
    }
    current = like.cause;
  }
}

function textOf(like: ErrorLike): string {
  const parts: string[] = [];
  if (typeof like.message === "string") parts.push(like.message);
  if (typeof like.code === "string") parts.push(like.code);
  if (typeof like.name === "string") parts.push(like.name);
  return parts.join(" ");
}

function syscallFor(text: string, token: StoreTransportToken): StoreTransportSyscall {
  const index = text.indexOf(token);
  const before = index > 0 ? text.slice(Math.max(0, index - 8), index) : "";
  if (/\bwrite\b/i.test(before)) return "write";
  if (/\bread\b/i.test(before)) return "read";
  if (token === "ECONNREFUSED") return "connect";
  return "unknown";
}

/**
 * Classifies an error caught at a store seam.
 * Returns the matched token when the transport is dead, `null` for everything else — including a
 * cancelled lock wait, which is the negative arm this module exists to protect.
 */
export function classifyStoreTransportFailure(error: unknown): StoreTransportFailureMatch | null {
  if (error === null || error === undefined) return null;
  const chain: ErrorLike[] = [];
  collectChain(error, chain, new Set());
  if (chain.length === 0) {
    const one: ErrorLike = { message: typeof error === "string" ? error : undefined };
    chain.push(one);
  }

  const joined = chain.map(textOf).join(" ");
  // Negative arm first: a lock refusal is a live transport, whatever else the chain also says.
  for (const literal of NON_TRANSPORT_LITERALS) {
    if (joined.includes(literal)) return null;
  }
  for (const like of chain) {
    if (typeof like.code === "string" && (NON_TRANSPORT_CODES as readonly string[]).includes(like.code)) return null;
    if (typeof like.name === "string" && (NON_TRANSPORT_NAMES as readonly string[]).includes(like.name)) return null;
  }

  for (const token of STORE_TRANSPORT_TOKENS) {
    if (joined.includes(token)) return { token, syscall: syscallFor(joined, token) };
  }
  return null;
}

/** Boolean form every lane shares. A second hand-rolled matcher in a lane is the drift this forbids. */
export function isStoreTransportFailure(error: unknown): boolean {
  return classifyStoreTransportFailure(error) !== null;
}

/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
The idle-timeout window a drop observation labels. This is a DIAGNOSTIC LABEL, not the pool's setting: the
authoritative value is `DEFAULT_IDLE_TIMEOUT_SECONDS` in `./connection.ts`, which RUFU-1196 must not edit.
Importing that module from here would drag `postgres.js` into whatever barrel re-exports this one (the barrel
note in `index.ts` names exactly that hazard), so the value is mirrored and pinned against the real constant by
`store-transport-drop.pg.test.ts` — a value-equality guard, never a source-text assertion.
*/
export const DEFAULT_IDLE_TIMEOUT_LABEL_SECONDS = 20;
