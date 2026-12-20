/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
The engine half of the durable withheld-hold->WIP-crossing park. One module owns both directions — turning
a boundary suspension or a sweep verdict into an episode, and deciding whether that episode justifies a
record — so the two writers (the graph's suspended arm and the hold/release sweep) cannot disagree about
what a park means, which is the same reason RUFU-273 kept triage and the reconciliation sweep behind one
`planAdmissionStallWrite`.

Why the durable marker exists at all is measured on the board this task fixes: a card refused at a
hold->WIP seam changes NOTHING on its row (`column`, `status`, `updated_at` all frozen), so the next
dispatch is indistinguishable from the first and repeats it forever — 973 `task:workflow-run-suspended`
rows for 32 cards in 6 h on one board, 16 536 refusals for ONE card across 2 d 19 h on another, with zero
cards ever reaching `in-progress`. A second refusal of an UNCHANGED condition adds one durable marker
refresh at most per `WIP_ADMISSION_STALL_REFRESH_FLOOR_MS` and one audit row at most, and the marker is
what lets the dispatcher decline to re-run a card that is already parked at the seam.

The three rules that make the marker safe to write on a hot path:

1. **Key-preserving write only.** Everything goes through `sourceMetadataPatch`; a whole-field wipe of
   `sourceMetadata` would orphan `duplicateOf`, `handoffFrom`, and the RUFU-273 planning episode beside
   it. RUFU-377 deleted a field for exactly that kind of collateral damage.
2. **Never a gate on its own.** This episode explains a wait; it must never decide one alone. Admission,
   release, and merge read other authorities. RUFU-047 froze a board on a marker that gated dispatch
   while its clearing write sat behind the fence the marker had installed — the clearing side of that
   lesson is implemented at the move seam, and this module deliberately owns no decision.
   Dispatch deferral is the one place the marker is consulted for a decision, and the code-review P0
   (RUFU-393) proved the qualifier is load-bearing: deferring on the marker ALONE froze every card whose
   remaining work lives in the refused column, which is where `wipAdmissionParkDefersGraphEntry` demands
   a second, independent authority — the card's own pending work items — before it drops a dispatch.
3. **A human hold is not a capacity park.** A card behind `release: "manual"` or `"external-event"` is
   waiting for a person or an event, and labeling that `capacity` sends the operator to a limit slider
   that has nothing to do with the hold. `capacityParkEligible` is where that fact is enforced.

FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
Both writer arms — the graph's suspended branch (`execute-workflow-graph.ts`) and the hold/release
sweep publisher (`publishWipAdmissionHold`) — now emit exactly one `task:workflow-run-suspended`
audit row per accepted episode write, through the FN-9175 bounded seam. `recordWipAdmissionPark`
answers "is an audit row warranted for this write?" via `auditRowWarranted`; the graph arm consumes
that answer at its emit site, and the sweep arm now owns its emit site INSIDE `publishWipAdmissionHold`
so no future caller can silently discard the decision again. `auditRowWarranted: false` means the
condition is unchanged inside the refresh floor and the caller stays silent — recording nothing is
the correct outcome, not a failure to record.
*/
import {
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  clearWipAdmissionStallPatch,
  formatWipAdmissionStallWait,
  isWipRefusalGate,
  isTaskWipAdmissionReadinessReason,
  isWorkItemClaimProvenNonLive,
  readAssignedAgentLaneDownEpisode,
  readWipAdmissionStallEpisode,
  resolveWorkflowIrForTask,
  WIP_ADMISSION_READINESS_STALL_SENTENCES,
  WIP_ADMISSION_STALL_METADATA_KEY,
  WIP_ADMISSION_STALL_REFRESH_FLOOR_MS,
  wipAdmissionEpisodeIsReadiness,
  wipAdmissionParkSignature,
  wipAdmissionStallWrite,
  type Task,
  type TaskStore,
  type TaskWipAdmissionStallCode,
  type TaskWipAdmissionReadinessReason,
  type TaskWipRefusalGate,
  type TaskWipAdmissionStallEpisode,
  type WorkflowIr,
  type WorkflowIrColumn,
  type WorkflowWorkItem,
  type WorkflowWorkItemKind,
  type CapacityRejectionFacts,
  type Settings,
} from "@fusion/core";
// FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6): claim read 4 of the census in
// `workflows/claim-liveness.ts`; it takes the same occupancy windows every other claim read uses, so this
// probe cannot grow a private opinion about a lease.
import { workItemClaimOccupancyWindows } from "../workflows/claim-liveness.js";
import { executorLog } from "../logger.js";
/*
FNXC:UnclaimedWorkClaimantVerdict 2026-11-28-03:11 (RUFU-1110):
Value import in THIS direction only, and it is cycle-safe: `unclaimed-graph-work-for-task.ts` imports
nothing from `execution/` (its own module note says the release seam sits BELOW it in the import graph), and
`execution/hold-release.ts` already imports that module at runtime. The claimant verdict is read here rather
than passed in because BOTH authors of a WIP-admission park — the release sweep and the graph's own entry
seam — must render the same sentence, and a caller-supplied string would give the two writers two opinions
about what the claimant said.
*/
import { readEpisode as readUnclaimedWorkEpisode } from "../workflows/unclaimed-graph-work-for-task.js";
import type { UnclaimedGraphWorkEpisode } from "../workflows/unclaimed-graph-work.js";
/*
FNXC:WipAdmissionHeldReason 2026-11-20-22:52 (RUFU-758):
Type-only import, deliberately: `hold-release.ts` imports `publishWipAdmissionHold` from THIS module at
runtime, so a value import in this direction would be a real module cycle. `import type` is erased, which
is what lets the refusal-to-gate table below be `Record<WipAdmissionRejection, …>` and therefore total by
construction - the compiler, not a test, is what makes an unmapped refusal impossible.
*/
import type { WipAdmissionRejection } from "./hold-release.js";
/*
FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
The sweep arm of the WIP-admission park previously discarded `recordWipAdmissionPark`'s
`{ accepted, auditRowWarranted, episode }` decision, so the durable episode was written with ZERO
`task:workflow-run-suspended` audit rows fleet-wide. This module now owns the sweep arm's emit site
inside `publishWipAdmissionHold` itself, so no future caller can silently drop the decision again.
The emit goes through the FN-9175 bounded seam and is fire-and-forget: telemetry must never become
a lifecycle dependency of the sweep.
*/
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import {
  capacityGateFactsAuditMetadata,
  safeComputeDeferralCapacityGateFacts,
} from "../workflows/capacity-gate-facts.js";
/*
FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
Type-only import, deliberately: `workflow-column-boundary.ts` already VALUE-imports from THIS module
(at workflow-column-boundary.ts:76), so a value import back across that edge is a real module cycle
whose `export const` can land in TDZ. `import type` is erased, which is the cycle-free form.
*/
import type { WorkflowDeferralReason } from "../workflows/workflow-column-boundary.js";

/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
The card-History mirror's re-announcement window. It is deliberately WIDER than the durable marker's refresh
floor: the marker must refresh on its own cadence to keep `lastAt` honest and keep the audit row bounded to
changed conditions, while a History line is something an operator reads, and one line per hour already
states "still refused" without turning a 2-day wait into 2 800 unreadable rows. The signature stays the
dedupe key, so a NEW refusal (different gate, different column pair) announces immediately regardless.
*/
export const WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS = 60 * 60_000;

/**
 * The marker half of the deferral decision: is this card still parked at the seam right now?
 *
 * FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
 * A card whose row still carries a fresh marker for the column it is standing in has ALREADY been refused at
 * that seam, and re-running the graph cannot change the answer: the crossing is the hold/release sweep's to
 * make, not the graph's. Re-entering was the storm itself — one card wrote 16 536 refusal rows over 2 d 19 h
 * by being dispatched every few minutes to discover the same boundary every time, each pass costing a graph
 * run, a continuation write, and an audit row for a condition only a release can change.
 *
 * FNXC:WipAdmissionPark 2026-11-02-09:21 (RUFU-393 code-review P0):
 * This function is the marker conjunct ONLY — it reads no other authority and therefore answers a question
 * narrower than "may this dispatch be dropped". Nothing may call it to drop a dispatch: the code-review P0
 * was exactly a surface that did, and it froze cards whose remaining work (plan, plan-review) lives in the
 * refused column. Every graph-entry surface calls `wipAdmissionParkDefersGraphEntry`, which adds the
 * gate-remedy and pending-work authorities. "ONE predicate shared by every surface" still holds — it is
 * that entry function, deliberately not two copies; the principal-hold cooldown is the cautionary precedent
 * (RUFU-1511 / PR #3317) of a guard that got copied and stopped firing.
 *
 * Three conjuncts, because a marker that no longer describes reality must never suppress a dispatch:
 * - the marker names THIS column as where the card is parked (`fromColumn`), so a card that moved on is
 *   never held back by a stale claim;
 * - the marker is still FRESH (one refresh floor old at most). Freshness is the release signal: the sweep
 *   refreshes it while the card is refused, and a card that crossed had it cleared at the move seam, so a
 *   marker nobody has refreshed for a floor is a marker whose condition stopped being observed;
 * - the caller supplies the episode it already read, so no surface re-reads `sourceMetadata` differently.
 */
export function wipAdmissionParkDefersDispatch(
  task: Pick<Task, "id" | "column" | "sourceMetadata">,
  now: number = Date.now(),
): { episode: TaskWipAdmissionStallEpisode; ageMs: number } | undefined {
  const parked = readWipAdmissionStallEpisode(task.sourceMetadata);
  if (!parked || parked.fromColumn !== task.column) return undefined;
  const ageMs = now - Date.parse(parked.lastAt);
  if (!Number.isFinite(ageMs) || ageMs >= WIP_ADMISSION_STALL_REFRESH_FLOOR_MS) return undefined;
  return { episode: parked, ageMs };
}

/*
FNXC:WipAdmissionPark 2026-11-02-09:21 (RUFU-393 code-review P0):
The deferral below exists to stop exactly ONE loop — a card being re-dispatched so the graph can
re-discover a hold→WIP crossing that only the release sweep is allowed to make. It must never become a
gate on work the card CAN still do, and the first cut could not honour that sentence: its only conjuncts
were "fresh marker" + "names this column", and the two gates whose entire remedy IS a graph run in that
same column satisfy both.

`awaiting-planning` is written whenever `evaluateCapacityHoldReadiness` finds the card unplanned or its
Plan Review unfinished (`seed-prompt`, `plan-review-pending`, `planning-status`, `needs-replan`), and
`awaiting-approval` whenever a human decision is outstanding. On both builtin IRs `plan`, `plan-review`,
`plan-replan` and `plan-review-no-op` are authored with `column: "todo"` — the very column the marker
names — so the sequence was: sweep parks the unplanned card, the planning-continuation drain calls
`execute()`, the deferral silently drops it, the card is therefore never planned, the sweep re-publishes
the verdict and re-stamps `lastAt` every floor, and the deferral never expires. A permanent, invisible
hold with no audit row and no History line (the `awaiting-planning` arm returns before the mirror), which
also neuters FN-8592's re-seeded Plan Review continuation — the sweep keeps re-seeding work that nothing
is allowed to run.

That is Rule 2 of this module inverted: an episode explains a wait, it never decides one. These two gates
therefore never defer a dispatch, whatever else the marker says.
*/
const WIP_ADMISSION_GATES_WITH_IN_LANE_REMEDY: readonly TaskWipAdmissionStallCode[] = [
  "awaiting-planning",
  "awaiting-approval",
];

/** True when a gate's own remedy is graph work in the card's current column, so a dispatch may never be dropped for it. */
export function wipAdmissionGateHasInLaneRemedy(code: TaskWipAdmissionStallCode): boolean {
  return WIP_ADMISSION_GATES_WITH_IN_LANE_REMEDY.includes(code);
}

/** The one store read the in-lane probe needs; every real TaskStore has it, a minimal adapter may not. */
export interface WipAdmissionWorkReadStore {
  listWorkflowWorkItemsForTask?: (taskId: string, opts?: { kinds?: WorkflowWorkItemKind[] }) => Promise<WorkflowWorkItem[]>;
}

/**
 * The canonical store-backed probe, so the two graph-entry surfaces wire the SAME question rather than each
 * writing its own read — the failure RUFU-1511 / PR #3317 recorded for the principal-hold cooldown.
 */
export function wipAdmissionInLaneWorkProbe(store: WipAdmissionWorkReadStore | undefined): (task: Pick<Task, "id" | "column">) => Promise<boolean> {
  return (task) => wipAdmissionInLaneWork(store, task);
}

/**
 * FNXC:WipAdmissionPark 2026-11-02-09:21 (RUFU-393 code-review P0):
 * Does this card have unfinished graph work in the column it is standing in?
 *
 * The second half of the answer to "why can't the deferral just read the marker?": a `downstream-full`
 * refusal is a genuine capacity wait for the CROSSING, and an exemption keyed on the gate code alone
 * would still freeze a card that is refused for capacity *and* has a pending Plan Review to run — the
 * combination the review named, because the sweep records `downstream-full` before readiness is ever
 * consulted. So the question is asked of the work itself, with the same read the graph makes when it
 * resolves its own continuation: the ACTIVE `kind:"task"` rows for this task, and whether any of them
 * sits at a node whose authored `column` is the card's current column. Work in-lane means the run has
 * something to do besides re-approach the refused boundary, so it runs.
 *
 * Every unknown answer is `true`. This function decides whether to SKIP real work, which makes it the
 * one place in this module where failing open and failing closed are not symmetric: a false `true` costs
 * one bounded graph run (and the audit row behind it is already capped by the refresh floor), while a
 * false `false` is the permanent silent hold this note describes. Hence: no work-item reader, a throwing
 * read, an unresolvable workflow, a non-v2 IR, a node absent from the IR (a foreach template node the
 * graph itself re-enters at its column resume node) and a node with no authored column all dispatch.
 */
export async function wipAdmissionInLaneWork(
  store: WipAdmissionWorkReadStore | undefined,
  task: Pick<Task, "id" | "column">,
): Promise<boolean> {
  if (!store || typeof store.listWorkflowWorkItemsForTask !== "function") return true;
  try {
    const items = await store.listWorkflowWorkItemsForTask(task.id, { kinds: ["task"] });
    /*
    FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
    Claim read 4 of the census in `workflows/claim-liveness.ts`, and the one this probe had wrong in the
    dangerous direction: a dead-lease `running` row is not "in-lane work" — running the graph for it means
    dispatching a continuation nobody is defending — and it is not "nothing to do here" either. It is the
    reason the card was being EXEMPTED from deferral by a claim that defends nothing: measured 2026-11-26, a
    card whose only active row was a dead `running` claim kept answering `true` here, so a `downstream-full`
    refusal was exempted from its own deferral indefinitely and the episode never expired.

    The exclusion is the narrowest thing that fixes that and stays honest to the fail-open rule above:
    ACTIVE-state membership is still required first (this probe never widens the vocabulary), and only a
    row the shared predicate PROVES non-live stops counting. An unresolvable IR, a throwing read, or a
    missing reader still answer `true` and dispatch.
    */
    const claimLiveness = workItemClaimOccupancyWindows();
    const active = items.filter((item) => ACTIVE_WORKFLOW_WORK_ITEM_STATES.includes(item.state)
      && !isWorkItemClaimProvenNonLive(item, claimLiveness));
    // Nothing active means nothing for a graph run to resume: the crossing is all there is to attempt.
    if (active.length === 0) return false;
    const ir = await resolveWorkflowIrForTask(store as Parameters<typeof resolveWorkflowIrForTask>[0], task.id);
    if (!ir || ir.version !== "v2") return true;
    for (const item of active) {
      const node = ir.nodes.find((candidate) => candidate.id === item.nodeId);
      if (!node) return true;
      if (node.column === undefined) return true;
      if (node.column === task.column) return true;
    }
    return false;
  } catch (err) {
    executorLog.debug(
      `${task.id}: wip-admission in-lane work probe failed (${err instanceof Error ? err.message : String(err)}) — dispatching`,
    );
    return true;
  }
}

/**
 * The single dispatch decision every graph-entry surface consults.
 *
 * FNXC:WipAdmissionPark 2026-11-02-09:21 (RUFU-393 code-review P0):
 * Three conjuncts, in order of cost, and the ordering is the point: the marker read is free and answers
 * most dispatches, the gate-code exemption is free, and the work-item read — the only conjunct that costs
 * a query — is reached solely for a card the seam has actually refused. That pair of reads replaces a
 * graph run, which starts with a settings read, a task read, an IR resolution, a work-item list and an
 * overlap-wait pass before it reaches the boundary that refuses it.
 *
 * Why this cannot starve in-lane work, stated because the previous revision of this function could: a
 * dispatch is dropped only when (a) the seam refused this card in THIS column, (b) the refusing gate's
 * remedy is not graph work (`downstream-full`, `column-capacity`, `move-rejected-or-no-slot`, …), and
 * (c) the card has no active work item at a node authored in its own column. Any one of those ceasing to
 * hold reopens the door, and the freshness conjunct in `wipAdmissionParkDefersDispatch` bounds the whole
 * deferral at one refresh floor even if every writer went quiet.
 *
 * And why letting (c) dispatch cannot bring the storm back, which is the question this trade invites: an
 * in-lane run CONSUMES the work it was allowed to run. A runnable `plan` row in `todo` advances, the run
 * then reaches the boundary and re-parks its continuation at the boundary node — which is in the column the
 * card is being refused entry to, so the next pass reads (c) as false and defers again. A pass that had
 * nothing to consume is the pass that never had to happen, which is what (c) filters out. A row left `held`
 * in its own column is a different wait with its own owner (principal hold / planning fence, each with a
 * cooldown or a sweep of its own), not this one.
 *
 * The storm bound is not carried by this function alone: the durable episode's floor is what makes the audit
 * row rate unbounded-proof, so a card that is allowed to run because it has in-lane work still cannot write
 * 16 536 refusal rows.
 */
export async function wipAdmissionParkDefersGraphEntry(
  task: Pick<Task, "id" | "column" | "sourceMetadata">,
  hasInLaneWork: ((task: Pick<Task, "id" | "column">) => Promise<boolean>) | undefined,
  now: number = Date.now(),
): Promise<{ episode: TaskWipAdmissionStallEpisode; ageMs: number } | undefined> {
  const parked = wipAdmissionParkDefersDispatch(task, now);
  if (!parked) return undefined;
  if (wipAdmissionGateHasInLaneRemedy(parked.episode.code)) return undefined;
  // A surface that cannot ask the question must not drop the dispatch: an absent probe answers "work pending".
  if (!hasInLaneWork || await hasInLaneWork(task)) return undefined;
  return parked;
}

/*
FNXC:WipAdmissionParkCooldown 2026-11-19-21:05 (RUFU-558):
The sweep is the module's only WRITER that never reads its own episode back. Every graph-entry surface
consults `wipAdmissionParkDefersGraphEntry` before paying for a dispatch; the hold/release sweep had no
mirror of that question, so a card it refused by `move-rejected-or-no-slot` was re-refused from scratch on
every pass at the poll cadence. Measured on the operator's SKEN board: one card, ~97 refusals attributed to
it in 30 minutes while the board moved 1-3 cards per hour; reproduced in
`hold-release-capacity-cooldown.test.ts` as 240 reservation attempts per card per hour at a 15 s cadence.

`move-rejected-or-no-slot` is the one refusal code that needs this, and the reason is the cost of
re-deriving it. `downstream-full`, `column-capacity` and the seam codes are re-checked from the LIVE
in-memory lane sample every pass, which is zero DB reads and is what lets a parked card cross in the very
pass its occupant leaves; that fairness contract is `hold-release-capacity-release-crosses.test.ts`'s, and
this gate sits strictly after that sample so it cannot touch it. This code is different: it is what an
EARLY RETURN and a `catch` report when `reserveSlot` answered null or the in-transaction move raised
`capacity-exhausted`. Re-deriving it means re-paying for the readiness probes, the reservation and the
move — the whole expensive leg — to rediscover a fact the sweep itself wrote seconds ago.

So the allowlist below is one held reason wide ON PURPOSE. It is an allowlist, never a negation: a held
reason added later defaults to "re-measure it every pass", because that is the honest default for a verdict
whose cheap re-check exists. `downstream-full` is deliberately NOT here despite being a capacity wait —
excluding it is the fairness half of this change, and a card whose pool just freed must be released in this
pass, not one floor later.

FNXC:WipAdmissionParkCooldown 2026-11-22-05:18 (RUFU-558):
Two separate keys were wrong before this correction, and both were found by measurement rather than review.
(1) The CLASS may not come from `episode.code`. The first cut read that label, and it is provably inert on
the measured population: `moreSpecificWipAdmissionGate` sharpens a refreshing episode UPWARD ONLY, ranking
`downstream-full` and `column-capacity` (4) above `move-rejected-or-no-slot` (3), so a card that ever
reported a rank-4 label keeps it through every later codeless refusal and a code-keyed skip never fires for
it again - project memory measured ~60 of ~138 `wipAdmissionStall` rows sitting in `todo` labeled
`downstream-full`. The class comes from `heldSince`'s held REASON instead, because `trackHeld` records the
arm that actually refused.
(2) The ANCHOR may not come from `heldSince.sinceMs` either, which is what the correction's first draft then
used. That field deliberately never moves while the reason is unchanged, because it answers "how long has
this card been waiting" for the release log line and the sweep's `longest held` summary; once its age passes
one floor it stays past one floor forever, so a clock-anchored bound bounds exactly ONE floor and then stops
- measured 181 attempts/hour against an expected 4. The anchor is therefore the episode's OWN refresh clock
(`lastAt`), reached through `wipAdmissionParkDefersDispatch`, which advances only when
`publishWipAdmissionHold` accepts a write, and that acceptance is itself bounded to one per floor. One
freshness notion, one floor, one anchor, shared with the graph-entry deferral RUFU-393 shipped; the held
reason is a new axis over that clock, not a new clock.
Consequence to keep: neither field may become a recovery owner - `docs/architecture.md` rules these episodes
another lane's diagnostic, so no repair sweep may read them as candidacy evidence.
*/
const WIP_ADMISSION_HELD_REASONS_WITHOUT_CHEAP_RECHECK: readonly string[] = [
  "move-rejected-or-no-slot",
];

/** Whether a held reason names the one class whose re-derivation costs the whole expensive leg (RUFU-558). */
export function wipAdmissionHoldHasNoCheapRecheck(heldReason: string): boolean {
  return WIP_ADMISSION_HELD_REASONS_WITHOUT_CHEAP_RECHECK.includes(heldReason);
}

/**
 * The release-sweep cadence rule (RUFU-558): the sweep already asked the expensive leg this question, was
 * refused for the ONE class that has no cheap live re-check, and that refusal was recorded inside RUFU-393's
 * refresh floor — so ask again at the floor, not at the poll cadence.
 *
 * Two inputs do two different jobs, because neither alone answers the question:
 * - `heldReason` (the sweep's own `heldSince` entry) decides WHETHER this class may be paced at all. It is
 *   the arm that actually refused, so it stays accurate where the episode's gate label does not: that label
 *   is sharpened upward only and `downstream-full` outranks `move-rejected-or-no-slot`, so keying on it is
 *   inert for any card that ever reported a lane-shaped label. The witness is case (d) of
 *   `hold-release-capacity-cooldown.test.ts` — episode label `downstream-full`, refused for real through
 *   the codeless arm, and the bound must engage anyway.
 * - the row's episode decides WHEN, through `wipAdmissionParkDefersDispatch`: the same freshness test the
 *   graph-entry deferral uses, off the `lastAt` that `publishWipAdmissionHold` advances only on an accepted
 *   write, which is itself bounded to one acceptance per floor. `heldSince.sinceMs` is NOT the anchor — it
 *   never moves while the reason holds, because it means "how long has this card waited", and an age measured
 *   from a start that never moves stops bounding one floor in (measured 181 attempts/hour).
 *
 * Every conjunct is in-memory over the row the pass already listed, so the skip costs no read: the held
 * reason is in the one-wide allowlist; the marker is fresh and still names the column the card stands in, so
 * a card that moved on is never held back by a stale claim; and Rule 2 of this module vetoes any episode
 * whose remedy is graph work in that same column, which is why the RUFU-393 code-review P0 cannot be rebuilt
 * here even by a future widening of the allowlist.
 *
 * `wipAdmissionInLaneWorkProbe` is deliberately NOT consulted. It exists because dropping a GRAPH run might
 * abandon pending work, so that question has to be asked of the work-item rows. A skipped release attempt
 * abandons nothing: the card stays in its hold lane and is re-attempted within one floor. The leg this defers
 * (`evaluateCapacityHoldReadiness`'s PROMPT.md and work-item reads, `reserveSlot`, the in-transaction move)
 * runs zero times on a skipped pass.
 *
 * Accepted costs, stated honestly: `HoldReleaseDeps` exposes no cheap pool-idle signal — `reserveSlot` is
 * the only way to ask and asking IS the cost — so a slot that frees mid-floor is discovered at the next
 * floor, the same bound RUFU-393 already accepts for dispatch; and a card whose remedy changes from a pool
 * refusal to a planning or approval wait mid-wait is noticed one floor late too, because discovering it IS
 * the leg this skips — once measured, that new reason sits outside the allowlist permanently, so the bound
 * can cost a floor of latency but can never freeze a card. Neither cost gates a human: `promoteHeldTask` and
 * `releaseHeldTaskByEvent` never consult this predicate, and the live lane sample still releases every other
 * class in the pass a slot frees.
 *
 * Fails open in every unreadable case: no held-reason entry (a fresh card, or the first pass after an engine
 * restart, since the map is process-local), no episode, an episode naming another column, an unparsable
 * instant — each answers "not cooling", so the pass attempts exactly as it did before this predicate
 * existed. That is why this adds no durable state and needs no migration.
 */
export function wipAdmissionReleaseAttemptIsCooling(
  task: Pick<Task, "id" | "column" | "sourceMetadata">,
  heldReason: string | undefined,
  now: number = Date.now(),
): boolean {
  if (heldReason === undefined || !wipAdmissionHoldHasNoCheapRecheck(heldReason)) return false;
  const parked = wipAdmissionParkDefersDispatch(task, now);
  if (!parked) return false;
  // Rule 2 of this module: an episode explains a wait, it never decides one.
  return !wipAdmissionGateHasInLaneRemedy(parked.episode.code);
}

/** The refusal facts a writer supplies, normalized from either the boundary or the sweep. */
export interface WipAdmissionParkContext {
  /** Which gate refused. Must be one of the nine `TaskWipAdmissionStallCode` gates. */
  code: TaskWipAdmissionStallCode;
  nodeId: string;
  fromColumn: string;
  toColumn: string;
  /** Pool identity, when a pool was actually consulted. */
  poolId?: string;
  occupants?: number;
  limit?: number;
  /*
  FNXC:CapacityGateFacts 2026-11-02-22:15 (RUFU-372): who holds the pool and how long its longest-held
  occupant has stood there, forwarded from the ONE snapshot that measured the refusal. They ride the same
  accepted episode write as the counts, so the audit row, the History line, and the card-face notice all
  describe the same instant — three surfaces, one measurement, which is what stops them disagreeing the
  way three separate reads did during the incident.

  FNXC:WipAdmissionSampleConsistency 2026-11-23-08:10 (RUFU-942): "the ONE snapshot that measured the
  refusal" is now enforced rather than merely asserted. Two producers reach this context — the hold/release
  sweep, which forwards its real `poolId`/`occupants`/`limit`, and the graph's suspended arm, which may
  forward no counts at all — and RUFU-393 let the sweep's sharper label be inherited across a refresh. That
  pair of rules put an inherited `downstream-full` next to a later pass's `occupants: 1, limit: 4` on one
  record (measured on RUFU-524). The reconciliation lives in the ONE writer, `wipAdmissionStallWrite`:
  a code this pass did not measure is published only while this pass's own counts still support it. Neither
  producer nor any renderer may re-implement that check — a per-surface guard is the second-authority
  defect RUFU-372 removed. A fact-less witness is not a refutation (RUFU-372 honest absence), which is why
  the graph arm's missing counts keep the ratchet instead of dulling the label; an exhaustion claim that
  arrives with NO counts at all is RUFU-853's surface, deliberately not this one.
  */
  heldBy?: string[];
  oldestHolderAgeMs?: number;
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  Which gate refused, forwarded from the reservation seam. It rides the SAME accepted write as the counts so
  the episode, the audit row, the History line, and the card-face chip all name one gate for one refusal;
  the History sentence reads it from here rather than paraphrasing the code, because the code says what
  shape the verdict took and the gate says which door actually shut.
  */
  gate?: TaskWipRefusalGate;
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  Which readiness probe refused, forwarded from the refusal by the two readiness-class gates. It is asked of
  the producer rather than parsed from the sweep's held reason because BOTH producers must be able to answer:
  the hold/release sweep learns the arm from `capacityHoldReadiness`'s parameterised reason, while the
  graph's suspended arm knows only the refusal literal `unplanned-for-execution` and so reports `null`, which
  renders as the neutral copy rather than inventing a reason it never measured.
  */
  readinessReason?: TaskWipAdmissionReadinessReason | null;
}

/**
 * Build the stable signature for a park context. Single spelling so both writers derive the same identity
 * for the same crossing — see `wipAdmissionParkSignature` for what is deliberately left out and why.
 */
export function wipAdmissionSignatureFrom(context: WipAdmissionParkContext): string {
  return wipAdmissionParkSignature({
    reason: "capacity",
    fromColumn: context.fromColumn,
    toColumn: context.toColumn,
  });
}

/**
 * Record one withheld crossing on the card's row.
 *
 * Returns whether an audit row is warranted alongside the write, which is the reason the caller emits
 * `task:workflow-run-suspended`: the durable episode is the dedupe authority, so exactly one
 * audit row accompanies exactly one accepted episode write and the in-process memo in
 * `run-suspended-notice.ts` never has to be trusted for this class again. A `false` means the condition
 * is unchanged inside the refresh floor and the caller must stay silent — recording nothing is the
 * correct outcome, not a failure to record.
 *
 * The write is best-effort by contract: a store failure is logged and reported as "no audit row", which
 * keeps a storage hiccup from converting an explain-wait marker into a graph failure.
 */
export async function recordWipAdmissionPark(
  store: TaskStore,
  task: Pick<Task, "id" | "assignedAgentId" | "sourceMetadata">,
  context: WipAdmissionParkContext,
  now: number = Date.now(),
): Promise<{ accepted: boolean; auditRowWarranted: boolean; episode?: TaskWipAdmissionStallEpisode }> {
  const existing = readWipAdmissionStallEpisode(task.sourceMetadata);
  /*
  FNXC:AssignedAgentLaneDown 2026-11-28-12:30 (RUFU-1224):
  The owner's lane-down episode rides on the SAME `sourceMetadata` this recorder already reads, so the
  suppression needs no new plumbing from callers and cannot be forgotten by one. It is honoured only when the
  episode names this card's CURRENT owner — a reassignment retires the claim positionally, exactly as the
  stall derivation retires it, so neither surface can describe a former owner's downed lane as this card's
  reason for waiting.
  */
  const ownerId = task.assignedAgentId?.trim();
  const ownerLaneDown = readAssignedAgentLaneDownEpisode(task.sourceMetadata);
  const laneDownForOwner = ownerLaneDown && ownerId && ownerLaneDown.agentId === ownerId ? ownerLaneDown : undefined;
  const episode = wipAdmissionStallWrite(
    existing,
    {
      code: context.code,
      signature: wipAdmissionSignatureFrom(context),
      nodeId: context.nodeId,
      fromColumn: context.fromColumn,
      toColumn: context.toColumn,
      ...(laneDownForOwner ? { ownerLaneDownEpisode: laneDownForOwner } : {}),
      ...(context.poolId !== undefined ? { poolId: context.poolId } : {}),
      ...(context.occupants !== undefined ? { occupants: context.occupants } : {}),
      ...(context.limit !== undefined ? { limit: context.limit } : {}),
      ...(context.heldBy !== undefined ? { heldBy: context.heldBy } : {}),
      ...(context.oldestHolderAgeMs !== undefined ? { oldestHolderAgeMs: context.oldestHolderAgeMs } : {}),
      ...(context.gate !== undefined ? { gate: context.gate } : {}),
      /*
      FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
      A `null` from a producer means "this refusal is not a readiness refusal" and is withheld, not stored as
      a null the reader must then explain. Core's writer is the single filter for what the record keeps; this
      site only declines to assert an arm the producer could not name.
      */
      ...(context.readinessReason !== undefined && context.readinessReason !== null
        ? { readinessReason: context.readinessReason }
        : {}),
    },
    now,
  );
  if (!episode) return { accepted: false, auditRowWarranted: false };

  try {
    await store.updateTask(task.id, {
      sourceMetadataPatch: { [WIP_ADMISSION_STALL_METADATA_KEY]: episode },
    });
    // History is the third surface (episode + audit row + card History), mirrored through the durable
    // once-seam so a sustained wait announces itself once per window rather than once per pass.
    await announceWipAdmissionPark(store, task, episode, now);
    return { accepted: true, auditRowWarranted: true, episode };
  } catch (err) {
    executorLog.warn(
      `${task.id}: wip-admission park marker write failed (${err instanceof Error ? err.message : String(err)})`,
    );
    return { accepted: false, auditRowWarranted: false };
  }
}

/**
 * Mirror the park onto the card's own History through the durable once-seam.
 *
 * FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
 * The audit row answers "which gate refused this card and how full was it", but it is reachable today only
 * by a DB query — which is how RUFU-365's planning stall looked reported while every card it named stayed
 * silent in its own History. The dedupe key is the episode SIGNATURE, so one changed condition announces
 * once and an unchanged wait re-announces at most once per window, the shape RUFU-382 settled for the
 * planning mirror. A store without `logEntryOnce` keeps the `logEntry` fallback inside the same path, and
 * every failure is swallowed: an unwriteable History line must never turn a marker write into a failure.
 */
/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
This function used to RETURN for `awaiting-planning` and `awaiting-approval`, and the comment that justified
the return was the false half: it claimed the planning-lane family (RUFU-273) and the approval path announce
those cards. Measured on RUFU-954 both were silent for the whole 1 h 8 m the refusal was re-published —
`sourceMetadata.planAdmissionStall` was absent for that entire window, because RUFU-273's sweep measures
admission age from the row clock and three planning turns kept that clock fresh, so it never named the card
while it was being refused. The suppression therefore left the card with no visible claimant at all, while
these two gates are exactly the ones `wipAdmissionGateHasInLaneRemedy` refuses to treat as dispatch-deferring:
"only the sweep can move this card, and nobody is told".

The suppression is replaced by a class-specific line, not by the capacity line with its numbers stripped: a
readiness card has no binding pool, so quoting `1 of 21 slots held` for it states the opposite of the refusal.
The readiness line names the measured arm and what the unclaimed-graph-work pass last concluded about the
card, because a card refused for readiness is a card with an ownership question, and the honest answer is
either that pass's verdict or the statement that no verdict was recorded.
*/
async function announceWipAdmissionPark(
  store: TaskStore,
  task: Pick<Task, "id" | "sourceMetadata">,
  episode: TaskWipAdmissionStallEpisode,
  now: number = Date.now(),
): Promise<void> {
  const readinessClass = wipAdmissionGateIsReadinessClass(episode.code);
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  The ANNOUNCEMENT identity carries the attribution (gate + arm); the EPISODE signature does not. The two
  identities answer different questions and only one of them may churn: `wipAdmissionSignatureFrom` is the
  capacity-boundary identity whose stability protects `firstAt`, the age of a wait that has not changed —
  RUFU-442's bound-keyed-on-a-churning-field defect — and it is left completely untouched here. An
  announcement identity that omits the attribution instead lets the FIRST arm to announce hold the dedupe key
  for the whole wait, so a card that moves from `seed-prompt` to `plan-review-pending` to `approval-gate`
  announces exactly once and every later, genuinely different condition is silenced by the first announcer.

  Only readiness refusals grow the suffix, so a deploy of this change does not re-announce every card that is
  honestly waiting on a slot: those keep the dedupe key they hold today.
  */
  const attribution = readinessClass
    ? `:readiness:${episode.code}:${episode.readinessReason ?? "arm-unrecorded"}`
    : "";
  const seam = store as unknown as {
    logEntryOnce?: (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => Promise<boolean>;
    logEntry?: (id: string, action: string, outcome?: string) => Promise<unknown>;
  };
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-16:40 (RUFU-1110 code-review P0):
  The `action` string is computed INSIDE this try, not before it. `wipAdmissionReadinessHistoryLine` dereferences
  core's `WIP_ADMISSION_READINESS_STALL_SENTENCES` table, and a copy-lookup failure there (an unexported symbol in
  a bundle lane, a malformed arm) must degrade to "no History line", never propagate. A throw escaping here lands
  in `recordWipAdmissionPark`'s catch, which reports `{accepted:false, auditRowWarranted:false}` AFTER the marker
  episode was already written — so the refusal is re-published every pass yet announces nothing, which is exactly
  the silent-readiness-refusal defect this card removes. The episode write already committed before we got here,
  so swallowing here is the honest degraded-History contract, not a lost write.
  */
  try {
    const action = readinessClass
      ? wipAdmissionReadinessHistoryLine(task, episode, now)
      : wipAdmissionCapacityHistoryLine(episode);
    if (typeof seam.logEntryOnce === "function") {
      await seam.logEntryOnce(task.id, {
        action,
        dedupeKey: `wip-admission-park:${episode.signature}${attribution}`,
        windowMs: WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS,
      });
      return;
    }
    await seam.logEntry?.(task.id, action);
  } catch {
    // Degraded History only — the durable episode and its audit row are already committed.
  }
}

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
The class verdict has ONE owner — `wipAdmissionEpisodeIsReadiness` in `@fusion/core` — and this module calls it
rather than keeping a second set, because two sets would be two opinions about which sentence family a refusal
needs. The gate label is that helper's input and the rules that make it sufficient evidence (upward-only
sharpening over `WIP_ADMISSION_GATE_SPECIFICITY`, and no occupancy stored under a non-count-owning code) are
documented there.

