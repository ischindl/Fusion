/**
 * Per-endpoint boot schema verification: one exclusive pass at a time, shared by the boots that
 * overlap it, and never reused by a boot that does not.
 *
 * FNXC:BootSchemaVerification 2026-11-28-06:32 (RUFU-1235):
 * A multi-project process boots N projects through `createTaskStoreForBackend`, and every one of
 * those boots called `applySchemaBaseline`, whose transaction's FIRST statement takes the
 * cluster-wide `fusion:sqlite-migration-state` advisory lock (then the narrower
 * `fusion:schema-applier` key). In steady state the payload of that transaction is a read of the
 * bookkeeping markers plus a fixed, cluster-wide plugin hook set - a fact about the DATABASE, not
 * about the project - so N projects were serializing on one exclusive cluster key to re-confirm
 * something their siblings were confirming at the same moment. Measured on the production host: five
 * projects per boot exceeded the 20 s `SCHEMA_MUTATION_LOCK_TIMEOUT_MS` bound and lost their engine
 * lanes for the minutes their backoff cost them (journal 2026-11-26 18:21:27-18:38:19 CET).
 *
 * FNXC:BootSchemaVerification 2026-11-28-09:58 (RUFU-1235 code review P0):
 * The first cut of this module also MEMOIZED a completed verification for the life of the process.
 * That was too wide, and code review named the cost precisely: the applier's payload is not only a
 * read, it is also the repair pass - it re-runs a version whose bookkeeping marker is missing,
 * re-issues its GRANTs, and re-adds drifted schema. Caching the success deleted that half for every
 * boot after the first one in the process, so drift that appeared later (an operator/DBA revoke, a
 * `restore-migration-reconcile` un-stamp, a sibling process's migration, a manual ALTER) was never
 * repaired by a boot inside that process, and a project registered hours into a long-lived engine's
 * life ran on a schema that process had never actually looked at. It also broke an existing pg test
 * that exists to prove exactly that repair (`startup-factory-integration.test.ts`, "lets the
 * restricted runtime role read an existing SQLite migration marker"): its two boots derive one
 * endpoint key, so boot 2 answered from the memo and the revoked GRANT was never restored.
 *
 * The rules this module encodes now:
 * - At most ONE verification per endpoint runs in a process at any instant, and every boot that
 *   arrives while it runs JOINS it instead of starting its own lock wait. This is what removes the
 *   measured defect: a boot that finds no verification running is, by construction, not queued
 *   behind a sibling in this process, so no boot here can spend the 20 s bound waiting on its own
 *   fan-out. Cross-process contention (another board, CLI, or desktop host on the same cluster) is
 *   unchanged and still refuses loudly.
 * - A completed verification is NOT remembered. A boot outside the burst pays its own uncontended
 *   exclusive pass and gets the repair half, which is the behaviour this card must not trade away.
 *   A joiner is the only caller that reuses another boot's work, and it reuses work that is still
 *   happening, not work that finished in the past.
 * - A refusal is NEVER remembered either. The whole point is that a project whose boot was refused
 *   by an unrelated lock holder gets retried, so a rejected verification leaves nothing behind and
 *   the engine manager's existing bounded start backoff owns the wait.
 * - The key is the credential-free endpoint identity, never a project id or rootDir: the schema is
 *   cluster state, so a per-project key would reproduce the fan-out this exists to remove.
 * - Nothing is skipped. The exclusive path is unchanged and is still the only writer of schema DDL.
 *   A bookkeeping marker alone proves nothing (`__tests__/postgres/human-merge-approval.pg.test.ts`),
 *   so this module never reads one.
 * - No connection string, credential or file path is stored, returned or logged. Keys are either a
 *   host:port/database triple with no userinfo or a digest of the redacted string.
 *
 * Prior art for a process-level registry keyed on the identity that names the cluster:
 * `runningInstances` in `embedded-lifecycle.ts` (FNXC:PostgresCutover 2026-06-27-11:00). Memo
 * discipline follows `docs/solutions/reliability/in-process-memo-bounded-a-durable-invariant-rufu-547.md`:
 * key on what survives churn, stay strictly additive, and model a restart as a fresh holder. The
 * P0 above is what the fourth rule of that document is for: a memo bounded to a durable invariant
 * must not be bounded WIDER than the invariant, because a success cached past the burst stops being
 * a shared read and becomes a skipped write.
 *
 * FNXC:BootSchemaVerification 2026-12-02-03:30 (RUFU-1235 merge arbitration):
 * This seam supersedes the process-lifetime latch `schema-baseline-latch.ts` (main 195eaef9af), which
 * deduped the baseline by remembering a SUCCESSFUL apply for the life of the process. Both rewrote the
 * same boot call site and claimed opposite things about whether a later boot in the same process still
 * runs the repair pass, so the card sat 47 h unmergeable on that one file (reflog: 10 rejected auto-merge
 * rebases onto different main tips, all dying on the same pick). The measurement that settles it is in
 * favour of not caching success. `__tests__/postgres/startup-factory-integration.test.ts` has three
 * two-boot cases against one database, and "lets the restricted runtime role read an existing SQLite
 * migration marker" revokes `fusion_runtime`'s GRANT between the boots AND un-stamps migration `0030`
 * from `fusion_schema_migrations`, so the only thing that can restore the read is the applier re-running
 * that step on boot 2. Both boots derive ONE latch key and `resetSchemaBaselineLatch` is called by no file but
 * the latch's own test, so with the latch boot 2 answers from the memo and the revoked GRANT stays
 * revoked; those pg cases skip without a server, which is why the merge gate never reported them red.
 * On a long-lived engine the same skip means a project registered hours after boot runs on a schema
 * this process has never looked at. What the latch got right and this module keeps: key on credential-free
 * cluster identity, never on a project id, and never remember a refusal. What it removed together with the
 * convoy was the repair half, which is why the module and its test are deleted rather than reconciled.
 */

