import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import { getTaskNamedBlockerId, getTaskStatusBadgeLabel, getTaskWipLifecycleBadgeLabel, hasTaskStatusBadge, isTaskPlanningActive, isWaitingEngineStatus, PLANNER_ACTIVITY_LIVE_WINDOW_MS } from "../taskStatusBadgeLabel";

const t = ((key: string, fallback?: string) => fallback ?? key) as TFunction<"app">;

describe("hasTaskStatusBadge", () => {
  it.each([
    "planning",
    "executing",
    "reviewing",
    "merging",
    "failed",
    "needs-replan",
    "done",
  ])("keeps a real status visible regardless of column placement: %s", (status) => {
    expect(hasTaskStatusBadge(status)).toBe(true);
  });

  it("leaves null, undefined, and empty status badge-free", () => {
    expect(hasTaskStatusBadge(null)).toBe(false);
    expect(hasTaskStatusBadge(undefined)).toBe(false);
    expect(hasTaskStatusBadge(" ")).toBe(false);
  });
});

describe("isTaskPlanningActive", () => {
  it("accepts planning status or fresh, unpaused planner activity on a replan OR null-status card", () => {
    const now = Date.parse("2026-08-05T10:05:00.000Z");
    expect(isTaskPlanningActive({ status: "planning" }, { globalPaused: true, now })).toBe(true);
    expect(isTaskPlanningActive({ status: "needs-replan", recentAgentActivityAt: "2026-08-05T10:01:00.000Z" }, { now })).toBe(true);
    expect(isTaskPlanningActive({ status: "needs-replan", recentAgentActivityAt: "2026-08-05T10:01:00.000Z" }, { globalPaused: true, now })).toBe(false);
    expect(isTaskPlanningActive({ status: "needs-replan" }, { now })).toBe(false);
    /*
    FNXC:PlanningBadgeTruthfulness 2026-12-08-02:44:
    This assertion used to read `toBe(false)` for a NULL status with fresh planner activity — it
    encoded the RUFU-1403 defect: a dispatch whose `status:"planning"` write never landed (planning
    lifecycle lock timeout) left a null-status row that every badge read as idle, so a live planner
    rendered "Ready". The null-status arm is now the fix's subject; the negative controls below keep
    every OTHER durable status excluded.
    */
    expect(isTaskPlanningActive({ status: undefined, recentAgentActivityAt: "2026-08-05T10:01:00.000Z" }, { now })).toBe(true);
    expect(isTaskPlanningActive({ status: null as any, recentAgentActivityAt: "2026-08-05T10:01:00.000Z" }, { now })).toBe(true);
    expect(isTaskPlanningActive({ status: undefined, recentAgentActivityAt: "2026-08-05T10:01:00.000Z" }, { globalPaused: true, now })).toBe(false);
    expect(isTaskPlanningActive({ status: "failed", recentAgentActivityAt: "2026-08-05T10:01:00.000Z" }, { now })).toBe(false);
    expect(isTaskPlanningActive({ status: "queued", recentAgentActivityAt: "2026-08-05T10:01:00.000Z" }, { now })).toBe(false);
    expect(isTaskPlanningActive({ status: "reviewing", recentAgentActivityAt: "2026-08-05T10:01:00.000Z" }, { now })).toBe(false);
  });

  it("expires historical or malformed planner activity", () => {
    const now = Date.parse("2026-08-05T10:05:00.000Z");
    expect(isTaskPlanningActive(
      { status: "needs-replan", recentAgentActivityAt: new Date(now - PLANNER_ACTIVITY_LIVE_WINDOW_MS - 1).toISOString() },
      { now },
    )).toBe(false);
    expect(isTaskPlanningActive({ status: "needs-replan", recentAgentActivityAt: "not-a-date" }, { now })).toBe(false);
    // FNXC:PlanningBadgeTruthfulness 2026-12-08-02:44: the null-status arm decays with the same window.
    expect(isTaskPlanningActive(
      { status: null as any, recentAgentActivityAt: new Date(now - PLANNER_ACTIVITY_LIVE_WINDOW_MS - 1).toISOString() },
      { now },
    )).toBe(false);
    expect(isTaskPlanningActive({ status: null as any, recentAgentActivityAt: "not-a-date" }, { now })).toBe(false);
  });
});

