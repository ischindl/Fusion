/*
FNXC:OperatorClosurePark 2026-11-20-22:40 (RUFU-648):
`fn_task_park_for_operator` is the honest exit for a DURABLE-AGENT lane: the card's work already landed
(or was withdrawn) and only a human may close it. Before this tool existed, an agent that correctly
identified that state had no lever — `fn_task_pause` is reserved for explicit operator manual control,
and prose in a title is never admission evidence — so the fleet re-dispatched eight such cards forever
(63 to 2,038 agent-log rows each) while holding slots of the same running-agent cap ~326 waiting cards
were queued behind.

These tests hold the tool to the three promises the disposition makes:

1. It writes the FN-209 fence (status `blocked` + `paused` mirror + the `externalBlock` JSON) and
   NOTHING ELSE — no `userPaused` (operator-only per the Move-Task contract), no `done` column or
   status (this is not a completion claim), no column move.
2. It refuses what must stay refused: a soft-deleted card and a card already in a terminal lane
   (a delivered card is closed, not parked).
3. A re-park over an existing park is a REFRESH of the same fence, not a second one, and it keeps the
   card parked rather than quietly restarting it.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { isOperatorClosureDisposition, isTaskParkedAgainstRediscovery } from "@fusion/core";
import { createTaskParkForOperatorTool } from "../agent-tools.js";

function parkedCandidate(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-481",
    // The measured card's own title: the disposition was prose, and prose admitted it forever.
    title: "HOTOVÉ na main (ed7da82585) — OPERATOR-ONLY: uzavriet ako dodanu, NERESTARTOVAT",
    description: "Already delivered on main",
    column: "todo",
    dependencies: [],
    steps: [{ name: "Preflight", status: "pending" }],
    currentStep: 0,
    createdAt: "2026-10-12T00:00:00.000Z",
    updatedAt: "2026-10-12T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function harness(row: Task) {
  const store = {
    getTask: vi.fn(async () => structuredClone(row)),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      Object.assign(row, patch);
      return structuredClone(row);
    }),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
  };
  const tool = createTaskParkForOperatorTool(store as unknown as TaskStore);
  return { store, row, tool };
}

async function call(tool: ReturnType<typeof createTaskParkForOperatorTool>, params: { id: string; reason: string }) {
  const result = await tool.execute("call-1", params as never);
  return { text: String(result.content[0]?.text ?? ""), details: result.details as Record<string, unknown>, isError: result.isError === true };
}

describe("fn_task_park_for_operator", () => {
  it("declares the tool with the honest exit wording and a required reason", () => {
    const { tool } = harness(parkedCandidate());
    expect(tool.name).toBe("fn_task_park_for_operator");
    // The description must say what it is NOT, or agents will reach for it instead of doing the work.
    expect(tool.description).toContain("OPERATOR_CLOSE_REQUIRED");
    expect(tool.description).toContain("NOT a completion claim");
  });

  it("freezes a live todo card on the FN-209 fence and names the operator door", async () => {
    const { store, row, tool } = harness(parkedCandidate());

    const { text, isError } = await call(tool, { id: row.id, reason: "Already delivered by ed7da82585 on main" });

    expect(isError).toBe(false);
    expect(text).toContain("OPERATOR_CLOSE_REQUIRED");
    // The fence itself, not just its mirrors.
    expect(row.externalBlock?.origin).toBe("operator-closure");
    expect(row.externalBlock?.code).toBe("OPERATOR_CLOSE_REQUIRED");
    // The reason the agent gave is the message the operator reads on the card.
    expect(row.externalBlock?.message).toBe("Already delivered by ed7da82585 on main");
    expect(row.status).toBe("blocked");
    expect(row.paused).toBe(true);
    expect(row.pausedReason).toBe("external-block");
    // The disposition the guards consume, and the column the card stays in — no move, no `done`.
    expect(isOperatorClosureDisposition(row)).toBe(true);
    expect(isTaskParkedAgainstRediscovery(row)).toBe(true);
    expect(row.column).toBe("todo");
    // AC3: `userPaused` stays operator-only.
    expect(row.userPaused).not.toBe(true);
    // Observability without SQL: one History line naming the disposition and the action that clears it.
    const history = store.logEntry.mock.calls.map((entry) => String(entry[1])).join("\n");
    expect(history).toContain("operator-closure/OPERATOR_CLOSE_REQUIRED");
    expect(history).toContain("Retry");
    // The park is auditable through the existing FN-209 event, with origin/code in metadata.
    const audit = store.recordRunAuditEvent.mock.calls.map((entry) => entry[0] as Record<string, unknown>);
    expect(audit.some((row2) => row2.mutationType === "task:external-block-parked"
      && (row2.metadata as Record<string, unknown>).origin === "operator-closure"
      && (row2.metadata as Record<string, unknown>).code === "OPERATOR_CLOSE_REQUIRED")).toBe(true);
  });

  it("refuses a card already in a terminal lane — a delivered card is closed, not parked", async () => {
    const { store, row, tool } = harness(parkedCandidate({ column: "done" }));

    const { text, isError } = await call(tool, { id: row.id, reason: "Already delivered" });

    expect(isError).toBe(true);
    expect(text).toContain("complete column");
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(row.externalBlock).toBeUndefined();
  });

  it("refuses a soft-deleted card", async () => {
    const { store, row, tool } = harness(parkedCandidate({ deletedAt: new Date().toISOString() as unknown as Task["deletedAt"] }));

    const { isError } = await call(tool, { id: row.id, reason: "Already delivered" });

    expect(isError).toBe(true);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("refuses an empty reason: a delivery claim needs its stated evidence", async () => {
    const { store, row, tool } = harness(parkedCandidate());

    const { text, isError } = await call(tool, { id: row.id, reason: "   " });

    expect(isError).toBe(true);
    expect(text).toContain("reason");
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("refreshes one fence on re-park instead of stacking a second one or restarting the card", async () => {
    const first = new Date("2026-10-12T00:00:00.000Z").toISOString();
    const { row, tool } = harness(parkedCandidate({
      status: "blocked",
      paused: true,
      pausedReason: "external-block",
      externalBlock: {
        origin: "operator-closure",
        code: "OPERATOR_CLOSE_REQUIRED",
        message: "Already delivered by ed7da82585",
        source: "agent-declaration",
        blockedAt: first,
        resume: { column: "todo", currentStep: 0 },
      },
    }));

    const { text, details } = await call(tool, { id: row.id, reason: "Confirmed delivered by cae9a8c398" });

    expect(details.rePark).toBe(true);
    expect(text).toContain("Blocked");
    // One fence, refreshed in place: new evidence, new timestamp, same origin and lane.
    expect(row.externalBlock?.origin).toBe("operator-closure");
    expect(row.externalBlock?.message).toBe("Confirmed delivered by cae9a8c398");
    expect(row.externalBlock?.blockedAt).not.toBe(first);
    expect(row.column).toBe("todo");
    expect(isOperatorClosureDisposition(row)).toBe(true);
    expect(row.userPaused).not.toBe(true);
  });
});
