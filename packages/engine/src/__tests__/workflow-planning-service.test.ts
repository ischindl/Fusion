import { describe, expect, it } from "vitest";
import {
  buildBootstrapPrompt,
  buildRefinementSeedPrompt,
  type TaskDetail,
} from "@fusion/core";

import { primitiveNodeContext } from "../execution/runtime-primitives.js";
import {
  requiredArtifactMissingValue,
  requiredArtifactReadFailedValue,
} from "../execution/required-workflow-artifacts.js";
import { WorkflowPlanningService } from "../workflows/workflow-planning-service.js";

/*
FNXC:WorkflowPlanningArtifactProof 2026-12-19-07:37 (RUFU-651):
The graph planning seam must PROVE the specification exists before it claims "pre-specified".
The old test asserted the exact no-op response (`success` / `pre-specified` / `artifactKeys: []`
for every input); that subject was removed by RUFU-651, which makes the seam read PROMPT.md
through an injected artifact reader and refuse a card whose specification is still the untouched
starter text. This matrix pins the new contract per prompt state; it fails against the old
no-op service, which is the reproduction baseline for the card.
*/

const TASK_ID = "RUFU-651-TASK";
const TITLE = "Planner graph finishes without writing PROMPT.md";
const DESCRIPTION = "Planner sessions complete without producing a spec.";

const SEED = buildBootstrapPrompt(TASK_ID, TITLE, DESCRIPTION);
const REFINEMENT_SEED = buildRefinementSeedPrompt(TITLE, DESCRIPTION);
const REAL_SPEC = "# Task\n\n## Steps\n\n### Step 0: Write the spec\n- [ ] do it\n";

function task(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: TASK_ID,
    title: TITLE,
    description: DESCRIPTION,
    ...over,
  } as TaskDetail;
}

function ctx() {
  return primitiveNodeContext(
    { runId: "run-1", taskId: TASK_ID, workflowId: "builtin:coding" },
    { id: "plan", kind: "prompt" },
  );
}

function serviceWith(readArtifact: (task: TaskDetail, key: string) => Promise<string | undefined>) {
  return new WorkflowPlanningService({ readArtifact });
}

const MISSING_VALUE = requiredArtifactMissingValue(["PROMPT.md"]);
const READ_FAILED_VALUE = requiredArtifactReadFailedValue("PROMPT.md");

describe("WorkflowPlanningService artifact proof", () => {
  it("refuses a byte-exact bootstrap seed with the typed missing-artifact value", async () => {
    const service = serviceWith(async () => SEED);

    const result = await service.runPlanningSession(ctx(), task());

    expect(result.outcome).toBe("failure");
    expect(result.value).toBe(MISSING_VALUE);
    expect(result.data?.approved).toBe(false);
    expect(result.data?.artifactKeys).toEqual([]);
  });

  it("refuses a byte-exact refinement seed with the typed missing-artifact value", async () => {
    const service = serviceWith(async () => REFINEMENT_SEED);

    const result = await service.runPlanningSession(ctx(), task());

    expect(result.outcome).toBe("failure");
    expect(result.value).toBe(MISSING_VALUE);
    expect(result.data?.approved).toBe(false);
  });

  it("refuses a seed with only trailing-whitespace/CRLF drift (the seed matcher normalizes these)", async () => {
    const drifted = SEED.replace(/\n/g, "\r\n") + "   \n\t\n";
    const service = serviceWith(async () => drifted);

    const result = await service.runPlanningSession(ctx(), task());

    expect(result.outcome).toBe("failure");
    expect(result.value).toBe(MISSING_VALUE);
  });

  it("refuses an absent PROMPT.md with the typed missing-artifact value", async () => {
    const service = serviceWith(async () => undefined);

    const result = await service.runPlanningSession(ctx(), task());

    expect(result.outcome).toBe("failure");
    expect(result.value).toBe(MISSING_VALUE);
    expect(result.data?.approved).toBe(false);
  });

  it("refuses a whitespace-only PROMPT.md with the typed missing-artifact value", async () => {
    const service = serviceWith(async () => "  \n\t \n");

    const result = await service.runPlanningSession(ctx(), task());

    expect(result.outcome).toBe("failure");
    expect(result.value).toBe(MISSING_VALUE);
  });

  it("distinguishes an unreadable store read from a confirmed absence", async () => {
    const service = serviceWith(async () => {
      throw new Error("store outage");
    });

    const result = await service.runPlanningSession(ctx(), task());

    expect(result.outcome).toBe("failure");
    expect(result.value).toBe(READ_FAILED_VALUE);
    expect(result.value).not.toBe(MISSING_VALUE);
    expect(result.data?.approved).toBe(false);
  });

  it("accepts a real specification and carries the proven artifact key", async () => {
    const service = serviceWith(async () => REAL_SPEC);

    const result = await service.runPlanningSession(ctx(), task());

    expect(result).toEqual({
      outcome: "success",
      value: "pre-specified",
      data: {
        approved: true,
        artifactKeys: ["PROMPT.md"],
      },
    });
  });

  it("keeps the Fast lane's existing success value untouched even with a seed prompt", async () => {
    const service = serviceWith(async () => SEED);

    const result = await service.runPlanningSession(ctx(), task({ executionMode: "fast" }));

    expect(result).toEqual({
      outcome: "success",
      value: "pre-specified",
      data: {
        approved: true,
        artifactKeys: [],
      },
    });
  });

  it("does not exempt a Fast card whose per-card human plan approval is armed", async () => {
    const service = serviceWith(async () => SEED);

    const result = await service.runPlanningSession(
      ctx(),
      task({ executionMode: "fast", humanPlanApproval: { enabled: true } } as Partial<TaskDetail>),
    );

    expect(result.outcome).toBe("failure");
    expect(result.value).toBe(MISSING_VALUE);
  });
});