import { createHash, randomUUID } from "node:crypto";
import { redactConnectionString } from "./credential-redact.js";
import type { ResolvedBackend } from "./backend-resolver.js";

/** What one exclusive verification pass reports; mirrors `applySchemaBaseline`'s result. */
export interface BootSchemaVerificationOutcome {
  readonly applied: boolean;
  readonly pluginHooksRun: number;
}

/** Counts-only observation seam. Carries no endpoint identity beyond its cardinality. */
export interface BootSchemaVerificationStats {
  /** Exclusive passes this process has COMPLETED successfully. Deliberately not a retained set. */
  readonly passes: number;
  /** Verifications currently running in this process; at most one per endpoint. */
  readonly inFlight: number;
  /** Callers that joined a verification already running for their endpoint instead of starting one. */
  readonly hits: number;
  /** Verifications that rejected; none of them is remembered. */
  readonly failures: number;
}

export interface EnsureBootSchemaVerificationInput {
  /** Credential-free endpoint identity from {@link deriveBootSchemaEndpointKey}. */
  readonly endpointKey: string;
  /** The exclusive verification pass, injected so this module owns no database dependency. */
  readonly verify: () => Promise<BootSchemaVerificationOutcome>;
}

/** Verifications in flight, keyed by endpoint identity; every joiner awaits the same promise. */
const inFlightByEndpoint = new Map<string, Promise<BootSchemaVerificationOutcome>>();
let passCount = 0;
let hitCount = 0;
let failureCount = 0;

/**
 * Verify a database endpoint's schema for this boot, joining the verification another boot in this
 * process is already running for the same endpoint.
 *
 * Two properties, both load-bearing and both tested:
 * 1. CONCURRENT boots of one endpoint run `verify` once. The map entry is installed before `verify`
 *    is invoked, so the burst cannot fork a second pass and no boot here ever queues behind a
 *    sibling's advisory-lock wait.
 * 2. A boot that finds nothing running runs `verify` ITSELF, even if this process already verified
 *    that endpoint a moment ago. Nothing here remembers a success, so the applier's repair pass
 *    (missing marker, revoked GRANT, dropped column) still runs on every boot that is not part of
 *    an overlapping burst.
 *
 * A rejected `verify` is removed from the map before the caller's continuation runs, so the next
 * caller re-attempts rather than inheriting the refusal.
 */
export async function ensureBootSchemaVerification(
  input: EnsureBootSchemaVerificationInput,
): Promise<BootSchemaVerificationOutcome> {
  const { endpointKey, verify } = input;

  const pending = inFlightByEndpoint.get(endpointKey);
  if (pending) {
    hitCount += 1;
    return pending;
  }

  /*
  The pass is registered BEFORE its body runs, and the body is released one microtask later. The
  ordering is the invariant, not an optimization: a caller that arrives while this pass runs must
  always find the entry, including when `verify` does work before its first await.
  */
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const attempt = gate.then(() => runVerification(endpointKey, verify));
  inFlightByEndpoint.set(endpointKey, attempt);
  releaseGate();
  return attempt;
}

