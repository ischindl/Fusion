import type { ResolvedBackend } from "./backend-resolver.js";

/*
FNXC:SchemaBaselineLatch 2026-11-30-07:22:
`applySchemaBaseline` opens a transaction and takes the CLUSTER-WIDE advisory pair
`fusion:sqlite-migration-state` then `fusion:schema-applier` for the whole DDL run, and the boot path
called it once per bootSchemaBackend — so one process booting N projects queued N cluster-wide DDL
transactions behind each other. Measured 2026-11-30 on the production engine (pid 298216, uptime from
06:33Z): 20 lane-runtime boots died with `Timed out after 20000ms waiting for the
fusion:sqlite-migration-state advisory lock` / `canceling statement due to lock timeout`, and
`startup-factory: backend.schemaBackend FAILED after 21140ms` named the phase. The failed boot is not
a slow boot: the lane session never starts, so the card keeps its review slot with no reviewer row.

The baseline is an idempotent, cluster-wide invariant (its own FNXC:PostgresSchema 2026-07-14-00:05 note
says so), so repeating it inside the SAME process proves nothing new about the schema. This latch makes
it once per (process, schema target). It dedupes on the SECRET-FREE database identity, never on the URL,
because `DATABASE_URL` legitimately carries a password.

What deliberately stays outside the latch:
- A rejected apply is FORGOTTEN, so the next boot retries. A latch that remembers failure wedges every
  later boot of that target — strictly worse than the convoy it removed.
- A joiner awaiting an in-flight apply inherits its rejection. The schema is then not proven, and a
  success claim would be a fabrication.
- An unparseable target yields `null` and runs uncounted. Absence of a usable key is not permission to
  skip DDL.
- Other callers of `applySchemaBaseline` (the SQLite migrator, CLI, pg harness) are untouched: the latch
  lives at the boot call site, so its blast radius is exactly the boot path.
*/

/** Settled or in-flight baseline application, keyed by schema target identity. */
const applied = new Map<string, Promise<void>>();

/**
 * Secret-free identity of the cluster whose schema baseline this process has applied.
 *
 * Returns `null` when no identity can be proven — the caller then applies uncounted rather than
 * deduping on a guess. Never includes credentials: `DATABASE_URL` carries them and this string is
 * written to no sink today, but a key that survives into a log line must not be a secret.
 */
export function schemaBaselineLatchKey(
  backend: ResolvedBackend,
  embeddedDataDir: string | null,
): string | null {
  const url = backend.migrationUrl ?? backend.runtimeUrl;
  if (url) {
    try {
      const parsed = new URL(url);
      const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
      if (!database || !parsed.hostname) return null;
      // Host and port stay in the key: a pooler endpoint and a direct endpoint may front different
      // clusters, and one extra apply is cheap while a wrong dedupe is a missing schema.
      return `pg:${parsed.hostname}:${parsed.port || "5432"}/${database}`;
    } catch {
      return null;
    }
  }
  return embeddedDataDir ? `embedded:${embeddedDataDir}` : null;
}

/**
 * Run `apply` unless this process already ran it for the same schema target.
 *
 * `ran: false` means the caller joined an apply this process already completed or completed while it
 * waited — it never means "someone else's process did it".
 */
export async function applySchemaBaselineOncePerProcess(
  key: string | null,
  apply: () => Promise<unknown>,
): Promise<{ ran: boolean }> {
  if (key === null) {
    await apply();
    return { ran: true };
  }

  const joined = applied.get(key);
  if (joined) {
    await joined;
    return { ran: false };
  }

  const attempt = Promise.resolve()
    .then(apply)
    .catch((error: unknown) => {
      applied.delete(key);
      throw error;
    }) as Promise<void>;
  applied.set(key, attempt);
  await attempt;
  return { ran: true };
}

/**
 * Drop every recorded target.
 *
 * For test processes only: vitest reuses one process across cases, and a boot-path case that asserts a
 * fresh database receives its DDL must not inherit a previous case's latch. Production never calls this.
 */
export function resetSchemaBaselineLatch(): void {
  applied.clear();
}
