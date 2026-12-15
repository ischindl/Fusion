/*
FNXC:StepSyncDiagnostics 2026-12-15-10:30 (RUFU-577):
The store-read surfacing half of the RUFU-577 invariant set: the derived `stepSyncFailure` record is
established by REAL reads on empty-persisted-steps fixtures, and it is the ONLY new input - a card
whose plan parses is byte-identical on every surface, and a read that does not declare `steps` never
grows the field at all (RUFU-201's opt-out contract).

Surfaces pinned here:
  - getTask: field shape (task id, prompt path, rule code, 1-based line, offending heading) AND the
    re-derived chip quoting the merge door's own unparsable-plan refusal under the existing
    merge-blocker code;
  - listTasks (slim, deriving) and searchTasks: the field rides the row;
  - the declared read WITHOUT `steps` (RUFU-627 skip): no field, no funnel call - the opt-out shape
    stays byte-identical;
  - a valid card: no field on any surface (no drift);
  - lane boundary at the store level: a refused card outside the review lane carries the field but no
    merge-blocker chip.

The pure-function halves (suppression, lane boundary, door equality, no-new-stall-code) live in
../step-sync-failure-chips.test.ts; the ordering matrix lives in ../task-merge-unparsable-plan.test.ts.
*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pgDescribe, createSharedPgTaskStoreTestHarness, type SharedPgTaskStoreHarness } from "../../__test-utils__/pg-test-harness.js";
import { __resetPromptStepsCacheForTests } from "../../task-store/task-artifacts-ops.js";
import { UNPARSABLE_STEP_PLAN_BLOCKER } from "../../merge/task-merge.js";

const pgTest = pgDescribe;

/**
 * A plan the current parser refuses: the `0 (zero)` token is not a heading label. The heading sits
 * mid-document so the recorded line proves the document position, not the first match.
 */
const MALFORMED_PROMPT = `# Z577-90

## Original Description

RUFU-577 surfacing probe Z577-90 stepsync

## Steps

### Step 0: Preflight

Body.

### Step 2 (depends: 0 (zero)): Write the answer

Body.
`;

/** A plan the current parser accepts, used for the no-drift surface. */
function validPrompt(taskId: string): string {
  return `# ${taskId}\n\n## Original Description\n\nRUFU-577 surfacing probe ${taskId}\n\n## Steps\n\n### Step 0: Preflight\n\nBody.\n\n### Step 1: Implement\n\nBody.\n`;
}

/** The 1-based line of the offending heading in the fixture document. */
const OFFENDING_HEADING = "### Step 2 (depends: 0 (zero)): Write the answer";
const EXPECTED_LINE = MALFORMED_PROMPT.split("\n").findIndex((line) => line === OFFENDING_HEADING) + 1;

const BOARD_READ = {
  slim: true,
  includeArchived: false,
  startupMemo: false,
} as const;

