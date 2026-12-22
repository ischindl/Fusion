/**
 * Async Drizzle task-persistence helpers (U12).
 *
 * FNXC:TaskStorePersistence 2026-06-24-13:00:
 * Async equivalents of the sync SQLite persistence call sites in store.ts.
 * These helpers target the PostgreSQL `project.tasks` table via Drizzle and
 * preserve the three load-bearing persistence invariants the migration must
 * not regress:
 *
 *   VAL-DATA-005 — Soft-delete visibility: every live reader filters
 *     `deleted_at IS NULL`. Soft-deleted tasks do not appear in active lists,
 *     kanban, or counts. Forensic reads (includeDeleted) still surface them.
 *   VAL-DATA-006 — Forensic reads surface soft-deleted rows when explicitly
 *     requested (includeDeleted: true).
 *   VAL-DATA-009 — Create-class inserts are non-destructive: create paths use
 *     a plain INSERT so PostgreSQL raises a primary-key violation on duplicate
 *     IDs instead of silently rewriting the existing row (the upsert path is
 *     update-only and must never be used for create).
 *
 * SQLite → PostgreSQL JSON note (VAL-SCHEMA-004):
 *   In SQLite the JSON columns were TEXT with `toJson()`/`fromJson()`. In
 *   PostgreSQL they are `jsonb`, so Drizzle returns them already-parsed as JS
 *   values. On write, pass the JS value directly (Drizzle serializes it).
 *
 * Transition context (see library/satellite-store-migration-pattern.md):
 *   `getDatabase()` still returns the sync `Database` until U15 flips it. The
 *   TaskStore facade keeps its sync persistence path (the gate depends on it).
 *   These helpers are the async target the migrating stores (U13/U14) and the
 *   PostgreSQL integration tests consume. They program against the stable
 *   `AsyncDataLayer` interface (U4), not the underlying driver.
 */
