/*
FNXC:OverlapWaitRelease 2026-12-02-03:30 (RUFU-1133 — a rule-satisfied overlap wait releases its MARKER):

RUFU-1132 discharged the durable OBLIGATION of a spent file-scope wait; this file pins the other half of the
same seam — the visible MARKER. The measured residue at this base is 107 live cards whose marker names a
predecessor that is `done`, checkout-free, and carrying an attributed landed commit, i.e. a wait on which
`overlapPredecessorRelease` answers `complete` on every one of the six faces' fail-closed conjuncts. 97 of the
107 name ONE holder (`RUFU-408`), and all 107 still carry `status="queued"` — both admission gates at once —
while their episode rows sit `observed` with the delivery already captured and `revision` climbing (132–496
observed at measurement, `updated_at` seconds old) with no phase change: a writer keeps re-affirming the wait
and no pass ever answers the marker.

A green run of the existing retirement suite is NOT evidence about this class. Every fixture in
`overlap-wait-release-retired-obligation.pg.test.ts` seeds the waiter in a WIP lane (`waiterColumn ?? "in-progress"`),
whose release half is the `resumeIf` arm; the survivors wait in the intake lane with `status="queued"`, whose
release half is `values.status = null` behind `!overlapRemains && !blockedRemains`. So the shapes the
production census named are the shapes no fixture reaches, and the three durable-record states a marker can
meet are each a separate obligation:

  * pending `observed` whose snapshot already carries a concrete delivery — reconciliation writes NOTHING at
    all on that branch (no capture needed, retirement is the only writer), so the marker is the only thing
    this pass can heal and the synthetic/episode evaluation must answer on its own;
  * a TERMINAL phase (`ready` from retirement, `delivered` from execution consumption, `cancelled`) with the
    marker re-parked on top of it — the episode loop `continue`s on a terminal row BEFORE any write, so only
    the `released` map (newest-row-wins) can clear this marker, and a re-park is exactly what
    `holdRefusedAcquisition` and the classifier lanes do to a card that keeps being dispatched;
  * NO episode row at all behind a standing marker — the marker alone is the wait's visible half, so the
    synthetic-episode evaluation has to speak, or a marker whose row was cancelled/consumed out from under it
    is permanent.

Every case is driven through the PRODUCTION lane — the self-healing sweep `reconcileReleasedOverlapWaits` — and
never a private helper, because the reporter's freeze happened with the sweep running. The negative controls
(WIP-lane holder, retained checkout) are here so the fail-closed direction stays byte-for-byte: a holder that
still owns the files keeps every waiter queued.
*/

import { sql } from "drizzle-orm";
import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import * as schema from "../../postgres/schema/index.js";
import { reconcileReleasedOverlapWaits } from "../../../../engine/src/self-healing/released-overlap-waits.js";

const PROJECT_ID = "project-ow-rule-satisfied-marker";

const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_ow_marker",
  projectId: PROJECT_ID,
});

const LANDED_SHA = "e5647959d14efe75bc6f88f662d102aa994f7541";
const LANDED_PATHS = [
  "packages/engine/src/notification/mailbox-delivery.ts",
  "packages/engine/src/merge/auto-merge-finalization.ts",
];

async function setColumn(taskId: string, column: string) {
  await h.layer().db.execute(sql`UPDATE project.tasks SET "column"=${column} WHERE id=${taskId}`);
}

/**
 * Give the project a second, custom workflow and point one card at it — the exemplar pair's mismatch, in which
 * the WAITER selects `builtin:coding` while the HOLDER rests on a custom revision. `overlapPredecessorRelease`
 * must answer on the HOLDER's own vocabulary (`resolveTaskCompleteColumns` keys per id), and a release that only
 * works when both cards share a board is a release that fails on a mixed board.
 */
const CUSTOM_WORKFLOW_ID = "WF-CUSTOM";

