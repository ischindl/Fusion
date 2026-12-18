/*
FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — a holder that can never deliver again owes nothing):

THE LEDGER HALF of the terminal file-scope lease rule. `project.task_overlap_waits` rows were written by the
scheduler and released by whoever consumed them, so a wait whose holder finished — or never started — had no
writer left. Measured 2026-11-26T15:35Z on this board: 6 617 rows, 799 waiting cards, 499 holders, oldest
observation 2026-09-12; 1 031 rows hung off 66 holders already in `done`, holding 193 cards, and 17 more pointed
at holders whose row was gone.

Reconciliation could already CANCEL a terminal holder's obligation when it could name no delivery, and RUFU-1132
already RETIRED it when the delivery was concrete AND settled. The measured population is the bucket between
those two arms: concrete-but-unsettled evidence (`landedFilesCaptureFallback: "attribution-failed"` with no
landed sha; a workspace holder that named one repository of two). It wrote nothing on every pass, forever.

Enumerated surfaces, each driven through a PRODUCTION entry point — the scheduler's queued-episode writer, the
store's reconciliation seam, the self-healing sweep, and the acquisition attribution — never a private helper:

  * discharges the measured shape to `ready` with the snapshot RETAINED, `releaseReason` + `dischargedAt`
    stamped, the marker cleared, and the claim KEPT (RUFU-1193: a claimed row keeps its owner so a briefing can
    still be acknowledged; a never-claimed row reads NULL);
  * discharges on both phases a terminal wait can rest in (`observed`, and the `freshness-pending` a refusal
    leaves behind), through the sweep AND the store seam;
  * discharges a soft-deleted holder (`deleted`) and a holder whose row is gone (`missing`);
  * discharges on a board whose finished lane is renamed, through the holder's own workflow vocabulary;
  * reports the population it wrote, by CAUSE: `terminalDischargedEpisodeIds` names discharges and terminal-lane
    cancellations, `retiredCount` names only deliveries that landed;
  * keeps failing closed for everything else — an empty delivery set whose only proof is an unattributed
    aggregate receipt, and a holder that still lives (announced, never discharged);
  * names an unowned `observed` wait on the waiting card once per episode, with the holder's lane in the
    sentence, and never writes `userPaused` / `paused` / `status:"failed"` on any release path;
  * stops ATTRIBUTING a discharged holder (`attributeOverlapBlockers`) while a live holder is still named;
  * keeps the row: a discharge is a phase change inside the pending vocabulary, so the pending-obligation read
    still names the card, no second row appears, and a re-observed pair keeps its disposition.
*/
import { sql } from "drizzle-orm";
import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { BUILTIN_CODING_WORKFLOW_IR } from "../../index.js";
import { reconcileReleasedOverlapWaits } from "../../../../engine/src/self-healing/released-overlap-waits.js";
import { attributeOverlapBlockers } from "../../../../engine/src/executor/overlap-acquisition-park.js";

const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_ow_terminal",
  projectId: "project-ow-terminal-holder",
});

const LANDED_SHA = "b1a4f0d39c2e57a8041f6b3d5c8e92a7f0b6d1c4";
const LANDED_PATH = "packages/core/src/tasks/overlap-wait-release.ts";

type DeliveryShape = "commit-sha" | "unavailable-no-sha" | "mixed-workspace" | "none";

/** The delivery records a real merge lane writes; `unavailable-no-sha` is the measured 66-holder shape. */
function deliveryDetails(shape: DeliveryShape): Record<string, unknown> | null {
  switch (shape) {
    case "commit-sha":
      return { mergeConfirmed: true, commitSha: LANDED_SHA, landedFiles: [LANDED_PATH], mergeTargetBranch: "main" };
    // Attribution failed and no commit was recorded: concrete (`landedFiles` is a list) and unsettled (no sha).
    case "unavailable-no-sha":
      return { mergeConfirmed: true, landedFiles: [LANDED_PATH], landedFilesCaptureFallback: "attribution-failed", mergeTargetBranch: "main" };
    // One repository delivered concretely, the other named by an empty sha: still not a fully named delivery.
    case "mixed-workspace":
      return {
        mergeConfirmed: true,
        workspaceLandedShas: { "packages/core": LANDED_SHA, "packages/engine": "" },
        workspaceLandedFiles: { "packages/core": ["packages/core/src/index.ts"] },
        mergeTargetBranch: "main",
      };
    case "none":
    default:
      return null;
  }
}

