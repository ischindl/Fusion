/*
FNXC:PostMergeRecovery 2026-11-29-03:53 (RUFU-610):
Production 2026-10-09: 12 landed cards each accumulated 10-12 `workflow_work_items` rows on
`node_id='post-merge-verification'` with `state='failed'`, `attempt=0`,
`last_error='workflow-continuation-failed'`, roughly one per 75 minutes, forever. They never parked and never
notified because the re-seed clamp counted only durable task-log markers, and the rejected-evidence arm was
explicitly exempt from that clamp.

Two things had to be measured before a charge could be named, and both are what this file pins.

(1) The `attempt` column is NOT the mechanism. `countReseedAttempts` counts durable log lines and the seed
    writes no `attempt`, so `attempt=0` is the shape of EVERY closed continuation of this node, dead or
    reporting. Step 0 of this card re-disproved the reported mechanism on tip 1b2c4f07b6.

(2) A `failed` continuation row is NOT proof a dispatch died. A required post-merge REVISE closes the identical
    row (workflow-graph-executor.ts maps it to outcome "failure"/value "REVISE", workflow-graph-task-runner.ts
    maps any non-success outcome to disposition "failed", closeContinuation writes
    `workflow-continuation-failed`). Reading the five cards still on this board: 205 seam dispatches, 200 of
    them followed by a real gate report. A state-keyed charge would have billed all 49 of RUFU-286's
    evidence-producing rechecks and stranded it at three.

So the charge is an UNREPORTED DISPATCH: a row this seam created, that died terminally, after which the gate
produced no report. The fixtures below are named for the class they represent, and the pair (a) doomed-clamps
against (b) reporting-never-charges is the acceptance artifact — a green suite without both halves proves
nothing.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowStepResult } from "@fusion/core";

import { SelfHealingManager } from "../self-healing.js";
import type { PostMergeGateReseedResult } from "../merge/post-merge-gate-reseed.js";

import {
  MAX_POST_MERGE_GATE_RESEED_ATTEMPTS,
  POST_MERGE_DISPATCH_DEATH_LAST_ERRORS,
  STALE_CONTINUATION_RECLAIM_LOG_MARKER,
  countUnreportedReseedDispatches,
  postMergeGateEvidenceInstantMs,
  postMergeGateReseedLogMarker,
  postMergeGateReseedRunIdPrefix,
  isTerminalPostMergeReseedRefusal,
  resumeMissingPostMergeGate,
} from "../merge/post-merge-gate-reseed.js";
import {
  isUnreachablePostMergeGateReason,
  notifyUnreachablePostMergeGate,
  unreachablePostMergeGateNoticeKey,
  unreachablePostMergeGateReason,
} from "../merge/auto-merge-finalization.js";

type GateWorkItem = Awaited<ReturnType<TaskStore["listWorkflowWorkItemsForTask"]>>[number];

const GATE_ID = "post-merge-verification";
const TASK_ID = "RUFU-610";

/** A frozen epoch base so every fixture's ordering is exact rather than "now minus something". */
const BASE_MS = Date.parse("2026-10-09T00:00:00.000Z");
const MINUTE_MS = 60_000;

function seamRunId(index: number): string {
  return `${postMergeGateReseedRunIdPrefix(TASK_ID, GATE_ID)}${index}`;
}

/*
The exact row shape production showed: `attempt: 0`, `state: "failed"`,
`lastError: "workflow-continuation-failed"`, run id inside the seam's own prefix, created after the gate's
last report. A charge that does NOT fire on this shape has not fixed the reported outcome.
*/
function doomedItem(overrides: Partial<GateWorkItem> & { index?: number } = {}): GateWorkItem {
  const { index = 0, ...rest } = overrides;
  return {
    id: `wi-${index}`,
    taskId: TASK_ID,
    nodeId: GATE_ID,
    kind: "task",
    state: "failed",
    attempt: 0,
    lastError: "workflow-continuation-failed",
    runId: seamRunId(index),
    createdAt: new Date(BASE_MS + index * MINUTE_MS).toISOString(),
    updatedAt: new Date(BASE_MS + index * MINUTE_MS).toISOString(),
    ...rest,
  } as unknown as GateWorkItem;
}

function doomedRows(count: number): GateWorkItem[] {
  return Array.from({ length: count }, (_, index) => doomedItem({ index }));
}

/** A gate row whose terminal report is OLDER than every seam row: the doomed shape. */
const FROZEN_EVIDENCE_MS = BASE_MS - MINUTE_MS;
const frozenGate = (): WorkflowStepResult => ({
  workflowStepId: GATE_ID,
  workflowStepName: "Post-merge verification",
  status: "failed",
  verdict: "REVISE",
  completedAt: new Date(FROZEN_EVIDENCE_MS).toISOString(),
});

/** A gate row whose terminal report is NEWER than every seam row: the reporting shape. */
const reportingGate = (): WorkflowStepResult => ({
  workflowStepId: GATE_ID,
  workflowStepName: "Post-merge verification",
  status: "failed",
  verdict: "REVISE",
  completedAt: new Date(BASE_MS + 100 * MINUTE_MS).toISOString(),
});

describe("postMergeGateReseedRunIdPrefix", () => {
  it("is the exact provenance the seed site writes, so admission and creation cannot drift by a string edit", () => {
    expect(postMergeGateReseedRunIdPrefix(TASK_ID, GATE_ID)).toBe(`${TASK_ID}:post-merge-gate-reseed:${GATE_ID}:`);
    // The seed appends its sequence suffix to this prefix; the classifier matches the prefix alone.
    expect(seamRunId(7)).toBe(`${TASK_ID}:post-merge-gate-reseed:${GATE_ID}:7`);
  });
});