This is deliberately NOT `wipAdmissionGateHasInLaneRemedy`: that predicate answers "does this card still get an
in-lane graph run", which is a dispatch question it owns alone, and it must not be edited from here. The two name
the same two gates today and answer different questions, so a future readiness gate joins one list without
touching the other.
*/

/** Whether a park gate's refusal is about readiness (a plan, an approval) rather than about a free slot. */
export function wipAdmissionGateIsReadinessClass(code: TaskWipAdmissionStallCode): boolean {
  return wipAdmissionEpisodeIsReadiness({ code }) === "readiness";
}

/** The capacity-class History line: the boundary, the verdict shape, the gate, and the pool sample. */
function wipAdmissionCapacityHistoryLine(episode: TaskWipAdmissionStallEpisode): string {
  const occupancy = episode.limit === undefined
    ? ""
    : `, ${episode.occupants ?? "?"} of ${episode.limit} slots held`;
  /*
  FNXC:CapacityGateFacts 2026-11-02-22:15 (RUFU-372):
  Names the holders on the card's own History line, because "who is holding my slot" is the question an
  operator asks next and the answer must not require a database query. An UNRECORDED holder set is stated
  as unrecorded: silence here would read as "no one holds it", which is the opposite claim — the same
  honest-absence rule the audit row carries.
  */
  const holders = episode.heldBy === undefined
    ? ", holders not recorded"
    : episode.heldBy.length > 0
      ? `, held by ${episode.heldBy.join(", ")}`
      : ", held by no recorded card";
  const oldestHold = typeof episode.oldestHolderAgeMs === "number"
    ? ` (longest ${formatWipAdmissionStallWait(episode.oldestHolderAgeMs)})`
    : "";
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  This line used to print `(gate: ${episode.code})`, which labelled the VERDICT SHAPE as though it were the
  gate — the same conflation this card removes everywhere else, reproduced in the one sentence whose job is to
  name the gate. The two axes are now printed apart and each is omitted when it has no value: `verdict` is
  what the observing writer could conclude, `gate` is which door the reservation seam refused at. A gate is
  said to be unreported rather than left out silently, because the three absence shapes (a graph park, a
  column-capacity refusal, a row predating the field) are exactly what an operator must be able to tell apart
  from a branch that ran and could not name itself, which reports `gate: unknown`.
  */
  const gateClause = episode.gate === undefined
    ? ", gate not reported by this observer"
    : `, gate: ${episode.gate}`;
  return `WIP admission withheld: refused at ${episode.fromColumn} to ${episode.toColumn} (verdict: ${episode.code}${gateClause}${occupancy}${holders}${oldestHold})`;
}

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
The readiness-class History line. Its wording comes from core's `WIP_ADMISSION_READINESS_STALL_SENTENCES`,
NOT from a second table authored here: the same conditions are already named on the wire by
`TaskStallReason.readinessReason`, and copy written twice is two sentences that can disagree about one
refusal — the defect class this card keeps finding.

