/*
FNXC:LaneRoleReadColumnCollapse 2026-12-16-20:57 (RUFU-1396):
Every per-column sweep loop in the engine shared one shape: resolve the project's lane columns for a
role, `for (const column of columns)` issue one `store.listTasks({ column, ... })` each, merge the rows
into a by-id map. Measured on the production attribution window (2112 `listTasks` calls / 5 min, top
caller 14/66 stack samples), that serial fan-out saturated the event loop until every wall-bound gate
downstream expired — planning lifecycle lock (5 s), admission drains (30 s), triage poll watchdog — which
is how the board's todo→WIP admission admitted nothing for hours.

The store's list read already accepts a plural `columns` scope (one `column IN (...)` predicate), so a
whole lane group is ONE read. This helper is the collapsed shape, shared by every converted site so the
regrouping cannot drift per sweep:

- ONE read carries the entire resolved column set, with the caller's own read options forwarded verbatim
  (spread-guarded, so an omitted option never reaches the shape key as `undefined`).
- The rows are re-grouped COLUMN-MAJOR in the resolved column order, each column's rows keeping the
  query's own order. The single query's global ORDER BY (created-asc, id) would otherwise interleave the
  lanes, and the pre-collapse loops returned them concatenated — consumers that sort or pick by position
  must see no difference.
- Dedup is by id, first occurrence wins: a card lives in exactly one column, so the old by-id map's
  overwrite path could never fire across columns; the guard keeps that property defensive-only.
- An empty resolved column set returns [] without issuing a read.
*/
import type { Task, TaskListReadField, TaskStore } from "@fusion/core";

export interface MergedColumnReadOptions {
  slim?: boolean;
  derive?: boolean;
  excludeLog?: boolean;
  fields?: readonly TaskListReadField[];
}

export async function listTasksAcrossColumns(
  store: TaskStore,
  columns: ReadonlySet<string> | readonly string[],
  opts: MergedColumnReadOptions = {},
): Promise<Task[]> {
  const laneColumns = [...columns];
  if (laneColumns.length === 0) return [];
  const rows = await store.listTasks({
    columns: laneColumns,
    ...(opts.slim !== undefined ? { slim: opts.slim } : {}),
    ...(opts.derive !== undefined ? { derive: opts.derive } : {}),
    ...(opts.excludeLog !== undefined ? { excludeLog: opts.excludeLog } : {}),
    ...(opts.fields !== undefined ? { fields: opts.fields } : {}),
  });
  const byColumn = new Map<string, Task[]>();
  for (const row of rows) {
    const bucket = byColumn.get(row.column);
    if (bucket) bucket.push(row);
    else byColumn.set(row.column, [row]);
  }
  const merged: Task[] = [];
  const seen = new Set<string>();
  for (const column of laneColumns) {
    for (const task of byColumn.get(column) ?? []) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      merged.push(task);
    }
  }
  // A row whose column is absent from the resolved list cannot come from the IN(...) scope; the guard
  // keeps the old "every returned row is emitted exactly once" contract if the vocabulary ever drifts.
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged;
}
