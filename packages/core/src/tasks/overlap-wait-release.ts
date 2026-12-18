import type { Task } from "../types.js";
import type { OverlapWaitDeliverySnapshot, TaskOverlapWait } from "../types/task/task-overlap-wait.js";
import { taskHoldsUnmergedCheckout } from "./file-scope-lease.js";

/*
FNXC:OverlapWaitRelease 2026-09-17-06:29:
A file-scope wait is not a promise that its predecessor will deliver. Reset, deletion and completion
release that scheduling dependency. Preserve concrete landed evidence for checkout synchronization,
but retire an abandoned execution with no delivery instead of waiting forever for files it cannot publish.
Explicit task.dependencies remain operator intent; only stale scheduling indicators are cleared.
*/
export const OVERLAP_DELIVERY_UNAVAILABLE_ERROR = "Delivered file evidence is not yet available for overlap synchronization";
export type OverlapPredecessorRelease = "reset" | "deleted" | "complete" | "missing" | "delivered" | "vacant";

/*
FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — the terminal faces, exported because two writers charge one register):
`overlapTerminalObligationDischarge` answers for exactly these three faces, and the reconciliation pass also has
a terminal write that predates it (the no-delivery cancellation). Both must feed the same reporting population,
so the face list lives here beside the predicate rather than being re-spelled at the call site — a second list
is a drift, and a drift in this direction silently under-reports a terminal write.
`delivered` / `vacant` answer "did it deliver / is its lane vacant", not "can it ever deliver again", and
`reset` is a new wait; none of them belongs to this population.
*/
export const OVERLAP_TERMINAL_HOLDER_FACES: readonly OverlapPredecessorRelease[] = ["complete", "deleted", "missing"];

/*
FNXC:OverlapWaitRelease 2026-12-06-16:01 (CEO, declared-dependency retention):
This file's own header has required since 2026-09-17 that "Explicit task.dependencies remain operator intent;
only stale scheduling indicators are cleared", but the exemption was implemented for the `reset` face alone, so
the `vacant` face (RUFU-1043: holder in a lane that cannot deliver, no checkout, no live work item) erased a
declared dependency exactly like a stale lease.

Measured on RunFusion (proj_9326d74a133b421a) 2026-12-06, twelve cards stuck since 2026-09-28…2026-11-11
(RUFU-399/407/409/440/458/550/574/577/589/590/611/961). RUFU-577's History is one period of the loop:
`11:28:27 Cleared obsolete overlap/dependency indicators (RUFU-559)` → `14:29:14 [recovery] workflow continuation
re-queued — plan-review was stranded in 'held' (stale-dependency-hold)` → `20:11:38 queued — unmet dependencies:
RUFU-559`. Three authorities, one card, every pass:
  1. This pass nulls `blockedBy` on the `vacant` face — the holder is idle, so the FILE-SCOPE premise is spent.
  2. The executor pre-dispatch dependency gate re-authors the wait a moment later, because `dependencies` still
     names RUFU-559 and RUFU-559 is not done. A declared dependency is not a checkout lease; idleness does not
     satisfy it.
  3. `stranded-continuation-reclaim` proves the wait is stale by comparing the row's `dependency:<id>` reason
     against `task.blockedBy`, which step 1 just nulled, so it re-queues and announces.
Step 1 is the author: the other two are its consequence, and the twelve cards each burned the planning window
head with it (`task:planning-window-outcome` reported `dispatchedCount: 0` with `capacityDeferredCount` 15–19).

The faces that may NOT clear a declared dependency are `reset` (a NEW wait, already exempt) and `vacant` (a
holder that is merely idle — by definition it has not satisfied the dependency). `complete` / `deleted` /
`missing` are terminal: nothing further is owed. `delivered` carries concrete delivery proof, which is the
satisfaction an explicit dependency asks for. The list is exported and consumed by the single clear site, per
"A Refusal Class Must Have an Owner": a re-spelled literal at the call site is the drift that orphans the class.
*/
export const OVERLAP_DECLARED_DEPENDENCY_RETAINED_FACES: readonly OverlapPredecessorRelease[] = ["reset", "vacant"];

/**
 * Whether a release face may clear the `blockedBy` indicator of a card that DECLARES that blocker in
 * `task.dependencies`. True means the obligation is still owed, so the indicator stays and the dependency wait
 * keeps its proof instead of being re-authored and re-declared stale every pass.
 *
 * Narrow by construction: the file-scope indicator (`overlapBlockedBy`) answers a checkout-lease premise and is
 * released by every face this predicate knows; only the dependency key of a declared edge is retained.
 */
export function declaredDependencyIndicatorIsOwed(input: {
  key: "overlapBlockedBy" | "blockedBy";
  /** The reconciliation's released-answer map is stringly typed, so the face arrives as a plain string. */
  face: string | undefined;
  declared: boolean;
}): boolean {
  if (input.key !== "blockedBy" || !input.declared || input.face === undefined) return false;
  return OVERLAP_DECLARED_DEPENDENCY_RETAINED_FACES.some((retained) => retained === input.face);
}