describe("postMergeGateEvidenceInstantMs", () => {
  it("reads 0 for a gate with no row, which is honest for the missing arm", () => {
    expect(postMergeGateEvidenceInstantMs([], GATE_ID)).toBe(0);
    expect(postMergeGateEvidenceInstantMs(undefined, GATE_ID)).toBe(0);
    expect(postMergeGateEvidenceInstantMs([{ workflowStepId: "other", status: "failed" }], GATE_ID)).toBe(0);
  });

  it("takes a terminal completedAt", () => {
    expect(postMergeGateEvidenceInstantMs([frozenGate()], GATE_ID)).toBe(FROZEN_EVIDENCE_MS);
  });

  it("takes a pending row's startedAt, because a leased attempt is proof the gate is alive", () => {
    const startedAt = BASE_MS + 10 * MINUTE_MS;
    const pending: WorkflowStepResult = {
      workflowStepId: GATE_ID,
      workflowStepName: "Post-merge verification",
      status: "pending",
      startedAt: new Date(startedAt).toISOString(),
    };
    expect(postMergeGateEvidenceInstantMs([pending], GATE_ID)).toBe(startedAt);
  });

  it("takes the latest priorAttempts completedAt when it is newer than the current row", () => {
    const priorMs = BASE_MS + 50 * MINUTE_MS;
    const row: WorkflowStepResult = {
      ...frozenGate(),
      priorAttempts: [
        { workflowStepId: GATE_ID, workflowStepName: "x", status: "failed", completedAt: new Date(BASE_MS).toISOString() },
        { workflowStepId: GATE_ID, workflowStepName: "x", status: "failed", completedAt: new Date(priorMs).toISOString() },
      ],
    };
    expect(postMergeGateEvidenceInstantMs([row], GATE_ID)).toBe(priorMs);
  });

  it("is never driven below the highest report it can see, even with unparseable stamps mixed in", () => {
    const row = frozenGate();
    row.completedAt = "not-a-date";
    row.priorAttempts = [
      { workflowStepId: GATE_ID, workflowStepName: "x", status: "failed", completedAt: "also-not-a-date" },
      { workflowStepId: GATE_ID, workflowStepName: "x", status: "failed", completedAt: new Date(BASE_MS).toISOString() },
    ];
    expect(postMergeGateEvidenceInstantMs([row], GATE_ID)).toBe(BASE_MS);
  });
});

