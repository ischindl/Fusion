/*
FNXC:OverlapWaitRelease 2026-11-04-10:40 (RUFU-469 — the released face must be an invariant, not the repro):

`overlapPredecessorRelease` decides whether a file-scope wait is still owed anything, and its ONE live face for
a non-terminal predecessor used to be `completeColumns.has(blocker.column)`. That single lane test froze 46
cards behind a holder whose work had landed on `main` and whose checkout was already gone — it stayed parked in
a review lane because a required pre-merge gate carried zero result rows, and the waiters only drained 11.14
days later when its COLUMN changed. `overlap-wait-release-delivered.pg.test.ts` pins that reproduction; this
file pins the invariant behind it, because a face proven only on its reported reproduction is how this class
came back three times before (RUFU-341's unresolved vocabulary, RUFU-330's retained claim, RUFU-373's wrapped
acquisition failure).

Enumerated surfaces, each driven through a PRODUCTION entry point — the scheduler's own queued-episode writer,
the store's reconciliation seam, and the self-healing sweep — never a private helper:

  * releases wherever the holder rests once its work has delivered and its checkout is gone (review lane AND
    hold lane), through the store seam AND the automatic sweep;
  * refuses while a checkout survives in EITHER form — singular `worktree` or a `workspaceWorktrees` entry,
    whose singular field is cleared by design for workspace cards;
  * refuses while the holder stands in a WIP lane, even with delivery and no checkout, because
    `acquireTaskCheckout` moves a card into WIP before its checkout row materializes;
  * refuses with no concrete delivery at all (the lane alone is not a release);
  * releases a holder whose delivery claim is RUFU-504's commit-free record — `noOpMerge` with no SHA and no
    file list — because that is a landing, not an absence (RUFU-1038);
  * re-sticks: a holder that regains its checkout holds any NEW marker, so the release is not sticky;
  * follows the board's DECLARED lanes, never a literal — a renamed WIP lane still refuses, a renamed non-WIP
    lane still releases, several WIP lanes are all honoured, and a board with no lifecycle vocabulary keeps the
    legacy floor;
  * leaves the `reset` declared-dependency carve-out unwidened, keeps `dependencies` intact, and retains the
    delivery itself for the Git freshness gate.
*/

import { eq, sql } from "drizzle-orm";
import * as schema from "../../postgres/schema/index.js";
import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { BUILTIN_CODING_WORKFLOW_IR } from "../../index.js";
import { taskAdvisoryLockKey } from "../../task-store/task-advisory-lock.js";
import { reconcileReleasedOverlapWaits } from "../../../../engine/src/self-healing/released-overlap-waits.js";

const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_ow_delivered_faces",
  projectId: "project-ow-delivered-faces",
});

beforeAll(h.beforeAll);
beforeEach(h.beforeEach);
afterEach(h.afterEach);
afterAll(h.afterAll);

type MutableIr = {
  id: string;
  nodes: { id: string; column?: string }[];
  columns?: { id: string; name?: string; traits?: unknown[] }[];
};

function cloneBuiltinIr(id: string): MutableIr {
  const ir = JSON.parse(JSON.stringify(BUILTIN_CODING_WORKFLOW_IR)) as MutableIr;
  ir.id = id;
  return ir;
}

async function seedWorkflow(mutate: (ir: MutableIr) => void, name: string): Promise<string> {
  const ir = cloneBuiltinIr(`custom:${name}`);
  mutate(ir);
  const created = await h.store().createWorkflowDefinition({ name, kind: "workflow", ir: ir as never } as never);
  return (created as { id: string }).id;
}

