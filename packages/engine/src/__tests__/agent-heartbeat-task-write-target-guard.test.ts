/**
 * FNXC:HeartbeatWriteTarget 2026-12-06-00:15 (RUFU-215) — the heartbeat lane may write History only on its own card.
 *
 * The measured leg this file pins: `createTaskLogToolWithContext` is mounted by exactly one production call
 * site, `agent-heartbeat.ts`, for a TASK-BOUND heartbeat run — and it used to resolve its target with
 * `disposition: "honours"`, the authority RUFU-281 granted the EXECUTOR lane so an executor can legitimately
 * annotate another card. A timer tick inherited that authority by sharing the factory, so a heartbeat could
 * open any card's History tab and append a line to it. The line it appends describes the tick, which is not
 * any card's work — the write-side twin of a heartbeat row answering a task-lane question.
 *
 * Every case is driven through the mounted TOOL, not only the pure resolver, because the defect lived in the
 * wiring: a test of the resolver alone would stay green while a call site forgot to use it. "Nothing was
 * written" is therefore asserted as a ZERO STORE CALL in each refusal.
 *
 * Non-vacuity rule: the last case runs the SAME argument shape through the executor-facing plain factory and
 * requires it to still HONOUR the cross-card target. A guard that refused everywhere would pass every
 * refusal case here while quietly stripping the executor lane of RUFU-281's authority, which is a different
 * defect wearing this one's clothes.
 */
import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import { createTaskLogTool, createTaskLogToolWithContext } from "../agent-tools.js";
import { resolveHeartbeatWriteTarget } from "../agents/heartbeat-task-write-target-guard.js";

/** A store that records writes and fails loudly if the guard ever decides by reading the card. */
function fakeStore() {
  return {
    logEntry: vi.fn(async () => undefined),
    getTask: vi.fn(async () => {
      throw new Error("the write-target decision must not need the target card");
    }),
  } as unknown as TaskStore & { logEntry: ReturnType<typeof vi.fn>; getTask: ReturnType<typeof vi.fn> };
}

function heartbeatTool(taskId: string, store = fakeStore()) {
  const tool = createTaskLogToolWithContext(store, taskId, { runId: "run-1", agentId: "agent-1" }, { lane: "heartbeat" });
  return { tool, store };
}

/** `task_id` arrives undeclared on refusing schemas and declared here; the runtime forwards it either way. */
async function call(tool: { execute: (id: string, params: unknown) => Promise<any> }, params: unknown) {
  return tool.execute("call-1", params);
}

describe("heartbeat task-log write target (RUFU-215)", () => {
  it("writes to the bound card when the caller names no target", async () => {
    const { tool, store } = heartbeatTool("RUFU-215");

    const result = await call(tool, { message: "heartbeat: retried the flaked step" });

    expect(result.isError).toBeFalsy();
    expect(store.logEntry).toHaveBeenCalledWith("RUFU-215", "heartbeat: retried the flaked step", undefined, expect.anything());
  });

  it("writes to the bound card when the caller names THAT card explicitly", async () => {
    const { tool, store } = heartbeatTool("RUFU-215");

    const result = await call(tool, { message: "still my own card", task_id: "RUFU-215" });

    expect(result.isError).toBeFalsy();
    expect(store.logEntry).toHaveBeenCalledTimes(1);
    expect(store.logEntry.mock.calls[0]![0]).toBe("RUFU-215");
  });

  it("refuses a heartbeat write that names another card, writing zero bytes there", async () => {
    const { tool, store } = heartbeatTool("RUFU-215");

    const result = await call(tool, { message: "someone else's History", task_id: "RUFU-999" });

    expect(result.isError).toBe(true);
    expect(store.logEntry).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      writeTarget: "refused",
      refusalCode: "cross-card-target",
      toolName: "fn_task_log",
      boundTaskId: "RUFU-215",
      requestedTaskId: "RUFU-999",
    });
    // The refusal names the remedy the heartbeat can actually perform, per the rule that a refusal must be
    // reachable from inside the class that names it.
    expect(result.content[0].text).toContain("RUFU-215");
  });

  it("decides without touching the card: a store whose reads throw cannot block or invert the decision", async () => {
    const { tool, store } = heartbeatTool("RUFU-215");

    const allowed = await call(tool, { message: "own card" });
    const refused = await call(tool, { message: "other card", task_id: "RUFU-999" });

    expect(store.getTask).not.toHaveBeenCalled();
    expect(allowed.isError).toBeFalsy();
    expect(refused.isError).toBe(true);
  });

  it("keeps every canonical refusal of the shared write-target seam, in the same shape", async () => {
    const { tool, store } = heartbeatTool("RUFU-215");

    const blank = await call(tool, { message: "blank target", task_id: "   " });
    const conflicting = await call(tool, { message: "two targets", task_id: "RUFU-111", id: "RUFU-222" });
    const unsafe = await call(tool, { message: "not an id", task_id: "../etc/passwd" });
    const wrongType = await call(tool, { message: "wrong type", task_id: 42 });

    expect([blank, conflicting, unsafe, wrongType].map((result) => result.isError)).toEqual([true, true, true, true]);
    /*
    A refusing tool never reaches the shared seam's id-SHAPE check: a target that is not the bound card is
    already refused as `cross-card-target`, and the path-validation arm belongs to the honouring lane that
    would otherwise join the id onto a task directory. Asserted as it is, not as one might wish it were — the
    `../etc/passwd` case is refused either way, and the code records which arm answered.
    */
    expect([blank, conflicting, unsafe, wrongType].map((result) => result.details.refusalCode)).toEqual([
      "unsafe-target-id",
      "conflicting-targets",
      "cross-card-target",
      "unsafe-target-id",
    ]);
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("refuses every target for a heartbeat bound to no card, including the absence of one", async () => {
    const named = resolveHeartbeatWriteTarget("", { task_id: "RUFU-999" }, { toolName: "fn_task_log" });
    const untargeted = resolveHeartbeatWriteTarget("", { message: "tick" }, { toolName: "fn_task_log" });

    // `resolveWriteTarget("", …)` would answer `ok` with an empty id; an empty id is not a card.
    expect(named.ok).toBe(false);
    expect(untargeted.ok).toBe(false);
    if (!named.ok) expect(named.refusal.code).toBe("cross-card-target");
    if (!untargeted.ok) expect(untargeted.refusal.requestedTaskId).toBe("");
  });

  it("path-validates the target before it could reach a task-dir join", () => {
    for (const supplied of ["..", "RUFU/../X", "/abs/RUFU", "RUFU-1\u0000"]) {
      const resolution = resolveHeartbeatWriteTarget("RUFU-215", { task_id: supplied }, { toolName: "fn_task_log" });
      expect(resolution.ok).toBe(false);
    }
  });

  it("leaves the executor lane's cross-card write authority standing (the guard is lane-scoped, not global)", async () => {
    const store = fakeStore();
    const executorTool = createTaskLogTool(store, "RUFU-215");

    const result = await call(executorTool, { message: "annotating a dependency", task_id: "RUFU-999" });

    // RUFU-281's authority for the executor lane must survive this card's change.
    expect(result.isError).toBeFalsy();
    expect(store.logEntry).toHaveBeenCalledWith("RUFU-999", "annotating a dependency", undefined);
  });
});