describe("getTaskStatusBadgeLabel", () => {
  it("preserves the raw runtime label when recovery metadata is absent or zero", () => {
    expect(getTaskStatusBadgeLabel("executing", t)).toBe("executing");
    expect(getTaskStatusBadgeLabel("executing", t, undefined, { recoveryRetryCount: 0 })).toBe("executing");
  });

  it("renders recovery state while preserving explicit stationary-state precedence", () => {
    expect(getTaskStatusBadgeLabel("executing", t, undefined, { recoveryRetryCount: 2 })).toBe("Recovery pending");
    expect(getTaskStatusBadgeLabel("executing", t, undefined, { recoveryDisposition: "verification-pending" })).toBe("Recovery pending");
    expect(getTaskStatusBadgeLabel("needs-replan", t, undefined, { recoveryDisposition: "escalated-reseed" })).toBe("Recovery reseeded");
    /*
    FNXC:ReseedLaneDiscriminator 2026-11-12-15:06 (RUFU-575 code review P0):
    The split lanes share one operator copy. The badge answers "a recovery reseeded this card", which is
    true for either author; which lane may Retry against it is a predicate question, not a label one. The
    `queued` row is the shape that matters — an execution-reseeded card waiting for a slot keeps this
    badge for its whole wait, which is exactly why the value could not stay lane-ambiguous downstream.
    */
    expect(getTaskStatusBadgeLabel("queued", t, undefined, { recoveryDisposition: "escalated-execution-reseed" })).toBe("Recovery reseeded");
    expect(getTaskStatusBadgeLabel("needs-replan", t, undefined, { paused: true, recoveryRetryCount: 2 })).toBe("Paused");
    expect(getTaskStatusBadgeLabel("needs-replan", t, undefined, { awaitingApproval: true, recoveryRetryCount: 2 })).toBe("Awaiting Approval");
    expect(getTaskStatusBadgeLabel("needs-replan", t, undefined, { externalBlocked: true, recoveryRetryCount: 2 })).toBe("Blocked");
  });

  it("maps external Blocked to operator copy while waiting states remain distinct", () => {
    expect(getTaskStatusBadgeLabel("blocked", t)).toBe("Blocked");
    expect(getTaskStatusBadgeLabel("contention-hold", t)).toBe("Waiting");
    expect(getTaskStatusBadgeLabel("queued", t)).toBe("Queued");
  });

  it("renders an operator-facing workspace contention wait rather than its engine token", () => {
    expect(getTaskStatusBadgeLabel("contention-hold", t, undefined, {
      sessionContentionWaitReason: "repository Merge held by MRG-050",
    })).toBe("Waiting on {{reason}}");
    expect(getTaskStatusBadgeLabel("contention-hold", t)).toBe("Waiting");
  });

  it("maps the full AI merge pipeline to Merging…", () => {
    for (const status of ["merging", "merging-pr", "reviewing", "landing"]) {
      expect(getTaskStatusBadgeLabel(status, t)).toBe("Merging…");
    }
  });

  it("keeps merging-fix distinct", () => {
    expect(getTaskStatusBadgeLabel("merging-fix", t)).toBe("Merging fixes…");
  });

  it("keeps merging-fix over a still-running workflow-step label", () => {
    // A pre-merge step's running state can survive into a merge-fix retry; the badge must not regress to the step name.
    expect(getTaskStatusBadgeLabel("merging-fix", t, "Plan Review")).toBe("Merging fixes…");
  });

  it("keeps every active-merge status over a still-running workflow-step label", () => {
    // The same stale startedAt-without-completedAt step state can survive into the whole merge pipeline.
    for (const status of ["merging", "merging-pr", "reviewing", "landing"]) {
      expect(getTaskStatusBadgeLabel(status, t, "Code Review")).toBe("Merging…");
    }
  });

  it("lets a running workflow-step label override other statuses", () => {
    expect(getTaskStatusBadgeLabel("planning", t, "Plan Review")).toBe("Plan Review");
    expect(getTaskStatusBadgeLabel("needs-replan", t, "Plan Review")).toBe("Plan Review");
  });

  it("maps needs-replan to the operator-facing Revising label", () => {
    const label = getTaskStatusBadgeLabel("needs-replan", t);
    expect(label).toBe("Revising");
    expect(label).not.toBe("Replan");
  });

  /*
  FNXC:TaskStatusBadge 2026-07-26-14:05:
  With the Plan Review gate badge naming itself, callers drop the workflow-step override while it
  renders — so this branch is now what a planning card actually reads, and it must be operator copy
  rather than the raw engine token it used to expose.
  */
  it("maps the planning status to operator copy, not the engine token", () => {
    expect(getTaskStatusBadgeLabel("planning", t)).toBe("Planning");
  });

  it("passes through non-merge statuses", () => {
    expect(getTaskStatusBadgeLabel("failed", t)).toBe("failed");
    expect(getTaskStatusBadgeLabel(null, t)).toBe("");
  });
});

