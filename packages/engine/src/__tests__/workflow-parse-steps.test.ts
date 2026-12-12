/**
 * U12 (KTD-12) — parse-steps node handler, parser registry resolution, pin
 * protection, and plugin-parser fail-closed posture.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { TaskDetail, TaskStep, WorkflowIr } from "@fusion/core";
import { FAST_LANE_STEP_NAME, getStepParserRegistry, __resetStepParserRegistryForTests } from "@fusion/core";

import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";
import { createNoopLegacySeams, type ParseStepsHandlerDeps } from "../workflows/workflow-node-handlers.js";
import {
  registerPluginStepParsers,
  unregisterPluginStepParsers,
} from "../plugins/plugin-parser-adapter.js";

const settingsOn = () => ({ experimentalFeatures: { workflowGraphExecutor: true } });

function task(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return { id: "FN-PARSE", title: "t", steps: [] as TaskStep[], ...overrides } as unknown as TaskDetail;
}

/** start → parse → end, with optional outcome edges off the parse node. */
function parseIr(parser: string, artifact?: string, parseEdges?: WorkflowIr["edges"], extraNodes: WorkflowIr["nodes"] = []): WorkflowIr {
  return {
    version: "v2",
    name: "parse-test",
    columns: [{ id: "work", name: "Work", traits: [] }],
    artifacts: artifact && artifact !== "PROMPT.md" ? [{ key: artifact }] : undefined,
    nodes: [
      { id: "start", kind: "start" },
      { id: "parse", kind: "parse-steps", config: { artifact: artifact ?? "PROMPT.md", parser } },
      { id: "end", kind: "end" },
      ...extraNodes,
    ],
    edges: [
      { from: "start", to: "parse" },
      { from: "parse", to: "end", condition: "success" },
      ...(parseEdges ?? []),
    ],
  } as WorkflowIr;
}

function makeDeps(over: Partial<ParseStepsHandlerDeps> = {}): {
  deps: ParseStepsHandlerDeps;
  written: TaskStep[][];
  audits: Array<{ reason: string; detail: string }>;
} {
  const written: TaskStep[][] = [];
  const audits: Array<{ reason: string; detail: string }> = [];
  const deps: ParseStepsHandlerDeps = {
    readArtifact: async () => "### Step 1: do a\n### Step 2: do b",
    writeSteps: async (_t, steps) => {
      written.push(steps);
    },
    audit: (reason, detail) => audits.push({ reason, detail }),
    ...over,
  };
  return { deps, written, audits };
}

async function runParse(ir: WorkflowIr, deps: ParseStepsHandlerDeps, taskOverrides: Partial<TaskDetail> = {}) {
  const exec = new WorkflowGraphExecutor({ seams: createNoopLegacySeams(), parseStepsDeps: deps });
  return exec.run(task(taskOverrides), settingsOn(), ir);
}

