/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516):
Symptom Verification Cases 1 and 2 at the graph node-entry door.

Case 1 — the original symptom: a card with ZERO own commits and NO written justification crossed
into a review-role column on graph node entry alone (RUFU-290 crossed todo → in-progress → in-review
while its execute seam never ran), and the review lane admitted it. The invariant pinned here: a
crossing into a review-role column is a proof-carrying move — when the wired proof measures a
refusal, the boundary REFUSES the crossing (no move, the column belief does not advance), the node
still RUNS IN PLACE (`entered`, not `suspended`), and the refusal is auditable with the fixed code
plus one narrated History line.

Case 2 — the legitimate shape must still pass: a card whose written no-commit justification was
accepted (or that carries own commits, or whose proof could not measure) enters exactly as before,
with no refusal row and no History line. The refusal must never become a blanket refusal to cross.

The harness mirrors complete-lane-node-entry-refusal.test.ts: a plain `moveTask` stub and a collected
`audits` array, no database. The provider is injected per case — absent provider means the guard does
not exist, which is what keeps every unwired harness byte-identical.
*/
import { describe, expect, it, vi } from "vitest";
import type { WorkflowIr, WorkflowIrNode } from "@fusion/core";
import {
  createWorkflowColumnBoundary,
} from "../workflows/workflow-column-boundary.js";
import type { ReviewEntryDeliveryProofVerdict } from "../workflows/review-entry-delivery-proof.js";

