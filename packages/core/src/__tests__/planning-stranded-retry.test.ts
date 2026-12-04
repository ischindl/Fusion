import { describe, expect, it } from "vitest";
import { UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY } from "../types.js";
import { buildManualRetryResetPatch } from "../tasks/manual-retry-reset.js";
import type { Task } from "../types.js";
import type { WorkflowIr, WorkflowIrV2 } from "../workflows/workflow-ir-types.js";
import { BUILTIN_CODING_WORKFLOW_IR } from "../workflows/builtin-coding-workflow-ir.js";
import {
  PLANNING_AUTHORING_EXHAUSTION_ERROR_MARKERS,
  PLANNING_EXHAUSTION_ERROR_MARKERS,
  PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER,
  PLANNING_SPEC_TIMEOUT_ERROR_MARKERS,
  buildPlanningStrandedRetryPatch,
  classifyPlanningStrandedRetry,
  describePlanningStrandedRetryAdmission,
  hasDeadPlanningContinuation,
  readTaskPlanningContinuations,
  taskCarriesPlanningExhaustionEvidence,
  taskCarriesPlanningSpecTimeoutEvidence,
  type PlanningContinuationReadStore,
  type PlanningStrandedRetryContinuation,
} from "../tasks/planning-stranded-retry.js";

/*
FNXC:PlanningStrandedRetry 2026-11-10 (RUFU-575, measured on saneca SANE-282 / SANE-524):
SANE-282 sat in `todo` with `status: "queued"` and an error reading
`Specification failed after 3 transient errors: Request timed out.`; `fn task retry SANE-282` answered
"is not in a retryable state (status: queued)". SANE-524 sat in the same lane with `needs-replan` and got
the identical refusal. Both were un-recoverable without editing the row.

These tests pin the ONE classification all four Retry verbs consume, so parity between surfaces is proven
here once rather than per surface (the FNXC:StrandedGateRetry precedent). The operator's own requirement —
"cover both shapes in one test" — is the first case below: the `queued` and `needs-replan` incident rows
and the post-FN-9512 `escalated-reseed` row all take the same admitted branch in one assertion.
*/

/** The verbatim incident sentence, as found on SANE-282 / SANE-524. */
const SPEC_TIMEOUT_ERROR = "Specification failed after 3 transient errors: Request timed out.";
/** The legacy in-tree-read park prefix (planning-handoff-recovery.ts still reads it). */
const LEGACY_PARK_ERROR = "PLANNING_FAILED_EXHAUSTED: specification failed 3 times - last error: Request timed out.";

const CODING_IR = BUILTIN_CODING_WORKFLOW_IR as unknown as WorkflowIr;

/**
 * The five incident fixtures of `## Symptom Verification`. Each states its OWN spec state, because the
 * verdict must not depend on it: F1/F2/F3 carry a real durable plan, F4 carries no `PROMPT.md` at all
 * (the normal residue of a timeout), and F5 carries only the bootstrap seed body.
 */
const REAL_PLAN_BODY = "# Task: Fix the lockfile drift\n\n## Steps\n\n- [ ] Step 0: Preflight\n- [ ] Step 1: Reproduce\n";
const SEED_ONLY_BODY = "## Original Description\n\nA card whose specification failed with transient provider errors.\n";

type FixtureSpecState = "real plan" | "absent file" | "seed-only body";

/**
 * Spec bodies carried by each fixture. The classification takes NO spec argument, so these bodies ride on
 * the row as untyped extras — see the dedicated test that proves no future spec-body leg can change a
 * verdict through them.
 */
const FIXTURES: Array<{
  name: string;
  specState: FixtureSpecState;
  row: Record<string, unknown>;
}> = [
  { name: "F1 SANE-282 (queued + incident marker)", specState: "real plan", row: { column: "todo", status: "queued", error: SPEC_TIMEOUT_ERROR } },
  { name: "F2 SANE-524 (needs-replan + incident marker)", specState: "real plan", row: { column: "todo", status: "needs-replan", error: SPEC_TIMEOUT_ERROR } },
  { name: "F3 post-FN-9512 (queued + escalated-reseed, no error)", specState: "real plan", row: { column: "todo", status: "queued", error: null, recoveryDisposition: "escalated-reseed" } },
  { name: "F4 the normal timeout residue (no PROMPT.md on disk)", specState: "absent file", row: { column: "todo", status: "queued", error: SPEC_TIMEOUT_ERROR, promptContent: undefined } },
  { name: "F5 seed-only spec body", specState: "seed-only body", row: { column: "todo", status: "needs-replan", error: SPEC_TIMEOUT_ERROR, promptContent: SEED_ONLY_BODY } },
];

function strandedTask(row: Record<string, unknown> = {}, overrides: Partial<Task> = {}): Task {
  return {
    id: "SANE-282",
    column: "todo",
    status: "queued",
    error: SPEC_TIMEOUT_ERROR,
    steps: [],
    ...row,
    ...overrides,
  } as unknown as Task;
}

function classify(task: Task, ir: WorkflowIr | undefined = CODING_IR, now?: number) {
  return classifyPlanningStrandedRetry({ task, ir, now });
}

