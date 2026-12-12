/**
 * FNXC:ParseRefusalLedgerPreservation 2026-12-12-19:29 (RUFU-1018):
 * A refused plan must leave the card's step ledger exactly as it found it. The shipped defect: the
 * zero-step branch committed `writeSteps(ctx.task, [])` BEFORE the `requireStepsUnlessNoCommits`
 * decision, so the `missing-implementation-steps` refusal landed on an already-emptied ledger —
 * indistinguishable from a freshly created or Reset card, and it destroyed the `done`/`in-progress`
 * progress that `hasLedgerProgress` (resume-placement) reads as RUFU-300's replay protection.
 *
 * This suite pins the invariant across EVERY refusal branch of `ParseStepsNodeRunner.run`, not only
 * the reported one: each refusal keeps its byte-identical routable value AND records zero committed
 * ledger writes. The complement cases pin the writes that must SURVIVE the fix (the `no-steps`
 * success, the Fast synthetic step, a valid parsed plan, and the remediation short-circuit), so the
 * invariant cannot be satisfied by deleting the legitimate writes. The production-reachability case
 * drives the shipped `BUILTIN_STEPWISE_CODING_WORKFLOW_IR` through `WorkflowGraphExecutor` — a
 * helper-only test is not proof.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  BUILTIN_STEPWISE_CODING_WORKFLOW_IR,
  FAST_LANE_STEP_NAME,
  __resetStepParserRegistryForTests,
  type TaskDetail,
  type TaskStep,
  type WorkflowIrNode,
} from "@fusion/core";

import { ParseStepsNodeRunner, type ParseStepsHandlerDeps } from "../workflow-node-runners/parse-steps-runner.js";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";
import { createNoopLegacySeams } from "../workflows/workflow-node-handlers.js";
import {
  registerPluginStepParsers,
  unregisterPluginStepParsers,
} from "../plugins/plugin-parser-adapter.js";

const settingsOn = () => ({ experimentalFeatures: { workflowGraphExecutor: true } });

const node = (config: Record<string, unknown>): WorkflowIrNode => ({ id: "parse", kind: "parse-steps", config });

/**
 * The shared live ledger: real execution progress with NO remediation marker, so the
 * `preserved-remediation-steps` short-circuit does not fire and the parse path is exercised in full.
 * This is the exact shape the defect destroyed — `done`/`in-progress` rows are the evidence
 * `hasLedgerProgress` reads for resume placement.
 */
function liveLedger(): TaskStep[] {
  return [
    { name: "Preflight", status: "done" },
    { name: "Implement", status: "in-progress" },
    { name: "Testing & Verification", status: "pending", dependsOn: [0] },
  ];
}

function seededTask(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return { id: "FN-PARSE-LEDGER", title: "t", steps: liveLedger(), ...overrides } as unknown as TaskDetail;
}

/**
 * Runner harness in the style of `review-gated-step-preservation.test.ts`: `writeSteps` records only
 * COMMITTED writes (a throwing mock never records), `audit` collects reasons. `getLiveTask` returns
 * the seeded ledger so the preservation guard reads real progress.
 */
function makeHarness(
  overrides: Partial<ParseStepsHandlerDeps> = {},
  liveTaskOverrides: Partial<TaskDetail> = {},
) {
  const committed: TaskStep[][] = [];
  const audits: Array<{ reason: string; detail: string }> = [];
  const deps: ParseStepsHandlerDeps = {
    readArtifact: async () => "### Step 0: Preflight\n### Step 1: Implement\n### Step 2: Test",
    writeSteps: async (_task, steps) => {
      committed.push(steps);
    },
    audit: (reason, detail) => audits.push({ reason, detail }),
    getLiveTask: async () => seededTask(liveTaskOverrides),
    ...overrides,
  };
  return {
    runner: new ParseStepsNodeRunner(deps),
    committed,
    audits,
  };
}

/** Every assertion pair: the exact routable value, and zero committed ledger writes. */
async function expectRefusalWithoutLedgerWrite(
  runner: ParseStepsNodeRunner,
  cfg: Record<string, unknown>,
  expectedValue: string | RegExp,
  taskOverrides: Partial<TaskDetail> = {},
) {
  const result = await runner.run(node(cfg), { task: seededTask(taskOverrides), context: {} });
  expect(result.outcome).toBe("failure");
  expect(result.value).toMatch(expectedValue);
}

