/*
FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
The pure client derivation of release eligibility over the server verdict. `available` is true
exactly when task.releaseGate carries a non-empty releaseTargetColumn — no column-id literals, no
local trait arithmetic, no blockedOnApproval reasoning. A second client-side authority is what made
the reviewBypass duplicate drift in both directions (RUFU-179).
*/
import { describe, it, expect } from "vitest";
import type { Task, TaskReleaseGateVerdict, Column } from "@fusion/core";
import { resolveReleaseAffordance } from "../taskReleaseAffordance";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1",
    column: "todo" as Column,
    ...overrides,
  } as Task;
}

function verdict(overrides: Partial<TaskReleaseGateVerdict> = {}): TaskReleaseGateVerdict {
  return {
    promoteBlocked: false,
    unplannedForExecution: false,
    blockedOnApproval: false,
    reason: null,
    readyAtCapacityBoundary: false,
    evaluatedAt: "2026-12-14T10:00:00.000Z",
    ...overrides,
  };
}

describe("resolveReleaseAffordance", () => {
  it("is unavailable when the row carries no release verdict", () => {
    expect(resolveReleaseAffordance(task())).toEqual({ available: false });
  });

  it("is unavailable when the verdict has no release target column", () => {
    expect(resolveReleaseAffordance(task({ releaseGate: verdict() }))).toEqual({ available: false });
  });

  it("is unavailable for an empty-string release target", () => {
    expect(resolveReleaseAffordance(task({ releaseGate: verdict({ releaseTargetColumn: "" }) }))).toEqual({ available: false });
  });

  it("is available exactly when the verdict carries a non-empty release target", () => {
    expect(resolveReleaseAffordance(task({ releaseGate: verdict({ releaseTargetColumn: "in-progress" }) })))
      .toEqual({ available: true, targetColumn: "in-progress" });
  });

  it("stays available when the verdict reports promoteBlocked (the server answers, the client does not hide)", () => {
    const blocked = verdict({ promoteBlocked: true, reason: "plan-review-pending", releaseTargetColumn: "in-progress" });
    expect(resolveReleaseAffordance(task({ releaseGate: blocked })))
      .toEqual({ available: true, targetColumn: "in-progress" });
  });

  it("stays available when the verdict is blocked on approval", () => {
    const approval = verdict({ blockedOnApproval: true, reason: "human-plan-approval-pending", releaseTargetColumn: "in-progress" });
    expect(resolveReleaseAffordance(task({ releaseGate: approval }))).toEqual({ available: true, targetColumn: "in-progress" });
  });

  it("ignores every other verdict field: eligibility is the target alone", () => {
    // A verdict evaluated for an older row clock is still pressable — the server re-arbitrates.
    const stale = verdict({ releaseTargetColumn: "in-progress", evaluatedForUpdatedAt: "2026-01-01T00:00:00.000Z" });
    expect(resolveReleaseAffordance(task({ releaseGate: stale }))).toEqual({ available: true, targetColumn: "in-progress" });
  });
});