import { describe, expect, it, vi } from "vitest";
import type {
  Settings,
  TaskDetail,
  TaskStep,
  TaskStore,
  WorkflowIr,
  WorkflowIrResolverStore,
  WorkflowStepResult,
} from "@fusion/core";
import { classifyPreMergeGateEvidence, isRequiredGateOwedVerdictReason } from "@fusion/core";

import {
  evaluatePreMergeReviewGateImplementationAdmission,
  evaluateWorkflowMergeBoundary,
  getWorkflowMergeImplementationProofFailure,
} from "../executor/evaluate-workflow-merge-boundary.js";
import { WorkflowGraphExecutor, type WorkflowNodeHandler } from "../workflows/workflow-graph-executor.js";

/*
FNXC:ReviewGateImplementationAdmission 2026-12-10-01:41 (RUFU-905):
One invariant, measured on live card RUFU-473: a pre-merge content-review gate (review kind `code`)
must never be dispatched while the card's own step-execute ledger has a non-terminal expected
instance. RUFU-473 spent a full Code Review model run over a six-step ledger whose instances 5 and 6
were non-terminal, recorded a `passed` row the same dispatch's merge boundary contradicted 39 s later
("foreach step instances are incomplete (missing steps#4:step-execute, steps#5:step-execute)"), and
terminalized failed — one wasted model run plus an approving gate row surviving as evidence for
content the gate never stood over.

These tests pin three layers:
1. The admission helper itself answers with the merge door's OWN coverage authority
   (`evaluateForeachMergeProof`), so the dispatch site and the boundary can never disagree.
2. The executor withhold: no reviewer dispatch, no pending lease, one honest terminal `skipped` row
   carrying `step-execution-incomplete`, one History line, one telemetry event, and the SUCCESS edge
   traversed so the card still walks into the unchanged merge-boundary decision.
3. The RUFU-473 symptom reproduction: the same card shape that dispatched a reviewer before this
   change now withholds, the row is honest (never an owed-verdict laundering), the gate classifier
   still refuses it, and the merge boundary still refuses the content with the same sentence.

Every dep failure fails OPEN (a store hiccup must never destroy a healthy card); the merge boundary
stays the authority that refuses. The guard is pre-merge + code-kind + dep-wired only: plan-domain,
post-merge, review-kind-less, and disabled groups stay byte-identical.
*/

const settings = { experimentalFeatures: { workflowGraphExecutor: true } } as Settings;

const MISSING_PAIR = ["steps#4:step-execute", "steps#5:step-execute"];

/** Minimal step-inversion IR: one foreach whose template carries the step-execute seam. */
function stepInversionIr(foreachNodeId = "steps"): WorkflowIr {
  return {
    version: "v2",
    name: "step-inversion-admission",
    columns: [{ id: "in-progress", name: "In Progress", traits: [] }],
    nodes: [
      { id: "start", kind: "start" },
      {
        id: foreachNodeId,
        kind: "foreach",
        config: {
          source: "task-steps",
          mode: "sequential",
          template: {
            nodes: [
              { id: "step-execute", kind: "prompt", config: { seam: "step-execute", prompt: "Execute this step" } },
            ],
            edges: [],
          },
        },
      },
      { id: "end", kind: "end" },
    ],
    edges: [
      { from: "start", to: foreachNodeId },
      { from: foreachNodeId, to: "end", condition: "success" },
    ],
  };
}

/** A linear IR with no foreach at all — the vacuous-admit shape. */
function linearIr(): WorkflowIr {
  return {
    version: "v2",
    name: "linear-admission",
    columns: [{ id: "in-progress", name: "In Progress", traits: [] }],
    nodes: [
      { id: "start", kind: "start" },
      { id: "work", kind: "prompt", config: { prompt: "Do the work" } },
      { id: "end", kind: "end" },
    ],
    edges: [
      { from: "start", to: "work" },
      { from: "work", to: "end" },
    ],
  };
}

/**
 * The store-resolved IR of the RUFU-473 repro: parse-steps + a foreach of step-execute instances.
 * The merge boundary needs the parse-steps node to select the "foreach step instances are
 * incomplete" refusal sentence; the admission helper needs the foreach's step-execute template.
 */
