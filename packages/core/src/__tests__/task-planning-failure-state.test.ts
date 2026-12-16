import { describe, expect, it } from "vitest";
import { SCHEMA_BASELINE_VERSION, TASK_PLANNING_FAILURE_VERSION } from "../postgres/schema-applier.js";
import { TASK_COLUMN_DESCRIPTOR_BY_COLUMN, type TaskRow } from "../task-store/persistence.js";
import { rowToTask } from "../task-store/serialization.js";
import type { Task } from "../types.js";

function taskFixture(planningFailure?: Task["planningFailure"]): Task {
  return {
    id: "FN-9273", title: "Planning failure", description: "", priority: "normal", column: "todo",
    currentStep: 0, steps: [], dependencies: [], log: [], createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z", planningFailure,
  } as Task;
}

function rowFixture(planningFailure: string | null): TaskRow {
  return {
    id: "FN-9273", lineageId: null, title: "Planning failure", description: "", priority: "normal",
    column: "todo", status: null, currentStep: 0, createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z", dependencies: "[]", steps: "[]", log: "[]", planningFailure,
  } as TaskRow;
}

describe("planning failure persistence", () => {
  it("round-trips engine-owned planning evidence without workflow custom fields", () => {
    const planningFailure = {
      specLockUnavailable: { sourceHash: "hash", reason: "section-duplicate", sections: ["mission"], at: "2026-09-07T00:00:00.000Z", attempt: 1 },
      lifecycleLockTransport: { message: "transport unavailable", at: "2026-09-07T00:00:01.000Z", attempt: 2 },
    };
    const serialized = TASK_COLUMN_DESCRIPTOR_BY_COLUMN.get("planningFailure")!.serialize(taskFixture(planningFailure), { lineageId: "lineage" });
    expect(rowToTask(rowFixture(serialized as string)).planningFailure).toEqual(planningFailure);
    expect(rowToTask(rowFixture(null)).planningFailure).toBeUndefined();
  });

  /*
  FNXC:PlanningLifecycleLockContentionGrace 2026-12-16-21:20 (RUFU-1444):
  The replayable refusal context (reason class, holder label/pid, measured budget/waited) round-trips
  through the persisted planningFailure column, and a row written before the fields existed keeps
  parsing byte-identical — the fields are optional, so no legacy row is invalidated.
  */
  it("round-trips the RUFU-1444 replayable refusal context and keeps pre-RUFU-1444 rows valid", () => {
    const planningFailure = {
      lifecycleLockTransport: {
        message: "Planning lifecycle lock acquisition timed out after 35000ms",
        at: "2026-12-16T00:00:00.000Z",
        attempt: 2,
        reason: "contention",
        holderLabel: "planning",
        holderPid: 4242,
        budgetMs: 35_000,
        waitedMs: 35_120,
      },
    };
    const serialized = TASK_COLUMN_DESCRIPTOR_BY_COLUMN.get("planningFailure")!.serialize(taskFixture(planningFailure), { lineageId: "lineage" });
    expect(rowToTask(rowFixture(serialized as string)).planningFailure).toEqual(planningFailure);

    // The legacy shape (message/at/attempt only) survives unchanged through the same seam.
    const legacy = { lifecycleLockTransport: { message: "transport unavailable", at: "2026-09-07T00:00:01.000Z", attempt: null } };
    const legacySerialized = TASK_COLUMN_DESCRIPTOR_BY_COLUMN.get("planningFailure")!.serialize(taskFixture(legacy), { lineageId: "lineage" });
    expect(rowToTask(rowFixture(legacySerialized as string)).planningFailure).toEqual(legacy);
  });

  it("keeps migration 0072's immutable identity while later baselines advance", () => {
    expect(TASK_PLANNING_FAILURE_VERSION).toBe("0072");
    expect(Number(SCHEMA_BASELINE_VERSION)).toBeGreaterThanOrEqual(72);
  });
});