describe("parse-steps refusal preserves the step ledger (RUFU-1018)", () => {
  beforeEach(() => {
    __resetStepParserRegistryForTests();
  });

  /* ── Refusal branches: each keeps its value AND writes nothing ─────────────────────── */

  it("pin-mismatch refusal (pin probe throws) replaces no ledger rows", async () => {
    const { runner, committed } = makeHarness({
      hasExpandedForeach: async () => {
        throw new Error("instance store unavailable");
      },
    });
    await expectRefusalWithoutLedgerWrite(runner, { artifact: "PROMPT.md", parser: "step-headings" }, "pin-mismatch");
    expect(committed).toEqual([]);
  });

  it("missing-implementation-steps refusal keeps the ledger byte-identical (the reported defect)", async () => {
    const { runner, committed, audits } = makeHarness({
      readArtifact: async () => "planning draft without executable headings",
    });
    const result = await runner.run(
      node({ artifact: "PROMPT.md", parser: "step-headings", requireStepsUnlessNoCommits: true }),
      { task: seededTask(), context: {} },
    );
    expect(result.outcome).toBe("failure");
    expect(result.value).toBe("missing-implementation-steps");
    // The invariant: the refused plan must not strip the card of its recorded progress.
    expect(committed).toEqual([]);
    expect(audits.some((a) => a.reason === "missing-implementation-steps")).toBe(true);
  });

  it("unknown-parser parse-error refusal replaces no ledger rows", async () => {
    const { runner, committed } = makeHarness();
    await expectRefusalWithoutLedgerWrite(runner, { artifact: "PROMPT.md", parser: "does-not-exist" }, "parse-error");
    expect(committed).toEqual([]);
  });

  it("artifact-read-throws parse-error refusal replaces no ledger rows", async () => {
    const { runner, committed } = makeHarness({
      readArtifact: async () => {
        throw new Error("artifact store unreachable");
      },
    });
    await expectRefusalWithoutLedgerWrite(runner, { artifact: "PROMPT.md", parser: "step-headings" }, "parse-error");
    expect(committed).toEqual([]);
  });

  it("artifact-absent parse-error refusal replaces no ledger rows", async () => {
    const { runner, committed } = makeHarness({ readArtifact: async () => undefined });
    await expectRefusalWithoutLedgerWrite(runner, { artifact: "PROMPT.md", parser: "step-headings" }, "parse-error");
    expect(committed).toEqual([]);
  });

  it("malformed-JSON parse-error refusal replaces no ledger rows", async () => {
    const { runner, committed } = makeHarness({ readArtifact: async () => "not json at all" });
    await expectRefusalWithoutLedgerWrite(runner, { artifact: "STEPS.json", parser: "json-steps" }, "parse-error");
    expect(committed).toEqual([]);
  });

  it("step-list-drift integrity refusal replaces no ledger rows", async () => {
    // A plugin-derived list carrying two identical unjustified names is the corruption class the
    // integrity guard refuses BEFORE `writeSteps` runs — pinned here so a future reorder cannot make
    // the guard refuse AFTER (or instead of) the write.
    registerPluginStepParsers({
      pluginId: "acme",
      contributions: [{ parserId: "dup", parse: () => ({ steps: [{ name: "dup" }, { name: "dup" }] }) }],
    });
    try {
      const { runner, committed, audits } = makeHarness();
      await expectRefusalWithoutLedgerWrite(runner, { artifact: "STEPS.yaml", parser: "plugin:acme:dup" }, "parse-error");
      expect(committed).toEqual([]);
      expect(audits.some((a) => a.reason === "step-list-drift")).toBe(true);
    } finally {
      unregisterPluginStepParsers("acme", ["dup"]);
    }
  });

  it("unresolvable heading-dependency plan refusal replaces no ledger rows", async () => {
    const { runner, committed } = makeHarness({
      readArtifact: async () => "### Step 12: Preflight\n### Step 99: Implement\n### Step 2 (depends: 2): Test",
    });
    await expectRefusalWithoutLedgerWrite(
      runner,
      { artifact: "PROMPT.md", parser: "step-headings" },
      /^invalid-plan-dependency:/,
    );
    expect(committed).toEqual([]);
  });

  it("persisted-index plan refusal replaces no ledger rows", async () => {
    // Second producer: the JSON artifact carries a 0-based storage index; `depends: [1]` on the
    // second step names itself, and the structural validator refuses it.
    const { runner, committed } = makeHarness({
      readArtifact: async () => JSON.stringify([{ name: "Preflight" }, { name: "Implement", depends: [1] }]),
    });
    await expectRefusalWithoutLedgerWrite(
      runner,
      { artifact: "STEPS.json", parser: "json-steps" },
      /^invalid-plan-dependency:step 2 depends on invalid step 2 \(self-or-forward\)$/,
    );
    expect(committed).toEqual([]);
  });

  /* ── Write-failure branches: nothing landed, nothing replaced ──────────────────────── */

  it("Fast synthetic-step write failure answers parse-error and commits nothing", async () => {
    const { runner, committed } = makeHarness(
      {
        writeSteps: async () => {
          throw new Error("store write refused");
        },
      },
      { executionMode: "fast" },
    );
    const fastTask = seededTask({ executionMode: "fast" });
    const result = await runner.run(node({ artifact: "PROMPT.md", parser: "step-headings" }), { task: fastTask, context: {} });
    expect(result.outcome).toBe("failure");
    expect(result.value).toBe("parse-error");
    // A write that threw never replaced the ledger: the honest assertion is "nothing committed",
    // not "writeSteps was never called".
    expect(committed).toEqual([]);
  });

  it("parsed-list write failure answers parse-error and commits nothing", async () => {
    const { runner, committed } = makeHarness({
      writeSteps: async () => {
        throw new Error("store write refused");
      },
    });
    const result = await runner.run(node({ artifact: "PROMPT.md", parser: "step-headings" }), { task: seededTask(), context: {} });
    expect(result.outcome).toBe("failure");
    expect(result.value).toBe("parse-error");
    expect(committed).toEqual([]);
  });

  /* ── Complement: the writes that must SURVIVE the fix ──────────────────────────────── */

  it("committed no-steps success (no-commits authorized) still replaces the ledger with []", async () => {
    const { runner, committed } = makeHarness({ readArtifact: async () => "no headings here" });
    const result = await runner.run(
      node({ artifact: "PROMPT.md", parser: "step-headings", requireStepsUnlessNoCommits: true }),
      { task: seededTask({ noCommitsExpected: true }), context: {} },
    );
    expect(result.outcome).toBe("success");
    expect(result.value).toBe("no-steps");
    expect(committed).toEqual([[]]);
  });

  it("committed zero-step success without the guard still replaces the ledger with []", async () => {
    const { runner, committed } = makeHarness({ readArtifact: async () => "no headings here" });
    const result = await runner.run(node({ artifact: "PROMPT.md", parser: "step-headings" }), { task: seededTask(), context: {} });
    expect(result.outcome).toBe("success");
    expect(result.value).toBe("no-steps");
    expect(committed).toEqual([[]]);
  });

  it("Fast lane still commits exactly one synthetic pending step", async () => {
    const readArtifact = vi.fn(async () => undefined);
    const { runner, committed } = makeHarness({ readArtifact }, { executionMode: "fast" });
    const fastTask = seededTask({ executionMode: "fast" });
    const result = await runner.run(node({ artifact: "PROMPT.md", parser: "step-headings" }), { task: fastTask, context: {} });
    expect(result.outcome).toBe("success");
    expect(committed).toEqual([[{ name: FAST_LANE_STEP_NAME, status: "pending" }]]);
    expect(readArtifact).not.toHaveBeenCalled();
  });

  it("a valid plan still commits the parsed pending list", async () => {
    const { runner, committed } = makeHarness();
    const result = await runner.run(node({ artifact: "PROMPT.md", parser: "step-headings" }), { task: seededTask(), context: {} });
    expect(result.outcome).toBe("success");
    expect(committed).toEqual([[
      { name: "Preflight", status: "pending" },
      { name: "Implement", status: "pending" },
      { name: "Test", status: "pending" },
    ]]);
  });

  it("live remediation still short-circuits to preserved-remediation-steps with zero writes", async () => {
    const readArtifact = vi.fn(async () => "### Step 1: stale");
    const { runner, committed } = makeHarness({
      readArtifact,
      getLiveTask: async () => seededTask({
        steps: [{ name: "Fix: guard", status: "pending", remediation: { wave: 1, gate: "Code Review", gateStepId: "code-review", detail: "guard" } }],
      }),
    });
    const result = await runner.run(node({ artifact: "PROMPT.md", parser: "step-headings" }), { task: seededTask(), context: {} });
    expect(result.outcome).toBe("success");
    expect(result.value).toBe("preserved-remediation-steps");
    expect(committed).toEqual([]);
    expect(readArtifact).not.toHaveBeenCalled();
  });

  /* ── Production reachability: the shipped IR, the real graph executor ──────────────── */

  it("shipped stepwise IR: missing-implementation-steps refusal never replaces the ledger", async () => {
    // Helper-only tests are not proof: drive the shipped IR (the one shipped IR that sets
    // `requireStepsUnlessNoCommits: true`) through the real graph executor, with a recording
    // `writeSteps` and the seeded live ledger behind `getLiveTask`, exactly as production wires it.
    const committed: TaskStep[][] = [];
    const graph = new WorkflowGraphExecutor({
      seams: createNoopLegacySeams(),
      getTaskSteps: () => [],
      parseStepsDeps: {
        readArtifact: async () => "prose published without any step headings",
        writeSteps: async (_task, steps) => {
          committed.push(steps);
        },
        getLiveTask: async () => seededTask(),
      },
      runCustomNode: async () => ({ outcome: "success" as const }),
    });
    const result = await graph.run(seededTask(), settingsOn(), BUILTIN_STEPWISE_CODING_WORKFLOW_IR);
    expect(result.outcome).toBe("failure");
    expect(result.context["node:parse:value"]).toBe("missing-implementation-steps");
    expect(committed).toEqual([]);
  });
});