describe("taskCarriesPlanningExhaustionEvidence", () => {
  it("recognises the incident sentence and the legacy park prefix from the registered marker list", () => {
    expect(PLANNING_EXHAUSTION_ERROR_MARKERS).toEqual([
      "Specification failed after ",
      "PLANNING_FAILED_EXHAUSTED:",
    ]);
    expect(taskCarriesPlanningExhaustionEvidence({ error: SPEC_TIMEOUT_ERROR, recoveryDisposition: undefined })).toBe(true);
    expect(taskCarriesPlanningExhaustionEvidence({ error: LEGACY_PARK_ERROR, recoveryDisposition: undefined })).toBe(true);
  });

  it("treats the FN-9512 escalated-reseed disposition as evidence on its own, with no error at all", () => {
    expect(taskCarriesPlanningExhaustionEvidence({ error: null, recoveryDisposition: "escalated-reseed" })).toBe(true);
  });

  it("refuses a healthy capacity- or overlap-throttled queued card, which carries neither", () => {
    /* This task's own card logged `queued - maxConcurrent capacity exhausted: used=12/12`; that row is
       the scheduler's, it is progressing, and it must never be swept into this class. */
    expect(taskCarriesPlanningExhaustionEvidence({ error: null, recoveryDisposition: null })).toBe(false);
    expect(taskCarriesPlanningExhaustionEvidence({ error: "maxConcurrent capacity exhausted: used=12/12", recoveryDisposition: undefined })).toBe(false);
  });

  it("does not register a marker nobody has shown (PLANNING_TRANSIENT_EXHAUSTED has no writer, reader, or changelog)", () => {
    expect(taskCarriesPlanningExhaustionEvidence({ error: "PLANNING_TRANSIENT_EXHAUSTED: gave up", recoveryDisposition: null })).toBe(false);
  });

  /*
  FNXC:PlanningStrandedRetry 2026-11-10-23:07 (RUFU-575):
  The two predicates answer DIFFERENT questions and must stay different. Retry admission is the broad
  one (any exhausted planning run re-arms safely); wedge visibility is the narrow one, because a row
  carrying the `PLANNING_FAILED_EXHAUSTED:` authoring park already has a recovery owner - generic
  terminal-failure auto-recovery, which `task-wedge-planning-fence.test.ts` and
  `task-wedge-deterministic-spec.test.ts` both pin on purpose. Alerting there would mute a recovery that
  is actually running, which is RUFU-288's withheld-alert defect inverted. If this test ever goes red
  because someone unified the lists, read those two tests before unifying anything.
  */
  it("splits wedge visibility from retry admission: the authoring park is retryable but not a wedge", () => {
    expect(PLANNING_SPEC_TIMEOUT_ERROR_MARKERS).toEqual(["Specification failed after "]);
    expect(PLANNING_AUTHORING_EXHAUSTION_ERROR_MARKERS).toEqual(["PLANNING_FAILED_EXHAUSTED:"]);

    // Both families are evidence for a Retry.
    expect(taskCarriesPlanningExhaustionEvidence({ error: SPEC_TIMEOUT_ERROR, recoveryDisposition: null })).toBe(true);
    expect(taskCarriesPlanningExhaustionEvidence({ error: LEGACY_PARK_ERROR, recoveryDisposition: null })).toBe(true);

    // Only the marker family with no other claimant is evidence for an alert.
    expect(taskCarriesPlanningSpecTimeoutEvidence({ error: SPEC_TIMEOUT_ERROR, recoveryDisposition: null })).toBe(true);
    expect(taskCarriesPlanningSpecTimeoutEvidence({ error: LEGACY_PARK_ERROR, recoveryDisposition: null })).toBe(false);

    // The post-FN-9512 disposition has no claimant either, so both predicates see it.
    expect(taskCarriesPlanningSpecTimeoutEvidence({ error: null, recoveryDisposition: "escalated-reseed" })).toBe(true);
    expect(taskCarriesPlanningSpecTimeoutEvidence({ error: null, recoveryDisposition: null })).toBe(false);

    // Structural half of the same rule: neither predicate can be handed a spec body, so no surface can
    // re-introduce a `no-durable-spec` leg by passing one. A provider timeout's normal residue IS a
    // missing or seed-only spec, so such a leg would refuse exactly the reported card.
    expect(taskCarriesPlanningExhaustionEvidence.length).toBe(1);
    expect(taskCarriesPlanningSpecTimeoutEvidence.length).toBe(1);
    expect(classifyPlanningStrandedRetry.length).toBe(1);
  });

  /*
  FNXC:ReseedLaneDiscriminator 2026-11-12-14:54 (RUFU-575 code review P0):
  `escalated-reseed` had TWO authors until this pin existed: the planning exits above, and the executor's
  own exhausted-retry reseeds (`reseedExhaustedTransientExecution`, the stale-assistant-continuation exit,
  `non-continuable-session.ts`, `worktree-branch-conflict-handle.ts`, `required-artifact-recovery.ts`, and
  self-healing's branch-conflict reclaim reseed). Those write `status: null`, move the card to its rebound
  lane, and keep the diagnostic until an executor claims the card - during which the scheduler stamps
  `status: "queued"` on it for capacity or overlap admission. The row that comes out is F3 field-for-field,
  so the shared value made a waiting card with an intact spec alert as a dead spec run and answer an
  operator Retry with a fresh planning pass. The execution lane now writes `escalated-execution-reseed`, and
  these two assertions are what keep the lanes from merging back into one word.
  */
  it("does not read the EXECUTION lane's escalated-execution-reseed as planning exhaustion evidence", () => {
    for (const predicate of [taskCarriesPlanningExhaustionEvidence, taskCarriesPlanningSpecTimeoutEvidence]) {
      expect(predicate({ error: null, recoveryDisposition: "escalated-execution-reseed" })).toBe(false);
    }
    // The planning lane's value is still evidence, or F3 stops being admitted.
    expect(taskCarriesPlanningSpecTimeoutEvidence({ error: null, recoveryDisposition: "escalated-reseed" })).toBe(true);
  });

  it("keeps the two reseed values distinct, so a lane cannot borrow the other's recovery semantics", () => {
    /* A string-comparison test is legitimate here because the VALUES are the contract: one shared literal
       across both lanes is precisely the defect, and no behaviour separates them once the queue stamp lands. */
    const planning: Task["recoveryDisposition"] = "escalated-reseed";
    const execution: Task["recoveryDisposition"] = "escalated-execution-reseed";
    expect(execution).not.toBe(planning);
  });
});

