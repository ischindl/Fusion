/*
FNXC:ResumePlacement 2026-12-17-00:19 (RUFU-1157):
SYMPTOM VERIFICATION for "resume placed by lane, skipping the card's own remediation node".

RUFU-565 sat in `in-review` with a fresh `failed`/`REVISE` `code-review` row (authored
2026-11-21T04:39:08Z), pin `code-review-remediation` @ `in-progress`, steps
`done,done,done,in-progress,pending...`, and the only board-visible complaint was
`merge-blocker: task has incomplete steps`. Placement answered by lane (`browser-verification`),
skipping the owed correction on every resume; the mismatch family classified the contradiction and
repaired nothing.

These legs assert the obligation predicate, the placement arm (executed only where entry is legal),
the Measurement A refusal that forbids placing a review-lane card at its `in-progress` remediation
node, and the announcement seam that names the obligation WITH its owning seam instead of an
ownerless `pin-behind-column` complaint. No real AI, no real worktree, no real network, no timers.
*/
import { describe, expect, it } from "vitest";
import "@fusion/core";
import {
  evaluateTransitionInvariants,
  findWorkflowColumn,
  resolveColumnFlags,
  type TaskDetail,
  type WorkflowIr,
  type WorkflowStepResult,
} from "@fusion/core";
import {
  announceResumePlacement,
  outstandingRemediationObligation,
  resetResumePlacementEpisodeForTesting,
  resolveResumePlacement,
  resumePlacementMismatchSignature,
  type ResumePlacementSinks,
} from "../workflows/resume-placement.js";
import {
  codingIr,
  remediationObligationTask,
  rufu292Task,
  settingsOn,
  wiredHarness,
} from "./fixtures/resume-placement-harness.js";

/** A clone of the shipped IR with some top-level nodes removed (drift / missing-gate shapes). */
function irWithout(nodeIds: string[]): WorkflowIr {
  return { ...codingIr, nodes: codingIr.nodes.filter((node) => !nodeIds.includes(node.id)) };
}

/** A clone of the shipped IR with one node's declared column rewritten (forward-entry shapes). */
function irWithNodeColumn(nodeId: string, column: string): WorkflowIr {
  return {
    ...codingIr,
    nodes: codingIr.nodes.map((node) => (node.id === nodeId ? { ...node, column } : node)),
  };
}

function recorders(): { sinks: ResumePlacementSinks; logs: string[]; audits: Array<Record<string, unknown>> } {
  const logs: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  return {
    logs,
    audits,
    sinks: {
      logEntry: async (_id: string, message: string) => { logs.push(message); },
      emitAudit: (event: Record<string, unknown>) => { audits.push(event); },
    },
  };
}

const CODE_REVIEW_REVISE: WorkflowStepResult = {
  workflowStepId: "code-review",
  workflowStepName: "Code Review",
  status: "failed",
  verdict: "REVISE",
  completedAt: "2026-11-21T04:39:08.000Z",
};