describe("countUnreportedReseedDispatches", () => {
  it("counts nothing when the gate holds no seam rows at all", () => {
    expect(countUnreportedReseedDispatches([], TASK_ID, GATE_ID, 0)).toBe(0);
  });

  /*
  Symptom Verification (a)'s pure half: N doomed rows against a frozen, older report charge as N. Against a
  report newer than every row they charge 0 — this is the F1/F2 guard in pure form.
  */
  it("charges N doomed rows against a report frozen before all of them", () => {
    for (const n of [1, 3, 10, 12]) {
      expect(countUnreportedReseedDispatches(doomedRows(n), TASK_ID, GATE_ID, FROZEN_EVIDENCE_MS)).toBe(n);
    }
  });

  it("charges nothing when the gate reported after every dispatch", () => {
    const reporting = postMergeGateEvidenceInstantMs([reportingGate()], GATE_ID);
    expect(countUnreportedReseedDispatches(doomedRows(10), TASK_ID, GATE_ID, reporting)).toBe(0);
  });

  it("self-clears: one report landing after the deaths retires the whole accumulated charge", () => {
    const rows = doomedRows(9);
    expect(countUnreportedReseedDispatches(rows, TASK_ID, GATE_ID, FROZEN_EVIDENCE_MS)).toBe(9);
    // A report newer than every row retires the whole charge: those rows were the dispatches that produced
    // it, and charging them would be charging an answer.
    expect(countUnreportedReseedDispatches(rows, TASK_ID, GATE_ID, BASE_MS + 30 * MINUTE_MS)).toBe(0);
    // A report that lands mid-run leaves only the later deaths chargeable, so the bound re-arms without
    // carrying stale debt from before the evidence arrived.
    expect(countUnreportedReseedDispatches(rows, TASK_ID, GATE_ID, BASE_MS + 5 * MINUTE_MS)).toBe(3);
  });

  it("charges only rows strictly after the evidence instant, never one created at it", () => {
    const at = BASE_MS;
    const row = doomedItem({ index: 0 });
    // createdAt === evidenceAtMs: that row's dispatch is the one that produced the report.
    expect(countUnreportedReseedDispatches([row], TASK_ID, GATE_ID, at)).toBe(0);
    expect(countUnreportedReseedDispatches([row], TASK_ID, GATE_ID, at - 1)).toBe(1);
  });

  it("charges neither an active row nor one that reached an answer", () => {
    for (const state of ["running", "runnable", "held", "retrying", "succeeded", "cancelled", "exhausted"]) {
      expect(countUnreportedReseedDispatches([doomedItem({ state: state as GateWorkItem["state"] })],
        TASK_ID, GATE_ID, FROZEN_EVIDENCE_MS), `state=${state}`).toBe(0);
    }
  });

  it("never charges a row whose lastError is null, outside the dispatch-death set, or a seam reclaim", () => {
    const excluded: Array<[string, Partial<GateWorkItem>]> = [
      ["null lastError", { lastError: null }],
      ["direct-principal close path", { lastError: "workflow-graph-node-failed" }],
      ["seam's own stale-running reclaim", { lastError: "stale-running-continuation-reclaimed" }],
      ["arbitrary prose", { lastError: "reviewer said no" }],
    ];
    for (const [label, patch] of excluded) {
      expect(countUnreportedReseedDispatches([doomedItem(patch)], TASK_ID, GATE_ID, FROZEN_EVIDENCE_MS), label)
        .toBe(0);
    }
    /*
    The names that DO charge are exported, so a future rename cannot silently empty the set.
    FNXC:ContinuationCloseCause 2026-12-07-19:10 (RUFU-1294):
    The census follows the new label: the set grew the cause-accurate graph-unresolved literal (a
    fallback close produced no reportable evidence, so it is a death), while the verdict-bearing refusal
    literal is deliberately NOT a member — a required REVISE now closes as
    `workflow-continuation-verdict-refusal` and can never charge this budget.
    */
    expect([...POST_MERGE_DISPATCH_DEATH_LAST_ERRORS].sort()).toEqual([
      "workflow-continuation-dispatch-failed",
      "workflow-continuation-failed",
      "workflow-continuation-graph-unresolved",
    ]);
    // The verdict-bearing refusal is evidence, never a death charge — asserted against the same literal.
    expect(POST_MERGE_DISPATCH_DEATH_LAST_ERRORS).not.toContain("workflow-continuation-verdict-refusal");
    for (const lastError of POST_MERGE_DISPATCH_DEATH_LAST_ERRORS) {
      expect(countUnreportedReseedDispatches([doomedItem({ lastError })], TASK_ID, GATE_ID, FROZEN_EVIDENCE_MS),
        lastError).toBe(1);
    }
  });

  it("never charges a dispatch another lane owns, matched by run-id family", () => {
    const foreign: Array<[string, string]> = [
      ["graph-derived family", `${TASK_ID}:builtin:coding:${GATE_ID}#instance-1`],
      ["stale-content reroute", "stale-content-review-reroute"],
      ["resume suffix", `${TASK_ID}:post-merge-gate-reseed:${GATE_ID}`],
      ["a sibling gate's seam row", `${postMergeGateReseedRunIdPrefix(TASK_ID, "other-gate")}3`],
      ["another task's seam row", `${postMergeGateReseedRunIdPrefix("OTHER-1", GATE_ID)}3`],
    ];
    for (const [label, runId] of foreign) {
      expect(countUnreportedReseedDispatches([doomedItem({ runId })], TASK_ID, GATE_ID, FROZEN_EVIDENCE_MS), label)
        .toBe(0);
    }
  });

  it("never charges a row for a different node on the same card, or a non-task kind", () => {
    expect(countUnreportedReseedDispatches([doomedItem({ nodeId: "code-review" })], TASK_ID, GATE_ID,
      FROZEN_EVIDENCE_MS)).toBe(0);
    expect(countUnreportedReseedDispatches([doomedItem({ kind: "agent" as GateWorkItem["kind"] })], TASK_ID,
      GATE_ID, FROZEN_EVIDENCE_MS)).toBe(0);
  });

  it("charges mixed populations by the doomed rows only", () => {
    const mixed = [
      doomedItem({ index: 0 }),
      doomedItem({ index: 1, state: "succeeded" as GateWorkItem["state"], lastError: null }),
      doomedItem({ index: 2, state: "running" as GateWorkItem["state"] }),
      doomedItem({ index: 3, lastError: "workflow-graph-node-failed" }),
      doomedItem({ index: 4 }),
    ];
    expect(countUnreportedReseedDispatches(mixed, TASK_ID, GATE_ID, FROZEN_EVIDENCE_MS)).toBe(2);
  });

  it("treats an unparseable createdAt as uncharged rather than inventing a charge", () => {
    expect(countUnreportedReseedDispatches([doomedItem({ createdAt: "garbage" })], TASK_ID, GATE_ID,
      FROZEN_EVIDENCE_MS)).toBe(0);
  });

  it("would not have charged RUFU-286's measured reporting tail", () => {
    /*
    Step 0's reading of the card's durable log window: 49 seam dispatches, each followed by a real gate
    report, the gate's completedAt advancing on the ~75-minute ladder cadence. Modelled as 49 doomed-shaped
    rows interleaved with 49 advancing reports — the last report is newer than the last row, so the charge is
    zero and the card keeps its rechecks. A state-keyed predicate would have answered 49 here and stranded a
    card that answered 49 times.
    */
    const rows = doomedRows(49);
    const lastReport = BASE_MS + 49 * 75 * MINUTE_MS;
    expect(countUnreportedReseedDispatches(rows, TASK_ID, GATE_ID, lastReport)).toBe(0);
  });
});

describe("the charge binds where the marker authority cannot", () => {
  it("exposes the clamp constant the charge is measured against", () => {
    // The clamp value itself is a non-goal to change; the test exists so a change is a decision, not drift.
    expect(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS).toBe(3);
  });
});

/* ==========================================================================*/
/* Seam-level contracts (Symptom Verification (a)-(g)).                       */
/* ==========================================================================*/

const ir = {
  version: "v2",
  id: "builtin:coding",
  name: "Coding",
  nodes: [
    { id: "merge-attempt", kind: "action", column: "in-review" },
    {
      id: GATE_ID,
      kind: "optional-group",
      // The node's OWN column is the post-merge lane, deliberately not the card's, so a lifecycle move
      // cannot pass these tests by accident.
      column: "done",
      config: {
        phase: "post-merge",
        defaultOn: true,
        template: { nodes: [{ id: "post-merge-check", kind: "prompt", config: { gateMode: "gate" } }] },
      },
    },
  ],
  edges: [],
  columns: [
    { id: "in-review", label: "In review", traits: [] },
    { id: "done", label: "Done", traits: ["complete"] },
  ],
} as never;

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    column: "in-review",
    title: "Landed, post-merge dispatches dying",
    description: "",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    enabledWorkflowSteps: [GATE_ID],
    workflowStepResults: [],
    mergeDetails: { mergeConfirmed: true },
    createdAt: new Date(BASE_MS).toISOString(),
    updatedAt: new Date(BASE_MS + 200 * MINUTE_MS).toISOString(),
    ...overrides,
  } as unknown as Task;
}

interface FakeOptions {
  /** The durable `workflow_work_items` population, mutable so a pass can be counted against it. */
  workItems?: GateWorkItem[];
  durableLog?: Array<{ action: string }>;
  accumulatesLog?: boolean;
  durableReadFails?: boolean;
  seedResult?: { seeded: boolean; reason?: string };
}

