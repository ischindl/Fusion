/*
FNXC:TaskStepProgress 2026-12-05-19:45 (RUFU-1341 second half):
Symptom verification for the second half of RUFU-1341. The reported symptom was observational: a card in
a WIP lane carrying `{name, status}` steps rendered a bar, an untagged `N/M` and an `N active` count, but
not the name of the step the executor holds open, and nothing said which set its fraction counted.

Every case drives the component from the SAME pure projection the card face uses, over the measured
`in-progress` lane shapes (RUFU-803's 0/9-with-1-running, AIWO-163's 4/10) rather than a hand-typed
progress literal, so a case cannot survive the projection breaking.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { loadComponentCss } from "../../test/cssFixture";
import type { Task, TaskLogEntry } from "@fusion/core";
import { TaskStepProgress } from "../TaskStepProgress";
import { observeStepReplan, projectTaskStepProgress, resetStepReplanObservations } from "../../utils/taskStepProgress";

const CLOCK_AT = "2026-12-05T14:00:00.000Z";

function step(name: string, status: "pending" | "in-progress" | "done" | "skipped") {
  return { name, status };
}

/** The RUFU-803 shape measured live in the `in-progress` lane: 9 steps, 0 done, 1 running. */
const RUNNING_NINE: Task["steps"] = [
  step("Preflight", "in-progress"),
  ...Array.from({ length: 8 }, (_, index) => step(`Step ${index + 1}`, "pending")),
];

/** AIWO-163: 10 steps, 4 done, none running. */
const SETTLED_TEN: Task["steps"] = [
  ...Array.from({ length: 4 }, (_, index) => step(`Step ${index + 1}`, "done")),
  ...Array.from({ length: 6 }, (_, index) => step(`Later ${index + 1}`, "pending")),
];

function renderFor(task: Pick<Task, "id" | "steps"> & Partial<Pick<Task, "log" | "stepReports">>) {
  const progress = projectTaskStepProgress(task);
  const observation = observeStepReplan(task.id, task, progress);
  return render(<TaskStepProgress progress={progress} replanned={observation.replanned} replannedBasis={observation.basis} />);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(CLOCK_AT));
  resetStepReplanObservations();
});

afterEach(() => {
  vi.useRealTimers();
  resetStepReplanObservations();
});

describe("TaskStepProgress on the card face", () => {
  it("names the running step and carries N/M, tagged as the executor's set", () => {
    const { container } = renderFor({ id: "RUFU-803", steps: RUNNING_NINE });

    expect(screen.getByTestId("card-step-progress-running")).toHaveTextContent("Preflight");
    expect(container.querySelector(".card-step-progress-count")).toHaveTextContent("0/9");
    // Criterion 2: the fraction must not be mistakable for the gate pipeline, by assertion not comment.
    expect(container.querySelector(".card-step-progress-basis")).toHaveTextContent("execution steps");
    expect(container.querySelector('[data-step-progress-basis="executor-steps"]')).not.toBeNull();
  });

  it("shows a settled count with no running step and no age", () => {
    const { container } = renderFor({ id: "AIWO-163", steps: SETTLED_TEN });

    expect(container.querySelector(".card-step-progress-count")).toHaveTextContent("4/10");
    expect(screen.queryByTestId("card-step-progress-running")).toBeNull();
    expect(screen.queryByTestId("card-step-progress-age")).toBeNull();
  });

  it("renders nothing at all for a card with no steps — no shell, no click target, no aria-label", () => {
    const { container } = renderFor({ id: "GEDA-762", steps: [] });

    expect(container.firstChild).toBeNull();
    expect(container.querySelector("[aria-label]")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("[data-testid]")).toBeNull();
  });

  it("keeps gate rows out of the fraction it prints", () => {
    // The mixed denominator would have counted 5; the strip may count 3.
    const task = {
      id: "BANKS-183",
      steps: [step("Preflight", "done"), step("Projection", "in-progress"), step("Wiring", "pending")],
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: [{ workflowStepId: "code-review", workflowStepName: "Code Review", status: "passed", phase: "pre-merge" }],
    } as unknown as Task;
    const { container } = renderFor(task);

    expect(container.querySelector(".card-step-progress-count")).toHaveTextContent("1/3");
  });

  describe("the age of the running step", () => {
    const log: TaskLogEntry[] = [
      { timestamp: "2026-12-05T13:47:00.000Z", action: "Step 0 (Preflight) → in-progress" },
    ];

    it("is absent when no start can be proven, which is every lane card on the board feed", () => {
      const { container } = renderFor({ id: "RUFU-403", steps: RUNNING_NINE, log: [] });

      expect(screen.queryByTestId("card-step-progress-age")).toBeNull();
      expect(container.querySelector("[data-has-proven-age]")).toBeNull();
      // Nothing to tick, so nothing may hold the shared ticker open.
      act(() => {
        vi.advanceTimersByTime(120_000);
      });
      expect(screen.queryByTestId("card-step-progress-age")).toBeNull();
    });

    it("ticks on the board's one cadence where a start is proven, and only for the open step", () => {
      const { container } = renderFor({ id: "RUFU-215", steps: RUNNING_NINE, log });
      const age = () => screen.getByTestId("card-step-progress-age").textContent;

      expect(age()).toBe("13m 0s");

      // The page-wide ticker's cadence; the component owns no interval of its own.
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(age()).toBe("13m 30s");

      const settled = renderFor({ id: "AIWO-163", steps: SETTLED_TEN, log });
      expect(settled.container.querySelector("[data-testid='card-step-progress-age']")).toBeNull();
    });
  });

  it("survives a re-render without remounting its nodes", () => {
    // Guards the module-scope rule: a component declared inside another one is a new element type each
    // render, so React would hand back a different node. `fireEvent` cannot see this.
    const progress = projectTaskStepProgress({ id: "RUFU-803", steps: RUNNING_NINE });
    const { rerender, container } = render(
      <TaskStepProgress progress={progress} replanned={false} replannedBasis={null} />,
    );
    const runningNode = container.querySelector(".card-step-progress-running");
    const countNode = container.querySelector(".card-step-progress-count");

    rerender(<TaskStepProgress progress={{ ...progress, doneCount: 1 }} replanned={false} replannedBasis={null} />);

    expect(container.querySelector(".card-step-progress-running")).toBe(runningNode);
    expect(container.querySelector(".card-step-progress-count")).toBe(countNode);
    expect(container.querySelector(".card-step-progress-count")).toHaveTextContent("1/9");
  });
});