type MutableIr = {
  id: string;
  nodes: { id: string; column?: string }[];
  columns?: { id: string; name?: string; traits?: unknown[] }[];
};

/** A board whose finished lane is renamed: the legacy `done` id is gone, so an id comparison cannot fake it. */
async function seedRenamedTerminalWorkflow(): Promise<string> {
  const ir = JSON.parse(JSON.stringify(BUILTIN_CODING_WORKFLOW_IR)) as MutableIr;
  ir.id = "custom:terminal-discharge-renamed";
  // A rename, not an addition: the legacy `done` id must not survive, or an id comparison could fake the answer.
  for (const column of ir.columns ?? []) if (column.id === "done") column.id = "shipped";
  for (const node of ir.nodes) if (node.column === "done") node.column = "shipped";
  const created = await h.store().createWorkflowDefinition({ name: "Renamed finished lane (terminal discharge)", kind: "workflow", ir: ir as never } as never);
  return (created as { id: string }).id;
}

async function setColumn(taskId: string, column: string) {
  await h.layer().db.execute(sql`UPDATE project.tasks SET "column"=${column} WHERE id=${taskId}`);
}

/** Land the holder's delivery, then move it into the lane the case names. Order is the point: the delivery
 *  predates the marker, so the snapshot is captured at insert time and the capture arm never runs. */
async function deliver(holderId: string, holderColumn: string, delivery: DeliveryShape, workflowId?: string) {
  const store = h.store();
  if (delivery !== "none") {
    await store.updateTask(holderId, {
      mergedAt: "2026-11-20T10:32:06.893Z",
      mergeDetails: deliveryDetails(delivery) as never,
      worktree: null,
    } as never);
  }
  if (workflowId) await store.writeTaskWorkflowSelection(holderId, workflowId, []);
  await setColumn(holderId, holderColumn);
}

async function seed(options: {
  holderColumn?: string;
  holderWorkflowId?: string;
  delivery?: DeliveryShape;
  /** Move the episode off `observed` through the claim/complete pair, like a gate that refused after claiming. */
  phase?: "freshness-pending";
  seedReceipt?: "legacy-aggregate";
  /** Backdate `observed_at` past the unowned-observation horizon so the naming arm fires. */
  agedUnowned?: boolean;
} = {}) {
  const store = h.store();
  const holder = await store.createTask({ description: "predecessor owning the scope" });
  const waiter = await store.createTask({ description: "dependent parked behind the lease" });
  await setColumn(waiter.id, "in-progress");
  await deliver(holder.id, options.holderColumn ?? "done", options.delivery ?? "unavailable-no-sha", options.holderWorkflowId);

  await store.transitionQueuedEpisode(waiter.id, {
    signature: `file-scope:${holder.id}`,
    blockedBy: null,
    overlapBlockedBy: holder.id,
    action: `File-scope overlap: waiting for lease held by ${holder.id}`,
  });

  let episode = (await store.listTaskOverlapWaits(waiter.id)).find((row) => row.blockerTaskId === holder.id)!;
  if (options.phase || options.seedReceipt) {
    const claimed = await store.claimTaskOverlapWait({
      taskId: waiter.id, episodeId: episode.episodeId, expectedRevision: episode.revision, owner: "agent-executor",
    });
    expect(claimed).not.toBeNull();
    const storedIdentity = (claimed!.observation as { executionIdentity?: Record<string, unknown> }).executionIdentity;
    await store.completeTaskOverlapWait({
      executionIdentity: storedIdentity as never,
      taskId: waiter.id,
      episodeId: episode.episodeId,
      expectedRevision: claimed!.revision,
      owner: "agent-executor",
      phase: options.phase ?? "freshness-pending",
      receipt: {
        decision: "resume",
        freshness: "unavailable",
        commonFiles: [LANDED_PATH],
        deliveryProofs: options.seedReceipt === "legacy-aggregate"
          // Proofs with NO predecessor identity: the fail-closed shape RUFU-469 chose deliberately.
          ? [{ repository: ".", target: "main", landedSha: LANDED_SHA, landedFiles: [LANDED_PATH], evidence: "merge-details", freshness: "unavailable" }]
          : [],
        decisionFingerprint: "seeded-terminal-discharge",
        reason: "seeded",
        decidedAt: "2026-11-21T09:30:00.000Z",
      },
    });
    episode = (await store.listTaskOverlapWaits(waiter.id)).find((row) => row.blockerTaskId === holder.id)!;
  }
  if (options.agedUnowned) {
    // The 1 442 measured rows had no `owner` and an `observed_at` up to ten weeks old.
    await h.layer().db.execute(sql`UPDATE project.task_overlap_waits SET owner = NULL, observed_at = ${"2026-09-12T00:00:00.000Z"} WHERE episode_id = ${episode.episodeId}`);
  }
  await store.updateSettings({ autoMerge: true, globalPause: false, enginePaused: false });
  return { holder, waiter, episodeId: episode.episodeId };
}

