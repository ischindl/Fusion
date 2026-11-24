/*
FNXC:BoardReadVisibility 2026-11-24-02:33 (RUFU-608):
THE INVARIANT: a card parked in the review lane stays visible to every board read; only a soft
delete hides a card, and only the tombstone — never the lane, the pause, or the status.

WHY THIS FILE EXISTS. An operator measured five saneca cards unreachable through `fn task show`
("Task … not found") and absent from `fn task list`, while their on-disk `task.json` mirrors still
claimed `column=in-review`, `paused=true`, `pausedReason=in-review-stall-deadlock`, `status=failed`.
The reported hypothesis was that a read/list filter drops LIVE rows in exactly that state. Step 1
of that card measured the five ids with the shipped authority `TaskStore.resolveTaskIdPresence` and
refuted it: all five are soft-delete tombstones (`deleted_at` set), and a soft delete also stamps
`column="archived"` (`softDeleteTaskRow`, async-persistence.ts), so the `archived` value the forensic
read shows names the DELETE, not a separate archive action. What hides them is `ACTIVE_TASK_FILTER`
(`deleted_at IS NULL`) — the documented soft-delete contract, not a defect.

A verdict that was only argued once is a verdict that gets re-litigated by the next plausible
"the filter is hiding my card" report, and the cheapest way to make such a report pass is to widen
a filter — which would resurrect tombstones. So both halves are pinned here on the real backend,
against reads a fake store could not get wrong:

  VISIBLE  — the cohort state (in-review + paused + stalled-deadlock + failed), a card paused for a
             different reason, and a live `done` card, all present in `listTasks` and resolvable by
             `getTask`. A hidden live card is a defect; these cases fail if one ever appears.
  HIDDEN   — a soft-delete tombstone, absent from both reads, and named as a tombstone (with its
             timestamp) by the presence authority rather than reported as "not found".

ABOUT THE "done CONTROL". The card's acceptance text grouped `done` with the archived sentinel and
the tombstone as states that must stay out of the list. That grouping is wrong as measured: the
saneca board whose silence started this investigation printed `○ Done (281)`, and its two readable
controls (SANE-462, SANE-486) are both live `column=done` cards. `done` is a real lane; the
`archived` value is a delete marker. Weakening this case to match the card's wording would hide
finished work from the board, so the case asserts the measured truth and this paragraph is the
record of why it differs from its wording.

ABOUT `startupMemo: false`. RUFU-201's slim-list memo is a TTL cache over the read shape, not a
filter — it can never decide visibility. The harness truncates tables between tests but does not
clear the memo, so a `{slim:true}` read in a later test could otherwise be answered from an
earlier test's snapshot and fail for a reason this file is not about.

WHY THESE CASES HAVE TEETH WITHOUT A MUTATION HARNESS. The visible and hidden halves read the SAME
list seam and assert opposite memberships. A reader that returned every row would fail the tombstone
case; a reader that filtered on `paused`, `pausedReason`, or `status` would fail the cohort case. No
constant behaviour satisfies both, so neither case can pass by accident.

ABOUT `archived` as a cold snapshot. The third control the card names, an archived row, exists only
in the cold `archive.archived_tasks` table for this deployment (measured: `inArchive` false for all
five cohort ids), and `listTasks` never reads that table unless `includeArchived` is passed. A row
parked on the `archived` sentinel with `deleted_at` NULL is not a state any writer produces, so
seeding one here would fabricate a state to defend it; the tombstone case below asserts the
sentinel the delete really does write instead.
*/

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TaskStore } from "../../store.js";
import { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON } from "../../tasks/manual-retry-reset.js";
import { TaskNotFoundError } from "../../task-store/errors.js";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

/** The exact state the cohort's surviving mirrors describe, authored the way the engine authors it. */
async function parkCardInReview(
  store: TaskStore,
  id: string,
  pausedReason = IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
): Promise<string> {
  const created = await store.createTask({
    title: `parked ${id}`,
    description: `parked ${id}`,
    column: "in-review",
  });
  await store.updateTask(created.id, { paused: true, pausedReason, status: "failed" });
  return created.id;
}

/** The read `fn task list` / `fn_task_list` issue, minus the TTL cache this file is not about. */
const boardList = (store: TaskStore) => store.listTasks({ slim: true, startupMemo: false });

