/**
 * Lock-free schema gap probe (RUFU-1272, CEO candidate (c)).
 *
 * FNXC:SchemaGapProbe 2026-12-18-21:52 (RUFU-1272):
 * Every `fn` CLI verb is a fresh process, and every boot used to enter applySchemaBaseline whose
 * transaction's FIRST statement requests the cluster-wide advisory pair
 * `fusion:sqlite-migration-state` + `fusion:schema-applier` - before it was even allowed to READ
 * the record of what has already been applied. A verb that needs no structural change therefore
 * paid a bounded 20 s wait for a lock it does not need, and lost that wait the whole boot threw.
 * The decision recorded on the card is candidate (c): the pair is requested only AFTER lock-free
 * probes establish that the structure actually needs repair; a healthy boot requests neither key.
 *
 * The rules this module encodes:
 * - The decision to skip may only ever come from THIS run's live probes. No cache, no memo, no
 *   recorded-head comparison, nothing dist-derived (AGENTS.md RUFU-565).
 * - Absence is a gap, never a matching head: a missing bookkeeping table means "repair needed",
 *   not "nothing applied".
 * - An unreadable probe is a gap, never "current" - a probe that throws must over-request the
 *   lock, never unlock a write.
 * - The probe never holds a transaction open across its decision: it runs on the migration
 *   connection, whose pool is max: 1 and has to hold the pair itself later.
 *
 * Candidate (a) (skip when the recorded head equals an expected head) is rejected because there
 * is no expected-head source at runtime and because a marker-set skip would delete the compound
 * live probes that own the "marker recorded, column actually missing" repair (RUFU-1264). Candidate
 * (b) (make the refusal non-fatal) is rejected because after (c) it would let a write verb write
 * into an unmigrated structure.
 */

import { sql, type SQL } from "drizzle-orm";

/*
FNXC:ProbeQueryText 2026-12-18-21:55 (RUFU-1272):
The probe-mode handle must decide whether a statement about to run is provably read-only, and it
can only do that from the statement's text. Drizzle SQL objects carry their text as StringChunk
values inside queryChunks; parameters and name chunks become placeholders so token boundaries
stay intact. Unknown chunk shapes degrade to a placeholder, never to an empty string - an empty
extraction must fail closed as a write, not pass as a read.
*/
export function extractQueryText(query: SQL<unknown>): string {
  const parts: string[] = [];
  const walk = (chunks: readonly unknown[]): void => {
    for (const chunk of chunks) {
      if (chunk === null || chunk === undefined) continue;
      if (typeof chunk === "string") {
        parts.push(chunk);
        continue;
      }
      if (Array.isArray(chunk)) {
        walk(chunk);
        continue;
      }
      const value = (chunk as { value?: unknown }).value;
      if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
        parts.push(...(value as string[]));
        continue;
      }
      const nested = (chunk as { queryChunks?: unknown }).queryChunks;
      if (Array.isArray(nested)) {
        walk(nested as readonly unknown[]);
        continue;
      }
      parts.push(" ? ");
    }
  };
  walk(((query as { queryChunks?: unknown }).queryChunks ?? []) as readonly unknown[]);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** Closed reasons a lock-free probe can find while deciding whether the pair is needed. */
export type SchemaGapReason =
  | "bookkeeping-table-absent"
  | "application-schema-absent"
  | "marker-set-incomplete"
  | "hook-predicate-red"
  | "probe-unreadable";

/*
FNXC:SchemaBaselineHandle 2026-12-18-21:52 (RUFU-1272):
The handle the schema body runs over. The locked pass wraps the real transaction (recordGap is a
no-op there); the probe pass wraps the read-only probe handle. Keeping one handle shape for both
passes is what lets the body run UNCHANGED over the probe pass - the ~105 marker reads, the ~35
compound live probes and the ownership audit are the same statements in both passes, and a second
copy of any predicate is disallowed by the card.
*/
export interface SchemaBaselineHandle {
  execute(query: SQL<unknown>): Promise<unknown>;
  /** Probe-mode only: record a gap with a closed reason. No-op when the handle is locked. */
  recordGap(reason: SchemaGapReason): void;
}

/*
FNXC:LockFreeMarkerRead 2026-12-18-21:52 (RUFU-1272):
The lock-free bookkeeping-table read. getAppliedMigrations cannot be reused here because it calls
ensureBookkeepingTable first - moving that read ahead of the lock would leave DDL on the lock-free
path. Instead the table's existence is catalog-probed with to_regclass and only SELECTed when the
table is there. Absence is reported as the "bookkeeping-table-absent" gap, never as an equal or
empty head, and the reader executes no write statement in either case.
*/
export async function readAppliedMarkersLockFree(
  handle: SchemaBaselineHandle,
  bookkeepingTable: string,
): Promise<{ applied: string[]; tableAbsent: boolean }> {
  const probe = (await handle.execute(sql`
    SELECT to_regclass(${`public.${bookkeepingTable}`}) IS NOT NULL AS present
  `)) as unknown as Array<{ present: boolean }>;
  if (probe[0]?.present !== true) {
    handle.recordGap("bookkeeping-table-absent");
    return { applied: [], tableAbsent: true };
  }
  const rows = (await handle.execute(
    sql`SELECT version FROM public.${sql.identifier(bookkeepingTable)} ORDER BY version`,
  )) as unknown as Array<{ version: string }>;
  return { applied: rows.map((row) => row.version), tableAbsent: false };
}

