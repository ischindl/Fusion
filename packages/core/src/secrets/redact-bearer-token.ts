/*
FNXC:BearerTokenSink 2026-11-23-09:50 (RUFU-687):
The dashboard/daemon bearer credential reached a production log file 175 times
(`/tmp/fusion-prod-20261006.log`), and the extracted value authenticated
`POST /api/tasks/:id/bypass-review` with HTTP 200 — a working operator credential, not a placeholder.
The producer fixes (one sink rule for every banner, a query-free route in the 5xx error boundary) close
the known call sites; this module is the LAST LINE: even a producer that slips, the credential must not
be writable to a log stream. That has to hold for the variadic context arguments and not only the
message, because `packages/dashboard/src/runtime-logger.ts` transports the whole
`{ method, path, statusCode, stack, cause }` object as `args[0]` — the credential-bearing path never
appears in the message string, so a message-only scrub is a false fix.

Deliberately NARROWER than `redactSecrets` (`./redact-secrets.ts`), which also strips long hex and long
base64: applied to logs, those rules silently erase git SHAs from every line, turning the diagnostic
into noise. This scrub is credential-specific — the daemon token format, the named token keys, the
credential-bearing object keys, and the Authorization header form — and nothing else.
*/

/**
 * Masked rendering for a credential value: keeps only the trailing identity characters, the same
 * `****<last4>` shape `maskSecret`/`maskToken`/`maskApiKey` print, so a masked log line and a masked
 * banner read alike. A value too short to be this credential is fully masked rather than echoed.
 */
function maskValue(value: string): string {
  if (value.length < 5) return "****";
  return `****${value.slice(-4)}`;
}

/**
 * The daemon/dashboard token format (`fn_<32 hex>`), tolerant of a percent-encoded underscore
 * (`fn%5F…`), because a query-string value may arrive percent-encoded. An operator-set token
 * (`--token`, `$FUSION_DASHBOARD_TOKEN`) need not match this format at all, which is exactly why the
 * key-form and header-form rules below exist and cannot be replaced by this one.
 */
const TOKEN_FORMAT_RE = /fn(?:%5f|_)[0-9a-f]{32}/gi;

/**
 * Named token keys in query-string and assignment position: `?token=`, `?fn_token=`, `token=`,
 * `fn_token=`, `access_token=`. The key survives and the value is masked. The unquoted value stops at
 * the usual query/DOM boundaries AND at a quote or backslash, so a credential embedded in a
 * JSON-serialized log line is masked without consuming the string's closing delimiter — swallowing it
 * would corrupt the surrounding structured record.
 */
const TOKEN_ASSIGNMENT_RE =
  /((?:[?&]|\b)(?:fn_|access_)?token=)(?:"([^"]*)"|'([^']*)'|([^&#\s,;}"'\\]*))/gi;

