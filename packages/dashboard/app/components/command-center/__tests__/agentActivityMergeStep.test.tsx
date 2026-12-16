/*
FNXC:MergeLaneEvidence 2026-12-16-10:36 (RUFU-1289):
The Activity panel must render a `merge:step` row instead of dropping it: the type is present in the
presentation config and the client union, it is NOT in the org-chart hidden set, and its label
resolves through the default `commandCenter.agentActivity.eventTypes.<type>` key. The compile-time
assignment below is the divergence guard: if core grows an event type this client union does not
mirror, the typecheck fails here.
*/
import { describe, expect, it } from "vitest";
import { AGENT_ACTIVITY_EVENT_TYPES } from "@fusion/core";
import type { AgentActivityEventType as ClientAgentActivityEventType } from "../../api";
import { AGENT_ACTIVITY_TYPE_CONFIG, resolveAgentActivityPresentation } from "../agentActivityPresentation";
import { HIDDEN_AGENT_ACTIVITY_TYPES, isHiddenAgentActivityType } from "../../agentsOrgChartActivity";

/** Compile-time divergence guard: core's full enum must fit the client union. */
const _coreTypesFitClientUnion: readonly ClientAgentActivityEventType[] = AGENT_ACTIVITY_EVENT_TYPES;

describe("merge:step presentation (RUFU-1289)", () => {
  it("enrolls merge:step in the type config with an existing icon/color vocabulary", () => {
    const config = AGENT_ACTIVITY_TYPE_CONFIG["merge:step"];
    expect(config).toBeDefined();
    expect(config.icon).toBeTruthy();
    expect(config.color).toMatch(/^var\(--/);
  });

  it("resolves the label through the default eventTypes key", () => {
    const resolved = resolveAgentActivityPresentation("merge:step", { step: "apply", outcome: "passed" });
    expect(resolved.labelKey).toBe("commandCenter.agentActivity.eventTypes.merge:step");
    expect(resolved.fallbackLabel).toBe("Merge step");
  });

  it("is never hidden from the org-chart activity stream", () => {
    expect(HIDDEN_AGENT_ACTIVITY_TYPES.has("merge:step")).toBe(false);
    expect(isHiddenAgentActivityType("merge:step")).toBe(false);
  });

  it("keeps every core event type present in the config and the hidden-set contract", () => {
    for (const type of AGENT_ACTIVITY_EVENT_TYPES) {
      expect(AGENT_ACTIVITY_TYPE_CONFIG[type], `missing config for ${type}`).toBeDefined();
    }
    expect(_coreTypesFitClientUnion.length).toBe(AGENT_ACTIVITY_EVENT_TYPES.length);
  });
});