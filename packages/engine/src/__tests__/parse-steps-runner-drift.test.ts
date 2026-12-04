/**
 * RUFU-625 — the parse-steps node's step-list write guard.
 *
 * The node is a genuine whole-list authoring write: `writeSteps` replaces the stored array. That is the
 * seam through which the RUFU-281 shape reached `done` — a healthy list replaced by one carrying a `2)`
 * heading and a duplicated final step. The built-in heading parser already refuses a remnant name by
 * throwing, but `json-steps` and every plugin parser hand their own names straight through, so the guard
 * lives on the write and not only in the parser.
 *
 * The guard is delta-scoped for the same reason the store seam's is: a card whose stored list already
 * carries legacy drift must still be re-plannable, because re-derivation is how such a card gets repaired.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { __resetStepParserRegistryForTests } from "@fusion/core";
import type { TaskDetail, TaskStep, WorkflowIr } from "@fusion/core";

import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";
import { createNoopLegacySeams, type ParseStepsHandlerDeps } from "../workflows/workflow-node-handlers.js";

const settingsOn = () => ({ experimentalFeatures: { workflowGraphExecutor: true } });

function task(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return { id: "RUFU-625-PARSE", title: "t", steps: [] as TaskStep[], ...overrides } as unknown as TaskDetail;
}

function parseIr(parser: string): WorkflowIr {
  return {
    version: "v2",
    name: "parse-drift-test",
    columns: [{ id: "work", name: "Work", traits: [] }],
    nodes: [
      { id: "start", kind: "start" },
      { id: "parse", kind: "parse-steps", config: { artifact: "PROMPT.md", parser } },
      { id: "end", kind: "end" },
    ],
    edges: [
      { from: "start", to: "parse" },
      { from: "parse", to: "end", condition: "success" },
    ],
  } as WorkflowIr;
}

function makeDeps(over: Partial<ParseStepsHandlerDeps> = {}) {
  const written: TaskStep[][] = [];
  const audits: Array<{ reason: string; detail: string }> = [];
  const drift: string[] = [];
  const deps: ParseStepsHandlerDeps = {
    readArtifact: async () => "### Step 0: Preflight\n### Step 1: Implement",
    writeSteps: async (_t, steps) => {
      written.push(steps);
    },
    audit: (reason, detail) => audits.push({ reason, detail }),
    reportStepDrift: async (_taskId, detail) => {
      drift.push(detail);
    },
    ...over,
  };
  return { deps, written, audits, drift };
}

async function runParse(parser: string, deps: ParseStepsHandlerDeps, taskOverrides: Partial<TaskDetail> = {}) {
  const exec = new WorkflowGraphExecutor({ seams: createNoopLegacySeams(), parseStepsDeps: deps });
  return exec.run(task(taskOverrides), settingsOn(), parseIr(parser));
}

/** A JSON artifact is the parser path that never consults the name-shape predicate. */
function jsonArtifact(steps: Array<{ name: string; depends?: number[] }>): string {
  return JSON.stringify(steps);
}

describe("parse-steps write guard — a replacement cannot introduce drift", () => {
  beforeEach(() => {
    __resetStepParserRegistryForTests();
  });

  it("refuses a json-steps plan naming a step with an annotation remnant, writing nothing", async () => {
    const { deps, written, audits, drift } = makeDeps({
      readArtifact: async () => jsonArtifact([{ name: "Preflight" }, { name: "3)" }]),
    });

    const result = await runParse("json-steps", deps);

    expect(result.outcome).toBe("failure");
    expect(written).toHaveLength(0);
    expect(audits.some((a) => a.reason === "step-list-drift")).toBe(true);
    // The diagnosis reaches the card, not only the engine log: this is where the plan's author reads it.
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain("[integrity-error]");
    expect(drift[0]).toContain("annotation-remnant");
  });

  it("refuses a replacement that duplicates a step name with no remediation or replay provenance", async () => {
    // The RUFU-281 shape: a healthy stored list replaced by one carrying an unmarked second
    // `Documentation & Delivery` row.
    const { deps, written } = makeDeps({
      readArtifact: async () =>
        jsonArtifact([{ name: "Preflight" }, { name: "Documentation & Delivery" }, { name: "Documentation & Delivery" }]),
    });

    const result = await runParse("json-steps", deps);

    expect(result.outcome).toBe("failure");
    expect(written).toHaveLength(0);
  });

  it("re-planning a card that already carries legacy drift is not blocked by the guard", async () => {
    // The repair route for the drifted population measured at spec time: re-derivation must stay possible,
    // otherwise the guard would freeze exactly the cards it is meant to let recover.
    const drifted: TaskStep[] = [{ name: "Preflight", status: "done" }, { name: "2)", status: "pending" }];
    const { deps, written } = makeDeps({
      readArtifact: async () => "### Step 0: Preflight\n### Step 1: Wire the honours set",
    });

    const result = await runParse("step-headings", deps, { steps: drifted });

    expect(result.outcome).toBe("success");
    expect(written).toHaveLength(1);
    expect(written[0].map((s) => s.name)).toEqual(["Preflight", "Wire the honours set"]);
  });

  it("tolerates a re-derivation that reproduces the stored drifted rows byte-for-byte", async () => {
    // Nothing was introduced by a write whose rows are already on the card; refusing it would make the
    // drift permanent without ever having named it as the caller's own change.
    const drifted: TaskStep[] = [{ name: "3)", status: "done" }, { name: "Implement", status: "pending" }];
    const { deps, written } = makeDeps({
      readArtifact: async () => jsonArtifact([{ name: "3)" }, { name: "Implement" }]),
    });

    const result = await runParse("json-steps", deps, { steps: drifted });

    expect(result.outcome).toBe("success");
    expect(written).toHaveLength(1);
  });

  it("keeps the refusal when the card-history write itself fails", async () => {
    const { deps, written } = makeDeps({
      readArtifact: async () => jsonArtifact([{ name: "1)" }]),
      reportStepDrift: async () => {
        throw new Error("history unavailable");
      },
    });

    const result = await runParse("json-steps", deps);

    expect(result.outcome).toBe("failure");
    expect(written).toHaveLength(0);
  });

  it("leaves live remediation rows ahead of the guard, untouched and unwritten", async () => {
    // Must-stay-green: the remediation preservation short-circuit runs before any parser is consulted.
    const remediation: TaskStep[] = [
      { name: "Preflight", status: "done" },
      {
        name: "Fix: reviewer finding on the write guard",
        status: "pending",
        remediation: { wave: 1, gate: "code-review", gateStepId: "code-review", findingId: "f-1" },
      },
    ];
    const { deps, written, audits } = makeDeps({
      readArtifact: async () => jsonArtifact([{ name: "Preflight" }, { name: "Preflight" }]),
      getLiveTask: async () => task({ steps: remediation }),
    });

    const result = await runParse("json-steps", deps, { steps: remediation });

    expect(result.outcome).toBe("success");
    expect(result.context["node:parse:value"]).toBe("preserved-remediation-steps");
    expect(written).toHaveLength(0);
    expect(audits.some((a) => a.reason === "preserved-remediation-steps")).toBe(true);
  });
});
