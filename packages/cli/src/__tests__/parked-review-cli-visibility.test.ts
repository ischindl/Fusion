/*
FNXC:BoardReadVisibility 2026-11-24-02:33 (RUFU-608):
The CLI half of the RUFU-608 invariant: the two operator surfaces that reported the five saneca
review cards as unreachable — `fn task list`'s renderer and the pi-extension `fn_task_show` /
`fn_task_list` pair — print a card parked in the review lane, and refuse a tombstone by name.

WHAT EACH SURFACE CONTRIBUTES. `packages/core/src/__tests__/postgres/parked-review-visibility.pg.test.ts`
already proves the store reads admit the cohort state and hide only a tombstone. This file pins the
two things that proof cannot reach:
  - the CLI list RENDERER prints whatever the store read returned. `buildTaskListBoardLines` is the
    seam `runTaskList` prints verbatim, and it is behind a seam precisely because `runTaskList` ends
    in `process.exit` and driving it would need the mock-the-world shell `docs/testing.md` forbids
    (see the FNXC:CliBoardVocabulary note in commands/task.ts). Its row type carries no `paused`,
    `pausedReason`, or `status` field at all, which is the structural form of the invariant: the
    renderer cannot key on a card's pause or failure even by accident.
  - the pi-extension tools are a SEPARATE registration from the CLI verbs and issue their own reads
    (`store.listTasks({slim:true})`, `store.getTask(id)`), so store-level proof alone would not cover
    them. They run here against the real PostgreSQL-backed store the harness injects.

The tombstone case reproduces the operator's exact symptom string, `Task <id> not found`, and pins it
as the BY-DESIGN answer for a soft-deleted card, with a same-lane control card proving the refusal is
per-card. Under RUFU-608's measured verdict all five reported cohort ids land in this class, so this
case is the evidence that the symptom was a burial, not a resolver defect.
*/

import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON, type TaskStore } from "@fusion/core";
import {
  buildTaskListBoardLines,
  type BoardLineTask,
} from "../commands/task.js";
import {
  createPgExtensionHarness,
  createMockApi,
  registerExtension,
  requireTool,
} from "./pg-extension-harness.js";
import { pgDescribe } from "../../../core/src/__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

async function parkCardInReview(store: TaskStore, label: string) {
  const created = await store.createTask({ title: label, description: label, column: "in-review" });
  await store.updateTask(created.id, {
    paused: true,
    pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
    status: "failed",
  });
  return created.id;
}

const toBoardRows = (tasks: readonly BoardLineTask[]): BoardLineTask[] =>
  tasks.map((t) => ({
    id: t.id,
    column: t.column,
    title: t.title ?? null,
    description: t.description,
    dependencies: t.dependencies,
  }));

pgTest("parked review cards reach the CLI list renderer and the extension read tools (RUFU-608)", () => {
  const h = createPgExtensionHarness("parked-review-cli-vis");

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("renders a parked review card that the board list read returned", async () => {
    const store = h.store();
    const parkedId = await parkCardInReview(store, "parked review card");

    const read = await store.listTasks({ slim: true, startupMemo: false });
    expect(read.map((t) => t.id)).toContain(parkedId);

    const lines = await buildTaskListBoardLines(
      store as Parameters<typeof buildTaskListBoardLines>[0],
      toBoardRows(read),
    );
    expect(lines.some((line) => line.includes(parkedId))).toBe(true);
    expect(lines.some((line) => line.includes("in-review") || /Review/i.test(line))).toBe(true);
  });

  it("resolves a parked review card through fn_task_show and lists it through fn_task_list", async () => {
    const store = h.store();
    const parkedId = await parkCardInReview(store, "extension-readable parked card");

    const api = createMockApi();
    registerExtension(api);
    const showTool = requireTool(api, "fn_task_show");
    const listTool = requireTool(api, "fn_task_list");

    const show = await showTool.execute("show", { id: parkedId }, undefined, undefined, { cwd: h.rootDir() });
    expect(show.isError).toBeFalsy();
    expect(show.content[0]?.text).toContain(parkedId);
    // The pause is reported, never swallowed: a paused card the tool refuses to print is the symptom.
    expect(show.content[0]?.text).toContain("PAUSED");

    const list = await listTool.execute("list", {}, undefined, undefined, { cwd: h.rootDir() });
    expect(list.content[0]?.text).toContain(parkedId);
  });

  it("refuses a tombstoned card by name on both tools while its same-lane control stays readable", async () => {
    const store = h.store();
    const buriedId = await parkCardInReview(store, "soft-deleted while parked");
    const controlId = await parkCardInReview(store, "control parked beside it");
    await store.deleteTask(buriedId);

    const api = createMockApi();
    registerExtension(api);
    const showTool = requireTool(api, "fn_task_show");
    const listTool = requireTool(api, "fn_task_list");

    // The extension wrapper converts a thrown refusal into an isError result, so the operator-visible
    // form of the symptom is this text — byte-identical to the `Task <id> not found` the report quoted.
    const buried = await showTool.execute("show", { id: buriedId }, undefined, undefined, { cwd: h.rootDir() });
    expect(buried.isError).toBe(true);
    expect(buried.content[0]?.text).toContain(`Task ${buriedId} not found`);

    const list = await listTool.execute("list", {}, undefined, undefined, { cwd: h.rootDir() });
    expect(list.content[0]?.text).not.toContain(buriedId);
    // Per-card refusal: the burial of one parked card cannot take its neighbour down with it.
    const control = await showTool.execute("show", { id: controlId }, undefined, undefined, { cwd: h.rootDir() });
    expect(control.isError).toBeFalsy();
    expect(control.content[0]?.text).toContain(controlId);
  });
});