function fakeStore(options: FakeOptions = {}) {
  const calls = { seed: [] as Array<Record<string, unknown>>, logged: [] as string[], workItemReads: 0,
    transitions: [] as Array<{ id: string; state: string; patch: Record<string, unknown> }> };
  const store = {
    getSettings: async () => ({}),
    getTaskWorkflowSelection: () => ({ workflowId: "builtin:coding", stepIds: [] }),
    getTaskWorkflowSelectionAsync: async () => null,
    getWorkflowDefinition: async () => ({ ir }),
    listWorkflowWorkItemsForTask: async () => {
      calls.workItemReads += 1;
      return options.workItems ?? [];
    },
    seedWorkspaceCodeReviewContinuationIfIdle: async (input: Record<string, unknown>) => {
      calls.seed.push(input);
      return options.seedResult ?? { seeded: true };
    },
    logEntry: async (_id: string, action: string) => { calls.logged.push(action); },
    recordRunAuditEvent: async () => {},
    transitionWorkflowWorkItem: async (id: string, state: string, patch: Record<string, unknown>) => {
      calls.transitions.push({ id, state, patch });
      return {};
    },
    getTask: async () => {
      if (options.durableReadFails) throw new Error("durable read unavailable");
      if (options.accumulatesLog) return { log: calls.logged.map((action) => ({ action })) };
      return options.durableLog ? { log: options.durableLog } : null;
    },
  };
  return { store: store as unknown as TaskStore, calls };
}

/** The rejected-evidence arm: a gate that reported a rejection long enough ago that the ladder is due. */
function rejectedCard(completedAtMs: number): Task {
  return card({
    workflowStepResults: [{
      workflowStepId: GATE_ID,
      workflowStepName: "Post-merge verification",
      status: "failed",
      verdict: "REVISE",
      completedAt: new Date(completedAtMs).toISOString(),
    }],
  } as never);
}

const REJECTED_OPTS = { source: "self-healing" as const, contract: undefined };

describe("doomed-class dispatches are charged on the rejected-evidence arm", () => {
  /*
  Symptom Verification (a) — the exact production row shape. This fixture seeds another continuation BEFORE
  the fix, which is the bug: 10-12 rows per card, forever, no park, no notice.
  */
  it("refuses with rerun-budget-exhausted and performs zero seed calls at the bound", async () => {
    const { store, calls } = fakeStore({ workItems: doomedRows(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS) });

    const result = await resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), REJECTED_OPTS);

    expect(result.outcome).toBe("not-seeded");
    expect(result.reason).toBe("rerun-budget-exhausted");
    expect(result.priorAttemptCount).toBe(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS);
    expect(calls.seed).toHaveLength(0);
    expect(calls.logged).toHaveLength(0);
  });

  it("reports the charge it actually burned, not a seed count", async () => {
    const { store } = fakeStore({ workItems: doomedRows(12) });

    const result = await resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), REJECTED_OPTS);

    // The notice and the audit `attempt` field both read this number, so it must name the real debt.
    expect(result.priorAttemptCount).toBe(12);
  });

  it("clamps from a slimmed card projection exactly as from a hydrated one", async () => {
    // The rejection lanes hand `listTasks({ slim: true })` rows. The arm is admitted only from
    // `workflowStepResults`, so the projection that reaches the charge always carries the report it reads.
    const hydrated = rejectedCard(FROZEN_EVIDENCE_MS);
    const slim = { ...hydrated, log: [] } as Task;
    const { store, calls } = fakeStore({ workItems: doomedRows(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS) });

    for (const subject of [hydrated, slim]) {
      const result = await resumeMissingPostMergeGate(store, subject, REJECTED_OPTS);
      expect(result.reason).toBe("rerun-budget-exhausted");
    }
    expect(calls.seed).toHaveLength(0);
  });

  /*
  Symptom Verification (e): one authority, both arms. The MISSING arm has no gate row at all, so its evidence
  instant is 0 and every seam-created death after epoch charges. Its marker authority is unchanged; the row
  authority simply joins it.
  */
  it("clamps the missing arm from the same doomed rows, with no markers present", async () => {
    const { store, calls } = fakeStore({ workItems: doomedRows(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS) });

    const result = await resumeMissingPostMergeGate(store, card(), REJECTED_OPTS);

    expect(result.reason).toBe("rerun-budget-exhausted");
    expect(calls.seed).toHaveLength(0);
  });
});

