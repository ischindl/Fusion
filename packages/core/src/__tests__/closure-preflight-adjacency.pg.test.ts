// @vitest-environment node
/*
FNXC:OutsideWorkflowClosure 2026-12-02-10:19 (RUFU-1144 — found by trying to close RUFU-1144 itself):
The disposition RUFU-1144 delivered was advertised as "resolvable from ANY source lane", and it was not:

    Operator request (verbatim, 2026-12-02, direct chat): "myslim ze kartu 1144 mozes zavriet - bola uz
    riesena mimo dosku"
    Refusal measured calling the shipped verb: `Cannot move RUFU-1144 to 'done': workflow move policy
    preflight is stale`, twice, with `The board recorded nothing.`

Root cause is a guard exemption stated on ONE side of a two-part move. `moveTaskInternalImpl` exempts a
closure crossing from column-graph adjacency; `prepareWorkflowMovePolicyPreflightImpl` runs BEFORE it and
stamps the signature the mover then validates, and it had no such exemption — it bailed to `undefined` on
its own adjacency test. Measured on `resolveDefaultWorkflowIr()`: `resolveAllowedColumns(ir, "todo")` is
`["in-progress"]`, so `todo → done` is not adjacent. The mover therefore skipped adjacency, did NOT skip
the move-policy check (`shouldSkipWorkflowMovePolicies` is false for `moveSource: "user"`), found no
preflight, and threw a sentence about a stale cache. Consequence: the tool that exists to retire a card
found in `todo` could only close a card already adjacent to `done`.

WHY A REAL STORE, AFTER FIVE FILES OF STAND-INS. `closure-no-fabricated-evidence.test.ts` and its siblings
stub `moveTask`, so the ladder's write was never driven through the mover that refuses it — the card's own
suite could not have caught this. SQLite runtime support was removed (VAL-REMOVAL-005), so the PostgreSQL
harness IS the real storage path: this file drives a live `TaskStore` through `closeTaskOutsideWorkflow`
end to end, and asserts the invariant over EVERY lane of the default workflow rather than only the
reported `todo` reproduction (AGENTS.md → Fix the Invariant, Not the Repro). The harness is project-bound
because an unbound writer aborts the Patchnode transaction on any move into `done` (FN-227).

Surface enumeration for the invariant "the preflight and the mover exempt the SAME crossing":
 - `prepareWorkflowMovePolicyPreflightImpl` — the half that had no exemption at all (the bug);
 - `moveTaskInternalImpl`'s adjacency guard — the half that had it, now via the imported predicate;
 - `isOutsideWorkflowClosureCrossing` in `workflow-transitions.ts` — the single authority both import;
 - every source lane of `resolveDefaultWorkflowIr()` (`triage`, `todo`, `in-progress`, `in-review`), not
   just the one that reproduced;
 - the negative controls below, which are what make the exemption mean "the record authorized it" rather
   than "adjacency is dead" — a bare `todo → done` move must still refuse as an invalid transition, and a
   closure aimed at a NON-complete column must still refuse too.
*/
import { afterEach, beforeEach, describe, expect, it, beforeAll, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../__test-utils__/pg-test-harness.js";
import { resolveAllowedColumns, isOutsideWorkflowClosureCrossing } from "../workflows/workflow-transitions.js";
import { resolveDefaultWorkflowIr } from "../workflows/builtin-workflows.js";
import { resolveLifecycleColumns } from "../workflows/workflow-lifecycle-traits.js";
import {
  OUTSIDE_WORKFLOW_CLOSURE_KEY,
  type OutsideWorkflowClosureRecord,
} from "../workflows/closure-disposition.js";
import type { Task, TaskStore, WorkflowStepResult } from "../types.js";

const DEFAULT_IR = resolveDefaultWorkflowIr();
const COMPLETE = resolveLifecycleColumns(DEFAULT_IR)?.complete ?? "done";
/*
FNXC:OutsideWorkflowClosure 2026-12-20-01:25 (RUFU-1279):
These cases drive a REAL TaskStore, so no git read can be stubbed: the delivery gate's tier (i)/(ii)
reads run against whatever the worktree repository happens to hold, and a fixture card records no
branch and no attribution. The lawful door for a fixture is tier (iii) — the actor NAMES the
deliverable and the probe reads it through the store itself (`cardDocumentKey`), which is the
intended primary population for the content-probe tier. The fixture writes that document itself.
*/
const DELIVERY_DOC_KEY = "delivery-report";

/** A record-shaped value; the predicate reads presence only, and the ladder validates the real thing. */
const RECORD = {
  kind: "delivered-outside-workflow",
  at: "2026-12-02T10:19:00.000Z",
  reason: "delivered by hand outside the workflow",
  authorizedBy: { principal: "operator-test", actorKind: "operator" },
  authorization: { operatorCommentId: "cmt-1" },
  proof: [],
} satisfies OutsideWorkflowClosureRecord;

/** Lanes a card can be found in, i.e. every non-terminal lane the default workflow declares. */
const SOURCE_LANES = ["triage", "todo", "in-progress", "in-review"];

describe("isOutsideWorkflowClosureCrossing — the exemption both halves must share", () => {
  /*
  Non-vacuity witness first: if adjacency ever became permissive the fix would be inert and this file
  would pass while proving nothing. `todo → done` MUST stay non-adjacent for the exemption to mean
  anything, and it is asserted from the same resolver the preflight calls.
  */
  it("the reported reproduction is genuinely non-adjacent in the default workflow", () => {
    expect(COMPLETE).toBe("done");
    expect(resolveAllowedColumns(DEFAULT_IR, "todo")).not.toContain(COMPLETE);
    expect(resolveAllowedColumns(DEFAULT_IR, "triage")).not.toContain(COMPLETE);
  });

  it("is true only for a recorded crossing aimed at a complete-trait column", () => {
    expect(isOutsideWorkflowClosureCrossing({ outsideWorkflowClosure: RECORD }, DEFAULT_IR, COMPLETE)).toBe(true);
    // No record → no exemption: an ordinary `todo → done` move keeps its invalid-transition refusal.
    expect(isOutsideWorkflowClosureCrossing(undefined, DEFAULT_IR, COMPLETE)).toBe(false);
    expect(isOutsideWorkflowClosureCrossing({}, DEFAULT_IR, COMPLETE)).toBe(false);
    // A record aimed at a non-complete column is not an adjacency bypass (the option cannot be reused).
    expect(isOutsideWorkflowClosureCrossing({ outsideWorkflowClosure: RECORD }, DEFAULT_IR, "in-progress")).toBe(false);
    // A column the workflow does not declare resolves to no flags, never to `complete`.
    expect(isOutsideWorkflowClosureCrossing({ outsideWorkflowClosure: RECORD }, DEFAULT_IR, "not-a-column")).toBe(false);
  });
});

pgDescribe("closeTaskOutsideWorkflow reaches the complete lane from every lane (real store)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "rufu1144_closure_preflight",
    projectId: "proj_rufu1144_closure",
  });
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /** Seed the durable human authorization the ladder requires, and place the card in the lane under test. */
  async function cardInLane(store: TaskStore, column: string): Promise<{ task: Task; commentId: string }> {
    const created = await store.createTask({ description: `Delivered outside the workflow, found in ${column}` });
    // RUFU-1279: the card's named deliverable, read back by the content-probe tier at close time.
    await store.upsertTaskDocument(created.id, { key: DELIVERY_DOC_KEY, content: `Delivered by hand; found in ${column}.` });
    // RUFU-1269: the seeded authorization must be a PROVEN operator note — a no-origin row refuses the gate.
    const commented = await store.addTaskComment(created.id, `put ${created.id} in done, I shipped it by hand`, "user", undefined, "operator-terminal");
    const comment = (commented.comments ?? []).at(-1);
    expect(comment?.id).toBeTruthy();
    // Fixture placement, not a transition: the lane a card is FOUND in is what the closure is asked
    // about, so the card is re-homed there with the mover's own recovery verb (`recoveryRehome` skips
    // adjacency, which is exactly the topology under test) instead of a raw column write that would let
    // the fixture land a card anywhere the product itself could not put it.
    await store.moveTask(created.id, column as Task["column"], { recoveryRehome: true, moveSource: "engine" });
    const placed = await store.getTask(created.id);
    expect(placed?.column).toBe(column);
    return { task: placed!, commentId: comment!.id };
  }

  for (const lane of SOURCE_LANES) {
    it(`closes a card found in '${lane}' and lands it in '${COMPLETE}'`, async () => {
      const store = h.store();
      const { task, commentId } = await cardInLane(store, lane);
      const before = await store.getTask(task.id);

      const result = await store.closeTaskOutsideWorkflow({
        taskId: task.id,
        reason: "delivered by hand outside the workflow",
        actor: { principal: "operator-test", actorKind: "operator" },
        authorization: { operatorCommentId: commentId },
        deliveryProbe: { cardDocumentKey: DELIVERY_DOC_KEY },
      });

      /*
      The assertion is the refusal sentence when it fails, because the shape of this bug was a refusal
      that named an unrelated mechanism ("preflight is stale"). A bare `closed: false` would let the next
      drift hide behind a code nobody can act on.
      */
      expect(result).toMatchObject({ closed: true });
      const closed = await store.getTask(task.id);
      expect(closed?.column).toBe(COMPLETE);
      expect(closed?.sourceMetadata?.[OUTSIDE_WORKFLOW_CLOSURE_KEY]).toBeDefined();
      // RUFU-1279: the record states WHICH tier proved delivery — here the named content probe.
      const record = closed?.sourceMetadata?.[OUTSIDE_WORKFLOW_CLOSURE_KEY] as OutsideWorkflowClosureRecord | undefined;
      expect(record?.delivery?.tier).toBe("content-probe");

      /*
      Discharge, never fabrication (RUFU-1144 acceptance criterion 3): the closure writes a decision, so
      the card's gate evidence must come out of the move byte-identical to what it was going in.
      */
      expect(closed?.workflowStepResults ?? []).toEqual(before?.workflowStepResults ?? []);
      expect(closed?.mergeDetails ?? null).toEqual(before?.mergeDetails ?? null);
    });
  }

  /*
  FNXC:GateRowRetirement 2026-12-03-17:42 (RUFU-1232):
  The reproduction this change exists for, driven through the real verb on a real store. RUFU-1232's work
  is on `main` as f3939a1318 and its card sat in `todo` carrying exactly ONE gate row: `plan-review /
  failed / REVISE` stamped `supersededAt=2026-11-29T10:23:15.326Z reason=dependency-change`. The operator
  typed `zavri RUFU-1232 aj RUFU-1154` and the closure refused: `Required workflow gate evidence is
  missing for: plan-review (pre-merge) did not approve` — while the card's own projection printed that
  same row as `superseded (not current evidence)`. One row, two answers, and the audited bypass could not
  help either because it admits only review-lane cards. Retired is now the same question as absent, so an
  authorized closure discharges it; the move-guard file holds the negative control that a plain move does
  NOT get the same pass.
  */
  it("closes a card whose ONLY gate row the engine retired, and authors no evidence doing it", async () => {
    const store = h.store();
    const { task, commentId } = await cardInLane(store, "todo");
    await store.updateTask(task.id, {
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "Plan Review",
          phase: "pre-merge",
          status: "failed",
          verdict: "REVISE",
          completedAt: "2026-11-28T20:27:35.997Z",
          supersededAt: "2026-11-29T10:23:15.326Z",
          supersededReason: "dependency-change",
        } as WorkflowStepResult,
      ],
    });
    const before = await store.getTask(task.id);
    expect(before?.workflowStepResults).toHaveLength(1);

    const result = await store.closeTaskOutsideWorkflow({
      taskId: task.id,
      reason: "delivered on main by hand while the card sat in the intake lane",
      actor: { principal: "operator-test", actorKind: "operator" },
      authorization: { operatorCommentId: commentId },
      deliveryProbe: { cardDocumentKey: DELIVERY_DOC_KEY },
    });

    // On refusal the object carries the sentence, so a failure here names WHY rather than `closed: false`.
    expect(result).toMatchObject({ closed: true });
    const closed = await store.getTask(task.id);
    expect(closed?.column).toBe(COMPLETE);
    // Discharge, not fabrication: the retired row is still there, still REVISE, still retired.
    expect(closed?.workflowStepResults ?? []).toEqual(before?.workflowStepResults ?? []);
    expect(closed?.workflowStepResults?.[0]).toMatchObject({ verdict: "REVISE", supersededAt: "2026-11-29T10:23:15.326Z" });
    expect(closed?.mergeDetails ?? null).toBeNull();
  });

  it("negative control: an ordinary move into the complete lane still refuses without a record", async () => {
    const store = h.store();
    const { task } = await cardInLane(store, "todo");
    await expect(store.moveTask(task.id, COMPLETE, { moveSource: "user" })).rejects.toThrow(
      /Invalid transition|gate.?evidence|gate-evidence/iu,
    );
    expect((await store.getTask(task.id))?.column).toBe("todo");
  });

  it("negative control: a second closure of the same card is refused, not re-written", async () => {
    const store = h.store();
    const { task, commentId } = await cardInLane(store, "todo");
    const input = {
      taskId: task.id,
      reason: "delivered by hand outside the workflow",
      actor: { principal: "operator-test", actorKind: "operator" },
      authorization: { operatorCommentId: commentId },
      deliveryProbe: { cardDocumentKey: DELIVERY_DOC_KEY },
    } as const;
    expect((await store.closeTaskOutsideWorkflow(input)).closed).toBe(true);
    const again = await store.closeTaskOutsideWorkflow(input);
    expect(again.closed).toBe(false);
    expect(again).toMatchObject({ code: "already-closed-outside-workflow" });
  });
});
