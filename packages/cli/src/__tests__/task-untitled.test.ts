/**
 * FNXC:TaskTitleCensus 2026-11-25-16:05 (RUFU-864):
 * `fn task untitled [--fix] [--json] [--all]` is the answer to the question the operator could only ask
 * of SQL: "how many cards still have no name, and which ones?". Measured 2026-11-02 on the RunFusion
 * board, 82 of 772 rows (11 %) carried `coalesce(title,'')=''`, six of them 25-46 KB of specification,
 * and a listing row with no text cannot be dispositioned - which is how 26 stale-paused cards stayed
 * stuck while somebody read the list.
 *
 * The file is split deliberately:
 *  - the CENSUS half is pure (classify / select / format) and runs on every machine, which is what makes
 *    the nine title-by-body combinations from the incident verifiable without a database;
 *  - the REMEDIATION half writes real rows through `store.updateTask` under the PostgreSQL harness,
 *    because idempotence, the concurrent-title guard, and `--all`'s tombstone visibility are properties
 *    of the stored row and cannot be asserted against a fixture.
 *
 * The legacy shapes cannot be seeded through `createTask` any more: Step 1's create floor names every new
 * row. They are seeded through the update seam's blank-clear semantics instead, which Ruling A left
 * untouched on purpose, so a fixture that needs the old state says so out loud.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { pgDescribe } from "../../../core/src/__test-utils__/pg-test-harness.js";
import { deriveCreateTaskTitleFloor } from "@fusion/core";
import { createPgExtensionHarness } from "./pg-extension-harness.js";

const resolveProjectMock = vi.hoisted(() => vi.fn());
const closeProjectStoreMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  closeProjectStore: closeProjectStoreMock,
  asLocalProjectContext: (store: unknown) => ({
    projectId: process.cwd(),
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    resolvedFrom: "cwd-fallback",
    store,
  }),
}));

import {
  classifyBlankTaskTitle,
  findDuplicateDerivedTitles,
  formatUntitledTaskRows,
  runTaskUntitled,
  selectUntitledTaskRows,
  untitledCanonicalTitle,
  verdictUntitledFixWrite,
  type UntitledTaskRow,
} from "../commands/task.js";

const pgTest = pgDescribe;

/** One section of a generated specification: a heading line plus a sentence that can be derived. */
const SPEC_SECTION = (index: number) =>
  `## Section ${index}\n\nRequirement ${index} describes what ListView at packages/dashboard/app/components/ListView-${index}.tsx must render, `
  + `guarded by identifier labelFloorGuard${index}.\n`;

/** The body size the incident reported: the six largest blank-title cards measured 25-46 KB. */
const SPEC_SHAPED_BODY = Array.from({ length: 340 }, (_, index) => SPEC_SECTION(index)).join("\n");

/** A body the store accepts (non-empty) from which no label line can be derived. */
const NON_DERIVABLE_BODY = "```\n$ ls -la\ntotal 0\n```";

function censusRow(overrides: Partial<Parameters<typeof selectUntitledTaskRows>[0][number]> = {}) {
  return {
    id: "RUFU-8640",
    title: null as string | null,
    description: "",
    column: "todo",
    ...overrides,
  };
}

function summary(overrides: Partial<Parameters<typeof formatUntitledTaskRows>[1]> = {}) {
  return {
    fix: false,
    fixedIds: new Set<string>(),
    remaining: 0,
    duplicates: [] as string[],
    normalized: [] as { id: string; proposed: string; stored: string }[],
    failures: [] as { id: string; error: string }[],
    ...overrides,
  };
}

