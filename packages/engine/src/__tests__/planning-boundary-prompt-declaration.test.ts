/**
 * RUFU-792 — the planning request must declare its own read-only boundary BEFORE it hands the planner
 * the commands that boundary will refuse.
 *
 * FNXC:PlanningBoundaryHonesty 2026-11-24-23:50:
 * Measured on RUFU-790: 14 refused `bash` calls across two and a half hours, every one of them the model
 * discovering the boundary by hitting it, and the delivered 313-line spec still promised a verification step
 * nobody could run in that lane. The refusal text is the recovery path (see `pi.ts`); this section is the
 * prevention, so the assertion that matters here is ORDERING — the declaration has to precede the
 * `## Project Commands` block, because a limit named after the commands is a post-mortem, not a warning.
 *
 * This is a behavioral test on the exported `buildSpecificationPrompt`, not a source-text scan: the function
 * is exported and already driven directly by `triage.test.ts` and `triage-follow-up-context.test.ts` with no
 * module mock, so an assertion on its return value is both cheaper to read and actually true at runtime.
 */
import { describe, expect, it } from "vitest";
import type { Settings, TaskDetail } from "@fusion/core";
import { PLANNING_READ_ONLY_BOUNDARY_CONTRACT, UNVERIFIED_VERIFICATION_BASELINE_MARKER } from "@fusion/core";
import { buildSpecificationPrompt } from "../triage.js";

const task: TaskDetail = {
  id: "RUFU-792",
  description: "Declare the planning workspace boundary before the commands it refuses",
  column: "triage",
  dependencies: [],
  steps: [],
  currentStep: 0,
  log: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  attachments: [],
};

const PROMPT_PATH = ".fusion/tasks/RUFU-792/PROMPT.md";

function build(settings?: Settings) {
  return buildSpecificationPrompt(task, PROMPT_PATH, settings);
}

describe("buildSpecificationPrompt declares the read-only planning boundary", () => {
  it("carries the boundary section in the request the planner actually receives", () => {
    const prompt = build();

    expect(prompt).toContain("## Planning Workspace Boundary");
    for (const refused of PLANNING_READ_ONLY_BOUNDARY_CONTRACT.refusedTools) {
      expect(prompt, `refused arm ${refused} is declared up front`).toContain(refused);
    }
    for (const usable of PLANNING_READ_ONLY_BOUNDARY_CONTRACT.usableTools) {
      expect(prompt, `usable tool ${usable} is offered up front`).toContain(usable);
    }
    expect(prompt).toContain(UNVERIFIED_VERIFICATION_BASELINE_MARKER);
  });

  it("declares the boundary BEFORE the project commands it cannot run", () => {
    const prompt = build({ testCommand: "pnpm test", buildCommand: "pnpm build" } as Settings);

    const boundaryAt = prompt.indexOf("## Planning Workspace Boundary");
    const commandsAt = prompt.indexOf("## Project Commands");

    expect(boundaryAt).toBeGreaterThanOrEqual(0);
    expect(commandsAt).toBeGreaterThanOrEqual(0);
    expect(boundaryAt, "a limit named after the commands is a post-mortem, not a warning").toBeLessThan(commandsAt);
    expect(prompt).toContain("pnpm test");
  });

  it("appears once per request rather than once per turn", () => {
    const prompt = build({ testCommand: "pnpm test" } as Settings);

    expect(prompt.split("## Planning Workspace Boundary").length - 1).toBe(1);
  });

  it("survives a revision request, which is the shape that re-plans an already-written spec", () => {
    const prompt = buildSpecificationPrompt(
      task,
      PROMPT_PATH,
      undefined,
      undefined,
      "# Old spec\n\n## Steps\n1. Run the tests\n",
      "Add verification detail",
    );

    expect(prompt).toContain("## Revision Feedback");
    expect(prompt).toContain("## Planning Workspace Boundary");
    expect(prompt).toContain(UNVERIFIED_VERIFICATION_BASELINE_MARKER);
  });
});
