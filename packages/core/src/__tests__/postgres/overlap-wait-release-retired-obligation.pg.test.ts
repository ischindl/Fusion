/*
FNXC:OverlapWaitRelease 2026-11-23-20:20 (RUFU-1132 — a released file-scope wait retires its durable obligation):

`reconcileTaskOverlapWaits` healed the visible marker on a card whose holder had delivered, and left the
`task_overlap_waits` episode pending. The acquisition gate reads the EPISODE, not the marker, so it refused the
very next acquisition and `holdRefusedAcquisition` re-wrote the marker the healing pass had just cleared. The
card never resumed and never stopped being a candidate: `agent-log.jsonl` froze for hours while `listPending-
OverlapWaitTaskIds` kept naming it.

Enumerated surfaces, each driven through a PRODUCTION entry point — the scheduler's queued-episode writer, the
store's reconciliation seam, and the self-healing sweep — never a private helper:

  * releases AND retires for the reported shape (holder Done, delivery an attributed landed commit), while the
    delivery itself stays readable for the Git freshness gate;
  * follows the waiter's lane rather than being pinned to the repro: WIP plus every hold/intake lane the sweep
    scans behave identically;
  * retires on every CONCRETE delivery form (commit SHA, verified no-Op, landed paths), including the shape
    whose snapshot only exists at reconciliation time, where the capture write and retirement share one write;
  * fails closed — retirement is never authority to release — for a holder that is not delivered and a holder
    with a surviving checkout; discharges (RUFU-1232) a terminal holder whose concrete delivery is unsettled,
    including the workspace shape that named only one of its two repositories, and a `revalidate` receipt left
    on a phase no drain owns; and keeps writing NOTHING for an episode whose only proof is an unattributed
    aggregate receipt, which the cancel arm may neither attribute nor fabricate;
  * writes NOTHING on a second pass (same episode revision, same task clock, no second History line);
  * keeps the shared pending-obligation predicate UNWIDENED: a retired episode is still pending by design, so
    the pending read keeps naming it and a real execution can still read and acknowledge its retained briefing;
    no later pass re-proves freshness for it;
  * re-writing the marker after a retirement inserts no second row and never un-retires the obligation.
*/

import { sql } from "drizzle-orm";
import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { reconcileReleasedOverlapWaits } from "../../../../engine/src/self-healing/released-overlap-waits.js";
import { readOverlapResumeContextDelivery, acknowledgeOverlapResumeContext } from "../../../../engine/src/execution/overlap-resume-context.js";

const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_ow_retired",
  projectId: "project-ow-retired-obligation",
});

const LANDED_SHA = "ac71d029c0c71816130836456a729614ca3e158c";
const LANDED_PATH = "packages/core/src/tasks/overlap-wait-release.ts";
const BRIEFING_TEXT = "During this task's wait, the predecessor delivered changes that intersect the current plan or work.";

type DeliveryShape = "commit-sha" | "no-op" | "paths-only" | "unavailable-no-sha" | "mixed-workspace" | "none";

