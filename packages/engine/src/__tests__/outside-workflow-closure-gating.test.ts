import { describe, expect, it, vi } from "vitest";
import {
  evaluateAgentActionGate,
  humanDecisionAlreadyOnRecord,
  type AgentActionGateContext,
} from "../agents/agent-action-gate.js";
import { classifyPermanentAgentToolCall } from "../agents/permanent-agent-gating.js";
import { wrapToolsWithActionGate } from "../pi.js";
import { normalizeAgentPermissionPolicyFromPreset } from "@fusion/core";

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
The gate classification is the load-bearing half of RUFU-1144's tool slice. An unregistered mutating tool
falls through to the unrecognized-tool exempt fallback — which is an ALLOW — so `fn_task_close_external`
must be positively classified in BOTH gate paths, and the two paths must agree. The presets are asserted
from the real policy builder rather than a hand-written rule map, because the thing at risk is precisely
which disposition a preset hands this category by default.
*/

const CLOSED = "RUFU-1144";

describe("outside-workflow closure tool gating", () => {
  it("classifies fn_task_close_external as its own category, never task_agent_mutation and never exempt", () => {
    const decision = evaluateAgentActionGate({
      agentId: "ceo-agent",
      taskId: CLOSED,
      toolName: "fn_task_close_external",
      args: { task_id: CLOSED },
      permissionPolicy: normalizeAgentPermissionPolicyFromPreset("unrestricted"),
    });
    expect(decision.category).toBe("outside_workflow_closure");
    expect(decision.category).not.toBe("task_agent_mutation");
    expect(decision.category).not.toBe("exempt");
    expect(decision.resourceType).toBe("task");
    expect(decision.resourceId).toBe(CLOSED);
  });

  it("resolves the tool to require-approval under every uniform preset, so no default hands an agent this door", () => {
    for (const preset of ["unrestricted", "approval-required", "locked-down"] as const) {
      const decision = evaluateAgentActionGate({
        agentId: "ceo-agent",
        toolName: "fn_task_close_external",
        args: {},
        permissionPolicy: normalizeAgentPermissionPolicyFromPreset(preset),
      });
      expect(decision.category).toBe("outside_workflow_closure");
      expect(decision.disposition).toBe(preset === "locked-down" ? "block" : "require-approval");
    }
  });

  it("honors an explicit disposition for the category, including the operator's explicit allow", () => {
    for (const ruleDisposition of ["allow", "require-approval", "block"] as const) {
      const policy = normalizeAgentPermissionPolicyFromPreset("custom");
      policy.rules = { ...policy.rules, outside_workflow_closure: ruleDisposition };
      const decision = evaluateAgentActionGate({
        agentId: "ceo-agent",
        toolName: "fn_task_close_external",
        args: {},
        permissionPolicy: policy,
      });
      expect(decision.disposition).toBe(ruleDisposition);
    }
  });

  it("classifies the tool identically on the permanent-agent gate path", () => {
    expect(classifyPermanentAgentToolCall("fn_task_close_external", {})).toEqual({
      category: "outside_workflow_closure",
      recognized: true,
    });
  });

  it("still classifies fn_task_bypass_review as review_gate_bypass — the closure is not a bypass affordance", () => {
    const decision = evaluateAgentActionGate({
      agentId: "ceo-agent",
      toolName: "fn_task_bypass_review",
      args: {},
      permissionPolicy: normalizeAgentPermissionPolicyFromPreset("unrestricted"),
    });
    expect(decision.category).toBe("review_gate_bypass");
  });
});