pgDescribe("the delivered release face as a general invariant (RUFU-469)", () => {
  /**
   * One holder plus one waiter, parked by the scheduler's own writer, with the holder's delivery, checkout and
   * lane chosen by the case. Returns the ids so each case reads the victim back through the store.
   */
  async function seed(options: {
    holderColumn?: string;
    holderWorkflowId?: string;
    delivery?: "concrete" | "commit-free" | "none";
    worktree?: string | null;
    workspaceWorktrees?: Record<string, { worktreePath: string }> | null;
    declaredDependency?: boolean;
  } = {}) {
    const store = h.store();
    const holder = await store.createTask({ description: "predecessor owning the scope" });
    const waiter = await store.createTask({ description: "dependent parked behind the lease" });
    if (options.holderWorkflowId) await store.writeTaskWorkflowSelection(holder.id, options.holderWorkflowId, []);
    await h.layer().db.execute(sql`UPDATE project.tasks SET "column"='todo' WHERE id=${waiter.id}`);

    // The scheduler's writer: one write that stamps BOTH admission gates (marker + status="queued").
    await store.transitionQueuedEpisode(waiter.id, {
      signature: `file-scope:${holder.id}`,
      blockedBy: null,
      overlapBlockedBy: holder.id,
      action: `File-scope overlap: waiting for lease held by ${holder.id}`,
    });
    if (options.declaredDependency) {
      await store.updateTask(waiter.id, { dependencies: [holder.id], blockedBy: holder.id });
    }

    const delivery = options.delivery ?? "concrete";
    await store.updateTask(holder.id, {
      mergedAt: "2026-10-01T10:32:06.893Z",
      mergeDetails: delivery === "none" ? null : delivery === "commit-free" ? {
        mergeConfirmed: true,
        noOpMerge: true,
        noOpReason: "zero-commit-discharged:empty-input-approval",
        mergeTargetBranch: "main",
      } : {
        mergeConfirmed: true,
        commitSha: "a1b2c3d4e5f60718",
        landedFiles: ["packages/core/src/tasks/overlap-wait-release.ts"],
        mergeTargetBranch: "main",
      },
      worktree: options.worktree === undefined ? null : options.worktree,
      ...(options.workspaceWorktrees === undefined ? {} : { workspaceWorktrees: options.workspaceWorktrees }),
    } as never);
    if (options.holderColumn) {
      await h.layer().db.execute(sql`UPDATE project.tasks SET "column"=${options.holderColumn} WHERE id=${holder.id}`);
    }
    await store.updateSettings({ autoMerge: true, globalPause: false, enginePaused: false });
    return { holder, waiter };
  }

  async function readVictim(taskId: string) {
    const task = await h.store().getTask(taskId);
    return {
      overlapBlockedBy: task.overlapBlockedBy ?? null,
      blockedBy: task.blockedBy ?? null,
      status: task.status ?? null,
      dependencies: task.dependencies ?? [],
      column: task.column,
    };
  }

  const RELEASED = { overlapBlockedBy: null, status: null };
  const HELD = (holderId: string) => ({ overlapBlockedBy: holderId, status: "queued" });

  it.each(["in-review", "todo", "triage"])("releases through the store seam wherever a delivered holder rests (%s lane)", async (holderColumn) => {
    const { holder, waiter } = await seed({ holderColumn });
    expect(await readVictim(waiter.id)).toMatchObject(HELD(holder.id));

    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).clearedBlockerIds).toContain(holder.id);
    expect(await readVictim(waiter.id)).toMatchObject({ ...RELEASED, column: "todo" });
  });

  it("releases automatically through the self-healing sweep — no operator repair per card", async () => {
    const { holder, waiter } = await seed({ holderColumn: "in-review" });

    expect(await reconcileReleasedOverlapWaits(h.store(), () => false)).toBeGreaterThan(0);
    expect(await readVictim(waiter.id)).toMatchObject({ ...RELEASED, column: "todo" });
  });

  /*
  FNXC:OverlapWaitRelease 2026-11-26-23:41 (RUFU-1038):
  RUFU-504's commit-free landing record is a delivery: `noOpMerge` + `noOpReason` carry the claim, and
  `commitSha`/`landedFiles` are DELIBERATELY absent because "a tip SHA is evidence about a branch, not a
  landing this card authored". The store seam must read it as delivered, or the card it releases at admission
  is refused again at the starting line — which is exactly the split RUFU-1038 removed. Asserted through the
  production seam (not a helper) so a future projection change on either side has to pass this row.
  */
  it("releases a holder that delivered by proving there was nothing to merge", async () => {
    const { holder, waiter } = await seed({ holderColumn: "in-review", delivery: "commit-free" });
    expect(await readVictim(waiter.id)).toMatchObject(HELD(holder.id));

    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).clearedBlockerIds).toContain(holder.id);
    expect(await readVictim(waiter.id)).toMatchObject({ ...RELEASED, column: "todo" });
  });

  it.each([
    { label: "singular worktree", options: { worktree: "/checkouts/rufu-286" } },
    { label: "workspace entry", options: { workspaceWorktrees: { "packages/engine": { worktreePath: "/checkouts/rufu-286/packages/engine" } } } },
  ])("fails closed while the delivered holder retains a checkout in the $label form", async ({ options }) => {
    // A workspace card's singular `worktree` is cleared by design, so the workspace branch is the only proof.
    const { holder, waiter } = await seed({ holderColumn: "in-review", ...options });

    expect(await h.store().reconcileTaskOverlapWaits(waiter.id)).toMatchObject({ clearedBlockerIds: [] });
    expect(await readVictim(waiter.id)).toMatchObject(HELD(holder.id));
  });

  it("fails closed in a WIP lane even with a delivery and no checkout", async () => {
    const { holder, waiter } = await seed({ holderColumn: "in-progress" });

    expect(await h.store().reconcileTaskOverlapWaits(waiter.id)).toMatchObject({ clearedBlockerIds: [] });
    expect(await readVictim(waiter.id)).toMatchObject(HELD(holder.id));
  });

  it("fails closed in every WIP lane a board declares, not just the first", async () => {
    // A second wip-trait lane must refuse too: a membership answer is what RUFU-341's code review forced on
    // the complete face, and the delivered face refuses on the same membership.
    const workflowId = await seedWorkflow((ir) => {
      ir.columns!.push({
        id: "building-secondary",
        name: "Building secondary",
        traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent", countPending: true } }],
      });
    }, "Two WIP lanes (delivered release)");
    const { holder, waiter } = await seed({ holderColumn: "building-secondary", holderWorkflowId: workflowId });

    expect(await h.store().reconcileTaskOverlapWaits(waiter.id)).toMatchObject({ clearedBlockerIds: [] });
    expect(await readVictim(waiter.id)).toMatchObject(HELD(holder.id));
  });

  it("fails closed with no concrete delivery — the lane alone is not a release", async () => {
    const { holder, waiter } = await seed({ holderColumn: "in-review", delivery: "none" });

    expect(await h.store().reconcileTaskOverlapWaits(waiter.id)).toMatchObject({ clearedBlockerIds: [] });
    expect(await readVictim(waiter.id)).toMatchObject(HELD(holder.id));
  });

  it("releases on a landed-paths delivery with no sha — the snapshot authority's own concreteness", async () => {
    // The face reuses `hasConcreteOverlapDelivery` rather than inventing a second landedness reading, so
    // landed files without a commit sha release exactly as a sha does. Requiring a sha here would be a
    // stricter test than the authority this face is built on.
    const { holder, waiter } = await seed({ holderColumn: "in-review" });
    await h.layer().db.execute(
      sql`UPDATE project.tasks SET merge_details=${JSON.stringify({
        mergeConfirmed: true, landedFiles: ["packages/core/src/tasks/overlap-wait-release.ts"], mergeTargetBranch: "main",
      })}::jsonb WHERE id=${holder.id}`,
    );

    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).clearedBlockerIds).toContain(holder.id);
    expect(await readVictim(waiter.id)).toMatchObject(RELEASED);
  });

  it("re-sticks: a holder that regains its checkout holds a NEW marker", async () => {
    const { holder, waiter } = await seed({ holderColumn: "in-review" });
    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).clearedBlockerIds).toContain(holder.id);

    // The delivery stays, the lane stays; only the checkout comes back. The next lease must hold again.
    await h.store().updateTask(holder.id, { worktree: "/checkouts/rufu-286" } as never);
    await h.store().transitionQueuedEpisode(waiter.id, {
      signature: `file-scope:${holder.id}:rearmed`,
      blockedBy: null,
      overlapBlockedBy: holder.id,
      action: `File-scope overlap: waiting for lease held by ${holder.id}`,
    });

    expect(await h.store().reconcileTaskOverlapWaits(waiter.id)).toMatchObject({ clearedBlockerIds: [] });
    expect(await readVictim(waiter.id)).toMatchObject(HELD(holder.id));
  });

  it("follows the board's declared lanes — a renamed WIP lane still refuses", async () => {
    const rename: Record<string, string> = { triage: "intake", todo: "backlog", "in-progress": "building", "in-review": "checking", done: "shipped" };
    const workflowId = await seedWorkflow((ir) => {
      for (const node of ir.nodes ?? []) if (node.column) node.column = rename[node.column] ?? node.column;
      for (const column of ir.columns ?? []) column.id = rename[column.id] ?? column.id;
      expect((ir.columns ?? []).map((column) => column.id)).not.toContain("in-progress");
    }, "Renamed lanes (delivered release)");

    const refused = await seed({ holderColumn: "building", holderWorkflowId: workflowId });
    expect(await h.store().reconcileTaskOverlapWaits(refused.waiter.id)).toMatchObject({ clearedBlockerIds: [] });
    expect(await readVictim(refused.waiter.id)).toMatchObject(HELD(refused.holder.id));
  });

  it("follows the board's declared lanes — a renamed non-WIP lane still releases", async () => {
    const rename: Record<string, string> = { triage: "intake", todo: "backlog", "in-progress": "building", "in-review": "checking", done: "shipped" };
    const workflowId = await seedWorkflow((ir) => {
      for (const node of ir.nodes ?? []) if (node.column) node.column = rename[node.column] ?? node.column;
      for (const column of ir.columns ?? []) column.id = rename[column.id] ?? column.id;
    }, "Renamed lanes releasing (delivered release)");

    const released = await seed({ holderColumn: "checking", holderWorkflowId: workflowId });
    expect((await h.store().reconcileTaskOverlapWaits(released.waiter.id)).clearedBlockerIds).toContain(released.holder.id);
    expect(await readVictim(released.waiter.id)).toMatchObject(RELEASED);
  });

  it("keeps the legacy WIP floor when the board declares no lifecycle vocabulary at all", async () => {
    // traits: [] is what a v1 graph upgraded to v2 synthesizes. The floor must refuse, not guess a release.
    const workflowId = await seedWorkflow((ir) => {
      for (const column of ir.columns ?? []) column.traits = [];
    }, "Traitless vocabulary (delivered release)");

    const wipHolder = await seed({ holderColumn: "in-progress", holderWorkflowId: workflowId });
    expect(await h.store().reconcileTaskOverlapWaits(wipHolder.waiter.id)).toMatchObject({ clearedBlockerIds: [] });
    expect(await readVictim(wipHolder.waiter.id)).toMatchObject(HELD(wipHolder.holder.id));

    const reviewHolder = await seed({ holderColumn: "in-review", holderWorkflowId: workflowId });
    expect((await h.store().reconcileTaskOverlapWaits(reviewHolder.waiter.id)).clearedBlockerIds).toContain(reviewHolder.holder.id);
    expect(await readVictim(reviewHolder.waiter.id)).toMatchObject(RELEASED);
  });

  /*
  FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882 — the honest-empty lane set is a fact, not a gap):
  This is the shape RUFU-469 could not have covered and the reason the new refusal is narrow. A board that
  DECLARES its lifecycle traits and names no WIP lane answers `resolveTaskWipColumns` with a genuinely empty
  set, and a delivered holder with no checkout must still release there. Had RUFU-882 made an empty bag
  suspicious wholesale rather than an unresolved one, this case would be RUFU-341's permanent freeze wearing a
  new name. The trait-less floor above and this board are the two different empty answers, kept apart. This
  file had no honest-empty case before RUFU-882 — every other row here either declared a WIP lane or stripped
  every trait and fell to the floor — so a change that collapsed "unresolvable" and "honestly empty" into one
  value would have found this suite green.
  */
  it("releases on a board that declares lifecycle traits but NO WIP lane — an empty answer that is a fact", async () => {
    const workflowId = await seedWorkflow((ir) => {
      for (const column of ir.columns ?? []) {
        // A board with no implementation lane at all: dropping the `wip` trait alone is refused by the IR
        // validator, because a capacity-released hold column requires a downstream WIP lane to release into.
        column.traits = (column.traits ?? [])
          .filter((trait) => !["wip", "hold"].includes((trait as { trait?: string }).trait ?? ""));
      }
      // Proves this is the DECLARED empty answer, not the legacy floor: lifecycle traits still survive here.
      expect((ir.columns ?? []).some((column) => (column.traits ?? []).length > 0)).toBe(true);
    }, "Lifecycle traits with no WIP lane (delivered release)");

    const { holder, waiter } = await seed({ holderColumn: "in-review", holderWorkflowId: workflowId });
    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).clearedBlockerIds).toContain(holder.id);
    expect(await readVictim(waiter.id)).toMatchObject(RELEASED);
  });

  it("keeps the reset declared-dependency carve-out unwidened and leaves dependencies intact", async () => {
    const { holder, waiter } = await seed({ holderColumn: "in-review", declaredDependency: true });
    // Declaring a dependency is a planning act, so the card already sits `needs-replan` rather than the
    // scheduler's `queued` stamp by the time this pass runs.
    expect(await readVictim(waiter.id)).toMatchObject({ overlapBlockedBy: holder.id, blockedBy: holder.id, status: "needs-replan" });

    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).clearedBlockerIds).toContain(holder.id);
    // The file-scope lease is spent, so BOTH scheduling indicators drain — the reset carve-out does not widen
    // to a delivered predecessor. But the operator's declared dependency is intent, never a lease, and the
    // status this pass does not own (only `status === "queued"` is its write) stays exactly where it was.
    expect(await readVictim(waiter.id)).toMatchObject({
      overlapBlockedBy: null, blockedBy: null, status: "needs-replan", dependencies: [holder.id],
    });
  });

  it("retains the delivery itself for the Git freshness gate", async () => {
    const { holder, waiter } = await seed({ holderColumn: "in-review" });

    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).clearedBlockerIds).toContain(holder.id);
    const [episode] = await h.store().listTaskOverlapWaits(waiter.id);
    expect(episode?.observation?.deliveries?.[0]).toMatchObject({ landedSha: "a1b2c3d4e5f60718" });
    expect(episode?.phase).not.toBe("cancelled");
  });
});

