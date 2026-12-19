import { isFastExecutionMode, isUnplannedSeedPrompt, type TaskDetail } from "@fusion/core";

import type { PlanningSessionResult, RuntimePrimitiveResult, WorkflowPrimitiveContext } from "../execution/runtime-primitives.js";
import {
  requiredArtifactMissingValue,
  requiredArtifactReadFailedValue,
} from "../execution/required-workflow-artifacts.js";

/*
FNXC:WorkflowPlanning 2026-07-01-00:00:
Workflow planning nodes use this service boundary instead of embedding planning-session behavior in TaskExecutor primitive construction. The current graph path preserves pre-specified tasks; later triage extraction can replace this implementation without changing node runners.

FNXC:WorkflowPlanningArtifactProof 2026-12-19-07:48 (RUFU-651):
"pre-specified" is a PROOF, not an assertion. A planning run that never read PROMPT.md certified
every card — including one still holding the untouched starter seed — as already specified, and
the triage stuck detector then manufactured STUCK_LOOP_EXHAUSTED over six identical attempts.
The seam now reads the authoritative artifact through the injected reader (the same
readTaskArtifact path the graph-entry gate and the read-artifact primitive use) and only reports
success when the content is a real specification. Check order: a store read failure yields
required-artifact-read-failed (a transient outage is not proof of absence); absent or
whitespace-only content, and a byte-exact seed per isUnplannedSeedPrompt, yield
required-artifact-missing; only real content succeeds carrying artifactKeys: ["PROMPT.md"].
The seed question is answered by isUnplannedSeedPrompt called directly — the same predicate
hold-release and the shipped triage reader use — never by isTaskAwaitingPlanning, which is the
board badge projection and exempts Fast on purpose. Exempt state: a Fast card
(isFastExecutionMode, which already neutralizes Fast when the per-card human plan approval is
armed) keeps its exact legacy success value, because its original request text IS the
specification by design.
*/
export const PLANNING_PROOF_ARTIFACT_KEY = "PROMPT.md";

export type WorkflowPlanningServiceDeps = {
  /** Authoritative artifact read; the same readTaskArtifact path the graph-entry gate uses. */
  readArtifact: (task: TaskDetail, key: string) => Promise<string | undefined>;
};

export class WorkflowPlanningService {
  constructor(private readonly deps: WorkflowPlanningServiceDeps) {}

  public async runPlanningSession(
    _ctx: WorkflowPrimitiveContext,
    task: TaskDetail,
  ): Promise<RuntimePrimitiveResult<PlanningSessionResult>> {
    /*
    FNXC:FastLane 2026-12-19-07:48 (RUFU-651):
    Fast is planless by design — the original request text is the specification — so the proof
    never applies to it. isFastExecutionMode is the shared predicate (it neutralizes Fast when
    the per-card human plan approval is armed); the seed check below must never be routed
    through isTaskAwaitingPlanning, whose Fast exemption belongs to the board badge alone.
    */
    if (isFastExecutionMode(task)) {
      return {
        outcome: "success",
        value: "pre-specified",
        data: {
          approved: true,
          artifactKeys: [],
        },
      };
    }
    let content: string | undefined;
    try {
      content = await this.deps.readArtifact(task, PLANNING_PROOF_ARTIFACT_KEY);
    } catch {
      /*
      FNXC:WorkflowArtifacts 2026-12-19-07:48 (RUFU-651):
      A store read outage is not proof that the specification is absent — the graph-entry gate
      keeps the same distinction through requiredArtifactReadFailedValue, and the failure
      handler answers it with a bounded in-place retry instead of a park.
      */
      return {
        outcome: "failure",
        value: requiredArtifactReadFailedValue(PLANNING_PROOF_ARTIFACT_KEY),
        data: {
          approved: false,
          artifactKeys: [],
        },
      };
    }
    if (typeof content !== "string" || !content.trim()
      || isUnplannedSeedPrompt(content, task.id, task.title, task.description)) {
      return {
        outcome: "failure",
        value: requiredArtifactMissingValue([PLANNING_PROOF_ARTIFACT_KEY]),
        data: {
          approved: false,
          artifactKeys: [],
        },
      };
    }
    return {
      outcome: "success",
      value: "pre-specified",
      data: {
        approved: true,
        artifactKeys: [PLANNING_PROOF_ARTIFACT_KEY],
      },
    };
  }
}