describe("reporting-class dispatches are never charged", () => {
  /*
  Symptom Verification (b), the F1/F2 guard: the identical row population, but the gate's report is NEWER
  than every row. Charging these would strand late hosted-CI evidence, the harm this clamp exists to
  prevent rather than cause.
  */
  it("seeds at the bound and keeps seeding at ten when the gate reported after every dispatch", async () => {
    const rows = doomedRows(10);
    const { store, calls } = fakeStore({ workItems: rows });
    const fresh = BASE_MS + 100 * MINUTE_MS; // newer than every row (rows span BASE_MS .. BASE_MS+9min)

    const result = await resumeMissingPostMergeGate(store, rejectedCard(fresh), REJECTED_OPTS);

    expect(result.outcome).toBe("seeded");
    expect(result.priorAttemptCount).toBe(0);
    expect(calls.seed).toHaveLength(1);
  });

  it("keeps seeding pass after pass while each recheck reports, at ten rechecks and beyond", async () => {
    // Each pass's seed closes as a doomed row AND the gate rolls its completedAt forward. The second half
    // is what the charge reads, so a card that keeps answering never accumulates debt.
    const rows: GateWorkItem[] = [];
    let reportMs = FROZEN_EVIDENCE_MS;
    for (let pass = 0; pass < 10; pass += 1) {
      rows.push(doomedItem({ index: pass }));
      reportMs = BASE_MS + (pass + 1) * 20 * MINUTE_MS;
      const { store, calls } = fakeStore({ workItems: [...rows] });

      const result = await resumeMissingPostMergeGate(store, rejectedCard(reportMs), REJECTED_OPTS);

      expect(result.outcome, `pass ${pass}`).toBe("seeded");
      expect(calls.seed, `pass ${pass}`).toHaveLength(1);
    }
  });

  /*
  Symptom Verification (c): an uncharged row mixed into the doomed fixture changes nothing — neither an
  in-flight reviewer nor a row that reached an answer is evidence of a burned dispatch.
  */
  it("leaves the charge alone when an active or succeeded row is mixed into the doomed fixture", async () => {
    for (const state of ["running", "succeeded"] as const) {
      const rows = [
        ...doomedRows(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS),
        doomedItem({ index: 9, state, lastError: state === "succeeded" ? null : "workflow-continuation-failed" }),
      ];
      const { store, calls } = fakeStore({ workItems: rows });

      const result = await resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), REJECTED_OPTS);

      expect(result.reason, state).toBe("rerun-budget-exhausted");
      expect(calls.seed, state).toHaveLength(0);
    }
  });

  /*
  Symptom Verification (d): each of the four uncharged shapes, substituted for one doomed row, drops the
  charge below the bound and the card keeps its dispatch.
  */
  it("charges none of: null lastError, the direct-principal family, a seam reclaim, or a foreign run id", async () => {
    const variants: Array<[string, Partial<GateWorkItem>]> = [
      ["null lastError", { lastError: null }],
      ["direct-principal close", { lastError: "workflow-graph-node-failed" }],
      ["seam stale-running reclaim", { lastError: "stale-running-continuation-reclaimed" }],
      ["foreign run-id family", { runId: `${TASK_ID}:builtin:coding:${GATE_ID}#instance-2` }],
    ];
    for (const [label, patch] of variants) {
      // Three doomed rows with ONE of them replaced by the uncharged shape => charge 2, under the bound.
      const rows = doomedRows(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS).map((row, i) =>
        i === 0 ? doomedItem({ ...patch, index: 0 }) : row);
      const { store, calls } = fakeStore({ workItems: rows });

      const result = await resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), REJECTED_OPTS);

      expect(result.outcome, label).toBe("seeded");
      expect(result.priorAttemptCount, label).toBe(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS - 1);
      expect(calls.seed, label).toHaveLength(1);
    }
  });
});

describe("admission and creation share one work-item authority", () => {
  /* Symptom Verification (g): exactly one listWorkflowWorkItemsForTask read per seeded pass. */
  it("reads the population once per pass and feeds both the clamp and the seed site", async () => {
    const { store, calls } = fakeStore({ workItems: [doomedItem({ index: 0 })] });

    const result = await resumeMissingPostMergeGate(store, card(), REJECTED_OPTS);

    expect(result.outcome).toBe("seeded");
    expect(calls.workItemReads).toBe(1);
    // The seed's own provenance suffix is the population size it was decided on, so the two cannot drift.
    expect(calls.seed[0]!.runId).toBe(`${postMergeGateReseedRunIdPrefix(TASK_ID, GATE_ID)}1`);
    expect(calls.seed[0]!.continuationSequence).toBe(1);
  });

  it("keeps an unreadable durable budget refusing with no mutation", async () => {
    const { store, calls } = fakeStore({ durableReadFails: true, workItems: doomedRows(5) });

    const result = await resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), REJECTED_OPTS);

    expect(result.reason).toBe("durable-read-unavailable");
    expect(calls.seed).toHaveLength(0);
  });
});

describe("the operator escape still beats the bound", () => {
  /* Symptom Verification (f): RUFU-611's contract — a human asking for a retry gets a dispatch. */
  it("seeds past exhaustion for manual-reconcile with manualRetry", async () => {
    const { store, calls } = fakeStore({ workItems: doomedRows(12) });

    const result = await resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), {
      source: "manual-reconcile", contract: undefined, manualRetry: true,
    });

    expect(result.outcome).toBe("seeded");
    expect(result.priorAttemptCount).toBe(12);
    expect(calls.seed).toHaveLength(1);
  });

  it("does not let manualRetry bypass the operator hold, the workspace shape, or an active continuation", async () => {
    const rows = doomedRows(12);
    const opts = { source: "manual-reconcile" as const, contract: undefined, manualRetry: true };
    const cases: Array<[string, Task, string]> = [
      ["user pause", Object.assign(rejectedCard(FROZEN_EVIDENCE_MS), { userPaused: true }), "operator-held"],
      ["engine stall pause kept", Object.assign(rejectedCard(FROZEN_EVIDENCE_MS), { paused: true,
        pausedReason: "some-other-hold" }), "operator-held"],
      ["deleted card", Object.assign(rejectedCard(FROZEN_EVIDENCE_MS), { deletedAt: new Date().toISOString() }),
        "operator-held"],
    ];
    for (const [label, subject, expected] of cases) {
      const { store, calls } = fakeStore({ workItems: rows });
      const result = await resumeMissingPostMergeGate(store, subject, opts);
      expect(result.reason, label).toBe(expected);
      expect(calls.seed, label).toHaveLength(0);
    }
    // An active continuation for the gate refuses at the seed primitive itself.
    const busy = fakeStore({ workItems: rows, seedResult: { seeded: false, reason: "post-merge-continuation-not-idle" } });
    const busyResult = await resumeMissingPostMergeGate(busy.store, rejectedCard(FROZEN_EVIDENCE_MS), opts);
    expect(busyResult.reason).toBe("active-continuation");
    // A live checkout lease is live ownership even with no in-process session.
    const leased = fakeStore({ workItems: rows });
    const leasedCard = Object.assign(rejectedCard(FROZEN_EVIDENCE_MS), {
      checkoutRunId: "run-1", checkoutLeaseRenewedAt: new Date().toISOString(),
    });
    const leasedResult = await resumeMissingPostMergeGate(leased.store, leasedCard, opts);
    expect(leasedResult.reason).toBe("checkout-lease");
    expect(leased.calls.seed).toHaveLength(0);
  });
});