function symptomStoreIr(): WorkflowIr {
  return {
    version: "v2",
    name: "rufu-473-symptom",
    columns: [{ id: "in-review", name: "Review", traits: [] }],
    nodes: [
      { id: "start", kind: "start" },
      { id: "parse", kind: "parse-steps", config: { artifact: "plan", parser: "step-headings" } },
      {
        id: "steps",
        kind: "foreach",
        config: {
          source: "task-steps",
          mode: "sequential",
          template: {
            nodes: [
              { id: "step-execute", kind: "prompt", config: { seam: "step-execute", prompt: "Execute this step" } },
              { id: "step-done", kind: "gate", config: {} },
            ],
            edges: [{ from: "step-execute", to: "step-done", condition: "success" }],
          },
        },
      },
      { id: "end", kind: "end" },
    ],
    edges: [
      { from: "start", to: "parse" },
      { from: "parse", to: "steps" },
      { from: "steps", to: "end", condition: "success" },
    ],
  };
}

/**
 * Fake resolver store: a NON-builtin workflow id so the resolver consults `getWorkflowDefinition`
 * (builtin ids bypass the definition read). Only `.ir` is read from the definition.
 */
function irStore(ir: WorkflowIr, workflowId = "WF-TEST"): WorkflowIrResolverStore {
  return {
    getTaskWorkflowSelection: () => ({ workflowId, stepIds: [] }),
    getWorkflowDefinition: async () => ({ ir }),
  };
}

function ledgerTask(statuses: Array<TaskStep["status"]>, workflowStepResults: WorkflowStepResult[] = []): TaskDetail {
  return {
    id: "FN-905",
    steps: statuses.map((status, index) => ({ name: `Step ${index + 1}`, status })),
    workflowStepResults,
  } as TaskDetail;
}

const ALL_DONE: Array<TaskStep["status"]> = ["done", "done", "done", "done", "done", "done"];
const RUFU_473_LEDGER: Array<TaskStep["status"]> = ["done", "done", "done", "done", "in-progress", "pending"];