/*
FNXC:OverlapWaitRelease 2026-11-04-09:55 (RUFU-469):
The two lane sets the release decision reasons over, passed as ONE bag so a caller cannot supply the
complete lanes it already had and silently omit the WIP lanes the new face refuses on. Every existing
caller passed `completeColumns` positionally; widening it here is what forces both to resolve the WIP
lanes for the same holder rather than defaulting to an empty set, which would release a live lease.

THE PARAMETER IS `OverlapReleaseLanes | undefined` (RUFU-882, see the block below the interface): absent means
this caller never resolved the holder's vocabulary and the lane faces refuse. It stays a REQUIRED positional
argument rather than an optional one, so no call site can quietly stop supplying it.
*/
export interface OverlapReleaseLanes {
  /** Lanes that end the predecessor's obligation outright (the `complete` face). */
  completeColumns: ReadonlySet<string>;
  /** Lanes that treat the predecessor as still executing regardless of its checkout (the `delivered` face). */
  wipColumns: ReadonlySet<string>;
}

/*
FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882 — an unresolved lane bag is fail-OPEN, not merely unknown):
THE INVARIANT: "I could not resolve this holder's lane vocabulary" is not the same fact as "this board declares
no such lane". The first refuses every face that reasons over lanes (`complete`, `delivered`, `vacant`); the
second is an honest answer and behaves exactly as it always has. A caller that resolved nothing passes ABSENT
(`undefined`), never a bag of empty sets.

WHY THE DIRECTION MATTERS MORE HERE THAN AT `completeColumns`. Both lane conjuncts read `.has(column)`, but they
fail in opposite directions. An empty `completeColumns` withholds a release — that was RUFU-341's freeze, and the
legacy floor in `resolveTaskCompleteColumns` answers it. An empty `wipColumns` DELETES A GUARD: the `delivered`
face's first conjunct is `!lanes.wipColumns.has(...)`, so an empty set makes it vacuously true, and a holder
concretely delivered with no persisted checkout — the final-merge window — releases while it is standing in a
WIP lane. That is the exact inversion of this face's own contract ("Admission treats WIP as active by column
role regardless of checkout", the first conjunct of `delivered` documented below), and it admits a waiter whose
predecessor is still working.

WHY THE CALLER COULD EVER HAVE NOTHING: the reconciliation seam builds its holder set BEFORE the transaction
(`store.listTaskOverlapWaits` + `store.getTask`), while both release call sites key their lookup on ids read
INSIDE it (`row.blockerTaskId`, then `current[key]`). `transitionQueuedEpisode` takes the same per-task advisory
lock and can publish a new holder id into that window, and the final compare-and-set fences on the in-transaction
row, so that id was never pre-read. The bag for an id nobody read is therefore absent by construction, and an
empty set was a fact this pass never observed.

THE REJECTED ALTERNATIVE, rejected on evidence rather than taste: resolve the miss inside `transactionImmediate`
instead. `resolveTaskWipColumns` / `resolveTaskCompleteColumns` read through `store`, not through `tx`, so
resolving inside the release transaction means taking a SECOND pool connection while the per-task advisory lock
and that transaction are both open. `DEFAULT_POOL_MAX` is 3, and RUFU-453 measured what contends for those same
slots (1993 ms of pure slot-wait for an idle audit INSERT). A fix that can exhaust the connection pool to avoid
one delayed pass trades a wedge for a worse one, and it would put a lane read inside the very lock window that
RUFU-1043 moved the liveness read INTO this transaction to close.

IN-FILE AGREEMENT, not a new decision: `OverlapReleaseLiveness.holderLaneCannotDeliver` already encodes this
rule one argument over — RUFU-1043 documents that `resolveTaskLifecycleColumns` returning `undefined` is mapped
to "cannot answer", never to "no delivering lane", because RUFU-341 records that a missing lane answer has three
causes and only one of them means absence. This block extends that existing decision from the lifecycle read to
the lane bag; it does not invent a second policy.

THE COST, stated honestly because refusing too eagerly is RUFU-341 pointed the other way: a refusal costs AT MOST
ONE reconciliation pass. The next pass pre-reads the rows this pass just saw, so `refs` names the holder and the
bag resolves from the board's real vocabulary, and the release happens on that pass if the holder's real state
earns it. Nothing here retries, widens a timeout, or adds a face. `overlap-wait-release-lane-resolution.test.ts`
pins the decision table; the PG case in `overlap-wait-release-delivered-faces.pg.test.ts` pins the staleness
window and its anti-freeze companion, because a refusal that never resolves is the freeze this family removed.
*/

/*
FNXC:OverlapWaitRelease 2026-11-04-02:10 (RUFU-373):
Both sentences that mean "this card is waiting on a file-scope predecessor" are recoverable, and they stay
recoverable AFTER the heartbeat acquisition cap has wrapped one of them. SANE-436's live row read
`Worktree acquisition failed after 3 heartbeat attempts for branch "fusion/sane-436": Delivered file evidence
is not yet available for overlap synchronization`; the exact-match version of this predicate could not see
it, so neither the released-overlap-waits sweep nor the heartbeat retry-cap gate could resume a card whose
wait had already composed out — permanently, even after its predecessor landed.

The wrapper is stripped by SHAPE, not by matching the message body, and only a worktree-acquisition wrapper
is stripped: a non-overlap exhaustion message ("fatal: not a git repository") must stay unrecoverable so an
ordinary broken checkout still gets its bounded retries. The inner sentence is then compared exactly, keeping
the predicate's existing no-substring semantics.
*/
const WORKTREE_ACQUISITION_WRAPPER = /^Worktree acquisition failed after \d+ heartbeat attempts for branch "[^"]*":\s*(.+)$/;

