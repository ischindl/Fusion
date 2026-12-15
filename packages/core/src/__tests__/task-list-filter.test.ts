import { describe, expect, it } from "vitest";
import { applyTaskListNarrowing, type TaskListNarrowingResult } from "../tasks/task-list-filter.js";
import { applyTaskListNarrowing as barrelApplyTaskListNarrowing } from "../index.js";

/*
FNXC:TaskListNarrowingHonesty 2026-12-15-01:05 (RUFU-1338):
Each case below is one bullet of the helper's written contract. The three fn_task_list copies that had no
filtering at all now execute this helper, so the contract - not each copy's private reading of it - is
what the hint "narrow with column/limit" promises.
*/

type Row = { id: string; column: string };

const ROWS: Row[] = [
  { id: "FN-1", column: "todo" },
  { id: "FN-2", column: "in-review" },
  { id: "FN-3", column: "todo" },
  { id: "FN-4", column: "done" },
  { id: "FN-5", column: "in-review" },
];

describe("applyTaskListNarrowing", () => {
  it("is re-exported from the package barrel", () => {
    expect(barrelApplyTaskListNarrowing).toBe(applyTaskListNarrowing);
  });

  it("filters rows by exact column match", () => {
    const result: TaskListNarrowingResult<Row> = applyTaskListNarrowing(ROWS, { column: "in-review" });
    expect(result.rows).toEqual([
      { id: "FN-2", column: "in-review" },
      { id: "FN-5", column: "in-review" },
    ]);
    expect(result.matchedTotal).toBe(2);
    expect(result.totalActive).toBe(ROWS.length);
    expect(result.appliedColumn).toBe("in-review");
    expect(result.appliedLimit).toBeUndefined();
  });

  it("treats column as a free string: a renamed lane is a valid value, not the enum", () => {
    const renamed = [{ id: "R-1", column: "signoff" }];
    const result = applyTaskListNarrowing(renamed, { column: "signoff" });
    expect(result.rows).toEqual(renamed);
    expect(result.matchedTotal).toBe(1);
  });

  it("an unknown column yields empty rows with totalActive > 0", () => {
    /* This is what lets a caller distinguish "this lane is empty" from "that lane does not exist". */
    const result = applyTaskListNarrowing(ROWS, { column: "nonexistent" });
    expect(result.rows).toEqual([]);
    expect(result.matchedTotal).toBe(0);
    expect(result.totalActive).toBe(ROWS.length);
    expect(result.appliedColumn).toBe("nonexistent");
  });

  it("caps rows at limit while matchedTotal counts before the cap", () => {
    const result = applyTaskListNarrowing(ROWS, { limit: 2 });
    expect(result.rows.map((row) => row.id)).toEqual(["FN-1", "FN-2"]);
    expect(result.matchedTotal).toBe(ROWS.length);
    expect(result.totalActive).toBe(ROWS.length);
    expect(result.appliedLimit).toBe(2);
  });

  it("combines column and limit: cap applies AFTER the filter, matchedTotal before it", () => {
    const result = applyTaskListNarrowing(ROWS, { column: "todo", limit: 1 });
    expect(result.rows).toEqual([{ id: "FN-1", column: "todo" }]);
    expect(result.matchedTotal).toBe(2);
    expect(result.appliedLimit).toBe(1);
  });

  it("an omitted limit means NO cap: every row survives", () => {
    const withoutOpts = applyTaskListNarrowing(ROWS);
    const withUndefined = applyTaskListNarrowing(ROWS, { column: undefined, limit: undefined });
    expect(withoutOpts.rows).toEqual(ROWS);
    expect(withoutOpts.matchedTotal).toBe(ROWS.length);
    expect(withoutOpts.appliedColumn).toBeUndefined();
    expect(withoutOpts.appliedLimit).toBeUndefined();
    expect(withUndefined.rows).toEqual(ROWS);
  });

  it("treats a non-finite or sub-1 limit as omitted, never as an empty result", () => {
    for (const limit of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = applyTaskListNarrowing(ROWS, { limit });
      expect(result.rows, String(limit)).toEqual(ROWS);
      expect(result.appliedLimit, String(limit)).toBeUndefined();
    }
  });

  it("an empty board stays empty with named totals", () => {
    const result = applyTaskListNarrowing([], { column: "todo", limit: 5 });
    expect(result.rows).toEqual([]);
    expect(result.matchedTotal).toBe(0);
    expect(result.totalActive).toBe(0);
  });

  it("returns a fresh array so a caller's slice cannot alias the input", () => {
    const result = applyTaskListNarrowing(ROWS, {});
    expect(result.rows).not.toBe(ROWS);
    expect(result.rows).toEqual(ROWS);
  });
});