describe("evaluatePreMergeReviewGateImplementationAdmission (the ONE admission question)", () => {
  it("admits vacuously when the resolved IR has no foreach step-execute template", async () => {
    const missing = await evaluatePreMergeReviewGateImplementationAdmission(
      { store: irStore(linearIr()) },
      ledgerTask(RUFU_473_LEDGER),
    );
    expect(missing).toBeUndefined();
  });

  it("admits when the ledger has no expected instances (empty steps, no persisted rows)", async () => {
    const missing = await evaluatePreMergeReviewGateImplementationAdmission(
      { store: irStore(stepInversionIr()) },
      ledgerTask([]),
    );
    expect(missing).toBeUndefined();
  });

  it("admits when every expected instance is satisfied by terminal live steps", async () => {
    const missing = await evaluatePreMergeReviewGateImplementationAdmission(
      { store: irStore(stepInversionIr()) },
      ledgerTask(ALL_DONE),
    );
    expect(missing).toBeUndefined();

    // `skipped` is terminal too — the same status the boundary treats as satisfying an identity.
    const mixedTerminal = await evaluatePreMergeReviewGateImplementationAdmission(
      { store: irStore(stepInversionIr()) },
      ledgerTask(["done", "done", "done", "skipped", "done", "skipped"]),
    );
    expect(mixedTerminal).toBeUndefined();
  });

  it("names the missing instances for the RUFU-473 ledger (done x4 + in-progress + pending)", async () => {
    const missing = await evaluatePreMergeReviewGateImplementationAdmission(
      { store: irStore(stepInversionIr()) },
      ledgerTask(RUFU_473_LEDGER),
    );
    expect(missing).toEqual(MISSING_PAIR);
  });

  it("widens the expectation from persisted step-instance rows exactly as the boundary does", async () => {
    // Empty live steps against persisted rows: the persisted pinned count widens the expectation to
    // six identities, none satisfied — withheld, not admitted ("a completed row never satisfies an
    // identity by itself").
    const missing = await evaluatePreMergeReviewGateImplementationAdmission(
      {
        store: irStore(stepInversionIr()),
        loadMergeBoundaryInstances: async () => [{ foreachNodeId: "steps", stepIndex: 5, pinnedStepCount: 6 }],
      },
      ledgerTask([]),
    );
    expect(missing).toHaveLength(6);
    expect(missing).toContain("steps#0:step-execute");
    expect(missing).toContain("steps#5:step-execute");
  });

  it("forwards the run id and task id to the persisted-instance loader", async () => {
    const loadSpy = vi.fn(async () => [] as Array<{ foreachNodeId: string; stepIndex: number; pinnedStepCount: number }>);
    await evaluatePreMergeReviewGateImplementationAdmission(
      { store: irStore(stepInversionIr()), runId: "run-42", loadMergeBoundaryInstances: loadSpy },
      ledgerTask(ALL_DONE),
    );
    expect(loadSpy).toHaveBeenCalledWith("FN-905", "run-42");
  });

  it("treats a throwing persisted-instance loader as no persisted rows (live steps still answer)", async () => {
    const missing = await evaluatePreMergeReviewGateImplementationAdmission(
      {
        store: irStore(stepInversionIr()),
        loadMergeBoundaryInstances: async () => {
          throw new Error("persistence down");
        },
      },
      ledgerTask(RUFU_473_LEDGER),
    );
    expect(missing).toEqual(MISSING_PAIR);
  });

  it("honors the injectable live-steps accessor over the task object's own steps", async () => {
    const missing = await evaluatePreMergeReviewGateImplementationAdmission(
      {
        store: irStore(stepInversionIr()),
        getTaskSteps: () => ALL_DONE.map((status) => ({ name: "fresh", status })),
      },
      ledgerTask(RUFU_473_LEDGER),
    );
    expect(missing).toBeUndefined();
  });

  it("admits noCommitsExpected cards: the merge door never calls such a card incomplete", async () => {
    const task = { ...ledgerTask(RUFU_473_LEDGER), noCommitsExpected: true } as TaskDetail;
    const missing = await evaluatePreMergeReviewGateImplementationAdmission(
      { store: irStore(stepInversionIr()) },
      task,
    );
    expect(missing).toBeUndefined();
  });

  /*
  FNXC:ReviewGateImplementationAdmission 2026-12-10-01:41 (RUFU-905):
  The resolver is total — every store read failure degrades to the default stepwise IR (the SAME
  degradation the merge boundary observes, because both read through `resolveWorkflowIrForTask`), so
  the dispatch site and the boundary cannot disagree even under a store outage. What this test pins
  is the operator-facing property: a hostile store never crashes the admission and never destroys a
  HEALTHY card (terminal ledger admits). The helper's own `!ir` fail-open arm is a defensive second
  layer for an unresolvable IR; the executor-level "admission dep throws" test pins fail-open at the
  dispatch site.
  */
  it("fails open under a hostile store: never throws, and a healthy card is never destroyed", async () => {
    const hostileStore: WorkflowIrResolverStore = {
      getTaskWorkflowSelection: () => {
        throw new Error("store down");
      },
      getWorkflowDefinition: async () => {
        throw new Error("store down");
      },
    };
    await expect(
      evaluatePreMergeReviewGateImplementationAdmission({ store: hostileStore }, ledgerTask(ALL_DONE)),
    ).resolves.toBeUndefined();
  });
});

/**
 * Focused executor driver IR: an optional-group review gate downstream of nothing heavy (no
 * parse-steps/foreach execution seams to wire) plus a disabled tail group that proves the success
 * edge was traversed. The admission question is answered by the injected callback, which in
 * production (and in the symptom test) reads the STORE-resolved IR — exactly like the runner wiring.
 */
function reviewGroupIr(options: {
  groupId?: string;
  reviewKind?: "code" | "plan";
  phase?: "pre-merge" | "post-merge";
} = {}): WorkflowIr {
  const groupId = options.groupId ?? "code-review";
  const config: Record<string, unknown> = {
    name: "Code Review",
    defaultOn: false,
    template: {
      nodes: [{ id: "code-review-step", kind: "prompt", config: { prompt: "Review the implementation" } }],
      edges: [],
    },
  };
  if (options.reviewKind) config.reviewKind = options.reviewKind;
  if (options.phase) config.phase = options.phase;
  return {
    version: "v2",
    name: "review-gate-admission",
    columns: [{ id: "in-review", name: "Review", traits: [] }],
    nodes: [
      { id: "start", kind: "start" },
      { id: groupId, kind: "optional-group", config },
      {
        id: "tail-check",
        kind: "optional-group",
        config: {
          name: "Tail Check",
          defaultOn: false,
          template: {
            nodes: [{ id: "tail-step", kind: "prompt", config: { prompt: "tail" } }],
            edges: [],
          },
        },
      },
      { id: "end", kind: "end" },
    ],
    edges: [
      { from: "start", to: groupId },
      { from: groupId, to: "tail-check", condition: "success" },
      { from: groupId, to: "end", condition: "failure" },
      { from: "tail-check", to: "end", condition: "success" },
      { from: "tail-check", to: "end", condition: "failure" },
    ],
  };
}

