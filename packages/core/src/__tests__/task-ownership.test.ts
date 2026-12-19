/**
 * FNXC:TaskOwnershipRead 2026-12-18-19:46 (RUFU-1096):
 * Pure in-memory state table for the ownership derivation. Every data state in the task's Surface
 * Enumeration gets a row here, and each row asserts the STATE, the HOLDER, and the exact TOKEN the
 * surfaces will print — the token pair that must differ (planner scratch vs the RUFU-454 shape) is
 * the regression this revision demands.
 */
import { describe, expect, it } from "vitest";
import {
  deriveTaskOwnership,
  formatTaskOwnershipToken,
  formatTaskOwnershipLine,
  decideTaskOwnershipRebind,
  formatTaskOwnershipRebindRefusal,
  MAX_TASK_OWNERSHIP_TOKEN_CHARS,
  type TaskOwnershipInput,
} from "../index.js";
import * as gateBarrel from "../index.gate.js";

/** The RUFU-454 shape: the card that LIED — held by execution, readable as unowned. */
function rufu454Shape(): TaskOwnershipInput {
  return {
    column: "in-progress",
    status: undefined,
    branch: "fusion/rufu-454",
    worktree: ".fusion/worktrees/rufu-454",
    firstExecutionAt: "2026-11-18T19:20:00.000Z",
    executionStartedAt: "2026-11-18T19:20:00.000Z",
    assignedAgentId: null,
    checkedOutBy: null,
  } as TaskOwnershipInput; // branch/worktree ride along ONLY to prove the ladder ignores them.
}

/** The planner-scratch shape: most of this board's todo backlog. NOT a holder. */
function plannerScratchShape(): TaskOwnershipInput {
  return {
    column: "todo",
    status: undefined,
    branch: "fusion/rufu-1090",
    worktree: ".fusion/worktrees/rufu-1090",
    assignedAgentId: null,
    checkedOutBy: null,
  } as TaskOwnershipInput;
}

function freshIntakeCard(): TaskOwnershipInput {
  return {
    column: "todo",
    status: undefined,
    assignedAgentId: null,
    checkedOutBy: null,
  };
}

