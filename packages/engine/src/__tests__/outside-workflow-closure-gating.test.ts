import { describe, expect, it } from "vitest";
import { evaluateAgentActionGate } from "../agents/agent-action-gate.js";
import { classifyPermanentAgentToolCall } from "../agents/permanent-agent-gating.js";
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
