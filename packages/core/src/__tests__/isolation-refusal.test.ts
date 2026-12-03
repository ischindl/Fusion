// @vitest-environment node

import { afterEach, describe, expect, it } from "vitest";

import {
  HYBRID_EXECUTOR_ENV_REMEDY,
  HYBRID_EXECUTOR_ENV_VAR,
  IN_PROCESS_ISOLATION_MODE,
  ISOLATION_REFUSAL_REASON,
  buildIsolationRefusalMessage,
  buildIsolationModeRequirementNotice,
  isolationModeLooksUnhonoredLocally,
  needsHonorBoundIsolationRuntime,
} from "../central/isolation-refusal.js";

/*
FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
The symptom this card removes is a setting that produced NOTHING observable: a project switched to
`child-process` on a single-node local install got no worker process, no log line, and no error. Every
surface that can accept the mode now shares the sentence built here, so these assertions are the contract
each of those surfaces reuses rather than re-authors. They assert behavior (which values refuse, what the
refusal states), never comment text or source prose.
*/
describe("isolation refusal sentence", () => {
  describe("needsHonorBoundIsolationRuntime", () => {
    it("refuses only the mode that needs a runtime this process cannot build", () => {
      expect(needsHonorBoundIsolationRuntime("child-process")).toBe(true);
    });

    it("stays silent for in-process and for every unasked-for value", () => {
      /*
      The zero-noise control: 24 production projects legitimately run in-process, and a missing/unknown
      value is coerced to in-process upstream rather than refused. A predicate that flagged these would
      turn a boot-time truth into 24 log lines plus 24 audit rows per start.
      */
      expect(needsHonorBoundIsolationRuntime("in-process")).toBe(false);
      expect(needsHonorBoundIsolationRuntime(undefined)).toBe(false);
      expect(needsHonorBoundIsolationRuntime(null)).toBe(false);
      expect(needsHonorBoundIsolationRuntime("")).toBe(false);
      expect(needsHonorBoundIsolationRuntime("child_process")).toBe(false);
      expect(needsHonorBoundIsolationRuntime(true)).toBe(false);
      expect(needsHonorBoundIsolationRuntime(0)).toBe(false);
    });
  });

  describe("buildIsolationRefusalMessage", () => {
    const message = buildIsolationRefusalMessage({
      projectLabel: "Project A",
      requestedMode: "child-process",
    });

    it("names the project, both modes, and the remedy in one line", () => {
      expect(message).toContain("Project A");
      expect(message).toContain("child-process");
      expect(message).toContain(IN_PROCESS_ISOLATION_MODE);
      expect(message).toContain(HYBRID_EXECUTOR_ENV_REMEDY);
      expect(message.split("\n")).toHaveLength(1);
    });

    it("states both truths: the mode was not applied and the project runs in-process", () => {
      // Truth one: nothing happened.
      expect(message).toContain("was not applied");
      // Truth two: what IS running instead.
      expect(message).toMatch(/runs "in-process" instead/);
      // The fixed reason code is what the audit row and the HTTP body carry, never this sentence.
      expect(ISOLATION_REFUSAL_REASON).toBe("host-cannot-honor-child-process");
    });

    it("distinguishes a mode left stored from a mode never persisted", () => {
      /*
      The axis an operator acts on: a stored-but-unhonored mode reads as "a restart might apply it", which
      is the false promise RUFU-595 removes from the PATCH route. A refusal that persisted nothing must
      say so, and the default (engine start, CLI note) must not claim it.
      */
      const plain = buildIsolationRefusalMessage({ projectLabel: "P", requestedMode: "child-process" });
      const unpersisted = buildIsolationRefusalMessage({
        projectLabel: "P",
        requestedMode: "child-process",
        notPersisted: true,
      });
      expect(plain).not.toContain("not persisted");
      expect(unpersisted).toContain("not persisted");
      expect(unpersisted.startsWith(plain)).toBe(true);
    });

    it("falls back to a generic subject for a blank label instead of naming nobody", () => {
      expect(buildIsolationRefusalMessage({ projectLabel: "  ", requestedMode: "child-process" })).toContain(
        "this project",
      );
    });

    it("is pure: no environment read can change the sentence", () => {
      /*
      The CLI and the dashboard resolve the gate separately (each from its own process environment), so the
      shared sentence must not quietly consult `process.env` and disagree with whoever renders it. Purity is
      observable behavior here, not a style preference.
      */
      const prior = process.env.FUSION_HYBRID_EXECUTOR;
      process.env.FUSION_HYBRID_EXECUTOR = "1";
      const withOverride = buildIsolationRefusalMessage({
        projectLabel: "Project A",
        requestedMode: "child-process",
      });
      if (prior === undefined) delete process.env.FUSION_HYBRID_EXECUTOR;
      else process.env.FUSION_HYBRID_EXECUTOR = prior;
      expect(withOverride).toBe(message);
    });
  });

  afterEach(() => {
    // The purity case restores the variable itself; this guards a failed assertion from leaking state.
    delete process.env.FUSION_HYBRID_EXECUTOR;
  });
});