describe("deriveTaskOwnership — the closed five-state ladder (RUFU-1096)", () => {
  it("answers unassigned for a fresh intake card (every ownership source empty)", () => {
    const ownership = deriveTaskOwnership(freshIntakeCard());
    expect(ownership.state).toBe("unassigned");
    expect(ownership.holder).toBeUndefined();
    expect(formatTaskOwnershipToken(ownership)).toBe("owner:none");
  });

  it("answers agent-assigned naming the durable assignee (executor-role card)", () => {
    const ownership = deriveTaskOwnership({ ...freshIntakeCard(), assignedAgentId: "agent-bfca6568" });
    expect(ownership.state).toBe("agent-assigned");
    expect(ownership.holder).toBe("agent-bfca6568");
    expect(ownership.evidence).toEqual(["assignedAgentId"]);
    expect(formatTaskOwnershipToken(ownership)).toBe("owner:agent-agent-bfca6568");
  });

  it("answers agent-assigned for an audit-only assignee without claiming an execution lane", () => {
    // The derivation names WHO holds, never what kind of lane: a reviewer-role assignee is the
    // same answer shape as an executor-role one (lane stays undefined unless enrichment supplies it).
    const ownership = deriveTaskOwnership({ ...freshIntakeCard(), assignedAgentId: "agent-audit" });
    expect(ownership.state).toBe("agent-assigned");
    expect(ownership.lane).toBeUndefined();
  });

  it("answers lane-held for the cleared-after-handoff card with a live work item", () => {
    const ownership = deriveTaskOwnership(rufu454Shape(), {
      enrichment: { workItems: [{ state: "held", runId: "run-1", workflowRole: "executor" }] },
    });
    expect(ownership.state).toBe("lane-held");
    expect(ownership.evidence).toEqual(["workflowWorkItem"]);
    expect(ownership.lane).toBe("executor");
    expect(ownership.runId).toBe("run-1");
  });

  it("answers unassigned for planner scratch: branch + worktree, no stamps, intake lane", () => {
    const ownership = deriveTaskOwnership(plannerScratchShape());
    expect(ownership.state).toBe("unassigned");
    expect(formatTaskOwnershipToken(ownership)).toBe("owner:none");
  });

  it("answers lane-held for the RUFU-454 shape: execution lane + stamps, both agent columns NULL", () => {
    const ownership = deriveTaskOwnership(rufu454Shape());
    expect(ownership.state).toBe("lane-held");
    expect(ownership.holder).toBeUndefined();
    expect(ownership.lane).toBe("executor");
    expect(ownership.evidence).toEqual(["firstExecutionAt", "executionStartedAt"]);
  });

  it("NEVER shares an answer between planner scratch and the RUFU-454 shape", () => {
    const scratch = formatTaskOwnershipToken(deriveTaskOwnership(plannerScratchShape()));
    const held = formatTaskOwnershipToken(deriveTaskOwnership(rufu454Shape()));
    expect(scratch).toBe("owner:none");
    expect(held).toBe("owner:lane(executor)");
    expect(scratch).not.toBe(held);
  });

  it("does not report a sticky-stamp rebound (planner lane + needs-replan) as a live holder", () => {
    const ownership = deriveTaskOwnership({
      column: "todo",
      status: "needs-replan",
      firstExecutionAt: "2026-11-01T00:00:00.000Z",
      executionStartedAt: "2026-11-01T00:00:00.000Z",
      assignedAgentId: null,
      checkedOutBy: null,
    });
    expect(ownership.state).toBe("unassigned");
    expect(formatTaskOwnershipToken(ownership)).toBe("owner:none");
  });

  it("excludes lane-held under a planning status even in an unnamed column (renamed vocabulary)", () => {
    const ownership = deriveTaskOwnership({
      column: "custom-plan-lane",
      status: "planning",
      firstExecutionAt: "2026-11-01T00:00:00.000Z",
      assignedAgentId: null,
      checkedOutBy: null,
    });
    expect(ownership.state).toBe("unassigned");
  });

  it("honors a caller-supplied planner column vocabulary", () => {
    const ownership = deriveTaskOwnership({
      column: "intake",
      firstExecutionAt: "2026-11-01T00:00:00.000Z",
      assignedAgentId: null,
      checkedOutBy: null,
    }, { plannerColumnIds: ["intake"] });
    expect(ownership.state).toBe("unassigned");
    // The same card in a non-planner column answers lane-held.
    const elsewhere = deriveTaskOwnership({
      column: "in-progress",
      firstExecutionAt: "2026-11-01T00:00:00.000Z",
      assignedAgentId: null,
      checkedOutBy: null,
    }, { plannerColumnIds: ["intake"] });
    expect(elsewhere.state).toBe("lane-held");
  });

  it("answers lane-held with the run id when a live work item carries one", () => {
    const ownership = deriveTaskOwnership(freshIntakeCard(), {
      enrichment: { workItems: [{ state: "running", runId: "run-42" }] },
    });
    expect(ownership.state).toBe("lane-held");
    expect(ownership.runId).toBe("run-42");
    expect(ownership.lane).toBeUndefined();
    expect(formatTaskOwnershipToken(ownership)).toBe("owner:lane(executor)");
  });

  it("prefers a checkout lease over the durable assignee and names both when they differ", () => {
    const input = { ...freshIntakeCard(), assignedAgentId: "agent-a", checkedOutBy: "agent-b" };
    const ownership = deriveTaskOwnership(input);
    expect(ownership.state).toBe("checkout-lease");
    expect(ownership.holder).toBe("agent-b");
    const line = formatTaskOwnershipLine(ownership, input);
    expect(line).toContain("owner:lease(agent-b)");
    expect(line).toContain("agent-a");
  });

  it("answers unknown for a partial projection and never collapses it into unassigned", () => {
    const ownership = deriveTaskOwnership({});
    expect(ownership.state).toBe("unknown");
    const token = formatTaskOwnershipToken(ownership);
    expect(token).toBe("owner:unknown");
    expect(token).not.toBe(formatTaskOwnershipToken(deriveTaskOwnership(freshIntakeCard())));
  });

  it("answers unknown when enrichment was unavailable and nothing earlier answered", () => {
    const ownership = deriveTaskOwnership(freshIntakeCard(), { enrichment: { unavailable: true } });
    expect(ownership.state).toBe("unknown");
    expect(formatTaskOwnershipToken(ownership)).toBe("owner:unknown");
  });

  it("lets execution evidence answer when the lane query failed (rung 4 before rung 5)", () => {
    const ownership = deriveTaskOwnership(rufu454Shape(), { enrichment: { unavailable: true } });
    expect(ownership.state).toBe("lane-held");
    expect(ownership.evidence).toEqual(["firstExecutionAt", "executionStartedAt"]);
  });

  it("enriches an agent-assigned card with lane/run detail without downgrading it", () => {
    const ownership = deriveTaskOwnership({ ...freshIntakeCard(), assignedAgentId: "agent-x" }, {
      enrichment: { workItems: [{ state: "running", runId: "run-9", workflowRole: "reviewer" }] },
    });
    expect(ownership.state).toBe("agent-assigned");
    expect(ownership.holder).toBe("agent-x");
    expect(ownership.lane).toBe("reviewer");
    expect(ownership.runId).toBe("run-9");
  });

  it("treats absent enrichment as NOT consulted, never as unavailable", () => {
    // The list/search path skips the live-lane rung by design; a PLANNER-lane card positively rules
    // a live hold out, so it answers unassigned — never "upgraded" to a holder.
    const ownership = deriveTaskOwnership(freshIntakeCard());
    expect(ownership.state).toBe("unassigned");
  });

  it("applies the gap rule: a row-fields-only read in a non-planner lane answers unknown, never unassigned", () => {
    /* Code-review B3: list/search/mirror/CLI-show cannot consult the live lane. In an execution or
       review lane without stamps or durable holders, a live hold is possible but unprovable from
       row fields — the honest answer is unknown, and it must never collapse into unassigned. */
    const input: TaskOwnershipInput = { column: "in-review", assignedAgentId: null, checkedOutBy: null };
    const ownership = deriveTaskOwnership(input);
    expect(ownership.state).toBe("unknown");
    expect(ownership.unknownReason).toBe("lane-read-unavailable");
    expect(formatTaskOwnershipToken(ownership)).toBe("owner:unknown");
    // The same card WITH an enrichment read that found no live work item positively rules the hold
    // out and answers unassigned.
    const enriched = deriveTaskOwnership(input, { enrichment: { workItems: [] } });
    expect(enriched.state).toBe("unassigned");
    expect(formatTaskOwnershipToken(enriched)).toBe("owner:none");
  });

  it("the gap rule never applies to a planner lane or a planning status", () => {
    expect(deriveTaskOwnership({ column: "todo", assignedAgentId: null }).state).toBe("unassigned");
    expect(deriveTaskOwnership({ column: "in-review", status: "needs-replan", assignedAgentId: null }).state).toBe("unassigned");
  });

  it("answers unknown (never lane-held, never unassigned) for a finished card with execution stamps", () => {
    /* Code-review B5: a completed card has no live owner. done + stamps must not claim lane-held,
       and must not answer unassigned either (an archived card is not a routing invitation). */
    for (const column of ["done", "archived"]) {
      const ownership = deriveTaskOwnership({
        column,
        firstExecutionAt: "2026-11-01T00:00:00.000Z",
        assignedAgentId: null,
        checkedOutBy: null,
      });
      expect(ownership.state, `column ${column}`).toBe("unknown");
      expect(ownership.unknownReason).toBe("terminal-lane");
      expect(formatTaskOwnershipToken(ownership)).toBe("owner:unknown");
    }
  });

  it("honors a caller-supplied terminal vocabulary for a renamed complete column", () => {
    const input: TaskOwnershipInput = {
      column: "shipped",
      firstExecutionAt: "2026-11-01T00:00:00.000Z",
      assignedAgentId: null,
      checkedOutBy: null,
    };
    // Without the resolved vocabulary the legacy default does not know "shipped" → lane-held.
    expect(deriveTaskOwnership(input).state).toBe("lane-held");
    // With it, the renamed complete lane is excluded like done/archived.
    const ownership = deriveTaskOwnership(input, { terminalColumnIds: ["done", "archived", "shipped"] });
    expect(ownership.state).toBe("unknown");
    expect(ownership.unknownReason).toBe("terminal-lane");
  });

  it("never claims a live lane hold for a finished card even with a live work item", () => {
    const ownership = deriveTaskOwnership(
      { column: "done", assignedAgentId: null, checkedOutBy: null },
      { enrichment: { workItems: [{ state: "running", runId: "run-stale" }] } },
    );
    expect(ownership.state).toBe("unknown");
    expect(ownership.unknownReason).toBe("terminal-lane");
  });

  it("records why a partial projection is unknown", () => {
    const ownership = deriveTaskOwnership({});
    expect(ownership.unknownReason).toBe("partial-projection");
  });
});