export function isRecoverableOverlapWaitFailure(error: string | null | undefined): boolean {
  if (typeof error !== "string") return false;
  const unwrapped = WORKTREE_ACQUISITION_WRAPPER.exec(error)?.[1] ?? error;
  return unwrapped === OVERLAP_DELIVERY_UNAVAILABLE_ERROR
    || /^Overlap synchronization episode [\w-]+ changed before (claim|publication)$/.test(unwrapped);
}

export function overlapDeliverySnapshots(task: Pick<Task, "id" | "lineageId" | "mergeDetails" | "summary">): OverlapWaitDeliverySnapshot[] {
  const details = task.mergeDetails;
  if (!details) return [];
  const repositories = [...new Set([...Object.keys(details.workspaceLandedShas ?? {}), ...Object.keys(details.workspaceLandedFiles ?? {})])];
  if (repositories.length) return repositories.map((repository) => {
    const landedSha = details.workspaceLandedShas?.[repository];
    const files = details.workspaceLandedFiles?.[repository];
    return {
      blockerTaskId: task.id, blockerLineageId: task.lineageId, repository, landedSha,
      target: details.mergeTargetBranch, summary: task.summary,
      paths: files?.map((path) => ({ repository, path, status: "modified" as const })),
      noOp: Array.isArray(files) && files.length === 0 && !landedSha,
      evidence: "workspace-landing" as const,
    };
  });
  return [{
    blockerTaskId: task.id, blockerLineageId: task.lineageId, repository: ".", landedSha: details.commitSha,
    target: details.mergeTargetBranch, summary: task.summary,
    paths: details.landedFiles?.map((path) => ({ repository: ".", path, status: "modified" as const })),
    noOp: details.noOpVerifiedShortCircuit === true || details.noOpMerge === true,
    evidence: details.landedFilesCaptureFallback === "attribution-failed" ? "unavailable" : "merge-details",
  }];
}

export function hasConcreteOverlapDelivery(delivery: OverlapWaitDeliverySnapshot): boolean {
  return Boolean(delivery.landedSha) || Array.isArray(delivery.paths) || delivery.noOp === true;
}

/*
FNXC:OverlapWaitRelease 2026-11-26-23:41 (RUFU-1038 — one predicate answers "is this predecessor delivered"):
THE INVARIANT: the question "does this delivery snapshot discharge the file-scope wait?" has exactly ONE
answer in this module, and every consumer in the overlap-wait pipeline reads it here. A second spelling is
a defect, not a style preference: two projections over one `mergeDetails` row diverge silently, and the
divergence is a permanent refusal for the waiter rather than a cosmetic disagreement.

THREE SPELLINGS THIS REPLACED, all reached from the same row:
  1. `overlapPredecessorRelease`'s `delivered` face — `.some(hasConcreteOverlapDelivery)` (admission).
  2. `reconcileTaskOverlapWaitsImpl`'s inline `!hasConcreteOverlapDelivery(delivery) || (delivery.evidence
     === "unavailable" && !delivery.landedSha)` (store reconciliation).
  3. the engine's `deliveryEvidenceFromTask` + `analyzeOverlapResume` — its own `noOp` computation, its own
     `landedFiles === undefined` branch, and `unknown = evidence === "unavailable" || (!noOp && paths ===
     undefined)` (the resume gate).
Spelling 3 lost the no-op flag whenever `landedFiles` was ABSENT, so a done holder that delivered by proving
there was nothing to merge (`noOpMerge`, live holder RUFU-366) released its waiters at admission and refused
them at the starting line forever: the same refusal sentence re-written to History 33 times in one hour and
73 in the next, on the warm-reuse AND the cold-acquisition path.

WHY "SETTLED" IS NOT "CONCRETE": a proven no-op settles, and a snapshot that documents neither a landed sha
nor a file list and carries no proven no-op does NOT settle — that `unavailable`-without-a-sha case is the
store's own long-standing refusal, kept here verbatim so retirement and resume cannot diverge on it again.
The order of the three clauses is the reviewed decision: `noOp === true` wins even beside an `unavailable`
label, because "I verified there was nothing to deliver" is a stronger statement than "the file list could
not be attributed", and no writer pairs the two (audited below).

THE CONSEQUENCE, stated because it looks like a loosening and is not: a `landedSha`-bearing delivery whose
file capture FAILED (`landedFilesCaptureFallback: "attribution-failed"`) IS settled. What protects a
resuming card is not the file list — it is the gate's independent freshness proof (`missingDeliveries` ->
`includesCommit` -> `freshness-unproven`, plus the FN-429 rewritten-delivery reconciliation), which must
prove that sha in the checkout before the card may run. The file list only ever produced a briefing, so an
unattributable list costs a waiter its context, never its safety. Refusing it instead was what made the
waiter wait on a document nobody can write.

THE AUDIT, measured not assumed (the question this had to answer before ordering the clauses): does any
writer pair `landedFiles: []` with `landedFilesCaptureFallback: "attribution-failed"`? ONE writer emits that
fallback — `captureRebaseLandedFilesForTask`'s catch arm in `packages/engine/src/merger.ts`, which can return
an empty full-range capture — and it runs only inside `if (!isEmptyCommit && !mergeWasEmpty && recordedSha)`
with `commitSha: recordedSha` written into the same `mergeDetails` object. So the fallback shape ALWAYS
carries a landed sha, and the empty-list-without-a-sha combination has no producer. Every other
`landedFiles: []` writer is a proven no-op (`noOpMerge: true` in `self-healing.ts`'s stranded and integrity
finalizes and in `merger.ts`'s early fast-path, zero-commit finalize and unproven-warned finalize;
`noOpVerifiedShortCircuit: true` in the rebase capture fast-path), so it settles on the no-op clause.

THE PRODUCER OF THE BROKEN SHAPE, named because it is what made this a permanent refusal rather than a slow
one: RUFU-504's commit-free landing record (`self-healing.ts`, the empty-input-approval finalize and the
workspace commit-free discharge) writes `mergedAt` + `mergeConfirmed` + `noOpMerge` + `noOpReason` and
DELIBERATELY omits both `commitSha` and `landedFiles` — "a tip SHA is evidence about a branch, not a landing
this card authored". Under spelling 3 that row projected as `evidence: "unavailable"` with no sha, so
`analyzeOverlapResume` answered `freshness-pending`; and because the gate's freshness probe only ever tests a
delivery that HAS a sha, `missingDeliveries` stayed empty and the `freshness-unproven` path — the one path
that could have been repaired by a recapture — never ran. The waiter therefore re-threw the same sentence on
every dispatch with nothing left to try, which is the loop RUFU-366 recorded. A persisted
`observation.deliveries` row from an older generation can still hold any shape; for those, an `unavailable`
entry with no sha keeps refusing, which is the fail-closed direction. A `landedFiles` value that is not an
array is outside this predicate's domain: `overlapDeliverySnapshots` maps it without an `Array.isArray` guard
and throws (measured, and the retired engine reading threw at the same place, so it was never a divergence);
the shared normalizer for that shape is RUFU-1028's, not this card's.
*/
export function overlapDeliveryIsSettled(delivery: OverlapWaitDeliverySnapshot): boolean {
  if (delivery.noOp === true) return true;
  if (delivery.evidence === "unavailable" && !delivery.landedSha) return false;
  return hasConcreteOverlapDelivery(delivery);
}

