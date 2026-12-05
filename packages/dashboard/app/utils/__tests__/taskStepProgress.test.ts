import { describe, expect, it, beforeEach } from "vitest";
import type { Task, TaskLogEntry, TaskStepReport } from "@fusion/core";
import {
  projectTaskStepProgress,
  observeStepReplan,
  findReplanEvidence,
  resetStepReplanObservations,
} from "../taskStepProgress";

function step(name: string, status: "pending" | "in-progress" | "done" | "skipped") {
  return { name, status };
}

function progressOf(task: Pick<Task, "steps"> & Partial<Pick<Task, "log">>) {
  return projectTaskStepProgress(task);
}

const LOG: TaskLogEntry[] = [
  { timestamp: "2026-12-05T10:00:00.000Z", action: "Step 0 (Preflight) → done" },
  { timestamp: "2026-12-05T10:30:00.000Z", action: "Step 1 (Projection) → in-progress" },
];

describe("projectTaskStepProgress", () => {
  beforeEach(() => {
    resetStepReplanObservations();
  });

  it("counts ONLY the executor's steps, never the gates that ride the same card", () => {
    // The shape the mixed denominator would have added two rows for: a passed Code Review gate and a
    // recorded graph node. The measured `in-progress` lane happens to carry none of these today, which
    // is why the old fraction read correctly by coincidence; this fixture is the case that never did.
    const task = {
      steps: [step("Preflight", "done"), step("Projection", "in-progress"), step("Wiring", "pending")],
      enabledWorkflowSteps: ["code-review", "verification"],
      workflowStepResults: [
        { workflowStepId: "code-review", workflowStepName: "Code Review", status: "passed", phase: "pre-merge" },
        { workflowStepId: "execute", workflowStepName: "Execute", status: "passed", phase: "pre-merge", source: "node" as const },
      ],
    } as unknown as Task;

    const progress = progressOf(task);

    expect(progress.total).toBe(3);
    expect(progress.doneCount).toBe(1);
  });

  it("renders nothing for a card with no steps, as an absent field and as an empty array", () => {
    expect(progressOf({ steps: [] })).toEqual({
      show: false, total: 0, doneCount: 0, runningStep: null, runningSinceMs: null,
    });
    expect(progressOf({} as Task).show).toBe(false);
  });

  it("treats a skipped step as settled and names the lowest running step", () => {
    const progress = progressOf({
      steps: [
        step("Preflight", "skipped"),
        step("Projection", "in-progress"),
        step("Wiring", "in-progress"),
      ],
    });

    expect(progress).toMatchObject({ show: true, total: 3, doneCount: 1, runningStep: { index: 1, name: "Projection" } });
  });

  it("reports zero done across a whole lane of in-flight cards rather than inventing progress", () => {
    // The measured RUFU-803 / RUFU-403 / RUFU-215 shape: 0 done, 1 running, everything else pending.
    const progress = progressOf({
      steps: [step("Preflight", "in-progress"), ...Array.from({ length: 8 }, (_, i) => step(`Step ${i}`, "pending"))],
    });

    expect(progress.doneCount).toBe(0);
    expect(progress.total).toBe(9);
    expect(progress.runningStep?.name).toBe("Preflight");
  });

  describe("runningSinceMs", () => {
    it("is null when the log carries no opening transition, which is what a lane card always has", () => {
      // The board feed sets `task.log = []` on the slim read, so a lane card can never prove a step age.
      expect(progressOf({ steps: [step("Projection", "in-progress")], log: [] }).runningSinceMs).toBeNull();
      expect(progressOf({ steps: [step("Projection", "in-progress")], log: [LOG[0]!] }).runningSinceMs).toBeNull();
    });

    it("resolves the most recent opening stamp for that exact index and name", () => {
      expect(progressOf({
        steps: [step("Preflight", "done"), step("Projection", "in-progress")],
        log: LOG,
      }).runningSinceMs).toBe(Date.parse("2026-12-05T10:30:00.000Z"));
    });

    it("refuses a stamp from a different step that stands at the running index", () => {
      // A replan renumbers the list; crediting index 0's old opening stamp to whatever now sits there
      // would display an age the current step never lived through.
      expect(progressOf({
        steps: [step("Rewritten Plan", "in-progress"), step("Projection", "pending")],
        log: [{ timestamp: "2026-12-05T09:00:00.000Z", action: "Step 0 (Preflight) → in-progress" }],
      }).runningSinceMs).toBeNull();
    });

    it("is null while no step is running even when the log holds a stale opening stamp", () => {
      const progress = progressOf({
        steps: [step("Projection", "done"), step("Wiring", "pending")],
        log: [{ timestamp: "2026-12-05T09:00:00.000Z", action: "Step 1 (Projection) → in-progress" }],
      });
      expect(progress.runningSinceMs).toBeNull();
      expect(progress.doneCount).toBe(1);
    });
  });
});