An episode whose arm is absent gets the unrecorded sentence, never the gate-level "the card is not planned
yet": that sentence is true for `seed-prompt` and false for `plan-review-pending`, and an episode written
before the arm existed cannot tell us which it was. Guessing would repeat the same error in the other
direction.
*/
function wipAdmissionReadinessHistoryLine(
  task: Pick<Task, "sourceMetadata">,
  episode: TaskWipAdmissionStallEpisode,
  now: number,
): string {
  const sentence = episode.readinessReason
    ? WIP_ADMISSION_READINESS_STALL_SENTENCES[episode.readinessReason]
    : `WIP admission withheld at ${episode.fromColumn}: the refusal carried no readiness arm, so which probe held this card is unrecorded`;
  const waited = wipAdmissionWaitedClause(episode.firstAt, now, "held here for");
  return `${sentence}${waited}; ${wipAdmissionReadinessClaimantClause(readUnclaimedWorkEpisode(task), now)}`;
}

/**
 * How long a stamp has stood, phrased as a parenthesised clause; omitted entirely when the stamp cannot be
 * read. The label is a parameter because the two callers measure different waits — this episode's own, and
 * the claimant pass's first look at the card — and one wording for both would have the History line claim
 * that the claimant had been watching since the refusal.
 */
function wipAdmissionWaitedClause(firstAt: string, now: number, label: string): string {
  const stampedAt = Date.parse(firstAt);
  if (!Number.isFinite(stampedAt)) return "";
  return ` (${label} ${formatWipAdmissionStallWait(Math.max(0, now - stampedAt))})`;
}

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
What the unclaimed-graph-work pass last concluded about this card, read key-level off the card's own record —
the `taskCarriesUnclaimedPlanningWait` precedent in core — rather than re-classified here. The WIP-admission
lane is not the claimant authority, and a second evaluator of ownership would be a second authority over one
verdict the way `resolveResumePlacement` refuses to let placement have two.