describe("formatTaskOwnershipToken budget", () => {
  it("stays inside the 32-character budget even for a long agent id", () => {
    const ownership = deriveTaskOwnership({ ...freshIntakeCard(), assignedAgentId: "agent-" + "x".repeat(40) });
    const token = formatTaskOwnershipToken(ownership);
    expect(token.length).toBeLessThanOrEqual(MAX_TASK_OWNERSHIP_TOKEN_CHARS);
  });
});

describe("decideTaskOwnershipRebind — the shared re-bind guard decision (code-review B1/B2)", () => {
  const input = (overrides: Partial<TaskOwnershipInput>): TaskOwnershipInput => ({
    column: "todo",
    assignedAgentId: null,
    checkedOutBy: null,
    ...overrides,
  });

  it("refuses an unknown answer unless the caller declares takeOwnership (B1)", () => {
    const ownership = deriveTaskOwnership(input({}), { enrichment: { unavailable: true } });
    expect(ownership.state).toBe("unknown");
    const decision = decideTaskOwnershipRebind(input({}), ownership, "agent-002");
    expect(decision.refused).toBe(true);
    // The refusal sentence says explicitly that unknown is NOT "nobody owns it".
    const sentence = formatTaskOwnershipRebindRefusal("FN-1", input({}), decision, "agent-002");
    expect(sentence).toContain("unknown");
    expect(sentence).toContain("NOT \"nobody owns it\"");
    expect(sentence).toContain("takeOwnership: true");
  });

  it("refuses when EITHER durable source names another holder (B2: lease holder requesting over another assignee)", () => {
    /* The derivation keeps lease precedence for the READ answer (holder = agent-b), but the re-bind
       must still refuse: agent-b requesting would overwrite agent-a's durable assignment. */
    const both = input({ assignedAgentId: "agent-a", checkedOutBy: "agent-b" });
    const ownership = deriveTaskOwnership(both);
    expect(ownership.state).toBe("checkout-lease");
    expect(ownership.holder).toBe("agent-b");
    const decision = decideTaskOwnershipRebind(both, ownership, "agent-b");
    expect(decision.refused).toBe(true);
    expect(decision.otherHolders).toEqual(["agent-a"]);
    const sentence = formatTaskOwnershipRebindRefusal("FN-1", both, decision, "agent-b");
    expect(sentence).toContain("durable assignee agent-a");
    expect(sentence).toContain("assignedAgentId");
  });

  it("refuses a lane-held card and names the lane with its evidence fields", () => {
    const held = input({ column: "in-progress", firstExecutionAt: "2026-11-01T00:00:00.000Z" });
    const ownership = deriveTaskOwnership(held);
    expect(ownership.state).toBe("lane-held");
    const decision = decideTaskOwnershipRebind(held, ownership, "agent-002");
    expect(decision.refused).toBe(true);
    const sentence = formatTaskOwnershipRebindRefusal("FN-1", held, decision, "agent-002");
    expect(sentence).toContain("a workflow lane (executor)");
    expect(sentence).toContain("firstExecutionAt");
  });

  it("allows an unassigned card, a re-assign of the current holder, and a sole matching holder", () => {
    const fresh = input({});
    const freshOwnership = deriveTaskOwnership(fresh);
    expect(decideTaskOwnershipRebind(fresh, freshOwnership, "agent-002").refused).toBe(false);

    const mine = input({ assignedAgentId: "agent-002" });
    const mineOwnership = deriveTaskOwnership(mine);
    expect(decideTaskOwnershipRebind(mine, mineOwnership, "agent-002").refused).toBe(false);

    const leaseMine = input({ checkedOutBy: "agent-002" });
    const leaseOwnership = deriveTaskOwnership(leaseMine);
    expect(decideTaskOwnershipRebind(leaseMine, leaseOwnership, "agent-002").refused).toBe(false);
  });
});