describe("fn task untitled - the census half (no database)", () => {
  it("names all three blank title shapes and calls a real title no shape", () => {
    expect(classifyBlankTaskTitle(null)).toBe("absent");
    expect(classifyBlankTaskTitle(undefined)).toBe("absent");
    expect(classifyBlankTaskTitle("")).toBe("empty");
    expect(classifyBlankTaskTitle("   ")).toBe("whitespace");
    expect(classifyBlankTaskTitle("\t\n")).toBe("whitespace");
    expect(classifyBlankTaskTitle("A card with a name")).toBeNull();
    expect(classifyBlankTaskTitle("  A card with a name  ")).toBeNull();
  });

  it("censuses only the blank rows and keeps every shape distinguishable", () => {
    const rows = selectUntitledTaskRows([
      censusRow({ id: "RUFU-1", title: null }),
      censusRow({ id: "RUFU-2", title: "" }),
      censusRow({ id: "RUFU-3", title: "   " }),
      censusRow({ id: "RUFU-4", title: "Named card" }),
    ]);

    expect(rows.map((row) => [row.id, row.titleState])).toEqual([
      ["RUFU-1", "absent"],
      ["RUFU-2", "empty"],
      ["RUFU-3", "whitespace"],
    ]);
  });

  it("derives the name from the body's first sentence, never from its heading", () => {
    const [row] = selectUntitledTaskRows([censusRow({ description: SPEC_SHAPED_BODY })]);

    expect(row.derivedTitle).toContain("Requirement 0 describes");
    expect(row.derivedTitle).not.toContain("## Section 0");
  });

  it("names a card whose body holds nothing derivable by its own id, not by a shared sentinel", () => {
    // "Untitled task" is what 82 rows actually contained: identical on every row, so it identified none.
    const [empty, whitespace] = selectUntitledTaskRows([
      censusRow({ id: "RUFU-101", description: "" }),
      censusRow({ id: "RUFU-102", description: "   \n\t  " }),
    ]);

    expect([empty.derivedTitle, whitespace.derivedTitle]).toEqual(["RUFU-101", "RUFU-102"]);
  });

  it("keeps a heading's words rather than its markers, and reserves the id for a body with no words", () => {
    const [headingOnly] = selectUntitledTaskRows([censusRow({ id: "RUFU-103", description: "## Pôvodný popis\n\n   " })]);

    // Measured against core's derivation: the markdown structure is dropped, the words it wrapped are kept.
    expect(headingOnly.derivedTitle).toBe("Pôvodný popis");
    expect(headingOnly.derivedTitle).not.toMatch(/^\s{0,3}#/);
    expect(headingOnly.derivedTitle).not.toBe("Untitled task");
  });

  it("keeps the derived label bounded for a 46 KB body while reporting the true body size", () => {
    expect(SPEC_SHAPED_BODY.length).toBeGreaterThanOrEqual(40_000);

    const [row] = selectUntitledTaskRows([censusRow({ description: SPEC_SHAPED_BODY })]);

    expect(row.bodyChars).toBe(SPEC_SHAPED_BODY.length);
    expect(row.derivedTitle.length).toBeLessThanOrEqual(60);
    expect(row.derivedTitle).not.toMatch(/[\r\n]/);
  });

  it("carries the tombstone state so --all can say what it included", () => {
    const [live, deleted, archived] = selectUntitledTaskRows([
      censusRow({ id: "RUFU-201" }),
      censusRow({ id: "RUFU-202", deletedAt: "2026-11-02T00:00:00.000Z" }),
      censusRow({ id: "RUFU-203", lifecycle: "archived" }),
    ]);

    expect([live.lifecycle, deleted.lifecycle, archived.lifecycle]).toEqual(["live", "deleted", "archived"]);
  });

  it("collects derived titles that repeat without collapsing the rows", () => {
    const rows = selectUntitledTaskRows([
      censusRow({ id: "RUFU-301", description: "Same opening sentence for two cards." }),
      censusRow({ id: "RUFU-302", description: "Same opening sentence for two cards." }),
      censusRow({ id: "RUFU-303", description: "A different opening sentence entirely." }),
    ]);

    expect(rows).toHaveLength(3);
    const duplicates = findDuplicateDerivedTitles(rows);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toContain("Same opening sentence");
  });

  it("renders a table that carries the id and the derived name and never the body", () => {
    const rows = selectUntitledTaskRows([censusRow({ id: "RUFU-401", description: SPEC_SHAPED_BODY })]);
    const printed = formatUntitledTaskRows(rows, summary({ remaining: 1 })).join("\n");

    expect(printed).toContain("RUFU-401");
    expect(printed).toContain("Requirement 0 describes");
    expect(printed).toContain(`${SPEC_SHAPED_BODY.length} chars`);
    // The complaint this command exists to answer was that nobody reads 46 KB in a row.
    expect(printed).not.toContain(SPEC_SHAPED_BODY.slice(0, 500));
    for (const line of printed.split("\n")) {
      expect(line.length).toBeLessThan(400);
    }
  });

  it("points at --fix when it was run as a query and reports the outcome when it was not", () => {
    const rows: UntitledTaskRow[] = [
      { id: "RUFU-501", column: "todo", lifecycle: "live", titleState: "empty", bodyChars: 12, derivedTitle: "First sentence" },
    ];

    const asQuery = formatUntitledTaskRows(rows, summary({ remaining: 1 })).join("\n");
    expect(asQuery).toContain("Cards with a blank title: 1");
    expect(asQuery).toContain("fn task untitled --fix");

    const asFix = formatUntitledTaskRows(rows, summary({ fix: true, fixedIds: new Set(["RUFU-501"]), remaining: 0 })).join("\n");
    expect(asFix).toContain("Named 1 of 1 card(s)");
    expect(asFix).toContain("named");
    expect(asFix).not.toContain("fn task untitled --fix` to name");
  });

  it("warns about a duplicate derived name and still counts the card as named", () => {
    const rows: UntitledTaskRow[] = [
      { id: "RUFU-601", column: "done", lifecycle: "live", titleState: "empty", bodyChars: 12, derivedTitle: "Shared name" },
      { id: "RUFU-602", column: "done", lifecycle: "live", titleState: "whitespace", bodyChars: 12, derivedTitle: "Shared name" },
    ];

    const printed = formatUntitledTaskRows(rows, {
      ...summary({ fix: true, fixedIds: new Set(["RUFU-601", "RUFU-602"]), remaining: 0 }),
      duplicates: ["Shared name"],
    }).join("\n");

    expect(printed).toContain("WARNING");
    expect(printed).toContain("fn task rename");
    expect(printed).toContain("Named 2 of 2 card(s)");
    expect(printed).toContain("They were written anyway");

    // The same warning must not claim a write in the mode that performs none.
    const asQuery = formatUntitledTaskRows(rows, {
      ...summary({ remaining: 2 }),
      duplicates: ["Shared name"],
    }).join("\n");
    expect(asQuery).toContain("would repeat another card's opening sentence once fixed");
    expect(asQuery).not.toContain("They were written anyway");
  });

  it("says there is nothing to remediate when the census is clean", () => {
    const printed = formatUntitledTaskRows([], summary()).join("\n");

    expect(printed).toContain("No card carries a blank title");
  });

  /*
  FNXC:TaskTitleCensus 2026-11-25-20:45 (RUFU-864):
  The first live `--fix` run here wrote 76 titles and reported 5 of them as FAILED while also reporting
  `0 still carry no title`, because the store canonically removes a token naming ANOTHER card from a
  title (RUFU-730) and the command had judged its own write by byte equality with what it proposed. The
  two halves below pin the repair: the census proposes what will actually be stored, and the verdict
  distinguishes "named" from "renamed by the store" from "still blank".
  */
  it("proposes the title the store will hold, not one it will silently shorten", () => {
    const foreignIdBody = "FN-900111 has sat in-review with status failed since October and nobody owns it.";

    // Raw derivation carries the cross-card reference; the census proposal must not.
    expect(deriveCreateTaskTitleFloor(foreignIdBody, "RUFU-8640")).toContain("FN-900111");
    const [row] = selectUntitledTaskRows([censusRow({ id: "RUFU-8640", description: foreignIdBody })]);
    expect(row.derivedTitle).not.toContain("FN-900111");
    expect(row.derivedTitle.trim().length).toBeGreaterThan(0);

    // A body whose only candidate line IS the foreign reference collapses to nothing once canonically
    // shortened, so the proposal falls back to the card's own id - the one title the strip never removes.
    expect(untitledCanonicalTitle("FN-900111", "RUFU-8641")).toBe("RUFU-8641");
    // A card's own id in its body is not drift, so that name survives untouched.
    expect(untitledCanonicalTitle("RUFU-8642 needs a title of its own", "RUFU-8642")).toContain("RUFU-8642");
  });

  it("judges a fix write by the stored row: named, renamed by the store, or still blank", () => {
    expect(verdictUntitledFixWrite("Derived name", "Derived name")).toEqual({ kind: "named", stored: "Derived name" });
    // A differing non-blank is the store's canonicalisation - a note, never a failure.
    expect(verdictUntitledFixWrite("FN-900111 has sat", "has sat")).toEqual({ kind: "normalized", stored: "has sat" });
    // Only a row that still carries no name is a failure the operator can act on.
    expect(verdictUntitledFixWrite("Derived name", "").kind).toBe("still-blank");
    expect(verdictUntitledFixWrite("Derived name", "   ").kind).toBe("still-blank");
    expect(verdictUntitledFixWrite("Derived name", null)).toEqual({ kind: "still-blank", stored: null });
    expect(verdictUntitledFixWrite("Derived name", undefined)).toEqual({ kind: "still-blank", stored: null });
  });

  it("reports a store-rewritten title as a note naming the stored name, not as a failure", () => {
    const rows: UntitledTaskRow[] = [
      { id: "RUFU-610", column: "done", lifecycle: "live", titleState: "absent", bodyChars: 80, derivedTitle: "FN-900111 has sat in-review" },
    ];

    const printed = formatUntitledTaskRows(rows, summary({
      fix: true,
      fixedIds: new Set(["RUFU-610"]),
      remaining: 0,
      normalized: [{ id: "RUFU-610", proposed: "FN-900111 has sat in-review", stored: "has sat in-review" }],
    })).join("\n");

    // One stdout must not both name the card and call it a failure: the census re-measured 0 remaining.
    expect(printed).toContain("Named 1 of 1 card(s)");
    expect(printed).toContain("0 still carry no title");
    expect(printed).toContain('NOTE RUFU-610: the store rewrote the title as it saved it - the row reads "has sat in-review".');
    expect(printed).not.toContain("FAILED");
    // The card is a `named` row in the table, exactly like a card whose title was stored verbatim.
    expect(printed).toContain("absent (named)");
  });

  it("remediates through store.updateTask and issues no SQL of its own", () => {
    const source = readFileSync(new URL("../commands/task.ts", import.meta.url), "utf8");
    const start = source.indexOf("export async function runTaskUntitled");
    const body = source.slice(start, source.indexOf("export async function runTaskUpdate", start));

    expect(start).toBeGreaterThan(0);
    expect(body).toContain("context.store.updateTask(");
    // Acceptance 3 is a board query, not a schema edit: no raw SQL, no task-directory file writes.
    expect(body).not.toMatch(/pool\.query|Bun\.sql|UPDATE\s+tasks/i);
    expect(body).not.toMatch(/writeFileSync|appendFileSync|rmSync|mkdirSync/);
  });
});

pgTest("fn task untitled (runTaskUntitled)", () => {
  const h = createPgExtensionHarness("fn-task-untitled");

  beforeAll(h.beforeAll);
  beforeEach(async () => {
    await h.beforeEach();
    resolveProjectMock.mockResolvedValue({
      store: h.store(),
      projectId: h.rootDir(),
      projectPath: h.rootDir(),
      projectName: "test",
      isRegistered: false,
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    resolveProjectMock.mockReset();
    closeProjectStoreMock.mockClear();
    await h.afterEach();
  });
  afterAll(h.afterAll);

  /**
   * Seed a card in the pre-RUFU-864 shape. `createTask` now floors a missing title, so the blank column
   * is authored through the update seam - the route the 82 legacy rows took - and the census is asserted
   * to catch WHICHEVER blank shape the seam lands on (a clear may store NULL or ""), because which of
   * them a given row carries is history, not intent.
   */
  async function legacyBlankTask(description: string, title: string | null = "   ") {
    const store = h.store();
    const created = await store.createTask({
      title: "Temporary name",
      description,
      column: "todo",
    });
    await store.updateTask(created.id, { title: title ?? "" });
    return store.getTask(created.id);
  }

  /** Run the command and read the exit code it chose, failing loudly on any other throw. */
  async function captureExit(run: () => Promise<unknown>): Promise<{ code: number | undefined; printed: string }> {
    const log = vi.mocked(console.log);
    log.mockClear();
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code ?? "none"}`);
    }) as never);

    let code: number | undefined;
    try {
      await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const match = /^process\.exit:(\d+|none)$/.exec(message);
      if (!match) throw error;
      code = match[1] === "none" ? undefined : Number(match[1]);
    } finally {
      exit.mockRestore();
    }
    return { code, printed: log.mock.calls.map((call) => call.join(" ")).join("\n") };
  }

  it("counts the blank-title cards and exits 1 while any remain", async () => {
    await legacyBlankTask("Cards must be identifiable in a listing.");
    await legacyBlankTask(SPEC_SHAPED_BODY);
    const named = await h.store().createTask({ title: "A named card", description: "Nothing to census here." });

    const { code, printed } = await captureExit(() => runTaskUntitled());

    expect(code).toBe(1);
    expect(printed).toContain("Cards with a blank title: 2");
    expect(printed).toContain("fn task untitled --fix");
    expect(printed).not.toContain(named.id);
  });

  it("names every blank card from its body with --fix and exits 0 once none remain", async () => {
    const whitespace = await legacyBlankTask("Operátor musí vidieť, ktorá karta ktorá je.");
    const spec = await legacyBlankTask(SPEC_SHAPED_BODY);

    const fix = await captureExit(() => runTaskUntitled({ fix: true }));
    expect(fix.code).toBe(0);
    expect(fix.printed).toContain("Named 2 of 2 card(s)");

    const store = h.store();
    /*
    The stored title is core's derived label, and the derivation drops terminal punctuation (measured:
    `deriveCreateTaskTitleFloor("Operátor musí vidieť, ktorá karta ktorá je.")` answers without the final
    dot). The assertions below therefore state the derived form, not the sentence that was typed - the
    point being that a remediated row is named the SAME way a row born after RUFU-864 is named.
    */
    expect((await store.getTask(whitespace.id))!.title).toBe("Operátor musí vidieť, ktorá karta ktorá je");
    expect((await store.getTask(spec.id))!.title).toContain("Requirement 0 describes");
    // The durable write is what the census reports, not a value the command kept in memory.
    expect((await store.getTask(spec.id))!.title!.length).toBeLessThanOrEqual(60);
  });

  it("is idempotent: a second --fix pass finds nothing and writes nothing", async () => {
    const blank = await legacyBlankTask("Druhý priebeh nesmie nič prepísať.");
    await captureExit(() => runTaskUntitled({ fix: true }));
    const afterFirstPass = (await h.store().getTask(blank.id))!.title;

    const second = await captureExit(() => runTaskUntitled({ fix: true }));

    expect(second.code).toBe(0);
    expect(second.printed).toContain("No card carries a blank title");
    expect((await h.store().getTask(blank.id))!.title).toBe(afterFirstPass);
  });

  it("names a blank card whose body holds nothing derivable by its own id", async () => {
    // A body of zero characters is not a reachable row (the store requires a description), so the
    // nothing-derivable shape is a body with no prose at all - a fenced block. Its derivation lands on
    // the shared literal, which is why the floor answers with the card's own id instead.
    const blank = await legacyBlankTask(NON_DERIVABLE_BODY);

    const { code } = await captureExit(() => runTaskUntitled({ fix: true }));

    expect(code).toBe(0);
    expect((await h.store().getTask(blank!.id))!.title).toBe(blank!.id);
  });

  /*
  FNXC:TaskTitleCensus 2026-11-25-20:45 (RUFU-864):
  The shape that broke the first live `--fix`: 5 of 76 bodies OPEN with a reference to another card, and
  `store.updateTask` strips such a token out of a title (RUFU-730) - so the command wrote one string, read
  back another, and called a card that was successfully named a FAILED one. Pinning it through the real
  store: the census proposes the canonical name, `--fix` exits 0, and one stdout carries no contradiction.
  */
  it("names a blank card whose body opens with another card's id, without reporting a failure", async () => {
    const FOREIGN_ID_BODY = "FN-900111 has sat in-review with status failed since October and nobody owns it.";
    const blank = await legacyBlankTask(FOREIGN_ID_BODY);

    const query = await captureExit(() => runTaskUntitled());
    // The proposal printed in the table is the string the board will hold, not one it will shorten.
    expect(query.printed).not.toContain("FN-900111");
    expect(query.printed).toContain("has sat in-review with status failed");

    const fix = await captureExit(() => runTaskUntitled({ fix: true }));
    expect(fix.code).toBe(0);
    expect(fix.printed).toContain("Named 1 of 1 card(s)");
    expect(fix.printed).not.toContain("FAILED");

    const stored = (await h.store().getTask(blank!.id))!.title;
    expect(classifyBlankTaskTitle(stored)).toBeNull();
    expect(stored).not.toContain("FN-900111");

    // A second pass has nothing to do: the name the store kept is a name.
    const second = await captureExit(() => runTaskUntitled({ fix: true }));
    expect(second.printed).toContain("No card carries a blank title");
    expect((await h.store().getTask(blank!.id))!.title).toBe(stored);
  });

  it("leaves a title that arrived after the census untouched instead of renaming over it", async () => {
    const raced = await legacyBlankTask("Túto kartu pomenoval iný writer medzi čítaním a zápisom.");
    const plain = await legacyBlankTask("Táto karta zostáva na príkaz, aby si poradil.");
    const store = h.store();
    const realGetTask = store.getTask.bind(store);
    vi.spyOn(store, "getTask").mockImplementation(async (id: string) =>
      id === raced.id ? { ...(await realGetTask(id))!, title: "Named by a concurrent lane" } : realGetTask(id),
    );

    const { code, printed } = await captureExit(() => runTaskUntitled({ fix: true }));

    // The raced card is STILL blank on the board - only the read was faked - so the census re-measures it
    // and the command exits 1: a fix pass that leaves a card unnamed must not report success.
    expect(code).toBe(1);
    expect(printed).toContain("Named 1 of 2 card(s)");
    expect(printed).toContain("1 still carry no title");
    // The guard's promise is about the WRITE: the faked title must not be overwritten by the derived one.
    // The stored row keeps whatever blank shape it had, which is what the next census pass reports.
    expect(classifyBlankTaskTitle((await realGetTask(raced.id))!.title)).toBeTruthy();
    expect((await realGetTask(plain.id))!.title).toBe("Táto karta zostáva na príkaz, aby si poradil");
  });

  it("answers --json with the numbers a script acts on", async () => {
    await legacyBlankTask("Json výstup musí byť strojovo čitateľný.");

    const { printed } = await captureExit(() => runTaskUntitled({ json: true }));

    const payload = JSON.parse(printed.slice(printed.indexOf("{")));
    expect(payload).toMatchObject({ count: 1, fixed: 0, remaining: 1 });
    expect(payload.cards[0]).toMatchObject({ fixed: false });
    expect(payload.cards[0].titleState).toMatch(/^(absent|empty|whitespace)$/);
    expect(payload.cards[0].derivedTitle).toBe("Json výstup musí byť strojovo čitateľný");
  });

  it("hides tombstones by default and surfaces them with --all", async () => {
    const buried = await legacyBlankTask("Karta, ktoru operator zmazal, ale ostava na doske.");
    const live = await legacyBlankTask("Karta, ktora je stale na doske.");
    // Soft-delete the first card: a census that hides tombstones can only be proven against a real
    // tombstone, and the create floor means no fixture can fabricate one.
    await h.store().deleteTask(buried!.id);

    const hidden = await captureExit(() => runTaskUntitled());
    expect(hidden.printed).toContain("Cards with a blank title: 1");
    expect(hidden.printed).not.toContain(buried!.id);
    expect(hidden.printed).toContain(live!.id);

    const shown = await captureExit(() => runTaskUntitled({ all: true }));
    expect(shown.printed).toContain("Cards with a blank title: 2");
    expect(shown.printed).toContain(buried!.id);
    expect(shown.printed).toContain(live!.id);
    // The row is labelled with its lifecycle, so a tombstone cannot be mistaken for a live card.
    expect(shown.printed).toMatch(/deleted|archived/);
  });
});