/*
FNXC:PostMergeRecovery 2026-11-29-04:05 (RUFU-610 step 3):
The two arms' marker sentences keep their shipped semantics: the missing arm's stays counted, the rejected
arm's stays uncounted operator prose. These tests hold that division from both directions, because the two
failure modes are opposites and only one of them is loud. Weaken the marker authority and a card whose activity
log rotated past its 1,000-entry window silently gets a fresh budget again; make the rejected arm's sentence
countable and a card waiting on slow hosted CI is capped at three rechecks and strands its own evidence.
*/
describe("the two marker authorities stay independent and neither is weakened", () => {
  it("clamps from durable rows alone when the card's log is gone entirely", async () => {
    // A rows-only fake store: `getTask` answers null (the zero-marker shape) and nothing is ever appended.
    const rowsOnly = fakeStore({ workItems: doomedRows(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS) });

    const result = await resumeMissingPostMergeGate(rowsOnly.store, rejectedCard(FROZEN_EVIDENCE_MS),
      REJECTED_OPTS);

    expect(result.reason).toBe("rerun-budget-exhausted");
    expect(result.priorAttemptCount).toBe(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS);
    expect(rowsOnly.calls.seed).toHaveLength(0);
  });

  it("still clamps on markers alone with zero work items, at the fourth pass", async () => {
    // A log-only fake store: the new row authority sees nothing, so only the shipped marker count can bind.
    const marker = postMergeGateReseedLogMarker(GATE_ID);
    const { store, calls } = fakeStore({
      workItems: [],
      durableLog: Array.from({ length: MAX_POST_MERGE_GATE_RESEED_ATTEMPTS }, (_, i) => ({
        action: `${marker} attempt ${i}`,
      })),
    });

    const result = await resumeMissingPostMergeGate(store, card(), REJECTED_OPTS);

    expect(result.reason).toBe("rerun-budget-exhausted");
    expect(result.priorAttemptCount).toBe(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS);
    expect(calls.seed).toHaveLength(0);
  });

  it("never clamps a rejected arm whose ten rechecks all reported, though it wrote ten uncounted sentences", async () => {
    // Ten seam-provenance dead rows PLUS the ten uncounted sentences those seeds produced in the log. If the
    // rejected arm's sentence ever became counted, the marker authority would cap this card at three.
    const staleMarkers = Array.from({ length: MAX_POST_MERGE_GATE_RESEED_ATTEMPTS }, (_, i) => ({
      // Deliberately a DIFFERENT gate's markers: they must not spend this gate's budget either.
      action: `${postMergeGateReseedLogMarker("other-gate")} attempt ${i}`,
    }));
    const uncountedSentences = Array.from({ length: 10 }, (_, i) => ({
      action: `[post-merge] Rechecking rejected evidence at '${GATE_ID}'; recheck ${i}`,
    }));
    const { store, calls } = fakeStore({
      workItems: doomedRows(10),
      durableLog: uncountedSentences.concat(staleMarkers),
    });

    // Every row was reported on (the gate's completedAt is newer than all of them), so nothing is charged.
    const result = await resumeMissingPostMergeGate(store, rejectedCard(BASE_MS + 100 * MINUTE_MS),
      REJECTED_OPTS);

    expect(result.outcome).toBe("seeded");
    expect(result.priorAttemptCount).toBe(0);
    expect(calls.seed).toHaveLength(1);
  });
});

/*
The seed-site sentences are byte-identical to the shipped ones on purpose: the missing arm's is matched by
`countReseedAttempts`, and both live on an logEntry call site fingerprinted in the durable-write inventory
fixture, so a text change there forces a regeneration plus a human lifecycle classification. A future edit
that quietly makes the rejected arm countable, or that renames the counted marker so the budget stops seeing
it, turns this red instead of stranding cards somewhere far away.
*/
describe("both seed-site sentences are byte-identical to what shipped", () => {
  const rejectedSentence = `[post-merge] Rechecking rejected evidence at '${GATE_ID}'; already-landed ` 
    + "implementation and merge will not run again.";
  const missingSentence = (ordinal: number) =>
    `${postMergeGateReseedLogMarker(GATE_ID)}; already-landed implementation and merge ` 
    + `will not run again (reseed ${ordinal} of ${MAX_POST_MERGE_GATE_RESEED_ATTEMPTS})`;

  it("writes the uncounted rejected-arm sentence verbatim, with no attempt ordinal", async () => {
    const { store, calls } = fakeStore({ workItems: [] });

    await resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), REJECTED_OPTS);

    expect(calls.logged).toEqual([rejectedSentence]);
    // The uncounted sentence must never gain the counted marker's prefix or an ordinal.
    expect(calls.logged[0]).not.toContain(postMergeGateReseedLogMarker(GATE_ID));
    expect(calls.logged[0]).not.toMatch(/reseed \d+ of/);
  });

  it("writes the counted missing-arm sentence verbatim, with its ordinal", async () => {
    const { store, calls } = fakeStore({ workItems: [] });

    await resumeMissingPostMergeGate(store, card(), REJECTED_OPTS);

    expect(calls.logged).toEqual([missingSentence(1)]);
  });

  it("keeps the counted marker prefix matchable by the budget it feeds", async () => {
    // The marker the seam writes must be the marker the counter reads, or the missing arm loses its bound.
    const { store } = fakeStore({ accumulatesLog: true, workItems: [] });
    for (let pass = 0; pass < MAX_POST_MERGE_GATE_RESEED_ATTEMPTS; pass += 1) {
      const result = await resumeMissingPostMergeGate(store, card(), REJECTED_OPTS);
      expect(result.outcome, `pass ${pass}`).toBe("seeded");
    }
    const exhausted = await resumeMissingPostMergeGate(store, card(), REJECTED_OPTS);
    expect(exhausted.reason).toBe("rerun-budget-exhausted");
  });
});