pgTest("parked review cards stay visible to board reads; only a tombstone hides one (RUFU-608)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_parked_review_vis",
  });

  beforeAll(h.beforeAll);
  beforeEach(async () => { await h.beforeEach(); });
  afterEach(async () => { await h.afterEach(); });
  afterAll(h.afterAll);

  it("lists and resolves a live in-review + paused + stalled-deadlock + failed card", async () => {
    const store = h.store();
    const id = await parkCardInReview(store, "cohort");

    const detail = await store.getTask(id);
    expect(detail.column).toBe("in-review");
    expect(detail.paused).toBe(true);
    expect(detail.pausedReason).toBe(IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON);
    expect(detail.status).toBe("failed");

    const slim = await boardList(store);
    expect(slim.map((t) => t.id)).toContain(id);

    const full = await store.listTasks({ startupMemo: false });
    const row = full.find((t) => t.id === id);
    expect(row?.column).toBe("in-review");
    expect(row?.paused).toBe(true);
    expect(row?.pausedReason).toBe(IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON);
    expect(row?.status).toBe("failed");

    // The exact lane the reported hypothesis blamed, asked for by name.
    const reviewLane = await store.listTasks({ column: "in-review", startupMemo: false });
    expect(reviewLane.map((t) => t.id)).toContain(id);
  });

  it("resolves a card paused for a different reason, the readable control from the report", async () => {
    const store = h.store();
    const id = await parkCardInReview(store, "external-block", "external-block");

    await expect(store.getTask(id)).resolves.toMatchObject({ column: "in-review", paused: true });
    expect((await boardList(store)).map((t) => t.id)).toContain(id);
  });

  it("keeps a live done card on the board list — done is a lane, not a burial", async () => {
    const store = h.store();
    const done = await store.createTask({ title: "finished", description: "finished", column: "done" });

    await expect(store.getTask(done.id)).resolves.toMatchObject({ column: "done" });
    expect((await boardList(store)).map((t) => t.id)).toContain(done.id);
  });

  it("hides a soft-deleted tombstone from both reads and names it through the presence authority", async () => {
    const store = h.store();
    const parkedId = await parkCardInReview(store, "about-to-be-deleted");
    const controlId = await parkCardInReview(store, "control-stays-readable");

    const tombstonedAt = await store.deleteTask(parkedId).then(() => new Date().toISOString());

    await expect(store.getTask(parkedId)).rejects.toBeInstanceOf(TaskNotFoundError);
    const slimIds = (await boardList(store)).map((t) => t.id);
    expect(slimIds).not.toContain(parkedId);
    // Deleting one card cannot evict its neighbour from the same lane — the cohort's own lane.
    expect(slimIds).toContain(controlId);

    // The forensic read is the operator's only route to the row, and it shows what the delete stamped:
    // the `archived` value there is the delete marker, not evidence of a separate archive action.
    const forensic = await store.getTask(parkedId, { includeDeleted: true });
    expect(forensic.deletedAt).toBeTruthy();
    expect(forensic.column).toBe("archived");
    expect(tombstonedAt).toBeTruthy();

    // Naming the lane does not smuggle the tombstone back onto the board, and the forensic opt-in is
    // the only thing that admits it (RUFU-378: an explicit lane stays authoritative either way).
    expect((await store.listTasks({ column: "archived", startupMemo: false })).map((t) => t.id))
      .not.toContain(parkedId);
    expect((await store.listTasks({ column: "archived", includeDeleted: true, startupMemo: false })).map((t) => t.id))
      .toContain(parkedId);

    // `taskIdExistsAnywhere` alone cannot express this: it answers true for a live row and a tombstone
    // alike, which is exactly why an orphan re-import skipped the cohort and stayed silent.
    const presence = await store.resolveTaskIdPresenceForIds([parkedId, controlId]);
    expect(presence.get(parkedId)).toMatchObject({
      rowExistsAnywhere: true,
      liveRowExists: false,
      tombstoned: true,
      inArchive: false,
    });
    expect(presence.get(parkedId)!.tombstonedAt).toBeTruthy();
    expect(presence.get(controlId)).toMatchObject({
      rowExistsAnywhere: true,
      liveRowExists: true,
      tombstoned: false,
      inArchive: false,
    });
  });
});