describe("observeStepReplan", () => {
  const nine = [
    step("Preflight", "done"),
    step("Projection", "done"),
    step("Wiring", "done"),
    ...Array.from({ length: 6 }, (_, i) => step(`Later ${i}`, "pending")),
  ];
  const seven = [step("New Preflight", "in-progress"), ...Array.from({ length: 6 }, (_, i) => step(`Newer ${i}`, "pending"))];

  beforeEach(() => {
    resetStepReplanObservations();
  });

  it("does not let a replan read as work that retreated, at both positions", () => {
    const before = progressOf({ steps: nine });
    expect(observeStepReplan("RUFU-1341", { steps: nine }, before)).toEqual({ replanned: false, basis: null });
    expect(`${before.doneCount}/${before.total}`).toBe("3/9");

    const after = progressOf({ steps: seven });
    expect(`${after.doneCount}/${after.total}`).toBe("0/7");
    expect(observeStepReplan("RUFU-1341", { steps: seven }, after)).toEqual({
      replanned: true,
      basis: "observed-step-list-change",
    });
  });

  it("keeps the answer stable across re-renders of the same step list", () => {
    progressOf({ steps: nine });
    observeStepReplan("RUFU-803", { steps: nine }, progressOf({ steps: nine }));

    const again = observeStepReplan("RUFU-803", { steps: nine }, progressOf({ steps: nine }));
    expect(again.replanned).toBe(false);

    observeStepReplan("RUFU-803", { steps: seven }, progressOf({ steps: seven }));
    expect(observeStepReplan("RUFU-803", { steps: seven }, progressOf({ steps: seven })))
      .toEqual({ replanned: true, basis: "observed-step-list-change" });
  });

  it("does not call forward progress or an appended remediation step a replan", () => {
    const two = [step("Preflight", "done"), step("Projection", "done"), ...Array.from({ length: 6 }, (_, i) => step(`Later ${i}`, "pending"))];
    observeStepReplan("BANKS-183", { steps: two }, progressOf({ steps: two }));

    // One step settles; the list is unchanged.
    expect(observeStepReplan("BANKS-183", { steps: nine }, progressOf({ steps: nine })).replanned).toBe(false);

    // Review remediation APPENDS a pending row: the list changes, the settled count does not fall.
    const withRemediation = [...nine, step("Address review findings", "pending")];
    expect(observeStepReplan("BANKS-183", { steps: withRemediation }, progressOf({ steps: withRemediation })))
      .toEqual({ replanned: false, basis: null });
  });

  it("tracks each card's ledger separately", () => {
    observeStepReplan("AIWO-163", { steps: nine }, progressOf({ steps: nine }));
    expect(observeStepReplan("AIWO-047", { steps: seven }, progressOf({ steps: seven })))
      .toEqual({ replanned: false, basis: null });
  });

  it("prefers the durable ledger proof where stepReports survive the read", () => {
    const report = (stepName: string, attempt: number): TaskStepReport => ({
      id: `r-${stepName}`, stepIndex: 0, stepName, summary: "shipped", recordedAt: "2026-12-05T10:00:00.000Z", source: "agent", attempt,
    });

    // A second attempt on one step.
    expect(findReplanEvidence(seven, [report("New Preflight", 2)])).toBe(true);
    // A delivered step that the current list no longer contains.
    expect(findReplanEvidence(seven, [report("Preflight", 1)])).toBe(true);
    // The ordinary case: same plan, one attempt, every name still present.
    expect(findReplanEvidence(nine, [report("Preflight", 1), report("Projection", 1)])).toBe(false);
    expect(findReplanEvidence(nine, undefined)).toBe(false);

    const fresh = observeStepReplan("STAS-082", { steps: seven, stepReports: [report("Preflight", 1)] }, progressOf({ steps: seven }));
    expect(fresh).toEqual({ replanned: true, basis: "step-reports" });
  });

  it("says nothing about a card it never showed a step list for", () => {
    expect(observeStepReplan("GEDA-762", { steps: [] }, progressOf({ steps: [] })))
      .toEqual({ replanned: false, basis: null });
  });
});