/*
The three recovery passes that hold a landed card for post-merge evidence all route their seam result through
one private helper, and the pump has its own inline arm. The helper is tested directly because the sweeps that
call it are 150-line board scans whose only relevant behavior is this routing; what must not regress is that a
terminal refusal raises the shared operator notice and that NOTHING here touches the card's lifecycle.
*/
describe("the recovery-lane surfacing helper", () => {
  type Surfacer = (taskId: string, result: PostMergeGateReseedResult, evidenceBlocker: string) =>
    Promise<string | undefined>;
  const surface = (SelfHealingManager.prototype as unknown as {
    surfacePostMergeReseedRefusal: Surfacer;
  }).surfacePostMergeReseedRefusal;

  function lane(messageStore: unknown) {
    const writes: string[] = [];
    const store = {
      logEntry: async () => { writes.push("logEntry"); },
      updateTask: async () => { writes.push("updateTask"); },
      moveTask: async () => { writes.push("moveTask"); },
      pauseTask: async () => { writes.push("pauseTask"); },
      updateTaskAtomic: async () => { writes.push("updateTaskAtomic"); },
      recordRunAuditEvent: async () => {},
    } as unknown as TaskStore;
    return { self: { store, options: { messageStore } }, writes };
  }

  it("raises the shared operator notice for a terminal refusal and names the refusal back", async () => {
    const sent: Array<{ content: string; metadata?: Record<string, unknown> }> = [];
    const messageStore = {
      sendMessageOnce: async (msg: { content: string; metadata?: Record<string, unknown> }) => {
        sent.push(msg);
        return "inserted" as const;
      },
    };
    const { self, writes } = lane(messageStore);

    const refusal = await surface.call(self as never, "FN-doomed",
      { outcome: "not-seeded", reason: "rerun-budget-exhausted", workflowStepId: GATE_ID, priorAttemptCount: 3 },
      "post-merge evidence is missing");

    expect(refusal).toBe("rerun-budget-exhausted");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain("FN-doomed");
    expect(sent[0]!.metadata).toMatchObject({ refusal: "rerun-budget-exhausted", workflowStepId: GATE_ID });
    // A terminal re-seed refusal is not a lifecycle event: the lane writes nothing to the card.
    expect(writes).toEqual([]);
  });

  it("tells no one about a transient refusal and still names it for the lane log", async () => {
    let sends = 0;
    const messageStore = { sendMessageOnce: async () => { sends += 1; return "inserted" as const; } };
    const { self, writes } = lane(messageStore);

    const refusal = await surface.call(self as never, "FN-busy",
      { outcome: "not-seeded", reason: "active-continuation", workflowStepId: GATE_ID },
      "post-merge evidence is missing");

    expect(refusal).toBe("active-continuation");
    expect(sends).toBe(0);
    expect(writes).toEqual([]);
  });

  it("reports nothing when the pass seeded a dispatch", async () => {
    let sends = 0;
    const messageStore = { sendMessageOnce: async () => { sends += 1; return "inserted" as const; } };
    const { self, writes } = lane(messageStore);

    const refusal = await surface.call(self as never, "FN-seeded",
      { outcome: "seeded", reason: "seeded", workflowStepId: GATE_ID, priorAttemptCount: 0 },
      "post-merge evidence is missing");

    expect(refusal).toBeUndefined();
    expect(sends).toBe(0);
    expect(writes).toEqual([]);
  });

  it("survives a missing mailbox without throwing the recovery pass", async () => {
    const { self } = lane(undefined);

    await expect(surface.call(self as never, "FN-no-mail",
      { outcome: "not-seeded", reason: "rerun-budget-exhausted", workflowStepId: GATE_ID },
      "post-merge evidence is missing")).resolves.toBe("rerun-budget-exhausted");
  });
});

/*
RUFU-611's escape hatch is a stale-`running` reclaim, and it must stay an escape rather than becoming a second
charge: the retirement writes a `failed` row whose `lastError` is this seam's own reclaim token, so a charge
keyed on `failed` alone would bill every retirement and eventually clamp the very card whose abandoned row the
seam just cleared. The run this produces stays inside the budget because a reclaim is a repair, not an attempt
— which is also why its History marker is deliberately distinct from the counted re-seed marker.
*/
describe("a stale continuation reclaim is a repair and never an attempt", () => {
  function staleRunningRows(count: number) {
    return Array.from({ length: count }, (_unused, i) => ({
      id: `wi-stale-${i}`,
      kind: "task",
      nodeId: GATE_ID,
      state: "running",
      lastError: null,
      runId: `${TASK_ID}:builtin:coding:${GATE_ID}#instance-${i}`,
      createdAt: new Date(BASE_MS).toISOString(),
      // Three hours old with no lease: past STALE_RUNNING_CONTINUATION_FLOOR_MS, so nothing owns it.
      updatedAt: new Date(Date.now() - 3 * 60 * MINUTE_MS).toISOString(),
      leaseExpiresAt: null,
    }));
  }

  it("reclaims the abandoned rows, seeds, and charges nothing for them", async () => {
    const { store, calls } = fakeStore({ workItems: staleRunningRows(3) });

    const result = await resumeMissingPostMergeGate(store, rejectedCard(BASE_MS + 100 * MINUTE_MS), REJECTED_OPTS);

    expect(result.outcome).toBe("seeded");
    expect(result.priorAttemptCount).toBe(0);
    // Each abandoned row is retired to `failed`, never deleted, under the seam's own reclaim token.
    expect(calls.transitions).toHaveLength(3);
    for (const t of calls.transitions) {
      expect(t.state).toBe("failed");
      expect(t.patch).toMatchObject({ leaseOwner: null, lastError: "stale-running-continuation-reclaimed" });
    }
    expect(calls.logged.some((line) => line.includes(STALE_CONTINUATION_RECLAIM_LOG_MARKER))).toBe(true);
    // The reclaim marker is NOT the counted re-seed marker, so it cannot leak into the marker authority.
    expect(calls.logged.some((line) => line.includes(postMergeGateReseedLogMarker(GATE_ID)))).toBe(false);
  });

  it("keeps reclaiming across passes without ever walking the charge up", async () => {
    // Each pass reclaims the rows it found and the population never becomes chargeable debt.
    const rows = staleRunningRows(3);
    for (let pass = 0; pass < 5; pass += 1) {
      const { store, calls } = fakeStore({ workItems: rows });
      const result = await resumeMissingPostMergeGate(store, rejectedCard(BASE_MS + 100 * MINUTE_MS),
        REJECTED_OPTS);
      expect(result.outcome, `pass ${pass}`).toBe("seeded");
      expect(result.priorAttemptCount, `pass ${pass}`).toBe(0);
      expect(calls.transitions.length, `pass ${pass}`).toBe(3);
    }
  });
});

