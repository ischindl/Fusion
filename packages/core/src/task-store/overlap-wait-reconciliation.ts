import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { withTaskLogProjections } from "./task-log-projections.js";
import type { TaskStore } from "../store.js";
import type { Task, TaskLogEntry, TaskOverlapWait } from "../types.js";
import type { WorkflowIr } from "../workflows/workflow-ir-types.js";
import * as schema from "../postgres/schema/index.js";
import { resolveTaskCompleteColumns, resolveTaskWipColumns, resolveTaskLifecycleColumns } from "../workflows/workflow-lifecycle-traits.js";
import { acquireTaskAdvisoryXactLock } from "./task-advisory-lock.js";
import { readTaskRowInTransaction } from "./async/async-persistence.js";
import { getTaskActivityLogEntryLimit, truncateTaskLogOutcome } from "./comments.js";
import { hasConcreteOverlapDelivery, observedOverlapDeliveries, overlapDeliveryIsSettled, overlapDeliverySnapshots, overlapPredecessorRelease, isRecoverableOverlapWaitFailure, overlapTerminalObligationDischarge, OVERLAP_TERMINAL_HOLDER_FACES, declaredDependencyIndicatorIsOwed, UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS } from "../tasks/overlap-wait-release.js";
import { findOverlapWaitCyclePartners, liveOverlapWaitBlockers, overlapWaitCycleNotice } from "./overlap-wait-cycle.js";

export interface OverlapWaitReconciliationOptions {
  /** Synchronous engine liveness/policy check, repeated against the transaction's current task. */
  resumeIf?: (task: Task) => boolean;
}
export interface OverlapWaitReconciliationResult {
  cancelledCount: number;
  clearedBlockerIds: string[];
  /**
   * Obligations this pass retired (phase `ready`) because their wait was spent on a concrete delivery.
   * Kept separate from `clearedBlockerIds`: a marker clear and an obligation retirement are two authorities, and
   * the re-write race can retire a row whose marker a sibling lane already cleared. RUFU-1132.
   */
  retiredCount: number;
  retiredBlockerIds: string[];
  /**
   * Episodes this pass ENDED because their holder can never answer them — the terminal-holder population, read
   * by CAUSE rather than by phase. Two write sites feed it and only those two: the terminal discharge (a holder
   * in a complete lane, soft-deleted, or gone, whose delivery evidence is concrete but unsettled — phase
   * `ready` with the snapshot retained) and the terminal cancellation (the same three faces with nothing to
   * deliver — phase `cancelled`). Disjoint from `retiredCount`, which names the OTHER cause: a holder that
   * actually delivered. RUFU-1232.
   *
   * The pair exists because the reporting gate downstream is `if (result.retiredCount)`, and a terminal write
   * that is not a retirement increments neither `retiredCount` nor (before this pair) anything reportable — so
   * a pass whose only writes were terminal discharges, or terminal-lane cancels, emitted no audit row at all.
   * `retiredCount`'s meaning is NOT widened. Consumer: `reconcileReleasedOverlapWaits`, which emits one
   * `task:overlap-wait-released` row per population per pass, keyed on this pair and nothing else.
   */
  terminalDischargedEpisodeIds: string[];
  terminalDischargedBlockerTaskIds: string[];
  /**
   * Count of `observed` waits this pass found unclaimed past one planning horizon and named on the card. It
   * releases nothing — naming is the whole action. RUFU-1232.
   */
  unownedAgedCount: number;
  resumed: boolean;
  /**
   * Live predecessors of THIS card that are themselves waiting on it (mutual or multi-hop file-scope wait).
   * RUFU-610's naming half: every other field in this result answers "was this wait released?", and none of
   * them could answer "is this wait a deadlock?", so six withheld cards read as six ordinary waits. Detection
   * only — no entry in this list implies a released, cancelled or resumed wait.
   */
  cyclePartnerIds: string[];
}

