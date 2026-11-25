/*
FNXC:WorkflowTaskCancellation 2026-07-30-23:20 (PR #2705 review — greptile):

THE OPERATOR HARD CANCEL MUST FIRE ON A WORKFLOW THAT HAS NO HOLD COLUMN.

`moveTaskInternal`'s two hard-cancel guards resolved their target as
`moveLifecycle?.hold ?? "todo"`. A workflow may legitimately declare an INTAKE column and no hold
column — Coding (Ideas)'s `ideas` lane is the shipped example — and then `"todo"` names a column
that workflow does not declare. The comparison never matches, so the card moves while its merge
request stays live and its active work items are never cancelled.

That is a cancellation contract failing OPEN, which is the worst direction available: the operator
sees the card parked and believes the work stopped.

WHY A LIVE STORE. The bug is in which column id the guard compares against, and that id comes from
the task's own persisted workflow. A mock that hands back a lifecycle struct would be asserting my
own assumption about what `resolveLifecycleColumns` returns for an intake-only lineage — the exact
substitution that has produced vacuous tests all through this program. This drives a real
PostgreSQL store and a real workflow definition, and asserts on OBSERVED PERSISTED STATE.

WHAT IS ASSERTED. The completion-handoff marker is cleared only inside the guarded block, so it is
a precise witness that the block ran. Reverting the production fallback to `?? "todo"` leaves the
marker in place and fails this test.

LANE. `.pg.test.ts`, skipped by `pgDescribe` when no PostgreSQL is reachable, so the merge gate is
unaffected. Throwaway per-file database; never port 4040.
*/
import { beforeAll, beforeEach, afterEach, afterAll, expect, it } from "vitest";
import "@fusion/core"; // registers the built-in column traits

import { pgDescribe, createSharedPgTaskStoreTestHarness } from "../../__test-utils__/pg-test-harness.js";

pgDescribe("operator hard cancel on a workflow with an intake lane and no hold lane", () => {
  const harness = createSharedPgTaskStoreTestHarness({ prefix: "fusion_moves_intake_cancel" });

  beforeAll(harness.beforeAll);
  afterAll(harness.afterAll);
  beforeEach(async () => { await harness.beforeEach(); });
  afterEach(async () => { await harness.afterEach(); });

  /** Intake, wip, review, complete — deliberately NO hold column, and no legacy ids. */
  async function intakeOnlyWorkflow(store: ReturnType<typeof harness.store>) {
    return store.createWorkflowDefinition({
      name: "intake-only",
      ir: {
        version: "v2",
        name: "intake-only",
        columns: [
          { id: "inbox", name: "Inbox", traits: [{ trait: "intake" }] },
          { id: "signoff", name: "Signoff", traits: [{ trait: "merge" }] },
          { id: "building", name: "Building", traits: [{ trait: "wip" }] },
          { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
        ],
        nodes: [{ id: "start", kind: "start", column: "inbox" }, { id: "end", kind: "end", column: "shipped" }],
        edges: [{ from: "start", to: "end" }],
      },
    } as never);
  }

  /*
  FNXC:IntakeOnlyHardCancel 2026-11-23-12:49 (RUFU-998):
  A REVIEW LANE IS REACHED BY WALKING THE EDGES, NOT BY NAMING IT.

  This fixture used to place its card with one call, `moveTask(task.id, "signoff", { bypassGuards: true })`,
  on the belief that `bypassGuards` clears the way. It does not: the adjacency skip-list is
  `recoveryRehome` and `terminalFailureApplySameColumn` (`task-store/moves.ts:762-767`, whose own
  comment names exactly those two), and the rejection this file lost named `bypassGuards: true` on its
  way out — `Invalid transition: 'inbox' -> 'signoff'. Valid targets: building`.

  The edge is missing because of a merge this workflow provokes. `intake: ["hold"]` resolves through
  `const planning = hold ?? intake` (`workflow-transitions.ts:111`), and with no hold column declared
  both roles land on `inbox`, so intake's one target is a SELF-EDGE, dropped at
  `workflow-transitions.ts:141`. Read as `hold`, the same column yields `wip` and `intake`, which is
  why the store offers `building` and nothing else. From `building` the wip role reaches
  `review | hold | intake | complete`, so `signoff` is one legitimate step away rather than zero.

  The card's open question — whether `inbox`/`signoff` are a lifecycle vocabulary that stopped being
  known — is answered here: they are this file's own invented column ids, adjacency has been enforced
  here since before the file existed (the live condition is `3143f9536f`, 2026-08-10; the file is
  `58244ab3c5`, 2026-10-04), and the dashboard's move menu is served from the same
  `resolveAllowedColumns` (`types/board/board-config.ts:243-246`), so no surface ever offered this
  teleport and nothing user-facing regressed. It was a test that had never matched the matrix.
  */
  async function moveToReviewLane(store: ReturnType<typeof harness.store>, taskId: string): Promise<void> {
    // intake -> wip -> review: two edges this workflow's own traits declare.
    await store.moveTask(taskId, "building" as never, { bypassGuards: true } as never);
    await store.moveTask(taskId, "signoff" as never, { bypassGuards: true } as never);
  }

  it("clears the completion-handoff marker when the operator parks a review card in the INTAKE lane", async () => {
    const store = harness.store();
    const definition = await intakeOnlyWorkflow(store);
    const task = await store.createTask({ description: "intake-only card", workflowId: definition.id } as never);

    await moveToReviewLane(store, task.id);

    await store.setCompletionHandoffAcceptedMarker(task.id, { source: "test" });
    expect(await store.getCompletionHandoffAcceptedMarker(task.id)).not.toBeNull();

    /*
    The operator hard cancel: review -> the pre-implementation lane, by USER.

    `signoff -> inbox` is adjacency-legal on this lineage — the merge role's targets are
    `intake | hold`, and intake lands on `inbox` — so the cancel under test needs no adjacency help and
    is issued without `bypassGuards`, exactly as an operator's drag arrives. What `bypassGuards` still
    carries on the way IN is the trait/role guards along the path, a DIFFERENT question from the
    side-effect contract asserted below: which column id the cancel compares against.
    */
    await store.moveTask(task.id, "inbox" as never, { moveSource: "user" } as never);

    store.taskCache.delete(task.id);
    expect((await store.getTask(task.id)).column).toBe("inbox");
    /*
    The witness. With the pre-fix `?? "todo"` fallback this guard never matched on this lineage, so
    the marker survived and the merge request was left running behind a card the operator had
    already parked.
    */
    expect(await store.getCompletionHandoffAcceptedMarker(task.id)).toBeNull();
  });

  it("rejects an ENGINE move into intake without clearing the handoff marker", async () => {
    /*
    FNXC:WorkflowTaskCancellation 2026-10-04-12:07:
    The paired negative must respect lifecycle containment: automatic moves may not target
    intake. The rejected engine rebound must also leave the operator-only cancel witness intact.
    */
    const store = harness.store();
    const definition = await intakeOnlyWorkflow(store);
    const task = await store.createTask({ description: "engine rebound card", workflowId: definition.id } as never);

    await moveToReviewLane(store, task.id);
    await store.setCompletionHandoffAcceptedMarker(task.id, { source: "test" });

    await expect(
      store.moveTask(task.id, "inbox" as never, { moveSource: "engine", recoveryRehome: true, bypassGuards: true } as never),
    ).rejects.toThrow("Automatic moves may not target the intake lifecycle role");

    expect(await store.getCompletionHandoffAcceptedMarker(task.id)).not.toBeNull();
  });
});