/*
FNXC:OutsideWorkflowClosure 2026-12-02-00:26:
The classification above says a human must decide. These cases pin the OTHER half of the operator's request
(verbatim, 2026-12-02, direct chat): "aktualne to vzdy este vyzaduje potvrdenie co je uplny nezmysel" — the
request was already a durable human row, and the gate filed an approval for it anyway, pausing the agent on a
consent the operator had just given. The gate must ask ONCE: either the click or the proven instruction, never
both. Everything asserted here is observable behavior at the wrapper — whether the tool ran, whether a request
was minted, whether the agent was paused — not the wording of a comment.
*/
function closureHarness(probe?: AgentActionGateContext["alreadyAuthorizedByHumanDecision"]) {
  const executed = vi.fn(async () => ({ content: [{ type: "text" as const, text: "closed" }] }));
  const created = vi.fn(async () => ({ id: "approval-1" }));
  const paused = vi.fn(async () => {});
  const context: AgentActionGateContext = {
    agentId: "agent-ce645ede",
    agentName: "CEO",
    isEphemeral: false,
    taskId: CLOSED,
    permissionPolicy: normalizeAgentPermissionPolicyFromPreset("unrestricted"),
    createApprovalRequest: created as AgentActionGateContext["createApprovalRequest"],
    findApprovalByDedupeKey: async () => null,
    pauseForApproval: paused,
    ...(probe ? { alreadyAuthorizedByHumanDecision: probe } : {}),
  };
  const [wrapped] = wrapToolsWithActionGate([
    { name: "fn_task_close_external", parameters: {}, execute: executed as never } as never,
  ], context);
  return { wrapped: wrapped as unknown as { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }, executed, created, paused };
}

describe("outside-workflow closure gate — a human decision already on record", () => {
  it("runs the closure without minting an approval request when the surface proves the instruction", async () => {
    const probe = vi.fn(async () => true);
    const { wrapped, executed, created, paused } = closureHarness(probe);

    await wrapped.execute("call-1", { id: CLOSED, reason: "landed on main by d2552fd44a" });

    expect(executed).toHaveBeenCalledTimes(1);
    expect(created).not.toHaveBeenCalled();
    expect(paused).not.toHaveBeenCalled();
    // The probe is told WHICH card the approval identity is bound to, so a carry for one card cannot waive another.
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "fn_task_close_external",
      category: "outside_workflow_closure",
      resourceId: CLOSED,
    }));
  });

  it("asks for the click when the surface proves nothing — the consent-by-approval flow is unchanged", async () => {
    const { wrapped, executed, created, paused } = closureHarness(async () => false);

    await wrapped.execute("call-1", { id: CLOSED, reason: "landed on main" });

    expect(executed).not.toHaveBeenCalled();
    expect(created).toHaveBeenCalledTimes(1);
    expect(paused).toHaveBeenCalledTimes(1);
  });

  it("asks for the click when there is no provider at all, so every other lane is byte-identical", async () => {
    const { wrapped, executed, created } = closureHarness(undefined);

    await wrapped.execute("call-1", { id: CLOSED, reason: "landed on main" });

    expect(executed).not.toHaveBeenCalled();
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the provider throws: a broken probe may not become a self-granted door", async () => {
    const { wrapped, executed, created } = closureHarness(async () => { throw new Error("chat store down"); });

    await wrapped.execute("call-1", { id: CLOSED, reason: "landed on main" });

    expect(executed).not.toHaveBeenCalled();
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("never consults the provider under a blocked disposition — proof cannot outvote a block", async () => {
    const probe = vi.fn(async () => true);
    const { wrapped, executed, created } = closureHarness(probe);
    // Re-wrap under the project's blocked policy: the same card, the same provider, a policy that denies it.
    const blockedContext: AgentActionGateContext = {
      agentId: "agent-ce645ede",
      agentName: "CEO",
      isEphemeral: false,
      taskId: CLOSED,
      permissionPolicy: normalizeAgentPermissionPolicyFromPreset("locked-down"),
      createApprovalRequest: async () => ({ id: "approval-1" }),
      findApprovalByDedupeKey: async () => null,
      alreadyAuthorizedByHumanDecision: probe,
    };
    const [blocked] = wrapToolsWithActionGate([
      { name: "fn_task_close_external", parameters: {}, execute: vi.fn(async () => ({ content: [] })) } as never,
    ], blockedContext);

    await (blocked as unknown as { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }).execute("call-1", { id: CLOSED });

    expect(probe).not.toHaveBeenCalled();
    expect(executed).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
  });

  it("treats a provider that never answers as a NO rather than holding the tool call open", async () => {
    vi.useFakeTimers();
    try {
      const decided = humanDecisionAlreadyOnRecord(
        async () => new Promise<boolean>(() => {}),
        { toolName: "fn_task_close_external", category: "outside_workflow_closure", resourceId: CLOSED, args: {} },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(decided).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