// FNXC:OverlapWaitRelease 2026-09-17-06:38: Partial workspace/no-op metadata must not replace stronger delivery proof already captured for the waiter.
export function mergeOverlapDeliverySnapshots(captured: OverlapWaitDeliverySnapshot[], incoming: OverlapWaitDeliverySnapshot[]): OverlapWaitDeliverySnapshot[] {
  const strength = (delivery: OverlapWaitDeliverySnapshot) => delivery.landedSha ? 3 : delivery.paths?.length ? 2 : hasConcreteOverlapDelivery(delivery) ? 1 : 0;
  const byRepository = new Map(captured.map((delivery) => [delivery.repository, delivery]));
  for (const delivery of incoming) {
    const prior = byRepository.get(delivery.repository);
    if (!prior || strength(delivery) >= strength(prior)) byRepository.set(delivery.repository, delivery);
  }
  return [...byRepository.values()];
}

export function observedOverlapDeliveries(episode: Pick<TaskOverlapWait, "observation">): OverlapWaitDeliverySnapshot[] {
  const deliveries = episode.observation?.deliveries;
  return Array.isArray(deliveries) ? deliveries.filter((value): value is OverlapWaitDeliverySnapshot =>
    value !== null && typeof value === "object" && typeof value.repository === "string") : [];
}

/*
FNXC:OverlapWaitRelease 2026-11-18-01:03 (RUFU-1043):
`hasLiveWorkItem` is the fourth input and it is OPTIONAL ON PURPOSE: every existing caller keeps its
current answer, and a caller that cannot read liveness must never gain the `vacant` face by accident.
The reconciliation seam passes it because that is the only place that can read `workflow_work_items`
inside the same transaction that decides the release; this predicate stays pure.
*/
export interface OverlapReleaseLiveness {
  /** True when the blocker still owns a work item in `running`/`runnable`/`retrying`. */
  hasLiveWorkItem?: boolean;
  /**
   * True ONLY when the caller resolved the holder's own lane vocabulary AND proved the holder rests in a
   * lane that can still deliver work (intake / hold / planning / rebound). Unknown vocabulary must pass
   * `false`: RUFU-341 documents that "no answer" from a lane resolver is never evidence of absence.
   */
  holderLaneCannotDeliver?: boolean;
}