/*
FNXC:TaskStatusBadge 2026-11-26-16:12 (RUFU-1232) - operator: "does not bother me that WIP fills up, it
bothers me that a card blinks In progress while it plainly cannot move because another card blocks it":
Seven cards measured in the implementation lane at 2026-11-26T16:05Z carried `status = "queued"` and an
`overlap_blocked_by` naming their blocker, and rendered NO status chip, because three precedence rules each
excluded them. TaskCard, the grouped ListView path, and the mobile ListView path all read this one authority,
so the whole surface family is asserted here rather than three times in three renderers.
*/
describe("getTaskWipLifecycleBadgeLabel with a named blocker", () => {
  // Interpolates like i18next so the assertion covers WHICH card the chip names, not just its wording.
  const ti = ((key: string, fallback?: unknown, options?: Record<string, string>) => {
    const text = typeof fallback === "string" ? fallback : key;
    return options ? text.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => options[name] ?? "") : text;
  }) as unknown as TFunction<"app">;

  const wip = { isWipColumn: true, lifecycleLabel: "Implementing" };

  it("names the blocker where the card previously said nothing", () => {
    expect(getTaskWipLifecycleBadgeLabel("queued", ti, { ...wip, blockerTaskId: "RUFU-687" }))
      .toBe("Blocked by RUFU-687");
    expect(getTaskWipLifecycleBadgeLabel(null, ti, { ...wip, blockerTaskId: "RUFU-524" }))
      .toBe("Blocked by RUFU-524");
  });

  it("says the blocker rather than the lane label when both would fit", () => {
    const label = getTaskWipLifecycleBadgeLabel(" ", ti, { ...wip, blockerTaskId: "RUFU-486" });
    expect(label).toBe("Blocked by RUFU-486");
    expect(label).not.toContain("Implementing");
  });

  it("claims no wait while an agent is on the card", () => {
    for (const status of ["executing", "planning", "reviewing", "merging"]) {
      expect(getTaskWipLifecycleBadgeLabel(status, ti, { ...wip, blockerTaskId: "RUFU-687" })).toBeNull();
    }
  });

  it("keeps the pre-existing behavior for a WIP card that names no blocker", () => {
    expect(getTaskWipLifecycleBadgeLabel("queued", ti, wip)).toBeNull();
    expect(getTaskWipLifecycleBadgeLabel("", ti, wip)).toBe("Implementing");
    expect(getTaskWipLifecycleBadgeLabel("", ti, { isWipColumn: true, lifecycleLabel: null }))
      .toBe("In progress");
  });

  it("stays silent outside a WIP lane, where the queued badge family owns the card", () => {
    expect(getTaskWipLifecycleBadgeLabel("queued", ti, { isWipColumn: false, blockerTaskId: "RUFU-687" })).toBeNull();
  });

  it("prefers the executor-written overlap wait over the declared dependency edge", () => {
    expect(getTaskNamedBlockerId({ overlapBlockedBy: "RUFU-687", blockedBy: "RUFU-524" })).toBe("RUFU-687");
    expect(getTaskNamedBlockerId({ overlapBlockedBy: "  ", blockedBy: " RUFU-524 " })).toBe("RUFU-524");
    expect(getTaskNamedBlockerId({ overlapBlockedBy: null, blockedBy: null })).toBeNull();
    expect(getTaskNamedBlockerId({})).toBeNull();
  });

  it("treats only the engine's own waiting tokens as able to carry the chip", () => {
    expect(isWaitingEngineStatus("queued")).toBe(true);
    expect(isWaitingEngineStatus("contention-hold")).toBe(true);
    expect(isWaitingEngineStatus("")).toBe(true);
    expect(isWaitingEngineStatus(null)).toBe(true);
    expect(isWaitingEngineStatus("running")).toBe(false);
  });
});
