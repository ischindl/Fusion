import { sql } from "drizzle-orm";
import { coerceTaskLogArray } from "../../db/db-helpers.js";
import { createLogger } from "../../process/logger.js";
import type { TaskStore } from "../../store.js";
/*
FNXC:TaskLogProjections 2026-12-05-01:59 (RUFU-638):
Value imports of the two public derivation helpers. `task-log-projections.ts` imports neither `store.ts`
nor this barrel, so this is not the cycle the FNXC note below forbids - that note is about a value import
BACK from `store.ts`. Both helpers are called, not one, so the envelope this heal authors is byte-for-byte
what every other author writes and no second arithmetic lives here.
*/
import { deriveTaskLogProjections, serializeTaskLogRecent } from "../task-log-projections.js";

/*
FNXC:TaskLogShape 2026-11-02-19:10 (RUFU-858):
`createLogger` is used directly instead of importing `storeLog` from `store.js`, because `store.ts` is a
VALUE module and this file sits in the async barrel that `store.ts` imports - a value import back would be a
real runtime cycle. `TaskStore` stays a type-only import for the same reason.
*/
const log = createLogger("task-store");

export interface TaskLogShapeRepairResult {
  /** Ids whose `log` was a double-encoded jsonb scalar and is now a real array. */
  repaired: string[];
  /** Ids whose `log` is a non-array jsonb that cannot be proven to be an array - reported, never rewritten. */
  unrepairable: string[];
}

const EMPTY: TaskLogShapeRepairResult = { repaired: [], unrepairable: [] };

/*
FNXC:TaskLogShape 2026-11-02-19:05 (RUFU-858 acceptance 3):
`project.tasks.log` is jsonb whose contract is an array of entries. The write seam now refuses to create a
bad row (see `toJsonArray` in db-helpers.ts), but rows that were already poisoned before that guard keep
breaking READS: store queries select `id, log` across a whole `project_id`, so one jsonb scalar makes every
project-wide read throw. Measured on 2026-11-02 with two such rows: `fn task delete` reported failure after
its own write had committed, and `fn task create` failed having created nothing. Acceptance 3 of the card
asks for a check that NAMES a recurrence instead of rediscovering it through a failing CLI.

Why this runs at store open: the corruption only exists because an older writer could produce it, so the
check must happen before the first project-wide read of the process, and `TaskStore.init` is the only such
point that is PostgreSQL-only (see `SqliteDualPathCleanup` in lifecycle-ops.ts).

Decisions encoded here:
- Scope is THIS store's project. The table is shared across projects and `projectScopeFor` is how every
  other query scopes it, so a project's store-open repairs its own rows and leaves its siblings to theirs.
  A cross-project write from one project's boot would also be executed 24 times over.
- Heal only what can be PROVEN to be an array (`coerceTaskLogArray` unwraps at most two layers). Anything
  else goes into `unrepairable` and is reported untouched - guessing at history is worse than a loud count.
- `updated_at` is deliberately NOT bumped. It is the anchor for dwell, stall and admission-age measurements
  (RUFU-273 measured that an unconditional bump made a sweep retract its own finding), so a storage-shape
  repair must not move the clock the product measures.
- The heal writes its projections. A repair that rewrote `log` and left `timing_total_ms` / `log_recent` /
  `log_projection_at` alone produced a card whose badge disagreed with the history underneath it; see the
  FNXC block at the write for why the authorship stamp rides along while `updated_at` does not (RUFU-638).
- No run-audit emission: this emits nothing rather than emitting an event whose synthetic run id would be
  invented at boot. The durable record is the warn log plus the return value the caller can surface.
*/
export async function repairDoubleEncodedTaskLogsAsync(
  store: TaskStore,
): Promise<TaskLogShapeRepairResult> {
  const layer = store.getAsyncLayer();
  if (!layer) return EMPTY;
  // Same project-scope convention as the sibling maintenance primitives (`async-phantom-reservations.ts`):
  // an unscoped store is the legacy project bucket, NOT "skip the check". Returning early here would leave
  // exactly the rows that break reads unrepaired, and the harness/CLI hosts live in that bucket.
  const projectId = layer.projectId?.trim() || "__legacy_unscoped__";

  const rows = ((await layer.db.execute(sql`
    SELECT id, jsonb_typeof(log) AS shape, log::text AS raw
      FROM project.tasks
     WHERE project_id = ${projectId}
       AND jsonb_typeof(log) IN ('string', 'object', 'number', 'boolean')
  `)) ?? []) as unknown as Array<{ id: string; shape: string; raw: string | null }>;

  const result: TaskLogShapeRepairResult = { repaired: [], unrepairable: [] };
  for (const row of rows) {
    let healed: string | null = null;
    // Hoisted out of the `try` so the write below can derive from the SAME proven array it just stored.
    let entries: unknown[] | null = null;
    try {
      const parsed = coerceTaskLogArray(row.raw);
      if (parsed.length > 0) {
        entries = parsed;
        healed = JSON.stringify(parsed);
      }
    } catch {
      healed = null;
      entries = null;
    }
    if (healed === null || entries === null) {
      result.unrepairable.push(row.id);
      continue;
    }
    /*
    FNXC:TaskLogProjections 2026-12-05-01:59 (RUFU-638):
    THE HEAL AUTHORS ITS OWN PROJECTIONS. RUFU-615's invariant is that no statement writes `tasks.log`
    without writing `timing_total_ms`, `log_recent` and the `log_projection_at` authorship stamp in the SAME
    statement, because the columns answer for the log on every read that does not load it. This statement was
    the one LIVE offender: it is a raw SQL string, so the pairing guard's drizzle-shaped scan could not see
    it (RUFU-638 extended that scan, and the extended scan named this line). Before the fix the heal rewrote
    a poisoned `log` and the badge kept answering from the envelope derived from the poisoned copy - the card
    healed and its visible timing/recent-activity summary stayed wrong.

    Why the stamp belongs here even though RUFU-858's `updated_at` rule does not: `log_projection_at` is the
    witness `pickTaskLogEnvelope` compares against `task_log_rollup.computed_at`, and this write genuinely
    re-authored the row's own envelope - which is precisely what the column documents. Omitting it would not
    keep the heal neutral, it would hand the reader the rollup's answer for a log the rollup never saw.
    `updated_at` still stays untouched for RUFU-858's reason: it anchors dwell, stall and admission-age.

    Derivation is from the in-memory `entries`, never SQL-side: per-row jsonb expansion in the UPDATE is the
    shape RUFU-615 measured at 4.5-11.5 s of CPU and rejected permanently.
    */
    const projectionStamp = new Date().toISOString();
    await layer.db.execute(sql`
      UPDATE project.tasks
         SET log = ${healed}::jsonb,
             timing_total_ms = ${deriveTaskLogProjections(entries).timingTotalMs},
             log_recent = ${serializeTaskLogRecent(entries)}::jsonb,
             log_projection_at = ${projectionStamp}
       WHERE id = ${row.id}
         AND jsonb_typeof(log) = 'string'
    `);
    result.repaired.push(row.id);
  }

  if (result.repaired.length > 0 || result.unrepairable.length > 0) {
    // Ids and counts only; the poisoned payload itself is never logged.
    log.warn("Task log jsonb shape repair ran during store open", {
      phase: "init:task-log-shape-repair",
      repairedCount: result.repaired.length,
      unrepairableCount: result.unrepairable.length,
      unrepairableIds: result.unrepairable.slice(0, 20),
    });
  }
  return result;
}