describe("RUFU-1157 (1) — the obligation predicate reads positive evidence only", () => {
  it("names the obligation for the RUFU-565 seed: live failed/REVISE row behind the pin", () => {
    const obligation = outstandingRemediationObligation({ ir: codingIr, task: remediationObligationTask() });
    expect(obligation).toEqual({
      nodeId: "code-review-remediation",
      gateStepId: "code-review",
      columnId: "in-progress",
      cardColumnId: "in-review",
    });
  });

  it("owes nothing when the gate has no row at all — a gate that never ran is not an obligation", () => {
    const task = remediationObligationTask({
      workflowStepResults: remediationObligationTask().workflowStepResults!
        .filter((row) => row.workflowStepId !== "code-review"),
    });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });

  it("owes nothing when workflowStepResults is absent", () => {
    const task = remediationObligationTask({ workflowStepResults: undefined });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });

  it("owes nothing when the latest row is pending with no verdict — a session is in flight, nothing was refused", () => {
    const task = remediationObligationTask({
      workflowStepResults: [
        ...remediationObligationTask().workflowStepResults!.filter((row) => row.workflowStepId !== "code-review"),
        { workflowStepId: "code-review", workflowStepName: "Code Review", status: "pending" },
      ],
    });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });

  it("owes nothing when the gate is approved — already released", () => {
    const task = remediationObligationTask({
      workflowStepResults: [
        ...remediationObligationTask().workflowStepResults!.filter((row) => row.workflowStepId !== "code-review"),
        { workflowStepId: "code-review", workflowStepName: "Code Review", status: "passed", verdict: "APPROVE", completedAt: "2026-11-21T05:00:00.000Z" },
      ],
    });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });

  it("owes the correction on a verdict-only refusal (status not failed, verdict REVISE)", () => {
    const task = remediationObligationTask({
      workflowStepResults: [
        ...remediationObligationTask().workflowStepResults!.filter((row) => row.workflowStepId !== "code-review"),
        { workflowStepId: "code-review", workflowStepName: "Code Review", status: "advisory_failure", verdict: "REVISE", completedAt: "2026-11-21T04:39:08.000Z" },
      ],
    });
    expect(outstandingRemediationObligation({ ir: codingIr, task })?.nodeId).toBe("code-review-remediation");
  });

  it("owes nothing when the refusal is superseded — a later row retired it", () => {
    const task = remediationObligationTask({
      workflowStepResults: [
        ...remediationObligationTask().workflowStepResults!,
        { ...CODE_REVIEW_REVISE, supersededAt: "2026-11-21T06:00:00.000Z" },
      ],
    });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });

  it("owes nothing when an operator waived the refusal (bypassedBy)", () => {
    const task = remediationObligationTask({
      workflowStepResults: [
        ...remediationObligationTask().workflowStepResults!,
        {
          ...CODE_REVIEW_REVISE,
          status: "skipped",
          bypassedBy: "operator",
          bypassedAt: "2026-11-21T06:00:00.000Z",
          bypassReason: "operator decision",
        },
      ],
    });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });

  it("keeps the obligation with two REVISE rows — duplicates never cancel each other, the newest row wins", () => {
    const task = remediationObligationTask({
      workflowStepResults: [
        ...remediationObligationTask().workflowStepResults!,
        { ...CODE_REVIEW_REVISE, completedAt: "2026-11-21T05:30:00.000Z" },
      ],
    });
    const obligation = outstandingRemediationObligation({ ir: codingIr, task });
    expect(obligation?.nodeId).toBe("code-review-remediation");
    expect(obligation?.gateStepId).toBe("code-review");
  });

  it("owes nothing when the pin names no IR node — a mid-edit or drifted pin is not an obligation", () => {
    const task = remediationObligationTask({ workflowIrPinNodeId: "node-that-no-longer-exists" });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });

  it("owes nothing when the pin's column no longer resolves (KTD-3 column-deleted drift)", () => {
    const drifted = irWithNodeColumn("code-review-remediation", "a-column-the-board-deleted");
    // The stored pin hash no longer matches the mutated IR, and the pin column is gone from it.
    const task = remediationObligationTask({ workflowIrPinColumnId: "a-column-the-board-deleted" });
    expect(outstandingRemediationObligation({ ir: drifted, task })).toBeUndefined();
  });

  it("owes nothing when the declared gate step no longer exists as a top-level IR node", () => {
    const task = remediationObligationTask();
    expect(outstandingRemediationObligation({ ir: irWithout(["code-review"]), task })).toBeUndefined();
  });

  it("owes nothing while the card is paused, user-paused, or externally blocked", () => {
    const base = remediationObligationTask();
    // The control: the same seed without a human control fires.
    expect(outstandingRemediationObligation({ ir: codingIr, task: base })).toBeDefined();
    expect(outstandingRemediationObligation({ ir: codingIr, task: { ...base, paused: true } as TaskDetail })).toBeUndefined();
    expect(outstandingRemediationObligation({ ir: codingIr, task: { ...base, userPaused: true } as TaskDetail })).toBeUndefined();
    expect(outstandingRemediationObligation({
      ir: codingIr,
      task: {
        ...base,
        externalBlock: {
          origin: "operator-closure",
          code: "OPERATOR_CLOSE_REQUIRED",
          message: "park",
          source: "agent-declaration",
          blockedAt: "2026-11-21T06:00:00.000Z",
          resume: { column: "in-review", currentStep: 3 },
        },
      } as unknown as TaskDetail,
    })).toBeUndefined();
  });

  it("owes nothing when the card stands in a complete-role column — finished work, not owed correction", () => {
    const task = remediationObligationTask({ column: "done" });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });

  it("owes nothing when the pinned node is itself a gate node", () => {
    const task = remediationObligationTask({ workflowIrPinNodeId: "code-review" });
    expect(outstandingRemediationObligation({ ir: codingIr, task })).toBeUndefined();
  });
});