async function runVerification(
  endpointKey: string,
  verify: () => Promise<BootSchemaVerificationOutcome>,
): Promise<BootSchemaVerificationOutcome> {
  try {
    const outcome = await verify();
    passCount += 1;
    return outcome;
  } catch (error) {
    failureCount += 1;
    throw error;
  } finally {
    inFlightByEndpoint.delete(endpointKey);
  }
}

/**
 * Credential-free identity of a PostgreSQL endpoint.
 *
 * URL endpoints contribute protocol-less `host:port/database` with the userinfo and query string
 * dropped - two roles against one database are the same schema, and a password must never become
 * a map key. A unix-socket URL (empty hostname) carries its endpoint in the libpq `host`/`port`
 * query parameters; those are canonicalised and digested so the socket directory is never stored
 * or echoed either. Anything `URL` cannot parse (e.g. a libpq keyword/value string) is digested
 * from its credential-redacted form with the masked password token removed.
 */
export function deriveBootSchemaEndpointKey(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    if (parsed.protocol === "postgres:" || parsed.protocol === "postgresql:") {
      const database = parsed.pathname.replace(/^\//, "");
      const host = parsed.hostname.toLowerCase();
      if (host) return `pg:${host}:${parsed.port || "5432"}/${database}`;
      /*
      A unix-socket URL has no hostname: `postgresql:///db?host=/run/postgresql&port=5432`.
      Identity is that socket + port + database; the password parameter is not part of it, so the
      same socket with and without a credential keys identically.
      */
      const socket = parsed.searchParams.get("host") ?? "";
      const socketPort = parsed.searchParams.get("port") || "5432";
      return digestEndpointIdentity(`pg-unix:${socket}:${socketPort}/${database}`);
    }
  } catch {
    /* Not a URL (e.g. a libpq keyword/value string): digested below. */
  }
  // Masked-then-removed so a password changes neither the key nor its digest.
  const withoutPassword = redactConnectionString(connectionString)
    .replace(/password\s*=\s*\*+/gi, "")
    .replace(/([?&])&+/g, "$1")
    .replace(/[?&]$/g, "")
    .trim();
  return digestEndpointIdentity(withoutPassword);
}

function digestEndpointIdentity(identity: string): string {
  return `pg-sha256:${createHash("sha256").update(identity).digest("hex")}`;
}

/*
FNXC:BootSchemaVerification 2026-12-17-19:25 (RUFU-1251):
The boot call site used to hold this choice in a local expression plus a regex-over-source-text
guard, so inverting the precedence kept the suite green. The rule now lives here, in the module
that already owns endpoint identity, as one named function the tests exercise directly:
- The MIGRATION endpoint wins (`migrationUrl ?? runtimeUrl`), mirroring the pool construction in
  `connection.ts` (`const migrationUrl = backend.migrationUrl ?? runtimeUrl;`), because the key
  must name the database that the verification pass's `verify` closure actually walks.
- An endpoint that cannot be named gets a FRESH key per boot and verifies unshared rather than
  folding onto a default key: two such boots must never join each other's pass.
The key stays credential-free: it is `deriveBootSchemaEndpointKey`'s own contract, and this
function adds no new identity shape. Behavior is identical to the inlined expression it replaces.
*/
export function deriveBootSchemaEndpointKeyForBackend(
  backend: Pick<ResolvedBackend, "runtimeUrl" | "migrationUrl">,
): string {
  const endpointUrl = backend.migrationUrl ?? backend.runtimeUrl;
  return endpointUrl
    ? deriveBootSchemaEndpointKey(endpointUrl)
    : `unresolved-endpoint:${randomUUID()}`;
}

/** Counts-only view of the seam, for boot diagnostics and tests. */
export function getBootSchemaVerificationStats(): BootSchemaVerificationStats {
  return {
    passes: passCount,
    inFlight: inFlightByEndpoint.size,
    hits: hitCount,
    failures: failureCount,
  };
}

/**
 * Test-only: forget everything this process has running or counted, modelling a fresh process.
 * There is deliberately no operator-facing escape hatch - no environment variable, no "assume
 * current" setting and no skip flag - because each of those is a way to boot an unverified schema.
 */
export function __resetBootSchemaVerificationForTests(): void {
  inFlightByEndpoint.clear();
  passCount = 0;
  hitCount = 0;
  failureCount = 0;
}
