import { describe, expect, it } from "vitest";
import type { AgentLogEntry, Task } from "@fusion/core";
import { hasFreshAgentLog } from "../useTasks.js";

/**
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * `hasFreshAgentLog` is the ONE client freshness predicate behind both the in-review stall-badge clear and the
 * Planning "thinking now" pulse, so this asserts the lane rule at that seam rather than through a render.
 *
 * Why it is testable behavior and not a preference: a heartbeat session bound to a card refreshes
 * `task.updatedAt` every few seconds with rows that say nothing about the card's own progress, while the card
 * face itself refetches only on `task:updated`/`task:move`. A heartbeat row that counted as fresh therefore
 * cleared the stall badge of a card whose lane had actually gone silent, and the badge would never come back
 * because the only event that recomputes it had just arrived. Measured on this board: 34,200 heartbeat rows
 * against one board-wide `task:updated` in 12 h.
 */

const TASK_UPDATED_AT = "2026-01-01T00:01:00.000Z";
/** A row newer than the card's own `updatedAt` is what "fresh" measures; the lane rule sits in front of it. */
const ROW_TIMESTAMP = "2026-01-01T00:01:05.000Z";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-4321",
    updatedAt: TASK_UPDATED_AT,
    ...overrides,
  } as unknown as Task;
}

function entry(
  overrides: Partial<Pick<AgentLogEntry, "taskId" | "timestamp" | "type" | "agent" | "lane">> = {},
) {
  return {
    taskId: "FN-4321",
    timestamp: ROW_TIMESTAMP,
    type: "text" as const,
    agent: "executor",
    ...overrides,
  };
}

describe("hasFreshAgentLog lane attribution (RUFU-215)", () => {
  it("treats a heartbeat row as no activity, whatever role the bound agent was resolved with", () => {
    expect(hasFreshAgentLog(task(), entry({ lane: "heartbeat", agent: "executor" }))).toBe(false);
    expect(hasFreshAgentLog(task(), entry({ lane: "heartbeat", agent: "merger" }))).toBe(false);
  });

  it("keeps counting an unattributed legacy row as fresh, so pre-attribution cards lose no badge", () => {
    expect(hasFreshAgentLog(task(), entry())).toBe(true);
  });

  it("counts a task-lane row as fresh, including a lane whose role differs from the logger's tag", () => {
    expect(hasFreshAgentLog(task(), entry({ lane: "executor" }))).toBe(true);
    expect(hasFreshAgentLog(task(), entry({ lane: "reviewer", agent: "executor" }))).toBe(true);
  });

  it("still refuses a foreign task's row, so the lane rule adds no cross-card freshness", () => {
    expect(hasFreshAgentLog(task(), entry({ lane: "executor", taskId: "FN-9999" }))).toBe(false);
  });

  it("still refuses a row older than the card's own update, so the lane rule is not a blanket pass", () => {
    expect(
      hasFreshAgentLog(
        task({ updatedAt: "2026-01-01T00:02:00.000Z" }),
        entry({ lane: "executor", timestamp: ROW_TIMESTAMP }),
      ),
    ).toBe(false);
  });
});