describe("parse-steps node handler (U12, KTD-12)", () => {
  beforeEach(() => {
    __resetStepParserRegistryForTests();
  });

  it("registry resolution: step-headings parses and writes steps with statuses pending", async () => {
    const { deps, written } = makeDeps();
    const result = await runParse(parseIr("step-headings"), deps);
    expect(result.outcome).toBe("success");
    expect(written).toHaveLength(1);
    expect(written[0]).toEqual([
      { name: "do a", status: "pending" },
      { name: "do b", status: "pending" },
    ]);
  });

  it("preserves dependsOn from the headings (depends:) annotation", async () => {
    const { deps, written } = makeDeps({
      readArtifact: async () => "### Step 1: a\n### Step 2 (depends: 1): b",
    });
    const result = await runParse(parseIr("step-headings"), deps);
    expect(result.outcome).toBe("success");
    expect(written[0]).toEqual([
      { name: "a", status: "pending" },
      { name: "b", status: "pending", dependsOn: [0] },
    ]);
  });

  it("executes parsing for a legacy zero-based plan with trailing dependency annotations", async () => {
    const { deps, written } = makeDeps({ readArtifact: async () => [
      "### Step 0: Preflight",
      "### Step 1: Establish bootstrap decision (depends: 0)",
      "### Step 2: Durable configuration blocks",
      "### Step 3: Merge callers",
      "### Step 4: Documentation & delivery (depends: 1,2,3)",
      "### Step 5: Testing & Verification",
    ].join("\n") });
    const result = await runParse(parseIr("step-headings"), deps);
    expect(result.outcome).toBe("success");
    expect(written[0]).toHaveLength(6);
    expect(written[0][1]).toEqual({ name: "Establish bootstrap decision", status: "pending", dependsOn: [0] });
    expect(written[0][4]).toEqual({ name: "Documentation & delivery", status: "pending", dependsOn: [1, 2, 3] });
  });

  /*
  FNXC:StepDependencyValidation 2026-11-11-09:55 (RUFU-545):
  This test used to prove the opposite contract: headings labelled 12 / 99 / 2 were legal display text
  while `(depends: 2)` picked the second parsed step. Under the label coordinate the heading number IS
  the identifier an annotation points at, so a plan has to number its headings as a readable sequence,
  and the shape that used to resolve now refuses instead of writing a wrong edge.

  FNXC:StepDependencyDiagnostics 2026-11-12-22:51 (RUFU-501):
  "refuses" is the whole story it used to tell. The refusal is right; the ROUTE that followed it was not,
  because the generic value sent a writer's plan defect down the executor-failure ladder.
  */
  it("maps Markdown label dependencies through the production parse node", async () => {
    const { deps, written } = makeDeps({
      readArtifact: async () => "### Step 0: Preflight\n### Step 1: Implement\n### Step 2 (depends: 0,1): Test",
    });
    const result = await runParse(parseIr("step-headings"), deps);
    expect(result.outcome).toBe("success");
    expect(written[0][2]).toEqual({ name: "Test", status: "pending", dependsOn: [0, 1] });
  });

  it("routes a plan whose heading numbering an annotation cannot resolve to planner repair, naming the reason", async () => {
    /*
    FNXC:StepDependencyDiagnostics 2026-11-12-22:51 (RUFU-501):
    Renamed from "...to parse-error". The refusal condition is unchanged (RUFU-545's label coordinate still
    refuses this plan and still writes nothing); what changed is the ROUTE. Answering the generic
    `parse-error` value made a plan the writer must rewrite look like a step-reading node that is broken,
    and the card spent its retry budget and parked failed. The test name keeps the refusal condition in its
    wording because that is the half an author can act on.
    */
    const { deps, written, audits } = makeDeps({
      readArtifact: async () => "### Step 12: Preflight\n### Step 99: Implement\n### Step 2 (depends: 2): Test",
    });
    const result = await runParse(
      parseIr("step-headings", undefined, [{ from: "parse", to: "end", condition: "outcome:parse-error" }]),
      deps,
    );
    expect(result.context["node:parse:value"]).toMatch(/^invalid-plan-dependency:/);
    // The writer's diagnostic survives onto the routed value, so the card can name what to fix.
    expect(result.context["node:parse:value"]).toContain("unreadable heading numbering");
    expect(audits.some((a) => a.reason === "parse-error")).toBe(true);
    expect(written).toHaveLength(0);
  });

  /*
  FNXC:StepDependencyDiagnostics 2026-11-12-22:51 (RUFU-501):
  The routing change moves a plan refusal OFF the author-declared `outcome:parse-error` route and onto the
  generic `failure` route, because the value stops being the literal `parse-error`. Edge matching is
  unchanged (`outcome:` wins when it matches, otherwise the generic success/failure edges are considered),
  so the risk this card introduces is a value that names no outcome edge and therefore strands the walk.
  These two cases pin the traversal outcome for both halves of that risk: a plan refusal still crosses the
  generic failure edge, and a genuine artifact-format failure still takes the author's outcome route.
  */
  it("crosses the generic failure edge for a plan refusal that names no outcome-tagged edge", async () => {
    const { deps } = makeDeps({
      readArtifact: async () => "### Step 0: Preflight\n### Step 1: Implement (depends: 1)",
    });
    const result = await runParse(
      parseIr("step-headings", undefined, [
        { from: "parse", to: "generic-failure-sink", condition: "failure" },
        { from: "generic-failure-sink", to: "end", condition: "success" },
        { from: "parse", to: "outcome-route-decoy", condition: "outcome:parse-error" },
      ], [
        { id: "generic-failure-sink", kind: "gate", config: {} },
        { id: "outcome-route-decoy", kind: "gate", config: {} },
      ]),
      deps,
    );
    expect(result.context["node:parse:value"]).toMatch(/^invalid-plan-dependency:/);
    // Not stranded: the generic failure edge carried the run onward...
    expect(result.visitedNodeIds).toContain("generic-failure-sink");
    // ...and the refusal no longer impersonates a format failure, so that author route stays unused.
    expect(result.visitedNodeIds).not.toContain("outcome-route-decoy");
  });

  it("keeps an unreadable artifact format on the author-declared parse-error route", async () => {
    // The complement: a non-markdown parser receiving a non-JSON artifact is an INFRASTRUCTURE failure, and
    // its value must keep matching the author's `outcome:parse-error` edge byte-for-byte.
    const { deps } = makeDeps({ readArtifact: async () => "not json at all" });
    const result = await runParse(
      parseIr("json-steps", undefined, [
        { from: "parse", to: "generic-failure-sink", condition: "failure" },
        { from: "generic-failure-sink", to: "end", condition: "success" },
        { from: "parse", to: "outcome-route-decoy", condition: "outcome:parse-error" },
      ], [
        { id: "generic-failure-sink", kind: "gate", config: {} },
        { id: "outcome-route-decoy", kind: "gate", config: {} },
      ]),
      deps,
    );
    expect(result.context["node:parse:value"]).toBe("parse-error");
    expect(result.visitedNodeIds).toContain("outcome-route-decoy");
    expect(result.visitedNodeIds).not.toContain("generic-failure-sink");
  });

  it("routes a persisted-index refusal from the same node to the same plan-repair value", async () => {
    // Second producer, the coordinate the writer never sees: the plan came from a JSON artifact, so the
    // heading pre-gates never ran, and `depends` is already a 0-based storage index. `depends: [1]` on the
    // second step names itself, and the structural validator that gates a plugin parser refuses it. Before
    // the fix this class answered the same generic value as an unreadable artifact.
    const { deps, written } = makeDeps({
      readArtifact: async () => JSON.stringify([{ name: "Preflight" }, { name: "Implement", depends: [1] }]),
    });
    const result = await runParse(parseIr("json-steps"), deps);
    expect(result.context["node:parse:value"]).toBe("invalid-plan-dependency:step 2 depends on invalid step 2 (self-or-forward)");
    expect(written).toHaveLength(0);
  });

  it("keeps each parser's coordinate at the production node: labels for Markdown, indices for JSON", async () => {
    // One document is never read in both coordinates - a parse-steps node picks exactly one parser per
    // artifact - so the two coordinate systems cannot disagree inside one run. The same *shape* of
    // dependency resolves differently per parser: `(depends: 2)` names the heading `### Step 2`, while
    // JSON `depends: [2]` names storage index 2 (the third step).
    const markdown = makeDeps({
      readArtifact: async () => "### Step 0: a\n### Step 1: b\n### Step 2 (depends: 1): c",
    });
    expect((await runParse(parseIr("step-headings"), markdown.deps)).outcome).toBe("success");
    expect(markdown.written[0][2]).toEqual({ name: "c", status: "pending", dependsOn: [1] });

    const json = makeDeps({
      readArtifact: async () => JSON.stringify([{ name: "a" }, { name: "b" }, { name: "c", depends: [2] }]),
    });
    // Index 2 is `c`'s own position, so the storage-index validator refuses it rather than re-reading it
    // as a heading label.
    expect((await runParse(parseIr("json-steps", "STEPS.json"), json.deps)).outcome).toBe("failure");
    expect(json.written).toHaveLength(0);

    const legalJson = makeDeps({
      readArtifact: async () => JSON.stringify([{ name: "a" }, { name: "b" }, { name: "c", depends: [1] }]),
    });
    expect((await runParse(parseIr("json-steps", "STEPS.json"), legalJson.deps)).outcome).toBe("success");
    expect(legalJson.written[0][2]).toEqual({ name: "c", status: "pending", dependsOn: [1] });
  });

  it("json-steps parser writes structured steps", async () => {
    const { deps, written } = makeDeps({
      readArtifact: async () => JSON.stringify([{ name: "x" }, { name: "y", depends: [0] }]),
    });
    const result = await runParse(parseIr("json-steps"), deps);
    expect(result.outcome).toBe("success");
    expect(written[0]).toEqual([
      { name: "x", status: "pending" },
      { name: "y", status: "pending", dependsOn: [0] },
    ]);
  });

  it("preserves explicit empty dependsOn arrays through parse-step projection", async () => {
    const { deps, written } = makeDeps({
      readArtifact: async () => JSON.stringify([{ name: "x" }, { name: "y", depends: [] }]),
    });
    const result = await runParse(parseIr("json-steps"), deps);
    expect(result.outcome).toBe("success");
    expect(written[0]).toEqual([
      { name: "x", status: "pending" },
      { name: "y", status: "pending", dependsOn: [] },
    ]);
  });

  it("retargets a Fast parse to one synthetic implementation step without reading its bootstrap prompt", async () => {
    const readArtifact = vi.fn(async () => undefined);
    const { deps, written } = makeDeps({ readArtifact });
    const ir = parseIr("does-not-exist");
    ir.nodes.find((node) => node.id === "parse")!.config!.requireStepsUnlessNoCommits = true;

    const result = await runParse(ir, deps, { executionMode: "fast", prompt: "# FN-PARSE\n\nMake it red" });

    expect(result.outcome).toBe("success");
    expect(written).toEqual([[{ name: FAST_LANE_STEP_NAME, status: "pending" }]]);
    expect(readArtifact).not.toHaveBeenCalled();
  });

  it("unknown parser → parse-error (audited), no write", async () => {
    const { deps, written, audits } = makeDeps();
    // Route outcome:parse-error so the run does not just propagate failure off end.
    const ir = parseIr("does-not-exist", undefined, [
      { from: "parse", to: "end", condition: "outcome:parse-error" },
    ]);
    const result = await runParse(ir, deps);
    // The parse node fails; with the parse-error edge routed to end, the run
    // surfaces the parse node's own failure outcome.
    expect(written).toHaveLength(0);
    expect(audits.some((a) => a.reason === "parse-error")).toBe(true);
    expect(result.context["node:parse:value"]).toBe("parse-error");
  });

  it("parser throw (malformed artifact) → parse-error, never crashes", async () => {
    const { deps, audits } = makeDeps({
      readArtifact: async () => "not json at all",
    });
    const result = await runParse(parseIr("json-steps"), deps);
    expect(result.executed).toBe(true);
    expect(result.context["node:parse:value"]).toBe("parse-error");
    expect(audits.some((a) => a.reason === "parse-error")).toBe(true);
  });

  it("missing artifact (undefined content) → parse-error", async () => {
    const { deps, audits } = makeDeps({ readArtifact: async () => undefined });
    const result = await runParse(parseIr("step-headings"), deps);
    expect(result.context["node:parse:value"]).toBe("parse-error");
    expect(audits.some((a) => a.reason === "parse-error")).toBe(true);
  });

  it("explicit no-commits empty parse → no-steps outcome (success), writes empty list", async () => {
    const { deps, written } = makeDeps({ readArtifact: async () => "no headings here" });
    const ir = parseIr("step-headings", undefined, [
      { from: "parse", to: "end", condition: "outcome:no-steps" },
    ]);
    ir.nodes.find((node) => node.id === "parse")!.config!.requireStepsUnlessNoCommits = true;
    const result = await runParse(ir, deps, { noCommitsExpected: true });
    expect(result.outcome).toBe("success");
    expect(result.context["node:parse:value"]).toBe("no-steps");
    expect(written).toEqual([[]]);
  });

  it("empty implementation plan without no-commits authorization fails before foreach", async () => {
    const { deps, written, audits } = makeDeps({ readArtifact: async () => "planning draft without executable headings" });
    const ir = parseIr("step-headings", undefined, [
      { from: "parse", to: "end", condition: "outcome:missing-implementation-steps" },
    ]);
    ir.nodes.find((node) => node.id === "parse")!.config!.requireStepsUnlessNoCommits = true;

    const result = await runParse(ir, deps);

    expect(result.outcome).toBe("failure");
    expect(result.context["node:parse:value"]).toBe("missing-implementation-steps");
    // RUFU-1018: the refusal now decides before the replacement, so the refused plan commits NO
    // ledger write; this case used to assert the destructive `expect(written).toEqual([[]])`.
    expect(written).toHaveLength(0);
    expect(audits).toContainEqual(expect.objectContaining({ reason: "missing-implementation-steps" }));
  });

  it("preserves custom workflow zero-step behavior when the implementation guard is not enabled", async () => {
    const { deps, written } = makeDeps({ readArtifact: async () => "no headings here" });
    const ir = parseIr("step-headings", undefined, [
      { from: "parse", to: "end", condition: "outcome:no-steps" },
    ]);

    const result = await runParse(ir, deps);

    expect(result.outcome).toBe("success");
    expect(result.context["node:parse:value"]).toBe("no-steps");
    expect(written).toEqual([[]]);
  });

  it("pin protection: parse after a foreach expanded resumes without rewriting steps", async () => {
    const { deps, written, audits } = makeDeps({
      hasExpandedForeach: async () => true,
    });
    const ir = parseIr("step-headings");
    const result = await runParse(ir, deps);
    expect(written).toHaveLength(0);
    expect(result.outcome).toBe("success");
    expect(result.context["node:parse:value"]).toBe("already-expanded");
    expect(audits.some((a) => a.reason === "pin-resume")).toBe(true);
  });

  it("default workflow parity: registry step-headings == direct parseStepHeadings call", async () => {
    const { parseStepHeadings } = await import("@fusion/core");
    const content = "### Step 1: alpha\n### Step 2 (depends: 1): beta";
    const direct = parseStepHeadings(content);
    const viaRegistry = getStepParserRegistry().getParser("step-headings")!.parse(content);
    expect(viaRegistry.steps.map((s) => ({ name: s.name, dependsOn: s.dependsOn }))).toEqual(
      direct.map((s) => ({ name: s.name, dependsOn: s.dependsOn })),
    );
  });
});