async function readEpisode(taskId: string, episodeId: string) {
  return (await h.store().listTaskOverlapWaits(taskId)).find((row) => row.episodeId === episodeId);
}

async function readVictim(taskId: string) {
  const task = await h.store().getTask(taskId);
  return {
    overlapBlockedBy: task.overlapBlockedBy ?? null,
    status: task.status ?? null,
    paused: task.paused ?? false,
    userPaused: task.userPaused ?? false,
    column: task.column,
    updatedAt: task.updatedAt,
    log: task.log ?? [],
  };
}

async function episodeRowCount(taskId: string, blockerId: string): Promise<number> {
  const rows = await h.layer().db.execute<{ count: number }[]>(
    sql`SELECT count(*)::int AS count FROM project.task_overlap_waits WHERE task_id=${taskId} AND blocker_task_id=${blockerId}`,
  );
  return Number(Array.isArray(rows) ? rows[0]?.count : 0);
}

/** The production healing lane, not only the store seam: the exemplar froze WITH this sweep running. */
function heal() {
  return reconcileReleasedOverlapWaits(h.store(), () => false);
}

/*
FNXC:PgGateSkip 2026-11-23-22:20 (RUFU-1132): `pgDescribe` with the harness hooks registered INSIDE it. A
top-level `beforeAll` runs even when every test in the file is skipped, so an unguarded pg file dies with a
SQLSTATE 28 credential refusal on a host with no usable server instead of skipping as the harness documents.
*/
pgDescribe("a terminal holder discharges its file-scope obligation (RUFU-1232)", () => {
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("discharges the measured shape: `done` holder, concrete-but-unsettled evidence, `observed` wait", async () => {
    const { holder, waiter, episodeId } = await seed();
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("observed");
    expect((await readVictim(waiter.id)).overlapBlockedBy).toBe(holder.id);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readEpisode(waiter.id, episodeId);
    // The assertion this card was created for: the wait reaches a terminal-for-the-holder phase on the FIRST pass.
    expect(after?.phase).toBe("ready");
    const observation = (after?.observation ?? {}) as { releaseReason?: string; dischargedAt?: string; deliveries?: Array<Record<string, unknown>> };
    expect(observation.releaseReason).toBe("complete");
    expect(observation.dischargedAt).toBeTruthy();
    expect(after?.owner ?? null).toBeNull();
    // Discharge is not deletion: the unsettled snapshot survives as the forensic record of what the wait was
    // spent on. (This seed was never claimed, so the discharged row reads NULL owner - RUFU-1193 keeps the claim
    // a discharge finds, it does not manufacture one.)
    expect(observation.deliveries).toHaveLength(1);
    expect((await readVictim(waiter.id)).overlapBlockedBy).toBeNull();
    // The population this pass wrote is named by the terminal pair, not by the retirement count.
    expect(result.terminalDischargedEpisodeIds).toEqual([episodeId]);
    expect(result.terminalDischargedBlockerTaskIds).toEqual([holder.id]);
    expect(result.retiredCount).toBe(0);
  });

  it("discharges through the healing sweep as well, and writes the History line exactly once", async () => {
    const { holder, waiter, episodeId } = await seed();

    expect(await heal()).toBeGreaterThan(0);
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("ready");

    const first = await readVictim(waiter.id);
    const lines = first.log.filter((entry) => entry.dedupeKey === `overlap-wait-discharged:${episodeId}`);
    expect(lines).toHaveLength(1);
    expect(lines[0].action).toBe(`Overlap wait discharged behind ${holder.id}`);
    expect(lines[0].outcome).toContain("complete");

    // A second pass that discharges nothing changes no clock, no revision and no log.
    const beforeEpisode = await readEpisode(waiter.id, episodeId);
    await heal();
    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.revision).toBe(beforeEpisode?.revision);
    expect(after?.updatedAt).toBe(beforeEpisode?.updatedAt);
    const second = await readVictim(waiter.id);
    expect(second.updatedAt).toBe(first.updatedAt);
    expect(second.log).toHaveLength(first.log.length);
  });

  it("discharges the `freshness-pending` residue a refusal leaves behind and keeps its claim (RUFU-1193)", async () => {
    // The seven restarted cards carried a stale `owner` because `persist(claims,"freshness-pending",…)` retains
    // the claim's owner. The discharge ends the wait but KEEPS the claim: `ready` is the phase the briefing
    // reader selects and acknowledgement refuses an ownerless episode, so erasing it here produced the same
    // dead end retirement had (RUFU-1193). The claim is fenced, not consumed, by the discharge itself.
    const { waiter, episodeId } = await seed({ phase: "freshness-pending" });
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("freshness-pending");
    expect((await readEpisode(waiter.id, episodeId))?.owner).toBeTruthy();

    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).terminalDischargedEpisodeIds).toEqual([episodeId]);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("ready");
    expect(after?.owner).toBe("agent-executor");
  });

  it("discharges a workspace holder that named one repository of two, retaining BOTH snapshots", async () => {
    const { waiter, episodeId } = await seed({ delivery: "mixed-workspace" });

    await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("ready");
    const deliveries = ((after?.observation ?? {}).deliveries ?? []) as Array<{ repository: string }>;
    expect(deliveries.map((delivery) => delivery.repository).sort())
      .toEqual(["packages/core", "packages/engine"]);
  });

  it("discharges a soft-deleted holder on the `deleted` face", async () => {
    const { holder, waiter, episodeId } = await seed();
    await h.store().deleteTask(holder.id);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("ready");
    expect(((after?.observation ?? {}) as { releaseReason?: string }).releaseReason).toBe("deleted");
    expect(result.terminalDischargedEpisodeIds).toEqual([episodeId]);
  });

  it("discharges a holder whose row is gone on the `missing` face", async () => {
    const { holder, waiter, episodeId } = await seed();
    // The 17 measured rows pointing at 11 gone holders: only the WAITER is foreign-keyed, so the predecessor
    // identity legitimately survives its deletion.
    await h.layer().db.execute(sql`DELETE FROM project.tasks WHERE id=${holder.id}`);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("ready");
    expect(((after?.observation ?? {}) as { releaseReason?: string }).releaseReason).toBe("missing");
    expect(result.terminalDischargedEpisodeIds).toEqual([episodeId]);
  });

  it("discharges on a board whose finished lane is renamed, through the holder's own vocabulary", async () => {
    const workflowId = await seedRenamedTerminalWorkflow();
    const { waiter, episodeId } = await seed({ holderColumn: "shipped", holderWorkflowId: workflowId });

    expect((await h.store().reconcileTaskOverlapWaits(waiter.id)).terminalDischargedEpisodeIds).toEqual([episodeId]);
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("ready");
  });

  it("reports a terminal-lane cancellation through the same pair, and a retirement through neither", async () => {
    // Two causes, two populations: `done` with nothing to deliver versus `done` whose delivery landed. The
    // discharge pair must name the first and the retirement count alone must name the second.
    const cancelled = await seed({ delivery: "none" });
    const cancelResult = await h.store().reconcileTaskOverlapWaits(cancelled.waiter.id);
    const cancelRow = await readEpisode(cancelled.waiter.id, cancelled.episodeId);
    expect(cancelRow?.phase).toBe("cancelled");
    expect(((cancelRow?.observation ?? {}) as { releaseReason?: string }).releaseReason).toBe("complete");
    expect(cancelResult.cancelledCount).toBe(1);
    expect(cancelResult.terminalDischargedEpisodeIds).toEqual([cancelled.episodeId]);
    expect(cancelResult.retiredCount).toBe(0);

    const retired = await seed({ delivery: "commit-sha" });
    const retireResult = await h.store().reconcileTaskOverlapWaits(retired.waiter.id);
    expect((await readEpisode(retired.waiter.id, retired.episodeId))?.phase).toBe("ready");
    expect(retireResult.retiredCount).toBe(1);
    expect(retireResult.terminalDischargedEpisodeIds).toEqual([]);
    expect(retireResult.terminalDischargedBlockerTaskIds).toEqual([]);
  });

  it("writes NOTHING for an episode whose only proof is an unattributed aggregate receipt", async () => {
    // RUFU-469's fail-closed case, kept: those proofs carry no predecessor identity, so they may be neither
    // attributed nor fabricated, and discharging them would turn an absence of proof into proof of absence.
    const { holder, waiter, episodeId } = await seed({ delivery: "none", seedReceipt: "legacy-aggregate" });
    const before = await readEpisode(waiter.id, episodeId);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe(before?.phase);
    expect(after?.revision).toBe(before?.revision);
    expect(result.terminalDischargedEpisodeIds).toEqual([]);
    expect(result.retiredCount).toBe(0);
    expect(await episodeRowCount(waiter.id, holder.id)).toBe(1);
  });

  it("keeps a WIP-lane holder's wait real, and never reports it as terminal", async () => {
    const { holder, waiter, episodeId } = await seed({ holderColumn: "in-progress" });
    const before = await readEpisode(waiter.id, episodeId);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe(before?.phase);
    expect(after?.revision).toBe(before?.revision);
    expect(result.terminalDischargedEpisodeIds).toEqual([]);
    expect((await readVictim(waiter.id)).overlapBlockedBy).toBe(holder.id);
  });

  it("announces an unowned `observed` wait behind a terminal holder and still discharges it", async () => {
    const { holder, waiter, episodeId } = await seed({ agedUnowned: true });

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    expect(result.unownedAgedCount).toBe(1);
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("ready");
    const lines = (await readVictim(waiter.id)).log.filter((entry) => entry.dedupeKey === `overlap-wait-unowned-horizon:${episodeId}`);
    expect(lines).toHaveLength(1);
    expect(lines[0].action).toBe(`Overlap wait behind ${holder.id} has no claim owner`);
    // The lane is part of the fact an operator acts on.
    expect(lines[0].outcome).toContain("holder lane done");
  });

  it("announces an unowned wait behind a LIVE holder without discharging it", async () => {
    const { holder, waiter, episodeId } = await seed({ holderColumn: "in-progress", agedUnowned: true });
    const before = await readEpisode(waiter.id, episodeId);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    expect(result.unownedAgedCount).toBe(1);
    expect(result.terminalDischargedEpisodeIds).toEqual([]);
    const after = await readEpisode(waiter.id, episodeId);
    // Unchanged in disposition: naming is the action, and the claim stays where it is. The capture arm may
    // still refresh the observation, which is not this card's subject and is asserted as a phase/claim fact.
    expect(after?.phase).toBe(before?.phase);
    expect(((after?.observation ?? {}) as { releaseReason?: string }).releaseReason).toBeUndefined();
    expect(after?.owner ?? null).toBeNull();
    expect((await readVictim(waiter.id)).log.some((entry) => entry.dedupeKey === `overlap-wait-unowned-horizon:${episodeId}`)).toBe(true);
    expect((await readVictim(waiter.id)).overlapBlockedBy).toBe(holder.id);
  });

  it("names an unowned observation once per episode, however many passes run", async () => {
    const { waiter, episodeId } = await seed({ holderColumn: "in-progress", agedUnowned: true });

    await h.store().reconcileTaskOverlapWaits(waiter.id);
    const first = await readVictim(waiter.id);
    await h.store().reconcileTaskOverlapWaits(waiter.id);
    const second = await readVictim(waiter.id);

    expect(second.log.filter((entry) => entry.dedupeKey === `overlap-wait-unowned-horizon:${episodeId}`)).toHaveLength(1);
    expect(second.log).toHaveLength(first.log.length);
  });

  it("never pauses a card on any terminal release path", async () => {
    for (const delivery of ["unavailable-no-sha", "none", "commit-sha"] as const) {
      const { waiter } = await seed({ delivery });
      await heal();
      const victim = await readVictim(waiter.id);
      expect(victim.userPaused, delivery).toBe(false);
      expect(victim.paused, delivery).toBe(false);
      expect(victim.status, delivery).not.toBe("failed");
      expect(victim.column, delivery).toBe("in-progress");
    }
  });

  it("keeps naming the discharged card in the pending-obligation set, and adds no second row", async () => {
    const { holder, waiter, episodeId } = await seed();
    await heal();
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("ready");
    // A `ready` row is INSIDE the pending vocabulary: `ready` stops the refusal, only execution consumes.
    expect(await h.store().listPendingOverlapWaitTaskIds()).toContain(waiter.id);
    expect((await h.store().listTaskOverlapWaits(waiter.id, { pendingOnly: true })).map((row) => row.episodeId)).toContain(episodeId);

    await h.store().transitionQueuedEpisode(waiter.id, {
      signature: `file-scope:${holder.id}`,
      blockedBy: null,
      overlapBlockedBy: holder.id,
      action: `File-scope overlap: waiting for lease held by ${holder.id}`,
    });
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("ready");
    expect(await episodeRowCount(waiter.id, holder.id)).toBe(1);
  });

  it("stops attributing a discharged holder while a live one is still named", async () => {
    // `pendingOnly` INCLUDES `ready`, which is why a holder whose obligation already ended was still written
    // into `overlapBlockedBy` by `holdRefusedAcquisition` — a marker naming a card that owes nothing.
    const discharged = await seed();
    await heal();
    const store = h.store();

    const live = await store.createTask({ description: "predecessor still holding its scope" });
    await setColumn(live.id, "in-progress");
    await store.transitionQueuedEpisode(discharged.waiter.id, {
      signature: `file-scope:${live.id}`,
      blockedBy: null,
      overlapBlockedBy: live.id,
      action: `File-scope overlap: waiting for lease held by ${live.id}`,
    });

    const blockers = await attributeOverlapBlockers(store, discharged.waiter.id);
    expect(blockers).toEqual([live.id]);
    expect(blockers).not.toContain(discharged.holder.id);
  });

  it("never discharges a holder that retained its checkout, so the obligation stays owed", async () => {
    // The rule this card carries: a terminal holder with a surviving checkout keeps holding, because the
    // checkout — not the pending row — is what protects the files. The visible marker clear for a complete-lane
    // holder is PRE-EXISTING `complete`-face behaviour (RUFU-469 reads the lane alone), which is exactly why the
    // protection has to be asserted where the acquisition gate actually looks: the durable episode.
    const { holder, waiter, episodeId } = await seed();
    await h.store().updateTask(holder.id, { worktree: "/checkouts/terminal-holder" } as never);
    const before = await readEpisode(waiter.id, episodeId);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe(before?.phase);
    expect(result.terminalDischargedEpisodeIds).toEqual([]);
    expect(result.retiredCount).toBe(0);
    expect(await h.store().listPendingOverlapWaitTaskIds()).toContain(waiter.id);

    // And in the lane RUFU-330 protects, the visible marker is retained too: nothing about this card releases
    // a holder whose checkout still carries the files.
    const review = await seed({ holderColumn: "in-review" });
    await h.store().updateTask(review.holder.id, { worktree: "/checkouts/review-holder" } as never);
    const reviewResult = await h.store().reconcileTaskOverlapWaits(review.waiter.id);
    expect(reviewResult.terminalDischargedEpisodeIds).toEqual([]);
    expect(reviewResult.cancelledCount).toBe(0);
    expect((await readEpisode(review.waiter.id, review.episodeId))?.phase).toBe("observed");
    expect((await readVictim(review.waiter.id)).overlapBlockedBy).toBe(review.holder.id);
  });

  it("leaves the `analyzing` phase alone: a live claim is never discharged however terminal the holder", async () => {
    const { waiter, episodeId } = await seed();
    await h.layer().db.execute(sql`UPDATE project.task_overlap_waits SET phase='analyzing', owner='agent-executor' WHERE episode_id=${episodeId}`);
    const before = await readEpisode(waiter.id, episodeId);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("analyzing");
    expect(after?.revision).toBe(before?.revision);
    expect(result.terminalDischargedEpisodeIds).toEqual([]);
  });
});
