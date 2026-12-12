/*
FNXC:PlanningSessionGlow 2026-12-12-18:20 (RUFU-1445):
The board outline must count the same cards the footer Running numerator counts. RUFU-1441 published
the planning-session COUNT (persisted holders + planning sessions); the blue agent-active border still
read only the persisted half, so the operator saw 8/27 with 4 outlined cards. These pins cover the two
halves of the fix: the predicate arm (isTaskAgentActive with planningSessionTaskIds) and the module
store that feeds it without prop-drilling (planningSessionsStore).

Invariant under test (TaskActivity 2026-08-01): glow stays a SUBSET of the slot-holding population —
the suppression gates (paused/failed/complete column/global pause) still subtract even for a counted
planning-session card, with the one measured exception that a planning-set member's own stale `queued`
label does not (RUFU-1445, 2026-12-12T20:0xZ census), and an idle card outside the set never glows.
*/
import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { Task } from "@fusion/core";
import { isTaskAgentActive } from "../utils/taskActivity";
import {
  __resetPlanningSessionTaskIdsForTests,
  setPlanningSessionTaskIds,
  usePlanningSessionTaskIds,
} from "../hooks/planningSessionsStore";

/** A task whose persisted row answers idle: no status, no session, no recent activity, and a
 *  NON-WIP column — a card standing in a WIP lane holds a slot by column membership alone
 *  (`wip-column-membership`), which would make every case below glow without the new arm. */
function idleTask(id: string, column = "todo"): Task {
  return {
    id,
    title: `planning-session glow fixture ${id}`,
    description: "",
    column,
    status: null,
    paused: false,
    userPaused: false,
    steps: [],
    enabledWorkflowSteps: [],
    workflowStepResults: [],
    recentAgentActivityAt: null,
    sessionFile: null,
    checkedOutBy: null,
  } as unknown as Task;
}

describe("isTaskAgentActive — planning-session glow arm (RUFU-1445)", () => {
  it("glows a card whose id is in the planning-session set even though its row is idle", () => {
    const task = idleTask("RUFU-1445-A");
    expect(isTaskAgentActive(task)).toBe(false); // persisted half alone: idle
    expect(isTaskAgentActive(task, { planningSessionTaskIds: new Set(["RUFU-1445-A"]) })).toBe(true);
  });

  it("does not glow an idle card outside the set", () => {
    const task = idleTask("RUFU-1445-B");
    expect(isTaskAgentActive(task, { planningSessionTaskIds: new Set(["RUFU-1445-A"]) })).toBe(false);
  });

  it("keeps every suppression gate except the planning-set queued exception: paused, failed and complete-column cards never glow", () => {
    const set = new Set(["RUFU-1445-C"]);
    const paused = { ...idleTask("RUFU-1445-C"), paused: true };
    const userPaused = { ...idleTask("RUFU-1445-C"), userPaused: true };
    const failed = { ...idleTask("RUFU-1445-C"), status: "failed" as const };
    const complete = idleTask("RUFU-1445-C", "done");
    expect(isTaskAgentActive(paused, { planningSessionTaskIds: set })).toBe(false);
    expect(isTaskAgentActive(userPaused, { planningSessionTaskIds: set })).toBe(false);
    expect(isTaskAgentActive(failed, { planningSessionTaskIds: set })).toBe(false);
    expect(isTaskAgentActive(complete, { planningSessionTaskIds: set, columnFlags: { complete: true } })).toBe(false);
    expect(isTaskAgentActive(idleTask("RUFU-1445-C"), { globalPaused: true, planningSessionTaskIds: set })).toBe(false);
  });

  /*
  FNXC:PlanningSessionGlow 2026-12-12-20:05 (RUFU-1445):
  The measured 6-card census (queued planning cards counted in the footer numerator but suppressed from
  the glow) made `queued` the one gate a planning-set member bypasses: a running planning work item is
  durable evidence that contradicts the scheduler's dispatch transient. The render-context `queued`
  option is NOT bypassed — it is a view-level flag, not the task's own stale label.
  */
  it("a queued planning-set member glows (the live session contradicts the queued label)", () => {
    const queued = { ...idleTask("RUFU-1445-Q"), status: "queued" as const };
    expect(isTaskAgentActive(queued, { planningSessionTaskIds: new Set(["RUFU-1445-Q"]) })).toBe(true);
  });

  it("a queued card outside the set stays dark, and the render-context queued option still subtracts a member", () => {
    const queued = { ...idleTask("RUFU-1445-Q"), status: "queued" as const };
    expect(isTaskAgentActive(queued, { planningSessionTaskIds: new Set(["RUFU-1445-X"]) })).toBe(false);
    expect(isTaskAgentActive(queued, { queued: true, planningSessionTaskIds: new Set(["RUFU-1445-Q"]) })).toBe(false);
  });

  it("an omitted set changes nothing (back-compat: the persisted predicate alone)", () => {
    expect(isTaskAgentActive(idleTask("RUFU-1445-D"))).toBe(false);
  });
});

describe("planningSessionsStore (RUFU-1445)", () => {
  beforeEach(() => {
    __resetPlanningSessionTaskIdsForTests();
  });

  it("is referentially stable for identical content and replaces only on change", () => {
    const first = renderHook(() => usePlanningSessionTaskIds()).result.current;
    act(() => {
      setPlanningSessionTaskIds(["RUFU-1445-A", "RUFU-1445-B"]);
    });
    const second = renderHook(() => usePlanningSessionTaskIds()).result.current;
    expect([...second]).toEqual(["RUFU-1445-A", "RUFU-1445-B"]);
    act(() => {
      // Identical content: the snapshot object must NOT be replaced (useSyncExternalStore contract).
      setPlanningSessionTaskIds(["RUFU-1445-A", "RUFU-1445-B"]);
    });
    const third = renderHook(() => usePlanningSessionTaskIds()).result.current;
    expect(third).toBe(second);
    act(() => {
      setPlanningSessionTaskIds(["RUFU-1445-A"]);
    });
    const fourth = renderHook(() => usePlanningSessionTaskIds()).result.current;
    expect(fourth).not.toBe(third);
    expect([...fourth]).toEqual(["RUFU-1445-A"]);
  });

  it("notifies subscribers so a glow update re-renders exactly the changed population", () => {
    const { result } = renderHook(() => usePlanningSessionTaskIds());
    expect(result.current.size).toBe(0);
    act(() => {
      setPlanningSessionTaskIds(["RUFU-1445-E"]);
    });
    expect([...result.current]).toEqual(["RUFU-1445-E"]);
  });
});