import { and, Column, desc, eq, gt, inArray, is, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import * as schema from "../../postgres/schema/index.js";
import type { AsyncDataLayer, DbTransaction } from "../../postgres/data-layer.js";
import { isPostgresUniqueError } from "../../db/postgres-errors.js";
import { taskProjectScope } from "../../postgres/data-layer.js";
/* FNXC:TaskListReadProjectScope 2026-11-07-05:20 (RUFU-871 slice 2): the LIST reads in this
 * file take their project operand from the watched accessor, never from the plain no-op
 * helper, so an unbound shared-PostgreSQL layer is visible in the audit store. */
import { noteTaskListProjectScope, taskListProjectScope } from "../../postgres/task-list-read-scope.js";
import { resolveBoardFeedProjection } from "../../postgres/board-feed.js";
import {
  taskAttentionOrderCursorPredicate,
  taskAttentionOrderBy,
  taskIntakeDisplayCursorPredicate,
  taskIntakeDisplayOrderBy,
  taskQueueOrderBy,
  taskQueueOrderCursorPredicate,
  type TaskAttentionPageKey,
  type TaskQueuePageKey,
} from "../task-queue-order-ops.js";
import {
  TASK_COLUMN_DESCRIPTORS,
  TASK_JSONB_COLUMNS,
  type TaskPersistSerializationContext,
} from "../persistence.js";
/* FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615): see `updateTaskColumns` for the invariant. */
import { withTaskLogProjections } from "../task-log-projections.js";

/**
 *FNXC:TaskStorePersistence 2026-06-24-13:05:
 * The async-persistence live-reader filter. Every live reader applies this so
 * soft-deleted rows (deleted_at IS NOT NULL) are hidden (VAL-DATA-005).
 * Forensic readers omit this filter (VAL-DATA-006).
 */
export const ACTIVE_TASK_FILTER: SQL = isNull(schema.project.tasks.deletedAt);

/**
 * FNXC:ListReadSearchVectorOmission 2026-10-09-20:07:
 * Task-table columns that no row consumer can read, so they are omitted from EVERY
 * live-list projection rather than only from the slim one.
 *
 * `search_vector` is a `tsvector GENERATED ALWAYS AS (...) STORED` column. It is a
 * search *predicate* target and a `ts_rank` input (see `liveSearchPredicate` /
 * `searchTasksTsvector`), never a value: no `pgRowToTaskRow`, `rowToTask`, or
 * store-list consumer reads it, and it is not a field of `Task`. Measured on a live
 * 24-project / 2 417-card board it is 12.49 MB of 73.6 MB — 17.0% of every live row's
 * bytes, 5.0 KiB per card — and `readLiveTaskRows`' full-row branch was a bare
 * `.select()` (= `SELECT *`), so every board list shipped all of it to Node for a
 * value nothing could address. `log` (42.7%) stays: `stalledReview`, `inReviewStall*`
 * and `timedExecutionMs` are derived from it in `listTasksImpl`.
 *
 * Omitting a column here is only safe because nothing projects it back; the row-level
 * column-parity test in `__tests__/postgres/list-read-projection-parity.pg.test.ts` is
 * what proves a new entry to this set cannot change the `Task` a caller receives.
 */
const LIST_READ_OMITTED_COLUMNS: ReadonlySet<string> = new Set(["searchVector"]);

/**
 * FNXC:ListReadSearchVectorOmission 2026-10-09-20:07:
 * The full-row live-list column set: every column except the never-addressed ones.
 * Used where `log` must still be fetched (deriving consumers), replacing the bare
 * `.select()` that used to mean `SELECT *`.
 *
 * FNXC:TaskLogProjections 2026-10-10-21:28 (RUFU-615): exported (with the slim projection below) because
 * this task's acceptance contract is stated about the SQL — "the executed SELECT for the
 * `derive:true + excludeLog:true` shape does not reference the `log` column". Asserting a test-local copy
 * of the projection would prove nothing about what the reader actually sends, so the objects themselves
 * are the observable surface. Nothing outside tests imports them.
 */
export const TASK_READ_PROJECTION: Record<string, PgColumn> = Object.fromEntries(
  Object.entries(schema.project.tasks)
    .filter(([, value]) => is(value, Column))
    .filter(([key]) => !LIST_READ_OMITTED_COLUMNS.has(key))
    .map(([key, value]) => [key, value as PgColumn]),
);

/**
 * FNXC:TaskStoreReads 2026-06-26-11:45:
 * Projection of every task-table column EXCEPT `log` (and the columns in
 * LIST_READ_OMITTED_COLUMNS), built from Drizzle
 * Column objects. This is the slim-read column set for `readLiveTaskRows`
 * (excludeLog mode), which drops the heavy `log` jsonb payload (~99% of row
 * bytes on busy boards) so board-list hydration stays bounded.
 *
 * WHY Column objects, not Object.keys(): a Drizzle table object's enumerable
 * own-keys are the camelCase TypeScript property names (e.g. `lineageId`), but
 * the underlying PostgreSQL columns are snake_case (e.g. `lineage_id`). Earlier
 * code built a raw `SELECT` via `sql.identifier(Object.keys(...))`, which
 * quotes the camelCase key verbatim and produces invalid SQL like
 * `SELECT "lineageId"` against a `lineage_id` column. Iterating the Column
 * objects and passing them to Drizzle's `.select({...})` lets Drizzle emit the
 * correct quoted snake_case identifiers (and skip non-column own-properties
 * such as `enableRLS`). The returned rows are keyed by the TS property name, so
 * `pgRowToTaskRow` / `rowToTask` continue to read `row.column`,
 * `row.deletedAt`, etc. unchanged.
 *
 * Computed once at module load (the schema is static); `log` is restored to
 * `[]` by `pgRowToTaskRow` / `rowToTask` when a single task is fetched in full.
 */
export const TASK_SLIM_PROJECTION: Record<string, PgColumn> = Object.fromEntries(
  Object.entries(schema.project.tasks)
    .filter(([, value]) => is(value, Column))
    .filter(([key]) => key !== "log")
    .filter(([key]) => !LIST_READ_OMITTED_COLUMNS.has(key))
    .map(([key, value]) => [key, value as PgColumn]),
);

/*
FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627):
A list-read consumer may now DECLARE the wide fields it reads, so the SELECT stops carrying the ones
it throws away. The union is closed on purpose: an open `string[]` would let a typo become a silent
column drop, and the whole value of the mechanism is that the set of droppable columns is enumerable
and reviewable in one place.

The membership of each member is stated with the schema, not invented:
- `log` (jsonb, ~42.7% of live row bytes measured live), `description` / `summary` (text), `steps`,
  `attachments`, `workflowStepResults` (jsonb) are each ONE column of that name.
- `source` is a FAMILY, not a column. Design Decision 7 named it, and the `tasks` table has no
  `source` column, so it means every `source*` column plus `sourceMetadata` — including the six
  `sourceIssue*` columns, because `rowToTask` assembles them into the single `Task.sourceIssue`
  object (dropping one of the six silently degrades that object to undefined, so they are
  declared together or not at all). `sourceMetadata` also feeds `Task.branchContext`.
- `effectiveNodeSource` is deliberately NOT in the family: it is a narrow text column that names a
  workflow node, not provenance of the card, and keeping it always-selected makes a declared read
  cheaper to reason about than a family that also costs a node resolution.
- Design Decision 7 also listed `acceptanceCriteria`. There is NO such column on `tasks` — it
  exists only on the archive/other tables (`project.ts` task_archive rows), so a `Task` field by
  that name is never sourced from a live list row. Naming it here would promise a projection that
  cannot exist, so it is omitted, with this sentence as the evidence.

FNXC:ListReadFieldDeclaration 2026-11-04-19:43 (RUFU-883):
`comments` was the last heavy payload the union could not drop, and the one the reader census proved
load-bearing for memory rather than for bytes-per-page. Measured offline from a 10.35 GiB production
snapshot (41.6 M nodes): 394 503 live copies of ONE steering sentence, held as `text` on 394 503
comment records inside 37 616 arrays, hanging off 18 801 `comments` + 18 751 `steeringComments`
properties of hydrated Task rows — against a board of 2 766 live cards of which 836 carry any comment
at all. That is ~22 living hydrations of every commented card, and the reader turned out to be the 5 s
metrics sampler, which reads exactly one column (`column`) and discards the rest. Before this member
existed it could not declare that: `comments` and `steeringComments` were unnameable, so they stayed
in EVERY projection including `fields: []`. RUFU-756 (`log`), RUFU-615 (`search_vector`) and RUFU-495
(PROMPT.md re-parse) had each removed one payload from the same hot read; this is the third and last.

One member owns BOTH columns on purpose, against the one-column-per-member pattern of `log`/`steps`:
`rowToTask` deliberately does NOT merge `steeringComments` into `comments` (a steering write also
appends to `comments`, and merging re-duplicated every record on each read-write cycle — see the note
in `serialization.ts`). A reader that gets one of the pair therefore sees a `Task` whose comment view
is complete only because the other is absent, which is a shape no mapper documents. Splitting them
would advertise a declaration whose result the mapper cannot honour, so they are declared together or
not at all, exactly as the six `sourceIssue*` columns above are.

ADDING THIS MEMBER RE-AUDITED EVERY EXISTING DECLARED CALL SITE, and that is a rule every future member
must obey: a new declarable column silently leaves EVERY declared read, not just the one being
converted, because "declared" means "the row minus everything undeclared". The four production declared
read sites were re-read for comment access and all four are clean: `engine/src/triage.ts:3202` and
`:6368` (duplicate-candidate discovery — reads `id`, `title`, `description`, `column`, `createdAt`, and
`resolveTerminalColumnsForTasks`, whose body reads column identity only), and
`engine/src/scheduling/auto-claim-snapshot.ts:237` and `:335` (a file with zero `.comments` or
`.steeringComments` reads at all). `triage.ts` does read `.comments` twice, at `:4152` and `:6970`, and
both are single-task `getTask` reads (`:3370`) or a prompt builder fed by one (`buildSpecificationPrompt`),
so neither travels on a declared list row. A future member added here owes the same sweep.

Every column NOT named by any member stays in every projection, declared or not: identity, lane,
status, timestamps, `queueBoost`, `nextRecoveryAt`, `dependencies`, `timing_total_ms`, `log_recent`
and the rest are narrow, and the derived board signals plus every engine sweep read them. A
declared read is therefore always a strict SUBSET of today's row, never a different row.
*/
export type TaskListReadField =
  | "log"
  | "description"
  | "summary"
  | "comments"
  | "steps"
  | "attachments"
  | "workflowStepResults"
  | "source";

/** The task-table columns each declared field owns. See the FNXC block above. */
export const TASK_LIST_READ_FIELD_COLUMNS: Record<TaskListReadField, readonly string[]> = {
  log: ["log"],
  description: ["description"],
  summary: ["summary"],
  steps: ["steps"],
  attachments: ["attachments"],
  workflowStepResults: ["workflowStepResults"],
  // See the RUFU-883 block above: the pair is one member because the mapper treats the comment view
  // as one field, so a declaration that named only half of it would describe an unreadable shape.
  comments: ["comments", "steeringComments"],
  source: [
    "sourceType",
    "sourceAgentId",
    "sourceRunId",
    "sourceSessionId",
    "sourceMessageId",
    "sourceParentTaskId",
    "sourceMetadata",
    "sourceIssueProvider",
    "sourceIssueRepository",
    "sourceIssueExternalIssueId",
    "sourceIssueNumber",
    "sourceIssueUrl",
    "sourceIssueClosedAt",
  ],
};

/** Every column a declaration is allowed to drop. Anything else is always selected. */
const LIST_READ_DECLARABLE_COLUMNS: ReadonlySet<string> = new Set(
  Object.values(TASK_LIST_READ_FIELD_COLUMNS).flat(),
);

/**
 * Canonical spelling of a declared field set: deduped, sorted, comma-joined; `wide` when absent.
 *
 * FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627): exported because the read-shape key in
 * `task-store/reads.ts` uses THIS function, so the projection cache and the coalescing/memo key
 * cannot spell the same declaration two ways — the same one-helper rule that keeps the memo and the
 * in-flight map from drifting. `[]` is distinct from absent: it declares "none of the wide fields",
 * which is a narrower row than today's, and must never be served one.
 */
export function normalizeTaskListReadFields(fields?: readonly TaskListReadField[]): string {
  if (fields === undefined) return "wide";
  const names = [...new Set(fields)].sort();
  return names.length === 0 ? "none" : names.join(",");
}

/*
FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627):
Projections are derived from the STATIC schema and never mutated, so the resolved shapes are cached
at module scope — bounded by 2 log-modes x the subsets of a seven-member union, and keyed by the
canonical spelling above. This is not a read cache: it holds no rows and no mutable state, only
Column references.
*/
const LIST_READ_PROJECTION_CACHE = new Map<string, Record<string, PgColumn>>();

/**
 * The column set a live list read sends, for one option bag.
 *
 * Exported for the same reason `TASK_READ_PROJECTION` / `TASK_SLIM_PROJECTION` are (RUFU-615): the
 * acceptance claim is about the EXECUTED SELECT, and a test that rebuilds the projection locally
 * proves nothing about what the reader sends. Exporting the function the reader itself calls makes
 * the SQL text a real observable.
 *
 * `fields` absent returns the pre-existing objects IDENTICALLY (same reference), so every caller
 * that does not declare fields is byte-for-byte on today's shape.
 */
export function resolveLiveTaskRowProjection(
  options?: ReadLiveTaskRowsOptions,
): Record<string, PgColumn> {
  const fields = options?.fields;
  if (fields === undefined) {
    return options?.excludeLog ? TASK_SLIM_PROJECTION : TASK_READ_PROJECTION;
  }
  const excludeLog = options?.excludeLog === true;
  const key = `${excludeLog ? "nolog" : "log"}:${normalizeTaskListReadFields(fields)}`;
  const cached = LIST_READ_PROJECTION_CACHE.get(key);
  if (cached) return cached;
  const declared = new Set<string>();
  for (const field of fields) {
    // An unrecognised member selects nothing (the columns stay dropped), which is the safe
    // direction: a typo can lose a field a consumer will notice, never invent a column.
    for (const column of TASK_LIST_READ_FIELD_COLUMNS[field as TaskListReadField] ?? []) {
      declared.add(column);
    }
  }
  const projection = Object.fromEntries(
    Object.entries(TASK_READ_PROJECTION).filter(([column]) => {
      if (!LIST_READ_DECLARABLE_COLUMNS.has(column)) return true;
      if (!declared.has(column)) return false;
      // `excludeLog` still wins over a declaration that names `log`: the projection gate is what
      // decided the transfer, and a caller may not buy back the column with a flag that means
      // "declared read-set".
      return !(excludeLog && column === "log");
    }),
  );
  LIST_READ_PROJECTION_CACHE.set(key, projection);
  return projection;
}

/**
 * FNXC:TaskStorePersistence 2026-06-24-13:07:
 * The task-table columns that are `jsonb` in PostgreSQL (VAL-SCHEMA-004). In
 * SQLite these were TEXT with `toJson()`/`toJsonNullable()`. The shared column
 * descriptors serialize these to JSON *strings* (the SQLite binding shape), but
 * a PostgreSQL jsonb column expects a JS value so Drizzle can bind it as jsonb.
 * `buildTaskInsertValues` parses the descriptor-produced JSON strings for these
 * columns back into JS values so the round-trip through jsonb preserves shape.
 */
/**
 * Build a Drizzle `values` object for a task from the shared column
 * descriptors. This is the async equivalent of `getTaskPersistValues()` —
 * instead of producing positional SQL placeholders, it produces a column-keyed
 * object suitable for `db.insert(tasks).values(...)`.
 *
 * The descriptor serialization functions are reused verbatim from the sync
 * path so the persisted shape is identical across backends. For jsonb columns,
 * the descriptor-produced JSON string is parsed back into a JS value so Drizzle
 * binds it as jsonb (not a double-encoded text string).
 */
export function buildTaskInsertValues(
  taskRecord: Record<string, unknown>,
  context: TaskPersistSerializationContext,
  projectId?: string,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const descriptor of TASK_COLUMN_DESCRIPTORS) {
    // The descriptors are written against the Task type; they only read fields,
    // so a loose record is safe here.
    let value = descriptor.serialize(taskRecord as never, context);
    if (TASK_JSONB_COLUMNS.has(descriptor.column) && typeof value === "string") {
      // PostgreSQL jsonb: parse the descriptor's JSON string back to a JS value
      // so Drizzle binds it as jsonb (round-trip shape parity, VAL-SCHEMA-004).
      // "[]" (the toJson empty-array sentinel) maps to an empty array; "" maps
      // to null (absent optional column).
      value = value === "" ? null : JSON.parse(value);
    }
    values[descriptor.column] = value;
  }
  // FNXC:MultiProjectIsolation 2026-07-10:
  // Stamp the per-project partition key so every task row is attributed to the
  // project whose store wrote it. The task-store descriptors don't include
  // project_id (it isn't a Task field), so it is set here from the bound layer
  // projectId. When undefined (single-project store / SQLite path), the column
  // stays NULL and the scope filter is a no-op — behavior-preserving.
  if (projectId !== undefined) {
    values.projectId = projectId;
  }
  return values;
}