describe("classifyPlanningStrandedRetry", () => {
  it("admits the `queued` incident row, the `needs-replan` incident row, and the post-FN-9512 row on the SAME branch", () => {
    /* The operator's "cover both shapes in one test". One assertion over all three proves the
       classification cannot drift into treating one of them as somebody else's lane. */
    const shapes: Array<{ label: string; task: Task }> = [
      { label: "queued + incident marker (SANE-282)", task: strandedTask() },
      { label: "needs-replan + incident marker (SANE-524)", task: strandedTask({ status: "needs-replan" }) },
      { label: "queued + escalated-reseed (post-FN-9512)", task: strandedTask({ error: null, recoveryDisposition: "escalated-reseed" }) },
    ];
    for (const shape of shapes) {
      expect(classify(shape.task), shape.label).toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
    }
  });

  it("admits every stranded fixture whatever its spec state is — a real plan, no file at all, or a seed-only body", () => {
    /* The load-bearing pin of the whole task. A provider timeout's NORMAL residue is a missing or
       seed-only spec, and triage's own `PROMPT.md remained missing after ...` exit escalates exactly
       that shape to a fresh planning pass. If a future author adds a `no-durable-spec` refusal leg that
       reads the body, these three verdicts stop being identical and this file goes red BY ITSELF, while
       every surface test could still pass. */
    const bodies: Record<FixtureSpecState, string | undefined> = {
      "real plan": REAL_PLAN_BODY,
      "absent file": undefined,
      "seed-only body": SEED_ONLY_BODY,
    };
    for (const fixture of FIXTURES) {
      const verdicts = (Object.keys(bodies) as FixtureSpecState[]).map((state) => {
        const row = { ...fixture.row, promptContent: bodies[state], promptExists: bodies[state] !== undefined };
        return JSON.stringify(classify(strandedTask(row)));
      });
      expect(new Set(verdicts).size, `${fixture.name} (${fixture.specState}) must be spec-state-blind`).toBe(1);
      expect(JSON.parse(verdicts[0])).toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
    }
  });

  it("accepts the legacy PLANNING_FAILED_EXHAUSTED park, whose rows still exist on real boards", () => {
    expect(classify(strandedTask({ status: "failed", error: LEGACY_PARK_ERROR }))).toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
    expect(classify(strandedTask({ status: "stuck-killed", error: LEGACY_PARK_ERROR }))).toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
  });

  it("resolves the planning lane by trait role and graph placement, not by the literal `todo`", () => {
    const renamed = {
      ...BUILTIN_CODING_WORKFLOW_IR,
      columns: (BUILTIN_CODING_WORKFLOW_IR as unknown as WorkflowIrV2).columns.map((column) =>
        column.id === "todo" ? { ...column, id: "queue" } : column,
      ),
      nodes: (BUILTIN_CODING_WORKFLOW_IR as unknown as WorkflowIrV2).nodes.map((node) =>
        "column" in node && node.column === "todo" ? { ...node, column: "queue" } : node,
      ),
    } as unknown as typeof BUILTIN_CODING_WORKFLOW_IR;

    expect(classify(strandedTask({ column: "queue" }), renamed as unknown as WorkflowIr)).toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
  });

  // ── One test per refusal leg, each with a fixture that breaks if the leg is removed ──

  it("refuses a legitimate capacity/overlap-throttled queued card (`no-planning-exhaustion-evidence`)", () => {
    /* Removing this leg would make EVERY queued card non-progressing and non-retryable-by-this-class,
       i.e. the global reclassification the task forbids. */
    expect(classify(strandedTask({ error: null } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "no-planning-exhaustion-evidence" });
  });

  it("refuses an EXECUTION-reseeded card the scheduler queued for a slot, while the planning reseed row stays admitted", () => {
    /* The collision the P0 named, at the classification: the executor's reseed patch plus the scheduler's
       `status: "queued"` stamp produces a row that shares planning column, `queued`, `error: null` and a
       nulled `nextRecoveryAt` with F3. Only the disposition value separates them, and it separates them in
       the honest direction - the waiting card's spec, steps and lane are intact, so a Retry that re-planned
       it would destroy finished work under the operator's normal gesture. `execution-reseed-not-planning-
       stranded.test.ts` drives the same two writers for real instead of hand-building this row. */
    const executionReseedQueued = strandedTask({ error: null, recoveryDisposition: "escalated-execution-reseed", recoveryRetryCount: null, nextRecoveryAt: null });
    expect(classify(executionReseedQueued))
      .toEqual({ kind: "not-planning-stranded", reason: "no-planning-exhaustion-evidence" });
    // F3 - the same row authored by the PLANNING lane - must stay admitted or the fix is a regression.
    expect(classify(strandedTask({ error: null, recoveryDisposition: "escalated-reseed" })))
      .toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
  });

  it("never treats `planning` as stranded — that is the live planner claim", () => {
    expect(classify(strandedTask({ status: "planning" } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "status-owned-by-another-lane" });
  });

  it("refuses statuses that belong to a terminal or awaiting-human lane", () => {
    for (const status of ["done", "merged", "awaiting-approval", "reviewing", null] as const) {
      expect(classify(strandedTask({ status } as Partial<Task>)), String(status))
        .toEqual({ kind: "not-planning-stranded", reason: "status-owned-by-another-lane" });
    }
  });

  it("refuses the same sentence carried by a card outside its planning column (`not-planning-column`)", () => {
    /* WIP/review own their recovery, and the dashboard's destructive branch must stay the only answer
       for a card that legitimately sits past planning. */
    expect(classify(strandedTask({ column: "in-progress" } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "not-planning-column" });
    expect(classify(strandedTask({ column: "in-review" } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "not-planning-column" });
    expect(classify(strandedTask({ column: "done" } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "not-planning-column" });
    /* `triage` carries the intake trait but the coding workflow places no planning node there — the
       trait alone must not be enough, or this class would claim cards that never planned there. */
    expect(classify(strandedTask({ column: "triage", status: "needs-replan" } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "not-planning-column" });
  });

  it("refuses an operator or engine hold (`operator-held`), whatever the pause spelling", () => {
    expect(classify(strandedTask({}, { userPaused: true } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "operator-held" });
    expect(classify(strandedTask({}, { paused: true, pausedReason: "duplicate-decision-required" } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "operator-held" });
  });

  it("refuses while a scheduled recovery owns the next attempt (`recovery-scheduled`)", () => {
    const now = Date.parse("2026-11-10T00:00:00.000Z");
    expect(classify(strandedTask({}, { nextRecoveryAt: "2026-11-10T00:10:00.000Z" } as Partial<Task>), CODING_IR, now))
      .toEqual({ kind: "not-planning-stranded", reason: "recovery-scheduled" });
    /* A PAST window is not an owner — refusing on it is how a card strands again after the timer fired. */
    expect(classify(strandedTask({}, { nextRecoveryAt: "2026-11-09T23:50:00.000Z" } as Partial<Task>), CODING_IR, now))
      .toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
  });

  it("refuses an IR that cannot answer the placement question (`no-column-model`)", () => {
    expect(classify(strandedTask(), { version: "v1", nodes: [] } as unknown as WorkflowIr))
      .toEqual({ kind: "not-planning-stranded", reason: "no-column-model" });
    expect(classifyPlanningStrandedRetry({ task: strandedTask(), ir: undefined }))
      .toEqual({ kind: "not-planning-stranded", reason: "no-column-model" });
  });

  it("refuses a card standing in a column the workflow does not declare (`unknown-column`)", () => {
    expect(classify(strandedTask({ column: "recycling-bin" } as Partial<Task>)))
      .toEqual({ kind: "not-planning-stranded", reason: "unknown-column" });
  });
});

describe("buildPlanningStrandedRetryPatch", () => {
  it("is the non-destructive re-arm and names nothing outside its six keys", () => {
    const patch = buildPlanningStrandedRetryPatch({ column: "todo", status: "queued" });
    expect(Object.keys(patch).sort()).toEqual([
      "error",
      "nextRecoveryAt",
      "planningFailure",
      "recoveryDisposition",
      "recoveryRetryCount",
      "status",
    ]);
    expect(patch.status).toBe("needs-replan");
    expect(patch.error).toBeNull();
    expect(patch.recoveryDisposition).toBeNull();
  });

  it("names none of the fields whose preservation is the point of the class", () => {
    /* A spec/lane/worktree key appearing here would make the retry destructive no matter what the
       surface does, and on the board that is exactly what the accepted shape used to be. */
    const forbidden = [
      "column", "steps", "currentStep", "promptContent", "worktree", "branch", "branchWriteOrigin",
      "baseBranch", "baseCommitSha", "sessionFile", "blockedBy", "overlapBlockedBy", "mergeRetries",
      "approvedPlanFingerprint", "workflowStepResults", "title", "description",
    ];
    const keys = Object.keys(buildPlanningStrandedRetryPatch({ column: "todo", status: "queued" }));
    for (const field of forbidden) {
      expect(keys, `patch must not name ${field}`).not.toContain(field);
    }
  });

  it("writes needs-replan rather than null, because that is what makes triage re-admit the card", () => {
    /* `needs-replan` is in AWAITING_PLANNING_STATUSES and is what triage's todo rediscovery consumes; a
       null status names no owner and is how the card became a dead end in the first place. */
    expect(buildPlanningStrandedRetryPatch({ column: "todo", status: "queued" }).status).toBe("needs-replan");
  });
});

/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
The 136 cards this task was filed from are a DIFFERENT row from every fixture above: `status: null` in the
planning lane, with the graph continuation — not the planning run — the thing that stopped moving. Before
this leg all four surfaces refused them with `status-owned-by-another-lane`, so `fn task retry` answered
"is not in a retryable state (status: none)" while the board's answer for the same card was a
spec-destroying restart.

The weight of these cases sits on the REFUSALS. `status: null` in a planning lane is what a perfectly
healthy newly-triaged card looks like, so an admission leg that read the STATUS would hand every healthy
card on the board to a re-plan. The episode the owning pass writes is the only thing separating the two.
*/
describe("classifyPlanningStrandedRetry — the unclaimed-graph-work admission (RUFU-1050)", () => {
  const EPISODE = {
    code: "due-unclaimed",
    firstAt: "2026-11-17T01:05:00.000Z",
    signature: "unclaimed-graph-work|due-unclaimed|WI-1|runnable|plan-review",
    redriveCount: 3,
  };

  function unclaimedTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "RUFU-1050",
      column: "todo",
      status: null,
      error: null,
      steps: [],
      ...overrides,
    } as unknown as Task;
  }

  const withEpisode = (episode: unknown) => ({ sourceMetadata: { unclaimedGraphWork: episode } });

  it("admits a status-null planning-lane card the owning pass measured as unclaimed, and names that evidence", () => {
    // `via` is what lets a surface narrate the truth: these cards' planning run COMPLETED, so a History line
    // saying "planning run exhausted" would record a failure that never happened.
    expect(classify(unclaimedTask(withEpisode(EPISODE) as Partial<Task>)))
      .toEqual({ kind: "planning-stranded", via: "unclaimed-graph-work-episode" });
  });

  it("names exhaustion evidence for the RUFU-575 shapes, so the two admissions never share a sentence", () => {
    expect(classify(strandedTask())).toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
    expect(describePlanningStrandedRetryAdmission("unclaimed-graph-work-episode", "todo"))
      .toBe("graph work waiting on planning in todo was claimed by no consumer");
    expect(describePlanningStrandedRetryAdmission("planning-exhaustion-evidence", "todo"))
      .toBe("planning run exhausted in todo");
  });

  it("refuses a status-null card with NO episode — a healthy waiting card is not this class", () => {
    // The case that protects the board: without it, `fn task retry` re-plans every fresh card.
    expect(classify(unclaimedTask())).toEqual({
      kind: "not-planning-stranded",
      reason: "status-owned-by-another-lane",
    });
  });

  it("refuses an episode-shaped marker that names no code", () => {
    // A register without its closed-set code is not a measurement, so it is not evidence either.
    for (const value of [{}, null, "", 3, { firstAt: "2026-11-17T01:05:00.000Z" }]) {
      expect(classify(unclaimedTask(withEpisode(value) as Partial<Task>)), `junk ${JSON.stringify(value)}`).toEqual({
        kind: "not-planning-stranded",
        reason: "status-owned-by-another-lane",
      });
    }
  });

  it("still refuses the unclaimed shape when an operator holds it or a retry is already scheduled", () => {
    // The new leg joins the class; it does not outrank the legs that protect a human decision or a queued run.
    expect(classify(unclaimedTask({ ...withEpisode(EPISODE), userPaused: true } as Partial<Task> as Task)))
      .toEqual({ kind: "not-planning-stranded", reason: "operator-held" });
    expect(classify(unclaimedTask({
      ...withEpisode(EPISODE),
      nextRecoveryAt: new Date(Date.now() + 600_000).toISOString(),
    } as Partial<Task> as Task))).toEqual({ kind: "not-planning-stranded", reason: "recovery-scheduled" });
  });

  it("refuses the unclaimed shape outside a planning lane, whatever the episode claims", () => {
    // Lane placement is checked before the episode is consulted; a WIP or review card owns its own recovery.
    for (const column of ["in-progress", "in-review", "done"]) {
      expect(classify(unclaimedTask({ ...withEpisode(EPISODE), column } as Partial<Task> as Task)), column).toEqual({
        kind: "not-planning-stranded",
        reason: "not-planning-column",
      });
    }
  });

  it("re-arms it with the same non-destructive patch, and Retry clears the register the pass bounds itself by", () => {
    /* One classification, one patch: the four surfaces must not fork behaviour by sub-shape. The episode
       clear lives in the shared manual-retry patch every surface already spreads — a Retry that left the
       register behind would be refused again by the pass that keeps measuring the row (RUFU-395). */
    expect(buildPlanningStrandedRetryPatch({ column: "todo", status: null }).status).toBe("needs-replan");
    const reset = buildManualRetryResetPatch() as { sourceMetadataPatch?: Record<string, unknown> | null };
    expect(Object.keys(reset.sourceMetadataPatch ?? {})).toContain(UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY);
    expect(reset.sourceMetadataPatch?.[UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY]).toBeNull();
  });
});

/*
FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255, measured on RUFU-1253):
RUFU-1253 sat in `todo` since 14:25:33 with its `plan` continuation row `state='failed'` and
`last_error='planning-session-ended-before-completion'` while its task row read `status: NULL`,
`error: NULL`. `fn task retry RUFU-1253` answered "is not in a retryable state (status: none)" and no
sweep had a claimant; 41 cards in that project (129 board-wide, oldest 2026-09-29) were in the shape.

The weight of these cases sits where RUFU-1050 put it: on the REFUSALS. A dead row is a fact about a
continuation, but `status: null` in a planning lane is ALSO what a healthy freshly-triaged card looks
like, so the leg admits only the CONJUNCTION of the two, and every clause of the row proof (`kind`,
planning-node id, `state`, both lease columns, the exact `lastError`) has its own case below.
*/
describe("classifyPlanningStrandedRetry — the dead-plan-continuation admission (RUFU-1255)", () => {
  /** The verbatim residue triage's planning `finally` writes on the continuation row. */
  const DEAD_ERROR = PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER;

  /** The reported card: planning lane, status NULL, error NULL, empty steps, no episode. */
  function deadPlanTask(row: Record<string, unknown> = {}): Task {
    return {
      id: "RUFU-1253",
      column: "todo",
      status: null,
      error: null,
      steps: [],
      ...row,
    } as unknown as Task;
  }

  function deadRow(overrides: Partial<PlanningStrandedRetryContinuation> = {}): PlanningStrandedRetryContinuation {
    return {
      kind: "task",
      nodeId: "plan",
      state: "failed",
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: DEAD_ERROR,
      ...overrides,
    };
  }

  function classifyWithFeed(task: Task, rows: PlanningStrandedRetryContinuation[] | undefined) {
    return classifyPlanningStrandedRetry({ task, ir: CODING_IR, planContinuations: rows });
  }

  it("admits the reported card on the dead row alone and names the new evidence", () => {
    // AC1's classification half: this verdict is what turns every surface's "not in a retryable state"
    // into the re-arm. `steps: []` is the reported state, so it must not cost admission — 55 of the 129
    // cards carry no step results at all and no clause may invent one.
    expect(classifyWithFeed(deadPlanTask(), [deadRow()]))
      .toEqual({ kind: "planning-stranded", via: "dead-plan-continuation" });
  });

  it("admits whatever the planning node is named, from the SHARED planning-node set, not a prefix", () => {
    for (const nodeId of ["plan", "planning", "plan-review", "plan-replan", "plan-review-step"]) {
      expect(classifyWithFeed(deadPlanTask(), [deadRow({ nodeId })]), nodeId)
        .toEqual({ kind: "planning-stranded", via: "dead-plan-continuation" });
    }
    // A node id that merely starts with "plan" is NOT planning (greptile #2621's destructive prefix).
    expect(classifyWithFeed(deadPlanTask(), [deadRow({ nodeId: "plan-execute" })]))
      .toEqual({ kind: "not-planning-stranded", reason: "no-dead-plan-continuation-evidence" });
  });

  it("refuses every clause of the liveness proof that is not the durable dead triple", () => {
    /* Fail-closed against a genuinely live session (RUFU-299 / RUFU-470): the row's own lease columns are
       the proof, because `fn task retry` is another process and cannot read the liveness registry. */
    const refused: Array<[string, PlanningStrandedRetryContinuation]> = [
      ["leaseOwner set", deadRow({ leaseOwner: "planner:run-1" })],
      ["leaseExpiresAt set", deadRow({ leaseExpiresAt: "2026-12-03T13:00:00.000Z" })],
      ["state running", deadRow({ state: "running" })],
      ["state succeeded", deadRow({ state: "succeeded" })],
      ["kind node", deadRow({ kind: "node" })],
      ["lastError null", deadRow({ lastError: null })],
      ["lastError another sentence", deadRow({ lastError: "stuck-agent-session-killed" })],
      ["lastError a substring only", deadRow({ lastError: `earlier, ${DEAD_ERROR} once appeared` })],
      ["nodeId outside planning", deadRow({ nodeId: "code-review" })],
    ];
    for (const [label, row] of refused) {
      expect(classifyWithFeed(deadPlanTask(), [row]), label)
        .toEqual({ kind: "not-planning-stranded", reason: "no-dead-plan-continuation-evidence" });
      expect(hasDeadPlanningContinuation([row]), label).toBe(false);
    }
    expect(hasDeadPlanningContinuation([deadRow()])).toBe(true);
    expect(hasDeadPlanningContinuation([])).toBe(false);
    expect(hasDeadPlanningContinuation(undefined)).toBe(false);
  });

  it("refuses the dead row beside any status that names a lane — the capacity-wait P0 guard", () => {
    /* Admitting NULL inside `statusIsStrandedPlanningStatus` is the forbidden solution: it would make
       every unplanned card retryable. The conjunction lives in the classifier, so the same dead row
       beside a scheduler or planner status must keep a refusal that is NOT an admission. */
    for (const status of ["planning", "in-progress", "done", "awaiting-approval"]) {
      expect(classifyWithFeed(deadPlanTask({ status }), [deadRow()]), status)
        .toEqual({ kind: "not-planning-stranded", reason: "status-owned-by-another-lane" });
    }
    /* `queued` and `needs-replan` are the STRANDED statuses, so they pass the status leg and the evidence
       leg answers. With a feed measured the refusal names the family that was measured — it must not
       borrow `no-planning-exhaustion-evidence`, or the new class would hide inside the old literal — and
       a `queued` capacity-waiting card with no row evidence at all keeps its unrenamed literal. */
    for (const status of ["queued", "needs-replan"]) {
      expect(classifyWithFeed(deadPlanTask({ status }), [deadRow()]), status)
        .toEqual({ kind: "not-planning-stranded", reason: "no-dead-plan-continuation-evidence" });
    }
    expect(classifyWithFeed(deadPlanTask({ status: "queued" }), []))
      .toEqual({ kind: "not-planning-stranded", reason: "no-dead-plan-continuation-evidence" });
    expect(classifyPlanningStrandedRetry({ task: strandedTask({ status: "queued", error: null }), ir: CODING_IR }))
      .toEqual({ kind: "not-planning-stranded", reason: "no-planning-exhaustion-evidence" });
  });

  it("still refuses a fresh unplanned card that has no dead row — the board-protection case", () => {
    // `status: null` + planning lane + NO qualifying row is a healthy card. Retry must not re-plan it.
    expect(classifyWithFeed(deadPlanTask(), []))
      .toEqual({ kind: "not-planning-stranded", reason: "no-dead-plan-continuation-evidence" });
    // An unmeasured feed keeps the pre-RUFU-1255 refusal byte-for-byte.
    expect(classify(deadPlanTask()))
      .toEqual({ kind: "not-planning-stranded", reason: "status-owned-by-another-lane" });
  });

  it("keeps the pause and scheduled-recovery refusals above the new proof", () => {
    expect(classifyWithFeed(deadPlanTask({ userPaused: true }), [deadRow()]))
      .toEqual({ kind: "not-planning-stranded", reason: "operator-held" });
    expect(classifyWithFeed(deadPlanTask({ paused: true }), [deadRow()]))
      .toEqual({ kind: "not-planning-stranded", reason: "operator-held" });
    expect(classifyPlanningStrandedRetry({
      task: deadPlanTask({ nextRecoveryAt: "2026-12-03T12:30:00.000Z" }),
      ir: CODING_IR,
      now: Date.parse("2026-12-03T12:00:00.000Z"),
      planContinuations: [deadRow()],
    })).toEqual({ kind: "not-planning-stranded", reason: "recovery-scheduled" });
  });

  it("refuses the dead row outside a planning lane, wherever the row claims to be", () => {
    for (const column of ["in-progress", "in-review", "done"]) {
      expect(classifyWithFeed(deadPlanTask({ column }), [deadRow()]), column)
        .toEqual({ kind: "not-planning-stranded", reason: "not-planning-column" });
    }
  });

  it("names a measured negative apart from an unmeasured feed, byte for byte on the old literal", () => {
    // Three facts, three answers: not measured, measured-and-nothing-qualified, measured-and-qualified.
    expect(classifyPlanningStrandedRetry({
      task: strandedTask({ error: null }), ir: CODING_IR,
    })).toEqual({ kind: "not-planning-stranded", reason: "no-planning-exhaustion-evidence" });
    expect(classifyPlanningStrandedRetry({
      task: strandedTask({ error: null }), ir: CODING_IR, planContinuations: null,
    })).toEqual({ kind: "not-planning-stranded", reason: "no-planning-exhaustion-evidence" });
    expect(classifyWithFeed(deadPlanTask(), []))
      .toEqual({ kind: "not-planning-stranded", reason: "no-dead-plan-continuation-evidence" });
    expect(classifyWithFeed(deadPlanTask(), [deadRow()]).kind).toBe("planning-stranded");
  });

  it("keeps the older evidence's precedence, so the RUFU-575 and RUFU-1050 pins stay byte-identical", () => {
    // Exhaustion evidence still answers `via` first even when a dead row rides along.
    expect(classifyWithFeed(strandedTask(), [deadRow()]))
      .toEqual({ kind: "planning-stranded", via: "planning-exhaustion-evidence" });
    // An episode answers second: the RUFU-1050 card whose status is NULL is admitted through ITS door.
    expect(classifyPlanningStrandedRetry({
      task: unclaimedTaskWithEpisode(), ir: CODING_IR, planContinuations: [deadRow()],
    })).toEqual({ kind: "planning-stranded", via: "unclaimed-graph-work-episode" });
  });

  it("re-arms the new class with the SAME six-key patch and no destructive key", () => {
    const patch = buildPlanningStrandedRetryPatch({ column: "todo", status: null });
    expect(Object.keys(patch).sort()).toEqual([
      "error", "nextRecoveryAt", "planningFailure", "recoveryDisposition", "recoveryRetryCount", "status",
    ]);
    expect(patch.status).toBe("needs-replan");
  });

  it("narrates the new class as an ended session and never as an exhaustion", () => {
    const clause = describePlanningStrandedRetryAdmission("dead-plan-continuation", "todo");
    expect(clause).toBe("planning session ended before the plan completed in todo");
    expect(clause.toLowerCase()).not.toContain("exhausted");
    // The older two sentences are unchanged, byte for byte.
    expect(describePlanningStrandedRetryAdmission("planning-exhaustion-evidence", "todo"))
      .toBe("planning run exhausted in todo");
    expect(describePlanningStrandedRetryAdmission("unclaimed-graph-work-episode", "todo"))
      .toBe("graph work waiting on planning in todo was claimed by no consumer");
  });

  it("cannot be steered by spec content — the new input sees rows, never the spec body", () => {
    /* Extends the module's load-bearing pin to the RUFU-1255 input: the verdict over the dead-row feed
       must be identical for a real plan, no file at all, and a seed-only body. */
    const verdicts = [REAL_PLAN_BODY, undefined, SEED_ONLY_BODY].map((body) => JSON.stringify(
      classifyWithFeed(deadPlanTask({ promptContent: body }), [deadRow()]),
    ));
    expect(new Set(verdicts).size).toBe(1);
    expect(JSON.parse(verdicts[0])).toEqual({ kind: "planning-stranded", via: "dead-plan-continuation" });

    const refused = [REAL_PLAN_BODY, undefined, SEED_ONLY_BODY].map((body) => JSON.stringify(
      classifyWithFeed(deadPlanTask({ promptContent: body }), []),
    ));
    expect(new Set(refused).size).toBe(1);
    expect(JSON.parse(refused[0])).toEqual({
      kind: "not-planning-stranded",
      reason: "no-dead-plan-continuation-evidence",
    });
  });

  it("keeps the work-item marker OUT of the task.error marker families the wedge reads", () => {
    /* The two-table confusion this card removes: `last_error` lives on workflow_work_items, `error` on
       tasks. Registering the work-item sentence in the task.error families would (a) never match anything
       and (b) silently widen the wedge's visibility predicate, alerting on a card whose Retry now works. */
    expect(PLANNING_EXHAUSTION_ERROR_MARKERS).not.toContain(DEAD_ERROR);
    expect(PLANNING_SPEC_TIMEOUT_ERROR_MARKERS).not.toContain(DEAD_ERROR);
    expect(PLANNING_AUTHORING_EXHAUSTION_ERROR_MARKERS).not.toContain(DEAD_ERROR);
    expect(taskCarriesPlanningExhaustionEvidence({ error: DEAD_ERROR, recoveryDisposition: null })).toBe(false);
    expect(taskCarriesPlanningSpecTimeoutEvidence({ error: DEAD_ERROR, recoveryDisposition: null })).toBe(false);
    // And a task.error carrying the sentence with no row proof must not admit on its own.
    expect(classifyWithFeed(deadPlanTask({ error: DEAD_ERROR }), []))
      .toEqual({ kind: "not-planning-stranded", reason: "no-dead-plan-continuation-evidence" });
  });
});

/*
FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255):
The READ that feeds the proof is duck-typed, and RUFU-1232's landed lesson is that a duck-typed read
nobody spies on is an unwired feature that LOOKS wired: a feed that is never actually fetched leaves every
surface test green while `fn task retry` keeps refusing the card. So the first case below asserts the CALL
happened with the filter the proof needs, not merely a return shape.

The rest of the block protects the one distinction the classifier cannot recover downstream: `undefined`
("the feed was not measured") versus `[]` ("the feed was measured and nothing qualified"). A reader that
turned its own failure into `[]` would make a store under repair report a measured negative, and the refusal
would name a proof family nobody actually consulted.
*/
describe("readTaskPlanningContinuations — the feed the dead-plan proof is measured from", () => {
  /** The verbatim dead residue, in the shape a store row arrives in. */
  const DEAD_ROW: PlanningStrandedRetryContinuation = {
    kind: "task",
    nodeId: "plan",
    state: "failed",
    leaseOwner: null,
    leaseExpiresAt: null,
    lastError: PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER,
  };

  function storeWith(reader: unknown): PlanningContinuationReadStore {
    return { listWorkflowWorkItemsForTask: reader } as unknown as PlanningContinuationReadStore;
  }

  it("reads THIS card's task continuations with the kinds filter the proof requires", async () => {
    const calls: Array<{ taskId: string; opts?: unknown }> = [];
    const store = storeWith(async (taskId: string, opts?: unknown) => {
      calls.push({ taskId, opts });
      return [DEAD_ROW];
    });

    const rows = await readTaskPlanningContinuations(store, "RUFU-1253");

    expect(rows).toEqual([DEAD_ROW]);
    // RUFU-1232's proof: the read really happened, on this card, with this filter.
    expect(calls).toEqual([{ taskId: "RUFU-1253", opts: { kinds: ["task"] } }]);
    // The `kind: "task"` filter is part of the proof, not an optimization: a `kind: "node"` ledger row can
    // carry a matching nodeId/state/lastError after a graph-node failure, and the predicate refuses it.
    expect(calls[0]?.opts).toEqual({ kinds: ["task"] });
  });

  it("reports an unreadable feed as NOT MEASURED, never as an empty feed", async () => {
    // No reader at all — a store fake that never declared the method, and a missing store.
    expect(await readTaskPlanningContinuations({}, "X-1")).toBeUndefined();
    expect(await readTaskPlanningContinuations(null, "X-1")).toBeUndefined();
    expect(await readTaskPlanningContinuations(undefined, "X-1")).toBeUndefined();
    // A reader that rejects (a store under repair) or throws before any promise exists.
    expect(await readTaskPlanningContinuations(storeWith(async () => {
      throw new Error("connection reset by peer");
    }), "X-1")).toBeUndefined();
    expect(await readTaskPlanningContinuations(storeWith(() => {
      throw new Error("not a promise");
    }), "X-1")).toBeUndefined();
    // A reader that answers with something that is not a row list.
    expect(await readTaskPlanningContinuations(storeWith(async () => ({ bad: true })), "X-1")).toBeUndefined();
  });

  it("passes an empty read through as a measured negative the classifier names apart", async () => {
    const rows = await readTaskPlanningContinuations(storeWith(async () => []), "X-1");
    expect(rows).toEqual([]);

    // Downstream consequence the two literals exist for: a measured empty feed is refused by name, while
    // the unreadable feed above keeps the pre-RUFU-1255 refusal byte-for-byte.
    const card = { id: "X-1", column: "todo", status: null, error: null, steps: [] } as unknown as Task;
    expect(classifyPlanningStrandedRetry({ task: card, ir: CODING_IR, planContinuations: rows }))
      .toEqual({ kind: "not-planning-stranded", reason: "no-dead-plan-continuation-evidence" });
    expect(classifyPlanningStrandedRetry({ task: card, ir: CODING_IR, planContinuations: undefined }))
      .toEqual({ kind: "not-planning-stranded", reason: "status-owned-by-another-lane" });
  });

  it("keeps a real store's full row shape usable by the proof without a cast at the surface", async () => {
    /* The store returns full `WorkflowWorkItem` rows, not the narrow structural type. Extra columns must
       not disturb the proof — the classifier reads six fields and ignores the rest, which is what lets a
       surface pass `listWorkflowWorkItemsForTask`'s own output straight through. */
    const fullRow = {
      id: "WI-1", runId: "RUN-1", taskId: "RUFU-1253", nodeId: "plan", kind: "task", state: "failed",
      attempt: 3, retryAfter: null, deferredSince: null, leaseOwner: null, leaseExpiresAt: null,
      lastError: PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER, blockedReason: null,
      stableWorkflowRunId: null, continuationSequence: null, waitReason: null, sourceColumn: "todo",
      targetColumn: null, irHash: null, principalAgentId: null, workflowRole: "triage",
      authorityKind: "role-pool", nodeInstanceId: null,
      createdAt: "2026-12-03T14:25:33.000Z", updatedAt: "2026-12-03T14:31:02.000Z",
    };
    const rows = await readTaskPlanningContinuations(storeWith(async () => [fullRow]), "RUFU-1253");
    expect(classifyPlanningStrandedRetry({
      task: { id: "RUFU-1253", column: "todo", status: null, error: null, steps: [] } as unknown as Task,
      ir: CODING_IR,
      planContinuations: rows,
    })).toEqual({ kind: "planning-stranded", via: "dead-plan-continuation" });
  });
});

function unclaimedTaskWithEpisode(): Task {
  return {
    id: "RUFU-1050",
    column: "todo",
    status: null,
    error: null,
    steps: [],
    sourceMetadata: {
      unclaimedGraphWork: {
        code: "due-unclaimed",
        firstAt: "2026-12-03T12:00:00.000Z",
        signature: "unclaimed-graph-work|due-unclaimed|WI-1|runnable|plan-review",
        redriveCount: 1,
      },
    },
  } as unknown as Task;
}
