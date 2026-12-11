/*
FNXC:TaskDeletion 2026-12-10-22:05 (RUFU-866):
`fn task delete <id> --force` accepted its `--force` flag but dropped it before the `deleteTask`
call, so a card that was a lineage parent (the reported STAS-101/201/362 shape: live children AND
live dependents on the same card) could never be deleted from the operator CLI - the store refused
with `TaskHasLineageChildrenError` and pointed at `{ removeLineageReferences: true }`, an option no
CLI surface could supply. This suite drives the REAL `runTaskDelete` command against a real
PostgreSQL store through the same `vi.mock("../project-context.js")` -> `resolveProject` seam as
`task-retry-renamed-review.pg.test.ts`, and asserts the after-state on the CHILD rows (lane, title,
description, dependencies, `deletedAt`, `sourceParentTaskId`) and on the dependent row, never only
on the parent.
*/

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { pgDescribe } from "../../../core/src/__test-utils__/pg-test-harness.js";
import { createPgExtensionHarness } from "./pg-extension-harness.js";

const resolveProjectMock = vi.hoisted(() => vi.fn());
const closeProjectStoreMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const questionMock = vi.hoisted(() => vi.fn());
/*
FNXC:TaskDeletion 2026-12-10-22:00:
readline is mocked so the non-force path (interactive delete confirm + per-class consent) can be
driven deterministically; the force=true cases never reach a prompt.
*/
vi.mock("node:readline/promises", () => ({
  createInterface: vi.fn(() => ({ question: questionMock, close: vi.fn() })),
}));
/*
FNXC:TaskDeletion 2026-12-10-22:05:
The whole-module mock must list EVERY `project-context` export `commands/task.ts` imports
(`resolveProject`, `createLocalStore`, `closeProjectStore`, `asLocalProjectContext`) - omitting one
of the unused fallback-branch exports breaks the CWD-fallback path at import time.
*/
vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  closeProjectStore: closeProjectStoreMock,
  createLocalStore: vi.fn(),
  asLocalProjectContext: vi.fn(),
}));

import { runTaskDelete } from "../commands/task.js";