describe("RUFU-1157 (2) — placement honours the obligation where entry is legal", () => {
  it("BEHIND-LANE (the RUFU-565 shape): keeps the lane answer and names the obligation with its facts", () => {
    const placement = resolveResumePlacement({ ir: codingIr, task: remediationObligationTask() });
    // The lane answer is byte-identical to today's: the obligation rides alongside, it does not replace it.
    expect(placement.nodeId).toBe("browser-verification");
    expect(placement.source).toBe("column");
    expect(placement.releasedNodeIds).toContain("plan-review");
    expect(placement.obligation).toEqual({
      nodeId: "code-review-remediation",
      gateStepId: "code-review",
      columnId: "in-progress",
      cardColumnId: "in-review",
    });
    expect(placement.mismatch?.kind).toBe("pin-behind-column");
  });

  it("IN-LANE variant (same refusal, card standing where the remediation node lives): placed AT the obligation node", () => {
    const placement = resolveResumePlacement({
      ir: codingIr,
      task: remediationObligationTask({ column: "in-progress" }),
    });
    expect(placement.nodeId).toBe("code-review-remediation");
    expect(placement.source).toBe("ir-pin");
    expect(placement.releasedNodeIds).toContain("plan-review");
    expect(placement.obligation?.nodeId).toBe("code-review-remediation");
    // Pin column equals the card column: coherent by definition, no mismatch to classify.
    expect(placement.mismatch).toBeUndefined();
  });

  it("FORWARD entry is executable: an obligation node declared ahead of the card is placed at ir-pin", () => {
    const ir = irWithNodeColumn("code-review-remediation", "in-review");
    // The pin still claims the node's NEW lane: pin column ahead of the card column, so the mismatch
    // classifier sees `pin-ahead-of-column` and the announcement seam must report the honoured
    // obligation instead of incoherence.
    const task = remediationObligationTask({ column: "in-progress", workflowIrPinColumnId: "in-review" });
    const placement = resolveResumePlacement({ ir, task });
    expect(placement.nodeId).toBe("code-review-remediation");
    expect(placement.source).toBe("ir-pin");
    expect(placement.mismatch?.kind).toBe("pin-ahead-of-column");
  });

  it("NEVER places across the hold→wip release seam: the obligation is reported, the lane answer kept", () => {
    // A card in the hold lane (`todo`) whose obligation node sits in WIP: the KTD-2 crossing belongs
    // to execution/hold-release.ts alone, so placement must not name the obligation node.
    const task = remediationObligationTask({
      column: "todo",
      workflowIrPinColumnId: "in-progress",
    });
    const placement = resolveResumePlacement({ ir: codingIr, task });
    expect(placement.source).not.toBe("ir-pin");
    expect(placement.nodeId).not.toBe("code-review-remediation");
    expect(placement.obligation?.nodeId).toBe("code-review-remediation");
  });

  it("a card that owes nothing resolves byte-identically to today", () => {
    const placement = resolveResumePlacement({ ir: codingIr, task: rufu292Task() });
    expect(placement.obligation).toBeUndefined();
    expect(placement).toEqual({
      nodeId: "parse",
      source: "after-released-gate",
      releasedNodeIds: ["plan-review"],
      mismatch: {
        kind: "pin-at-release-seam",
        columnId: "todo",
        pinColumnId: "in-progress",
        pinNodeId: "parse",
      },
    });
  });

  it("an accepted Plan Review close still outranks the obligation", () => {
    const task = remediationObligationTask({
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "Plan Review",
          status: "passed",
          verdict: "CLOSE_NO_OP",
          notes: "NO-OP: the guard this card asks for already ships on main",
          completedAt: "2026-11-21T04:00:00.000Z",
        },
        CODE_REVIEW_REVISE,
      ],
    });
    const placement = resolveResumePlacement({ ir: codingIr, task });
    // The close arm returns before the obligation arm: a close authorises closing, never executing.
    expect(placement.nodeId).toBe("plan-review");
    expect(placement.source).toBe("after-released-gate");
    expect(placement.obligation).toBeUndefined();
  });

  it("Measurement A (permanent probe): the core transition policy refuses the review→wip node-column entry", () => {
    const from = findWorkflowColumn(codingIr, "in-review")!;
    const to = findWorkflowColumn(codingIr, "in-progress")!;
    const refused = evaluateTransitionInvariants({
      taskId: "RUFU-1157-PROBE",
      from: { columnId: "in-review", flags: resolveColumnFlags(from) },
      to: { columnId: "in-progress", flags: resolveColumnFlags(to) },
      mergeBlockerReason: null,
      moveSource: "engine",
      lifecycleReason: "workflow-graph-node-column",
    });
    expect(refused.allow).toBe(false);
    if (!refused.allow) {
      expect(refused.rejection.messageKey).toBe("transition.rejected.unsanctionedLifecycleMove");
    }
    // The contrast: the SAME crossing under the sanctioned remediation reason is allowed — that is
    // why the obligation names `code-review-revise-remediation` as its owning seam instead of
    // granting graph-wide backward authority.
    const sanctioned = evaluateTransitionInvariants({
      taskId: "RUFU-1157-PROBE",
      from: { columnId: "in-review", flags: resolveColumnFlags(from) },
      to: { columnId: "in-progress", flags: resolveColumnFlags(to) },
      mergeBlockerReason: null,
      moveSource: "engine",
      lifecycleReason: "code-review-revise-remediation",
    });
    expect(sanctioned.allow).toBe(true);
  });
});