async function addCustomWorkflow() {
  const now = new Date().toISOString();
  await h.layer().db.insert(schema.project.workflows)
    .values({
      projectId: PROJECT_ID,
      id: CUSTOM_WORKFLOW_ID,
      name: "Custom trunk",
      ir: {
        version: 2,
        columns: [
          { id: "plan", title: "Plan", traits: [{ trait: "intake" }, { trait: "hold" }] },
          { id: "code", title: "Code", traits: [{ trait: "wip" }] },
          { id: "review", title: "Review", traits: [{ trait: "merge" }, { trait: "human-review" }] },
          { id: "done", title: "Done", traits: [{ trait: "complete" }] },
        ],
        nodes: [], edges: [],
      },
      createdAt: now, updatedAt: now,
    })
    .onConflictDoNothing();
}

async function selectWorkflow(taskId: string, workflowId: string) {
  await h.layer().db.insert(schema.project.taskWorkflowSelection)
    .values({ projectId: PROJECT_ID, taskId, workflowId, stepIds: [], updatedAt: new Date().toISOString() })
    .onConflictDoUpdate({ target: [schema.project.taskWorkflowSelection.projectId, schema.project.taskWorkflowSelection.taskId], set: { workflowId } });
}

/** Land the holder exactly as the exemplar landed: mergeDetails with an attributed commit + landed files. */
async function deliver(holderId: string, holderColumn: string) {
  await h.store().updateTask(holderId, {
    mergedAt: "2026-11-28T06:06:11.000Z",
    mergeDetails: {
      mergeConfirmed: true, commitSha: LANDED_SHA, landedFiles: LANDED_PATHS,
      mergeTargetBranch: "main", landedBranchTipSha: LANDED_SHA,
    },
    worktree: null,
  } as never);
  await setColumn(holderId, holderColumn);
}

/** Park the waiter the way the scheduler's writer parks it: marker + `queued` + durable episode, one transaction. */
async function park(waiterId: string, holderId: string) {
  await h.store().transitionQueuedEpisode(waiterId, {
    signature: `file-scope:${holderId}`,
    blockedBy: null,
    overlapBlockedBy: holderId,
    action: `queued — waiting for active file-scope lease ${holderId} (column=in-progress, lease=active)`,
  });
}

/**
 * One holder plus one waiter, in the shape the 107 survivors carry.
 *
 * The waiter defaults to the INTAKE lane (`todo`), because that is where every survivor was measured and it
 * is the lane the retirement suite never seeds. `episodeState` chooses the durable record the marker meets:
 * `observed` (pending, delivery already snapshotted), `ready`/`delivered`/`cancelled` (terminal, re-parked),
 * or `none` (no durable record behind a standing marker).
 */
async function seed(options: {
  waiterColumn?: string;
  holderColumn?: string;
  holderWorktree?: string | null;
  episodeState?: "observed" | "ready" | "delivered" | "cancelled" | "none";
  holderWorkflow?: string;
} = {}) {
  const store = h.store();
  const holder = await store.createTask({ description: "predecessor that delivered and left the lane" });
  const waiter = await store.createTask({ description: "dependent frozen behind a spent marker" });
  await setColumn(waiter.id, options.waiterColumn ?? "todo");
  await deliver(holder.id, options.holderColumn ?? "done");
  if (options.holderWorktree !== undefined) {
    await store.updateTask(holder.id, { worktree: options.holderWorktree } as never);
  }
  if (options.holderWorkflow) { await addCustomWorkflow(); await selectWorkflow(holder.id, options.holderWorkflow); }
  await park(waiter.id, holder.id);

  const episode = (await store.listTaskOverlapWaits(waiter.id)).find((row) => row.blockerTaskId === holder.id)!;
  expect(episode, "the scheduler's writer must leave a durable episode behind the marker").toBeTruthy();

  if (options.episodeState === "ready") {
    // RUFU-1132's own retirement shape, then the marker re-parked on top of it by a dispatch attempt.
    await h.layer().db.execute(sql`
      UPDATE project.task_overlap_waits
      SET phase='ready', owner=NULL, checkout_epoch=NULL, revision=revision+1,
          observation=observation || jsonb_build_object('releaseReason','complete','retiredAt',now()::text),
          updated_at=now()::text
      WHERE task_id=${waiter.id} AND blocker_task_id=${holder.id}`);
    await park(waiter.id, holder.id);
  }
  if (options.episodeState === "delivered" || options.episodeState === "cancelled") {
    const phase = options.episodeState;
    await h.layer().db.execute(sql`
      UPDATE project.task_overlap_waits
      SET phase=${phase}, owner=NULL, checkout_epoch=NULL, revision=revision+1, updated_at=now()::text
      WHERE task_id=${waiter.id} AND blocker_task_id=${holder.id}`);
    await park(waiter.id, holder.id);
  }
  if (options.episodeState === "none") {
    await h.layer().db.execute(sql`
      DELETE FROM project.task_overlap_waits WHERE task_id=${waiter.id} AND blocker_task_id=${holder.id}`);
  }

  const before = await readVictim(waiter.id);
  expect(before.overlapBlockedBy, "the class under test is a STANDING marker").toBe(holder.id);
  expect(before.status, "a frozen waiter carries both admission gates").toBe("queued");
  return { holder, waiter, episodeId: episode.episodeId };
}