pgTest("step sync failure surfacing (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_step_sync_failure",
  });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(async () => {
    await h.beforeEach();
    __resetPromptStepsCacheForTests(h.store());
  });
  afterEach(async () => {
    await h.afterEach();
  });

  /** Creates a card whose PERSISTED `steps` is empty, so any resolved plan came from `PROMPT.md`. */
  async function seedPromptCard(taskId: string, prompt: string, column = "todo"): Promise<void> {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: `RUFU-577 stepsync probe ${taskId}`, column },
      { taskId, applyDefaultWorkflowSteps: false },
    );
    const dir = store.taskDir(taskId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "PROMPT.md"), prompt, "utf-8");
  }

  it("getTask surfaces the full record and re-derives the chip from the door", async () => {
    const store = h.store();
    await seedPromptCard("Z577-90", MALFORMED_PROMPT, "in-review");

    const task = await store.getTask("Z577-90");
    expect(task).toBeDefined();
    const failure = task!.stepSyncFailure;
    expect(failure).toBeDefined();
    expect(failure!.taskId).toBe("Z577-90");
    expect(failure!.promptPath).toBe(join(store.taskDir("Z577-90"), "PROMPT.md"));
    expect(failure!.code).toBe("malformed");
    expect(failure!.line).toBe(EXPECTED_LINE);
    expect(failure!.heading).toBe(OFFENDING_HEADING);
    // The row still degrades to its persisted (empty) steps rather than failing the read.
    expect(task!.steps).toEqual([]);
    // The chip quotes the door's OWN refusal under the existing code - one authority, no new stall code.
    expect(task!.stallReason?.code).toBe("merge-blocker");
    expect(task!.stallReason?.reason).toBe(UNPARSABLE_STEP_PLAN_BLOCKER);
  });

  it("listTasks (slim, deriving) carries the field on the refused row", async () => {
    const store = h.store();
    await seedPromptCard("Z577-91", MALFORMED_PROMPT);

    const rows = await store.listTasks({ ...BOARD_READ });
    const refused = rows.find((task) => task.id === "Z577-91");
    expect(refused).toBeDefined();
    expect(refused!.steps).toEqual([]);
    expect(refused!.stepSyncFailure).toBeDefined();
    expect(refused!.stepSyncFailure!.line).toBe(EXPECTED_LINE);
    expect(refused!.stepSyncFailure!.heading).toBe(OFFENDING_HEADING);
  });

  it("searchTasks carries the field on the refused row", async () => {
    const store = h.store();
    await seedPromptCard("Z577-92", MALFORMED_PROMPT);

    const rows = await store.searchTasks("stepsync", { slim: true, includeArchived: false });
    const refused = rows.find((task) => task.id === "Z577-92");
    expect(refused).toBeDefined();
    expect(refused!.stepSyncFailure).toBeDefined();
    expect(refused!.stepSyncFailure!.code).toBe("malformed");
  });

  it("a declared read without steps never grows the field (RUFU-627 opt-out)", async () => {
    const store = h.store();
    await seedPromptCard("Z577-93", MALFORMED_PROMPT);

    const rows = await store.listTasks({
      slim: true,
      includeArchived: false,
      startupMemo: false,
      fields: ["id", "column"],
    });
    const card = rows.find((task) => task.id === "Z577-93");
    expect(card).toBeDefined();
    // The read declares no `steps`, so the sync never runs and the derived field stays undefined by
    // construction - the opted-out consumer receives no derived badge.
    expect(card!.stepSyncFailure).toBeUndefined();
    expect(card!.steps).toHaveLength(0);
  });

  it("a card whose plan parses is byte-identical: no field on any surface", async () => {
    const store = h.store();
    await seedPromptCard("Z577-94", validPrompt("Z577-94"), "in-review");

    const detail = await store.getTask("Z577-94");
    expect(detail!.stepSyncFailure).toBeUndefined();
    expect(detail!.steps.length).toBe(2);

    const rows = await store.listTasks({ ...BOARD_READ });
    expect(rows.find((task) => task.id === "Z577-94")!.stepSyncFailure).toBeUndefined();

    const found = await store.searchTasks("stepsync", { slim: true, includeArchived: false });
    expect(found.find((task) => task.id === "Z577-94")!.stepSyncFailure).toBeUndefined();
  });

  it("the incremental board feed never grows the field (it performs no sync)", async () => {
    /*
    listTasksModifiedSince attaches stall reasons from its prelude but never parses PROMPT.md, so it
    can neither produce nor lose the derived record. Its output stays unchanged for BOTH a malformed
    and a valid card - pinned here rather than assumed.
    */
    const store = h.store();
    await seedPromptCard("Z577-96", MALFORMED_PROMPT);
    await seedPromptCard("Z577-97", validPrompt("Z577-97"));

    const page = await store.listTasksModifiedSince("2000-01-01T00:00:00.000Z");
    const malformed = page.tasks.find((task) => task.id === "Z577-96");
    const valid = page.tasks.find((task) => task.id === "Z577-97");
    expect(malformed).toBeDefined();
    expect(valid).toBeDefined();
    expect(malformed!.stepSyncFailure).toBeUndefined();
    expect(valid!.stepSyncFailure).toBeUndefined();
  });

  it("a refused card outside the review lane carries the field but no merge-blocker chip", async () => {
    const store = h.store();
    // Z577-91 from the list case may already exist; seed a fresh card to own this case.
    await seedPromptCard("Z577-95", MALFORMED_PROMPT, "todo");

    const task = await store.getTask("Z577-95");
    expect(task!.stepSyncFailure).toBeDefined();
    // The review-lane branch is the only consumer of the door's answer, so a planning-lane card must
    // not grow a merge-blocker chip. The field itself is the surfaced fact.
    expect(task!.stallReason?.code).not.toBe("merge-blocker");
  });
});