/**
 * Named refusal for writing a task id whose DB-wide claim belongs to a different project.
 *
 * @see claimTaskIdInTransaction
 */
export const TASK_ID_CLAIM_OWNED_BY_ANOTHER_PROJECT = "task-id-claim-owned-by-another-project";

/** Raised when a project tries to write a task id that another project already owns. */
export class TaskIdClaimOwnershipError extends Error {
  readonly code = TASK_ID_CLAIM_OWNED_BY_ANOTHER_PROJECT;
  readonly taskId: string;
  readonly owningProjectId: string | null;
  readonly requestingProjectId: string;
  constructor(taskId: string, owningProjectId: string | null, requestingProjectId: string) {
    super(
      `${TASK_ID_CLAIM_OWNED_BY_ANOTHER_PROJECT}: task id "${taskId}" is claimed by project "${owningProjectId ?? "<unclaimed>"}" and cannot be written by project "${requestingProjectId}"`,
    );
    this.name = "TaskIdClaimOwnershipError";
    this.taskId = taskId;
    this.owningProjectId = owningProjectId;
    this.requestingProjectId = requestingProjectId;
  }
}

/**
 * A bare task id resolved to live rows in more than one project partition, with nothing to choose between
 * them. Named so an address surface can refuse honestly instead of returning an arbitrary card.
 *
 * @see readTaskRow
 */
export const TASK_ID_ADDRESS_AMBIGUOUS_ACROSS_PROJECTS = "task-id-ambiguous-across-projects";

/*
FNXC:TaskIdGlobalUniqueness 2026-11-08-10:47 (RUFU-320):
The reported symptom was not the duplicate itself but the SILENT PICK: `fn task show RUFU-003` opened one
of two live cards because the read that spans partitions returned `rows[0]`. New duplicates cannot be
written (the DB-wide id claim refuses them) but migration 0096 deliberately never renumbers the ones that
already exist, so an unpartitioned read still has an answer to give, and the honest answer is a refusal
that names every holder. A store bound to a project never sees this: row-level security and the explicit
partition filter leave exactly one candidate.
*/
export class TaskIdAddressAmbiguousError extends Error {
  readonly code = TASK_ID_ADDRESS_AMBIGUOUS_ACROSS_PROJECTS;
  readonly taskId: string;
  readonly projectIds: string[];
  constructor(taskId: string, projectIds: string[]) {
    super(
      `${TASK_ID_ADDRESS_AMBIGUOUS_ACROSS_PROJECTS}: task id "${taskId}" exists in ${projectIds.length} projects `
      + `(${projectIds.join(", ")}); name the project instead of resolving the bare id`,
    );
    this.name = "TaskIdAddressAmbiguousError";
    this.taskId = taskId;
    this.projectIds = projectIds;
  }
}

/**
 * The partition the SESSION will stamp, read the same way `fusion_assign_project_id` reads it. Returns
 * `""` when the session names no partition (admin/replica connections), which means "nothing to claim".
 */
async function readSessionOwnershipPartition(
  handle: AsyncDataLayer["db"] | DbTransaction,
): Promise<string> {
  const rows = await handle.execute(sql.raw(
    "SELECT coalesce(nullif(current_setting('fusion.project_id', true), ''), '') AS partition",
  )) as unknown as Array<{ partition: string }>;
  return rows[0]?.partition?.trim() ?? "";
}

/**
 * Claim a task-id string for a project partition, in the caller's transaction.
 *
 * FNXC:TaskIdGlobalUniqueness 2026-11-08-09:19 (RUFU-320):
 * `project.tasks` is keyed `(project_id, id)`, so the row table alone cannot stop two projects from
 * holding `RUFU-003` at once — the reported state behind `fn task show RUFU-003` opening the wrong
 * card. `central.global_task_id_claim` is keyed on the id string alone, so the first writer of a
 * string wins DB-wide and a second project's write fails with a NAMED reason instead of silently
 * creating a second card under the same address.
 *
 * Rules this seam owns:
 *  - the claim is written in the SAME transaction as the task row, so a rolled-back create leaves no
 *    half-consumed id behind;
 *  - a re-claim by the OWNING project is a legal no-op (archive/restore, soft-deleted id reuse,
 *    tombstone resurrection);
 *  - a claim by a different project never overwrites: it raises, and the number itself is never
 *    taken from its owner. Skipping past claimed numbers is the allocator's job (`async-allocator.ts`),
 *    so an ordinary create never reaches this refusal at all.
 *
 * @param handle The transaction (or layer db) that writes the task row.
 * @param projectId The writing partition as JavaScript knows it. When absent, the claim falls back to
 *   the session's own `fusion.project_id`, which is the value the `fusion_assign_project_id` trigger
 *   stamps onto the row; only a session that names NO partition at all writes unclaimed.
 * @param taskId The id string being written.
 */
export async function claimTaskIdInTransaction(
  handle: AsyncDataLayer["db"] | DbTransaction,
  projectId: string | undefined,
  taskId: string | null | undefined,
): Promise<void> {
  const id = taskId?.trim();
  if (!id) return;
  /*
  FNXC:TaskIdGlobalUniqueness 2026-11-08-10:39 (RUFU-320):
  The owner must be the partition the ROW will actually land in. A caller that leaves `projectId` unset
  (a mid-flight unbind, or a store whose layer carries no id) still writes into the session's partition,
  because `fusion_assign_project_id` rewrites a NULL project_id from the GUC. Claiming the
  `__legacy_unscoped__` sentinel for such a write would accuse a project of stealing its own id, so the
  session is asked instead. A session with no GUC at all (admin/replica mode) owns nothing it can prove,
  and its rows stay unclaimed exactly like rows that predate this table.
  */
  const owner = projectId?.trim() || (await readSessionOwnershipPartition(handle));
  if (!owner) return;
  const inserted = await handle
    .insert(schema.central.globalTaskIdClaim)
    .values({ taskId: id, projectId: owner, createdAt: new Date().toISOString() })
    .onConflictDoNothing({ target: schema.central.globalTaskIdClaim.taskId })
    .returning({ taskId: schema.central.globalTaskIdClaim.taskId });
  if (inserted.length > 0) return;
  const rows = await handle
    .select({ projectId: schema.central.globalTaskIdClaim.projectId })
    .from(schema.central.globalTaskIdClaim)
    .where(eq(schema.central.globalTaskIdClaim.taskId, id))
    .limit(1);
  const existingOwner = rows[0]?.projectId ?? null;
  if (existingOwner === owner) return;
  throw new TaskIdClaimOwnershipError(id, existingOwner, owner);
}

/**
 * FNXC:TaskStorePersistence 2026-06-24-13:10:
 * Non-destructive task insert (VAL-DATA-009). Create-class operations MUST use
 * this, not the upsert. A plain `INSERT` against a primary-key column raises a
 * `unique_violation` (PostgreSQL error code 23505) on a duplicate id instead of
 * silently overwriting the existing row. Callers catch that error and surface
 * "Task ID already exists".
 *
 * @param layer The async data layer.
 * @param taskRecord A record carrying the Task fields to persist.
 * @param context Serialization context (lineageId).
 */
export async function insertTaskRow(
  layer: AsyncDataLayer,
  taskRecord: Record<string, unknown>,
  context: TaskPersistSerializationContext,
): Promise<void> {
  const values = buildTaskInsertValues(taskRecord, context, layer.projectId);
  /*
  FNXC:TaskIdGlobalUniqueness 2026-11-08-09:19 (RUFU-320):
  Row and claim commit or roll back together — one transaction, claim first, so a create that fails
  on either write consumes nothing. The claim is taken BEFORE the row insert so a foreign-owned id
  surfaces the named claim refusal rather than the row table's `(project_id, id)` unique violation,
  which cannot see the other project's copy at all.
  */
  await layer.transactionImmediate(async (tx) => {
    await claimTaskIdInTransaction(tx, layer.projectId, typeof values.id === "string" ? values.id : null);
    await tx.insert(schema.project.tasks).values(values as never);
  });
}

/**
 * Non-destructive task insert inside a shared transaction handle. Use this when
 * the create must commit/rollback atomically with sibling writes (e.g. an audit
 * row or a mergeQueue insert in the same transaction).
 */
export async function insertTaskRowInTransaction(
  tx: DbTransaction,
  taskRecord: Record<string, unknown>,
  context: TaskPersistSerializationContext,
  projectId?: string,
): Promise<void> {
  const values = buildTaskInsertValues(taskRecord, context, projectId);
  // FNXC:TaskIdGlobalUniqueness 2026-11-08-09:19 (RUFU-320): claim in the caller's transaction, see insertTaskRow.
  await claimTaskIdInTransaction(tx, projectId, typeof values.id === "string" ? values.id : null);
  await tx.insert(schema.project.tasks).values(values as never);
}