describe("TaskStepProgress across a replan", () => {
  const before = [
    step("Preflight", "done"),
    step("Projection", "done"),
    step("Wiring", "done"),
    ...Array.from({ length: 6 }, (_, index) => step(`Later ${index}`, "pending")),
  ];
  const after = [
    step("New Preflight", "in-progress"),
    ...Array.from({ length: 6 }, (_, index) => step(`Newer ${index}`, "pending")),
  ];

  it("reads as a re-plan, not as work that retreated, at both positions", () => {
    const first = renderFor({ id: "RUFU-1341", steps: before });
    expect(first.container.querySelector(".card-step-progress-count")).toHaveTextContent("3/9");
    expect(screen.queryByTestId("card-step-progress-replanned")).toBeNull();

    const second = renderFor({ id: "RUFU-1341", steps: after });
    expect(screen.getByTestId("card-step-progress-replanned")).toHaveTextContent("Steps re-planned");
    // The new denominator is stated rather than the old one being clung to.
    expect(second.container.querySelector(".card-step-progress-count")).toHaveTextContent("0/7");
    expect(second.container.querySelector('[data-replan-basis="observed-step-list-change"]')).not.toBeNull();
  });

  it("uses the durable ledger where stepReports survive the read", () => {
    const { container } = renderFor({
      id: "STAS-082",
      steps: after,
      stepReports: [{
        id: "r-1", stepIndex: 0, stepName: "Preflight", summary: "shipped",
        recordedAt: "2026-12-05T10:00:00.000Z", source: "agent", attempt: 1,
      }],
    });

    expect(screen.getByTestId("card-step-progress-replanned")).toHaveTextContent("Steps re-planned");
    expect(container.querySelector('[data-replan-basis="step-reports"]')).not.toBeNull();
  });
});

/*
FNXC:TaskStepProgress 2026-12-05-19:45 (RUFU-1341 second half):
The lane column is a fixed width (`column-fixed-width`), and this row replaces `.card-progress-label`
— the one label that carries an explicit mobile size step-down in TaskCard.css's media block. So the
strip has to guarantee its own fit from the base rule: shrinkable, capped at the row, ellipsised. These
assert the declarations rather than a screenshot because a widening card is a CSS fact, not a DOM one.
*/
describe("TaskStepProgress.css keeps the strip inside a fixed-width lane", () => {
  const css = loadComponentCss("TaskStepProgress.css");
  const stripBlock = css.slice(css.indexOf(".card-step-progress {"), css.indexOf(".card-step-progress-running"));
  const runningBlock = css.slice(css.indexOf(".card-step-progress-running {"), css.indexOf(".card-step-progress-count {"));

  it("lets the row shrink and ellipsise instead of pushing the card wider", () => {
    expect(stripBlock).toContain("flex: 0 1 auto");
    expect(stripBlock).toContain("min-width: 0");
    expect(stripBlock).toContain("max-width: 100%");
    expect(stripBlock).toContain("overflow: hidden");
    expect(runningBlock).toContain("text-overflow: ellipsis");
    expect(runningBlock).toContain("overflow: hidden");
  });

  it("spells every size, color and radius as a token", () => {
    // The repo-wide token rule, asserted on the file this card adds: no hex, no rgba(), no fixed px.
    const declarations = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(declarations).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(declarations).not.toMatch(/rgba?\(/);
    expect(declarations).not.toMatch(/:\s*[^;\n]*\b\d+(\.\d+)?px\b/);
  });
});
