// @vitest-environment node
/*
FNXC:OutsideWorkflowClosure 2026-12-15-04:40 (RUFU-1373):
A/B evidence for the closure status-mirror class, driven through a real TaskStore on the PostgreSQL
harness (the real storage path; SQLite runtime support was removed). The measured case (RUFU-780,
2026-12-05) was an authorized closure of a delivered card dying at the lane crossing with
`Cannot move <id> to 'done': task is marked 'failed': AI merge finalization blocked ...`, the only
lever being `fn task retry`, which also zeroed `merge_retries` from 3 to 0. RUFU-1405 delivered the
CROSSING case (the record stamped on the move draft discharges `getTaskMergeBlocker`'s blocking-status
arm, and `clearDoneTransientFields` clears the mirror before the transaction persists); RUFU-1144's
record-on-draft plus that clear mean a crossing close lands with the mirror cleared and the merge
budget untouched. What survives to this card is the `recordOnly` shape: a card already standing in
its complete lane writes the record but kept `status: "failed"` forever, and the History line never
named the discharged mirror.

Lane honesty: this file measures whichever of the three dispositions `PG_LANE.disposition` answers
(`run` / `refuse` / `skip`) at process start; a green lane that skipped every case is NOT evidence
(AGENTS.md, PostgreSQL naming contract). The disposition is reported in the task log, not implied.

The `recordOnly` case below gives that shape a lawful door; it does NOT repair RUFU-444's existing
`done` + `failed` rows — that backfill is owned elsewhere.
*/
import { afterEach, beforeEach, describe, expect, it, beforeAll, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../__test-utils__/pg-test-harness.js";
import { resolveDefaultWorkflowIr } from "../workflows/builtin-workflows.js";
import { resolveLifecycleColumns } from "../workflows/workflow-lifecycle-traits.js";
import { readTaskLogEntries, taskLogProjectId } from "../task-store/task-log-entries.js";
import { readOutsideWorkflowClosure, OUTSIDE_WORKFLOW_CLOSURE_KEY } from "../workflows/closure-disposition.js";
import { getTaskMergeBlocker } from "../merge/task-merge.js";
import { isZeroCommitWorkspaceLandPark } from "../merge/zero-commit-landing-proof.js";
import type { Task, TaskStore } from "../types.js";

const DEFAULT_IR = resolveDefaultWorkflowIr();
const COMPLETE = resolveLifecycleColumns(DEFAULT_IR)?.complete ?? "done";
const FINALIZE_PARK_TAIL = "completion-claim-evidence-unproven: cited commit is not an ancestor of the integration ref";
const FINALIZE_PARK_ERROR = `AI merge finalization blocked for <id>: ${FINALIZE_PARK_TAIL}`;
const REQUIRED_GATE = { requiredPreMergeStepIds: new Set(["code-review"]) };
/*
FNXC:OutsideWorkflowClosure 2026-12-20-01:25 (RUFU-1279):
Real-store fixtures cannot stub git, so the delivery gate's tier (i)/(ii) reads answer whatever the
worktree repository holds — and a fixture card records no branch and no attribution. The lawful door
is tier (iii): the actor NAMES the deliverable and the probe reads it through the store itself
(`cardDocumentKey`), the intended primary population for the content-probe tier. The fixture writes
that document itself.
*/
const DELIVERY_DOC_KEY = "delivery-report";

/** A row snapshot comparable across calls: everything except the clock the closure itself may bump
 *  and the derived stall badge, whose `observedAt` is recomputed on every read of a blocked row. */
function rowFingerprint(task: Task): Record<string, unknown> {
  const { updatedAt: _updatedAt, stallReason: _stallReason, ...rest } = task as Task & { updatedAt?: string };
  return rest as Record<string, unknown>;
}

pgDescribe("closeTaskOutsideWorkflow discharges the engine status mirror in every shape (real store)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "rufu1373_closure_mirror",
    projectId: "proj_rufu1373_closure",
  });
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /**
   * Seed the durable human authorization the ladder requires and place the card in the lane under
   * test. Placement uses the mover's own recovery verb (`recoveryRehome` skips adjacency), never a
   * raw column write, so the fixture never lands a card in a lane the product could not put it in
   * (the trick `closure-preflight-adjacency.pg.test.ts` established).
   */
  async function failedCardInLane(store: TaskStore, column: string): Promise<{ task: Task; commentId: string }> {
    const created = await store.createTask({ description: "Delivered by hand, stamped failed by the finalize park" });
    // RUFU-1279: the card's named deliverable, read back by the content-probe tier at close time.
    await store.upsertTaskDocument(created.id, { key: DELIVERY_DOC_KEY, content: "Delivered by hand; the finalize park is stale." });
    // RUFU-1269: the seeded authorization must be a PROVEN operator note — a no-origin row refuses the gate.
    const commented = await store.addTaskComment(created.id, `close ${created.id}, I shipped it by hand`, "user", undefined, "operator-terminal");
    const comment = (commented.comments ?? []).at(-1);
    expect(comment?.id).toBeTruthy();
    await store.moveTask(created.id, column as Task["column"], { recoveryRehome: true, moveSource: "engine" });
    await store.updateTask(created.id, {
      status: "failed",
      error: FINALIZE_PARK_ERROR,
      mergeRetries: 3,
      mergeDetails: { mergeConfirmed: true, mergedAt: "2026-12-05T19:07:17.000Z" },
    });
    const placed = await store.getTask(created.id);
    expect(placed?.column).toBe(column);
    expect(placed?.status).toBe("failed");
    return { task: placed!, commentId: comment!.id };
  }

  function closeInput(taskId: string, commentId: string) {
    return {
      taskId,
      reason: "delivered by hand outside the workflow; the finalize park on this card is stale",
      actor: { principal: "operator-test", actorKind: "operator" as const },
      authorization: { operatorCommentId: commentId },
      deliveryProbe: { cardDocumentKey: DELIVERY_DOC_KEY },
    } as const;
  }

  it("crossing positive: a stamped-failed card in a review lane closes with the mirror cleared and the merge budget untouched", async () => {
    const store = h.store();
    const { task, commentId } = await failedCardInLane(store, "in-review");
    const before = await store.getTask(task.id);

    const result = await store.closeTaskOutsideWorkflow(closeInput(task.id, commentId));

    // The assertion is the refusal object when it fails: a bare `closed: false` would let the next
    // drift hide behind a code nobody can act on.
    expect(result).toMatchObject({ closed: true });
    if (!result.closed) return;
    const closed = await store.getTask(task.id);
    expect(closed?.column).toBe(COMPLETE);
    // The discharged mirror is GONE in the closure's own write — not left wearing the badge.
    expect(closed?.status ?? null).toBeNull();
    expect(closed?.error ?? null).toBeNull();
    // The retry budget is never the price of a close: fn task retry's reset must not ride along.
    expect(closed?.mergeRetries).toBe(3);
    // Discharge, never fabrication: merge evidence and gate rows come out byte-identical.
    expect(closed?.mergeDetails ?? null).toEqual(before?.mergeDetails ?? null);
    expect(closed?.workflowStepResults ?? []).toEqual(before?.workflowStepResults ?? []);
    // The record carries the closure's own reason and proof, readable through the validated reader.
    const record = readOutsideWorkflowClosure(closed!);
    expect(record?.reason).toBe(closeInput(task.id, commentId).reason);
    expect(record?.proof).toEqual(result.record.proof);
    // RUFU-1279: the record states WHICH tier proved delivery — here the named content probe.
    expect(record?.delivery?.tier).toBe("content-probe");
    expect(closed?.sourceMetadata?.[OUTSIDE_WORKFLOW_CLOSURE_KEY]).toBeDefined();
  });

  it("recordOnly: a card already in its complete lane sheds the stale mirror in the same write that records the closure", async () => {
    const store = h.store();
    // Placement into the complete lane uses the mover's own recovery verb, then the stamp is applied;
    // from here the card stands in `done` exactly like RUFU-444's population did.
    const { task, commentId } = await failedCardInLane(store, "in-review");
    await store.moveTask(task.id, COMPLETE, { recoveryRehome: true, moveSource: "engine" });
    // The move into the complete lane runs `clearDoneTransientFields`, so the finalize stamp is
    // re-authored AFTER the placement: the card then stands in `done` wearing exactly the badge
    // RUFU-444's population wore.
    await store.updateTask(task.id, { status: "failed", error: FINALIZE_PARK_ERROR });
    const before = await store.getTask(task.id);
    expect(before?.column).toBe(COMPLETE);
    expect(before?.status).toBe("failed");

    const result = await store.closeTaskOutsideWorkflow(closeInput(task.id, commentId));

    expect(result).toMatchObject({ closed: true, recordOnly: true });
    if (!result.closed) return;
    const closed = await store.getTask(task.id);
    expect(closed?.status ?? null).toBeNull();
    expect(closed?.error ?? null).toBeNull();
    expect(readOutsideWorkflowClosure(closed!)?.reason).toBe(closeInput(task.id, commentId).reason);
    // Unchanged evidence: the close costs nothing extra.
    expect(closed?.mergeRetries).toBe(3);
    expect(closed?.mergeDetails ?? null).toEqual(before?.mergeDetails ?? null);
    expect(closed?.workflowStepResults ?? []).toEqual(before?.workflowStepResults ?? []);
  });

  it("History: the closure line names the discharged status mirror by its status value, never the error prose", async () => {
    const store = h.store();
    const { task, commentId } = await failedCardInLane(store, "in-review");
    await store.moveTask(task.id, COMPLETE, { recoveryRehome: true, moveSource: "engine" });
    // Same re-stamp as the recordOnly case: the badge must be on the row when the closure reads it.
    await store.updateTask(task.id, { status: "failed", error: FINALIZE_PARK_ERROR });

    const result = await store.closeTaskOutsideWorkflow(closeInput(task.id, commentId));
    expect(result).toMatchObject({ closed: true });

    const entries = await readTaskLogEntries(h.layer().db as never, taskLogProjectId(h.layer()), task.id);
    const history = entries.map((entry) => entry.action).join("\n");
    // The mirror is named by its status value only ...
    expect(history).toContain("stale engine status mirror 'failed'");
    // ... and the finalize park's prose never enters the History line.
    expect(history).not.toContain(FINALIZE_PARK_TAIL);
    expect(history).not.toContain("AI merge finalization blocked");
  });

  it("negative: a card with no carrier is refused before any write and the board stays byte-identical", async () => {
    const store = h.store();
    const { task } = await failedCardInLane(store, "in-review");
    const before = await store.getTask(task.id);

    const result = await store.closeTaskOutsideWorkflow({
      taskId: task.id,
      reason: "delivered by hand outside the workflow",
      actor: { principal: "operator-test", actorKind: "operator" },
      authorization: {},
    });

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("authorization-reference-missing");
    const after = await store.getTask(task.id);
    expect(after?.column).toBe("in-review");
    expect(readOutsideWorkflowClosure(after!)).toBeNull();
    expect(rowFingerprint(after!)).toEqual(rowFingerprint(before!));
  });

  it("negative: the operator's own pause is never lifted over the operator's own order", async () => {
    const store = h.store();
    const { task, commentId } = await failedCardInLane(store, "in-review");
    // The operator's hold is authored through the pause seam: a generic `updateTask` patch does NOT
    // persist `userPaused`, so seeding it there would stage a hold the row never carried.
    await store.pauseTask(task.id, true, undefined, { userPaused: true });
    const before = await store.getTask(task.id);
    // Fixture honesty: the hold must be on the row before the closure is asked about it.
    expect(before?.userPaused).toBe(true);

    const result = await store.closeTaskOutsideWorkflow(closeInput(task.id, commentId));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("operator-held");
    const after = await store.getTask(task.id);
    expect(after?.column).toBe("in-review");
    expect(readOutsideWorkflowClosure(after!)).toBeNull();
    expect(rowFingerprint(after!)).toEqual(rowFingerprint(before!));
  });

  it("no churn: a non-blocking status closes and changes no merge evidence", async () => {
    const store = h.store();
    // "blocked" is in neither BLOCKING_TASK_STATUSES nor HARD_BLOCKING_TASK_STATUSES, so the fix
    // must not gain a clear for it; the closure still lands the card.
    const created = await store.createTask({ description: "Delivered by hand, no blocking stamp" });
    // RUFU-1279: the named deliverable for the content-probe tier (see DELIVERY_DOC_KEY).
    await store.upsertTaskDocument(created.id, { key: DELIVERY_DOC_KEY, content: "Delivered by hand; no blocking stamp." });
    // RUFU-1269: the seeded authorization must be a PROVEN operator note — a no-origin row refuses the gate.
    const commented = await store.addTaskComment(created.id, `close ${created.id}, I shipped it by hand`, "user", undefined, "operator-terminal");
    const comment = (commented.comments ?? []).at(-1);
    await store.moveTask(created.id, "in-review", { recoveryRehome: true, moveSource: "engine" });
    await store.updateTask(created.id, {
      status: "blocked",
      error: "waiting on a dependency",
      mergeRetries: 3,
      mergeDetails: { mergeConfirmed: true, mergedAt: "2026-12-05T19:07:17.000Z" },
    });
    const before = await store.getTask(created.id);

    const result = await store.closeTaskOutsideWorkflow({
      taskId: created.id,
      reason: "delivered by hand outside the workflow",
      actor: { principal: "operator-test", actorKind: "operator" },
      authorization: { operatorCommentId: comment!.id },
      deliveryProbe: { cardDocumentKey: DELIVERY_DOC_KEY },
    });

    expect(result).toMatchObject({ closed: true });
    const closed = await store.getTask(created.id);
    expect(closed?.column).toBe(COMPLETE);
    expect(closed?.mergeRetries).toBe(3);
    expect(closed?.mergeDetails ?? null).toEqual(before?.mergeDetails ?? null);
    expect(closed?.workflowStepResults ?? []).toEqual(before?.workflowStepResults ?? []);
  });

  it("door stays whole: a plain hand drag of a failed card into the complete lane still refuses without a record", async () => {
    const store = h.store();
    const { task } = await failedCardInLane(store, "in-review");

    await expect(store.moveTask(task.id, COMPLETE, { moveSource: "user" })).rejects.toThrow(
      /task is marked 'failed'/,
    );
    const after = await store.getTask(task.id);
    expect(after?.column).toBe("in-review");
    expect(readOutsideWorkflowClosure(after!)).toBeNull();
  });

  it("non-vacuity: the door genuinely refuses this shape without a record and no carve-out waives it", async () => {
    const failedRow = {
      id: "RUFU-1373-fixture",
      column: "in-review",
      status: "failed",
      error: FINALIZE_PARK_ERROR,
      mergeDetails: { mergeConfirmed: true },
      sourceMetadata: {},
    } as unknown as Task;
    expect(getTaskMergeBlocker(failedRow, REQUIRED_GATE)).toContain("task is marked 'failed'");
    // The workspace no-commit waiver must not accidentally excuse the finalize park sentence either.
    expect(isZeroCommitWorkspaceLandPark(failedRow)).toBe(false);
  });
});