describe("RUFU-1157 (3) — one verdict at both producers, and a named owner instead of an ownerless complaint", () => {
  it("the behind-lane obligation is announced WITH its owning seam, never as an ownerless incoherence", async () => {
    resetResumePlacementEpisodeForTesting();
    const { sinks, logs, audits } = recorders();
    const task = remediationObligationTask();
    const placement = resolveResumePlacement({ ir: codingIr, task });

    await announceResumePlacement(sinks, { taskId: task.id, ir: codingIr, task, placement });

    const coherence = logs.filter((line) => line.includes("[workflow-graph]"));
    expect(coherence).toHaveLength(1);
    expect(coherence[0]).toContain("outstanding remediation obligation");
    expect(coherence[0]).toContain("code-review-remediation");
    expect(coherence[0]).toContain("code-review");
    expect(coherence[0]).toContain("in-progress");
    // The owning seam is named, and the reason the crossing is not this authority's to make.
    expect(coherence[0]).toContain("code-review-revise-remediation");
    expect(coherence[0]).toContain("workflow-graph-node-column");
    // The ownerless incoherence vocabulary is suppressed for exactly this card.
    expect(coherence[0]).not.toContain("pin/column incoherence");

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      mutationType: "task:resume-placement-mismatch",
      taskId: task.id,
      mismatchKind: "pin-behind-column",
      placementSource: "column",
      obligationNodeId: "code-review-remediation",
      obligationColumnId: "in-progress",
      obligationGateStepId: "code-review",
      outcome: "obligation-reported",
    });
    // ids and fixed enums only: no metadata value carries prose longer than an id/enum can be.
    for (const value of Object.values(audits[0]!)) {
      expect(typeof value === "string" ? value.length <= 80 : true).toBe(true);
    }
    // Bounded: the same episode does not re-announce.
    await announceResumePlacement(sinks, { taskId: task.id, ir: codingIr, task, placement });
    expect(logs.filter((line) => line.includes("outstanding remediation obligation"))).toHaveLength(1);
  });

  it("a honoured obligation is the engine honouring its plan, not incoherence", async () => {
    resetResumePlacementEpisodeForTesting();
    const { sinks, logs, audits } = recorders();
    const ir = irWithNodeColumn("code-review-remediation", "in-review");
    const task = remediationObligationTask({ column: "in-progress", workflowIrPinColumnId: "in-review" });
    const placement = resolveResumePlacement({ ir, task });
    expect(placement.source).toBe("ir-pin");

    await announceResumePlacement(sinks, { taskId: task.id, ir, task, placement });

    const coherence = logs.filter((line) => line.includes("[workflow-graph]"));
    expect(coherence).toHaveLength(1);
    expect(coherence[0]).toContain("honour an outstanding remediation obligation");
    expect(coherence[0]).not.toContain("pin/column incoherence");
    expect(audits[0]).toMatchObject({ outcome: "obligation-honored", placementSource: "ir-pin" });
  });

  it("an obligation episode and an incoherence episode for the same card are separate episodes", async () => {
    resetResumePlacementEpisodeForTesting();
    const { sinks, logs, audits } = recorders();
    const base = remediationObligationTask();
    // First: the same pin/column pair WITHOUT the refusal row is plain incoherence.
    const incoherent = { ...base, workflowStepResults: base.workflowStepResults!.filter((row) => row.workflowStepId !== "code-review") } as TaskDetail;
    await announceResumePlacement(sinks, {
      taskId: base.id, ir: codingIr, task: incoherent,
      placement: resolveResumePlacement({ ir: codingIr, task: incoherent }),
    });
    expect(audits[0]).toMatchObject({ outcome: "announced" });
    // Then: the refusal lands — a NEW episode must announce again with the obligation outcome.
    await announceResumePlacement(sinks, {
      taskId: base.id, ir: codingIr, task: base,
      placement: resolveResumePlacement({ ir: codingIr, task: base }),
    });
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({ outcome: "obligation-reported" });
    // The signature itself carries the obligation identity, so the two can never collide.
    expect(resumePlacementMismatchSignature(resolveResumePlacement({ ir: codingIr, task: incoherent })))
      .not.toBe(resumePlacementMismatchSignature(resolveResumePlacement({ ir: codingIr, task: base })));
    expect(logs.some((line) => line.includes("pin/column incoherence"))).toBe(true);
    expect(logs.some((line) => line.includes("outstanding remediation obligation"))).toBe(true);
  });

  it("hostile, rejecting, absent, and hanging sinks cannot change the resolver's verdict", async () => {
    resetResumePlacementEpisodeForTesting();
    const task = remediationObligationTask();
    const placement = resolveResumePlacement({ ir: codingIr, task });

    const hostile: ResumePlacementSinks = {
      logEntry: () => { throw new Error("log sink exploded"); },
      emitAudit: () => { throw new Error("audit sink exploded"); },
    };
    await expect(announceResumePlacement(hostile, { taskId: "HOSTILE", ir: codingIr, task, placement }))
      .resolves.toEqual({ mismatchAnnounced: true });

    const rejecting: ResumePlacementSinks = {
      logEntry: async () => { throw new Error("rejected"); },
      emitAudit: async () => { throw new Error("rejected"); },
    };
    await expect(announceResumePlacement(rejecting, { taskId: "REJECTING", ir: codingIr, task, placement }))
      .resolves.toEqual({ mismatchAnnounced: true });

    // No sinks wired: nothing to announce, the episode is not consumed.
    await expect(announceResumePlacement({}, { taskId: "NO-SINKS", ir: codingIr, task, placement }))
      .resolves.toEqual({ mismatchAnnounced: false });

    // A hanging sink stalls the NOTICE but can never reach the placement: the resolver is pure and
    // the announce seam absorbs every other sink fate. The promise stays pending; the verdict stands.
    let release = () => {};
    const hanging: ResumePlacementSinks = {
      logEntry: () => new Promise<void>((resolve) => { release = resolve; }),
    };
    const pending = announceResumePlacement(hanging, { taskId: "HANGING", ir: codingIr, task, placement });
    const settled = await Promise.race([
      pending.then(() => "settled" as const),
      Promise.resolve().then(() => "pending" as const),
    ]);
    expect(settled).toBe("pending");
    release();
    await pending;

    // The placement itself is untouched by any of them.
    expect(resolveResumePlacement({ ir: codingIr, task })).toEqual(placement);
  });

  it("the third consumer's reads are unchanged: a principal-held planning card resolves the same with or without an obligation", () => {
    /*
     * `reconcilePrincipalHeldPlanningContinuations` reads `placement.nodeId` (→ placed column flags)
     * and `placement.releasedNodeIds`. For a planning-lane card the obligation arm can never place at
     * a WIP remediation node (the hold→wip seam), so both reads stay identical with or without a
     * live refusal on the card.
     */
    const base = rufu292Task();
    const without = resolveResumePlacement({ ir: codingIr, task: base });

    const withObligation = rufu292Task({
      workflowIrPinNodeId: "code-review-remediation",
      workflowIrPinColumnId: "in-progress",
      workflowStepResults: [...base.workflowStepResults!, CODE_REVIEW_REVISE],
    });
    const withIt = resolveResumePlacement({ ir: codingIr, task: withObligation });

    expect(withIt.releasedNodeIds).toEqual(without.releasedNodeIds);
    expect(withIt.source).not.toBe("ir-pin");
    const placedColumnOf = (nodeId: string | undefined) =>
      nodeId ? codingIr.nodes.find((node) => node.id === nodeId)?.column : undefined;
    expect(placedColumnOf(withIt.nodeId)).toBe(placedColumnOf(without.nodeId));
    // The obligation is still NAMED on the result (the predicate fired), it just cannot be placed.
    expect(withIt.obligation?.nodeId).toBe("code-review-remediation");
  });
});