async function readVictim(taskId: string) {
  const task = await h.store().getTask(taskId);
  return {
    overlapBlockedBy: task.overlapBlockedBy ?? null,
    status: task.status ?? null,
    column: task.column,
    pending: await h.store().listTaskOverlapWaits(taskId, { pendingOnly: true }),
  };
}

async function readEpisode(taskId: string, blockerId: string) {
  return (await h.store().listTaskOverlapWaits(taskId)).find((row) => row.blockerTaskId === blockerId);
}

/** The production healing lane. */
function heal() {
  return reconcileReleasedOverlapWaits(h.store(), () => false);
}

/*
FNXC:PgGateSkip 2026-12-02-03:30 (RUFU-1133):
A `pgDescribe` with the harness hooks registered INSIDE it, per the RUFU-1132 note this file inherits: a
top-level `beforeAll` runs even when every test is skipped, so an unguarded pg file crashes the merge gate
with a credential refusal instead of skipping. A skipped run of this file is ZERO coverage, never a pass.
*/
pgDescribe("a rule-satisfied file-scope overlap wait releases its marker in one pass (RUFU-1133)", () => {
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it.each([
    // Every durable-record state a standing marker can meet, from the live census of the 107 survivors.
    "pending", "ready", "delivered", "cancelled", "none",
  ] as const)("releases the marker and the queue gate in ONE pass behind a %s durable record", async (episodeState) => {
    const { holder, waiter } = await seed({ episodeState });

    await heal();

    const after = await readVictim(waiter.id);
    expect(after.overlapBlockedBy, `episode state ${episodeState}`).toBeNull();
    // The marker alone is not the freeze: `status="queued"` is the second admission gate and must fall too.
    expect(after.status, `episode state ${episodeState}`).toBeNull();
  });

  it("releases a waiter parked in the intake lane by a scheduler signature, whatever workflow its holder selected", async () => {
    // The exemplar pair's shape: waiter on the project default, holder on a custom revision of its own.
    const { holder, waiter } = await seed({ episodeState: "observed", holderWorkflow: CUSTOM_WORKFLOW_ID });

    await heal();

    const after = await readVictim(waiter.id);
    expect(after.overlapBlockedBy, "the release answers on the holder's own lane vocabulary").toBeNull();
    expect(after.status).toBeNull();
  });

  it("announces the release on the card so an operator reads the discharge without a query", async () => {
    const { holder, waiter } = await seed({ episodeState: "ready" });

    await heal();

    // The discharge is the sentence family this seam owns: the retirement line when an obligation retired, the
    // clear line when only the marker fell. Either way the card names the predecessor it stopped waiting on.
    const log = (await h.store().getTask(waiter.id)).log ?? [];
    const discharge = log.filter((entry) => entry.action.includes("Overlap wait released behind")
      || entry.action.includes("Cleared obsolete overlap/dependency indicators"));
    expect(discharge.length, log.map((entry) => entry.action).slice(-3).join(" | ")).toBeGreaterThan(0);
    expect(discharge.some((entry) => [entry.action, entry.outcome].join(" ").includes(holder.id)),
      "the discharge names the predecessor it released").toBe(true);
  });

  it("releases a marker whose only predecessor retired, without re-opening or duplicating that episode", async () => {
    const { holder, waiter } = await seed({ episodeState: "ready" });
    const before = await readEpisode(waiter.id, holder.id);

    await heal();

    expect((await readVictim(waiter.id)).overlapBlockedBy).toBeNull();
    const after = await readEpisode(waiter.id, holder.id);
    expect(after?.phase).toBe("ready");
    expect(after?.revision, "a release of a spent obligation writes no second revision").toBe(before?.revision);
  });

  it.each([
    // The fail-closed direction, kept byte-for-byte: a holder that still owns the files keeps its waiters.
    // The retained-checkout control is the REVIEW-lane shape (RUFU-330): a non-terminal holder that keeps its
    // checkout keeps its claim, and it is the only lane where `taskHoldsUnmergedCheckout` does real work here.
    { label: "a WIP-lane holder", options: { holderColumn: "in-progress" } },
    { label: "a holder that still holds its unmerged checkout", options: { holderColumn: "in-review", holderWorktree: "/checkouts/holder-retained" } },
  ])("keeps the marker and the queue gate for $label", async ({ options }) => {
    const { holder, waiter } = await seed({ episodeState: "observed", ...options });
    const before = await h.store().getTask(waiter.id);

    await heal();

    const after = await readVictim(waiter.id);
    expect(after.overlapBlockedBy).toBe(holder.id);
    expect(after.status).toBe(before.status);
  });

  it("releases a Done holder that retained its checkout, because a terminal column owns no lease", async () => {
    /*
    Recorded, not invented: the `complete` face answers on the lane alone, before the checkout conjunct, and the
    scheduler's own admission classifier agrees — `classifyFileScopeLease` returns `none` for a terminal column
    before it asks any checkout question. So a Done card with a worktree the merger never removed refuses no
    admission anywhere, and a release predicate that withheld the wait while admitting the card would make the
    two authorities disagree about the same card. This case exists so a future widening of the checkout conjunct
    into the complete face is a deliberate decision with a red test, not a silent one.
    */
    const { holder, waiter } = await seed({ episodeState: "observed", holderWorktree: "/checkouts/done-retained" });

    await heal();

    expect((await readVictim(waiter.id)).overlapBlockedBy).toBeNull();
    expect((await readVictim(waiter.id)).status).toBeNull();
  });

  it("keeps a genuinely owed wait held across repeated passes without oscillating the queue episode", async () => {
    const { holder, waiter } = await seed({ episodeState: "observed", holderColumn: "in-progress" });
    const before = await readEpisode(waiter.id, holder.id);

    await heal();
    await heal();

    const after = await readEpisode(waiter.id, holder.id);
    expect((await readVictim(waiter.id)).overlapBlockedBy).toBe(holder.id);
    expect(after?.revision, "the healing pass writes nothing it did not need to write").toBe(before?.revision);
  });

  it("keeps the queue gate when a second marker still names a live holder, releasing only the spent half", async () => {
    /*
    The release seam's `values.status = null` write is gated on BOTH markers ending (`!overlapRemains &&
    !blockedRemains`), and this is the reason: a `status="queued"` card is explained by whichever marker still
    stands, and the unclaimed-work classifier reads exactly those two columns when it decides whether a queued
    card already has an owner (RUFU-1177's queue-wait arm). Clearing the queue gate beside a live `blockedBy`
    would strip the only evidence that the card is waiting. So a spent overlap marker releases its own half and
    nothing more — the pair is what makes the release reach execution honestly rather than half-way.
    */
    const { waiter } = await seed({ episodeState: "observed" });
    const live = await h.store().createTask({ description: "a predecessor still standing in its WIP lane" });
    await setColumn(live.id, "in-progress");
    await h.store().updateTask(waiter.id, { blockedBy: live.id } as never);

    await heal();

    const after = await readVictim(waiter.id);
    expect(after.overlapBlockedBy, "the spent overlap marker falls").toBeNull();
    expect((await h.store().getTask(waiter.id)).blockedBy ?? null, "the live dependency marker stands").toBe(live.id);
    expect(after.status, "the queue gate belongs to the marker that still stands").toBe("queued");
  });
});