export function overlapPredecessorRelease(
  episode: Pick<TaskOverlapWait, "observedAt" | "observation">,
  blocker: Task | undefined,
  lanes: OverlapReleaseLanes | undefined,
  liveness: OverlapReleaseLiveness = {},
): OverlapPredecessorRelease | undefined {
  if (typeof episode.observation?.blockerResetAt === "string") return "reset";
  if (!blocker) return "missing";
  // FNXC:OverlapWaitRelease 2026-09-17-06:29: Pre-fix Reset has no epoch stamp. Its retained lifecycle log is the upgrade proof, never the current planning column alone.
  if ((blocker.log ?? []).some((entry) => Date.parse(entry.timestamp) > Date.parse(episode.observedAt)
    && /^Reset replaced the original description/.test(entry.action))) return "reset";
  if (blocker.deletedAt) return "deleted";
  /*
  FNXC:OverlapWaitRelease 2026-11-25-15:03 (RUFU-882 — an unresolved bag refuses the lane faces):
  Everything below reads a lane set, so a caller that never resolved this holder's vocabulary stops here. The
  three faces above answer from the episode and the holder row alone and keep their exact order; the cost of
  stopping is one reconciliation pass, because the next pass resolves the bag (see the block on
  `OverlapReleaseLanes` for why an empty set was never a safe substitute).
  */
  if (!lanes) return undefined;
  if (lanes.completeColumns.has(blocker.column)) return "complete";
  /*
  FNXC:OverlapWaitRelease 2026-11-04-10:00 (RUFU-469):
  The wait exists to keep a dependent's files from diverging from work that has not landed yet. Once the
  predecessor's work HAS landed and its checkout is gone, there is nothing left to diverge from, so the
  wait is spent — whichever lane the holder happens to rest in. Measured need: a holder whose work landed
  on `main` on 2026-10-01 but whose post-merge gate held zero result rows kept it parked in a review lane,
  and its 46 waiters stayed `status="queued"` behind a marker naming a lease that no longer existed. They
  were finally released 11.14 days later, at the moment the holder's COLUMN changed, not at the moment its
  work landed — and every release recorded before then came from a surface that requires the waiter to
  already be executing, which a queued card with a retained marker cannot be.

  Three conjuncts, and the lane is the LAST thing read:
    1. Not a WIP lane. `acquireTaskCheckout` moves a card into WIP before its checkout row materializes,
       so a checkout-shaped test alone would release a card mid-acquisition. Admission treats WIP as
       active by column role regardless of checkout; this face keeps that rule.
    2. No retained checkout, single OR workspace form, via the one exported checkout authority
       (`taskHoldsUnmergedCheckout`). The lane test alone was insufficient — RUFU-330 deliberately lets a
       review holder retain its checkout and keep its claim — so dropping the lane gate without this
       conjunct would have released a stronger live claim over a weaker historical one.

  FNXC:OverlapScheduling 2026-11-21-11:44 (RUFU-832):
  The RUFU-330 premise above is half-superseded: a review-trait column now answers `none` at BOTH file-scope
  lease classifiers, so a review holder no longer holds a queue claim at all and an overlapping card is never
  refused admission behind it. This predicate is a different question — whether a RECORDED wait episode is
  still owed — and it stays deliberately lane-blind about review: the conjunct above still does real work for
  the lanes that DO claim (WIP mid-acquisition, hold/dormant with a retained checkout), so it is not relaxed.
  Consequence a reader must not misread: review-lane waits are released by the classifier-driven repairs
  (`freshOverlapBlockerStillBlocks`, `clearStaleBlockedBy`), which now see `none`, and never by this face.
    3. A concrete delivery exists, reusing the existing snapshot authority rather than a second landedness
       reading. `mergeConfirmed` is NOT required as a conjunct: it is a convenience flag (`mergedAt ||
       commitSha`), while the snapshot (a landed sha, landed paths, or a verified no-op) is the same proof
       the rest of this pipeline already consumes, and a workspace card's singular `worktree` is cleared
       by design, which the helper's workspace branch still sees.

  A held checkout therefore answers NOTHING here, exactly like the classifier's dormant branch: the holder
  keeps its claim until it clears the checkout or its work delivers.

  FNXC:OverlapWaitRelease 2026-11-04-09:16 (RUFU-469):
  Dropping `mergeConfirmed` was only safe after auditing every writer of a delivery snapshot for the one
  shape that would break this face — a snapshot recorded BEFORE the content is on the base branch. None
  exists. Each writer of a NON-empty `commitSha` / `landedFiles` / `workspaceLandedShas` derives it from a
  landed SHA read back out of the base repository (`captureSingleCommitLandedMetadata(root, landedSha)`,
  `git diff <mergeBase>..<recordedSha>`) at finalization, i.e. after the land, and the workspace finalize
  writes only once each repository has landed. The writers that run on unlanded content write no concrete
  snapshot at all — with one qualification RUFU-1038 measured, because the wording here was wrong about the
  mechanism: an empty `landedFiles` is NOT refused by `hasConcreteOverlapDelivery`, whose second clause is
  `Array.isArray(delivery.paths)` and accepts `[]`. Those `landedFiles: []` writers are safe for a different
  reason — each also stamps the proven no-op flag it is asserting (`noOpMerge` / `noOpVerifiedShortCircuit`),
  so the snapshot is concrete on the no-op clause and never on the empty list. Separately, the zero-commit
  hold writer sets `mergeConfirmed: false` with only an `uncommittedWorkHold`
  block. The external-PR writer records the sha of an already-merged upstream commit, so its content is on
  the remote base branch. Stale GENERATIONS are covered by a different mechanism: a re-verification bounce
  sets `mergeDetails: null` wholesale (`cleanupMergeStateForReverification`), so a landed generation's
  snapshot cannot survive into a re-run. Hence no `mergeConfirmed === true` conjunct is required.
  */
  if (!lanes.wipColumns.has(blocker.column)
    && !taskHoldsUnmergedCheckout(blocker)
    && overlapDeliverySnapshots(blocker).some(hasConcreteOverlapDelivery)) return "delivered";
  /*
  FNXC:OverlapWaitRelease 2026-11-18-01:03 (RUFU-1043):
  The `delivered` face above requires concrete delivery proof, so it structurally cannot release the holder
  shape that froze tonight's board: a card that NEVER executed has nothing to deliver, so every waiter's
  `!concrete` branch keeps the obligation forever. Measured on RunFusion 2026-11-17/18: 549 of 595 open
  overlap edges were held by blockers with no worktree pointer, 82 cards carried a last log line naming an
  `active file-scope lease` for a blocker that was in `todo` with no checkout, and RUFU-1044 was refused
  119 times across 31 hours by a `hold-release-sweep` refusal whose own capacity facts read `0 of 21`.
  One of those holders (RUFU-454) had zero files of its own against `main` while 454's own log demanded
  delivered files from the card that was waiting on it — a mutual premise with no edge in both directions,
  so nothing classified it as a cycle either.

  Five conjuncts, ordered fail-closed. The face is deliberately narrower than the symptom: it speaks only
  about a holder resting in a lane that CANNOT deliver, so a holder parked in a review lane with an
  undelivered branch keeps its claim and the `delivered` face stays the only way out of that shape.
    1. Not a WIP lane — mid-acquisition holders keep their claim, exactly as the `delivered` face requires.
    2. `taskHoldsUnmergedCheckout` refuses, so a retained single OR workspace checkout is never vacated.
    3. `holderLaneCannotDeliver === true`, from the caller's resolved lane vocabulary. This is what keeps
       the face out of review lanes, where an unlanded branch is the normal state and releasing a waiter
       would let it collide with work that is genuinely still coming.
    4. `!blocker.worktree` — the pointer itself, not merely the helper's aggregate: this face claims the
       holder holds NOTHING, so it must not rest on a derived read alone.
    5. `hasLiveWorkItem === false`, stated as an equality rather than `!== true`. A holder that is merely
       planning or parked mid-graph still owns work it has not abandoned, and a caller that cannot read
       `workflow_work_items` must not gain the release by omission. A holder whose pointer has DIVERGED
       from git (RUFU-1054's class) is refused by conjunct 3 rather than by a pointer test; RUFU-1054
       stays the owner of the divergence, this face only declines to worsen it.

  Releasing a vacant holder is not forgiving a future collision: the obligation is re-derived the moment
  the holder acquires a checkout again, which is exactly the behaviour that made hand-releasing these rows
  tonight pointless. The face removes a stale premise, not a live lock.
  */
  if (!lanes.wipColumns.has(blocker.column)
    && !taskHoldsUnmergedCheckout(blocker)
    && !blocker.worktree
    && liveness.holderLaneCannotDeliver === true
    && liveness.hasLiveWorkItem === false) return "vacant";
  return undefined;
}