describe("RUFU-1157 (4) — symptom verification through the real executor harness", () => {
  it("BEHIND-LANE seed driven through wiredHarness: placed at the lane answer, obligation reported, no illegal move", async () => {
    resetResumePlacementEpisodeForTesting();
    const logs: string[] = [];
    const sinks = { logEntry: async (_id: string, message: string) => { logs.push(message); } };
    const task = remediationObligationTask();
    const harness = wiredHarness(task, { resumePlacementSinks: sinks });

    const result = await harness.executor.run(task, settingsOn(), codingIr);

    // The lane answer, exactly as today — Measurement A forbids placing it at the in-progress node.
    // PLACEMENT is the claim under test; the run's own later traversal of the code-review failure
    // edge into the remediation node is the graph's routing (the boundary's move attempt there is
    // refused by the transition policy in production), owned by the remediation seams, not here.
    expect(result.visitedNodeIds[0]).toBe("browser-verification");
    // The seam stated the disposition: obligation, owner, and why the crossing is not this
    // authority's to make — in words the board can show.
    const obligationLine = logs.find((line) => line.includes("outstanding remediation obligation"));
    expect(obligationLine).toBeDefined();
    expect(obligationLine).toContain("code-review-revise-remediation");
    expect(obligationLine).not.toContain("pin/column incoherence");
  });

  it("IN-LANE variant driven through wiredHarness: the run is placed AT the obligation node and does not proceed past it", async () => {
    resetResumePlacementEpisodeForTesting();
    const task = remediationObligationTask({ column: "in-progress" });
    const harness = wiredHarness(task);

    const result = await harness.executor.run(task, settingsOn(), codingIr);

    // The obligation node is entered FIRST — the run does not proceed past it while it is unmet.
    expect(result.visitedNodeIds[0]).toBe("code-review-remediation");
    // Same column as the card: entering it moves nothing.
    expect(harness.moves).toEqual([]);
  });

  it("negative control: the same seed with NO gate row keeps today's lane placement and announces nothing", async () => {
    resetResumePlacementEpisodeForTesting();
    const logs: string[] = [];
    const sinks = { logEntry: async (_id: string, message: string) => { logs.push(message); } };
    const base = remediationObligationTask();
    const task = {
      ...base,
      workflowStepResults: base.workflowStepResults!.filter((row) => row.workflowStepId !== "code-review"),
    } as TaskDetail;
    const placement = resolveResumePlacement({ ir: codingIr, task });
    // The cause that changed is the obligation, not the seed: without the refusal row the card is
    // plain pin-behind-column incoherence again — reported as such, never as an obligation.
    expect(placement.nodeId).toBe("browser-verification");
    expect(placement.obligation).toBeUndefined();
    expect(placement.mismatch?.kind).toBe("pin-behind-column");
    await announceResumePlacement(sinks, { taskId: task.id, ir: codingIr, task, placement });
    expect(logs.some((line) => line.includes("pin/column incoherence"))).toBe(true);
    expect(logs.some((line) => line.includes("outstanding remediation obligation"))).toBe(false);
  });
});