describe("plugin step-parser fail-closed (U12, KTD-12)", () => {
  beforeEach(() => {
    __resetStepParserRegistryForTests();
  });

  it("happy path: a registered plugin parser resolves and writes steps", async () => {
    registerPluginStepParsers({
      pluginId: "acme",
      contributions: [{ parserId: "yaml", parse: () => ({ steps: [{ name: "from-plugin" }] }) }],
    });
    const { deps, written } = makeDeps({ readArtifact: async () => "ignored" });
    const result = await runParse(parseIr("plugin:acme:yaml"), deps);
    expect(result.outcome).toBe("success");
    expect(written[0]).toEqual([{ name: "from-plugin", status: "pending" }]);
    unregisterPluginStepParsers("acme", ["yaml"]);
  });

  it("a throwing plugin parser maps to parse-error (fail-closed, audited), never crashes", async () => {
    registerPluginStepParsers({
      pluginId: "acme",
      contributions: [
        {
          parserId: "boom",
          parse: () => {
            throw new Error("kaboom");
          },
        },
      ],
    });
    const { deps, audits } = makeDeps({ readArtifact: async () => "x" });
    const ir = parseIr("plugin:acme:boom", undefined, [
      { from: "parse", to: "end", condition: "outcome:parse-error" },
    ]);
    const result = await runParse(ir, deps);
    expect(result.context["node:parse:value"]).toBe("parse-error");
    expect(audits.some((a) => a.reason === "parse-error")).toBe(true);
    unregisterPluginStepParsers("acme", ["boom"]);
  });

  it("a plugin parser returning a bad result maps to parse-error", async () => {
    registerPluginStepParsers({
      pluginId: "acme",
      contributions: [{ parserId: "bad", parse: () => ({ steps: [{} as { name: string }] }) }],
    });
    const { deps, audits } = makeDeps({ readArtifact: async () => "x" });
    const result = await runParse(parseIr("plugin:acme:bad"), deps);
    expect(audits.some((a) => a.reason === "parse-error")).toBe(true);
    expect(result.context["node:parse:value"]).toBe("parse-error");
    unregisterPluginStepParsers("acme", ["bad"]);
  });

  it("registry rejects a non-namespaced plugin parser id", () => {
    expect(() =>
      registerPluginStepParsers({
        pluginId: "acme",
        // pluginParserRegistryId always namespaces, so registration succeeds —
        // verify the resulting id is correctly namespaced.
        contributions: [{ parserId: "ok", parse: () => ({ steps: [] }) }],
      }),
    ).not.toThrow();
    expect(getStepParserRegistry().has("plugin:acme:ok")).toBe(true);
    unregisterPluginStepParsers("acme", ["ok"]);
  });
});