function deliveryDetails(shape: DeliveryShape): Record<string, unknown> | null {
  switch (shape) {
    // The concrete delivery the production exemplar carried: an attributed landed commit with landed files.
    case "commit-sha":
      return { mergeConfirmed: true, commitSha: LANDED_SHA, landedFiles: [LANDED_PATH], mergeTargetBranch: "main" };
    case "no-op":
      return { mergeConfirmed: true, noOpVerifiedShortCircuit: true, mergeTargetBranch: "main" };
    case "paths-only":
      return { mergeConfirmed: true, landedFiles: [LANDED_PATH], mergeTargetBranch: "main" };
    // Landed-file attribution failed and no commit was recorded, so the delivery cannot be named concretely.
    case "unavailable-no-sha":
      return { mergeConfirmed: true, landedFiles: [LANDED_PATH], landedFilesCaptureFallback: "attribution-failed", mergeTargetBranch: "main" };
    // One repository delivered and the other nameless is not a fully named multi-repository delivery.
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

async function setColumn(taskId: string, column: string) {
  await h.layer().db.execute(sql`UPDATE project.tasks SET "column"=${column} WHERE id=${taskId}`);
}

/** Land the holder's delivery, checkout and lane through the store's own update seam. */
async function deliver(holderId: string, holderColumn: string, delivery: DeliveryShape, worktree: string | null | undefined) {
  if (delivery !== "none") {
    await h.store().updateTask(holderId, {
      mergedAt: "2026-10-01T10:32:06.893Z",
      mergeDetails: deliveryDetails(delivery) as never,
      worktree: worktree === undefined ? null : worktree,
    } as never);
  }
  await setColumn(holderId, holderColumn);
}

/** One holder plus one waiter parked by the scheduler's own writer, in the shape the exemplar carried. */
async function seed(options: {
  waiterColumn?: string;
  holderColumn?: string;
  worktree?: string | null;
  delivery?: DeliveryShape;
  seedReceipt?: "revalidate" | "legacy-aggregate";
  /** true = the delivery lands only AFTER the wait was observed, so no snapshot was captured with the marker. */
  deliverAfterMarker?: boolean;
  /**
   * RUFU-1193: claim the episode and publish a `briefing` receipt at `freshness-pending` - the exact row shape
   * the briefing reader selects and the acknowledgement path must be able to consume.
   */
  briefing?: string;
  /**
   * RUFU-1193 negative control: stamp the waiter's worktree BEFORE the claim so the claim's persisted
   * `executionIdentity` records it, letting the test drift the identity afterwards.
   */
  waiterWorktree?: string;
} = {}) {
  const store = h.store();
  const holder = await store.createTask({ description: "predecessor owning the scope" });
  const waiter = await store.createTask({ description: "dependent parked behind the lease" });
  await setColumn(waiter.id, options.waiterColumn ?? "in-progress");

  const delivery = options.delivery ?? "commit-sha";
  if (!options.deliverAfterMarker) await deliver(holder.id, options.holderColumn ?? "done", delivery, options.worktree);

  // The scheduler's writer: one transaction that stamps BOTH the marker and the durable episode.
  await store.transitionQueuedEpisode(waiter.id, {
    signature: `file-scope:${holder.id}`,
    blockedBy: null,
    overlapBlockedBy: holder.id,
    action: `File-scope overlap: waiting for lease held by ${holder.id}`,
  });

  if (options.seedReceipt) {
    // A receipt with no predecessor identity on the episode, or a standing reviewer revalidation demand.
    const episode = (await store.listTaskOverlapWaits(waiter.id)).find((row) => row.blockerTaskId === holder.id)!;
    const claimed = await store.claimTaskOverlapWait({
      taskId: waiter.id, episodeId: episode.episodeId, expectedRevision: episode.revision, owner: "agent-executor",
    });
    expect(claimed).not.toBeNull();
    // Publication must re-present the identity the claim persisted, so read it back rather than invent one.
    const storedIdentity = (claimed!.observation as { executionIdentity?: Record<string, unknown> }).executionIdentity;
    await store.completeTaskOverlapWait({
      executionIdentity: storedIdentity as never,
      taskId: waiter.id,
      episodeId: episode.episodeId,
      expectedRevision: claimed!.revision,
      owner: "agent-executor",
      phase: "freshness-pending",
      receipt: {
        decision: options.seedReceipt === "revalidate" ? "revalidate" : "resume",
        freshness: "unavailable",
        commonFiles: [LANDED_PATH],
        deliveryProofs: options.seedReceipt === "legacy-aggregate"
          ? [{ repository: ".", target: "main", landedSha: LANDED_SHA, landedFiles: [LANDED_PATH], evidence: "merge-details", freshness: "unavailable" }]
          : [],
        decisionFingerprint: `seeded-${options.seedReceipt}`,
        reason: "seeded",
        decidedAt: "2026-11-23T09:30:00.000Z",
      },
    });
  }

  if (options.waiterWorktree) await store.updateTask(waiter.id, { worktree: options.waiterWorktree } as never);
  if (options.briefing !== undefined) await claimAndPublishBriefing(waiter.id, holder.id, options.briefing);

  if (options.deliverAfterMarker) await deliver(holder.id, options.holderColumn ?? "done", delivery, options.worktree);
  await store.updateSettings({ autoMerge: true, globalPause: false, enginePaused: false });

  const episode = (await store.listTaskOverlapWaits(waiter.id)).find((row) => row.blockerTaskId === holder.id)!;
  return { holder, waiter, episodeId: episode.episodeId };
}

/*
FNXC:OverlapWaitObligationRetirement 2026-12-18-08:56 (RUFU-1193 - the briefing row shape this suite must seed):
One claim plus one publication, mirroring every field of the receipt seed paths above: the claim persists the
execution identity, and the publication re-presents that exact identity (the file's own rule: read it back,
never invent one). The receipt carries `decision: "briefing"` plus a non-empty `briefing` block at phase
`freshness-pending` - the shape `readOverlapResumeContextDelivery` selects and `acknowledgeOverlapResumeContext`
is built to consume.
*/
async function claimAndPublishBriefing(waiterId: string, blockerTaskId: string, briefing: string) {
  const store = h.store();
  const episode = (await store.listTaskOverlapWaits(waiterId)).find((row) => row.blockerTaskId === blockerTaskId)!;
  const claimed = await store.claimTaskOverlapWait({
    taskId: waiterId, episodeId: episode.episodeId, expectedRevision: episode.revision, owner: "agent-executor",
  });
  expect(claimed).not.toBeNull();
  // Publication must re-present the identity the claim persisted, so read it back rather than invent one.
  const storedIdentity = (claimed!.observation as { executionIdentity?: Record<string, unknown> }).executionIdentity;
  const completed = await store.completeTaskOverlapWait({
    executionIdentity: storedIdentity as never,
    taskId: waiterId,
    episodeId: episode.episodeId,
    expectedRevision: claimed!.revision,
    owner: "agent-executor",
    phase: "freshness-pending",
    receipt: {
      decision: "briefing",
      freshness: "unavailable",
      commonFiles: [LANDED_PATH],
      deliveryProofs: [],
      decisionFingerprint: `seeded-briefing:${episode.episodeId}`,
      reason: "seeded",
      decidedAt: "2026-11-23T09:30:00.000Z",
      briefing,
    },
  });
  expect(completed).not.toBeNull();
}

async function readEpisode(taskId: string, episodeId: string) {
  return (await h.store().listTaskOverlapWaits(taskId)).find((row) => row.episodeId === episodeId);
}

async function readVictim(taskId: string) {
  const task = await h.store().getTask(taskId);
  return {
    overlapBlockedBy: task.overlapBlockedBy ?? null,
    status: task.status ?? null,
    column: task.column,
    updatedAt: task.updatedAt,
    log: task.log ?? [],
    logCount: (task.log ?? []).length,
  };
}

async function episodeRowCount(taskId: string, blockerId: string): Promise<number> {
  const rows = await h.layer().db.execute<{ count: number }[]>(
    sql`SELECT count(*)::int AS count FROM project.task_overlap_waits WHERE task_id=${taskId} AND blocker_task_id=${blockerId}`,
  );
  return Number(Array.isArray(rows) ? rows[0]?.count : 0);
}

/** The production healing lane, not the store seam alone: the exemplar froze WITH the sweep running. */
function heal() {
  return reconcileReleasedOverlapWaits(h.store(), () => false);
}

/*
FNXC:PgGateSkip 2026-11-23-22:20 (RUFU-1132):
The suite is a `pgDescribe`, not a bare top-level `it`, and the harness hooks are registered INSIDE it. Vitest runs a
top-level `beforeAll` even when every test in the file is skipped, so an unguarded pg file crashes with a credential
refusal (SQLSTATE 28) on a host without a usable server instead of skipping as the harness contract documents, which is
exactly how a pg suite breaks the merge gate. 204 of the 206 core pg files already follow this shape.
*/
pgDescribe("a released file-scope wait retires its durable obligation (RUFU-1132)", () => {
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("retires the durable obligation for the reported shape: a Done holder with an attributed landed commit", async () => {
    const { holder, waiter, episodeId } = await seed();
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("observed");
    expect((await readVictim(waiter.id)).overlapBlockedBy).toBe(holder.id);

    await heal();

    const after = await readEpisode(waiter.id, episodeId);
    // The assertion this card was created for: the obligation is no longer pending once the release face spoke.
    expect(after?.phase).toBe("ready");
    expect((await readVictim(waiter.id))).toMatchObject({ overlapBlockedBy: null, status: null, column: "in-progress" });
    // The delivery stays readable — retirement is not deletion.
    expect((after?.observation as { deliveries?: Array<Record<string, unknown>> }).deliveries?.[0]?.landedSha).toBe(LANDED_SHA);
    // A `ready` pass through the gate fabricates no briefing context this lane never computed.
    expect(after?.receipt).toBeUndefined();
    // The card itself must answer "was the wait discharged?", without a query.
    const released = (await readVictim(waiter.id)).log
      .filter((entry) => entry.dedupeKey === `overlap-wait-retired:${episodeId}`);
    expect(released).toHaveLength(1);
    expect(released[0].action).toBe(`Overlap wait released behind ${holder.id}`);
    expect(released[0].outcome).toContain("complete");
  });

  it.each(["in-progress", "todo", "triage"])("retires through every lane the release sweep scans, unchanged (%s)", async (waiterColumn) => {
    const { holder, waiter, episodeId } = await seed({ waiterColumn });

    await heal();

    expect((await readVictim(waiter.id)).overlapBlockedBy, `waiter lane ${waiterColumn}`).toBeNull();
    expect((await readEpisode(waiter.id, episodeId))?.phase, `waiter lane ${waiterColumn}`).toBe("ready");
    expect(await episodeRowCount(waiter.id, holder.id)).toBe(1);
  });

  it.each(["commit-sha", "no-op", "paths-only"])("retires on every concrete delivery form, not only a commit SHA (%s)", async (delivery) => {
    const { waiter, episodeId } = await seed({ delivery: delivery as DeliveryShape });

    await heal();

    expect((await readEpisode(waiter.id, episodeId))?.phase, delivery).toBe("ready");
  });

  it("keeps every observed delivery when the capture write and the retirement share one statement", async () => {
    // Snapshot-free wait: the delivery lands only after the marker, so reconciliation must capture AND retire.
    const { holder, waiter, episodeId } = await seed({ delivery: "commit-sha", deliverAfterMarker: true });
    expect((await readEpisode(waiter.id, episodeId))?.observation).not.toHaveProperty("deliveries");

    await heal();

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("ready");
    expect((after?.observation as { deliveries?: Array<Record<string, unknown>> }).deliveries?.[0]?.landedSha).toBe(LANDED_SHA);
    expect(await episodeRowCount(waiter.id, holder.id)).toBe(1);
  });

  /*
  FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — every holder shape, and which arm writes it):
  This table is the decision surface of the whole overlap-release family. Three rows moved with the behaviour, and
  the card's own Do-NOT list is why the rest stay:

    * `unavailable-no-sha` and `mixed-workspace` were the MEASURED no-write bucket (66 `done` holders over 1031
      waits, 193 frozen cards). Concrete delivery, unsettled evidence, terminal face, `observed` phase — the
      cancellation arm refuses (a delivery exists) and the retirement arm refuses (it is not settled), so nothing
      was ever written and nothing ever would be. RUFU-1232's discharge answers them: phase `ready`, the snapshot
      retained (both repositories for the workspace shape — the partial naming is exactly why it is unsettled),
      `releaseReason` + `dischargedAt` stamped, and the claim KEPT (RUFU-1193): a discharged row that was claimed
      keeps its owner so a briefing can still be acknowledged, a never-claimed one still reads NULL.
    * `revalidate` moved with the PHASE-SCOPE decision: `receipt.decision === "revalidate"` alone no longer blocks
      a discharge on `observed`/`freshness-pending`, because a live revalidation lives in the
      `revalidation-pending`/`repair-required` drain phases, which the discharge phase pair excludes. On a phase
      a refusal left behind, that receipt names a review that already happened, not one still owed.
    * the unattributed aggregate receipt is back in the "writes nothing" family, and deliberately stays there.
      RUFU-469 chose fail-closed for proofs with no predecessor identity — they may be neither attributed nor
      fabricated — and an earlier landing of this arm cancelled exactly that shape. The card names it a
      never-discharge case, so the row's `phase`/`revision` assertions below are anti-narrowing witnesses: if a
      future change widens the discharge past a named delivery set, this row goes red.
    * the two `held: true` rows are untouched: no release face spoke, so the marker stays and the wait is real.

  What did NOT move: "retirement is never authority to release". A row is only ever written by an arm whose own
  evidence earned it, and no row is deleted (the count assertion runs on every row).

  Measured reason a table like this must actually be executed: `pgDescribe` SKIPS on a host whose configured
  PostgreSQL target refuses the handshake (RUFU-601/RUFU-1041), and it skips with exit 0, so stale expectations
  ship green. Run this file against a usable server (`pnpm pg:test:up`) before trusting any row of it.
  */
  it.each([
    // No release face: the row and the marker both stay.
    { label: "a WIP-lane holder", options: { holderColumn: "in-progress" }, held: true, outcome: "unchanged" as const },
    { label: "a holder that still holds its unmerged checkout", options: { holderColumn: "in-review", worktree: "/checkouts/holder-unmerged" }, held: true, outcome: "unchanged" as const },
    // Terminal face, concrete-but-unsettled evidence: the discharge writes the row and retains the evidence.
    { label: "deliveries captured as evidence-unavailable with no landed SHA", options: { delivery: "unavailable-no-sha" as const }, held: false, outcome: "discharged" as const, retainedRepositories: 1 },
    { label: "a mixed multi-repository delivery with one unnamed repository", options: { delivery: "mixed-workspace" as const }, held: false, outcome: "discharged" as const, retainedRepositories: 2 },
    { label: "an outstanding reviewer revalidation demand on a phase a drain never owns", options: { seedReceipt: "revalidate" as const }, held: false, outcome: "discharged" as const },
    // Fail-closed residue, on purpose: the episode names no predecessor-identified delivery at all.
    { label: "an episode whose only proof is an unattributed aggregate receipt", options: { delivery: "none" as const, seedReceipt: "legacy-aggregate" as const }, held: false, outcome: "unchanged" as const },
  ])("writes exactly the arm its evidence earns: $label", async ({ options, held, outcome, retainedRepositories }) => {
    const { holder, waiter, episodeId } = await seed(options);
    const before = await readEpisode(waiter.id, episodeId);

    await heal();

    const after = await readEpisode(waiter.id, episodeId);
    if (outcome === "discharged") {
      const observation = (after?.observation ?? {}) as { releaseReason?: string; dischargedAt?: string; deliveries?: Array<Record<string, unknown>> };
      // The discharge lands `ready` — the same phase a retirement uses — and keeps both the snapshot and the
      // claim: a discharged row that was claimed keeps its owner (RUFU-1193), a never-claimed one reads NULL.
      expect(after?.phase).toBe("ready");
      expect(observation.releaseReason).toBe("complete");
      expect(observation.dischargedAt).toBeTruthy();
      expect(after?.owner ?? null).toBe(options.seedReceipt ? "agent-executor" : null);
      expect(after?.revision).toBe((before?.revision ?? 0) + 1);
      if (retainedRepositories !== undefined) {
        // Discharge is not deletion: every repository the holder named survives in the observation.
        expect(observation.deliveries).toHaveLength(retainedRepositories);
      }
    } else {
      expect(after?.phase).toBe(before?.phase);
      // The row survives unchanged: a withheld repair is neither a deletion nor a cancellation.
      expect(after?.revision).toBe(before?.revision);
      expect(after?.phase).not.toBe("cancelled");
    }
    expect(await episodeRowCount(waiter.id, holder.id)).toBe(1);
    expect((await readVictim(waiter.id)).overlapBlockedBy).toBe(held ? holder.id : null);
  });

  it("keeps the existing cancel vocabulary for a terminal holder that delivered nothing", async () => {
    // RUFU-469's cancellation is a DIFFERENT disposition from retirement and must survive it unchanged.
    const { holder, waiter, episodeId } = await seed({ delivery: "none" });

    await heal();

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("cancelled");
    expect((after?.observation as Record<string, unknown>).releaseReason).toBe("complete");
    expect((await readVictim(waiter.id)).overlapBlockedBy).toBeNull();
  });

  it("writes nothing on a second pass — same episode revision, same task clock, no second History line", async () => {
    const { holder, waiter, episodeId } = await seed();

    await heal();
    const first = await readEpisode(waiter.id, episodeId);
    const afterFirst = await readVictim(waiter.id);

    await heal();

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("ready");
    expect(after?.revision).toBe(first?.revision);
    expect(after?.updatedAt).toBe(first?.updatedAt);
    const second = await readVictim(waiter.id);
    expect(second.updatedAt).toBe(afterFirst.updatedAt);
    expect(second.logCount).toBe(afterFirst.logCount);
    // The retirement History line is written once per episode, not once per healing pass.
    expect(second.log.filter((entry) => entry.dedupeKey === `overlap-wait-retired:${episodeId}`)).toHaveLength(1);
    expect(await episodeRowCount(waiter.id, holder.id)).toBe(1);
  });

  it("keeps naming a retired card in the pending-obligation set by design, so execution entry still reaches it", async () => {
    const { waiter, episodeId } = await seed();

    await heal();

    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("ready");
    // Retirement is NOT consumption: the shared six-phase pending predicate stays unwidened, so a retired card
    // stays named in the pending read and a real execution can still read and acknowledge its retained briefing;
    // no later pass re-proves freshness for it.
    expect(await h.store().listPendingOverlapWaitTaskIds()).toContain(waiter.id);
    expect((await h.store().listTaskOverlapWaits(waiter.id, { pendingOnly: true })).map((row) => row.episodeId)).toContain(episodeId);
  });

  it("re-writing the marker after a retirement inserts no second row and never un-retires the obligation", async () => {
    const { holder, waiter, episodeId } = await seed();
    await heal();
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("ready");

    await h.store().transitionQueuedEpisode(waiter.id, {
      signature: `file-scope:${holder.id}`,
      blockedBy: null,
      overlapBlockedBy: holder.id,
      action: `File-scope overlap: waiting for lease held by ${holder.id}`,
    });

    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("ready");
    expect(await episodeRowCount(waiter.id, holder.id)).toBe(1);
  });

  /*
  FNXC:OverlapWaitObligationRetirement 2026-12-18-08:56 (RUFU-1193 - a retired briefing must be acknowledgeable):
  The regression RUFU-1132's own finding named and this file never carried: an episode claimed by an execution
  and stamped with `receipt.briefing` reaches `freshness-pending`; a later healing pass retires it; the briefing
  reader still selects the row (`phase === "ready"` plus a briefing), but the acknowledgement path refuses any
  episode with a falsy owner, so the row could never reach `delivered` and its briefing was re-injected into
  every later step prompt of the card. Each case below drives the PRODUCTION entry points end to end: seed ->
  heal -> read -> acknowledge. The negative control keeps the identity fence honest; the discharge case proves
  the invariant through the SECOND `ready`-producing writer; the two-episode case proves the joined-context
  path acks each episode at its own revision.
  */
  it("acknowledges a retired briefing-carrying row to delivered, so the briefing is consumed once", async () => {
    const { holder, waiter, episodeId } = await seed({ briefing: BRIEFING_TEXT });
    expect((await readEpisode(waiter.id, episodeId))?.phase).toBe("freshness-pending");

    await heal();

    const retired = await readEpisode(waiter.id, episodeId);
    // The fix's shape: the retired row keeps its claim so the acknowledgement path can still consume it.
    expect(retired?.phase).toBe("ready");
    expect(retired?.owner).toBe("agent-executor");
    expect(retired?.receipt?.briefing).toBe(BRIEFING_TEXT);

    const delivery = await readOverlapResumeContextDelivery(h.store(), waiter.id);
    expect(delivery.context).toBe(BRIEFING_TEXT);
    await acknowledgeOverlapResumeContext(h.store(), waiter.id, delivery);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("delivered");
    expect(after?.receipt?.contextDeliveredAt).toBeTruthy();
    // Retirement is not deletion: the delivery snapshot survives the acknowledgement.
    expect((after?.observation as { deliveries?: Array<Record<string, unknown>> }).deliveries?.[0]?.landedSha).toBe(LANDED_SHA);
    // A delivered row leaves the shared pending-obligation vocabulary.
    expect((await h.store().listTaskOverlapWaits(waiter.id, { pendingOnly: true })).map((row) => row.episodeId)).not.toContain(episodeId);
    expect(await episodeRowCount(waiter.id, holder.id)).toBe(1);
  });

  it("still refuses the acknowledgement when the card's checkout identity drifted after retirement", async () => {
    const { waiter, episodeId } = await seed({ briefing: BRIEFING_TEXT, waiterWorktree: "/checkouts/waiter" });

    await heal();

    // Drift the identity the claim persisted: the reader still selects the row, the fence must still refuse.
    await h.store().updateTask(waiter.id, { worktree: "/checkouts/replaced" } as never);
    const delivery = await readOverlapResumeContextDelivery(h.store(), waiter.id);
    expect(delivery.context).toBe(BRIEFING_TEXT);
    await acknowledgeOverlapResumeContext(h.store(), waiter.id, delivery);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("ready");
    expect(after?.receipt?.contextDeliveredAt).toBeUndefined();
  });

  it("acknowledges a discharged-to-ready briefing row through the second ready-producing writer", async () => {
    // Partially named delivery: concrete but unsettled, so the retirement arm refuses and the discharge takes it.
    const { holder, waiter, episodeId } = await seed({ delivery: "mixed-workspace", briefing: BRIEFING_TEXT });
    await h.store().deleteTask(holder.id);

    await heal();

    const discharged = await readEpisode(waiter.id, episodeId);
    expect(discharged?.phase).toBe("ready");
    expect((discharged?.observation as { dischargedAt?: string }).dischargedAt).toBeTruthy();
    // The discharge keeps the claim exactly as the retirement does: both arms are consumable.
    expect(discharged?.owner).toBe("agent-executor");

    const delivery = await readOverlapResumeContextDelivery(h.store(), waiter.id);
    expect(delivery.context).toBe(BRIEFING_TEXT);
    await acknowledgeOverlapResumeContext(h.store(), waiter.id, delivery);

    const after = await readEpisode(waiter.id, episodeId);
    expect(after?.phase).toBe("delivered");
    expect(after?.receipt?.contextDeliveredAt).toBeTruthy();
  });

  it("acknowledges both briefing episodes of one card and joins their contexts", async () => {
    const store = h.store();
    const holderA = await store.createTask({ description: "first predecessor" });
    const holderB = await store.createTask({ description: "second predecessor" });
    const waiter = await store.createTask({ description: "dependent parked behind both leases" });
    await setColumn(waiter.id, "in-progress");
    await deliver(holderA.id, "done", "commit-sha", undefined);
    await deliver(holderB.id, "done", "commit-sha", undefined);
    await store.transitionQueuedEpisode(waiter.id, {
      signature: `file-scope:${holderA.id}`, blockedBy: null, overlapBlockedBy: holderA.id,
      action: `File-scope overlap: waiting for lease held by ${holderA.id}`,
    });
    await store.transitionQueuedEpisode(waiter.id, {
      signature: `file-scope:${holderB.id}`, blockedBy: null, overlapBlockedBy: holderB.id,
      action: `File-scope overlap: waiting for lease held by ${holderB.id}`,
    });
    await claimAndPublishBriefing(waiter.id, holderA.id, BRIEFING_TEXT);
    await claimAndPublishBriefing(waiter.id, holderB.id, `${BRIEFING_TEXT} (second predecessor)`);

    await heal();

    const delivery = await readOverlapResumeContextDelivery(store, waiter.id);
    expect(delivery.context).toContain(BRIEFING_TEXT);
    expect(delivery.context).toContain("(second predecessor)");
    expect(delivery.episodes).toHaveLength(2);
    await acknowledgeOverlapResumeContext(store, waiter.id, delivery);

    const rows = await store.listTaskOverlapWaits(waiter.id);
    expect(rows.filter((row) => row.phase === "delivered")).toHaveLength(2);
    expect(rows.filter((row) => row.receipt?.contextDeliveredAt)).toHaveLength(2);
  });

});