/*
FNXC:ProbeReadOnlyWhitelist 2026-12-18-22:20 (RUFU-1272):
The probe-mode handle may only execute a statement it can prove read-only from its text. The
whitelist is deliberately narrow: the normalized statement must START with SELECT and carry none of
the tokens that turn a read into a write or a lock (advisory locks, session state, row locks,
SELECT INTO, sequence advance). Anything else - INSERT, CREATE, ALTER, WITH, DO, an unrecognizable
chunk shape that degrades to a placeholder - is refused as a write and recorded as the
marker-set-incomplete gap, so the probe over-requests the pair instead of ever unlocking a write.
The body's own probe statements are catalog reads (to_regclass, information_schema, pg_class,
pg_indexes, pg_policy, pg_trigger, pg_roles); no body probe starts with WITH, so the SELECT-only
whitelist cannot refuse a legitimate read.
*/
const PROBE_FORBIDDEN_TOKENS = [
  "PG_ADVISORY",
  "SET_CONFIG",
  "SETVAL",
  "FOR UPDATE",
  "FOR SHARE",
  "FOR NO KEY UPDATE",
  "FOR KEY SHARE",
  " INTO ",
  "NEXTVAL",
  "LOCK TABLE",
] as const;

export function isProvablyReadOnlyStatement(text: string): boolean {
  const normalized = text.toUpperCase();
  if (!normalized.startsWith("SELECT")) return false;
  return !PROBE_FORBIDDEN_TOKENS.some((token) => normalized.includes(token));
}

/** What one lock-free probe pass over the schema baseline decided. */
export interface SchemaGapProbeOutcome {
  /** True when the pair must be taken: any recorded gap, an attempted write, or an unreadable probe. */
  readonly needsRepair: boolean;
  /** Every gap reason the probe pass recorded, for diagnostics and the startup refusal message. */
  readonly gaps: ReadonlySet<SchemaGapReason>;
  /** The marker set the lock-free read produced (empty when the bookkeeping table is absent). */
  readonly applied: readonly string[];
}

/*
FNXC:ProbeSchemaBaselineGap 2026-12-18-22:20 (RUFU-1272):
The probe entry point. It runs the schema baseline body over a probe-mode handle whose execute
whitelists read-only statements and refuses everything else as a gap, so the body runs UNCHANGED
in both passes - no second copy of any marker read, compound probe, or ownership audit. The body
is injected (runBody) because schema-applier.ts imports this module; importing the body back would
be a cycle. The pass holds no transaction: every statement autocommits on the migration
connection, whose pool is max:1 and has to hold the pair itself later. A probe that throws is a
probe-unreadable gap, never "current" - the locked pass re-verifies under the pair and surfaces
the real error there.
*/
/*
FNXC:ProbeApplicationSchemas 2026-12-18-22:31 (RUFU-1272):
The locked branch ensures THREE namespaces unconditionally (project, central, archive - the
FNXC:PostgresSchema 2026-07-16-00:55 guarantee), so the lock-free probe must prove all three
exist before it may skip the pair. Probing only `project` would let a database that lost the
central or archive schema probe-skip forever: the F-2 trap of the Krok 0 audit. A missing
namespace of any of the three is the application-schema-absent gap.
*/
export async function probeSchemaBaselineGap(options: {
  readonly db: { execute(query: SQL<unknown>): Promise<unknown> };
  readonly bookkeepingTable: string;
  readonly applicationSchemas: readonly string[];
  readonly runBody: (
    handle: SchemaBaselineHandle,
  ) => Promise<{ schemaChanged: boolean; applied: readonly string[] }>;
}): Promise<SchemaGapProbeOutcome> {
  const gaps = new Set<SchemaGapReason>();
  const handle: SchemaBaselineHandle = {
    async execute(query: SQL<unknown>): Promise<unknown> {
      if (!isProvablyReadOnlyStatement(extractQueryText(query))) {
        gaps.add("marker-set-incomplete");
        return [];
      }
      return options.db.execute(query);
    },
    recordGap(reason: SchemaGapReason): void {
      gaps.add(reason);
    },
  };
  try {
    for (const schema of options.applicationSchemas) {
      const schemaProbe = (await handle.execute(sql`
        SELECT to_regnamespace(${schema}) IS NOT NULL AS present
      `)) as unknown as Array<{ present: boolean }>;
      if (schemaProbe[0]?.present !== true) {
        gaps.add("application-schema-absent");
      }
    }
    const result = await options.runBody(handle);
    return {
      needsRepair: gaps.size > 0 || result.schemaChanged,
      gaps,
      applied: result.applied,
    };
  } catch {
    gaps.add("probe-unreadable");
    return { needsRepair: true, gaps, applied: [] };
  }
}
