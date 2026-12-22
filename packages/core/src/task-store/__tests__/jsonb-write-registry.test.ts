import { afterEach, describe, expect, it } from "vitest";
import type { Task } from "../../types.js";
import * as schema from "../../postgres/schema/index.js";
import { buildTaskInsertValues } from "../async/async-persistence.js";
import { TASK_COLUMN_DESCRIPTORS, TASK_JSONB_COLUMNS } from "../persistence.js";
import { pgRowToTaskRow, rowToTask, setJsonbReadPassthroughForTests } from "../serialization.js";

const queueBoost = {
  sequence: "218",
  workflowId: "builtin:coding",
  column: "todo",
  columnEntryAt: "2026-12-21T08:21:16.783Z",
  requestId: "req-queue-boost",
} as const;

function taskWithQueueBoost(): Task {
  return {
    id: "RUFU-1250",
    title: "queue boost registry",
    description: "queue boost registry",
    column: "todo",
    createdAt: "2026-12-21T08:21:16.783Z",
    updatedAt: "2026-12-21T08:21:16.783Z",
    columnMovedAt: "2026-12-21T08:21:16.783Z",
    queueBoost,
    log: [],
    attachments: [],
    comments: [],
    workflowStepResults: [],
    customFields: {},
    enabledWorkflowSteps: [],
    modifiedFiles: [],
    declaredSymbols: [],
    scopeAutoWiden: [],
  } as Task;
}

afterEach(() => setJsonbReadPassthroughForTests(true));

describe("task jsonb write registry", () => {
  it("binds a valid queueBoost as a jsonb object, not a JSON string scalar", () => {
    const values = buildTaskInsertValues(
      taskWithQueueBoost() as unknown as Record<string, unknown>,
      { lineageId: "lineage-queue-boost" },
      "proj_9326d74a133b421a",
    );

    expect(values.queueBoost).toEqual(queueBoost);
    expect(typeof values.queueBoost).toBe("object");
  });

  it("keeps the Drizzle jsonb schema and the write registry in lockstep", () => {
    const schemaJsonbColumns = Object.entries(schema.project.tasks)
      .filter(([, column]) => (column as { columnType?: string }).columnType === "PgJsonb")
      .map(([name]) => name);
    expect(new Set(schemaJsonbColumns)).toEqual(TASK_JSONB_COLUMNS);
    expect(TASK_COLUMN_DESCRIPTORS.map((descriptor) => descriptor.column)).toEqual(
      expect.arrayContaining([...TASK_JSONB_COLUMNS]),
    );
  });

  it("materializes every registered jsonb descriptor as a JavaScript value", () => {
    const values = buildTaskInsertValues(
      taskWithQueueBoost() as unknown as Record<string, unknown>,
      { lineageId: "lineage-queue-boost" },
      "proj_9326d74a133b421a",
    );
    for (const column of TASK_JSONB_COLUMNS) {
      expect(typeof values[column], column).not.toBe("string");
    }
  });

  it.each([true, false])("keeps queueBoost strict in hydration passthrough mode %s", (passthrough) => {
    setJsonbReadPassthroughForTests(passthrough);
    const objectRow = { queueBoost, column: "todo", createdAt: queueBoost.columnEntryAt };
    const stringRow = { ...objectRow, queueBoost: JSON.stringify(queueBoost) };

    const fromObject = rowToTask(pgRowToTaskRow(objectRow, TASK_JSONB_COLUMNS));
    const fromString = rowToTask(pgRowToTaskRow(stringRow, TASK_JSONB_COLUMNS));
    expect(fromObject.queueBoost).toEqual(queueBoost);
    expect(fromString.queueBoost).toBeUndefined();
  });
});
