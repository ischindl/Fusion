import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createSharedPgTaskStoreTestHarness, pgDescribe } from "../../__test-utils__/pg-test-harness.js";
import { OVERLAP_WAIT_CYCLE_LOG_MARKER } from "../../task-store/overlap-wait-cycle.js";

/*
FNXC:OverlapWaitCycle 2026-11-28-11:58 (RUFU-610 class, production-measured):
Symptom verification. The motivating shape is two cards each withholding the other's file-scope delivery:
measured 2026-11-28T11:55Z as RUFU-563 <-> RUFU-610 and RUFU-687 <-> RUFU-825, with RUFU-627 and RUFU-572 one
hop behind. Both cards told the truth about the other half and neither said a cycle existed, so the board
read as six ordinary waits and nothing advanced for two days. Original symptom: a card whose History names a
waiter and never names that the waiter is waiting back. Assertion it is gone: a card in a mutual wait carries
exactly one History line naming its cycle partner, in BOTH directions, and the line is absent from every shape
that is not a cycle.
Surface enumeration: both directions of a pair; a three-card ring; a fan-in with no ring (no false accusation);
a spent (cancelled) reverse edge; a terminal holder (released by the existing face, never annotated as a
cycle); repeated reconciliation passes (announced once, not per poll). The pure hop-bound, phase-vocabulary and
dedupe-key invariants are pinned in `overlap-wait-cycle.test.ts`; this file proves the seam is wired to them.
*/
const h = createSharedPgTaskStoreTestHarness({ prefix: "fusion_overlap_cycle", projectId: "overlap-cycle-project" });
const queue = (id: string) => ({ signature: `file-scope:${id}`, blockedBy: null, overlapBlockedBy: id, action: `queued behind ${id}` });

/** Two live WIP holders: neither release face (`vacant`, `complete`, `deleted`) may speak about them. */
async function holder(id: string) {
  await h.layer().db.execute(sql`UPDATE project.tasks SET "column"='in-progress',
    worktree=${`/checkout/${id}`}, branch=${`fusion/${id}`} WHERE id=${id}`);
}

const cycleLines = (log: readonly { action?: unknown }[]) =>
  log.filter((entry) => typeof entry.action === "string" && entry.action.startsWith(OVERLAP_WAIT_CYCLE_LOG_MARKER));

async function waits(taskId: string, blockerId: string) {
  await h.store().transitionQueuedEpisode(taskId, queue(blockerId));
}

pgDescribe("file-scope wait cycle naming", () => {
  beforeAll(h.beforeAll);
  afterEach(async () => { await h.afterEach(); });
  afterAll(h.afterAll);

  it("names the cycle on BOTH cards of a mutual wait, once each, and releases nothing", async () => {
    const a = await h.store().createTask({ description: "Mutual waiter A" });
    const b = await h.store().createTask({ description: "Mutual waiter B" });
    await holder(a.id);
    await holder(b.id);
    await waits(a.id, b.id);
    await waits(b.id, a.id);

    const fromA = await h.store().reconcileTaskOverlapWaits(a.id);
    const fromB = await h.store().reconcileTaskOverlapWaits(b.id);
    expect(fromA.cyclePartnerIds).toEqual([b.id]);
    expect(fromB.cyclePartnerIds).toEqual([a.id]);
    // Naming is not releasing: no wait was cancelled, nothing resumed, no marker cleared.
    expect(fromA.cancelledCount).toBe(0);
    expect(fromA.retiredCount).toBe(0);
    expect(fromA.resumed).toBe(false);
    expect((await h.store().listTaskOverlapWaits(a.id))[0]?.phase).toBe("observed");

    const linesA = cycleLines((await h.store().getTask(a.id))!.log ?? []);
    expect(linesA).toHaveLength(1);
    expect(linesA[0]!.action).toContain(b.id);
    expect(cycleLines((await h.store().getTask(b.id))!.log ?? [])).toHaveLength(1);

    // A second pass over an unchanged cycle announces nothing new.
    await h.store().reconcileTaskOverlapWaits(a.id);
    await h.store().reconcileTaskOverlapWaits(b.id);
    expect(cycleLines((await h.store().getTask(a.id))!.log ?? [])).toHaveLength(1);
  });

  it("names the ring partner one hop away instead of accusing the far card", async () => {
    const a = await h.store().createTask({ description: "Ring A" });
    const b = await h.store().createTask({ description: "Ring B" });
    const c = await h.store().createTask({ description: "Ring C" });
    for (const id of [a.id, b.id, c.id]) await holder(id);
    await waits(a.id, b.id);
    await waits(b.id, c.id);
    await waits(c.id, a.id);

    const fromA = await h.store().reconcileTaskOverlapWaits(a.id);
    expect(fromA.cyclePartnerIds).toEqual([b.id]);
  });

  it("accuses nobody for a fan-in that closes no ring", async () => {
    const waiter = await h.store().createTask({ description: "Waitee of two holders" });
    const first = await h.store().createTask({ description: "Holder one" });
    const second = await h.store().createTask({ description: "Holder two" });
    for (const id of [waiter.id, first.id, second.id]) await holder(id);
    await waits(waiter.id, first.id);
    await waits(waiter.id, second.id);

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);
    expect(result.cyclePartnerIds).toEqual([]);
    expect(cycleLines((await h.store().getTask(waiter.id))!.log ?? [])).toHaveLength(0);
  });

  it("treats a spent reverse edge as no cycle", async () => {
    const a = await h.store().createTask({ description: "Waiter with a spent partner" });
    const b = await h.store().createTask({ description: "Partner whose own wait was spent" });
    await holder(a.id);
    await holder(b.id);
    await waits(a.id, b.id);
    await waits(b.id, a.id);
    const episode = (await h.store().listTaskOverlapWaits(b.id))[0]!;
    await h.layer().db.execute(sql`UPDATE project.task_overlap_waits SET phase='cancelled'
      WHERE project_id='overlap-cycle-project' AND task_id=${b.id} AND episode_id=${episode.episodeId}`);

    expect((await h.store().reconcileTaskOverlapWaits(a.id)).cyclePartnerIds).toEqual([]);
  });

  it("does not annotate a card the same pass released", async () => {
    const a = await h.store().createTask({ description: "Waiter behind a terminal holder" });
    const b = await h.store().createTask({ description: "Terminal holder" });
    await holder(a.id);
    await waits(a.id, b.id);
    await waits(b.id, a.id);
    await h.layer().db.execute(sql`UPDATE project.tasks SET "column"='done' WHERE id=${b.id}`);

    const result = await h.store().reconcileTaskOverlapWaits(a.id);
    expect(result.cyclePartnerIds).toEqual([]);
    expect(cycleLines((await h.store().getTask(a.id))!.log ?? [])).toHaveLength(0);
    expect((await h.store().listTaskOverlapWaits(a.id))[0]?.phase).toBe("cancelled");
  });
});
