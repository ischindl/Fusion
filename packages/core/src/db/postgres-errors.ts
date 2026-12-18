import { redactConnectionString, redactCredentialsFromMessage } from "../postgres/credential-redact.js";

/** PostgreSQL unique_violation (23505), including Drizzle's wrapped cause shape. */
export function isPostgresUniqueError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if ((current as { code?: string }).code === "23505") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/*
FNXC:PostCommitReadHonesty 2026-12-18-04:55 (RUFU-1005):
ONE classifier owns the store-query failure vocabulary for the whole product: the CLI's exit-code
seam, the engine's `describeStoreQueryFailure`, and any later monitor read the SAME closed class
set, so no surface derives a second vocabulary that can drift. Measured motivation: `fn task move`
committed the column change and then died on a `select ... from "project"."task_log_entries" ...
limit 1000` whose unclean return code read as "the move failed" (STAS-412/STAS-428 reached
Planning through that path).

The closed vocabulary and what each class means for the CALLER, not just the database:
- `relation-absent` — the statement targeted a relation that does not exist in the opened database
  (42P01 undefined_table, 3F000 invalid_schema_name, 42703 undefined_column). A post-commit read
  that lands here degraded the read; the committed mutation is unaffected.
- `permission-refused` — the role may not see the object (42501 insufficient_privilege; an RLS
  policy failure surfaces here or, when the policy merely filters, as zero rows — which is NOT
  this class, it is a green empty read owned by the RLS documentation lane).
- `connection-unavailable` — the database itself could not be reached or stayed up (SQLSTATE
  class 08*, 53300 too_many_connections, 57P01/57P02/57P03 admin shutdown/crash/terminating, and
  the driver's own ECONNREFUSED/ECONNRESET/ENOTFOUND/ETIMEDOUT codes).
- `unknown` — anything else. Never guess a class: an unclassified failure is reported as itself.

The record reads ONLY structural fields: the SQLSTATE (walked up the cause chain, because
Drizzle's `DrizzleQueryError` nests the driver error under `cause` where `code` lives), the
statement kind and table extracted from `error.query`, and nothing else. It never reads `params`,
never reads the error message as a payload, and never carries a connection string or any substring
of one — the extracted structural strings are additionally passed through the credential
redactors as defense-in-depth, so a statement that somehow embeds a DSN still cannot leave this
module. A test plants a DSN in the message and asserts the serialized record carries neither the
scheme, the password, nor the host.
*/

/** The closed failure vocabulary. See the FNXC block above for what each class means to a caller. */
export type StoreQueryFailureClass =
  | "relation-absent"
  | "permission-refused"
  | "connection-unavailable"
  | "unknown";

/** The classified record. Every field is structural; no field ever carries error prose or parameters. */
export interface StoreQueryFailureClassification {
  readonly class: StoreQueryFailureClass;
  readonly sqlState?: string;
  readonly table?: string;
  readonly statement?: string;
}

/*
Identifiers are matched after the quoting is removed, so one pattern covers `"project"."agents"`,
`"tasks"` and `project.agents` without quote-pairing backreferences. An earlier two-optional-group
form backtracked and returned `"s"` for `"tasks"` — a confidently wrong table name, which is exactly
the failure mode this attribution exists to remove. (Moved here from the engine's
`tool-store-errors.ts` in RUFU-1005 so the vocabulary has ONE author; the engine composes this.)
*/
const QUERY_TABLE = /\b(?:from|join|into|update)\s+([a-z_][a-z0-9_]*)(?:\.([a-z_][a-z0-9_]*))?/i;
const STATEMENT_KIND = /^\s*"?([a-z]+)\b/i;

/** SQLSTATEs whose relation-or-schema identity is the failure. */
const RELATION_ABSENT_STATES = new Set(["42P01", "3F000", "42703"]);
/** SQLSTATEs whose privilege is the failure. */
const PERMISSION_REFUSED_STATES = new Set(["42501"]);
/** Non-SQLSTATE driver codes that mean the database itself could not be reached. */
const CONNECTION_UNAVAILABLE_DRIVER_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
]);
/** Specific SQLSTATEs outside class 08* that mean the connection could not serve the statement. */
const CONNECTION_UNAVAILABLE_STATES = new Set(["53300", "57P01", "57P02", "57P03"]);

/** The same depth bound `isPostgresUniqueError` walks: Drizzle nests one driver frame deep. */
const MAX_CAUSE_DEPTH = 5;

/**
 * Classify a store query failure into the closed vocabulary without ever repeating its content.
 *
 * Reads only: the cause chain's `code` (the SQLSTATE or driver code), and the top-level
 * `query` string's structural shape (statement kind + table). `params` and the message are never
 * read as payload; the two extracted strings additionally pass through the credential redactors,
 * so even a malformed statement cannot carry a connection string out of this module.
 */
export function classifyStoreQueryFailure(error: unknown): StoreQueryFailureClassification {
  let sqlState: string | undefined;
  let current: unknown = error;
  for (let depth = 0; current && depth < MAX_CAUSE_DEPTH; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      sqlState = code;
      break;
    }
    current = (current as { cause?: unknown }).cause;
  }

  const query = (error as { query?: unknown } | null)?.query;
  let statement: string | undefined;
  let table: string | undefined;
  if (typeof query === "string") {
    const kind = STATEMENT_KIND.exec(query)?.[1]?.toLowerCase();
    const match = QUERY_TABLE.exec(query.replaceAll(`"`, ""));
    // A qualified `schema.table` names the table in group 2; a bare name is group 1.
    statement = kind ? redactStructuralFragment(kind) : undefined;
    table = (match?.[2] ?? match?.[1]) ? redactStructuralFragment(match[2] ?? match[1]!) : undefined;
  }

  return {
    class: classifyCode(sqlState),
    ...(sqlState ? { sqlState } : {}),
    ...(table ? { table } : {}),
    ...(statement ? { statement } : {}),
  };
}

function classifyCode(sqlState: string | undefined): StoreQueryFailureClass {
  if (!sqlState) return "unknown";
  if (RELATION_ABSENT_STATES.has(sqlState)) return "relation-absent";
  if (PERMISSION_REFUSED_STATES.has(sqlState)) return "permission-refused";
  if (CONNECTION_UNAVAILABLE_DRIVER_CODES.has(sqlState)) return "connection-unavailable";
  if (CONNECTION_UNAVAILABLE_STATES.has(sqlState)) return "connection-unavailable";
  if (sqlState.startsWith("08")) return "connection-unavailable";
  return "unknown";
}

/*
FNXC:PostCommitReadHonesty 2026-12-18-04:55 (RUFU-1005):
Defense-in-depth redaction for the two structural strings. A statement kind is a single lowercase
word and a table an identifier, so in practice these are no-ops — but the classifier's contract is
that NOTHING it returns can carry a connection string, and the credential redactors are the one
path any text may travel. Applied here so no future caller of this record has to re-remember it.
*/
function redactStructuralFragment(value: string): string {
  // credential-redact is a pure module with no store dependency, so this stays cycle-free.
  return redactCredentialsFromMessage(redactConnectionString(value));
}