/**
 * FNXC:TaskStorePersistence 2026-06-24-13:15:
 * Soft-delete a task (the deleteTask path). Sets `deleted_at`, moves the column
 * to 'archived', and stamps `updated_at`. This is non-destructive: the row is
 * retained for forensic reads and the task ID stays reserved (VAL-DATA-008 —
 * soft-deleted IDs are never reassigned because the allocator reconciliation
 * scans soft-deleted rows when bumping sequences).
 *
 * @param layer The async data layer.
 * @param id The task id to soft-delete.
 * @param deletedAt The deletion timestamp (ISO-8601).
 * @param allowResurrection Whether the task may be resurrected (1/0).
 */
export async function softDeleteTaskRow(
  layer: AsyncDataLayer,
  id: string,
  deletedAt: string,
  allowResurrection = false,
): Promise<void> {
  await layer.db
    .update(schema.project.tasks)
    .set({
      /*
      FNXC:TaskArchiveRemoval 2026-09-04-18:25 DELIBERATE-LITERAL:
      Soft deletion persists the historical `archived` sentinel together with `deletedAt`; it is
      not a workflow move. Task workflows expose no archive role, and forensic readers depend on
      this stable sentinel.
      */
      column: "archived",
      deletedAt,
      allowResurrection: allowResurrection ? 1 : 0,
      updatedAt: deletedAt,
    })
    .where(and(
      eq(schema.project.tasks.projectId, layer.projectId?.trim() || "__legacy_unscoped__"),
      eq(schema.project.tasks.id, id),
    ));
}

/**
 * FNXC:TaskStateReconciliation 2026-07-29-16:10:
 * Resolve only the active wedge episode the caller observed. The PostgreSQL predicate is the cross-process compare-and-set authority, so an update waiting behind a replacement episode rechecks the durable row and cannot clear the replacement.
 */
export async function resolveActiveTaskWedgeEpisodeRow(
  layer: AsyncDataLayer,
  id: string,
  episodeId: string,
  transitionedAt: string,
): Promise<Record<string, unknown> | undefined> {
  const rows = await layer.db
    .update(schema.project.tasks)
    .set({
      /*
      FNXC:WedgeNotification 2026-07-30-12:00:
      `${transitionedAt}::text` — the CAST is load-bearing, not decoration.

      PostgreSQL cannot infer the type of a bare bind parameter used as a `jsonb_build_object` value:
      the function is variadic `"any"`, so there is no signature to resolve $1 against and the planner
      rejects the statement outright with `42P18: could not determine data type of parameter $1`.
      That is a PARSE-time failure, so it fires on every call rather than on unusual data — wedge
      notifications could never be resolved in PostgreSQL mode at all.

      Surfaced by `store-wedge-resolution.pg.test.ts`, which has been failing on main; the failure is
      the product query, not the test.
      */
      wedgeNotification: sql`(${schema.project.tasks.wedgeNotification}::jsonb || jsonb_build_object('status', 'resolved', 'transitionedAt', ${transitionedAt}::text))::text`,
      updatedAt: transitionedAt,
    })
    .where(and(
      taskProjectScope(layer),
      eq(schema.project.tasks.id, id),
      isNull(schema.project.tasks.deletedAt),
      sql`${schema.project.tasks.wedgeNotification}::jsonb ->> 'episodeId' = ${episodeId}`,
      sql`${schema.project.tasks.wedgeNotification}::jsonb ->> 'status' = 'active'`,
    ))
    .returning();
  return rows[0] as Record<string, unknown> | undefined;
}

/**
 * FNXC:TaskStoreArchiveLineage 2026-06-24-15:00:
 * Soft-delete a task INSIDE a shared transaction handle. This is the
 * transaction-aware variant of {@link softDeleteTaskRow} for composite
 * migration/deletion operations such as `restoreTaskFromArchive`
 * that must commit the soft-delete atomically with sibling writes.
 *
 * HAZARD FIX (runtime-workflow-async): the previous composite functions
 * called `softDeleteTaskRow(layer, ...)` inside a `layer.transactionImmediate`
 * block, but that helper used `layer.db` (the runtime connection) — the
 * UPDATE ran OUTSIDE the transaction, so a later rollback left the
 * soft-delete persisted while reverting its siblings. This variant takes
 * the `tx` handle so the UPDATE participates in the surrounding transaction
 * (VAL-DATA-002/003 — atomic commit/rollback).
 *
 * @param tx The transaction handle (from layer.transactionImmediate).
 * @param id The task id to soft-delete.
 * @param deletedAt The deletion timestamp (ISO-8601).
 * @param allowResurrection Whether the task may be resurrected (1/0).
 * @param firstTransitionOnly Require `deleted_at IS NULL` and report whether this
 *   transaction won the first-transition claim. Archive callers retain their
 *   established unconditional soft-delete behavior.
 */
export async function softDeleteTaskRowInTransaction(
  tx: DbTransaction,
  id: string,
  deletedAt: string,
  allowResurrection = false,
  projectId?: string,
  firstTransitionOnly = false,
): Promise<boolean> {
  /*
  FNXC:ArchiveProjectIsolation 2026-07-14-16:20:
  Transactional archive/delete helpers receive the owning project explicitly because task IDs repeat across projects. The composite predicate is required for atomicity to protect the intended row instead of whichever same-ID row PostgreSQL returns first.
  */
  const predicates = [
    eq(schema.project.tasks.projectId, projectId?.trim() || "__legacy_unscoped__"),
    eq(schema.project.tasks.id, id),
  ];
  /*
  FNXC:LifecycleOutbox 2026-08-01-11:01:
  Delete alone needs a first-transition claim for its durable side effects. Keep
  archive's existing unconditional mutation separate: applying the claim to it
  would let an archive snapshot commit after a concurrent delete won the row.
  */
  if (firstTransitionOnly) predicates.push(isNull(schema.project.tasks.deletedAt));
  const claimed = await tx
    .update(schema.project.tasks)
    .set({
      /*
      FNXC:TaskStorePersistence 2026-08-01-23:23 DELIBERATE-LITERAL — STATE MARKER:
      The transactional soft-delete path writes the same physical archive marker as the direct path.
      It must remain independent of workflow lanes so `(project_id, id)` deletion stays durable.
      */
      column: "archived",
      deletedAt,
      allowResurrection: allowResurrection ? 1 : 0,
      updatedAt: deletedAt,
    })
    .where(and(...predicates))
    .returning({ id: schema.project.tasks.id });
  return claimed.length === 1;
}

/**
 * Read a single task row by id. By default applies the soft-delete visibility
 * filter (VAL-DATA-005 — live readers hide deletedAt rows). Pass
 * `includeDeleted: true` for a forensic read that surfaces soft-deleted rows
 * (VAL-DATA-006).
 *
 * Returns the raw Drizzle row. JSON columns come back already-parsed (jsonb).
 */
export async function readTaskRow(
  layer: AsyncDataLayer,
  id: string,
  options?: { includeDeleted?: boolean },
): Promise<Record<string, unknown> | undefined> {
  const conditions = [eq(schema.project.tasks.id, id)];
  if (!options?.includeDeleted) {
    conditions.push(ACTIVE_TASK_FILTER);
  }
  // FNXC:MultiProjectIsolation 2026-07-10: scope the by-id read to the bound
  // project so one project's store can never resolve another project's task
  // (defence-in-depth; also protects the merger, which loads each merge-queue
  // entry's task via getTask -> readTaskRow and skips when not found).
  const projectScope = taskProjectScope(layer);
  if (projectScope) conditions.push(projectScope);
  const rows = await layer.db
    .select()
    .from(schema.project.tasks)
    .where(and(...conditions));
  /*
  FNXC:TaskIdGlobalUniqueness 2026-11-08-10:48 (RUFU-320):
  With a partition filter the key `(project_id, id)` admits at most one row, so more than one candidate
  means this read spanned projects -- and `rows[0]` would then be whichever copy the planner happened to
  return first. That arbitrary pick was the reported failure (`fn task show RUFU-003` opened the wrong
  card). Refuse by name instead; the caller either binds to a project or reconciles the duplicate.
  */
  if (!projectScope && rows.length > 1) {
    throw new TaskIdAddressAmbiguousError(
      id,
      rows.map((row) => String((row as { projectId?: unknown }).projectId ?? "<unscoped>")).sort(),
    );
  }
  return rows[0];
}

/**
 * One row of {@link readTaskPresenceRows}: the id plus its soft-delete marker.
 * `deletedAt === null` means the bound layer holds a LIVE row for this id; a non-null value means the
 * row exists but is a tombstone; an id the layer holds in no state is simply absent from the result.
 */
export interface TaskPresenceRow {
  id: string;
  deletedAt: string | null;
}

