/*
FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803 — a searched row carried every wide column):
`fn_task_search` asked for a slim read and no field declaration, which means "every wide field", so the
search hydrator transferred `summary`, `steps`, `attachments`, `workflowStepResults` and `comments` for
every hit AND read each hit's `PROMPT.md` from disk. The listing prints `id`, `column`, a label derived
from `title`/`description`, and `dependencies` — three of those are always-selected columns and the fourth
is the only wide field worth naming.

THIS FILE HOLDS THE COLUMN-SET CLAIM; `postgres/search-tasks-field-declaration.pg.test.ts` holds the two
claims that cannot be made without a database: the EXECUTED search SELECT, and the counted
`parseStepsFromPrompt` differential (declared = 0, undeclared > 0). Splitting them that way is not tidiness
— the parse gate sits inside `searchTasksImpl`, whose only runnable form is a real async data layer, and a
fake good enough to answer it would be a second store pretending to be the first.

Both files exist because deleting the gate and deleting the READ look identical from the outside. The
differential in the pg file is what distinguishes them: an undeclared search must still parse.
*/
import { describe, expect, it } from "vitest";
import {
  resolveLiveTaskRowProjection,
  normalizeTaskListReadFields,
  TASK_LIST_READ_FIELD_COLUMNS,
  TASK_READ_PROJECTION,
  type TaskListReadField,
} from "../task-store/async/async-persistence.js";
import { declaredSearchProjection } from "../task-store/async/async-search.js";

/** The one declaration the agent board reads make: the only wide field their printed row consumes. */
const BOARD_READ_FIELDS: readonly TaskListReadField[] = ["description"];

/** Wide columns a declared board read must stop transferring. */
const DROPPED_FIELDS: readonly TaskListReadField[] = [
  "summary",
  "steps",
  "attachments",
  "workflowStepResults",
  "comments",
  "source",
];

describe("RUFU-803 declared search read column set", () => {
  it("a declared search read drops every wide column the listing does not print", () => {
    const declared = declaredSearchProjection({ fields: BOARD_READ_FIELDS });
    const declaredColumns = new Set(Object.keys(declared));

    for (const field of DROPPED_FIELDS) {
      // Non-vacuous: the undeclared row really does carry these, so an absent key here is a dropped
      // column rather than a column that never existed.
      expect(Object.keys(TASK_READ_PROJECTION)).toEqual(
        expect.arrayContaining([...resolveFieldColumns(field)]),
      );
      for (const column of resolveFieldColumns(field)) {
        expect(declaredColumns.has(column), `declared search still selects ${column}`).toBe(false);
      }
    }
  });

  it("a declared search read still selects the columns the printed row is built from", () => {
    const declaredColumns = new Set(Object.keys(declaredSearchProjection({ fields: BOARD_READ_FIELDS })));
    // `description` is the one wide field declared; the rest are always-selected and NOT declarable, so a
    // declaration can never accidentally starve the formatter of them.
    for (const column of ["description", "id", "column", "title", "dependencies"]) {
      expect(declaredColumns.has(column), `declared search dropped ${column}`).toBe(true);
    }
  });

  it("the search read asks the SAME projection function the list read asks", () => {
    /*
    One declaration, one spelling, one resolver. If the search reader grew its own column arithmetic, this
    is the assertion that would notice — the two must be the identical object, not two equal-looking maps.
    */
    expect(declaredSearchProjection({ fields: BOARD_READ_FIELDS })).toBe(
      resolveLiveTaskRowProjection({ fields: BOARD_READ_FIELDS }),
    );
  });

  it("`[]` and absent stay different meanings across both readers", () => {
    // `[]` is "no wide fields at all"; absent is "wide". If the search reader collapsed them, an agent
    // read that declared nothing would silently be served the narrowest row.
    expect(normalizeTaskListReadFields([])).toBe("none");
    expect(normalizeTaskListReadFields(undefined)).toBe("wide");
    const emptyDeclaration = new Set(Object.keys(declaredSearchProjection({ fields: [] })));
    for (const field of [...DROPPED_FIELDS, "log" as TaskListReadField]) {
      for (const column of resolveFieldColumns(field)) expect(emptyDeclaration.has(column)).toBe(false);
    }
    expect(emptyDeclaration.has("id")).toBe(true);
  });

  it("an undeclared read is never routed through the declared projection", () => {
    /*
    The projection objects a reader would fall back to differ from today's search row: `TASK_SLIM_PROJECTION`
    drops `log`, and BOTH drop `searchVector`. `log` is what a searched card's `timedExecutionMs` is computed
    from today, so sending undeclared callers through the projection would silently change the author of an
    unrelated dashboard field. The declared branch is the only branch that may use it — which is why
    `declaredSearchProjection` takes a REQUIRED `fields`.
    */
    expect(declaredSearchProjection.length).toBe(1);
    expect(resolveLiveTaskRowProjection({ fields: BOARD_READ_FIELDS, excludeLog: true })).not.toBe(
      resolveLiveTaskRowProjection({ fields: BOARD_READ_FIELDS }),
    );
    // And `excludeLog` may not be bought back by a declaration that names `log`.
    expect(
      Object.keys(resolveLiveTaskRowProjection({ fields: ["log", "description"], excludeLog: true })),
    ).not.toContain("log");
  });
});

/** The task-table columns one declared field name owns — read from the reader's own table. */
function resolveFieldColumns(field: TaskListReadField): readonly string[] {
  return TASK_LIST_READ_FIELD_COLUMNS[field];
}