function gateTask(enabledWorkflowSteps: string[], id = "FN-905"): TaskDetail {
  return { id, enabledWorkflowSteps } as TaskDetail;
}

type WithheldEvent = { taskId: string; workflowStepId: string; missingInstanceIds: string[] };

function makeHarness(options: {
  admission?: (task: TaskDetail) => Promise<string[] | undefined>;
  withheld?: (event: WithheldEvent) => void;
} = {}) {
  const records: WorkflowStepResult[] = [];
  const logs: Array<{ summary: string; detail?: string }> = [];
  const prompt = vi.fn<WorkflowNodeHandler>(async () => ({ outcome: "success" }));
  const admission = options.admission ? vi.fn(options.admission) : undefined;
  /* The withheld spy is always created so absence-of-event assertions are meaningful even when the
     harness caller did not supply a telemetry callback; it is wired into the executor only when the
     caller supplied one, keeping the absent-telemetry behavior under test. */
  const withheld = vi.fn(options.withheld);
  const executor = new WorkflowGraphExecutor({
    handlers: { prompt },
    recordWorkflowStepResult: async (_taskId, result) => {
      records.push(result);
    },
    logTaskEntry: (summary, detail) => {
      logs.push({ summary, detail });
    },
    ...(admission ? { reviewGateImplementationAdmission: admission } : {}),
    ...(withheld ? { onReviewGateWithheld: withheld } : {}),
  });
  return { executor, records, logs, prompt, admission, withheld };
}