The two readings stay apart on purpose. An ABSENT episode is reported as "no verdict was recorded", which is
what RUFU-954 measured (`unclaimedGraphWork = null`); it is NOT evidence that nobody will come, and this
sentence must never claim that, because the pass runs on its own cadence and an untouched card is exactly as
consistent with "a drain will take it" as with "nothing will". A PRESENT episode quotes that pass's own fixed
code and its own counter instead of paraphrasing them, so the History line and the claimant's record cannot
drift apart in wording.
*/
export function wipAdmissionReadinessClaimantClause(
  episode: UnclaimedGraphWorkEpisode | null,
  now: number,
): string {
  if (!episode) return "no claimant verdict about this card has been recorded";
  const waited = wipAdmissionWaitedClause(episode.firstAt, now, "seen for");
  const lastAction = episode.lastAction ? `, last action ${episode.lastAction}` : "";
  return `the unclaimed-graph-work pass reported ${episode.code}${waited} across ${episode.redriveCount} redrive(s)${lastAction}`;
}

/**
 * Clear the marker once the card genuinely moved. Column-scoped by construction: a park describes a
 * crossing this card did not make, so any real column change makes the claim false. Writers use the
 * key-preserving patch, never a whole-field wipe.
 */
export async function clearWipAdmissionPark(store: TaskStore, taskId: string): Promise<void> {
  try {
    await store.updateTask(taskId, { sourceMetadataPatch: clearWipAdmissionStallPatch() });
  } catch (err) {
    executorLog.warn(
      `${taskId}: wip-admission park marker clear failed (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

/**
 * The pseudo-node a sweep-authored observation reports when no graph-written episode exists to inherit
 * from. It is not a graph node and is named to say so: the observation came from the release sweep, which
 * knows the refused boundary and the gate but has never seen a node. Once the graph parks the card, its own
 * episode node is inherited by later sweep passes so the two writers share ONE episode identity instead of
 * maintaining two parallel counters for one wait.
 */
export const WIP_ADMISSION_SWEEP_NODE = "hold-release-sweep";

/*
FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
Total mapping from a park code onto the deferral `reason` vocabulary. Declared as
`Record<TaskWipAdmissionStallCode, WorkflowDeferralReason>` so a new stall code without a mapping
is a COMPILE ERROR, not a runtime lookup miss — the RUFU-758 totality shape. The table covers all
ten current members of `WIP_ADMISSION_STALL_CODES`:

- `downstream-full` -> `"capacity"`, `move-rejected-or-no-slot` -> `"capacity"`: transient resource
  refusals whose remedy is a free slot.
- `no-downstream-capacity-column`, `awaiting-planning`, `awaiting-approval`, `plan-premise-unmet`,
  `reservation-gate-refused` -> `"scheduler-owned-seam"`: structural crossings only the release
  sweep may make; the reservation gate's remedy is releasing a lease/lock, not a WIP slot.
- Compile-required members this publisher's held-reason table never produces, mapped for totality:
  `scheduler-seam` -> `"scheduler-owned-seam"` (by name), `column-capacity` -> `"capacity"`,
  `capacity-rejection-without-facts` -> `"capacity"` (capacity-shaped refusals that merely arrived
  without their facts triple).
*/
const SWEEP_PARK_CODE_TO_DEFERRAL_REASON: Readonly<Record<TaskWipAdmissionStallCode, WorkflowDeferralReason>> = {
  "scheduler-seam": "scheduler-owned-seam",
  "column-capacity": "capacity",
  "capacity-rejection-without-facts": "capacity",
  "downstream-full": "capacity",
  "move-rejected-or-no-slot": "capacity",
  "no-downstream-capacity-column": "scheduler-owned-seam",
  "awaiting-planning": "scheduler-owned-seam",
  "awaiting-approval": "scheduler-owned-seam",
  "plan-premise-unmet": "scheduler-owned-seam",
  "reservation-gate-refused": "scheduler-owned-seam",
};

/**
 * Publish one sweep verdict durably. `hold-release.ts` has computed a held reason per refused candidate
 * all along and fed it to `trackHeld`, an in-process memo that resets on restart and puts nothing on the
 * card — the reason a board could show a card refused thousands of times while the card itself explained
 * nothing.
 *
 * The refresh floor is what makes this safe to call from a poll: an unchanged verdict inside the window
 * performs no write at all. Arms outside the closed gate vocabulary (a timer not yet elapsed, a manual or
 * external-event hold) publish nothing — see `wipAdmissionParkCodeForHeldReason`.
 *
 * FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
 * Returns the recorder's decision `{ accepted, auditRowWarranted, episode? }`. When the recorder reports
 * `auditRowWarranted: true` (exactly one accepted episode write), this function ALSO emits one
 * `task:workflow-run-suspended` audit row through the FN-9175 bounded seam — the sweep arm's own emit
 * site, so no future caller can silently discard the decision again. The row quotes the ACCEPTED
 * EPISODE, never a re-derivation. `auditRowWarranted: false` means the caller stays silent: recording
 * nothing is the correct outcome, not a failure to record.
 */
export async function publishWipAdmissionHold(
  store: TaskStore,
  task: Pick<Task, "id" | "sourceMetadata">,
  observation: {
    fromColumn: string;
    toColumn: string;
    heldReason: string;
    poolId?: string;
    occupants?: number;
    limit?: number;
    /*
    FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
    `gate` and `heldBy` are the refusal seam's own report; `poolId`/`occupants`/`limit` are the release
    sweep's pool measurement. They arrive on the SAME call and must never be conflated: the measured defect
    was a file-scope-lease refusal published with the pool's occupancy stapled to it. Callers pass what they
    measured; core's `wipAdmissionCountsAreOwn` — asked by the ONE writer, `wipAdmissionStallWrite` — decides
    what may be stored, so a named-gate refusal never carries a pool count whoever published it.
    */
    gate?: TaskWipRefusalGate;
    heldBy?: string[];
    /*
    FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
    Cache reads the pass already holds — no new listTasks, listAgents, or IR resolution. The sweep
    truncates its own budget when it overruns (RUFU-807), so the capacity facts for the audit row
    come from these prefetched inputs, never from a fresh board walk.
    */
    ir?: WorkflowIr;
    settings?: Partial<Pick<Settings, "maxConcurrent">>;
  },
  now: number,
): Promise<{ accepted: boolean; auditRowWarranted: boolean; episode?: TaskWipAdmissionStallEpisode }> {
  const code = wipAdmissionParkCodeForHeldReason(observation.heldReason);
  if (!code) return { accepted: false, auditRowWarranted: false };
  // The gate rides the held reason (`reservation-gate-refused:<gate>`), so it is parsed rather than trusted.
  const parsedGate = wipRefusalGateFromHeldReason(observation.heldReason);
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  The arm is parsed from the held reason exactly as the gate above is, because the held reason is the one
  string the sweep already builds with the arm in it (`awaiting-planning:${readiness.reason}` at
  `hold-release.ts:2455-2457`) and a second channel for the same fact is how the two would disagree. The
  publish site therefore adds no parameter and changes no held-reason authorship; it reads the arm the sweep
  has been writing all along.
  */
  const parsedReadinessReason = wipAdmissionReadinessReasonFromHeldReason(observation.heldReason);
  /*
  FNXC:WipAdmissionSampleConsistency 2026-11-25-13:49 (RUFU-942):
  The measured triple is forwarded RAW, and only core's writer filters it. RUFU-1059 first filtered it here as
  well as at the store boundary, and the duplicate was load-bearing in the wrong direction: the two rules that
  read those numbers live in `wipAdmissionStallWrite` — the RUFU-1059 ownership predicate that decides whether
  an occupancy may be STORED, and the RUFU-942 sample-consistency predicate that decides whether an inherited
  exhaustion label may be PUBLISHED — so a pass that measured `1 of 4` and was refused by a readiness gate
  reached the writer with no numbers at all, could not refute its own stale `downstream-full`, and kept its
  dispatch deferred. The publication site therefore reports what it observed; the ONE writer decides what the
  record keeps. Stored content is unchanged for every arm RUFU-1059 covers, because the writer asks the same
  predicate on the same inputs — what changes is only that a measurement is no longer discarded before the
  label rule can see it.
  */
  const parkDecision = await recordWipAdmissionPark(
    store,
    task,
    {
      code,
      nodeId: readWipAdmissionStallEpisode(task.sourceMetadata)?.nodeId ?? WIP_ADMISSION_SWEEP_NODE,
      fromColumn: observation.fromColumn,
      toColumn: observation.toColumn,
      // The pool identity is a claim about WHO refused, so it travels under the same predicate as the counts.
      ...(observation.poolId !== undefined ? { poolId: observation.poolId } : {}),
      ...(observation.occupants !== undefined ? { occupants: observation.occupants } : {}),
      ...(observation.limit !== undefined ? { limit: observation.limit } : {}),
      ...(observation.heldBy !== undefined ? { heldBy: observation.heldBy } : {}),
      ...(parsedGate !== undefined ? { gate: parsedGate } : {}),
      ...(parsedReadinessReason !== null ? { readinessReason: parsedReadinessReason } : {}),
    },
    now,
  );

  /*
  FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
  The sweep arm's emit site. Reached ONLY when the recorder reported `auditRowWarranted: true` — i.e.
  exactly one accepted episode write. The durable episode's refresh floor (`WIP_ADMISSION_STALL_REFRESH_FLOOR_MS`,
  15 min) is the ONLY rate bound: at most 4 rows per hour per card at any poll cadence. No new in-process
  memo, retry, queue, or backoff is added; `noteWorkflowRunSuspended` (the graph's dedupe helper) does not
  gain the sweep population.

  The row quotes the ACCEPTED EPISODE, never a re-derivation:
  - `nodeId: episode.nodeId` — the inherited graph node when a graph episode exists, else
    `hold-release-sweep` (the `WIP_ADMISSION_SWEEP_NODE` fallback inside the recorder call above).
  - `fromColumn`/`toColumn` from the episode.
  - Stall keys: `stallCode: episode.code`, `stallCount: episode.stallCount`, `stallFirstAt: episode.firstAt`.
    `stallPoolId` is present ONLY when `episode.poolId !== undefined` — "no pool was consulted" is stated
    by ABSENCE, never `null` (the graph arm's `episode.poolId ?? null` spelling is NOT copied).

  Honest absence: `suspendSource`, `continuationId`, `continuationNodeId`, `continuationState`,
  `capacityColumn`, `capacityOccupants`, `capacityAgentGateError` are ALL ABSENT — the sweep has no
  graph run, no store rejection triple, and no agent surface to forward.

  Capacity block (RUFU-372): built ONLY under the full-pool condition — park code is `downstream-full`,
  the pass measured all of `poolId`/`occupants`/`limit`, and `toColumn` is a real column rather than
  `"none"`. The measured triple is fed to `safeComputeDeferralCapacityGateFacts` as `carried`, with
  `targetColumn`, `deferredTaskId`, `ir`, and `settings` from the pass's prefetched caches — deliberately
  NO `store`, NO `agents`, NO `irResolver`, NO `sourceProvider` (the host-free path). The wrapper's
  bounded await (default 750 ms, never throws) runs AFTER the `auditRowWarranted` check, inside the
  publish item's already-charged slice. The block is rendered through `capacityGateFactsAuditMetadata`
  only; when there is no block, the capacity keys are ABSENT, not null-filled.

  Holder precedence: `capacityHeldBy`/`capacityOldestHolderAgeMs` from the classifier output first;
  fill from `episode.heldBy`/`episode.oldestHolderAgeMs` ONLY where the classifier left them absent
  AND the episode actually carries them. Never derive holders by re-walking the board.
  */
  if (parkDecision.auditRowWarranted && parkDecision.episode) {
    const episode = parkDecision.episode;
    const reason = SWEEP_PARK_CODE_TO_DEFERRAL_REASON[episode.code];

    // Capacity block: only under the full-pool condition, host-free, rendered through the ONE mapper.
    // The condition is INLINED (not an aliased boolean): control-flow narrowing of the optional
    // observation.occupants/limit properties does not propagate through a const alias here, and the
    // carried triple must be present-and-measured, never undefined-filled.
    let capacityMetadata: Record<string, unknown> = {};
    if (
      episode.code === "downstream-full"
      && observation.poolId !== undefined
      && observation.occupants !== undefined
      && observation.limit !== undefined
      && observation.toColumn !== "none"
    ) {
      const carried: CapacityRejectionFacts = {
        column: observation.toColumn,
        occupants: observation.occupants,
        limit: observation.limit,
      };
      const facts = await safeComputeDeferralCapacityGateFacts({
        carried,
        targetColumn: observation.toColumn,
        deferredTaskId: task.id,
        ...(observation.ir !== undefined ? { ir: observation.ir } : {}),
        ...(observation.settings !== undefined ? { settings: observation.settings } : {}),
        // Deliberately NO store, NO agents, NO irResolver, NO sourceProvider: host-free path.
      });
      capacityMetadata = capacityGateFactsAuditMetadata(facts);
      // Holder precedence: fill from the episode ONLY where the classifier left them absent.
      if (capacityMetadata.capacityHeldBy === undefined && episode.heldBy !== undefined) {
        capacityMetadata.capacityHeldBy = episode.heldBy;
      }
      if (capacityMetadata.capacityOldestHolderAgeMs === undefined && episode.oldestHolderAgeMs !== undefined) {
        capacityMetadata.capacityOldestHolderAgeMs = episode.oldestHolderAgeMs;
      }
    }

    void emitBoundedRunAudit(store, {
      taskId: task.id,
      agentId: "scheduler",
      runId: `hold-release:${task.id}`,
      domain: "database",
      mutationType: "task:workflow-run-suspended",
      target: task.id,
      metadata: {
        taskId: task.id,
        nodeId: episode.nodeId,
        reason,
        fromColumn: episode.fromColumn,
        toColumn: episode.toColumn,
        stallCode: episode.code,
        stallCount: episode.stallCount,
        stallFirstAt: episode.firstAt,
        ...(episode.poolId !== undefined ? { stallPoolId: episode.poolId } : {}),
        ...capacityMetadata,
      },
    });
  }

  return parkDecision;
}

/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
The sweep's held-reason strings are the OLDER half of this vocabulary — `hold-release.ts` has computed
one per refused candidate all along and dropped it into an in-process `heldSince` memo that resets on
restart and puts nothing on the card face. This map is the seam where that verdict becomes durable. It
is an explicit allowlist rather than a prefix match: an arm the sweep adds later defaults to NOT
parking, because a reason nobody mapped is a reason nobody has reasoned about, and the RUFU-273 sweep's
`outcome` census shows how much easier an unmapped shape is to mislabel than to omit.

`timer-not-elapsed` is deliberately absent: a timer hold clears itself on a schedule the card already
reports, which is an ordinary wait and not a stall (RUFU-292's rule).

FNXC:WipAdmissionHeldReason 2026-11-20-22:52 (RUFU-758): the opt-in rule above holds for the SWEEP'S OWN
measured arms, and it was right there. It stopped holding for the release primitive's REFUSALS the moment
the sweep began forwarding them verbatim instead of collapsing them: for a refusal, an unmapped reason does
not merely stay unpublished, it strips an episode the card already had. That half of the table is therefore
TOTAL by construction - see `RELEASE_REFUSAL_TO_PARK_CODE` below for why publishing nothing is the worse
failure.
*/
/*
FNXC:WipAdmissionHeldReason 2026-11-20-22:52 (RUFU-758):
The release primitive's own refusals, mapped onto the gate each one names.

This map exists because the sweep's held reason is PUBLISHED, not merely logged: `publishWipAdmissionHold`
resolves it through `wipAdmissionParkCodeForHeldReason` and RETURNS IMMEDIATELY on `undefined`, so a reason
that reaches this table with no entry writes no episode, no History line, no bounded record and no badge.
Forwarding a refusal code without giving it a gate is therefore strictly WORSE than the wrong label it
replaces - the card would explain itself less than it does today. So the table is declared as a
`Record<WipAdmissionRejection, TaskWipAdmissionStallCode>`: a refusal literal added to the union without a
gate is a compile error here, not a silent unparking of a card at runtime. A total map, not an allowlist
that happens to be total.

Two mappings are decisions rather than translations, and both are the sweep matching a decision it already
makes elsewhere:

- `unplanned-for-execution` -> `awaiting-planning`. The sweep's readiness arm one block above reports that
  SAME code as `awaiting-planning:<reason>`; the under-lock re-check inside `issueRelease` returns it as a
  refusal code instead, and the two must not park one condition under two gates.
- `capacity-exhausted-or-no-slot` -> `move-rejected-or-no-slot`. `issueRelease` never returns this literal
  (the sibling surfaces `admitTaskToWip` / `promoteHeldTask` / `releaseHeldTaskByEvent` synthesize it as
  their OWN fallback), but it is a union member, so the total map must answer it, and the answer is the
  capacity-shaped gate the label already means. This is NOT the sweep copying the sibling fallback: the
  sweep keeps `move-rejected-or-no-slot` for the refusals that carry no code at all.

Why the plan-premise family does NOT collapse onto `awaiting-planning`, recorded so nobody re-derives it:
that collapse is a regression twice over. `awaiting-planning` ranks 2 against today's 3 while
`wipAdmissionStallWrite` sharpens-only, so the ladder would discard the incoming code and change nothing
anyway; and the two gates carry different sentences, so collapsing them would report a card whose own plan
contract failed as one that is merely awaiting a plan.

FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110): this rationale originally led with a third
reason - that `announceWipAdmissionPark` wrote no History line for `awaiting-planning`/`awaiting-approval` at
all, so a collapse would strip a surface the card had. That premise is gone: the suppression was the defect
this card removes (see `announceWipAdmissionPark`), and every park gate now gets a line. The two reasons above
are the ones that still stand, and they are sufficient on their own.

The doctrine this module was written under stays intact: an explicit table, never a prefix match, so an arm
nobody has reasoned about defaults to NOT parking. The one prefix rule below remains only for the
parameterized `awaiting-planning:<reason>` readiness form.
*/
/**
 * Total by construction: every `WipAdmissionRejection` literal names a gate. Adding a refusal to the union
 * without adding its gate here is a typecheck failure, which is the point - the alternative failure mode is
 * a real refusal that silently publishes nothing.
 */
const RELEASE_REFUSAL_TO_PARK_CODE: Readonly<Record<WipAdmissionRejection, TaskWipAdmissionStallCode>> = {
  // Readiness, not capacity: the card is not planned. Matches the sweep's own `awaiting-planning:*` arm.
  "unplanned-for-execution": "awaiting-planning",
  // The plan-premise family: the card's own contract with the repository is what refuses it.
  "plan-premise-stale": "plan-premise-unmet",
  "plan-premise-invalid": "plan-premise-unmet",
  "plan-premise-unavailable": "plan-premise-unmet",
  "plan-premise-exhausted": "plan-premise-unmet",
  /*
  FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
  A premise consumed by ANOTHER card's delivery. The gate is the premise family's: the card's stated
  facts are what refuse it, and the family gate is the one whose in-lane-remedy answer (none) keeps the
  sweep deferring against a bounded marker instead of burning a door pass every tick. Deliberately NOT
  collapsed onto `awaiting-planning` for the same reasons the family itself is not: the rank would be
  discarded by the sharpen-only ladder, and the sentence would report a consumed fact as a missing plan.
  */
  "plan-premise-foreign-delivery": "plan-premise-unmet",
  // The premise door's own race verdict: the premise the door refused for is now true. Still that gate.
  "source-changed": "plan-premise-unmet",
  // Capacity-shaped, and never returned by `issueRelease` - see the note above on why it still needs an arm.
  "capacity-exhausted-or-no-slot": "move-rejected-or-no-slot",
};

const SWEEP_ARM_TO_PARK_CODE: Readonly<Record<string, TaskWipAdmissionStallCode>> = {
  ...RELEASE_REFUSAL_TO_PARK_CODE,
  "downstream-full": "downstream-full",
  "no-downstream-capacity-column": "no-downstream-capacity-column",
  "move-rejected-or-no-slot": "move-rejected-or-no-slot",
  "awaiting-approval": "awaiting-approval",
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  The arm the reservation seam's verdict arrives under. UNPARAMETERISED in the park code on purpose: the
  gate name is carried alongside it on the episode, and folding the gate into the CODE would put a field
  that can legitimately change mid-wait (a lease holder releases, then the concurrency gate binds) in front
  of the one property this whole module protects — `firstAt`, the age of a wait that has not changed.
  */
  "reservation-gate-refused": "reservation-gate-refused",
};

/*
FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
The sweep's held reasons are built as `reservation-gate-refused:<gateId>` so the gate survives the trip from the
reservation seam to the durable episode without a second channel that could disagree. The suffix is parsed
against core's closed vocabulary rather than passed through, because a held reason is a string that any
future sweep arm can build: an unvalidated suffix would put a code the dashboard has no copy for onto the
row, which is the failure mode `readWipAdmissionStallEpisode` refuses on read and this refuses on write.
An unparseable suffix degrades to "no gate", never to `"unknown"` — `unknown` is the vocabulary member a
branch earns by running and failing to name itself, not a value a parse failure may claim.
*/
const WIP_REFUSAL_ARM_PREFIX = "reservation-gate-refused:";
/* FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110): the sweep's parameterised planning arm, spelled once so producer and parser cannot drift. */
const WIP_READINESS_ARM_PREFIX = "awaiting-planning:";

/** Parse the gate out of a `reservation-gate-refused:<gate>` held reason, or `undefined` when it carries none. */
export function wipRefusalGateFromHeldReason(reason: string): TaskWipRefusalGate | undefined {
  if (!reason.startsWith(WIP_REFUSAL_ARM_PREFIX)) return undefined;
  const suffix = reason.slice(WIP_REFUSAL_ARM_PREFIX.length);
  return isWipRefusalGate(suffix) ? suffix : undefined;
}

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
The readiness arm is the parameter that `wipAdmissionParkCodeForHeldReason` below throws away. The release
sweep builds its held reason as `awaiting-planning:${readiness.reason}` and its approval arm as the bare
`"awaiting-approval"` (`hold-release.ts:2455-2457`, an authorship this task must NOT change), so the arm is
already on the wire as a suffix — it simply had no reader, which is how six operationally different waits
reached the card face as one indistinguishable `awaiting-planning` while the sweep's own log line named the
exact arm.

The parse validates against core's closed union rather than trusting the suffix, on the same grounds
`wipRefusalGateFromHeldReason` above does: a held reason is a string any future sweep arm can build, and a
suffix outside the vocabulary yields `null` — "no arm recorded", rendered as the arm-unrecorded sentence —
never a guessed token that no surface has copy for. `null` is also what a NON-readiness held reason returns,
so one function answers both shapes without a second call site.
*/
export function wipAdmissionReadinessReasonFromHeldReason(reason: string): TaskWipAdmissionReadinessReason | null {
  if (reason === "awaiting-approval") return "approval-gate";
  if (!reason.startsWith(WIP_READINESS_ARM_PREFIX)) return null;
  const suffix = reason.slice(WIP_READINESS_ARM_PREFIX.length);
  return isTaskWipAdmissionReadinessReason(suffix) ? suffix : null;
}

/** Build the sweep's held reason for a named refusal gate. One spelling, so the parser above can trust it. */
export function wipRefusalHeldReason(gate: TaskWipRefusalGate): string {
  return `${WIP_REFUSAL_ARM_PREFIX}${gate}`;
}

/** Map a sweep `trackHeld` reason onto a park gate, or `undefined` when that arm must not park. */
export function wipAdmissionParkCodeForHeldReason(reason: string): TaskWipAdmissionStallCode | undefined {
  const direct = SWEEP_ARM_TO_PARK_CODE[reason];
  if (direct) return direct;
  // `awaiting-planning:<reason>` is parameterized by the readiness probe; the gate is one thing.
  if (reason.startsWith("awaiting-planning")) return "awaiting-planning";
  // `reservation-gate-refused:<gateId>` is parameterized by the refusing gate; the park code is one thing.
  if (reason.startsWith(WIP_REFUSAL_ARM_PREFIX)) return "reservation-gate-refused";
  return undefined;
}

/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
KTD-2 makes the graph decline a hold->WIP crossing for EVERY hold column, whatever releases it, and that
is correct for the graph. It is NOT correct for the durable marker: a card behind `release: "manual"` or
`"external-event"` is waiting for a person or an event, and parking it as though a pool refused it both
mislabels the wait and re-creates, one level down, the defect this task fixes — RUFU-372's whole finding
was that two different shapes shared the single label `capacity` and sent operators hunting a limit that
was never binding. The release kind is therefore read here, from the IR the caller already resolved, so
the eligibility decision lives next to the code that consumes it.
*/
/** The `release` value of a column's hold trait, or `undefined` when the column carries no hold gate. */
export function holdReleaseKind(ir: WorkflowIr | undefined, columnId: string): string | undefined {
  if (!ir || ir.version !== "v2") return undefined;
  const column = (ir.columns as WorkflowIrColumn[]).find((candidate) => candidate.id === columnId);
  const holdTrait = column?.traits.find((trait) => trait.trait === "hold");
  const release = holdTrait?.config?.release;
  return typeof release === "string" ? release : undefined;
}

/** True when a hold column's release is authored as a human or external-event gate, never a capacity gate. */
export function isHumanOrEventRelease(release: string | undefined): boolean {
  return release === "manual" || release === "external-event";
}

/*
FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130):

The silent-withhold class and its closure. RUFU-393 made a withheld hold->WIP crossing a durable episode;
RUFU-318/RUFU-372 kept the audit row bounded and named the refusal; RUFU-1064 made a card the sweep never
reached announce itself; RUFU-1110 gave every MAPPED park gate a History line. What none of those cover:
a withhold decision that terminates BEFORE the sweep classifies the card as `held` — it writes nothing
anywhere, and because the arm marks the card evaluated (or pushes a held reason the park-code table
deliberately does not map) it falls outside every existing announcer. The third state — "card waits and
nothing is written" — is a defect: "the engine refuses this card forever" becomes indistinguishable from
"the engine never saw this card".

The invariant this seam carries: EVERY "I am not releasing this card now" decision leaves at least one
durable trace — an episode (the mapped arms), a bounded History sentence (the two structural arms below),
or a wait whose meaning the operator already knows (the named ordinary waits). The narration is a THIRD
announce class beside the starvation and never-evaluated announcers, and it authors NO episode on purpose:
an episode is a dispatch deferral (`wipAdmissionParkDefersDispatch` / `wipAdmissionParkDefersGraphEntry`
consume it), and these arms' cards are ready to run — deferring them would freeze dispatchable work (the
RUFU-393 code-review P0 shape). The sentence also never says `wip-admission-throttled` or
`plan-admission-throttled` and never quotes occupancy numbers: both labels send the operator to a limit
slider for a cause that has nothing to do with capacity (AGENTS.md's wrong-knob rule), and the core
collapse of the gate literals onto `wip-admission-throttled` (task-stall-reason.ts) is exactly why a
structural refusal must not earn that code.
*/

/**
 * How each hold/release sweep withhold arm is traced. `episode` = the arm maps in `SWEEP_ARM_TO_PARK_CODE`
 * (directly or via the prefix rules) and `publishWipAdmissionHold` writes the durable episode plus its
 * History mirror. `ordinary-wait` = a documented wait whose meaning the operator already knows (a person,
 * an event, a schedule, normal dependency queueing, or the sweep's own budget break); it stays quiet.
 * `narrated` = the two structural arms that reach neither the episode table nor an ordinary-wait meaning:
 * they get the bounded History sentence `announceHoldNotReleased` writes instead. An UNKNOWN reason
 * classifies as narrated through the predicate below: a new arm defaults to leaving a trace, never to
 * silence — the census ratchet in `hold-release-untraced-refusal.test.ts` keeps this table complete.
 */
export const HOLD_RELEASE_ARM_TRACING: Readonly<Record<string, "episode" | "narrated" | "ordinary-wait">> = {
  // Episode arms — every one maps in `SWEEP_ARM_TO_PARK_CODE` (the total refusal map, the sweep keys, or a prefix rule).
  "downstream-full": "episode",
  "no-downstream-capacity-column": "episode",
  "move-rejected-or-no-slot": "episode",
  "awaiting-planning": "episode",
  "awaiting-approval": "episode",
  "plan-premise-stale": "episode",
  "plan-premise-invalid": "episode",
  "plan-premise-unavailable": "episode",
  "plan-premise-exhausted": "episode",
  "plan-premise-foreign-delivery": "episode",
  "source-changed": "episode",
  "unplanned-for-execution": "episode",
  "capacity-exhausted-or-no-slot": "episode",
  "reservation-gate-refused": "episode",
  // Ordinary waits — RUFU-292's rule: a scheduled wait, a human/event hold, normal dependency queueing, and
  // the sweep's own budget-break verdict are not stalls and keep publishing nothing.
  "manual-only": "ordinary-wait",
  "external-event-only": "ordinary-wait",
  "timer-not-elapsed": "ordinary-wait",
  "deps-unsatisfied": "ordinary-wait",
  "sweep-budget-exhausted": "ordinary-wait",
  // The two structural arms RUFU-1130 narrates: refused before/without an episode, never an ordinary wait.
  "no-release-target": "narrated",
  "release-config-unrecognized": "narrated",
  /*
  FNXC:HoldReleaseUntracedRefusal 2026-12-16-17:39 (RUFU-1130 landing, arm A3):
  `store-transport-drop` is RUFU-1196's degraded-candidate reason and it is the SAME silent class this
  card closes: it never maps in `SWEEP_ARM_TO_PARK_CODE` (RUFU-1196 deliberately kept new held reasons
  out of that table), so `publishWipAdmissionHold` returned at its first line and the card carried no
  episode and no History line for a withhold an operator would otherwise never see on the card face.
  It is not an ordinary wait either — a transport drop is an infrastructure degradation, not a scheduled,
  human, or dependency wait. Classified narrated and paired with the A3 narration collect in the catch
  arm of `runHoldReleaseSweep`; the announce seam's own try/catch keeps a History write that races a
  degraded store from failing the sweep.
  */
  "store-transport-drop": "narrated",
};

/**
 * Does this held reason need the RUFU-1130 narration line?
 *
 * The ordering is the contract. The MAPPED/PREFIX authority (`wipAdmissionParkCodeForHeldReason`) answers
 * first, so a parameterized reason like `awaiting-planning:<probe>` — mapped by the prefix rule, not by a
 * literal key — is classified as an episode arm and never double-announced; the census ratchet asserts no
 * `"narrated"` reason ever matches that authority. Then the ordinary-wait literals stay quiet. Everything
 * else — a `"narrated"` table entry or an UNKNOWN reason a future arm authors — defaults to `true`, because
 * a new arm that nobody classified must default to leaving a trace, not to silence.
 */
export function holdReleaseArmNeedsNarration(reason: string): boolean {
  if (wipAdmissionParkCodeForHeldReason(reason) !== undefined) return false;
  const classification = HOLD_RELEASE_ARM_TRACING[reason];
  if (classification === "episode" || classification === "ordinary-wait") return false;
  return true;
}

/*
FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130):
The offending `release` value is free text a board author typed (an unrecognized string like
`"on-thursday"`), so it is bounded decoration, never the product: control characters stripped, whitespace
collapsed, capped at 40 characters. The fixed sentence is what an operator reads; the token only says which
wiring value produced it.
*/
const HOLD_RELEASE_NARRATION_TOKEN_MAX_CHARS = 40;

/** Bound and sanitize one free-text token before it may reach a History line. */
function sanitizeNarrationToken(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, HOLD_RELEASE_NARRATION_TOKEN_MAX_CHARS);
}

/*
FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130):
The fixed sentences, keyed by the sweep-internal reason, in the shape `announceWipAdmissionPark`'s lines
establish: each names its own gate and never a generic capacity phrase, and each states plainly that no
capacity limit is involved and that the owner is the board wiring, not a lane. The closed table has one
builder per narrated arm; an unknown reason gets the generic withheld sentence with its sanitized reason
token, so a future arm that forgets its builder still says something true and bounded.
*/
const HOLD_NOT_RELEASED_SENTENCES: Readonly<
  Record<string, (fromColumn: string, releaseKind: string | undefined) => string>
> = {
  "release-config-unrecognized": (fromColumn, releaseKind) => {
    const token = releaseKind === undefined ? "unrecorded" : sanitizeNarrationToken(releaseKind) || "unrecorded";
    return `[hold-release] Not released at ${fromColumn}: the hold column's release kind "${token}" is outside the closed hold vocabulary (manual, timer, capacity, dependency, external-event), so no release gate applies to this card. No capacity limit is involved; the board wiring of this hold column is the owner, not a lane.`;
  },
  "no-release-target": (fromColumn) =>
    `[hold-release] Not released at ${fromColumn}: the hold's release condition is satisfied, but no release target column could be resolved, so there is no crossing for the sweep to evaluate. No capacity limit is involved; the board wiring of this hold column is the owner, not a lane.`,
};

/** The narration History line for one narrated arm; the sentence body is the product, the token bounded decoration. */
function holdNotReleasedHistoryLine(
  observation: { reason: string; fromColumn: string; releaseKind?: string },
  now: number,
): string {
  const builder = HOLD_NOT_RELEASED_SENTENCES[observation.reason];
  const base = builder
    ? builder(observation.fromColumn, observation.releaseKind)
    : `[hold-release] Not released at ${observation.fromColumn}: the hold/release sweep withheld this card for reason ${sanitizeNarrationToken(observation.reason) || "unrecorded"}; no capacity limit is involved, and the board wiring of this hold column is the owner, not a lane.`;
  return `${base} (hold-release sweep checked ${new Date(now).toISOString()})`;
}

/**
 * Write the bounded History sentence for a withhold the sweep never classified as `held`.
 *
 * RUFU-1130's seam and its whole contract: one fixed sentence per (card, reason, boundary) per
 * `WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS` window, written ONLY through the `logEntryOnce` once-seam with
 * the `logEntry` fallback (the exact shape `announceWipAdmissionPark` uses), so a repeated pass in one
 * window re-announces nothing. No episode, no `sourceMetadataPatch`, no lifecycle field, no run-audit row:
 * a narrated arm must leave the card exactly as dispatchable as before, and every store failure is
 * swallowed — a refusal must never become a lifecycle dependency.
 */
export async function announceHoldNotReleased(
  store: TaskStore,
  task: Pick<Task, "id">,
  observation: { reason: string; fromColumn: string; toColumn?: string; releaseKind?: string },
  now: number = Date.now(),
): Promise<void> {
  const seam = store as unknown as {
    logEntryOnce?: (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => Promise<boolean>;
    logEntry?: (id: string, action: string, outcome?: string) => Promise<unknown>;
  };
  try {
    const action = holdNotReleasedHistoryLine(observation, now);
    if (typeof seam.logEntryOnce === "function") {
      await seam.logEntryOnce(task.id, {
        action,
        dedupeKey: `hold-release-no-episode:${observation.reason}:${observation.fromColumn}->${observation.toColumn ?? "none"}`,
        windowMs: WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS,
      });
      return;
    }
    await seam.logEntry?.(task.id, action);
  } catch {
    // Degraded narration only: no episode exists for this arm, and a History write must never fail the sweep.
  }
}
