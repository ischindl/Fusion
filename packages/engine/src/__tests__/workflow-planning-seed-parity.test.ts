import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_CODING_WORKFLOW_IR,
  BUILTIN_STEPWISE_FINAL_REVIEW_CODING_WORKFLOW_IR,
  buildBootstrapPrompt,
  buildRefinementSeedPrompt,
  isTaskAwaitingPlanning,
  type Task,
  type TaskStore,
  type WorkflowIr,
} from "@fusion/core";

import { primitiveNodeContext } from "../execution/runtime-primitives.js";
import { evaluateUnplannedForExecution } from "../execution/hold-release.js";
import { getPromptPath } from "../execution/spec-staleness.js";
import {
  requiredArtifactMissingValue,
  workflowEntryArtifacts,
} from "../execution/required-workflow-artifacts.js";
import { WorkflowPlanningService } from "../workflows/workflow-planning-service.js";

/*
FNXC:WorkflowPlanningArtifactProof 2026-12-19-08:27 (RUFU-651):
Step 5 — one shared seed answer. The release-to-execution gate (hold-release),
the graph planning seam, and the board badge predicate all answer the seed
question from the single `isUnplannedSeedPrompt` predicate with Fast exempt as
its own branch. This suite pins that agreement behaviorally: for every prompt
state the seam, the engine gate, and the badge must not contradict each other.

IR artifact decision (Polarity B, recorded here and in the delivery summary):
the legacy `BUILTIN_CODING_WORKFLOW_IR` declares no `artifacts` array, so its
graph-entry artifact gate is vacuous; the default `builtin:coding` workflow
(the stepwise final-review IR, cloned from `BUILTIN_STEPWISE_CODING_WORKFLOW_IR`)
already declares PROMPT.md as a planning/step-source artifact, but that gate
checks non-empty only and a seed is non-empty — it is a presence contract, not
a seed oracle. Declaring PROMPT.md in the legacy IR without seed-awareness
would be a false improvement, and seed-aware gating would route a seed into the
bounded artifact-recovery seam whose reseed cadence can re-manufacture the
replan loop this card exists to stop. Both IRs therefore keep their current
shape and the planning seam is proven to be what refuses the seed — asserted
below, never assumed.
*/

const TASK_ID = "RUFU-651-PARITY";
const TITLE = "Planner graph finishes without writing PROMPT.md";
const DESCRIPTION = "Planner sessions complete without producing a spec.";

const BOOTSTRAP_SEED = buildBootstrapPrompt(TASK_ID, TITLE, DESCRIPTION);
const REFINEMENT_SEED = buildRefinementSeedPrompt(TITLE, DESCRIPTION);
const DRIFTED_SEED = BOOTSTRAP_SEED.replace(/\n/g, "\r\n") + "   \n\t\n";
const REAL_SPEC = "# Task\n\n## Mission\nShip the parity proof.\n\n## Steps\n\n- [ ] prove it\n";

const MISSING_VALUE = requiredArtifactMissingValue(["PROMPT.md"]);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: TITLE,
    description: DESCRIPTION,
    column: "todo",
    status: null,
    ...over,
  } as Task;
}

/** A hold-lane IR with no pre-release Plan Review group, so the gate reaches its seed arm. */
function gateWorkflow(): WorkflowIr {
  return {
    version: "v2",
    id: "custom:rufu-651-parity",
    name: "RUFU-651 parity",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      { id: "execute", kind: "prompt", column: "in-progress", config: { prompt: "execute" } },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [],
  } as WorkflowIr;
}

/** Writes `prompt` as the card's PROMPT.md and returns a store whose only used reader is getTasksDir. */
async function storeWithPrompt(prompt: string | null): Promise<TaskStore> {
  const root = await mkdtemp(join(tmpdir(), "fusion-rufu-651-parity-"));
  roots.push(root);
  const tasksDir = join(root, "tasks");
  await mkdir(join(tasksDir, TASK_ID), { recursive: true });
  if (prompt !== null) await writeFile(getPromptPath(tasksDir, TASK_ID), prompt, "utf8");
  return { getTasksDir: () => tasksDir } as unknown as TaskStore;
}

