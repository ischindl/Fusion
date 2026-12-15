/*
FNXC:TaskListNarrowingHonesty 2026-12-15-01:05 (RUFU-1338):
The shared listing hint "truncated to fit; narrow with column/limit" is true on the pi surface, which
declares and executes `column` and `limit`, but the engine heartbeat, triage, and planning-board copies
declared an empty parameter object and an execute that reads no parameter - so the text pointed at a
control those surfaces do not have. This card makes the promise true rather than deleting it: one pure
narrowing helper in core, executed by all three copies, so the hint names a control every surface that
prints it actually accepts.

The helper is deliberately pure: no store read, no formatting, no surface knowledge. The contract each
caller depends on is written here once:
- `column` matches `row.column` EXACTLY. A project may rename its lanes, so the parameter is a free
  string, not the legacy `ColumnId` enum.
- An unknown column yields `rows: []` with `totalActive > 0`, which is what lets a caller distinguish
  "this lane is empty" from "that lane does not exist".
- An omitted `limit` means NO cap. That is today's behaviour on all three surfaces and is the only
  behaviour that keeps the pinned oversized-output truncation assertion true.
- A non-finite or sub-1 limit is treated as omitted, never as an empty result.
- `matchedTotal` is the count BEFORE the cap, so a header can honestly print "N of M".
*/

/** Narrowing options every `fn_task_list` surface accepts and must execute. */
export interface TaskListNarrowingOptions {
  /** Exact column id to filter on. `undefined` means "no column filter". */
  column?: string;
  /** Row cap. `undefined`, non-finite, or below 1 means no cap. */
  limit?: number;
}

/** The result of one narrowing pass over rows that already carry a `column`. */
export interface TaskListNarrowingResult<Row> {
  /** The rows after the column filter and the limit cap. */
  rows: Row[];
  /** Rows matching the column filter BEFORE the cap - what a "N of M" header must print. */
  matchedTotal: number;
  /** Rows before any narrowing at all, so an empty result can name how many cards exist elsewhere. */
  totalActive: number;
  /** The column filter actually applied, or `undefined` when none was requested. */
  appliedColumn?: string;
  /** The limit cap actually applied, or `undefined` when none was requested. */
  appliedLimit?: number;
}

/** Normalize a caller-supplied limit: only a finite integer >= 1 is a cap. */
function resolveLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) return undefined;
  if (!Number.isFinite(limit) || limit < 1) return undefined;
  return Math.floor(limit);
}

/**
 * Apply the `column`/`limit` narrowing every `fn_task_list` surface advertises.
 *
 * See the header note for the full contract. Pure and side-effect free so every surface
 * (heartbeat, triage, planning-board) executes the identical semantics its own hint promises.
 */
export function applyTaskListNarrowing<Row extends { column: string }>(
  rows: readonly Row[],
  opts: TaskListNarrowingOptions = {},
): TaskListNarrowingResult<Row> {
  const appliedColumn = typeof opts.column === "string" && opts.column.length > 0
    ? opts.column
    : undefined;
  const appliedLimit = resolveLimit(opts.limit);

  const filtered = appliedColumn === undefined
    ? rows as readonly Row[]
    : rows.filter((row) => row.column === appliedColumn);
  const matchedTotal = filtered.length;
  const capped = appliedLimit === undefined ? filtered : filtered.slice(0, appliedLimit);

  return {
    rows: [...capped],
    matchedTotal,
    totalActive: rows.length,
    ...(appliedColumn !== undefined ? { appliedColumn } : {}),
    ...(appliedLimit !== undefined ? { appliedLimit } : {}),
  };
}