/*
FNXC:WakeDeltaPhantomIds 2026-11-05-07:18 (RUFU-455):
A heartbeat wake delta published `RUFU-454`/`RUFU-455` as `ready_todo` assignments owned by
`agent-5683bf15` while `fn_task_show` answered `Task RUFU-454 not found.` for both, and an operator
issued a routing command against a third id (`RUFU-456`) that this surface named. The invariant that
was missing is stated once, here at the read seam: a wake/ranking row is never dispatchable unless the
authoritative by-id predicate resolves it. That predicate is `getTaskImpl` -> `readTaskRow` ->
`TaskNotFoundError` — "no live, project-scoped row for this id exists" — and this function is its set
form, deliberately NOT a loop over `getTask`:
`getTaskImpl` hydrates the History side table, settings and merge-queue state per call
(RUFU-201/615/627/756 read-storm history), which a heartbeat cadence cannot pay.

The shape is load-bearing in three ways, and each one is why a plausible alternative was not used:
- ONE round trip over `id IN (...)`, never one per row.
- Deliberately WITHOUT `ACTIVE_TASK_FILTER`, unlike every other live reader here. Omitting it is what
  lets a caller tell "row is a tombstone" apart from "row never existed under this binding"; with the
  filter both collapse into one negative and the diagnosis is lost. Equivalence to the user-visible
  lookup is preserved because `getTask` refuses BOTH shapes — a tombstone is hidden by the filter and
  an absent id has no row — so returning `deletedAt` here adds a distinction the lookup never had to
  make, and cannot contradict it.
- No hydration, no `withTaskLock`, no derived fields: this answers existence, nothing else.
- Not a reuse of `resolveTaskIdPresence`/`TaskIdPresence` (`task-id-integrity.ts`), which looks like the
  ready-made answer and is the wrong predicate here. Its `rowExistsAnywhere` counts the warm and cold
  ARCHIVE tables, and an archived card is exactly as unresolvable to `fn_task_show` as a phantom — so
  that predicate would keep publishing assignments for archived cards and defeat the guard it was asked
  to supply. It also spans more tables per call, which is the read cost this seam exists to avoid.
  `TaskIdPresence` answers "may this id ever be reused?"; this answers "is this id on the board now?".

Scope honesty, which the audit row surfaces as `storeBound`: the predicate reuses `taskProjectScope`,
so an id held only under another `project_id` is reported absent. On an UNBOUND layer
`taskProjectScope` no-ops and this read spans projects, exactly as the list read it validates does —
so this function can never disagree with that read about scope. Task IDs collide across projects
(RUFU-380 measured `RUFU-010` live in two projects at once), so the binding is the only thing that
distinguishes "phantom" from "someone else's card", and it is reported rather than assumed.
*/
export async function readTaskPresenceRows(
  layer: AsyncDataLayer,
  ids: string[],
): Promise<TaskPresenceRow[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const conditions = [inArray(schema.project.tasks.id, unique), taskProjectScope(layer)];
  const rows = await layer.db
    .select({ id: schema.project.tasks.id, deletedAt: schema.project.tasks.deletedAt })
    .from(schema.project.tasks)
    .where(and(...conditions));
  // `deleted_at` is a text column, so no Date coercion is needed here.
  return rows.map((row) => ({ id: row.id, deletedAt: row.deletedAt ?? null }));
}

/**
 * FNXC:TaskStoreArchiveLineage 2026-06-24-15:05:
 * Read a single task row by id INSIDE a shared transaction handle. This is
 * the transaction-aware variant of {@link readTaskRow} for composite
 * migration restoration operations that must read within the same
 * transaction as their sibling writes for a consistent snapshot.
 *
 * HAZARD FIX (runtime-workflow-async): the previous restoreTaskFromArchive
 * called `readTaskRow(layer, ...)` inside its transactionImmediate block, but
 * that helper used `layer.db` — the read ran outside the transaction,
 * returning a non-transactional snapshot that could observe concurrent
 * writes. This variant takes the `tx` handle so the read participates in the
 * surrounding transaction (read-committed snapshot inside the txn).
 *
 * @param tx The transaction handle (from layer.transactionImmediate).
 * @param id The task id to read.
 * @param options Optional: includeDeleted surfaces soft-deleted rows.
 */
/**
 * FNXC:TaskRecommendations 2026-08-13-22:23:
 * Claim replay used to scan the whole task table, making recommendation creation hang.
 * The partial (project_id, proposal_claim_id) unique index permits at most one match;
 * project scope is load-bearing because task identity is composite across projects.
 */
export async function readTaskRowByProposalClaimId(
  layer: AsyncDataLayer,
  proposalClaimId: string,
  options?: { includeDeleted?: boolean },
): Promise<Record<string, unknown> | undefined> {
  const conditions = [eq(schema.project.tasks.proposalClaimId, proposalClaimId)];
  if (!options?.includeDeleted) conditions.push(ACTIVE_TASK_FILTER);
  const projectScope = taskProjectScope(layer);
  if (projectScope) conditions.push(projectScope);
  const rows = await layer.db.select().from(schema.project.tasks).where(and(...conditions));
  return rows[0];
}

/** Read source-lineage candidates without a board-wide scan; tombstones intentionally participate. */
export async function readTaskRowsBySourceLineage(
  layer: AsyncDataLayer,
  input: { sourceAgentId?: string | null; sourceParentTaskId?: string | null },
): Promise<Record<string, unknown>[]> {
  const predicates = [
    input.sourceAgentId ? eq(schema.project.tasks.sourceAgentId, input.sourceAgentId) : undefined,
    input.sourceParentTaskId ? eq(schema.project.tasks.sourceParentTaskId, input.sourceParentTaskId) : undefined,
  ].filter((predicate): predicate is SQL => predicate !== undefined);
  if (predicates.length === 0) return [];
  /* FNXC:TaskRecommendations 2026-08-13-22:23: SQL pre-narrowing is equivalent to the
   * existing JS filter; cold archives have no lineage fields and never matched old scans.
   *
   * FNXC:TaskListReadProjectScope 2026-11-07-05:20 (RUFU-871 slice 2): this hydrates a ROW SET,
   * so it takes its operand from the watched list-read accessor: on the shared task table an
   * unbound lineage scan returns another project's cards under this project's ids. */
  const scope = taskListProjectScope(layer, "readTaskRowsBySourceLineage");
  return layer.db.select({
    id: schema.project.tasks.id, title: schema.project.tasks.title, description: schema.project.tasks.description,
    column: schema.project.tasks.column, createdAt: schema.project.tasks.createdAt,
    sourceAgentId: schema.project.tasks.sourceAgentId, sourceParentTaskId: schema.project.tasks.sourceParentTaskId,
    deletedAt: schema.project.tasks.deletedAt, allowResurrection: schema.project.tasks.allowResurrection,
  }).from(schema.project.tasks).where(and(scope, sql`(${predicates.reduce((left, right) => sql`${left} OR ${right}`)})`));
}

export async function readTaskRowInTransaction(
  tx: DbTransaction,
  id: string,
  options?: { includeDeleted?: boolean },
  projectId?: string,
): Promise<Record<string, unknown> | undefined> {
  const conditions = [
    eq(schema.project.tasks.projectId, projectId?.trim() || "__legacy_unscoped__"),
    eq(schema.project.tasks.id, id),
  ];
  if (!options?.includeDeleted) {
    conditions.push(ACTIVE_TASK_FILTER);
  }
  const rows = await tx
    .select()
    .from(schema.project.tasks)
    .where(and(...conditions));
  return rows[0];
}

/**
 * Read all live (non-soft-deleted) task rows. This is the live-reader scan that
 * backs active task lists, kanban, and counts. The soft-delete visibility
 * filter (deleted_at IS NULL) is always applied (VAL-DATA-005).
 *
 * FNXC:TaskStoreReads 2026-06-26-10:20:
 * The `excludeLog` option omits the heavy `log` jsonb column (~99% of row
 * payload on busy boards per the slim-read analysis) from the SELECT so the
 * wire transfer is bounded. Callers that need the activity log fetch the
 * individual task via `readTaskRow` (full row). This mirrors the SQLite path's
 * `getTaskSelectClause(slim)` projection.
 *
 * @param layer The async data layer.
 * @param options Optional: excludeLog drops the `log` jsonb column;
 *   includeDeleted surfaces soft-deleted rows for forensic reads (VAL-DATA-006);
 *   column/columns and excludeColumn/excludeColumns filter by board column in SQL;
 *   limit/offset paginate in SQL.
 */
export interface CompletedTaskCursorKey {
  completionAt?: string;
  numericSuffix: string;
  id: string;
}

export interface CompletedTaskReadResult {
  rows: Record<string, unknown>[];
  total: number;
  counts: {
    byColumn: Record<string, number>;
    byWorkflow: Record<string, Record<string, number>>;
  };
}