/*
FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — a terminal holder must stop being something cards wait for):
A file-scope wait is a premise ("do not diverge from work that has not landed yet"), not a lock. When the holder
can never answer that premise again, the row has no possible future writer and every card behind it is frozen by
a dead statement. Measured 2026-11-26T15:35Z: 66 holders in `done` holding 1031 `observed` waits open over 193
cards, oldest observation 2026-09-12, plus 11 holders whose row is already gone.

The reconciliation pass cancels a terminal holder's obligation when it can name no delivery, and retires it
(phase `ready`) when the delivery is concrete AND settled (RUFU-1132). The measured population sits in the gap
between those two arms: a holder in a complete lane whose delivery is CONCRETE but unsettled. `mergeDetails`
with `landedFilesCaptureFallback: "attribution-failed"` and no `commitSha`, or a workspace card that landed one
repository of two, projects `hasConcreteOverlapDelivery === true` and `overlapDeliveryIsSettled === false` at
once, so `deliveryUnproven` held the wait open forever while `retire` stayed false and NOTHING was written. That
no-write bucket is the 66 holders, and a card resting in `done` has no future pass that can ever write it.

So the delivery-proof conjunct applies only to a holder that can still deliver. Four conjuncts, ordered
fail-closed, and every one of them is a fact this pass can prove from the row and the holder alone:
  1. The release FACE is `complete` | `deleted` | `missing` — keyed on the face, never on a second lane read,
     because the face is already trait-resolved above. `reset` is a NEW wait, and `delivered` / `vacant` answer
     "did it deliver / is its lane vacant", not "can it ever deliver again", so both keep their own conjuncts.
  2. `phase` is one of `OVERLAP_DISCHARGE_PHASES` (see below) — `analyzing` is a live claim and
     `revalidation-pending` / `repair-required` are FN-375's drain, neither of which this pass may end.
  3. `hasConcreteDelivery` is TRUE. This is the only test for "does this wait name files at all", and it is what
     keeps RUFU-469's fail-closed case fail-closed: an episode whose only proof is a legacy AGGREGATE receipt
     carries delivery evidence with no predecessor identity, so it may be neither attributed nor fabricated, and
     discharging it would turn an absence of proof into proof of absence. That row stays withheld — the card's
     own Do-NOT list, and the reason an earlier landing of this arm (which cancelled exactly that shape) was
     reversed here.
  4. `retirementClaimed` is FALSE. RUFU-1132's retirement owns the concrete-and-settled case, and it is a
     different CAUSE — the wait was spent on a delivery, not killed by a holder that cannot deliver — so the two
     arms must never both write one row and must never share an audit population.
  5. No live work item, and no retained single OR workspace checkout (the exported checkout authority is the only
     test). Either one is a live claim over the files, and the pending row was never what protected them.

Conjunct 4 is why an unsettled delivery AND a settled delivery behind an undrained reviewer demand both land
here: the first is the measured 66 holders, the second is a `revalidate` receipt that no drain phase will ever
clear, and a `done` holder answers neither question in any future pass.

What this replaces in behaviour, stated because it looks like a loosening and is not: a terminal holder's
unsettled-but-concrete delivery no longer waits for the waiter's own ancestry probe. That probe
(`terminalBlockersWithoutEvidence` + the local-trunk check, RUFU-1079) is unchanged and still answers the
question for every holder that is NOT discharged — a `ready` row from this arm is a wait that ended, and a
discharged obligation is still reached by the pending-obligation read, because `ready` lives inside the
pending vocabulary and retains its snapshot as a forensic record; no later pass re-proves freshness for it
(RUFU-1193: the row keeps its claim so a retained briefing can still be acknowledged once).
*/
export type OverlapTerminalObligationDischarge = "ready";

