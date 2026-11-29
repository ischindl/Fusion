/*
FNXC:WorkItemClaimLease 2026-11-26-11:25 (RUFU-1222):
GROUND TRUTH for the claim ledger, against a REAL PostgreSQL table — the same reason the neighbouring
continuation-slot suite refuses a fake store: the defect this card removes lives in what the ROW says when
nobody is looking, and a hand-rolled fake can only prove that a helper branched as written.

Measured 2026-11-25 18:58Z: of 150 `state='running'` rows, 119 carried an already-past `lease_expires_at`
(worst 70 days) and the 4 claims held by LIVE executor sessions carried `lease_expires_at = NULL` — so the
two shapes that must be told apart were indistinguishable in the only durable place they are recorded, and
every recovery lane refused on both.

What is pinned here is the store half of the contract, all of it through the real seams:
 (a) the CANDIDATE scan names an expired lease only once the grace over it has also passed, treats a NULL
     expiry as a candidate only past the row's own age floor, never names a defended claim, and never names
     a row another lane already dispositioned;
 (b) renewal is the holder's own voice: it touches only `running` rows the caller OWNS, and a renewed claim
     leaves the candidate set — the durable form of "a live holder that renews its lease is never resolved";
 (c) retirement is compare-and-set on the exact lease that was verified, lands `failed` with the deciding
     proof in `last_error`, and NEVER deletes — a lane that blocks on a missing result is opened by a
     delete, which is FN-8492's doctrine for this table;
 (d) `task_reviewer_runs` now carries its attribution (claim run id, lease owner, armed expiry) at open, and
     completion DROPS the defended window while keeping the attribution — the shape that replaces fifteen
     unattributable `running` rows.
*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import {
  REVIEWER_RUN_CLAIM_LEASE_MS,
  completeReviewerRunForTask,
  findLiveReviewerRunForTask,
  listReviewerRunsForTask,
  listStrandedLiveReviewerRuns,
  openReviewerRunForTask,
} from "../../task-store/reviewer-run-ledger.js";
import {
  CLAIM_MATRIX_FLOOR_MS,
  CLAIM_MATRIX_GRACE_MS,
} from "../../__test-utils__/claim-liveness-matrix.js";
import {
  WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX,
  parseWorkItemClaimReadExclusion,
} from "../../task-store/work-item-claim-liveness.js";
import { CLAIM_READ_SEED_STRANDED_PLAN_REVIEW } from "../../task-store/async/async-workflow-workitems.js";

pgDescribe("work-item claim lease: candidate scan, renewal, and compare-and-set retirement", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_claim_lease",
    /*
    FNXC:WorkItemClaimLease 2026-11-29-02:40 (RUFU-1222, review finding 1-3 remediation):
    The reviewer-run ledger refuses an unbound data layer on purpose — attribution rows written without a
    project are rows no reader can query — so the two `task_reviewer_runs` cases need the same binding
    `reviewer-run-operator-epoch.pg.test.ts` passes. Measured 2026-11-29 against a reachable cluster: without
    it both threw `openReviewerRunForTask requires a project-bound data layer` and the migration's whole
    point shipped unproven. The claim reads are project-scoped through the same layer, so one binding serves
    both halves of the suite.
    */
    projectId: "proj-claim-lease",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const NOW = "2026-11-25T19:00:00.000Z";
  const HOUR = 60 * 60_000;
  const iso = (ms: number) => new Date(ms).toISOString();

  let sequence = 0;
  /** One claim per case, on its own card so the single-active-continuation index never collides. */
  async function seedClaim(options: {
    state?: "running" | "runnable";
    leaseOwner?: string | null;
    leaseExpiresAt?: string | null;
  } = {}) {
    const store = h.store();
    const task = await store.createTask({ description: `claim ${++sequence}` });
    const item = await store.upsertWorkflowWorkItem({
      runId: `rufu-1222-${sequence}`,
      taskId: task.id,
      nodeId: "step-execute",
      kind: "task",
      state: options.state ?? "running",
      leaseOwner: options.leaseOwner === undefined ? `executor:${task.id}` : options.leaseOwner,
      leaseExpiresAt: options.leaseExpiresAt === undefined ? null : options.leaseExpiresAt,
      nodeInstanceId: `inst-${sequence}`,
    } as never);
    return { task, item };
  }

  const lapsed = (filter: Record<string, unknown> = {}) =>
    h.store().listLapsedWorkItemClaims({ kinds: ["task"], now: NOW, ...filter });

  describe("the candidate scan (which claims get verified — never a verdict)", () => {
    it("names a claim whose lease expired and whose grace window also passed", async () => {
      const { item } = await seedClaim({ leaseExpiresAt: iso(Date.parse(NOW) - 2 * HOUR) });
      const rows = await lapsed({ graceMs: 5 * 60_000 });
      expect(rows.map((row) => row.id)).toContain(item.id);
    });

    it("stands down while the grace window is still open, so an in-flight renewal cannot lose", async () => {
      const { item } = await seedClaim({ leaseExpiresAt: iso(Date.parse(NOW) - 60_000) });
      const rows = await lapsed({ graceMs: 5 * 60_000 });
      expect(rows.map((row) => row.id)).not.toContain(item.id);
    });

    it("names a claim that NEVER carried an expiry once the row's own clock is old (the executor shape)", async () => {
      const { item } = await seedClaim({ leaseExpiresAt: null });
      // Measured 2026-11-29 against a reachable cluster: this case was written against the suite's fixed
      // `NOW` while the row's clock is the DATABASE's, so `NOW + 3h` sits BEFORE the row and a negative age
      // clears no floor — the assertion could only ever have held on one calendar day. The invariant is
      // about the ROW's clock, so the caller's clock is derived from the row's recorded touch: three hours
      // on from it, the same no-expiry row is evidence; at it, the row is not.
      const touched = (await h.store().getWorkflowWorkItem(item.id))?.updatedAt;
      expect(touched).toBeTruthy();
      const aged = await lapsed({
        now: iso(Date.parse(touched as string) + 3 * HOUR),
        unattributedFloorMs: 90 * 60_000,
      });
      expect(aged.map((row) => row.id)).toContain(item.id);
      // At its own clock it is young, and a young unattributed claim is not evidence of death.
      const fresh = await lapsed({
        now: touched as string,
        unattributedFloorMs: 90 * 60_000,
      });
      expect(fresh.map((row) => row.id)).not.toContain(item.id);
    });

    it("never names a claim whose lease is still being renewed", async () => {
      const { item } = await seedClaim({ leaseExpiresAt: iso(Date.parse(NOW) + 10 * 60_000) });
      expect((await lapsed()).map((row) => row.id)).not.toContain(item.id);
    });

    it("never names a row another lane already dispositioned", async () => {
      const { item } = await seedClaim({ leaseExpiresAt: iso(Date.parse(NOW) - 2 * HOUR) });
      await h.store().transitionWorkflowWorkItem(item.id, "failed", { lastError: "answered elsewhere" });
      expect((await lapsed()).map((row) => row.id)).not.toContain(item.id);
    });
  });

  describe("renewal is the holder's own voice", () => {
    it("extends only the caller's own running claims, and the renewed claim leaves the candidate set", async () => {
      const mine = await seedClaim({ leaseExpiresAt: iso(Date.parse(NOW) - 2 * HOUR) });
      const theirs = await seedClaim({ leaseExpiresAt: iso(Date.parse(NOW) - 2 * HOUR), leaseOwner: "executor:someone-else" });

      // The store's renewal voice is positional — (taskId, leaseOwner, opts). An object-shaped call
      // dereferences an undefined `opts` and dies before it reaches the ledger (measured 2026-11-29).
      const renewed = await h.store().renewWorkItemClaimLeases(
        mine.task.id,
        `executor:${mine.task.id}`,
        { leaseDurationMs: 15 * 60_000, now: NOW },
      );
      expect(renewed.renewed).toBe(1);
      expect(Date.parse(renewed.leaseExpiresAt) - Date.parse(NOW)).toBe(15 * 60_000);

      const after = (await lapsed()).map((row) => row.id);
      expect(after).not.toContain(mine.item.id);
      // A holder may renew ONLY its own card's claims; the other card is untouched, still a candidate.
      expect(after).toContain(theirs.item.id);
      expect((await h.store().getWorkflowWorkItem(theirs.item.id))?.leaseExpiresAt)
        .toBe(iso(Date.parse(NOW) - 2 * HOUR));
    });

    it("refuses to renew without an owner, because an ownerless renewal would defend a claim nobody holds", async () => {
      await expect(
        h.store().renewWorkItemClaimLeases("RUFU-1222", "", { leaseDurationMs: 60_000, now: NOW }),
      ).rejects.toThrow(/leaseOwner/);
    });
  });

  describe("retirement is a compare-and-set on the verified lease, and never a deletion", () => {
    it("retires the exact verified lease, records the proof, and keeps the row", async () => {
      const expired = iso(Date.parse(NOW) - 2 * HOUR);
      const { item } = await seedClaim({ leaseExpiresAt: expired });
      const retired = await h.store().retireLapsedWorkItemClaim({
        itemId: item.id,
        expectedLeaseOwner: `executor:${(await h.store().getWorkflowWorkItem(item.id))!.taskId}`,
        expectedLeaseExpiresAt: expired,
        lastError: "claim-reconciled: delivery-contained",
        at: NOW,
      });
      expect(retired?.state).toBe("failed");
      expect(retired?.lastError).toContain("delivery-contained");
      // The lease is released with the claim: a retired row defends nothing.
      expect(retired?.leaseOwner).toBeNull();
      expect(retired?.leaseExpiresAt).toBeNull();
      // Not deleted: the row is still readable, because a lane that blocks on a missing result is
      // silently opened by a delete (FN-8492's doctrine for this table).
      expect(await h.store().getWorkflowWorkItem(item.id)).not.toBeNull();
    });

    it("answers `null` when the holder renewed between verification and the write, and changes nothing", async () => {
      const expired = iso(Date.parse(NOW) - 2 * HOUR);
      const { item } = await seedClaim({ leaseExpiresAt: expired });
      const taskId = (await h.store().getWorkflowWorkItem(item.id))!.taskId;

      const stale = await h.store().retireLapsedWorkItemClaim({
        itemId: item.id,
        expectedLeaseOwner: `executor:${taskId}`,
        expectedLeaseExpiresAt: iso(Date.parse(NOW) - 3 * HOUR),
        lastError: "claim-reconciled: delivery-contained",
        at: NOW,
      });
      expect(stale).toBeNull();
      const still = await h.store().getWorkflowWorkItem(item.id);
      expect(still?.state).toBe("running");
      expect(still?.leaseExpiresAt).toBe(expired);
    });

    it("answers `null` for a claim someone else took over", async () => {
      const expired = iso(Date.parse(NOW) - 2 * HOUR);
      const { item } = await seedClaim({ leaseExpiresAt: expired });
      const taken = await h.store().retireLapsedWorkItemClaim({
        itemId: item.id,
        expectedLeaseOwner: "executor:not-the-holder",
        expectedLeaseExpiresAt: expired,
        lastError: "claim-reconciled: lane-leg-clean",
        at: NOW,
      });
      expect(taken).toBeNull();
      expect((await h.store().getWorkflowWorkItem(item.id))?.state).toBe("running");
    });
  });

  /*
  FNXC:WorkItemClaimReadLiveness 2026-11-28-07:23 (RUFU-1222 clause 6):
  The OCCUPANCY half of the same row, against the same real table. The cases above prove a dead claim can
  be verified and retired; these prove what the row does to an admission decision BEFORE any sweep reaches
  it, which is the damage the CEO's 2026-11-28 addendum names: a dead `running` claim still arms its card
  at the front of a budget-limited release pass, still refuses the Plan Review seed, and still exempts the
  card from its own deferral.

  Real rows matter here for a reason a fake cannot supply: the lapse test is a TEXT comparison over a text
  column (`lease_expires_at` is ISO text, and `COALESCE(updated_at, created_at)` is NULL-aware), so the
  bytes the fragment emits are the claim. And the seed's dead-row retirement must land BEFORE its insert
  or `idx_workflow_work_items_one_active_task_continuation` raises — an ordering proof only the index can
  give.

  The windows are caller-supplied policy: `@fusion/core` owns no lease policy and must not import the
  engine's constants, so this file re-uses the shared fixture pair, which
  `work-item-claim-read-predicate-drift.test.ts` (engine) pins against the production pair.
  */
  describe("the occupancy read: what a claim still counts for at an admission decision", () => {
    const readWindows = (now: string) => ({
      now,
      lapseGraceMs: CLAIM_MATRIX_GRACE_MS,
      unattributedFloorMs: CLAIM_MATRIX_FLOOR_MS,
    });
    const minutesFromNow = (minutes: number) => iso(Date.now() + minutes * 60_000);

    it("counts a renewed lease and stops counting one whose grace window passed", async () => {
      const live = await seedClaim({ leaseExpiresAt: minutesFromNow(10) });
      const dead = await seedClaim({ leaseExpiresAt: minutesFromNow(-60) });
      const store = h.store();
      const ids = [live.task.id, dead.task.id];
      const windows = readWindows(new Date().toISOString());

      const armed = await store.listActiveTaskContinuationTaskIds(ids, { claimLiveness: windows });
      expect([...armed].sort()).toEqual([live.task.id]);

      // Same rows, same call, one variable: the un-armed answer is unchanged, which is what keeps every
      // pre-existing caller of this read (RUFU-986's board feed, RUFU-616's reclaim) on its old behaviour.
      await expect(store.listActiveTaskContinuationTaskIds(ids)).resolves.toEqual(new Set(ids));
    });

    it("counts a claim that never carried an expiry while its row clock is fresh, and stops once the floor passes", async () => {
      // The executor shape measured on the live board 2026-11-28: 6 `running` rows with NO expiry at all.
      // Those are live runs, so a read that de-counted them would stop counting a slot a real run holds.
      const noExpiry = await seedClaim({ leaseExpiresAt: null });
      const store = h.store();
      const ids = [noExpiry.task.id];

      const fresh = await store.listActiveTaskContinuationTaskIds(ids, {
        claimLiveness: readWindows(new Date().toISOString()),
      });
      expect([...fresh]).toEqual(ids);

      // Two hours later by the caller's clock the same row is older than the 90-minute floor, and the row
      // has still written nothing to defend itself: it stops counting.
      const aged = await store.listActiveTaskContinuationTaskIds(ids, {
        claimLiveness: readWindows(minutesFromNow(120)),
      });
      expect([...aged]).toEqual([]);
    });

    it("asks only the lease question: the card's own column and status never enter the answer", async () => {
      const first = await seedClaim({ leaseExpiresAt: minutesFromNow(10) });
      const second = await seedClaim({ leaseExpiresAt: minutesFromNow(10) });
      const store = h.store();
      // One card delivered, one still working; both claims are defended, so both still arm. The read
      // carries no card-status predicate, and adding one here would launder a delivery claim into a
      // liveness verdict.
      await store.updateTask(second.task.id, { column: "done" });

      const armed = await store.listActiveTaskContinuationTaskIds([first.task.id, second.task.id], {
        claimLiveness: readWindows(new Date().toISOString()),
      });
      expect([...armed].sort()).toEqual([first.task.id, second.task.id].sort());
    });

    it("a dead claim no longer refuses the Plan Review seed, and the seed retires it in its own transaction", async () => {
      const { task } = await seedClaim({ leaseExpiresAt: minutesFromNow(-60) });
      const store = h.store();
      const before = await store.listWorkflowWorkItemsForTask(task.id, { kinds: ["task"] });
      expect(before).toHaveLength(1);

      const seeded = await store.seedStrandedPlanReviewContinuation(
        {
          runId: `rufu-1222-occupancy-seed:${task.id}`,
          taskId: task.id,
          nodeId: "plan-review",
          kind: "task",
          state: "runnable",
          sourceColumn: "todo",
          targetColumn: "todo",
        } as never,
        { claimLiveness: readWindows(new Date().toISOString()) },
      );

      // Seeded at all is the symptom: the single-active-continuation index accepts the successor only
      // because the dead predecessor was dispositioned inside this same transaction.
      expect(seeded.seeded).toBe(true);
      expect(seeded.retiredUnclaimedCount).toBe(1);

      const after = await store.listWorkflowWorkItemsForTask(task.id, { kinds: ["task"] });
      const retired = after.find((row) => row.id === before[0].id)!;
      expect(retired.state).toBe("failed");
      // A status transition, never a delete (FN-8492's doctrine for this table).
      expect(retired.leaseOwner).toBeNull();
      expect(retired.leaseExpiresAt).toBeNull();
      // The token names the READ that excluded it, not a reconciliation verdict: the reads retire, they
      // never certify delivery. It round-trips through the read parser and cannot be read as the
      // reconciler's verified proof (the literal it carries is the reconciler's own, asserted above).
      expect(retired.lastError).toBe(`${WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX}${CLAIM_READ_SEED_STRANDED_PLAN_REVIEW}`);
      expect(parseWorkItemClaimReadExclusion(retired.lastError)).toEqual({ readId: CLAIM_READ_SEED_STRANDED_PLAN_REVIEW });
      expect(retired.lastError?.startsWith("claim-reconciled:")).toBe(false);
    });

    it("a live claim still refuses the seed, and nothing about it is touched", async () => {
      const { task, item } = await seedClaim({ leaseExpiresAt: minutesFromNow(10) });
      const store = h.store();

      const refused = await store.seedStrandedPlanReviewContinuation(
        {
          runId: `rufu-1222-occupancy-refuse:${task.id}`,
          taskId: task.id,
          nodeId: "plan-review",
          kind: "task",
          state: "runnable",
          sourceColumn: "todo",
          targetColumn: "todo",
        } as never,
        { claimLiveness: readWindows(new Date().toISOString()) },
      );

      expect(refused.seeded).toBe(false);
      expect(refused.reason).toBe("active-continuation");
      const holder = await h.store().getWorkflowWorkItem(item.id);
      expect(holder?.state).toBe("running");
      expect(holder?.leaseExpiresAt).not.toBeNull();
    });
  });

  describe("task_reviewer_runs carries its attribution from the moment it is opened", () => {
    it("writes the claiming run, the holder, and an armed lease; completion drops the lease and keeps the owner", async () => {
      const store = h.store();
      const task = await store.createTask({ description: "review attribution" });
      const at = NOW;
      const opened = await openReviewerRunForTask(store, {
        taskId: task.id,
        boardId: "",
        reviewerAgentId: "agent-reviewer",
        reworkRound: 0,
        at,
        claimRunId: "revrun-claim-1",
      });
      expect(opened.created).toBe(true);

      const live = await findLiveReviewerRunForTask(store, task.id);
      // WHO and UNTIL WHEN — the two facts fifteen `running` rows could not answer.
      expect(live?.claimRunId).toBe("revrun-claim-1");
      expect(live?.leaseOwner).toBe("agent-reviewer");
      expect(live?.leaseExpiresAt).toBe(iso(Date.parse(at) + REVIEWER_RUN_CLAIM_LEASE_MS));

      const completed = await completeReviewerRunForTask(store, {
        taskId: task.id, id: opened.id as string, status: "approve", at: iso(Date.parse(at) + 60_000),
      });
      expect(completed).toBe(true);
      const settled = await findLiveReviewerRunForTask(store, task.id);
      // A settled attempt defends nothing: the window is gone, the attribution stays for history.
      expect(settled).toBeNull();
      const rows = await listReviewerRunsForTask(store, task.id);
      expect(rows?.[0]).toMatchObject({
        id: opened.id,
        status: "approve",
        leaseOwner: "agent-reviewer",
        claimRunId: "revrun-claim-1",
        leaseExpiresAt: null,
      });
    });

    it("hands the reap an aged attempt WITH its attribution, so the row can be answered", async () => {
      const store = h.store();
      const task = await store.createTask({ description: "review reap candidate" });
      // An attempt opened at the suite's frozen clock is older than the liveness floor at the real
      // clock, which is the shape that sat `running` for six hours plus in production.
      const opened = await openReviewerRunForTask(store, {
        taskId: task.id, boardId: "", reviewerAgentId: "agent-reviewer", reworkRound: 0, at: NOW,
      });
      expect(opened.created).toBe(true);

      const candidates = await listStrandedLiveReviewerRuns(store, { limit: 500 });
      const found = candidates.find((row) => row.id === opened.id);
      expect(found).toBeDefined();
      // The sweep's audit row now names a holder and an age; a pre-migration row reports `null` there and
      // is classified by the same proof of death as before — the DDL invalidates nothing.
      expect(found?.leaseOwner).toBe("agent-reviewer");
      expect(Number.isFinite(Date.parse(String(found?.leaseExpiresAt)))).toBe(true);
    });
  });
});