/*
FNXC:DoneKeysetPagination 2026-09-08-22:25:
Done history uses one read-only repeatable-read transaction for page membership and exact display counts. The continuation predicate and ORDER BY share the same total key, while workflow-selection joins retain project identity so equal task ids in another project cannot affect counts.
*/
export async function readCompletedTaskPage(
  layer: AsyncDataLayer,
  input: {
    columns: readonly string[];
    limit: number;
    cursor?: CompletedTaskCursorKey;
    defaultWorkflowId: string;
  },
): Promise<CompletedTaskReadResult> {
  if (input.columns.length === 0) {
    return { rows: [], total: 0, counts: { byColumn: {}, byWorkflow: {} } };
  }
  /*
  FNXC:TaskListReadProjectScope 2026-11-07-03:55 (RUFU-871 slice 2):
    FNXC:TaskListReadProjectScope 2026-11-07-05:20 (RUFU-871 slice 2, staged): this site RECORDS the
    illegal shape instead of refusing it — see TASK_LIST_READ_SCOPE_ENFORCEMENT in
    packages/core/src/postgres/task-list-read-scope.ts for the promotion condition.
  The Complete lane is a paged LIST read plus its grouped counts, both over the shared
  task table. Watched once here, before the read-only transaction opens, so the violating
  call site is the thing named in the audit store — not the transaction that paged in every
  project's completed cards.
  */
  noteTaskListProjectScope(layer, "readCompletedTaskPage");
  return layer.transaction(async (tx) => {
    const numericSuffix = sql`COALESCE(substring(${schema.project.tasks.id} from '-([0-9]+)$')::numeric, 0)`;
    const completionAt = sql`COALESCE(${schema.project.tasks.columnMovedAt}, ${schema.project.tasks.updatedAt}, ${schema.project.tasks.createdAt})`;
    const cursorSuffix = input.cursor?.numericSuffix ?? "0";
    /* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 removed the task-id-desc alternative from the
       LIVE Complete lane. Arrival order is the only order, so the keyset predicate and the ORDER BY
       share exactly one total key and an old id-sorted cursor cannot be replayed into it. */
    const cursorPredicate = !input.cursor
      ? undefined
      : sql`(${completionAt}, ${numericSuffix}, ${schema.project.tasks.id}) < (${input.cursor.completionAt!}, ${cursorSuffix}::numeric, ${input.cursor.id})`;
    const where = and(
      ACTIVE_TASK_FILTER,
      taskProjectScope(layer),
      inArray(schema.project.tasks.column, [...input.columns]),
      cursorPredicate,
    );
    const order = [desc(completionAt), desc(numericSuffix), desc(schema.project.tasks.id)];
    const rows = await tx.select(TASK_SLIM_PROJECTION)
      .from(schema.project.tasks)
      .where(where)
      .orderBy(...order)
      .limit(input.limit + 1);

    const effectiveWorkflow = sql<string>`COALESCE(NULLIF(${schema.project.taskWorkflowSelection.workflowId}, ''), ${input.defaultWorkflowId})`;
    const grouped = await tx.select({
      column: schema.project.tasks.column,
      workflowId: effectiveWorkflow,
      count: sql<number>`count(*)::int`,
    })
      .from(schema.project.tasks)
      .leftJoin(schema.project.taskWorkflowSelection, and(
        eq(schema.project.taskWorkflowSelection.projectId, schema.project.tasks.projectId),
        eq(schema.project.taskWorkflowSelection.taskId, schema.project.tasks.id),
      ))
      .where(and(ACTIVE_TASK_FILTER, taskProjectScope(layer), inArray(schema.project.tasks.column, [...input.columns])))
      .groupBy(schema.project.tasks.column, schema.project.taskWorkflowSelection.workflowId);

    const counts: CompletedTaskReadResult["counts"] = { byColumn: {}, byWorkflow: {} };
    let total = 0;
    for (const group of grouped) {
      const count = Number(group.count);
      total += count;
      counts.byColumn[group.column] = (counts.byColumn[group.column] ?? 0) + count;
      const workflowCounts = counts.byWorkflow[group.workflowId] ??= {};
      workflowCounts[group.column] = (workflowCounts[group.column] ?? 0) + count;
    }
    return { rows: rows as unknown as Record<string, unknown>[], total, counts };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export interface ReadLiveTaskRowsOptions {
  excludeLog?: boolean;
  /*
  FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627):
  The wide fields this read is allowed to see. Absent means today's projection, byte-identical and
  the same object reference; present means "select every column EXCEPT the undeclared wide ones",
  so the result is a strict subset of the undeclared row. `log` stays out either way when
  `excludeLog` is set. See `TaskListReadField` for what each member owns and why the union is closed.
  */
  fields?: readonly TaskListReadField[];
  /*
  FNXC:BoardFeedProjection 2026-11-08-20:54 (RUFU-902):
  Ask for the board-feed column set instead of the slim one: the same keys minus the payloads
  `compactBoardFeedRow` discards, with `source_metadata` narrowed to the board allowlist in SQL. The
  caller has already decided the row is board-shaped — `reads.ts` only sets this beside its own
  `compactBoardFeed: true` — and passes the one settings decision the projection needs, so this layer
  never reads settings itself. See `postgres/board-feed.ts` for the equivalence contract.
  */
  boardFeed?: { includeTokenUsage: boolean };
  includeDeleted?: boolean;
  /*
  FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
  The node-scoped board filter (RUFU-1461) ran CLIENT-side over a paginated slice, so a worker node
  whose cards were all created after the 100-row creation-ascending page window showed an EMPTY board
  while its engine actively processed them (measured on wh-01: three attributed cards, all created
  after 2026-12-07, page covered only cards up to 2026-11-18). Membership must be decided in SQL:
  `nodeScope` restricts the row set to the node's responsible set — pinned (node_id / scheduler-resolved
  effective_node_id) OR engine-stamped (executed_node_id / planned_node_id) — the same vocabulary
  `GET /api/nodes/:id/work` uses. Absent means unscoped, byte-identical to today.
  */
  nodeScope?: string;
  column?: string;
  columns?: readonly string[];
  excludeColumn?: string;
  /*
  FNXC:RestoreArchiving 2026-12-02-14:07 (RUFU-564): THE IMPLICIT CHANNEL, GENERALISED TO A SET.
  A board read that names no lane excludes the project's archive lane(s) implicitly. `excludeColumn` could
  only name one, which was the same limitation as the literal it carried: on a board whose archived-role
  lane is renamed away from `archived`, the implicit exclusion named a lane the board does not have and the
  filed-away card came back as live work. This is the IMPLICIT channel, not `excludeColumns` below, and the
  difference is load-bearing (RUFU-583): a forensic read admits `deleted_at IS NOT NULL` past an IMPLICIT
  exclusion — otherwise the tombstone sits in the very lane being hidden and `includeDeleted` can never
  reach it — while an EXPLICIT `excludeColumns` stays authoritative and unconditional. Routing a resolved
  implicit exclusion through `excludeColumns` therefore re-opened the exact tombstone-blindness RUFU-583
  closed; that is what this arm exists to avoid.
  */
  implicitExcludeColumns?: readonly string[];
  excludeColumns?: readonly string[];
  limit?: number;
  offset?: number;
  afterCreatedAt?: string;
  afterId?: string;
  sort?: "created-asc" | "completion-desc" | "completion-date-desc" | "queue-order" | "intake-desc" | "attention-order";
  /*
  FNXC:TaskQueueOrder 2026-09-17-13:51:
  The board's per-lane pages continue with the SAME total order they were selected by, so the
  `created_at`/`id` tuple above cannot serve them: it knows nothing about the boost sequence that
  ranks a boosted card ahead of every arrival. `afterQueueKey` carries the full queue key and
  `afterIntakeKey` the newest-first intake key; both are exclusive and both are ignored unless the
  matching `sort` is requested, so no existing caller changes shape.
  */
  afterQueueKey?: TaskQueuePageKey;
  afterIntakeKey?: Pick<TaskQueuePageKey, "createdAt" | "id">;
  /** Exclusive attention keyset: the queue key plus the tier the SQL expression assigned. */
  afterAttentionKey?: TaskAttentionPageKey;
  /*
  FNXC:BoardOrdering 2026-11-13-09:30:
  Whether the attention ladder may consult its required-pre-merge-gate arm. Default FALSE, and this
  layer deliberately does NOT resolve it itself: the same rule `isReviewColumnRole` applies client-side
  is resolved by the caller that named the lanes, so no read reaches a `workflow_step_results` array it
  did not ask for. The gate is also what bounds the cost: a plain lane reads six scalar columns per row
  and never walks a jsonb array, which is what keeps the 200-idle-card lane this card exists for inside
  its cost bound.
  */
  attentionReviewScope?: boolean;
}

/*
FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
ONE builder for the node responsible-set predicate, shared by readLiveTaskRows and countLiveTasks —
a page and its total built from two spellings of the predicate is the drift the RUFU-1461 operator
report (empty worker-node board over an actively-working node) exists to end. Mirrors the client-side
vocabulary in packages/dashboard/app/utils/nodeBoardScope.ts: taskScopedToNode, checkout deliberately
absent.
*/
export function buildNodeScopePredicate(nodeScope: string | undefined) {
  return nodeScope
    ? or(
        eq(schema.project.tasks.nodeId, nodeScope),
        eq(schema.project.tasks.effectiveNodeId, nodeScope),
        eq(schema.project.tasks.executedNodeId, nodeScope),
        eq(schema.project.tasks.plannedNodeId, nodeScope),
      )
    : undefined;
}

export async function readLiveTaskRows(
  layer: AsyncDataLayer,
  options?: ReadLiveTaskRowsOptions,
): Promise<Record<string, unknown>[]> {
  // FNXC:TaskStoreForensicRead 2026-06-26-15:20:
  // VAL-DATA-006 — Forensic reads surface soft-deleted rows when explicitly
  // requested. By default the live-reader filter (deletedAt IS NULL) is
  // applied so soft-deleted tasks never appear on the board (VAL-DATA-005).
  // When includeDeleted is true the filter is dropped entirely, exposing
  // tombstoned rows for admin/forensic surfaces (e.g. GET /api/tasks?includeDeleted=true).
  // FNXC:MultiProjectIsolation 2026-07-10:
  // THE load-bearing isolation filter. readLiveTaskRows backs store.listTasks(),
  // which the engine scheduler/executor uses to decide what to run, plus the
  // board/kanban/count reads and the /api/tasks list. Scoping it to the bound
  // project is what stops a per-project engine from ever seeing — and therefore
  // claiming/executing in the wrong repo — another project's tasks on the shared
  // embedded-PG cluster. `and(...)` drops undefined operands, so the scope
  // collapses to just the live filter when the layer is project-agnostic.
  /*
  FNXC:TaskListReadProjectScope 2026-11-07-03:55 (RUFU-871 slice 2):
    FNXC:TaskListReadProjectScope 2026-11-07-05:20 (RUFU-871 slice 2, staged): this site RECORDS the
    illegal shape instead of refusing it — see TASK_LIST_READ_SCOPE_ENFORCEMENT in
    packages/core/src/postgres/task-list-read-scope.ts for the promotion condition.
  This is THE board/engine list read (`store.listTasks()`), so it is the read whose unbound
  shape must be visible: returning every project's rows is what retained foreign
  task/log/steering strings in a one-project dashboard process. A layer with no backend
  descriptor (legacy SQLite, which isolates by file) keeps the no-op cross-project read and
  emits nothing.
  */
  const projectScope = taskListProjectScope(layer, "readLiveTaskRows");
  /*
  FNXC:TaskStoreReadsPerf 2026-07-11 (PR #1793 review):
  Push the board filters and pagination into SQL. The previous shape read the
  ENTIRE live task table on every listTasks call and filtered/sorted/sliced in
  JS — every out-of-page row still paid wire transfer plus per-task hydration.
  `column`/`excludeColumn` become WHERE operands, and when the caller paginates
  (limit/offset) the query orders by (created_at, numeric id suffix) — the same
  comparator the JS sort uses — so the SQL page is exactly the JS page.
  */
  if (options?.columns?.length === 0) return [];
  /*
  FNXC:TombstoneForensicReachability 2026-11-13-00:37 (RUFU-583):
  A forensic list read that asks for deleted rows must be able to GET them, and today it cannot.
  `softDeleteTaskRowInTransaction` (this file, :639; stamp at :670-673) and the direct
  `softDeleteTaskRow` (:550, stamp at :565) both write the literal `column: "archived"` ALONGSIDE
  `deletedAt` — a DELIBERATE-LITERAL archive marker, not a workflow move. `listTasksImpl` therefore
  sets the implicit single-column exclusion `excludeColumn: "archived"` for every read that does not
  opt into archived rows (`reads.ts:1249`), and this arm compiled that exclusion as an unconditional lane
  predicate. The tombstone's own column then equals the excluded lane, so the row was dropped by the
  LANE predicate before the `liveFilter` ternary below ever consulted `includeDeleted`:
  `GET /api/tasks?includeDeleted=1` returned zero tombstones while the flag was accepted. The repo
  documented the blindness (`list-tasks-derive-optout.pg.test.ts:215`,
  `docs/solutions/performance/list-tasks-derive-optout-and-memo.md:105`) and the engine consumer
  `findDefinedFeatureBootstrapDuplicate` (`packages/engine/src/agent-tools.ts`) is written against
  the intent that `includeDeleted` returns soft-deleted rows.

  Requirement this closes: "absence of the deletion field cannot read as alive" is worthless when the
  row carrying it is unreachable, and a monitoring consumer must be able to ask the list for its
  tombstones in one request. The relaxation admits `deleted_at IS NOT NULL` past the IMPLICIT
  single-column exclusion only, so the forensic payload stays "live board union tombstones":
  - non-forensic reads emit the SQL they emit today, byte-identically (nothing widens them —
    `ACTIVE_TASK_FILTER` above already excludes tombstones for them);
  - a non-tombstone row merely resting in the sentinel lane (NULL `deleted_at`) still does not leak;
  - explicit lane selection (`column` / `columns` / `excludeColumns`, the arms below) is untouched,
    so a caller that NAMES lanes stays authoritative even under `includeDeleted` — the RUFU-378
    lane-authority note on `GET /api/tasks` relies on that;
  - it is a `WHERE`-clause change only, so the RUFU-902 board-feed SELECT-list projection
    (`postgres/board-feed.ts`) and its parity test cannot be disturbed by it.
  */
  const columnScope = options?.column !== undefined
    ? eq(schema.project.tasks.column, options.column)
    : options?.columns !== undefined
      ? inArray(schema.project.tasks.column, [...options.columns])
      : options?.excludeColumn !== undefined
        ? options.includeDeleted
          // Forensic read: the implicit sentinel-lane exclusion must not drop the tombstone it asked for.
          ? sql`(${schema.project.tasks.column} IS DISTINCT FROM ${options.excludeColumn} OR ${schema.project.tasks.deletedAt} IS NOT NULL)`
          : sql`${schema.project.tasks.column} IS DISTINCT FROM ${options.excludeColumn}`
        /*
        FNXC:RestoreArchiving 2026-12-02-14:07 (RUFU-564): the multi-lane form of the arm above, with the
        SAME forensic relaxation — `IS NOT NULL` on the deletion timestamp reaches past the implicit lane set,
        so a tombstone stamped into any of those lanes stays reachable under `includeDeleted`. A row merely
        resting in one of them with no deletion timestamp still does not leak, exactly as the single-column
        arm promises. Ordered ahead of `excludeColumns` because both channels describe the same read and the
        implicit one is the weaker predicate.
        */
        : options?.implicitExcludeColumns?.length
          ? options.includeDeleted
            ? sql`(${notInArray(schema.project.tasks.column, [...options.implicitExcludeColumns])} OR ${schema.project.tasks.deletedAt} IS NOT NULL)`
            : notInArray(schema.project.tasks.column, [...options.implicitExcludeColumns])
          : options?.excludeColumns?.length
          ? notInArray(schema.project.tasks.column, [...options.excludeColumns])
          : undefined;
  // Mirrors the JS comparator: createdAt ASC, then the numeric suffix of the
  // task id ("FN-12" → 12; no trailing digits → 0). substring() returns NULL
  // (→ 0) instead of throwing on ids without a numeric suffix.
  const numericTaskSuffix = sql`COALESCE(substring(${schema.project.tasks.id} from '-([0-9]+)$')::numeric, 0)`;
  const cursorSuffix = options?.afterId ? Number(options.afterId.match(/-([0-9]+)$/)?.[1] ?? 0) : 0;
  const cursorScope = options?.afterCreatedAt && options.afterId
    ? or(
        gt(schema.project.tasks.createdAt, options.afterCreatedAt),
        and(eq(schema.project.tasks.createdAt, options.afterCreatedAt), gt(numericTaskSuffix, cursorSuffix)),
        and(eq(schema.project.tasks.createdAt, options.afterCreatedAt), eq(numericTaskSuffix, cursorSuffix), gt(schema.project.tasks.id, options.afterId)),
      )
    : undefined;
  const queueCursorScope = options?.sort === "queue-order" && options.afterQueueKey
    ? taskQueueOrderCursorPredicate(options.afterQueueKey)
    : options?.sort === "intake-desc" && options.afterIntakeKey
      ? taskIntakeDisplayCursorPredicate(options.afterIntakeKey)
      : undefined;
  /*
  FNXC:BoardOrdering 2026-11-13-09:30:
  A third continuation, keyed on `sort` exactly as the other two are, so at most one of the three is
  ever non-undefined and both can sit in the same `and(...)` without changing what a `queue-order` or
  `intake-desc` page means. Folding it into the ternary above would have made one `sort` value decide
  two orders.
  */
  const attentionCursorScope = options?.sort === "attention-order" && options.afterAttentionKey
    ? taskAttentionOrderCursorPredicate(
        options.afterAttentionKey,
        { reviewScope: options.attentionReviewScope === true },
      )
    : undefined;
  /*
  FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
  The responsible-set predicate, ONE definition shared by the row read and the count below. The four
  columns are the whole vocabulary — a node "processes" a card when the operator pinned it there
  (node_id), the scheduler routed it there (effective_node_id), or this node's engine actually planned
  or executed it (executed_node_id / planned_node_id, RUFU-1458 stamps). checkout_node_id is
  deliberately absent: a transient lease is not responsibility (same decision as the client filter in
  nodeBoardScope.ts, which stays as the second line of defense).
  */
  const nodeScopePredicate = buildNodeScopePredicate(options?.nodeScope);
  const liveFilter = options?.includeDeleted
    ? and(projectScope, columnScope, nodeScopePredicate, cursorScope, queueCursorScope, attentionCursorScope)
    : and(ACTIVE_TASK_FILTER, projectScope, columnScope, nodeScopePredicate, cursorScope, queueCursorScope, attentionCursorScope);
  const paginate = options?.limit !== undefined || (options?.offset ?? 0) > 0;
  /*
  FNXC:DonePagination 2026-09-04-10:36:
  Completed-task pages are selected by the latest terminal-lane entry before LIMIT/OFFSET. The deterministic id tie-break prevents gaps or duplicates while operators walk a large Done history.
  */
  /*
  FNXC:TaskQueueOrder 2026-09-17-12:07:
  FN-509 replaced the configurable `task-id-desc` board sort with two shared queue orders applied
  in SQL BEFORE the LIMIT: `queue-order` (Boost, then arrival) for processing lanes and
  `intake-desc` (newest first) for manual intake. Sorting a page the database already truncated
  cannot surface a boosted card that started beyond the limit, which is the whole point.
  */
  const createdAtIdOrder = options?.sort === "queue-order"
    ? taskQueueOrderBy()
    : options?.sort === "intake-desc"
      ? taskIntakeDisplayOrderBy()
      /*
      FNXC:BoardOrdering 2026-11-13-09:30:
      The board lane's attention order: the Boost bucket, then the tier, then arrival. The mode has to be
      registered HERE as well as in the union above: the union is a type, this is the dispatch, and a mode
      that falls through to the created-ascending branch below ships rows its caller believes it asked
      for attention — the server half silently disagreeing with the client comparator. `queue-order`
      itself is untouched, because engine dispatch paths consume that mode and their head-row contract
      must not move.
      */
      : options?.sort === "attention-order"
        ? taskAttentionOrderBy({ reviewScope: options.attentionReviewScope === true })
        : options?.sort === "completion-desc" || options?.sort === "completion-date-desc"
        ? [
            desc(sql`COALESCE(${schema.project.tasks.columnMovedAt}, ${schema.project.tasks.updatedAt}, ${schema.project.tasks.createdAt})`),
            desc(numericTaskSuffix),
            desc(schema.project.tasks.id),
          ]
        : [
            sql`${schema.project.tasks.createdAt} ASC`,
            sql`${numericTaskSuffix} ASC`,
          ];
  const applyPagination = <Q extends { orderBy: (...o: SQL[]) => Q; limit: (n: number) => Q; offset: (n: number) => Q }>(query: Q): Q => {
    if (!paginate) return query;
    let q = query.orderBy(...createdAtIdOrder);
    if (options?.limit !== undefined) q = q.limit(Math.max(0, options.limit));
    const offset = options?.offset ?? 0;
    if (offset > 0) q = q.offset(offset);
    return q;
  };
  const projection = options?.boardFeed
    ? resolveBoardFeedProjection(TASK_SLIM_PROJECTION, options.boardFeed)
    : resolveLiveTaskRowProjection(options);
  /*
  FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627):
  One query path for all three shapes. Until now `excludeLog` had its own branch and the default had
  another; both now ask `resolveLiveTaskRowProjection` for the column set, which returns
  `TASK_SLIM_PROJECTION` / `TASK_READ_PROJECTION` BY REFERENCE when no `fields` is declared — so an
  undeclared read sends exactly the SQL it sent before, and a declared read differs only in the wide
  columns its caller did not name.

  Rows still come back keyed by the camelCase TS property name (why these projections are built from
  Column objects and not `Object.keys`), so `pgRowToTaskRow` / `rowToTask` work unchanged: an
  undeclared column is simply absent from the row and its `Task` field takes the default a
  column-less read already takes today (`log` / `steps` -> [], `description` -> undefined).
  */
  let query = layer.db.select(projection).from(schema.project.tasks).$dynamic();
  /*
  FNXC:ListReadSearchVectorOmission 2026-10-09-20:07:
  Was `layer.db.select()` — i.e. `SELECT *`, which shipped the stored `search_vector`
  tsvector (17.0% of live row bytes, 5.0 KiB/card measured live) on every list read for a
  value no deserializer can address. The explicit projection drops it and nothing else;
  `log` remains in the undeclared full shape because the deriving consumers need it (see the note on
  TASK_READ_PROJECTION for why the slim branch keeps dropping it too).
  */
  if (liveFilter) query = query.where(liveFilter);
  return applyPagination(query);
}

/**
 * FNXC:TaskStorePersistence 2026-06-24-13:20:
 * Count live (non-soft-deleted) tasks. Soft-deleted rows are excluded so the
 * board count never includes tombstoned tasks (VAL-DATA-005).
 *
 * FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
 * `sourceTypes` narrows the count to rows whose `source_type` is one of the listed creator
 * source types. Rows with a NULL source_type never match (SQL `IN` semantics), which is the
 * honest answer for the intake budget: an unattributed card is not provably this creator's.
 */
export async function countLiveTasks(
  layer: AsyncDataLayer,
  options?: {
    columns?: readonly string[];
    excludeColumns?: readonly string[];
    sourceTypes?: readonly string[];
    /*
    FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
    A scoped board's lane total must count the SAME row set the page shows, so the count accepts the
    responsible-set predicate too. Same four columns, same ONE builder as readLiveTaskRows below —
    a page whose total disagrees with its membership is the defect this pushdown exists to remove.
    */
    nodeScope?: string;
  },
): Promise<number> {
  if (options?.columns?.length === 0) return 0;
  const columnScope = options?.columns !== undefined
    ? inArray(schema.project.tasks.column, [...options.columns])
    : options?.excludeColumns?.length
      ? notInArray(schema.project.tasks.column, [...options.excludeColumns])
      : undefined;
  const sourceTypeScope = options?.sourceTypes?.length
    ? inArray(schema.project.tasks.sourceType, [...options.sourceTypes])
    : undefined;
  const nodeScopePredicate = buildNodeScopePredicate(options?.nodeScope);
  // FNXC:MultiProjectIsolation 2026-07-10: scope live counts to the bound project.
  // FNXC:TaskListReadProjectScope 2026-11-07-03:55 (RUFU-871 slice 2): the count scans the
  // same shared table, so an unbound shared-PostgreSQL layer must not answer it either.
  const rows = await layer.db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.project.tasks)
    .where(and(ACTIVE_TASK_FILTER, taskListProjectScope(layer, "countLiveTasks"), columnScope, nodeScopePredicate, sourceTypeScope));
  return rows[0]?.count ?? 0;
}

/**
 * FNXC:RuntimeTaskOrchestrationAsync 2026-06-24-13:00:
 * Upsert a task row inside a transaction (the updateTask backend-mode path).
 * This is the async equivalent of the sync `upsertTask` — it performs an
 * INSERT ... ON CONFLICT (id) DO UPDATE so an existing task row is updated in
 * place and a new row is inserted if it does not exist.
 *
 * The upsert is used by `updateTask` (which always reads the task first and
 * then writes the updated fields). Create-class operations MUST use
 * `insertTaskRow` (non-destructive plain insert) instead, never this upsert.
 *
 * @param tx The transaction handle from layer.transactionImmediate.
 * @param taskRecord A record carrying the Task fields to persist.
 * @param context Serialization context (lineageId).
 */
export async function upsertTaskRowInTransaction(
  tx: DbTransaction,
  taskRecord: Record<string, unknown>,
  context: TaskPersistSerializationContext,
  projectId?: string,
): Promise<void> {
  const values = buildTaskInsertValues(taskRecord, context, projectId);
  const updateValues: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    // Never rewrite the primary key or the per-project partition key on update
    // (FNXC:MultiProjectIsolation — project_id is stable for a task's lifetime).
    if (key === "id" || key === "projectId") continue;
    updateValues[key] = value;
  }
  /* FNXC:TaskQueueBoostEncoding 2026-12-21-20:52: a generic upsert preserves the current rank; only boostTaskImpl mints it. */
  updateValues.queueBoost = sql`${schema.project.tasks.queueBoost}`;
  /*
  FNXC:TaskIdGlobalUniqueness 2026-11-08-09:19 (RUFU-320):
  The upsert half of the same rule: a write that could materialise a row must hold its claim. For an
  existing card the claim is the same-project no-op; for a resurrection it is the re-claim the owning
  project is allowed; for a foreign id it refuses instead of filing a second card under a live
  address.
  */
  await claimTaskIdInTransaction(tx, projectId, typeof values.id === "string" ? values.id : null);
  await tx
    .insert(schema.project.tasks)
    .values(values as never)
    .onConflictDoUpdate({
      target: [schema.project.tasks.projectId, schema.project.tasks.id],
      set: updateValues as never,
    });
}

/**
 * FNXC:RuntimeTaskOrchestrationAsync 2026-06-24-13:05:
 * Update a subset of task columns by id (the updateTask backend-mode path
 * alternative when only specific columns changed). This builds a targeted
 * UPDATE statement rather than a full row upsert.
 *
 * @param layer The async data layer.
 * @param id The task id to update.
 * @param updates A record of column → value to SET.
 */
export async function updateTaskColumns(
  layer: AsyncDataLayer,
  id: string,
  updates: Record<string, unknown>,
): Promise<void> {
  /*
  FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615):
  THE WRITE PAIRING, targeted-UPDATE half. `logEntryImpl` and friends write `log` without going through
  the column descriptors, so this is the central place where the two derived columns get recomputed from
  the array the statement is about to store. Doing it here rather than at each call site is what keeps
  the invariant true for the next log writer nobody has enumerated yet.
  */
  const withProjections = withTaskLogProjections(updates);
  if (Object.keys(withProjections).length === 0) return;
  await layer.db
    .update(schema.project.tasks)
    .set(withProjections as never)
    .where(and(
      eq(schema.project.tasks.projectId, layer.projectId?.trim() || "__legacy_unscoped__"),
      eq(schema.project.tasks.id, id),
    ));
}

/**
 * FNXC:TaskStorePersistence 2026-06-24-13:25:
 * Detect whether a primary-key violation is a PostgreSQL unique_violation
 * (error code 23505). The sync path used a regex against the SQLite message
 * (`SQLITE_CONSTRAINT|UNIQUE constraint failed: tasks.id`); PostgreSQL reports
 * a structured `code` field. Drizzle wraps postgres.js errors in a
 * "Failed query: ..." Error whose `cause` is the original `PostgresError`
 * carrying the `code`, so we inspect both the error and its `cause`. Both
 * SQLite and PostgreSQL checks are kept so the helper is robust across backends
 * during the transition.
 */
export function isTaskIdConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/SQLITE_CONSTRAINT|UNIQUE constraint failed: tasks\.(id|proposalClaimId)|PRIMARY KEY constraint failed: tasks\.id/i.test(message)) {
    return true;
  }
  return isPostgresUniqueError(error);
}