pgDescribe("runTaskDelete --force on a lineage-parent card (RUFU-866 symptom)", () => {
  const h = createPgExtensionHarness("fn-task-delete-lineage");

  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stdout: string;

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
    stdout = "";
    logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout += args.map((a) => String(a)).join(" ") + "\n";
    });
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // closeBoardContextAndExit calls process.exit(code); in a test worker that would kill the run.
    // Record the exit instead so the assertions see the command's real disposition.
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as (code?: number) => never);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    resolveProjectMock.mockReset();
    closeProjectStoreMock.mockClear();
    await h.afterEach();
  });
  afterAll(h.afterAll);

  /** The reported shape: a parent with one live lineage child AND one live dependent. */
  async function seedParentChildAndDependent() {
    const store = h.store();
    const parent = await store.createTask({ column: "todo", title: "parent", description: "parent" });
    const unrelated = await store.createTask({ column: "todo", title: "unrelated", description: "unrelated" });
    const child = await store.createTask({
      column: "todo",
      title: "child",
      description: "child",
      dependencies: [unrelated.id],
      source: { sourceType: "task_refine", sourceParentTaskId: parent.id },
    });
    const dependent = await store.createTask({
      column: "todo",
      title: "dependent",
      description: "dependent",
      dependencies: [parent.id, unrelated.id],
    });
    return { parent, child, dependent, unrelated };
  }

  it("deletes a lineage parent and clears the child + dependent references (force ladder)", async () => {
    const store = h.store();
    const { parent, child, dependent, unrelated } = await seedParentChildAndDependent();

    await runTaskDelete(parent.id, true);

    // The parent is soft-deleted.
    const parentRow = await store.getTask(parent.id, { includeDeleted: true });
    expect(parentRow?.deletedAt).toBeDefined();

    // The CHILD survives: same lane, same content, same dependencies, only the parent pointer
    // cleared. Asserted on the CHILD row, never inferred from the parent.
    const childRow = await store.getTask(child.id);
    expect(childRow).toBeDefined();
    expect(childRow!.deletedAt).toBeUndefined();
    expect(childRow!.column).toBe("todo");
    expect(childRow!.title).toBe("child");
    expect(childRow!.description).toBe("child");
    expect(childRow!.dependencies).toEqual([unrelated.id]);
    expect(childRow!.sourceParentTaskId).toBeUndefined();

    // The DEPENDENT survives: its incoming edge to the parent is gone while the unrelated edge
    // stays, and it is requeued for replanning.
    const dependentRow = await store.getTask(dependent.id);
    expect(dependentRow).toBeDefined();
    expect(dependentRow!.deletedAt).toBeUndefined();
    expect(dependentRow!.dependencies).toEqual([unrelated.id]);
    expect(dependentRow!.dependencies).not.toContain(parent.id);
    expect(dependentRow!.status).toBe("needs-replan");

    // The command names the cards it unlinked.
    expect(stdout).toContain(child.id);
    expect(stdout).toContain(dependent.id);
    expect(stdout).toContain("Deleted");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("--allow-resurrection alone never clears references", async () => {
    const store = h.store();
    const { parent, child } = await seedParentChildAndDependent();
    // Main delete confirm answered yes; the per-class consent is DECLINED. allowResurrection is
    // orthogonal tombstone-reuse authority: it must not satisfy the lineage gate, so the ladder
    // stops at the refusal and nothing is cleared.
    questionMock.mockResolvedValueOnce("y").mockResolvedValue("n");

    await runTaskDelete(parent.id, false, true);

    expect(exitSpy).toHaveBeenCalledWith(1);
    const parentRow = await store.getTask(parent.id, { includeDeleted: true });
    expect(parentRow?.deletedAt).toBeUndefined();
    const childRow = await store.getTask(child.id);
    expect(childRow!.sourceParentTaskId).toBe(parent.id);
    expect(childRow!.deletedAt).toBeUndefined();
  });

  it("deletes a parent whose only child is non-live (VAL-DATA-012: archived children do not block)", async () => {
    const store = h.store();
    const parent = await store.createTask({ column: "todo", title: "parent", description: "parent" });
    const archivedChild = await store.createTask({
      column: "todo",
      title: "archived child",
      description: "archived child",
      source: { sourceType: "task_refine", sourceParentTaskId: parent.id },
    });
    // VAL-DATA-012: a child on the `archived` sentinel lane is not live and must not block.
    await store.moveTask(archivedChild.id, "archived");

    await runTaskDelete(parent.id, true);

    const parentRow = await store.getTask(parent.id, { includeDeleted: true });
    expect(parentRow?.deletedAt).toBeDefined();

    const childRow = await store.getTask(archivedChild.id, { includeDeleted: true });
    expect(childRow).toBeDefined();
    expect(childRow!.deletedAt).toBeUndefined();
    expect(childRow!.column).toBe("archived");
    expect(childRow!.sourceParentTaskId).toBe(archivedChild.sourceParentTaskId);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("deletes a parent held only by a live dependent (dependency class alone)", async () => {
    const store = h.store();
    const parent = await store.createTask({ column: "todo", title: "parent", description: "parent" });
    const dependent = await store.createTask({
      column: "todo",
      title: "dependent",
      description: "dependent",
      dependencies: [parent.id],
    });

    await runTaskDelete(parent.id, true);

    const parentRow = await store.getTask(parent.id, { includeDeleted: true });
    expect(parentRow?.deletedAt).toBeDefined();

    const dependentRow = await store.getTask(dependent.id);
    expect(dependentRow).toBeDefined();
    expect(dependentRow!.dependencies).not.toContain(parent.id);
    expect(dependentRow!.status).toBe("needs-replan");
    expect(stdout).toContain(dependent.id);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});