/** wip -> review -> complete, the shape every built-in draws. */
function threeLaneIr(): WorkflowIr {
  return {
    version: "v2",
    name: "review-entry-probe",
    columns: [
      { id: "in-progress", name: "In progress", traits: [{ trait: "wip" }] },
      { id: "in-review", name: "In review", traits: [{ trait: "human-review" }, { trait: "merge-blocker" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [],
    edges: [],
  } as unknown as WorkflowIr;
}

function node(id: string, column: string, kind: WorkflowIrNode["kind"] = "prompt"): WorkflowIrNode {
  return { id, kind, column, config: {} } as unknown as WorkflowIrNode;
}

function boundary(opts: {
  initialColumn: string;
  moveTask?: ReturnType<typeof vi.fn>;
  proof?: () => Promise<ReviewEntryDeliveryProofVerdict>;
  refusal?: ReturnType<typeof vi.fn>;
}) {
  const audits: unknown[] = [];
  const b = createWorkflowColumnBoundary({
    taskId: "RUFU-516",
    workflowId: "custom:probe",
    ir: threeLaneIr(),
    initialColumn: opts.initialColumn,
    ...(opts.moveTask ? { moveTask: opts.moveTask } : {}),
    ...(opts.proof ? { reviewEntryDeliveryProof: opts.proof } : {}),
    ...(opts.refusal ? { onReviewEntryRefusal: opts.refusal } : {}),
    emitAudit: async (event) => {
      audits.push(event);
    },
  });
  return { b, audits };
}

const REFUSAL: ReviewEntryDeliveryProofVerdict = { allowed: false, code: "no-commits-no-claim" };

describe("Case 1 — a zero-commit, no-claim crossing into a review-role column is refused (RUFU-516)", () => {
  it("refuses the crossing without attempting a move, and records the refusal", async () => {
    const moveTask = vi.fn(async () => {});
    const refusal = vi.fn(async () => {});
    const proof = vi.fn(async () => REFUSAL);
    const { b, audits } = boundary({ initialColumn: "in-progress", moveTask, proof, refusal });

    const result = await b.onNodeEntry(node("code-review", "in-review"));

    expect(result).toEqual({ kind: "entered" });
    expect(moveTask).not.toHaveBeenCalled();
    // The boundary's own column belief must stay honest: it never crossed.
    expect(b.currentColumn()).toBe("in-progress");

    const event = audits.find((e) => (e as { type: string }).type === "task:column-entry-refused-review-role");
    expect(event).toMatchObject({
      taskId: "RUFU-516",
      workflowId: "custom:probe",
      nodeId: "code-review",
      fromColumn: "in-progress",
      toColumn: "in-review",
      code: "no-commits-no-claim",
    });
    // No completed-transition row for a crossing that never happened.
    expect(audits.some((e) => (e as { type: string }).type === "task:column-transition")).toBe(false);
    // One narrated History line per refusal, rendered from the shared sentence factory.
    expect(refusal).toHaveBeenCalledTimes(1);
    expect(refusal).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: "code-review",
      fromColumn: "in-progress",
      toColumn: "in-review",
      code: "no-commits-no-claim",
    }));
  });

  it("keeps the gate runnable in place so its verdict can still go durable", async () => {
    // `entered` (not `suspended`) is the load-bearing part: a suspended disposition writes a durable
    // continuation and ends the run with no release owner — the very stall shape this class repairs.
    const { b } = boundary({
      initialColumn: "in-progress",
      moveTask: vi.fn(async () => {}),
      proof: async () => REFUSAL,
    });
    await expect(b.onNodeEntry(node("code-review", "in-review"))).resolves.toEqual({ kind: "entered" });
    // And a second entry re-refuses rather than slipping through on a stale preflight.
    await expect(b.onNodeEntry(node("code-review", "in-review"))).resolves.toEqual({ kind: "entered" });
  });

  it("degrades open when the provider throws — a refusal must rest on a completed measurement", async () => {
    const moveTask = vi.fn(async () => {});
    const refusal = vi.fn(async () => {});
    const { b, audits } = boundary({
      initialColumn: "in-progress",
      moveTask,
      proof: async () => { throw new Error("store unreadable"); },
      refusal,
    });

    await expect(b.onNodeEntry(node("code-review", "in-review"))).resolves.toEqual({ kind: "entered" });
    expect(moveTask).toHaveBeenCalledTimes(1);
    expect(b.currentColumn()).toBe("in-review");
    expect(refusal).not.toHaveBeenCalled();
    expect(audits.some((e) => (e as { type: string }).type === "task:column-entry-refused-review-role")).toBe(false);
  });
});

describe("Case 2 — the legitimate shapes still cross (RUFU-516)", () => {
  it("a card with own commits enters and moves exactly as before", async () => {
    const moveTask = vi.fn(async () => {});
    const refusal = vi.fn(async () => {});
    const { b, audits } = boundary({
      initialColumn: "in-progress",
      moveTask,
      proof: async () => ({ allowed: true, reason: "own-commits" }),
      refusal,
    });

    await b.onNodeEntry(node("code-review", "in-review"));

    expect(moveTask).toHaveBeenCalledTimes(1);
    expect(b.currentColumn()).toBe("in-review");
    expect(refusal).not.toHaveBeenCalled();
    expect(audits.some((e) => (e as { type: string }).type === "task:column-entry-refused-review-role")).toBe(false);
    expect(audits.some((e) => (e as { type: string }).type === "task:column-transition")).toBe(true);
  });

  it("a card with an accepted no-commit justification enters (the specification carried the proof)", async () => {
    const moveTask = vi.fn(async () => {});
    const { b } = boundary({
      initialColumn: "in-progress",
      moveTask,
      proof: async () => ({ allowed: true, reason: "no-commit-claim" }),
    });

    await b.onNodeEntry(node("code-review", "in-review"));

    expect(moveTask).toHaveBeenCalledTimes(1);
    expect(b.currentColumn()).toBe("in-review");
  });

  it("a proof that could not measure degrades open (proof-unavailable)", async () => {
    const moveTask = vi.fn(async () => {});
    const { b } = boundary({
      initialColumn: "in-progress",
      moveTask,
      proof: async () => ({ allowed: true, reason: "proof-unavailable" }),
    });

    await b.onNodeEntry(node("code-review", "in-review"));

    expect(moveTask).toHaveBeenCalledTimes(1);
    expect(b.currentColumn()).toBe("in-review");
  });
});

describe("exemptions and wiring absence (RUFU-516)", () => {
  it("an unwired provider means no door — the crossing is byte-identical to the pre-fix shape", async () => {
    const moveTask = vi.fn(async () => {});
    const { b, audits } = boundary({ initialColumn: "in-progress", moveTask });

    await b.onNodeEntry(node("code-review", "in-review"));

    expect(moveTask).toHaveBeenCalledTimes(1);
    expect(b.currentColumn()).toBe("in-review");
    expect(audits.some((e) => (e as { type: string }).type === "task:column-entry-refused-review-role")).toBe(false);
  });

  it("a card already standing in review is never newly refused — same-column entry never consults the proof", async () => {
    const moveTask = vi.fn(async () => {});
    const proof = vi.fn(async () => REFUSAL);
    const { b } = boundary({ initialColumn: "in-review", moveTask, proof });

    await b.onNodeEntry(node("code-review-rerun", "in-review"));

    expect(proof).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();
    expect(b.currentColumn()).toBe("in-review");
  });

  it("a crossing into a non-review column never consults the proof", async () => {
    const moveTask = vi.fn(async () => {});
    const proof = vi.fn(async () => REFUSAL);
    const { b } = boundary({ initialColumn: "in-review", moveTask, proof });

    // wip is not a review-role column; the guard must not spend a measurement on it.
    await b.onNodeEntry(node("execute-rerun", "in-progress"));

    expect(proof).not.toHaveBeenCalled();
    expect(moveTask).toHaveBeenCalledTimes(1);
    expect(b.currentColumn()).toBe("in-progress");
  });
});