/*
FNXC:OverlapWaitRelease 2026-09-17-06:29:
Startup, periodic healing and every execution entry use this same reconciliation. A terminal/reset
predecessor with no delivered files is not missing evidence: its old execution has ended. Cancel only
that obligation, retaining every actual delivery for the existing Git freshness gate. Clear display
markers independently of delivery consumption. Resume ONLY missing-delivery or superseded-owner failures, in place,
without resetting steps, reviews, branches or worktrees; user pauses and live continuations always win.
*/
export async function reconcileTaskOverlapWaitsImpl(
  store: TaskStore,
  taskId: string,
  options: OverlapWaitReconciliationOptions = {},
): Promise<OverlapWaitReconciliationResult> {
  const layer = store.asyncLayer;
  if (!layer) throw new Error("Overlap reconciliation requires a PostgreSQL store");
  const projectId = layer.projectId?.trim() || "__legacy_unscoped__";
  const observed = await store.listTaskOverlapWaits(taskId);
  const initial = await store.getTask(taskId);
  const refs = new Set([taskId, ...observed.map((episode) => episode.blockerTaskId), ...[initial.overlapBlockedBy, initial.blockedBy].filter((id): id is string => Boolean(id))]);
  const completeById = new Map<string, Set<string>>();
  const wipById = new Map<string, Set<string>>();
  const irCache = new Map<string, WorkflowIr>();
  /*
  FNXC:OverlapWaitRelease 2026-10-18-18:02 (RUFU-341): this set is the ONLY test for "that predecessor is
  finished", so an empty answer must mean "this board declares no complete lane" and never "the board's
  vocabulary could not be read". It used to be built as `lanes?.complete ? [lanes.complete] : []`, which made
  a column-less (v1) or trait-less synthesized board answer empty, so a card resting in `done` was never
  recognised as terminal: no reason, no clear, on every pass, silently — while the scheduler's
  `isCompleteColumnRole` (which keeps a legacy `done` floor) called that same predecessor terminal. The card
  kept `overlapBlockedBy` plus `status="queued"`, both admission gates, and stayed unclaimable forever.
  `resolveTaskCompleteColumns` now owns that floor, so this seam and the scheduler cannot disagree.

  FNXC:OverlapWaitRelease 2026-11-04-10:10 (RUFU-469): the WIP lanes are resolved for the SAME holder ids,
  from the SAME cache, by the sibling resolver that keeps the same legacy floor. They are not optional
  input: the `delivered` release face refuses while the holder stands in a WIP lane, so a caller that could
  only supply complete lanes would answer "no WIP lane exists" for a board that has one — the same
  silent-freeze class as the paragraph above, pointed at the opposite lane. Resolving both here keeps the
  two answers unable to disagree about whose workflow they describe.
  */
  for (const id of refs) {
    completeById.set(id, new Set(await resolveTaskCompleteColumns(store, id, irCache)));
    wipById.set(id, new Set(await resolveTaskWipColumns(store, id, irCache)));
  }
  /*
  FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882 — read this map's KEYS, not just its values):
  These two maps answer for exactly the ids in `refs` and for nothing else, so `refs.has(id)` is the question
  a release call site has to ask before it builds a lane bag. The ids below are re-read inside the transaction
  and can name a holder this loop never saw; handing such an id an empty set is what RUFU-882 removes, because
  an empty `wipColumns` removes a guard while an empty `completeColumns` only withholds a release.
  */
  /*
  FNXC:OverlapWaitRelease 2026-11-18-01:03 (RUFU-1043):
  The `vacant` face may only speak about a holder resting in a lane that cannot deliver work, so the
  holder's OWN lane vocabulary is resolved here and shared through the same `irCache` the other two lane
  reads already use — one IR read per workflow per pass, not three.

  `resolveTaskLifecycleColumns` returning `undefined` is deliberately mapped to "cannot answer", never to
  "no delivering lane": RUFU-341 documents that a missing lane answer has three causes and only one of them
  means absence. Unknown vocabulary therefore refuses the face, which is the fail-closed direction.
  */
  const lifecycleById = new Map<string, Awaited<ReturnType<typeof resolveTaskLifecycleColumns>>>();
  for (const id of refs) {
    lifecycleById.set(id, await resolveTaskLifecycleColumns(store, id, irCache));
  }
  const holderLaneCannotDeliver = (id: string, column: string): boolean => {
    const lanes = lifecycleById.get(id);
    if (!lanes) return false;
    const delivering = [lanes.wip, lanes.review, lanes.complete].filter((lane): lane is string => Boolean(lane));
    return !delivering.includes(column);
  };
  /*
  FNXC:LaneWiring 2026-11-04-09:05 (RUFU-469):
  Both release call sites below pass the lane bag as an INLINE OBJECT LITERAL, and must keep doing so.
  Factoring it into a `lanesFor(id)` helper is the obvious readability move and it BREAKS the lane-wiring
  ratchet: `scripts/lib/lane-wiring-census.mjs` is a source scan that scores a call site as wired by
  finding a lane key inside an object literal in the argument position, so a helper call hides the very
  argument the census exists to watch. Measured: with the helper, `check:lane-wiring` reported this file
  at "2 unwired now, baseline allows 0" — and the only legal way to record a genuinely-wired site in that
  baseline is to declare it known-UNWIRED, which would permanently blind the ratchet to a real regression
  here. Writing the two lookups out twice is the price of the gate reading the truth off the call site.

  FNXC:LaneWiring 2026-11-25-15:03 (RUFU-882): the ternary guard that now wraps each literal stays VISIBLE to
  that scan, and that is why the fix is written this way rather than as a resolver helper. The census unwraps
  a conditional argument (`objectLiteralsFrom`) and scores the site wired when EITHER branch supplies the
  lane key, so `refs.has(id) ? { completeColumns: …, wipColumns: … } : undefined` keeps both sites watched —
  verified against the Step-0 baseline of this card, which is the only place that number is recorded.
  */
  const emptyLanes: ReadonlySet<string> = new Set<string>();
  const outcome = await layer.transactionImmediate(async (tx) => {
    await acquireTaskAdvisoryXactLock(tx, projectId, taskId);
    const raw = await readTaskRowInTransaction(tx, taskId, { includeDeleted: true }, projectId);
    const result: OverlapWaitReconciliationResult = { cancelledCount: 0, clearedBlockerIds: [], retiredCount: 0, retiredBlockerIds: [], terminalDischargedEpisodeIds: [], terminalDischargedBlockerTaskIds: [], unownedAgedCount: 0, resumed: false, cyclePartnerIds: [] };
    if (!raw || raw.deletedAt) return { result };
    const current = store.rowToTask(store.pgRowToTaskRow(raw));
    const rows = await tx.select().from(schema.project.taskOverlapWaits).where(and(
      eq(schema.project.taskOverlapWaits.projectId, projectId), eq(schema.project.taskOverlapWaits.taskId, taskId),
    )).orderBy(schema.project.taskOverlapWaits.observedAt);
    const blockerIds = new Set([...rows.map((row) => row.blockerTaskId), ...[current.overlapBlockedBy, current.blockedBy].filter((id): id is string => Boolean(id))]);
    const blockers = new Map<string, Task | undefined>();
    for (const id of blockerIds) {
      const row = await readTaskRowInTransaction(tx, id, { includeDeleted: true }, projectId);
      blockers.set(id, row ? store.rowToTask(store.pgRowToTaskRow(row)) : undefined);
    }
    /*
    FNXC:OverlapWaitRelease 2026-11-18-01:03 (RUFU-1043):
    Liveness for the `vacant` face, read HERE rather than inside the predicate. `workflow_work_items` is the
    only surface that knows whether a holder still has work it has not abandoned, and it must be read in the
    SAME transaction as the release decision — a pre-read would let a holder be dispatched between the read
    and the cancel, which is the exact race the `delivered` face's lane conjunct exists to refuse. One query
    for every blocker of this waiter, not one per row.
    */
    /*
    FNXC:OverlapWaitCycle 2026-11-28-11:58 (RUFU-610 class):
    The reverse direction of the same edge table, read in the SAME transaction as everything else here. A
    pre-transaction read would let the partner's own pass cancel or release its half between the read and the
    notice, and a notice about a cycle that already broke is a false claim on a card face. One query for every
    blocker of this waiter, mirroring the work-item liveness read directly below — not one per blocker.
    */
    const reverseBlockers = new Map<string, string[]>();
    if (blockerIds.size) {
      const reverseRows = await tx.select({
        taskId: schema.project.taskOverlapWaits.taskId,
        blockerTaskId: schema.project.taskOverlapWaits.blockerTaskId,
        phase: schema.project.taskOverlapWaits.phase,
      }).from(schema.project.taskOverlapWaits).where(and(
        eq(schema.project.taskOverlapWaits.projectId, projectId),
        inArray(schema.project.taskOverlapWaits.taskId, [...blockerIds]),
      ));
      const grouped = new Map<string, { blockerTaskId: string; phase: string | null }[]>();
      for (const row of reverseRows) {
        const bucket = grouped.get(row.taskId) ?? [];
        bucket.push({ blockerTaskId: row.blockerTaskId, phase: row.phase });
        grouped.set(row.taskId, bucket);
      }
      for (const [partnerId, edges] of grouped) {
        // A deleted or terminal holder cannot be a cycle half: its own wait is cancelled by the arms below,
        // and naming it here would report an already-resolving shape as a standing deadlock.
        const holder = blockers.get(partnerId);
        if (holder?.deletedAt) continue;
        reverseBlockers.set(partnerId, liveOverlapWaitBlockers(edges));
      }
    }
    const cyclePartnerIds = findOverlapWaitCyclePartners(
      taskId,
      liveOverlapWaitBlockers(rows.map((row) => ({ blockerTaskId: row.blockerTaskId, phase: row.phase }))),
      reverseBlockers,
    ).filter((partnerId) => !blockers.get(partnerId)?.deletedAt);
    result.cyclePartnerIds = cyclePartnerIds;
    const liveWorkItemBlockerIds = new Set<string>();
    if (blockerIds.size) {
      const live = await tx.select({ taskId: schema.project.workflowWorkItems.taskId }).from(schema.project.workflowWorkItems)
        .where(and(
          eq(schema.project.workflowWorkItems.projectId, projectId),
          inArray(schema.project.workflowWorkItems.taskId, [...blockerIds]),
          sql`${schema.project.workflowWorkItems.state} IN ('running', 'runnable', 'retrying')`,
        ));
      for (const row of live) liveWorkItemBlockerIds.add(row.taskId);
    }
    const released = new Map<string, string>();
    const retired: { episodeId: string; blockerTaskId: string; face: string; deliveryCount: number }[] = [];
    const discharged: { episodeId: string; blockerTaskId: string; face: string; evidence: string }[] = [];
    /*
    FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — one register for every terminal write):
    A wait ended by a holder that can never answer it is ONE population whatever disposition it lands in — the
    discharge (concrete-but-unsettled evidence, phase `ready`) and the terminal cancellation (nothing to
    deliver, phase `cancelled`). It is charged at BOTH write sites and nowhere else, because the reporting gate
    downstream may consult only this pair, and a population that half of the writers feed is a population that
    gets reported as whatever the other half did. `retired` stays out of it: a retirement's cause is a delivery
    that landed, which is a different fact and a different `source` in the audit row.
    */
    const terminalWrites: { episodeId: string; blockerTaskId: string }[] = [];
    const unownedAged: { episodeId: string; blockerTaskId: string; holderColumn: string | null; ageDays: number }[] = [];
    let unresolved = false;
    const now = new Date().toISOString();
    for (const row of rows) {
      const episode = { ...row, observation: row.observation ?? {} } as TaskOverlapWait;
      const blocker = blockers.get(row.blockerTaskId);
      /*
      FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882 — an id this pass never pre-read gets NO lane bag):
      `refs` is built from the two reads above the transaction; this loop keys on `row.blockerTaskId` read
      INSIDE it, and `transitionQueuedEpisode` holds the same per-task advisory lock, so a new holder id can be
      published into that window and the compare-and-set fence below still matches (it fences on `raw`, the
      in-transaction row). An id outside `refs` therefore has no resolved vocabulary, and `?? emptyLanes` here
      used to hand it an empty WIP set — which does not merely withhold a `complete` answer, it DELETES the
      first conjunct of `delivered`/`vacant`, releasing a holder that is standing in a WIP lane with a concrete
      delivery and no persisted checkout. `refs.has(...)` is the honest question, and `emptyLanes` survives for
      what it does name: a board that declares its lifecycle traits and declares no such lane (the resolvers
      keep their legacy floor for every degraded board, so a resolved empty set is never "unread").
      */
      const reason = overlapPredecessorRelease(episode, blocker, refs.has(row.blockerTaskId) ? {
        completeColumns: completeById.get(row.blockerTaskId) ?? emptyLanes,
        wipColumns: wipById.get(row.blockerTaskId) ?? emptyLanes,
      } : undefined, { hasLiveWorkItem: liveWorkItemBlockerIds.has(row.blockerTaskId),
        holderLaneCannotDeliver: blocker ? holderLaneCannotDeliver(row.blockerTaskId, blocker.column) : false });
      if (reason) released.set(row.blockerTaskId, reason);
      else released.delete(row.blockerTaskId);
      if (row.phase === "cancelled" || row.phase === "delivered" || row.phase === "ready") continue;
      /*
      FNXC:OverlapWaitRelease 2026-12-02-01:53 (RUFU-1232 — an unclaimed observation is named, never released):
      `observed` with an empty `owner` has never been claimed by an execution, so no consuming lane will ever
      retire it and no release face will ever be its wake owner. Naming it on the waiting card is the action;
      cancelling it here would free a waiter over a holder this pass may not be able to see.
      */
      if (row.phase === "observed" && row.owner == null) {
        const ageMs = Date.parse(now) - Date.parse(row.observedAt);
        if (Number.isFinite(ageMs) && ageMs >= UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS) {
          unownedAged.push({ episodeId: row.episodeId, blockerTaskId: row.blockerTaskId, holderColumn: blocker?.column ?? null, ageDays: Math.floor(ageMs / 86_400_000) });
        }
      }
      const captured = observedOverlapDeliveries(episode);
      // A later execution of a Reset predecessor must not be substituted for the discarded one.
      const deliveries = captured.length ? captured : blocker && reason !== "reset" ? overlapDeliverySnapshots(blocker) : [];
      const concrete = deliveries.some(hasConcreteOverlapDelivery);
      // FNXC:OverlapWaitRelease 2026-09-17-06:38: Legacy receipts can contain delivery proof absent from observations. Keep that obligation fail-closed: aggregated proofs lack predecessor identity, so neither cancel nor fabricate an attributed snapshot.
      const receiptHasDelivery = episode.receipt?.deliveryProofs?.some((proof) => proof.landedSha || Array.isArray(proof.landedFiles) || proof.noOp);
      if (reason && !concrete && !receiptHasDelivery) {
        const updated = await tx.update(schema.project.taskOverlapWaits).set({
          phase: "cancelled", owner: null, checkoutEpoch: null, revision: row.revision + 1,
          observation: { ...episode.observation, releaseReason: reason }, updatedAt: now,
        }).where(and(eq(schema.project.taskOverlapWaits.projectId, projectId), eq(schema.project.taskOverlapWaits.taskId, taskId),
          eq(schema.project.taskOverlapWaits.episodeId, row.episodeId), eq(schema.project.taskOverlapWaits.revision, row.revision))).returning();
        if (updated.length) {
          result.cancelledCount++;
          /*
          FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — a terminal cancel is a terminal write): This arm
          and the discharge below are one population by CAUSE (the holder can never answer the wait), so this is
          the second of the two sites that must charge `terminalWrites`. The other faces (`reset`, `delivered`,
          `vacant`) cancel for reasons that are not about terminality and stay out of the register; `cancelledCount`
          keeps counting every face exactly as it always did.
          */
          if (OVERLAP_TERMINAL_HOLDER_FACES.includes(reason)) terminalWrites.push({ episodeId: row.episodeId, blockerTaskId: row.blockerTaskId });
        } else unresolved = true;
      } else {
        // A delivery this pass cannot name concretely keeps the wait unresolved; it is never retired either.
        // FNXC:OverlapWaitRelease 2026-11-26-23:41 (RUFU-1038): the inline `!hasConcreteOverlapDelivery(d) ||
        // (d.evidence === "unavailable" && !d.landedSha)` clause WAS this file's own spelling of "is my
        // predecessor delivered" and is now the shared predicate, so retirement and the engine's resume gate
        // cannot drift on it again. `concrete` above stays a separate short-circuit: an empty delivery SET is
        // unresolved no matter how each hypothetical entry would score.
        const deliveryUnproven = !concrete || deliveries.some((delivery) => !overlapDeliveryIsSettled(delivery));
        const needsCapture = !captured.length && concrete;
        /*
        FNXC:OverlapWaitRelease 2026-11-23-21:35 (RUFU-1132 — a released wait retires its durable obligation):
        Every path ABOVE this branch either cancelled a terminal predecessor's obligation or captured its
        delivery, and this branch is where a CONCRETE delivery lives. Until now the concrete case wrote nothing at
        all when the snapshot had already been captured, so the episode stayed pending forever. The pending set is
        read by the acquisition gate (`synchronizeOverlapWaitBeforeExecution`), not by the marker, so a card whose
        visible marker this very pass had just healed was refused on its next acquisition and `holdRefusedAcquisition`
        re-wrote the marker it had just been healed out of: the card never resumed and never stopped being a
        candidate, and its `agent-log.jsonl` froze while `listPendingOverlapWaitTaskIds` kept naming it. Measured
        exemplar: a card queued behind a Done, checkout-free holder whose delivery landed as an attributed commit,
        33 cards stacked behind it, zero progress for hours with `graphResumeRetryCount` already at its ceiling.

        Retirement is the discharge of a spent wait, and it is legal on exactly this branch's own evidence — the
        release face has SPOKEN (`reason` is what the clear below is already acting on) and every observed delivery
        is concrete. It is deliberately not a fifth release face and it reuses no new predicate:
          * `reason` must be present, so retirement can never precede or substitute for a release decision, and a
            `reset` face never retires — a re-executed predecessor is a new wait, which is why the snapshot read
            above already refuses to substitute its deliveries;
          * `deliveryUnproven` must be false, so a holder that is Done but whose landed-file attribution failed,
            and a multi-repository card that named only some of its repositories, stay pending — retirement is
            never authority to release, and the fail-closed direction RUFU-469 established (a WIP-lane holder, or
            any holder still holding an unmerged checkout, keeps every waiter blocked) is untouched because that
            refusal happens UPSTREAM, where `reason` never becomes truth;
          * an outstanding reviewer revalidation demand never retires: the reviewer asked for a re-check, and a
            historical delivery is not the answer to that question.

        The write reuses the release vocabulary (`releaseReason` stamped, same revision CAS) rather than inventing
        a second one, and it deliberately does NOT mirror the cancel branch's claim erasure:

        FNXC:OverlapWaitObligationRetirement 2026-12-18-08:56 (RUFU-1193 — a retired row keeps its claim so the
        briefing acknowledgement can still consume it):
        A retirement - and the terminal discharge below - KEEPS `owner` and `checkoutEpoch`. `ready` is the one
        phase the briefing reader selects (`phase === "ready"` plus `receipt.briefing`, in
        `readOverlapResumeContextDelivery`), and `acknowledgeOverlapResumeContext` refuses any episode whose
        `owner` is falsy, because the store seam it calls fences publication on `owner` equality and
        `executionIdentityMatches`. Erasing the claim in the retirement write therefore produced exactly the row
        shape the reader is built to find and the acknowledgement is built to refuse: a claimed episode carrying
        `receipt.briefing` was retired at `freshness-pending`, could never reach `delivered`, and its briefing was
        re-read into every later step prompt of the card forever. The claim is what a stale publication is fenced
        by, and it is still fenced after this change: retirement eligibility reads `reason`, the `reset` face,
        concreteness, settled-ness and `receipt.decision !== "revalidate"` - never `owner` - and this statement's
        own `revision` compare-and-set refuses a publication from a run that started before the retirement, while
        `completeTaskOverlapWaitImpl` keeps fencing acknowledgement on `owner` equality and identity. The earlier
        justification for the clear ("a claimed row would otherwise never become eligible for retirement") was
        false: the `retire` predicate below never reads `owner`.

        Consequence a reader must not misread: a retired row is STILL pending. The `ready` phase is inside the
        shared pending-obligation vocabulary (everything except the terminal `delivered` and `cancelled` phases), so
        the pending-obligation read keeps naming the card and the row stays visible with its delivery snapshot as a
        forensic record. No later pass re-proves freshness for a retired row: the resume gate's all-`ready`
        pass-through returns the retained briefing with no git containment probe, and the only writer that moves a
        row back to `observed` is the Reset re-arm in `ensureObserved`, gated on `observation.blockerResetAt`,
        which retirement never sets. Retirement is not consumption - it stops the refusal, and only a real execution
        consumes; once the delivering lane acknowledges the briefing the row reaches `delivered` and leaves that
        vocabulary.
        */
        const retire = reason && reason !== "reset" && concrete && !deliveryUnproven
          && episode.receipt?.decision !== "revalidate" ? reason : undefined;
        /*
        FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — the measured bucket this arm writes):
        Between the cancel branch above (terminal holder, NO delivery to name) and the retirement just above
        (concrete, SETTLED delivery) sat a bucket that wrote nothing at all: a holder in a complete lane whose
        delivery is concrete but unsettled. `attribution-failed` with no landed sha, or a workspace holder that
        named one of its two repositories, is exactly that shape, and a card resting in `done` has no future
        pass that can ever settle it — measured 66 `done` holders over 1031 waits and 193 frozen cards, oldest
        observation 2026-09-12. The same arm also catches a SETTLED delivery whose retirement is blocked only by
        a `revalidate` receipt that no drain phase will ever clear, because the phase pair below already excludes
        every phase where a revalidation is genuinely live.

        It is deliberately ordered AFTER `retire` and receives `retirementClaimed`: the two arms must never both
        write one row, and their causes are different populations in the audit trail (RUFU-1132's retirement
        versus this card's terminal holder). The predicate is pure and lives beside the release faces, so this
        write, the pg suite and a planner read the same rule; it demands no delivery PROOF and instead demands a
        named delivery SET, a discharge phase, and the absence of every live claim.
        */
        const terminalDischarge = overlapTerminalObligationDischarge({
          release: reason,
          blocker,
          phase: row.phase,
          hasLiveWorkItem: liveWorkItemBlockerIds.has(row.blockerTaskId),
          hasConcreteDelivery: concrete,
          retirementClaimed: Boolean(retire),
        });
        let rowDischarged = false;
        if (needsCapture || retire || terminalDischarge) {
          const updated = await tx.update(schema.project.taskOverlapWaits).set({
            observation: {
              ...episode.observation,
              // A discharge keeps whatever delivery evidence exists (it is the unsettled-ness, or the undrainable
              // receipt, that is terminal - not the absence of evidence), so the retained snapshot stays readable
              // as a forensic record of what the wait was spent on.
              ...(needsCapture ? { deliveries } : {}),
              ...(retire ? { releaseReason: reason, retiredAt: now } : {}),
              ...(terminalDischarge ? { releaseReason: reason, dischargedAt: now } : {}),
            },
            ...(terminalDischarge ? { phase: terminalDischarge as "ready" }
              : retire ? { phase: "ready" as const } : {}),
            revision: row.revision + 1, updatedAt: now,
          }).where(and(eq(schema.project.taskOverlapWaits.projectId, projectId), eq(schema.project.taskOverlapWaits.taskId, taskId),
            eq(schema.project.taskOverlapWaits.episodeId, row.episodeId), eq(schema.project.taskOverlapWaits.revision, row.revision))).returning();
          if (!updated.length) unresolved = true;
          // `terminalDischarge` is unrepresentable without a `reason` (the predicate returns undefined for no
          // face), so the conjunct is a narrowing for the compiler, not a new condition.
          else if (terminalDischarge && reason) {
            rowDischarged = true;
            discharged.push({
              episodeId: row.episodeId, blockerTaskId: row.blockerTaskId, face: reason,
              evidence: deliveryUnproven ? "unsettled delivery evidence retained" : "undrained review revalidation demand",
            });
            terminalWrites.push({ episodeId: row.episodeId, blockerTaskId: row.blockerTaskId });
          } else if (retire) retired.push({ episodeId: row.episodeId, blockerTaskId: row.blockerTaskId, face: retire, deliveryCount: deliveries.length });
        }
        /*
        FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — a discharged row is not an unresolved wait):
        `unresolved` gates the resume arm below, so leaving it set for a row this pass just ended would keep the
        waiter's recoverable `failed` error exactly as long as the bug this card removes. It stays set for every
        OTHER unsettled row — including one whose write lost the revision compare-and-set — because an obligation
        still owed must not resume blind.
        */
        if (deliveryUnproven && !rowDischarged) unresolved = true;
      }
    }
    const ownComplete = completeById.get(taskId)?.has(current.column) === true;
    const values: Partial<typeof schema.project.tasks.$inferInsert> = {};
    for (const key of ["overlapBlockedBy", "blockedBy"] as const) {
      const id = current[key];
      if (!id) continue;
      const blocker = blockers.get(id);
      /*
      FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882): same rule as the episode loop, same reason — the
      declared marker is re-read from `current` inside the transaction, so it can name an id the pre-read never
      saw. `released.get(id)` above can only hold an answer this pass already refused for that id, so the
      fallback call is where an unresolved bag would otherwise reach the predicate.
      */
      const reason = released.get(id) ?? overlapPredecessorRelease({ observedAt: now }, blocker, refs.has(id) ? {
        completeColumns: completeById.get(id) ?? emptyLanes,
        wipColumns: wipById.get(id) ?? emptyLanes,
      } : undefined, { hasLiveWorkItem: liveWorkItemBlockerIds.has(id),
        holderLaneCannotDeliver: blocker ? holderLaneCannotDeliver(id, blocker.column) : false });
      /*
      FNXC:OverlapWaitRelease 2026-12-06-16:01 (CEO, declared-dependency retention):
      The exemption is no longer keyed on `reset` alone. The `vacant` face nulls `blockedBy` because the holder
      looks idle, and the executor pre-dispatch dependency gate re-authors the very same wait one pass later
      because `task.dependencies` still names that holder; `stranded-continuation-reclaim` then reads the
      nulled indicator against the row's `dependency:<id>` reason, calls the wait stale, and re-queues. That
      three-seam loop is measured on twelve cards (RUFU-577 one period: clear 11:28:27 → re-queue 14:29:14 →
      unmet dependencies 20:11:38) and it is what starved the planning window to `dispatchedCount: 0`.
      The retained-face set is the exported literal, never a re-spelled string here.
      */
      const owedDeclaredDependency = declaredDependencyIndicatorIsOwed({
        key,
        face: reason,
        declared: current.dependencies?.includes(id) === true,
      });
      // A declared dependency is operator intent: an idle or reset holder has not satisfied it, only a terminal or delivered one has.
      if (ownComplete || (reason && !owedDeclaredDependency)) {
        values[key] = null;
        if (!result.clearedBlockerIds.includes(id)) result.clearedBlockerIds.push(id);
      }
    }
    const overlapRemains = values.overlapBlockedBy === null ? null : current.overlapBlockedBy;
    const blockedRemains = values.blockedBy === null ? null : current.blockedBy;
    if (result.clearedBlockerIds.length && current.status === "queued" && !overlapRemains && !blockedRemains && !current.paused && !current.userPaused) values.status = null;
    if (rows.length && !unresolved && !ownComplete && current.status === "failed" && isRecoverableOverlapWaitFailure(current.error)
      && !current.paused && !current.userPaused && !current.externalBlock && options.resumeIf?.(current)) {
      const active = await tx.select({ id: schema.project.workflowWorkItems.id }).from(schema.project.workflowWorkItems).where(and(
        eq(schema.project.workflowWorkItems.projectId, projectId), eq(schema.project.workflowWorkItems.taskId, taskId),
        sql`${schema.project.workflowWorkItems.state} IN ('runnable', 'running', 'held', 'retrying')`,
      )).limit(1);
      if (!active.length) {
        values.status = null;
        values.error = null;
        result.resumed = true;
      }
    }
    result.retiredCount = retired.length;
    result.retiredBlockerIds = [...new Set(retired.map((entry) => entry.blockerTaskId))];
    /*
    FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — the population the healing lane reports):
    One register, both terminal write sites. `episodeIds` is the count the audit row carries, and it is deliberately
    episodes rather than holders: one holder can owe this waiter several episodes, and a pass that ended three of
    them must not report one. `retiredCount` / `retiredBlockerIds` above keep counting the retirement arm alone —
    their meaning is NOT widened, because the reporting gate that reads them (`if (result.retiredCount)`) would
    otherwise start claiming terminal causes it never observed.
    */
    result.terminalDischargedEpisodeIds = terminalWrites.map((entry) => entry.episodeId);
    result.terminalDischargedBlockerTaskIds = [...new Set(terminalWrites.map((entry) => entry.blockerTaskId))];
    result.unownedAgedCount = unownedAged.length;
    /*
    FNXC:OverlapWaitRelease 2026-11-23-21:40 (RUFU-1132):
    One bounded History line per retired episode, so an operator can read WHY the wait ended from the card rather
    than from a query. It reuses the existing `Overlap wait released behind <predecessor>` sentence family — the one
    `completeTaskOverlapWait` already writes on the consuming path — with the release face and the retained delivery
    count as its outcome, and it is deduped per episode by `dedupeKey` exactly as that seam dedupes its own release
    line. Paths, prompt text and error prose stay out of it: the face name and a count are the whole fact.

    It is written from the same transaction as the retirement, and the retirement is the only trigger, so a second
    pass that retires nothing appends nothing. A retirement can happen with no marker to clear (a sibling lane got
    there first), which is why the early return below asks about the log lines too — a discharge nobody can read is
    the silent-evidence half of the defect this card exists to close.
    */
    const priorLog = current.log ?? [];
    const logEntries: TaskLogEntry[] = retired
      .filter((entry) => !priorLog.some((existing) => existing.dedupeKey === `overlap-wait-retired:${entry.episodeId}`))
      .map((entry) => ({
        timestamp: now,
        dedupeKey: `overlap-wait-retired:${entry.episodeId}`,
        action: `Overlap wait released behind ${entry.blockerTaskId}`,
        outcome: truncateTaskLogOutcome(`${entry.face}; ${entry.deliveryCount} delivered snapshot(s) retained; obligation retired`),
      }));
    /*
    FNXC:OverlapWaitRelease 2026-12-02-01:53 (RUFU-1232 — every discharge says why where the operator reads):
    No board surface can read run-audit, so a discharge that lives only in a row is a claim nobody can see. One
    deduped History line per discharged episode (face + what happened to the delivery evidence), and one per
    unowned observation that aged past its horizon. Neither line names paths, diffs or error prose: the face, the
    holder id and an age are the whole fact, and the pause vocabulary is untouched — a release never sets
    `userPaused`, which the same card states as a requirement and the test below asserts.
    */
    for (const entry of discharged) {
      const key = `overlap-wait-discharged:${entry.episodeId}`;
      if (priorLog.some((existing) => existing.dedupeKey === key)) continue;
      logEntries.push({
        timestamp: now, dedupeKey: key,
        action: `Overlap wait discharged behind ${entry.blockerTaskId}`,
        outcome: truncateTaskLogOutcome(`${entry.face}; holder can never answer this wait; ${entry.evidence}; obligation no longer owed`),
      });
    }
    for (const entry of unownedAged) {
      const key = `overlap-wait-unowned-horizon:${entry.episodeId}`;
      if (priorLog.some((existing) => existing.dedupeKey === key)) continue;
      logEntries.push({
        timestamp: now, dedupeKey: key,
        // The holder's lane is part of the fact an operator acts on: "an unclaimed wait behind a card that is
        // itself sitting in `done`" and "behind a card still in planning" are different repairs.
        action: `Overlap wait behind ${entry.blockerTaskId} has no claim owner`,
        outcome: truncateTaskLogOutcome(`holder lane ${entry.holderColumn ?? "unknown"}; unclaimed ${entry.ageDays}d (horizon ${Math.round(UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS / 3_600_000)}h); resolve it or name a release owner`),
      });
    }
    if (result.clearedBlockerIds.length || result.resumed) logEntries.push({ timestamp: now, action: result.resumed
      ? "Overlap predecessor reconciled — resuming execution in place"
      : "Cleared obsolete overlap/dependency indicators", outcome: [...new Set(result.clearedBlockerIds)].join(", ") });
    /*
    FNXC:OverlapWaitCycle 2026-11-28-11:58 (RUFU-610 class):
    Written only when the reverse edge was actually read and closes a cycle, and deduped by the partner set
    rather than by a pass counter, so a six-card deadlock announces once per card instead of once per poll.
    A card whose wait was just released by this same pass is NOT annotated: the release is the true news and
    a cycle line beside it would contradict it, so the notice is withheld whenever this pass cleared or
    retired anything on the offending partner. Detection writes no column, no status, no pause and releases
    no wait — the breaker is RUFU-1246's job, not this seam's.
    */
    if (cyclePartnerIds.length && !result.clearedBlockerIds.length && !result.retiredBlockerIds.length && !result.terminalDischargedBlockerTaskIds.length) {
      const notice = overlapWaitCycleNotice(cyclePartnerIds, now);
      if (notice && !priorLog.some((existing) => existing.dedupeKey === notice.dedupeKey)) logEntries.push(notice);
    }
    if (!Object.keys(values).length && !logEntries.length) return { result };
    const log = [...priorLog, ...logEntries].slice(-getTaskActivityLogEntryLimit());
    // FNXC:OverlapWaitRelease 2026-09-17-06:38: Also fence legacy writers which do not yet take the task advisory lock. A concurrent pause, Reset, retry or replacement blocker must win over this snapshot.
    /* FNXC:TaskLogProjections 2026-10-10-20:01 (RUFU-615): pairing the derived columns with this `log`
       write is what keeps a later log-free board read from answering off the previous envelope. */
    const [updated] = await tx.update(schema.project.tasks).set(withTaskLogProjections({ ...values, log, updatedAt: now }) as never).where(and(
      eq(schema.project.tasks.projectId, projectId), eq(schema.project.tasks.id, taskId), isNull(schema.project.tasks.deletedAt),
      eq(schema.project.tasks.updatedAt, current.updatedAt),
      sql`${schema.project.tasks.status} IS NOT DISTINCT FROM ${raw.status ?? null}`,
      sql`${schema.project.tasks.error} IS NOT DISTINCT FROM ${raw.error ?? null}`,
      sql`${schema.project.tasks.paused} IS NOT DISTINCT FROM ${raw.paused ?? null}`,
      sql`${schema.project.tasks.userPaused} IS NOT DISTINCT FROM ${raw.userPaused ?? null}`,
      sql`${schema.project.tasks.overlapBlockedBy} IS NOT DISTINCT FROM ${raw.overlapBlockedBy ?? null}`,
      sql`${schema.project.tasks.blockedBy} IS NOT DISTINCT FROM ${raw.blockedBy ?? null}`,
    )).returning();
    if (!updated) { result.resumed = false; result.clearedBlockerIds = []; }
    return { result, task: updated ? store.rowToTask(store.pgRowToTaskRow(updated)) : undefined };
  });
  if (outcome.task) {
    await store.atomicWriteTaskJson(store.taskDir(taskId), outcome.task).catch(() => undefined);
    if (store.isWatching) store.taskCache.set(taskId, { ...outcome.task });
    store.emitTaskLifecycleEventSafely("task:updated", [outcome.task]);
  }
  return outcome.result;
}
