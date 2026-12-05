/*
FNXC:TaskLogProjections 2026-10-10-20:01 (RUFU-615):
THE WRITE PAIRING GUARD.

`tasks.timing_total_ms` and `tasks.log_recent` answer for `tasks.log` on every read that does not load
it — that is what lets a board refresh drop a 31 MB column. The columns are only trustworthy if NO SQL
statement can write `log` without writing its two projections in the same statement: a half-written
pair is a card whose badge silently disagrees with the history it came from, and nothing at runtime
would notice, because the reader cannot tell a fresh envelope from a stale one.

The full-row path gets this for free from the column descriptors in `persistence.ts`. The targeted
`UPDATE`s that bypass the descriptors must call `withTaskLogProjections(...)`, and this scan is what
keeps a future `tx.update(tasks).set({ log })` from being merged.

This asserts a CODE CONSTRUCT, not prose: it names the call site and refuses a statement shape, which
is what makes it a guard rather than a documentation test.

FNXC:TaskLogProjections 2026-12-05-00:59 (RUFU-638):
THE RAW-SQL LANE IS A NAMED SUBJECT TOO. The header above claimed "NO SQL statement", but the scan
below only matched the drizzle builder shape `.update(tasks) ... .set(<record>)`, so every statement
hand-written as a SQL string was invisible to it. Measured at planning time, three real statements
wrote the `log` column that way with no projections and no violation reported: two dead sync-lane
prepared statements (behind the `store.db` getter that throws unconditionally in backend mode) and ONE
LIVE writer, `repairDoubleEncodedTaskLogsAsync`, which runs on every store open, heals a poisoned
`project.tasks.log` and left `timing_total_ms` / `log_recent` / `log_projection_at` answering from the
poisoned copy. The claim was wider than the scan; the scan is what moved.

What "paired" means here is now the THREE columns `withTaskLogProjections` authors since RUFU-312, not
two: a raw statement counts as paired only when its window names `timing_total_ms`, `log_recent` AND
`log_projection_at`, because an envelope authored without a fresh stamp loses the reader's authorship
comparison (`pickTaskLogEnvelope` prefers `project.task_log_rollup.computed_at` whenever the row stamp
is absent or older), so a two-column "pair" would still let the board answer from a stale envelope.
The drizzle arm is untouched and keys on `withTaskLogProjections(`, which implies all three.
*/

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** `packages/core/src` — the file lives at `src/task-store/__tests__/`. */
const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** Repo root, so the raw arm can name an offender the way a reader greps for it. */
const REPO_ROOT = join(PACKAGE_ROOT, "../../..");
/** The packages that can author SQL against `project.tasks`. */
const SCAN_ROOTS = [".", "../../engine/src"].map((p) => join(PACKAGE_ROOT, p));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (name === "__tests__" || name.endsWith(".test.ts") || name.endsWith(".pg.test.ts")) continue;
    const st = statSync(full);
    if (st.isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/*
FNXC:TaskLogProjections 2026-12-05-00:59 (RUFU-638):
Shared by both arms. An FNXC note that MENTIONS `set({ log })` or an `UPDATE tasks SET log = ?` must
not be mistaken for one, and the tombstone idiom is the same one
`packages/engine/src/__tests__/legacy-tombstones.test.ts` uses, so the two guards strip alike.
*/
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/**
 * The statement text of every `... .update(tasks) ... .set(<object>)` call — the balanced-bracket slice
 * after `.set(`, which is the only place a column can be named. Comments are stripped so an FNXC note
 * that MENTIONS `set({ log })` cannot be mistaken for one.
 */
function taskUpdateStatements(src: string): string[] {
  const stripped = stripComments(src);
  const statements: Array<{ text: string; before: string }> = [];
  /*
  The table binding is reached as `tasks`, `tasksTable`, or `schema.project.tasks`, so the qualifier is
  optional. Requiring the final segment to BE `tasks*` keeps a `.update(otherTable)` out of the scan.
  */
  const re = /\.update\(\s*(?:[A-Za-z_$][\w$]*\.)*tasks[a-zA-Z_$]*\s*\)([\s\S]{0,4000}?)\.set\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    while (i < stripped.length && depth > 0) {
      const ch = stripped[i]!;
      if (ch === "(" || ch === "{" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
      i += 1;
    }
    /*
    `before` is the text that precedes THIS call, bounded to the record-building window a caller would
    plausibly write in. The bare-`values` shape below needs it: a file-scoped search would blame every
    `.set(values)` in the module for the one record that carries a log.
    */
    statements.push({ text: stripped.slice(start, i - 1), before: stripped.slice(Math.max(0, m.index - 3_000), m.index) });
  }
  return statements;
}

/* ------------------------------------------------------------------ *
 * THE RAW arm (RUFU-638).
 *
 * FNXC:TaskLogProjections 2026-12-05-00:59 (RUFU-638):
 * A hand-written SQL string names its columns in a place the drizzle arm cannot see, so this arm reads
 * the literals. The matcher is deliberately multiline-capable: the live offender writes
 * `UPDATE project.tasks` on one line and `SET log = ...` on the next, which is exactly the shape a
 * line-based grep hides and the reason the offender survived its own card's review. `\s` matches
 * newlines, so the same pattern catches both spellings.
 *
 * Known blind spot, named rather than pretended away:
 * `packages/core/src/task-store/task-id-integrity.ts` builds `SET ${assignments.join(", ")}` from
 * column descriptors, so no raw-text matcher can name its columns. It sits behind the same throwing
 * `store.db` getter as the two statements this card deletes and is tracked as its own follow-up.
 */

/** Case-insensitive, optional single-segment schema qualifier (`project.tasks`), multiline `\s`. */
const RAW_TASK_UPDATE_SOURCE = "UPDATE\\s+(?:[A-Za-z_$][\\w$]*\\.)?tasks\\s+SET";
/*
`\blog\b` is a WORD-BOUNDED match, never a substring test for "log": in regex the underscore is a word
character, so this matches `log = ?` and provably cannot match `log_recent = ?` or `logRecent`.
*/
const RAW_LOG_TARGET = /\blog\b\s*=/i;
/** What `withTaskLogProjections` authors (RUFU-312 onward); a raw statement must name all three. */
const RAW_PAIR_COLUMNS = ["timing_total_ms", "log_recent", "log_projection_at"] as const;
/** The window is bounded so a statement without WHERE or `;` cannot swallow the rest of the file. */
const RAW_WINDOW_MAX_CHARS = 400;

/**
 * Every raw `UPDATE tasks SET ...` in the source that writes the log column without naming all three
 * projection columns. Pure over in-memory text so the canary below can feed it shapes the repository
 * does not currently contain — the guard's claim is only as good as its demonstrated reach.
 */
function rawLogWriteViolations(src: string): string[] {
  const stripped = stripComments(src);
  const found: string[] = [];
  const re = new RegExp(RAW_TASK_UPDATE_SOURCE, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const rest = stripped.slice(m.index);
    // Statement window: up to WHERE, up to the first `;`, or a hard character bound — whichever is first.
    const whereAt = rest.search(/\bWHERE\b/i);
    const semiAt = rest.indexOf(";");
    const end = Math.min(
      whereAt >= 0 ? whereAt : Number.POSITIVE_INFINITY,
      semiAt >= 0 ? semiAt : Number.POSITIVE_INFINITY,
      RAW_WINDOW_MAX_CHARS,
    );
    const statement = rest.slice(0, Number.isFinite(end) ? end : RAW_WINDOW_MAX_CHARS);
    if (!RAW_LOG_TARGET.test(statement)) continue;
    const missing = RAW_PAIR_COLUMNS.filter((column) => !statement.includes(column));
    if (missing.length === 0) continue;
    found.push(statement);
  }
  return found;
}

/** Line label for a raw offender: the file as a reader greps it, plus the line the statement starts on. */
function rawSiteLabel(src: string, file: string, statement: string): string {
  const at = src.indexOf(statement.slice(0, 40));
  const line = at >= 0 ? src.slice(0, at).split("\n").length : 0;
  return `${relative(REPO_ROOT, file)}:${line}`;
}

/*
FNXC:TaskLogProjections 2026-12-05-02:25 (RUFU-638):
Grandfather list - and it is EMPTY, which is the state it was built to reach. Each entry names a raw
statement that writes the log column unpaired plus the change that retires it; the assertion below is
set EQUALITY, so a NEW offender fails and an entry whose code has already been fixed fails too - the
list cannot rot in either direction. Never shrink it in a commit that does not contain that fix.
RUFU-638 retired its three subjects one per commit: the live store-open heal (`async-task-log-shape.ts`)
gained its projections, and the two dead sync-lane prepared statements behind the throwing `store.db`
getter were deleted. The canary case below is what keeps the empty list honest: it proves the matcher
still fires on the exact shapes these files used to contain.
*/
const EXPECTED_RAW_LOG_WRITERS: Array<{ file: string; why: string }> = [];

describe("the log write seam always writes its projections", () => {
  const offenders: string[] = [];
  const covered: string[] = [];

  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(root)) {
      const src = readFileSync(file, "utf8");
      if (!src.includes(".update(")) continue;
      for (const { text: statement, before } of taskUpdateStatements(src)) {
        // `log` is written when it appears as an object key or a shorthand property, and only there —
        // `stallLog:` or `task.log` inside an expression is not the column.
        let writesLog = /(^|[{,\s])log\s*[:,]/.test(statement);
        /*
        A `.set(values)` that passes a locally-built record is the shape a literal scan cannot see, and
        `updateTaskAtomic` builds exactly one — `values.log = log` under an `if`. So a bare-`values`
        argument counts as a log write when the record is given a `log` AFTER its own declaration and
        before this call. Bounding at the declaration matters: three sibling functions in this module
        each build their own `const values`, and a file- or window-scoped search blames all of them for
        the one that carries a log — a guard with that false-positive rate gets switched off.
        */
        const bare = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(statement);
        if (bare && !writesLog) {
          const name = bare[1]!;
          const declarations = [...before.matchAll(new RegExp(`\\b(?:const|let)\\s+${name}\\b`, "g"))];
          const ownRecord = declarations.length
            ? before.slice(declarations[declarations.length - 1]!.index)
            : before;
          writesLog = new RegExp(`\\b${name}\\.\\s*log\\s*=`).test(ownRecord);
        }
        if (!writesLog) continue;
        // Name the line, not just the file: three of these sites in one module are indistinguishable
        // otherwise, and the last time this guard fired the fix went to the wrong `.set(values)`.
        const at = src.indexOf(statement.slice(0, 40));
        const line = at >= 0 ? src.slice(0, at).split("\n").length : 0;
        const rel = `${relative(join(PACKAGE_ROOT, ".."), file)}:${line}`;
        if (statement.includes("withTaskLogProjections(")) covered.push(rel);
        else offenders.push(rel);
      }
    }
  }

  const rawOffenderSites: string[] = [];
  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(root)) {
      const src = readFileSync(file, "utf8");
      for (const statement of rawLogWriteViolations(src)) {
        rawOffenderSites.push(rawSiteLabel(src, file, statement));
      }
    }
  }
  const rawOffenderFiles = [...new Set(rawOffenderSites.map((site) => site.split(":")[0]!))].sort();
  const expectedRawFiles = EXPECTED_RAW_LOG_WRITERS.map((entry) => entry.file).sort();

  it("finds the raw task-log UPDATEs and every one of them derives the pair", () => {
    expect(
      offenders,
      `These statements write project.tasks.log without withTaskLogProjections(...), so ` +
      `timing_total_ms/log_recent go stale and a log-free read answers from the old envelope: ${offenders.join(", ")}`,
    ).toEqual([]);
    // The guard is only worth something if it still has subjects: a refactor that renamed the table
    // binding would silently empty the scan and report a clean board.
    expect(covered.length, "the scan found no wrapped task-log UPDATE at all — it has stopped matching").toBeGreaterThan(0);
  });

  it("keeps the raw UPDATE tasks SET lane inside its named-subject list", () => {
    /*
    Equality in both directions (RUFU-638): an unlisted offender fails, and an entry whose statement has
    already been repaired or deleted fails too, so the grandfather list cannot rot into a permanent
    exemption. The detail sites ride in the message because a file with two offenders must say which.
    */
    expect(
      rawOffenderFiles,
      `Raw statements write project.tasks.log without all three projections ` +
      `(${RAW_PAIR_COLUMNS.join(", ")}). Sites: ${rawOffenderSites.join(", ")}. ` +
      `Named subjects still open: ${EXPECTED_RAW_LOG_WRITERS.map((e) => `${e.file} — ${e.why}`).join(" | ")}`,
    ).toEqual(expectedRawFiles);
    // A retired statement may not stay on the list: three listed names must mean three real sites.
    expect(
      rawOffenderSites.length,
      `the raw arm found ${rawOffenderSites.length} statement(s) but ${expectedRawFiles.length} file(s) are listed — ` +
      `drop the name in the same commit that fixes the statement: ${rawOffenderSites.join(", ")}`,
    ).toBe(expectedRawFiles.length);
  });

  /*
  FNXC:TaskLogProjections 2026-12-05-00:59 (RUFU-638):
  THE CANARY. The repo assertion above proves the lane is clean; it cannot prove the matcher still
  FIRES — an empty scan and a dead scan look identical, which is the failure the drizzle arm already
  guards against with its covered-subjects count. These fixtures are in-memory precisely so they can
  contain the shapes the repository must NOT contain, including the multi-line schema-qualified one
  that hid the live offender from a line-based grep.
  */
  it("flags every raw shape that was previously invisible, and only those", () => {
    const FLAGGED: Record<string, string> = {
      "single-line sync prepared statement": [
        'const n = store.db.prepare("UPDATE tasks SET dependencies = ?, blockedBy = ?, status = ?, log = ?, updatedAt = ? WHERE id = ?")',
        "  .run(deps, blocked, status, logJson, ts, id);",
      ].join("\n"),
      "multi-line schema-qualified pg template (the shape that hid the live offender)": [
        "await layer.db.execute(sql`",
        "  UPDATE project.tasks",
        "     SET log = ${healed}::jsonb",
        "   WHERE id = ${row.id}",
        "     AND jsonb_typeof(log) = 'string'",
        "`);",
      ].join("\n"),
      "paired except for the authorship stamp (a two-column pair still answers from a stale envelope)": [
        "await layer.db.execute(sql`",
        "  UPDATE project.tasks",
        "     SET log = ${healed}::jsonb,",
        "         timing_total_ms = ${timing},",
        "         log_recent = ${recent}::jsonb",
        "   WHERE id = ${row.id}",
        "`);",
      ].join("\n"),
    };
    const CLEAN: Record<string, string> = {
      "the same multi-line statement with all three projections": [
        "await layer.db.execute(sql`",
        "  UPDATE project.tasks",
        "     SET log = ${healed}::jsonb,",
        "         timing_total_ms = ${timing},",
        "         log_recent = ${recent}::jsonb,",
        "         log_projection_at = ${stamp}",
        "   WHERE id = ${row.id}",
        "`);",
      ].join("\n"),
      "an unrelated clear on the same table": [
        'this.db.prepare("UPDATE tasks SET missionId = NULL, sliceId = NULL WHERE id = ?").run(link.taskId);',
      ].join("\n"),
      "a statement that names the projection but never the log column": [
        'store.db.prepare("UPDATE tasks SET log_recent = ?::jsonb, timing_total_ms = ?, log_projection_at = ? WHERE id = ?")',
        "  .run(recent, timing, stamp, id);",
      ].join("\n"),
      "the offender text inside a block comment": [
        "/*",
        "FNXC:TaskLogShape 2026-11-02-19:05:",
        'The deleted lane used store.db.prepare("UPDATE tasks SET dependencies = ?, log = ?, updatedAt = ? WHERE id = ?").',
        "*/",
        "export const kept = 1;",
      ].join("\n"),
      "a different table that starts with the same letters": [
        "await layer.db.execute(sql`UPDATE task_log_rollup SET computed_at = ${stamp} WHERE task_id = ${id}`);",
      ].join("\n"),
    };

    for (const [name, fixture] of Object.entries(FLAGGED)) {
      expect(rawLogWriteViolations(fixture), `canary shape must be caught: ${name}`).toHaveLength(1);
    }
    for (const [name, fixture] of Object.entries(CLEAN)) {
      expect(rawLogWriteViolations(fixture), `clean shape must not be flagged: ${name}`).toEqual([]);
    }
  });

  it("keeps the two derived columns on the descriptor path that writes the full row", () => {
    const persistence = readFileSync(join(PACKAGE_ROOT, "task-store/persistence.ts"), "utf8");
    // Structural, not prose: the descriptors are the ONLY place a full-row write names these columns,
    // so a missing descriptor means an INSERT writes `log` with no projection at all.
    expect(persistence).toMatch(/defineTaskColumn\(\s*"timingTotalMs"/);
    expect(persistence).toMatch(/defineTaskColumn\(\s*"logRecent"/);
    expect(persistence).toMatch(/logRecent/);
  });

  it("ships the SQL counterpart the backfill and the equivalence proof both depend on", () => {
    const migration = readFileSync(
      join(PACKAGE_ROOT, "postgres/migrations/0092_rufu_615_task_log_projections.sql"),
      "utf8",
    );
    expect(migration).toContain("project.fusion_task_log_projections");
    expect(migration).toContain("timing_total_ms double precision");
    expect(migration).toContain("log_recent jsonb");
    /*
    `timing_total_ms` is `double precision`, never `bigint`: `computeTimedExecutionMs` sums fractional
    milliseconds, and an integer column would round the figure the board chip displays.
    */
    expect(migration).not.toMatch(/timing_total_ms\s+bigint/);
  });
});