/*
FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
The CLI cannot see the engine's verdict — the daemon re-derives the HybridExecutor gate from its own service
environment at start — so it gets a notice that states the requirement plus the two inputs it actually read.
These cases hold the line between an observation and a claim, which is the whole difference between the two
sentences this module exports.
*/
describe("buildIsolationModeRequirementNotice", () => {
  it("states the requirement and the inputs this process read", () => {
    const notice = buildIsolationModeRequirementNotice({
      projectLabel: "Sensor API",
      requestedMode: "child-process",
      remoteNodeCount: 0,
      envOverride: undefined,
    });

    expect(notice).toContain("child-process");
    expect(notice).toContain('"Sensor API"');
    expect(notice).toContain("Only a HybridExecutor-capable host runs it");
    expect(notice).toContain("0 registered remote nodes");
    expect(notice).toContain(`${HYBRID_EXECUTOR_ENV_VAR} unset`);
    // Where the verdict lives: the engine says it at start, the CLI does not pre-empt it.
    expect(notice).toContain(ISOLATION_REFUSAL_REASON);
    expect(notice).not.toContain("was not applied");
  });

  it("keeps an unreadable node registry distinct from a registry that answered zero", () => {
    const notice = buildIsolationModeRequirementNotice({
      projectLabel: "Sensor API",
      requestedMode: "child-process",
      remoteNodeCount: null,
      envOverride: undefined,
    });

    expect(notice).toContain("no readable node registry");
    expect(notice).not.toMatch(/\b0 registered remote nodes\b/);
  });

  it("echoes an explicit opt-out rather than calling it unset", () => {
    const notice = buildIsolationModeRequirementNotice({
      projectLabel: "Sensor API",
      requestedMode: "child-process",
      remoteNodeCount: 3,
      envOverride: "0",
    });

    expect(notice).toContain("=0 forces it off");
    expect(notice).not.toContain("unset");
  });

  it("pluralizes the node count instead of hardcoding the zero form", () => {
    const one = buildIsolationModeRequirementNotice({
      projectLabel: "a",
      requestedMode: "child-process",
      remoteNodeCount: 1,
      envOverride: undefined,
    });
    const many = buildIsolationModeRequirementNotice({
      projectLabel: "a",
      requestedMode: "child-process",
      remoteNodeCount: 2,
      envOverride: undefined,
    });

    expect(one).toContain("1 registered remote node and");
    expect(many).toContain("2 registered remote nodes and");
  });
});

describe("isolationModeLooksUnhonoredLocally", () => {
  it.each([
    ["no remote node and no override", 0, undefined, true],
    ["an unreadable registry", null, undefined, true],
    ["an explicit opt-out with remote nodes present", 3, "0", true],
    ["a remote node registered", 2, undefined, false],
    ["the env override with no remote node", 0, "1", false],
    ["the env override with an unreadable registry", null, "1", false],
  ])("reads %s as", (_label, remoteNodeCount, envOverride, expected) => {
    expect(
      isolationModeLooksUnhonoredLocally({ remoteNodeCount, envOverride }),
    ).toBe(expected);
  });

  it("treats an unrecognised override value as no override at all", () => {
    // The gate's own parser only honors "1" and "0"; anything else must not silence the note on its own.
    expect(
      isolationModeLooksUnhonoredLocally({ remoteNodeCount: 0, envOverride: "true" }),
    ).toBe(true);
  });

  it("agrees with the refusal vocabulary about which mode is honor-bound", () => {
    expect(needsHonorBoundIsolationRuntime(IN_PROCESS_ISOLATION_MODE)).toBe(false);
    expect(needsHonorBoundIsolationRuntime("child-process")).toBe(true);
  });
});
