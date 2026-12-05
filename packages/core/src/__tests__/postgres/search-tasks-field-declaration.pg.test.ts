/*
FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803):
The executable half of the search field declaration. Two claims live here and nowhere else, because both
need a real PostgreSQL:

  1. THE EXECUTED SEARCH SELECT is column-for-column the declared projection. A projection that selected
     everything and dropped keys client-side would pass every row-shape test and save nothing — the
     transfer and the jsonb decode are the bill, and `log` / `workflow_step_results` are TOAST-compressed
     jsonb whose stored size is not what the client parses.
  2. THE PARSE GATE SUPPRESSES THE READ, NOT THE ERROR HANDLING. Counted on a real store: an undeclared
     search still parses each hit's `PROMPT.md`, a declared one issues ZERO calls. Without the control arm
     this file could not tell "gated" from "deleted".

Mirrors `list-tasks-field-declaration.pg.test.ts` deliberately: same harness, same seed shape, same
"the returned key set IS the executed column set" argument, so the two readers are held to one standard.
*/
import { afterEach, beforeAll, afterAll, beforeEach, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import {
  resolveLiveTaskRowProjection,
  TASK_READ_PROJECTION,
} from "../../task-store/async/async-persistence.js";
import { searchTasksTsvector } from "../../task-store/async/async-search.js";
import * as schema from "../../postgres/schema/index.js";

const pgTest = pgDescribe;

/** One token no other card in any fixture can accidentally contain. */
const PROBE_TOKEN = "onyxspar-probe";

pgTest("searchTasks declared field sets (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_search_field_declaration",
  });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(async () => {
    await h.beforeEach();
  });
  afterEach(async () => {
    await h.afterEach();
  });

  /** A card with empty persisted `steps` and a PROMPT.md that really does carry authored steps. */
  async function seedSearchableCard(taskId: string): Promise<void> {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: `${PROBE_TOKEN} ${taskId} with a summary and heavy columns`, column: "in-progress" },
      { taskId, applyDefaultWorkflowSteps: false },
    );
    await store.updateTask(taskId, {
      summary: "a summary long enough to matter for the transfer arithmetic",
      workflowStepResults: [{
        id: "step-1", stepIndex: 0, stepName: "Implement", status: "approved", verdict: "APPROVE",
        output: "a reviewer body of real length ".repeat(30),
      }] as never,
    });
    // Precondition for the parse leg: the sync only has something to do if the persisted column is empty
    // and the document resolves. Read the raw column, not `getTask`, which syncs the same way.
    const [persisted] = await h.adminSql()<Array<{ steps: unknown }>>`
      select steps from project.tasks where id = ${taskId}
    `;
    expect(persisted!.steps ?? []).toEqual([]);
    const dir = store.taskDir(taskId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "PROMPT.md"),
      `# ${taskId}\n\n## Original Description\n\nProbe card.\n\n### Step 1: Read the probe\n\nBody.\n\n### Step 2: Write the answer\n\nBody.\n`,
      "utf-8",
    );
    expect((await store.parseStepsFromPrompt(taskId)).length).toBeGreaterThan(0);
  }

  it("the declared search SELECT sends exactly the declared columns", async () => {
    await seedSearchableCard("RUFU-8031");
    const layer = h.layer();
    const declaredColumns = Object.keys(
      resolveLiveTaskRowProjection({ fields: ["description"], excludeLog: true }),
    ).sort();

    const declaredRows = await searchTasksTsvector(layer.db, PROBE_TOKEN, {
      limit: 10,
      includeArchived: false,
      archivedColumns: new Set<string>(["archived"]),
      fields: ["description"],
      excludeLog: true,
    });
    expect(declaredRows.length).toBeGreaterThan(0);

    /*
    The returned key set IS the executed column set — a locally rendered SQL string proves nothing about
    what the reader sends, and this is the same closure-the-loop move the list test makes.
    */
    for (const row of declaredRows) {
      expect(Object.keys(row).sort()).toEqual(declaredColumns);
    }

    // The undeclared reader keeps its bare `.select()`: the heavy columns are still there, and so is
    // `searchVector`, which the list projections omit. Proving that difference is why the search reader
    // may NOT route an undeclared call through `resolveLiveTaskRowProjection`.
    const wideRows = await searchTasksTsvector(layer.db, PROBE_TOKEN, {
      limit: 10,
      includeArchived: false,
      archivedColumns: new Set<string>(["archived"]),
    });
    expect(wideRows.length).toBe(declaredRows.length);
    const wideRow = wideRows[0]!;
    for (const column of ["log", "summary", "steps", "workflowStepResults", "searchVector"]) {
      expect(wideRow, `the undeclared search stopped carrying ${column}`).toHaveProperty(column);
    }
    for (const column of declaredColumns) {
      expect(wideRow, `the undeclared search dropped ${column}`).toHaveProperty(column);
    }
    // Sanity: `log` really is in the undeclared row and really is absent from the declared one.
    expect(declaredRows[0]).not.toHaveProperty("log");
    expect(Object.keys(TASK_READ_PROJECTION)).toContain("log");
  });

  it("a declared search parses zero PROMPT.md files while an undeclared search still parses", async () => {
    await seedSearchableCard("RUFU-8032");
    await seedSearchableCard("RUFU-8033");
    const store = h.store();

    let parses = 0;
    const original = store.parseStepsFromPrompt.bind(store);
    store.parseStepsFromPrompt = async (taskId) => {
      parses += 1;
      return original(taskId);
    };
    try {
      /*
      CONTROL FIRST, and it must be non-zero. If the subject were "the parse call was deleted" rather than
      "the read is gated on the declaration", this arm would already be 0 and the second arm would prove
      nothing.
      */
      parses = 0;
      const control = await store.searchTasks(PROBE_TOKEN, {
        slim: true,
        includeArchived: false,
        limit: 10,
      });
      expect(control.length).toBeGreaterThanOrEqual(2);
      expect(parses, "an undeclared search must still sync steps from PROMPT.md").toBeGreaterThan(0);
      // The control's rows really carry the synced steps — the gate is not silently starving a declared read.
      expect(control.some((task) => task.steps.length > 0)).toBe(true);

      parses = 0;
      const declared = await store.searchTasks(PROBE_TOKEN, {
        slim: true,
        includeArchived: false,
        limit: 10,
        fields: ["description"],
      });
      expect(declared.length, "the declared read must return the same membership")
        .toBe(control.length);
      expect(parses, "a declared search read issued a PROMPT.md parse").toBe(0);
      // The declared rows carry the fields the listing prints, so zero parses cost nothing printable.
      for (const task of declared) {
        expect(task.id).toBeTruthy();
        expect(task.column).toBeTruthy();
        expect(typeof task.description).toBe("string");
        expect(Array.isArray(task.dependencies)).toBe(true);
      }
    } finally {
      store.parseStepsFromPrompt = original;
    }
  });
});

