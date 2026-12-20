import { describe, expect, it } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import { BLOCKING_TASK_STATUSES, HARD_BLOCKING_TASK_STATUSES } from "../merge/task-merge.js";

/*
FNXC:OutsideWorkflowClosure 2026-12-15-04:40 (RUFU-1373):
The `recordOnly` gap RUFU-1405 left. A card already standing in its complete lane with a blocking
status (the finalize-park shape: `status: "failed"` + `AI merge finalization blocked ...` prose) and
no pause got the closure record but KEPT the stale `failed` stamp, because the record-only write
spread only the three pause clears and all three are empty for a non-paused row. RUFU-1405's
record-based door discharge delivered the CROSSING case (the record stamped on the move draft
discharges `getTaskMergeBlocker`'s blocking-status arm, and `clearDoneTransientFields` clears the
mirror on the Draft); this file pins the write shape that completes the same invariant for the
record-only shape: the record and the cleared mirror land in ONE `updateTask`, and nothing else on
the row changes.

The vocabulary under test is imported, never restated (AGENTS.md: the matcher consumes the SAME
exported literal the producer writes): `failed` is a HARD member, `queued` is BLOCKING but not HARD,
`awaiting-inspection` is HARD, and `"blocked"` is in neither set — a non-blocking status gains no
clear, so the no-churn control asserts no `status`/`error` key is even present.
*/

const { closeTaskOutsideWorkflowImpl } = await import("../task-store/closure-ops.js");
const { OUTSIDE_WORKFLOW_CLOSURE_KEY } = await import("../workflows/closure-disposition.js");

const CARD = "RUFU-1373";
/** The resolved trunk ref and the attributed trunk commit the delivery-gate fixtures answer with. */
const TRUNK_SHA = "3333333333333333333333333333333333333333";
const PROOF_SHA = "4444444444444444444444444444444444444444";
const FINALIZE_PARK_ERROR = `AI merge finalization blocked for ${CARD}: completion-claim-evidence-unproven: cited commit ${CARD} is not an ancestor of the integration ref`;
const OPERATOR = { principal: "operator-test", actorKind: "operator" as const };

interface Script {
  /** A card already standing in its complete lane exercises the record-only write shape. */
  alreadyDone?: boolean;
  /** The engine status mirror the closure must discharge, if any. */
  status?: string;
  /** The operator's own hold: an absolute refusal. */
  userPaused?: boolean;
  /*
  FNXC:OutsideWorkflowClosure 2026-12-20-01:20 (RUFU-1279):
  Which delivery tier this SUCCESS case states. Every git read defaults to "truthful about an
  unproven card" (unreadable); a success case opts into `attributed-trunk-commit` and only then do
  the delivery-gate reads answer — a fixture that defaulted to proof would teach the next author
  that branch containment is the contract.
  */
  deliveryProof?: "attributed-trunk-commit";
}

function buildTask(script: Script = {}): Task {
  return {
    id: CARD,
    title: "Delivered by hand, stamped failed by the finalize park",
    column: script.alreadyDone ? "done" : "in-review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    ...(script.status === undefined ? {} : { status: script.status, error: FINALIZE_PARK_ERROR }),
    ...(script.userPaused ? { userPaused: true } : {}),
    comments: [{ id: "cmt-1373", text: "close it, delivered by hand", author: "user", origin: "operator-terminal", createdAt: "2026-12-15T04:00:00.000Z" }],
    mergeRetries: 3,
    mergeDetails: { mergeConfirmed: true, mergedAt: "2026-12-05T19:07:17.000Z" },
  } as unknown as Task;
}

function buildStore(script: Script = {}) {
  /** Ordered so the ONE-write invariant is itself the assertion. */
  const sequence: Array<Record<string, unknown>> = [];
  let current = buildTask(script);
  const store = {
    asyncLayer: { db: {}, projectId: "proj_runfusion" },
    async getTask() {
      return current;
    },
    async moveTask(_id: string, toColumn: string, options?: Record<string, unknown>) {
      sequence.push({ op: "move", toColumn, ...options });
      current = { ...current, column: toColumn };
      return current;
    },
    async updateTask(_id: string, updates: Record<string, unknown>) {
      sequence.push({ op: "update", ...updates });
      const patch = (updates as { sourceMetadataPatch?: Record<string, unknown> }).sourceMetadataPatch ?? {};
      current = { ...current, ...updates, sourceMetadata: { ...(current.sourceMetadata ?? {}), ...patch } };
      return current;
    },
    async logEntryOnce(_id: string, input: { action: string }) {
      sequence.push({ op: "history", action: input.action });
      return true;
    },
    async logEntry(_id: string, action: string) {
      sequence.push({ op: "history", action });
      return current;
    },
    async getSettings() {
      return { defaultAgentPermissionPolicy: undefined };
    },
    getTaskWorkflowSelection() {
      return undefined;
    },
    async getWorkflowDefinition() {
      return undefined;
    },
    getIntakeOwnerAgentStore() {
      return { async getAgent() { return null; } };
    },
    // FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077): the closure probes now ride the argv
    // seam. Every read defaults to the unreadable-repo refusal; a success case states its
    // delivery tier through script.deliveryProof and only then do the delivery-gate reads answer.
    async runGitArgvCommand(args: readonly string[]) {
      const command = args.join(" ");
      if (script.deliveryProof === "attributed-trunk-commit") {
        // The card records no base candidates, so the ONE existing base authority
        // (resolveIntegrationBase) can only resolve origin/HEAD. The bounded trunk window then
        // carries the commit structurally attributed to this card id (RUFU-594 shapes).
        if (command.includes("rev-parse --verify") && command.includes("origin/HEAD")) {
          return { exitCode: 0, stdout: TRUNK_SHA, timedOut: false, bufferExceeded: false };
        }
        if (command.includes("log -n 500")) {
          const stdout = `${PROOF_SHA}\x1ffeat(${CARD}): delivered by hand\x1fFusion-Task-Id: ${CARD}\x1e`;
          return { exitCode: 0, stdout, timedOut: false, bufferExceeded: false };
        }
      }
      return { exitCode: 128, stdout: "", timedOut: false, bufferExceeded: false };
    },
  };
  return { store: store as unknown as TaskStore, sequence };
}