/*
FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — the discharge phases, and why `revalidate` no longer blocks):
`observed` is the never-attempted shape (the 1442 measured rows with no `owner`). `freshness-pending` is what a
REFUSAL leaves behind — `persist(claims, "freshness-pending", …)` retains the claim's `owner`, which is why the
restarted cards carry a stale owner — so it is residue, not a claim. A LIVE claim is `analyzing`, and FN-375's
drain owns `revalidation-pending` / `repair-required`; those three keep their rows, revisions and owners however
terminal the holder.

Consequence to state plainly: `receipt.decision === "revalidate"` ALONE no longer blocks a discharge on these
two phases. It used to, because a standing revalidation demand looked like an unanswered question — but the
demand is answered by the drain phases, and a `revalidate` receipt on an `observed`/`freshness-pending` row
names a review that already happened, not one still owed. A holder in a real drain phase is excluded by the
phase pair itself, which is the narrower and honest guard.
*/
export type OverlapDischargePhase = "observed" | "freshness-pending";
export const OVERLAP_DISCHARGE_PHASES: readonly OverlapDischargePhase[] = ["observed", "freshness-pending"];

export function overlapTerminalObligationDischarge(input: {
  release: OverlapPredecessorRelease | undefined;
  blocker: Task | undefined;
  phase: string;
  hasLiveWorkItem: boolean;
  hasConcreteDelivery: boolean;
  /** True when RUFU-1132's retirement arm already claims this row (concrete, settled, no undrained revalidation). */
  retirementClaimed: boolean;
}): OverlapTerminalObligationDischarge | undefined {
  const { release, blocker, phase, hasLiveWorkItem, hasConcreteDelivery, retirementClaimed } = input;
  if (release !== "complete" && release !== "deleted" && release !== "missing") return undefined;
  if (!(OVERLAP_DISCHARGE_PHASES as readonly string[]).includes(phase)) return undefined;
  // The retirement arm owns the settled case; this arm exists only for the bucket nothing else can settle.
  if (retirementClaimed) return undefined;
  // An empty delivery set is never discharged: nothing names the files the wait was standing over.
  if (!hasConcreteDelivery) return undefined;
  if (hasLiveWorkItem) return undefined;
  // A readable holder keeping an unmerged checkout is a live claim over its files; the pending row was never what
  // protected them, so discharging here would drop the only guard that holds.
  if (blocker && taskHoldsUnmergedCheckout(blocker)) return undefined;
  return "ready";
}

/*
FNXC:OverlapWaitRelease 2026-12-02-01:53 (RUFU-1232 — an unclaimed observation gets one planning horizon, not forever):
1442 `observed` rows carried an empty `owner`: no execution ever claimed them, so no lane that releases on a
completion or a consumption has ever seen them either. The card that waits behind one is refused at acquisition
while the row that describes the refusal has nobody holding it — "a wait with no owner is the same as a missing
release owner", which is the standing rule this repo already applies to refusals.

The horizon is deliberately an announcement bound and NOT a release: cancelling an unowned observation because it
aged would let the waiter acquire over a holder that may still be live, which is the opposite of what the ledger
is for. What ages out is the silence — after one horizon the waiting card says out loud that it is held by an
observation nobody ever claimed, so a human or a planner resolves it instead of it becoming the board's oldest
unowned row (measured: 2026-09-12).
*/
export const UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS = 6 * 60 * 60 * 1000;

/*
FNXC:OverlapWaitAttribution 2026-12-02-04:05 (RUFU-1133):
A withheld overlap wait used to be one sentence with no conjunct in it. The executor's budget-exhaustion arm
repeats "File-scope overlap wait is still unsatisfied — in-place retry budget exhausted" and nothing else, and
`overlap-wait-graph-routing.test.ts` pins that sentence, so every pass of a held card re-publishes the same dead
end: an operator, a later lane, or the card itself cannot tell `the holder is still executing` from `the holder
finished but kept its checkout` from `the delivery evidence is unusable` from `the lane vocabulary could not be
resolved`. The measured board behind this card — 107 waiters behind a `done`, checkout-free, delivered holder,
none of them naming a reason — is what that blindness costs.

This function is the whole attribution: it answers WHICH conjunct of the release rule is unmet, from the same
authorities the release reads. It is a DERIVATION over `overlapPredecessorRelease` plus
`overlapDeliveryIsSettled` and adds NO second predicate — a second "is this delivered?" rule is exactly the
divergence RUFU-1038 removed, and a refusal whose reasoning disagrees with the door's reasoning is worse than no
refusal at all. Two consequences of deriving rather than re-implementing:

- An empty token list means the rule is SATISFIED. That is the sentence Step 3 must never write, and why the
  engine arm prints tokens only when the list is non-empty.
- `lane-vocabulary-unresolved` is load-bearing, not defensive: RUFU-882's guard makes an ABSENT bag refuse the
  lane faces, so a holder whose workflow cannot be read is held by absence-of-knowledge. Naming it is the only
  way a withheld release reads as an infrastructure question instead of a delivery question.

The vocabulary is closed by construction — the return type is a union of fixed tokens, so a path, a branch name,
or an error sentence cannot reach the History line or the audit row that consumes it.
*/