describe("formatTaskOwnershipLine — unknown reasons are never rendered as nobody", () => {
  it("renders a terminal-lane unknown as not a routing invitation", () => {
    const line = formatTaskOwnershipLine(deriveTaskOwnership({
      column: "done",
      firstExecutionAt: "2026-11-01T00:00:00.000Z",
      assignedAgentId: null,
    }));
    expect(line).toContain("owner:unknown");
    expect(line).toContain("NOT a routing invitation");
    expect(line).not.toContain("nobody owns this card");
  });

  it("renders a gap-rule unknown as a surface that cannot consult the lane", () => {
    const line = formatTaskOwnershipLine(deriveTaskOwnership({ column: "in-review", assignedAgentId: null }));
    expect(line).toContain("owner:unknown");
    expect(line).toContain("cannot consult the live lane");
    expect(line).not.toContain("nobody owns this card");
  });

  it("embeds the same token and explains the unassigned answer", () => {
    const ownership = deriveTaskOwnership(freshIntakeCard());
    const line = formatTaskOwnershipLine(ownership);
    expect(line).toContain(formatTaskOwnershipToken(ownership));
    expect(line).toContain("nobody owns this card");
    expect(line).toContain("planner's leftover checkout, not a holder");
  });

  it("never renders unknown as nobody", () => {
    const line = formatTaskOwnershipLine(deriveTaskOwnership({}));
    expect(line).toContain("owner:unknown");
    expect(line).not.toContain("nobody owns this card");
  });
});

describe("BOTH core barrels export the ownership derivation (index + index.gate stay in sync)", () => {
  /*
  The engine-core merge-gate project aliases @fusion/core to the gate bundle built from
  index.gate.ts; a one-barrel-only export binds `undefined` there and every engine lane that
  imports the derivation through the namespace would TypeError (the recorded failure shapes are
  the reviewer.test.ts TypeError and the missing-export "is not a function" failures).
  */
  it("re-exports the same module instance from both barrels", () => {
    expect(gateBarrel.deriveTaskOwnership).toBe(deriveTaskOwnership);
    expect(gateBarrel.formatTaskOwnershipToken).toBe(formatTaskOwnershipToken);
    expect(gateBarrel.formatTaskOwnershipLine).toBe(formatTaskOwnershipLine);
    expect(gateBarrel.decideTaskOwnershipRebind).toBe(decideTaskOwnershipRebind);
    expect(gateBarrel.formatTaskOwnershipRebindRefusal).toBe(formatTaskOwnershipRebindRefusal);
    expect(gateBarrel.MAX_TASK_OWNERSHIP_TOKEN_CHARS).toBe(MAX_TASK_OWNERSHIP_TOKEN_CHARS);
  });
});