function attempt() {
  return {
    taskId: CARD,
    reason: "delivered by hand outside the workflow; the finalize park is stale",
    actor: OPERATOR,
    authorization: { operatorCommentId: "cmt-1373" },
  } as Parameters<typeof closeTaskOutsideWorkflowImpl>[1];
}

describe("BLOCKING_TASK_STATUSES vocabulary — the closure clear keys on it, it authors no list of its own", () => {
  it("classifies the finalize-park statuses the closure contract names", () => {
    expect(BLOCKING_TASK_STATUSES.has("failed")).toBe(true);
    expect(HARD_BLOCKING_TASK_STATUSES.has("failed")).toBe(true);
    // queued is blocking (a card the scheduler placed is not final) but NOT hard.
    expect(BLOCKING_TASK_STATUSES.has("queued")).toBe(true);
    expect(HARD_BLOCKING_TASK_STATUSES.has("queued")).toBe(false);
    expect(HARD_BLOCKING_TASK_STATUSES.has("awaiting-inspection")).toBe(true);
    // "blocked" is in neither set: a non-blocking status gains no clear, so the no-churn shape is real.
    expect(BLOCKING_TASK_STATUSES.has("blocked")).toBe(false);
    expect(HARD_BLOCKING_TASK_STATUSES.has("blocked")).toBe(false);
  });
});

describe("closeTaskOutsideWorkflow - the recordOnly write discharges the blocking status mirror in the SAME updateTask", () => {
  it("carries the record AND the cleared status/error in one write for a failed card already in its complete lane", async () => {
    const { store, sequence } = buildStore({ alreadyDone: true, status: "failed", deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    if (!result.closed) return;
    expect(result.recordOnly).toBe(true);
    // ONE write: the record and the discharged mirror must not split into two calls.
    const writes = sequence.filter((entry) => entry.op === "update");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      status: null,
      error: null,
      sourceMetadataPatch: expect.objectContaining({ [OUTSIDE_WORKFLOW_CLOSURE_KEY]: expect.anything() }),
    });
    // The record is the closure's own: same reason, no invented proof.
    const patch = writes[0].sourceMetadataPatch as Record<string, { reason: string; proof: readonly unknown[]; delivery?: { tier: string } }>;
    expect(patch[OUTSIDE_WORKFLOW_CLOSURE_KEY].reason).toBe(attempt().reason);
    // RUFU-1279: the record states WHICH tier proved delivery.
    expect(patch[OUTSIDE_WORKFLOW_CLOSURE_KEY].delivery?.tier).toBe("attributed-trunk-commit");
    // Clear NOTHING else: no pause fields, no checkout, no merge budget, no approval hold.
    for (const forbidden of ["paused", "pausedReason", "userPaused", "externalBlock", "worktree", "mergeRetries", "awaitingApprovalReason"]) {
      expect(writes[0]).not.toHaveProperty(forbidden);
    }
    // The merge budget is never the price of a close: fn task retry's reset must not ride along.
    expect((result.task as Task).mergeRetries).toBe(3);
  });

  it("writes no status/error keys at all for a card whose status is not blocking", async () => {
    const { store, sequence } = buildStore({ alreadyDone: true, deliveryProof: "attributed-trunk-commit" });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(true);
    const writes = sequence.filter((entry) => entry.op === "update");
    expect(writes).toHaveLength(1);
    // The no-churn control: a card with no blocking status must not change even a field's worth.
    expect(writes[0]).not.toHaveProperty("status");
    expect(writes[0]).not.toHaveProperty("error");
    expect(writes[0]).toMatchObject({
      sourceMetadataPatch: expect.objectContaining({ [OUTSIDE_WORKFLOW_CLOSURE_KEY]: expect.anything() }),
    });
  });

  it("never clears a status the operator paused the card over", async () => {
    const { store, sequence } = buildStore({ alreadyDone: true, status: "failed", userPaused: true });

    const result = await closeTaskOutsideWorkflowImpl(store, attempt());

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    expect(sequence).toHaveLength(0);
  });
});