/** `Authorization: Bearer <value>` and the scheme-less `Authorization: <value>`; the scheme is kept. */
const AUTHORIZATION_HEADER_RE = /(authorization\s*:\s*)(bearer\s+)?([^\s,"';}\\]+)/gi;

/**
 * Object keys whose string value IS a credential, in any casing or separator style. An operator-set
 * token (`--token`, `$FUSION_DASHBOARD_TOKEN`) matches no token format, so a context object carrying
 * it under a `token`/`authorization` key is only catchable by key name.
 */
const CREDENTIAL_KEY_NAMES = new Set([
  "token",
  "fntoken",
  "accesstoken",
  "idtoken",
  "refreshtoken",
  "bearertoken",
  "authorization",
  "daemontoken",
  "dashboardauthtoken",
  "apikey",
  "fusionapikey",
  "password",
  "secret",
]);

/** Case-insensitive trigger fragments; used only to decide whether real work is needed. */
const TRIGGER_FRAGMENTS = ["token=", "fn_", "bearer", "%5f"] as const;

/** Depth bound for the context walk. Log contexts nest a few levels; beyond this a value is left alone. */
const MAX_CONTEXT_DEPTH = 6;

/** True when text holds any trigger fragment (case-insensitive). */
function hasTrigger(text: string): boolean {
  const lowered = text.toLowerCase();
  return TRIGGER_FRAGMENTS.some((fragment) => lowered.includes(fragment));
}

/** Normalize an object key for credential-name comparison: lowercase, no separators. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, "");
}

/**
 * Scrub bearer-credential material out of a single text value.
 *
 * Covers exactly three families, and nothing else:
 * 1. the token format `fn_<32 hex>` (including a percent-encoded underscore),
 * 2. the named token keys `?token=` / `?fn_token=` / `token=` / `fn_token=` / `access_token=`,
 * 3. the `Authorization: [Bearer] <value>` header form.
 *
 * Unrelated hex (a git SHA) or unrelated long base64 keep their bytes on purpose: erasing them would
 * destroy the log line's diagnostic value without protecting anything.
 *
 * @param text arbitrary text headed for a log sink
 * @returns the same text with every credential value masked (identical instance when nothing matched)
 */
export function redactBearerTokenMaterial(text: string): string {
  if (!text || !hasTrigger(text)) return text;

  let result = text;
  result = result.replace(AUTHORIZATION_HEADER_RE, (_full, prefix: string, scheme: string, value: string) => {
    return `${prefix}${scheme ?? ""}${maskValue(value)}`;
  });
  result = result.replace(TOKEN_ASSIGNMENT_RE, (_full, key: string, dq?: string, sq?: string, bare?: string) => {
    const value = dq ?? sq ?? bare ?? "";
    return `${key}${dq !== undefined || sq !== undefined ? `"${maskValue(value)}"` : maskValue(value)}`;
  });
  result = result.replace(TOKEN_FORMAT_RE, (value: string) => maskValue(value));
  return result;
}

/** True for a plain object (object literal or null-prototype), the only shapes this scrub copies. */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Whether a value could possibly carry credential material.
 *
 * Plain objects and arrays are walked (keys and values) with a cycle guard and a depth bound; every
 * other shape is reported `false` because the scrub cannot rewrite it anyway — it is covered by the
 * producer fixes and by `scripts/check-bearer-token-sink.mjs`. This predicate is what keeps ordinary
 * log calls allocation-free.
 */
function mayCarryCredential(value: unknown, seen: WeakSet<object>, depth: number): boolean {
  if (typeof value === "string") return hasTrigger(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return false;
  }
  if (depth >= MAX_CONTEXT_DEPTH) return false;
  if (Array.isArray(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    return value.some((entry) => mayCarryCredential(entry, seen, depth + 1));
  }
  if (typeof value === "object" && isPlainObject(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (CREDENTIAL_KEY_NAMES.has(normalizeKey(key)) && typeof entry === "string") return true;
      if (hasTrigger(key) || mayCarryCredential(entry, seen, depth + 1)) return true;
    }
    return false;
  }
  return false;
}

/**
 * Copy a logged value with every string scrubbed.
 *
 * Contract, deliberately partial:
 * - strings are scrubbed;
 * - plain objects and arrays become a NEW copy with the same keys in the same order, `undefined`
 *   values and property presence unchanged, so a structured log reads the same apart from the mask;
 * - a cycle resolves to the scrubbed COPY, not to the original: an in-progress copy is registered
 *   before its members are walked, so a self-referencing context cannot leave an unscrubbed alias of
 *   the original object reachable from the record that is about to be printed;
 * - a string sitting under a credential-named key (`token`, `authorization`, `apiKey`, …) is masked
 *   even when it matches no token format, because an operator-set token is exactly that shape;
 * - `Error` instances, other class instances, functions, buffers and symbols are returned BY
 *   REFERENCE, unchanged — copying them would break `instanceof`, stacks, and prototypes, and a
 *   credential smuggled inside one of those shapes is the producer fixes' and the static guard's
 *   problem, not this function's.
 */
function scrubValue(value: unknown, copies: Map<object, unknown>, depth: number): unknown {
  if (typeof value === "string") return redactBearerTokenMaterial(value);
  if (depth >= MAX_CONTEXT_DEPTH) return value;
  if (Array.isArray(value)) {
    const existing = copies.get(value);
    if (existing) return existing;
    const copy: unknown[] = [];
    copies.set(value, copy);
    for (const entry of value) copy.push(scrubValue(entry, copies, depth + 1));
    return copy;
  }
  if (typeof value === "object" && value !== null && isPlainObject(value)) {
    const existing = copies.get(value);
    if (existing) return existing;
    const copy: Record<string, unknown> = {};
    copies.set(value, copy);
    for (const key of Object.keys(value)) {
      const entry = (value as Record<string, unknown>)[key];
      copy[key] =
        CREDENTIAL_KEY_NAMES.has(normalizeKey(key)) && typeof entry === "string"
          ? maskValue(entry)
          : scrubValue(entry, copies, depth + 1);
    }
    return copy;
  }
  return value;
}

/**
 * Scrub the variadic context arguments a logger was handed.
 *
 * The credential's actual transport: `defaultRuntimeLogSink` calls `log.error(message, context)`, so
 * the whole request-context object arrives as `args[0]` and never as part of `message`.
 *
 * Fast path: when no argument can carry a trigger, the SAME array instance is returned, so ordinary
 * log calls pay no allocation and no structural copy. Never throws; a value it cannot copy is passed
 * through unchanged (see {@link scrubValue} for which shapes those are).
 *
 * @param args the logger's variadic arguments
 * @returns the same array, or a scrubbed copy
 */
export function redactBearerTokenArgs(args: unknown[]): unknown[] {
  if (args.length === 0) return args;
  if (!args.some((entry) => mayCarryCredential(entry, new WeakSet<object>(), 0))) return args;
  return args.map((entry) => scrubValue(entry, new Map<object, unknown>(), 0));
}