/*
The finalizer must not be able to tell WHICH authority bound a card. RUFU-370 gave the merge lane a
terminal/transient split keyed on the refusal VALUE alone, and this card moved the cause of
`rerun-budget-exhausted` from one authority to two (counted log markers, unreported dispatches). So the
treatment has to stay identical across causes, and two lanes reaching the same verdict on one card must
collapse into a single operator artifact rather than two.
*/
describe("the finalizer's treatment is identical whichever authority bound the card", () => {
  const EVIDENCE_BLOCKER = "post-merge evidence is missing";

  async function refusalFromDoomedRows() {
    const { store } = fakeStore({ workItems: doomedRows(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS) });
    return resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), REJECTED_OPTS);
  }

  async function refusalFromCountedMarkers() {
    const marker = postMergeGateReseedLogMarker(GATE_ID);
    const { store } = fakeStore({
      workItems: [],
      durableLog: Array.from({ length: MAX_POST_MERGE_GATE_RESEED_ATTEMPTS },
        (_unused, i) => ({ action: `${marker} attempt ${i}` })),
    });
    return resumeMissingPostMergeGate(store, card(), REJECTED_OPTS);
  }

  function mailbox() {
    const delivered = new Set<string>();
    const rows: Array<{ content: string; metadata: Record<string, unknown>; key: string }> = [];
    const messageStore = {
      sendMessageOnce: vi.fn(async (input: { content: string; metadata: Record<string, unknown> }, key: string) => {
        rows.push({ content: input.content, metadata: input.metadata, key });
        const inserted = !delivered.has(key);
        delivered.add(key);
        return { message: {} as never, inserted };
      }),
    };
    return {
      messageStore: messageStore as unknown as Parameters<typeof notifyUnreachablePostMergeGate>[0]["messageStore"],
      rows,
    };
  }

  it("renders one terminal blocker sentence and one announcement identity for both charges", async () => {
    const fromRows = await refusalFromDoomedRows();
    const fromMarkers = await refusalFromCountedMarkers();

    expect(fromRows.reason).toBe("rerun-budget-exhausted");
    expect(fromMarkers.reason).toBe(fromRows.reason);
    expect(isTerminalPostMergeReseedRefusal(fromRows.reason!)).toBe(true);

    const blockerFromRows = unreachablePostMergeGateReason(EVIDENCE_BLOCKER, fromRows.reason!);
    const blockerFromMarkers = unreachablePostMergeGateReason(EVIDENCE_BLOCKER, fromMarkers.reason!);
    expect(blockerFromRows).toBe(blockerFromMarkers);
    expect(isUnreachablePostMergeGateReason(blockerFromRows)).toBe(true);

    // One key for one (card, gate, refusal): the durable key, not a process memo, is what bounds the notice.
    const { store } = fakeStore();
    const box = mailbox();
    const noticeArgs = {
      store, messageStore: box.messageStore, taskId: TASK_ID, gateId: GATE_ID,
      evidenceBlocker: EVIDENCE_BLOCKER, now: BASE_MS,
    };
    await notifyUnreachablePostMergeGate({ ...noticeArgs, refusal: fromRows.reason! });
    await notifyUnreachablePostMergeGate({ ...noticeArgs, refusal: fromMarkers.reason! });

    expect(box.rows).toHaveLength(2);
    // Both causes carry the identical key, content, and refusal field, so a real store inserts exactly once.
    expect(box.rows[0].key).toBe(box.rows[1].key);
    expect(box.rows[0].content).toBe(box.rows[1].content);
    expect(box.rows[0].metadata).toMatchObject({ refusal: "rerun-budget-exhausted", workflowStepId: GATE_ID });
    expect(unreachablePostMergeGateNoticeKey(TASK_ID, GATE_ID, fromRows.reason!, BASE_MS))
      .toBe(unreachablePostMergeGateNoticeKey(TASK_ID, GATE_ID, fromMarkers.reason!, BASE_MS));
  });

  it("leaves a transient refusal's blocker byte-identical, with no marker for either authority to append", async () => {
    // A leased, live row: the gate is alive, so this stays the plain deferral the merge lane shipped with.
    const live = doomedItem({
      index: 0, state: "running", leaseOwner: "agent-live",
      leaseExpiresAt: new Date(BASE_MS + 60 * MINUTE_MS).toISOString(),
    });
    const { store } = fakeStore({
      workItems: [live],
      // The idle-seed primitive's own "a continuation is live" refusal, which the seam maps to the transient
      // `active-continuation` rather than inventing a cause of its own.
      seedResult: { seeded: false, reason: "post-merge-continuation-not-idle" },
    });
    const result = await resumeMissingPostMergeGate(store, rejectedCard(FROZEN_EVIDENCE_MS), REJECTED_OPTS);

    expect(result.outcome).toBe("not-seeded");
    expect(isTerminalPostMergeReseedRefusal(result.reason!)).toBe(false);
    // No lane appends a marker on a transient refusal, so the blocker a consumer reads is untouched prose.
    expect(isUnreachablePostMergeGateReason(EVIDENCE_BLOCKER)).toBe(false);
  });
});