/*
FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882 — the reported window is a stale pre-read, and only a real
lock can open it):

The open Code Review finding on RUFU-469 named one sentence in `reconcileTaskOverlapWaits`:
`wipColumns: wipById.get(id) ?? emptyLanes`. The two maps are filled for the ids in `refs`, and `refs` is built
from `store.listTaskOverlapWaits(taskId)` plus `store.getTask(taskId)` — both BEFORE `transactionImmediate`
opens. Both release call sites then key their lookup on ids read INSIDE that transaction (`row.blockerTaskId`,
then `current.overlapBlockedBy`). `transitionQueuedEpisode` takes the SAME per-task advisory lock, so a new
holder id published in that window is visible to the pass and absent from `refs` — and for such an id the
fallback did not withhold a release, it REMOVED the guard that holds one: the `delivered` face's first conjunct
is `!lanes.wipColumns.has(column)`, so an empty set is vacuously true, and a holder standing in a WIP lane with
concrete delivery and no persisted checkout released its waiter. That is the exact inversion of the rule
RUFU-469 was written to install.

This case is the ONLY place the fix can be shown red on the unfixed tree, because the substitution is invisible
to any input the predicate can see: an empty WIP set is a legitimate fact about a board, and only the caller
knows whether it observed one. Synchronization is the real lock, not a sleep — the holder transaction takes the
per-task advisory lock and waits until `pg_locks` shows THIS key's contended wait, which is the proof that the
reconciliation pass finished both pre-reads and is parked inside its own transaction. The competing marker then
publishes atomically with the lock's release. The key match is exact (`classid`/`objid` are the unsigned high/low
halves of the `hashtextextended` int8, widened through `oid`, the cast chain `advisory-locks.ts` documents), so a
foreign advisory lock in this database cannot open the window early and turn this into a false green.

The refusal's cost is one pass, and the case says so: the same pass still cancels the wait it CAN settle (the
lane-free `reset` face, which proves the transaction ran and made progress), the next pass resolves the holder
and refuses because the WIP lane is the truth, and the pass after that releases the moment the lane earns it.
On the unfixed tree this case cannot pass: `clearedBlockerIds` names the late holder and the marker is gone.
*/
pgDescribe("a holder published inside the release transaction (RUFU-882)", () => {
  it("keeps the wait for a holder the pass never resolved, and costs exactly one pass", async () => {
    const store = h.store();
    // The waiter's ORIGINAL holder is reset out from under it: `reset` reads no lane, so settling that episode
    // is the witness that the raced pass executed its release loop rather than no-oping before it.
    const original = await store.createTask({ description: "predecessor reset before the pass ran" });
    const waiter = await store.createTask({ description: "waiter whose marker is republished mid-pass" });
    await h.layer().db.execute(sql`UPDATE project.tasks SET "column"='todo' WHERE id=${waiter.id}`);
    await store.transitionQueuedEpisode(waiter.id, {
      signature: `file-scope:${original.id}`,
      blockedBy: null,
      overlapBlockedBy: original.id,
      action: `File-scope overlap: waiting for lease held by ${original.id}`,
    });
    await store.resetTaskPublication(original.id, "todo");

    // The late holder: concrete delivery, no checkout, standing in a WIP lane. Resolved, it refuses; unresolved
    // on the unfixed tree, it releases. It exists BEFORE the race and is simply never named to the pass.
    const late = await store.createTask({ description: "holder published inside the window" });
    await store.updateTask(late.id, {
      mergedAt: "2026-11-24T10:00:00.000Z",
      mergeDetails: {
        mergeConfirmed: true,
        commitSha: "f00dfeed12345678",
        landedFiles: ["packages/core/src/task-store/overlap-wait-reconciliation.ts"],
        mergeTargetBranch: "main",
      },
      worktree: null,
    } as never);
    await h.layer().db.execute(sql`UPDATE project.tasks SET "column"='in-progress' WHERE id=${late.id}`);
    await store.updateSettings({ autoMerge: true, globalPause: false, enginePaused: false });

    const lockKey = taskAdvisoryLockKey(h.layer().projectId, waiter.id);
    const admin = h.adminSql();
    /** A contended wait on THIS key: the pass is past its pre-reads and parked inside its own transaction. */
    const passIsParkedAtTheLock = async () => (await admin`
      SELECT 1 FROM pg_locks l
       WHERE l.locktype = 'advisory' AND NOT l.granted
         AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND l.classid::oid::bigint = ((hashtextextended(${lockKey}, 0)::bigint >> 32) & 4294967295)
         AND l.objid::oid::bigint   =  (hashtextextended(${lockKey}, 0)::bigint & 4294967295)
       LIMIT 1`).length > 0;

    let releaseWindow!: () => void;
    const windowEntered = new Promise<void>((resolve) => { releaseWindow = resolve; });
    const competingWriter = h.layer().transactionImmediate(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      await windowEntered;
      await tx.execute(sql`UPDATE project.tasks SET "overlap_blocked_by"=${late.id}, "status"='queued' WHERE id=${waiter.id}`);
      const [seen] = await tx.select({ marker: schema.project.tasks.overlapBlockedBy })
        .from(schema.project.tasks).where(eq(schema.project.tasks.id, waiter.id));
      // A write that matched nothing under this connection's project context would silently leave the pass a
      // resolved holder and this case green for the wrong reason. Refuse that shape here, not in an assertion.
      if (seen?.marker !== late.id) throw new Error("the competing marker did not land on the waiter row");
    });

    try {
      const reconciliation = store.reconcileTaskOverlapWaits(waiter.id);
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (await passIsParkedAtTheLock()) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      releaseWindow();
      const raced = await reconciliation;
      await competingWriter;

      // The pass ran its loop, settled the one episode its vocabulary allowed, and refused to reason at all
      // about a holder it had never read: no release face, and both admission gates stay shut.
      expect(raced).toMatchObject({ cancelledCount: 1, clearedBlockerIds: [] });
      const held = await store.getTask(waiter.id);
      expect(held.overlapBlockedBy).toBe(late.id);
      expect(held.status).toBe("queued");

      // Cost of the refusal: one pass. Resolved now, the same holder is refused because its WIP lane is the
      // truth — a correct refusal, not a freeze — and it releases the moment its real lane earns it.
      expect(await store.reconcileTaskOverlapWaits(waiter.id)).toMatchObject({ clearedBlockerIds: [] });
      expect((await store.getTask(waiter.id)).overlapBlockedBy).toBe(late.id);

      await h.layer().db.execute(sql`UPDATE project.tasks SET "column"='in-review' WHERE id=${late.id}`);
      expect((await store.reconcileTaskOverlapWaits(waiter.id)).clearedBlockerIds).toContain(late.id);
      const released = await store.getTask(waiter.id);
      expect(released.overlapBlockedBy ?? null).toBeNull();
      expect(released.status ?? null).toBeNull();
    } finally {
      releaseWindow();
      await competingWriter.catch(() => undefined);
    }
  });
});