/** One unmet conjunct of the release rule, as a fixed token. No free text is representable. */
export type OverlapWaitUnmetConjunct =
  /** The predecessor rests in a WIP lane, which both the `delivered` and `vacant` faces refuse (RUFU-469/1043). */
  | "holder-lane:wip"
  /** The predecessor still holds a single or workspace checkout — the RUFU-330 claim this rule never vacates. */
  | "holder-checkout-retained"
  /** No concrete delivery snapshot exists for the predecessor yet. */
  | "delivery-unproven"
  /** A snapshot exists but its evidence is the fail-closed `unavailable` shape with no landed sha (RUFU-1038). */
  | "delivery-evidence-unavailable"
  /** The `vacant` face is the only one left and its own conjuncts are unmet: the holder's lane can still deliver, or its liveness is unprovable. */
  | "vacancy-unprovable"
  /** The caller resolved no lane bag, so RUFU-882's guard refused the lane faces before any conjunct was read. */
  | "lane-vocabulary-unresolved"
  /** Nothing above is unmet, yet the release rule still refused — the honest residual, never a guess. */
  | "release-refused-unclassified";

/**
 * Name the unmet conjuncts of the release rule for one standing wait.
 *
 * Read-only and side-effect free by contract: it is safe on a refusal path, which owns the card's only write
 * budget for its own disposition and must not become a second writer of the wait it reports on.
 *
 * @param episode  The standing durable wait, or `null` when only the task-level marker survives. A `null` is
 *                 evaluated against a synthetic episode observed NOW, which is the conservative direction: a
 *                 `blockerResetAt` or a post-observation Reset log line can then never be *invented*, so a
 *                 caller without the row can only ever report fewer satisfactions than the door would find.
 * @param blocker  The predecessor's live row, or `null`/`undefined` when it is gone. A gone holder releases on
 *                 the `missing` face, so the honest answer there is an empty list.
 * @param lanes    The same bag `overlapPredecessorRelease` was handed — `undefined` included, because that is
 *                 itself the answer at RUFU-882.
 * @param liveness The vacant-face inputs. Omitted means "cannot prove", never "not live".
 */
export function describeOverlapWaitUnmet(
  episode: Pick<TaskOverlapWait, "observedAt" | "observation"> | null,
  blocker: Task | null | undefined,
  lanes: OverlapReleaseLanes | undefined,
  liveness: OverlapReleaseLiveness = {},
): OverlapWaitUnmetConjunct[] {
  // Satisfied means satisfied: the release rule is the door, and its answer is the fact. Reporting an unmet
  // conjunct beside a satisfied rule would be the false attribution this function exists to avoid.
  const evaluated = episode ?? { observedAt: new Date().toISOString(), observation: {} };
  if (overlapPredecessorRelease(evaluated, blocker ?? undefined, lanes, liveness)) return [];

  /*
  RUFU-882's guard returns BEFORE any lane conjunct is read, so a caller without a bag has exactly one true
  answer and it is not a delivery question. Reporting the conjuncts the door never consulted would dress an
  infrastructure failure up as a delivery failure — the precise misreading this vocabulary exists to prevent.
  */
  if (!lanes) return ["lane-vocabulary-unresolved"];
  // Unreachable in practice (`overlapPredecessorRelease` answers `missing` for a gone holder, which returns
  // early above); it is the narrowing the reads below require, stated rather than assumed.
  if (!blocker) return ["release-refused-unclassified"];

  const unmet: OverlapWaitUnmetConjunct[] = [];
  if (lanes.wipColumns.has(blocker.column)) unmet.push("holder-lane:wip");
  if (taskHoldsUnmergedCheckout(blocker) || blocker.worktree) unmet.push("holder-checkout-retained");

  const observed = observedOverlapDeliveries(evaluated);
  const deliveries = observed.length ? observed : overlapDeliverySnapshots(blocker);
  const concrete = deliveries.filter(hasConcreteOverlapDelivery);
  if (concrete.length === 0) unmet.push("delivery-unproven");
  else if (concrete.some((delivery) => !overlapDeliveryIsSettled(delivery))) unmet.push("delivery-evidence-unavailable");

  /*
  The `vacant` face is the last way out, and it is deliberately narrow (RUFU-1043): a holder resting in a lane
  that can still deliver — a review lane with an unlanded branch is the normal case, RUFU-832 — keeps its
  waiters by design. So when both the delivery and the checkout conjuncts above are already clean and the wait
  is STILL owed, the reason is that face's own inputs, and naming them is what distinguishes "this card waits
  on real coming work" from "a lane could not be read". A caller that never passed liveness lands here too,
  which is honest: it cannot claim vacancy either.
  */
  if (!unmet.length && (liveness.holderLaneCannotDeliver !== true || liveness.hasLiveWorkItem !== false)) unmet.push("vacancy-unprovable");

  return unmet.length ? unmet : ["release-refused-unclassified"];
}