function seamWith(prompt: string | null | Error) {
  const readArtifact = async (): Promise<string | undefined> => {
    if (prompt instanceof Error) throw prompt;
    return prompt ?? undefined;
  };
  return new WorkflowPlanningService({ readArtifact });
}

function seamCtx() {
  return primitiveNodeContext(
    { runId: "run-parity", taskId: TASK_ID, workflowId: "builtin:coding" },
    { id: "plan", kind: "prompt" },
  );
}

describe("one shared seed answer across seam, engine gate, and badge", () => {
  const seedStates: Array<[string, string]> = [
    ["byte-exact bootstrap seed", BOOTSTRAP_SEED],
    ["byte-exact refinement seed", REFINEMENT_SEED],
    ["seed with trailing-whitespace/CRLF drift", DRIFTED_SEED],
  ];

  it.each(seedStates)("answers 'unplanned' identically for the %s", async (_label, prompt) => {
    const card = task();
    const store = await storeWithPrompt(prompt);

    const seam = await seamWith(prompt).runPlanningSession(seamCtx(), card);
    expect(seam.outcome).toBe("failure");
    expect(seam.value).toBe(MISSING_VALUE);
    expect(seam.data?.approved).toBe(false);

    const gate = await evaluateUnplannedForExecution(store, card, gateWorkflow());
    expect(gate.unplanned).toBe(true);
    expect(gate.reason).toBe("seed-prompt");

    expect(isTaskAwaitingPlanning(card, prompt)).toBe(true);
  });

  it("keeps one shared Fast exemption: seam success, gate admission, badge Ready", async () => {
    const card = task({ executionMode: "fast" });
    const store = await storeWithPrompt(BOOTSTRAP_SEED);

    const seam = await seamWith(BOOTSTRAP_SEED).runPlanningSession(seamCtx(), card);
    expect(seam).toEqual({
      outcome: "success",
      value: "pre-specified",
      data: { approved: true, artifactKeys: [] },
    });

    const gate = await evaluateUnplannedForExecution(store, card, gateWorkflow());
    expect(gate.unplanned).toBe(false);
    expect(gate.reason).toBeNull();

    expect(isTaskAwaitingPlanning(card, BOOTSTRAP_SEED)).toBe(false);
  });

  it("answers 'planned' identically for a real specification", async () => {
    const card = task();
    const store = await storeWithPrompt(REAL_SPEC);

    const seam = await seamWith(REAL_SPEC).runPlanningSession(seamCtx(), card);
    expect(seam).toEqual({
      outcome: "success",
      value: "pre-specified",
      data: { approved: true, artifactKeys: ["PROMPT.md"] },
    });

    const gate = await evaluateUnplannedForExecution(store, card, gateWorkflow());
    expect(gate.unplanned).toBe(false);
    expect(gate.reason).toBeNull();

    expect(isTaskAwaitingPlanning(card, REAL_SPEC)).toBe(false);
  });
});

describe("built-in coding IR artifact decision (Polarity B)", () => {
  it("keeps both IRs in their current shape and proves the seam refuses the seed", async () => {
    // Legacy IR: no artifacts declared, so its entry gate is vacuous.
    expect(workflowEntryArtifacts(BUILTIN_CODING_WORKFLOW_IR)).toEqual([]);
    // Default IR: the pre-existing PROMPT.md planning declaration stays; its gate is a
    // non-empty presence check, and the seam — not the gate — refuses a byte-exact seed.
    expect(workflowEntryArtifacts(BUILTIN_STEPWISE_FINAL_REVIEW_CODING_WORKFLOW_IR).map((artifact) => artifact.key))
      .toEqual(["PROMPT.md"]);

    const seam = await seamWith(BOOTSTRAP_SEED).runPlanningSession(seamCtx(), task());
    expect(seam.outcome).toBe("failure");
    expect(seam.value).toBe(MISSING_VALUE);
  });
});