describe("pre-merge code-review dispatch admission (executor withhold)", () => {
  it("withholds the reviewer dispatch, records one honest terminal skip, and traverses the success edge", async () => {
    const harness = makeHarness({
      admission: async () => MISSING_PAIR,
    });

    const result = await harness.executor.run(gateTask(["code-review"]), settings, reviewGroupIr({ reviewKind: "code" }));

    // The reviewer model node never dispatched.
    expect(harness.prompt).not.toHaveBeenCalled();
    expect(result.visitedNodeIds).not.toContain("code-review::code-review-step");

    // NO pending lease and NO passed row: the only row is the honest terminal skip.
    const rows = harness.records.filter((row) => row.workflowStepId === "code-review");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "skipped",
      notRunReason: "step-execution-incomplete",
      reviewKind: "code",
      source: "optional-group",
      phase: "pre-merge",
    });
    expect(rows[0]).not.toHaveProperty("verdict");
    expect(rows[0]?.output).toContain("steps#4:step-execute");
    expect(rows[0]?.output).toContain("steps#5:step-execute");
    expect(harness.records.some((row) => row.status === "pending")).toBe(false);

    // One History line names the cause.
    expect(
      harness.logs.some(
        (entry) => entry.summary.includes("Workflow step not executed") && entry.detail?.includes("steps#4:step-execute"),
      ),
    ).toBe(true);

    // Telemetry fired exactly once with ids only.
    expect(harness.withheld).toHaveBeenCalledTimes(1);
    expect(harness.withheld).toHaveBeenCalledWith({
      taskId: "FN-905",
      workflowStepId: "code-review",
      missingInstanceIds: MISSING_PAIR,
    });

    // The card still walks into the unchanged merge-boundary decision.
    expect(result.context["node:code-review:outcome"]).toBe("success");
    expect(result.visitedNodeIds).toContain("tail-check");
    expect(harness.admission).toHaveBeenCalledTimes(1);
  });

  it("dispatches normally when admission admits (undefined)", async () => {
    const harness = makeHarness({ admission: async () => undefined });

    const result = await harness.executor.run(gateTask(["code-review"]), settings, reviewGroupIr({ reviewKind: "code" }));

    expect(harness.prompt).toHaveBeenCalledWith(expect.objectContaining({ id: "code-review-step" }), expect.anything());
    expect(result.visitedNodeIds).toContain("code-review::code-review-step");
    expect(harness.withheld).not.toHaveBeenCalled();

    // The legacy shape survives: a pending lease is written, then a terminal passed row.
    const rows = harness.records.filter((row) => row.workflowStepId === "code-review");
    expect(rows.some((row) => row.status === "pending")).toBe(true);
    expect(rows.findLast((row) => row.status !== "pending")).toMatchObject({ status: "passed" });
  });

  it("stays byte-inert when the admission dep is absent", async () => {
    const harness = makeHarness();

    await harness.executor.run(gateTask(["code-review"]), settings, reviewGroupIr({ reviewKind: "code" }));

    expect(harness.prompt).toHaveBeenCalledWith(expect.objectContaining({ id: "code-review-step" }), expect.anything());
    expect(harness.records.some((row) => row.notRunReason === "step-execution-incomplete")).toBe(false);
  });

  it("fails open when the admission dep throws: the merge boundary stays the refuser", async () => {
    const harness = makeHarness({
      admission: async () => {
        throw new Error("store down");
      },
    });

    await harness.executor.run(gateTask(["code-review"]), settings, reviewGroupIr({ reviewKind: "code" }));

    expect(harness.prompt).toHaveBeenCalledWith(expect.objectContaining({ id: "code-review-step" }), expect.anything());
    expect(harness.withheld).not.toHaveBeenCalled();
    expect(harness.records.some((row) => row.notRunReason === "step-execution-incomplete")).toBe(false);
  });

  it("never consults admission for plan-domain, post-merge, or review-kind-less groups", async () => {
    // Plan-domain gate (a non-`plan-review` id so the plan-review special path stays untouched).
    const plan = makeHarness({ admission: async () => MISSING_PAIR });
    await plan.executor.run(
      gateTask(["plan-gate"]),
      settings,
      reviewGroupIr({ groupId: "plan-gate", reviewKind: "plan" }),
    );
    expect(plan.prompt).toHaveBeenCalledWith(expect.objectContaining({ id: "code-review-step" }), expect.anything());
    expect(plan.admission).not.toHaveBeenCalled();
    expect(plan.records.some((row) => row.notRunReason === "step-execution-incomplete")).toBe(false);

    // Post-merge code-domain group.
    const postMerge = makeHarness({ admission: async () => MISSING_PAIR });
    await postMerge.executor.run(
      gateTask(["code-review"]),
      settings,
      reviewGroupIr({ phase: "post-merge", reviewKind: "code" }),
    );
    expect(postMerge.prompt).toHaveBeenCalledWith(expect.objectContaining({ id: "code-review-step" }), expect.anything());
    expect(postMerge.admission).not.toHaveBeenCalled();

    // Browser-verification-style group without a reviewKind.
    const kindless = makeHarness({ admission: async () => MISSING_PAIR });
    await kindless.executor.run(gateTask(["verification"]), settings, reviewGroupIr({ groupId: "verification" }));
    expect(kindless.prompt).toHaveBeenCalledWith(expect.objectContaining({ id: "code-review-step" }), expect.anything());
    expect(kindless.admission).not.toHaveBeenCalled();
  });

  it("never consults admission for a disabled group and records nothing", async () => {
    const harness = makeHarness({ admission: async () => MISSING_PAIR });

    await harness.executor.run(gateTask([]), settings, reviewGroupIr({ reviewKind: "code" }));

    expect(harness.admission).not.toHaveBeenCalled();
    expect(harness.prompt).not.toHaveBeenCalled();
    expect(harness.records).toEqual([]);
  });

  it("withholds identically when the telemetry callback throws or is absent", async () => {
    // Throwing telemetry cannot alter the withhold or the traversal.
    const throwing = makeHarness({
      admission: async () => MISSING_PAIR,
      withheld: () => {
        throw new Error("sink down");
      },
    });
    const throwingResult = await throwing.executor.run(gateTask(["code-review"]), settings, reviewGroupIr({ reviewKind: "code" }));
    const throwingRows = throwing.records.filter((row) => row.workflowStepId === "code-review");
    expect(throwingRows).toHaveLength(1);
    expect(throwingRows[0]).toMatchObject({ status: "skipped", notRunReason: "step-execution-incomplete" });
    expect(throwingResult.context["node:code-review:outcome"]).toBe("success");
    expect(throwingResult.visitedNodeIds).toContain("tail-check");

    // Absent telemetry: same withhold, silently.
    const silent = makeHarness({ admission: async () => MISSING_PAIR });
    const silentResult = await silent.executor.run(gateTask(["code-review"]), settings, reviewGroupIr({ reviewKind: "code" }));
    const silentRows = silent.records.filter((row) => row.workflowStepId === "code-review");
    expect(silentRows).toHaveLength(1);
    expect(silentRows[0]).toMatchObject({ status: "skipped", notRunReason: "step-execution-incomplete" });
    expect(silentResult.context["node:code-review:outcome"]).toBe("success");
    expect(silentResult.visitedNodeIds).toContain("tail-check");
  });
});

describe("RUFU-473 symptom reproduction", () => {
  /*
  FNXC:ReviewGateImplementationAdmission 2026-12-10-01:41 (RUFU-905):
  The exact card shape from the incident: a six-step ledger whose last two instances are non-terminal,
  a passed plan-review row, and an enabled code-review group. The executor's admission dep is wired to
  the REAL `evaluatePreMergeReviewGateImplementationAdmission` over a fake store resolving the
  parse-steps + foreach IR (the store-resolved IR — what production's runner wiring reads). Before
  this change this card dispatched a full Code Review model run and recorded `passed`; after it, the
  gate withholds, the row is honest, the gate classifier still refuses it, and the merge boundary
  still refuses the content with the same legible sentence.
  */
  const symptomTask = {
    id: "RUFU-473",
    enabledWorkflowSteps: ["code-review"],
    steps: RUFU_473_LEDGER.map((status, index) => ({ name: `Step ${index + 1}`, status })),
    workflowStepResults: [
      {
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        phase: "pre-merge",
        status: "passed",
        source: "optional-group",
        verdict: "APPROVE",
      },
    ],
  } as unknown as TaskDetail;

  it("withholds the review dispatch, keeps the row honest, and leaves the merge-boundary refusal unchanged", async () => {
    const store = irStore(symptomStoreIr());
    const harness = makeHarness({
      admission: (taskArg) => evaluatePreMergeReviewGateImplementationAdmission({ store }, taskArg),
    });

    const result = await harness.executor.run(symptomTask, settings, reviewGroupIr({ reviewKind: "code" }));

    // Zero reviewer dispatch: the inner code-review node never ran.
    expect(harness.prompt).not.toHaveBeenCalled();
    expect(result.visitedNodeIds).not.toContain("code-review::code-review-step");

    // One honest terminal row — never pending, never passed, never a fabricated verdict.
    const rows = harness.records.filter((row) => row.workflowStepId === "code-review");
    expect(rows).toHaveLength(1);
    const withheldRow = rows[0];
    expect(withheldRow).toMatchObject({
      status: "skipped",
      notRunReason: "step-execution-incomplete",
      reviewKind: "code",
    });
    expect(withheldRow).not.toHaveProperty("verdict");

    // The honest reason is NOT the deliberately-dishonest owed-verdict laundering token.
    expect(isRequiredGateOwedVerdictReason(withheldRow as WorkflowStepResult)).toBe(false);

    // The complete-column gate classifier still refuses this row: an unwaived skip, not evidence.
    expect(classifyPreMergeGateEvidence("code-review", withheldRow)).toBe("unwaived-skip");

    // The card walked into the unchanged merge-boundary decision, and the boundary still refuses
    // the content with the same sentence RUFU-473 recorded 39 s after its approving review.
    expect(result.context["node:code-review:outcome"]).toBe("success");
    const boundaryStore = store as unknown as TaskStore;
    const failure = await getWorkflowMergeImplementationProofFailure(
      {
        store: boundaryStore,
        evaluateWorkflowMergeBoundary: (taskArg) =>
          evaluateWorkflowMergeBoundary({ store: boundaryStore, loadMergeBoundaryInstances: async () => [] }, taskArg),
      },
      symptomTask,
    );
    expect(failure).toContain(
      "implementation did not run: foreach step instances are incomplete (missing steps#4:step-execute, steps#5:step-execute)",
    );
  });
});