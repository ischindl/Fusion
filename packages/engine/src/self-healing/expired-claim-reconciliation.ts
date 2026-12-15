/*
FNXC:WorkItemClaimLease 2026-11-26-09:31 (RUFU-1222):
The lane that answers an expired or absent work-item claim with a VERIFIED VERDICT.

WHY THIS SWEEP IS THE ONLY HONEST OWNER OF THIS FACT. `workflow_work_items` recorded WHO holds a claim
and UNTIL WHEN, and nothing read the second half. Measured 2026-11-25 18:58Z on a host whose fleet had
done zero moves in 30 minutes: 150 rows were `state='running'`; 119 of them carried a
`lease_expires_at` that had already passed (worst 70 days); the 4 claims held by live sessions carried no
expiry at all. Because every recovery lane asks a liveness question and refuses on any positive leg —
the auto-merge sweep (`Auto-merge sweep holding RUFU-981: live-session (graph owns the merge decision)`),
the review dispatch reap (`withheld reason=live-in-process-session`), FN-8492's orphaned-pending pass —
119 false claims smothered the 4 real ones and the whole board stopped moving.

THE RULE THAT MAKES THIS SAFE: an expired lease is a CANDIDATE, never a verdict. Expiry proves only that
nobody renewed, and a renewing holder is the same thing a live process does; it does not prove the work
is gone. So the lease selects WHO gets verified, and the verdict comes from reality — the leg on disk
(`inspectLaneLegLocal`, RUFU-425: "leg exists", "leg has a HEAD", and "leg is own toplevel" are three
different facts), the branch's delivery status against the trunk (`createUnmergedCommitProbe`, whose
tri-state `null` is never collapsed into a `0`), and the recorded workflow-step verdict. Verification
never reads the same table it is deciding, which is what would make this loop circular.

FOUR OUTCOMES AND NO FIFTH (the fifth — silence — is the defect being removed):
1. PROVEN NOTHING LEFT BEHIND (`delivery-contained`, `gate-verdict-recorded`, `lane-leg-clean`) → the
   claim is retired by CAS on the exact lease that was verified. The row leaves `running`, so every
   lane that was refusing on it stops refusing, and the proof that closed it is in `last_error`.
2. UNDELIVERED WORK PROVEN TO EXIST (`unmerged-branch-work`) → the claim is retired the same way and
   the row becomes `failed`, which is what makes it REACHABLE: `execution-rearm` (RUFU-308),
   `merge-rearm` (RUFU-834) and the review re-seed seams each consume a `failed` work-item row and refuse
   a `running` one. Retiring is therefore the hand-off, and no lane state is invented here.
3. NOT PROVABLE (`proof-unavailable`) → a NAMED park through the shared FN-209 external-block vehicle
   plus one Mailbox notice per card per window. An operator is told, in the sentence, what could not be
   measured and which door clears it.
4. THE CARD IS GONE (`card-absent`, RUFU-691) → retired with the same CAS before any git or leg probe, and
   before the proof budget is spent measuring a card no board read can show.

FNXC:WorkItemClaimProofBudget 2026-12-03-01:01 (RUFU-691):
Why a fourth path had to exist, measured rather than argued. Outcomes 1, 2 and 4 are the only ones that
remove the row from the NEXT pass's scan; the cheap candidate gate used to `continue` past a deleted card
and removed nothing either. `examined` below is a `slice` of a list ordered by the claim's own
`created_at`, so a candidate that neither retires nor gets fenced is re-selected ahead of everything
younger, every pass, forever. Measured read-only on the production board at 2026-12-02T21:2xZ: 41
lease-lapsed `task` claims existed, the budget is 10 per pass, and the 12 oldest were claims of
SOFT-DELETED cards (oldest created 2026-09-16). They consumed the whole budget on every pass and the other
29 cards were `deferred` permanently — among them RUFU-1015 at rank 27, whose dead `browser-verification`
claim made `merge-rearm` refuse it with `stale-claim` 73 times in six hours while naming THIS sweep as
the owner. A budget whose head never drains is not a bound, it is a queue-jumper.

The distinction that makes the retire safe, and why `userPaused` is NOT part of it: a tombstone has no
owner and no future state, so nothing but this retire can ever end it, while a paused card's claim has a
named exit (the operator's Retry) and must not be dispositioned behind a human hold. The absent CARD is
positive evidence read off the row this sweep already loaded; it is not the absence-of-evidence that
`proof-unavailable` refuses to close on.

FORBIDDEN BY CONSTRUCTION, and where each prohibition lives:
- No pid reasoning. Nothing in this file reads a process id (pid reuse would be a false death).
- No closing on absence of evidence. `unknown`, `null`, `unmeasurable`, and `borrowed-toplevel` all
  route to the park, never to the close — RUFU-476's `unknown` is never `absent`.
- No re-dispatch of delivered work. `delivery-contained` closes; it never queues.
- No column move, no status rewrite except the park's own mirrors, no verdict fabrication.

FNXC:WorkItemClaimProofBudget 2026-11-30-23:38 (RUFU-1256):
TWO COST BOUNDS live here, because this sweep now runs on its own 5-minute cadence instead of the hourly
git-churn flag, and a tighter trigger over a per-candidate git cost is how RUFU-076's storm is rebuilt:
(1) at most `EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS` candidates are examined per pass, the rest reported as
`deferred`; (2) a claim whose card already carries this sweep's own fence is answered BEFORE proof is
gathered, so a permanently-unprovable claim costs zero git and its audit row is re-asserted on a window.
Neither bound changes a verdict: they decide only how much of the backlog one pass looks at.
*/
/*
FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
THE INVARIANT THIS SWEEP NOW CARRIES: an expired lease on a planning-lane claim (owner `triage:` or the
planning-continuation-dispatch prefix) is a CANDIDATE, and before any verdict the planner-log freshness leg
decides PROTECT / DECIDE / WITHHOLD on evidence the row itself cannot carry:
- a triage-lane agent-log row inside the shared 40-minute floor (PLANNER_LOG_SILENCE_FLOOR_MS, co-owned with
  RUFU-470's abandoned-planning clock) -> PROTECT: `live-planner-log`, zero probes, zero writes. The planner
  is producing work right now; the sweep never cancels visibly live work.
- the log silent past the floor -> DECIDE: the existing evidence/verdict flow runs unchanged, so a dead
  holder is still reclaimed (RUFU-1222's population never regresses; the leg grants no immunity).
- the reader refuses (`undefined`: unwired, absent method, throwing read, empty log, unparseable newest row)
  -> WITHHOLD: `candidate-gate`, nothing closed. Unprovable is never a closed claim (RUFU-476).
`state=running` is NEVER liveness: every answer is an evidence-based timestamp, never the row state. The
motivating measurement (RUFU-1154, 2026-12-03): a live planner with a 14-second-old agent-log row sat on a
claim whose last renewal write was 2h07m earlier, because the renewal failure was a host condition inside
this process (owned by RUFU-1099/RUFU-1324) and the sweep is the only layer that outlives the planner.
*/
import {
  buildTaskExternalBlockPatch,
  isTerminalStepResult,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  DASHBOARD_USER_ID,
  type Message,
  type MessageCreateInput,
  type Task,
  type WorkflowStepResult,
  type WorkflowWorkItem,
} from "@fusion/core";
import {
  EXPIRED_CLAIM_SWEEP_NAME,
  PLANNER_LOG_SILENCE_FLOOR_MS,
  WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
  WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
  classifyWorkItemClaimLiveness,
  workItemClaimRetirementError,
  type WorkItemClaimLiveness,
} from "../workflows/claim-liveness.js";
/*
FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325): the dispatch-owner prefix is CONSUMED from its
exported constant, never re-spelled (RUFU-466 identical-literal rule): the discriminator that decides which
claim owners are planning-lane claims must agree with the writer that authors those owners.
*/
import { PLANNING_CONTINUATION_DISPATCH_LEASE_OWNER_PREFIX } from "../agents/planning-execution-liveness.js";
import { inspectLaneLegLocal, type LaneLegLocalState } from "../worktree/lane-legs.js";
import { createUnmergedCommitProbe } from "../notification/vanished-task-detection.js";
import { deliverMailboxMessageOnce } from "../notification/mailbox-delivery.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";

/*
FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): the name now lives in the leaf both lanes import
(`workflows/claim-liveness.ts`) and is re-exported here so every existing importer keeps resolving it. The merge
re-arm lane states this SAME literal when it names the lane it hands the card to; two copies of an owner's name
is how a hand-off becomes unreadable, and an unreadable hand-off is an ownerless card.
*/
export { EXPIRED_CLAIM_SWEEP_NAME };

/** The park's canonical code. Exported because the matcher that reads the fence back and the writer
 * that authors it must consume ONE literal (AGENTS.md' refusal-ownership rule). */
export const WORK_ITEM_CLAIM_PROOF_UNAVAILABLE = "WORK_ITEM_CLAIM_PROOF_UNAVAILABLE";

/** The bounded candidate page. Matches the reviewer-run sweep's bound; the scan is index-backed
 * (`idx_workflow_work_items_leaseExpiresAt`). */
export const EXPIRED_CLAIM_SCAN_LIMIT = 200;

/*
FNXC:ExpiredClaimScanRotation 2026-12-04-03:35 (RUFU-1298):
The proof budget bounds how many candidates a pass may look at; it never bounded how LONG it may look, so a
pass that hit a slow candidate kept the maintenance batch for its whole 90 s wall bound. Measured on this
board: `reconcile-expired-work-item-claims=90355ms*` on RunFusion against `469ms`–`2737ms` on every smaller
project, with 51 lapsed candidates standing (45 of them carrying no expiry at all) and a per-pass budget of
10. Nine seconds of git evidence per candidate is the cost; 51 candidates x 9 s is why the step is pinned.

So the sweep gets its own bound, placed where RUFU-1311's measurement proved it must be: strictly INSIDE the
bound that aborts the step from outside. Equal values make the internal bound dead code. 60 s leaves the rest
of the 90 s for the batch's own bookkeeping and for the next step's turn.
*/
export const EXPIRED_CLAIM_SCAN_WALL_BOUND_MS = 60_000;

/*
FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): one candidate's proof is the unit that must be bounded.

The scan bound alone could not save the pass, because the expensive half of a candidate is a chain: `inspectLaneLegLocal`
(up to three git reads at `LANE_LEG_GIT_TIMEOUT_MS`) and then the delivery probe. Measured on this board, a single
leg probe on an unmaterialised workspace lane was the slowest thing in the sweep, and 49 hand-backs of
`reconcile-expired-work-item-claims` on the batch's 90 s fuse in six hours is what a missing per-candidate bound
looks like from the outside. 15 s is under three such git timeouts, so the bound is what the pass can actually
promise, not what it hopes.

The bound EXPIRES the candidate; it does not fence it. `WORK_ITEM_CLAIM_PROOF_UNAVAILABLE` means "git could not
be asked", and a card whose only defect is that our pass ran out of room must not wear that fence — the card
cannot repair our budget.
*/
export const EXPIRED_CLAIM_CANDIDATE_BOUND_MS = 15_000;

/** How many claim ids one pass report names. Bounded so a report line cannot grow with the backlog. */
export const EXPIRED_CLAIM_EXAMINED_IDS_REPORT_CAP = 10;

/*
FNXC:WorkItemClaimProofBudget 2026-11-30-23:38 (RUFU-1256):
The per-pass bound on the EXPENSIVE half of a pass, required by the cadence this sweep just gained. The scan
is one indexed query; `gatherClaimEvidence` is the only git-spawning site and costs up to four subprocesses
per candidate (containment, cherry, and patch-id tiers plus the leg probe). Measured on the deployed host
2026-11-29: the one pass that survived an entire maintenance cycle reported `candidates=45 retired=16` and
tripped seven step-watchdog warnings before finishing — 440 s to 500 s of git inside one batch-1 step.

The number is arithmetic, not taste:
- worst-case SUSTAINED load is 10 x (60 / 5) = 120 candidate-proofs per hour, strictly below the 200-candidate
  page the hourly churn gate could already spend in a single pass, so tightening the cadence cannot become
  the RUFU-076 git storm;
- the measured backlog (37 lease-expired `plan` claims) drains in ceil(37 / 10) = 4 passes, about 20 minutes
  at the new cadence, which is the same order as the 20-minute lapse point that made them candidates;
- steady state costs ZERO proofs, because the scan returns no rows on a healthy board and the budget only
  applies when it does.

`EXPIRED_CLAIM_SCAN_LIMIT` stays 200 and stays the SCAN bound: the page is cheap and reporting the true
backlog is what the log line and `deferred` are for.
*/
export const EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS = 10;

/**
 * The closed proof vocabulary that may decide a claim. `proof-unavailable` is not a proof of anything
 * except that measurement failed, which is why it parks rather than closes.
 */
export const CLAIM_VERDICT_PROOFS = [
  "delivery-contained",
  "gate-verdict-recorded",
  "lane-leg-clean",
  "unmerged-branch-work",
  "proof-unavailable",
  /*
  FNXC:WorkItemClaimProofBudget 2026-12-03-01:01 (RUFU-691): authored ONLY by the tombstone branch below,
  never by `decideClaimVerdict` — that pure decision requires measured evidence, and a claim whose card is
  gone has no card to measure. It is in this vocabulary rather than a parallel one because `last_error`
  carries one prefix (`claim-reconciled:`) and an operator reading a retired row must see one grammar.
  */
  "card-absent",
] as const;

export type ClaimVerdictProof = (typeof CLAIM_VERDICT_PROOFS)[number];

/** The closed disposition vocabulary. `live-session` and `already-settled` write nothing. */
export const CLAIM_RESOLUTION_OUTCOMES = [
  "retired-clean",
  "retired-requeued",
  "parked",
  "already-parked",
  "live-session",
  "lease-renewed",
  "already-settled",
  "candidate-gate",
  "measurement-failed",
  // RUFU-691: retired because its card is deleted/absent. Counts as `resolved`; writes no History line, because
  // a soft-deleted row refuses the write and a vanished row has no card to read it.
  "retired-tombstone",
  /*
  FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): the candidate was entered, its card and claim were
  read, and its PROOF was abandoned because it did not settle inside `EXPIRED_CLAIM_CANDIDATE_BOUND_MS`. It is
  not `parked` and not a proof-unavailable fence: those say git could not be asked, and here git WAS asked and
  answered too slowly for THIS pass. Naming it separately is what keeps our own budget from being recorded as an
  evidence failure — a fence authored against a card whose only defect is a slow probe is a false claim on the
  card, and the card cannot repair it.
  */
  "candidate-unpaid",
  /*
  FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325): the planning-lane freshness leg read the holder's
  planner agent-log and found activity inside the shared silence floor, so the claim's holder is PROVABLY
  still working and this pass writes nothing. Same discipline as `live-session` and `already-settled`: it is an
  answer that declines to act, never a disposition of the row.
  */
  "live-planner-log",
] as const;

export type ClaimResolutionOutcome = (typeof CLAIM_RESOLUTION_OUTCOMES)[number];

/** Facts gathered by measurement, each tri-state where the underlying read is tri-state. */
export interface ClaimEvidence {
  /** The claim's own node has a recorded, TERMINAL workflow-step result. `null` = no result at all. */
  gateVerdictTerminal: boolean | null;
  /**
   * The recorded leg's local state, or `null` when the card names no leg to read. `own-checkout` is the
   * only state at which any git fact taken at that path belongs to this card.
   */
  legState: LaneLegLocalState | null;
  /**
   * `0` = the branch is PROVABLY delivered (containment, patch-equivalence, or net-delta match).
   * `>0` = commits proven not delivered. `null` = a read that the verdict needed could not run — which
   * covers BOTH a deleted branch ref and a git that would not answer, and is never collapsed into `0`.
   */
  unmergedCommitCount: number | null;
  /** Whether the card named a branch at all (`false` = there was nothing to measure, not a failed read). */
  branchNamed: boolean;
}

export interface ClaimVerdict {
  action: "retire" | "park";
  proof: ClaimVerdictProof;
}

/**
 * The pure decision. Exported so every branch is pinned by a test without a store, a git subprocess, or
 * a clock — the same discipline `merge-rearm-candidate.ts` and `stranded-continuation-reclaim.ts` state
 * for their own candidacy resolvers.
 *
 * Order is the contract, and it runs strongest-proof-first with the UNDELIVERED verdict ahead of any
 * close: work proven to exist is more consequential than work proven absent, so a card carrying both an
 * approved gate verdict AND unmerged commits is re-driven, not closed. The `unknown` shapes (`legState`
 * `unmeasurable`/`borrowed-toplevel`/`empty-directory`/`missing-directory`, `unmergedCommitCount` null)
 * all fall through to the park, because a verdict taken at the wrong repository is the RUFU-425 false
 * green this family was built to refuse.
 */
export function decideClaimVerdict(evidence: ClaimEvidence): ClaimVerdict {
  if (evidence.unmergedCommitCount !== null && evidence.unmergedCommitCount > 0) {
    return { action: "retire", proof: "unmerged-branch-work" };
  }
  if (evidence.unmergedCommitCount === 0) {
    return { action: "retire", proof: "delivery-contained" };
  }
  if (evidence.gateVerdictTerminal === true) {
    return { action: "retire", proof: "gate-verdict-recorded" };
  }
  /*
  The only shape in which an UNMEASURABLE branch read may close: the card never named a branch to measure
  and its recorded leg holds nothing at all, so there is no repository state in which work could have been
  left. This is the claim that died before any work existed — not a deleted branch. `branchNamed` is what
  keeps the two apart, and it is the reason `createUnmergedCommitProbe`'s `null` is never read as zero: a
  branch that was deleted and a branch whose read failed answer identically through that probe, and closing
  on the second shape is the laundering RUFU-476 names.
  */
  if (!evidence.branchNamed
    && (evidence.legState === "missing-directory" || evidence.legState === "empty-directory" || evidence.legState === null)) {
    return { action: "retire", proof: "lane-leg-clean" };
  }
  return { action: "park", proof: "proof-unavailable" };
}

/*
FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
WHICH claims the freshness leg speaks for: the planning lane's own owners. Triage holds its planning claim as
`triage:<card>:<runId>`, and the planning-continuation dispatch inherits/installs as
`planning-continuation-dispatch:<item>:<attempt>` — the prefix is consumed from its exported constant so the
discriminator and the writer cannot drift. Every other owner (executor, heartbeat, null) is NOT a planning-lane
claim and its flow is byte-identical to before this leg: the freshness leg never consults a reader for it.
*/
export function isPlanningLaneClaimOwner(leaseOwner: string | null | undefined): boolean {
  return leaseOwner?.startsWith("triage:") === true
    || leaseOwner?.startsWith(PLANNING_CONTINUATION_DISPATCH_LEASE_OWNER_PREFIX) === true;
}

/** The freshness leg's three-way answer. Tri-state by contract: `unprovable` is an answer that refuses.
 *
 * FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325): exported alongside `decideClaimVerdict` so the
 * tri-state is unit-testable without a store (the file's existing discipline). `fresh` = the planner is
 * producing work right now, so the sweep withholds; `silent` = the log is quiet past the shared floor, so the
 * existing evidence/verdict flow runs unchanged and a dead holder is still reclaimed (RUFU-1222); `unprovable`
 * = the reader refused, so no closed claim is ever made on unprovable evidence (RUFU-476: absence of evidence
 * is never proof — the withheld direction costs waits, not work).
 */
export function decidePlannerLogLeg(
  answer: number | undefined,
  nowMs: number,
  silenceFloorMs: number,
): "fresh" | "silent" | "unprovable" {
  if (answer === undefined || !Number.isFinite(answer)) return "unprovable";
  return nowMs - answer <= silenceFloorMs ? "fresh" : "silent";
}

/** Store surface the sweep needs, kept narrow so a test can fake exactly these. */
export interface ExpiredClaimStore {
  getSettings(): Promise<{ globalPause?: boolean; enginePaused?: boolean } | undefined>;
  getTask(taskId: string): Promise<Task | null>;
  getWorkflowWorkItem?(id: string): Promise<WorkflowWorkItem | null>;
  listLapsedWorkItemClaims?(filter: {
    now?: string;
    graceMs?: number;
    unattributedFloorMs?: number;
    kinds?: readonly string[];
    limit?: number;
  }): Promise<WorkflowWorkItem[]>;
  retireLapsedWorkItemClaim?(input: {
    itemId: string;
    expectedLeaseOwner: string | null;
    expectedLeaseExpiresAt: string | null;
    lastError: string;
    at?: string;
  }): Promise<WorkflowWorkItem | null>;
  updateTask(taskId: string, patch: Partial<Task>): Promise<unknown>;
  logEntry(taskId: string, summary: string, detail?: string): Promise<unknown>;
  /** The bounded run-audit sink seam reads; absent means telemetry is dropped, never that the pass fails. */
  recordRunAuditEvent?(input: unknown): unknown;
}

export interface ExpiredClaimMailbox {
  sendMessageOnce?(input: MessageCreateInput, idempotencyKey: string): Promise<{ message: Message; inserted: boolean }>;
}

export interface ReconcileExpiredClaimsDeps {
  store: ExpiredClaimStore;
  /** Repository root the branch-delivery probe runs in (the project's main checkout). */
  rootDir: string;
  /** Trunk the delivery probe compares against. Defaults to `main`. */
  baseBranch?: string;
  /** In-process liveness (registry paths for the task, `executingTaskLock`, `isTaskActive`). */
  isTaskExecutionLive: (taskId: string) => boolean;
  messageStore?: ExpiredClaimMailbox | null;
  /**
   * Process-local signature memo for the windowed `already-parked` audit re-assert. Injected only so a test
   * can prove the window; production passes nothing and shares one Map (this module is the sole writer).
   */
  alreadyParkedMemo?: Map<string, number>;
  /** Injectable seams for tests; both default to the repo's own proofs. */
  inspectLeg?: (path: string) => Promise<LaneLegLocalState>;
  probeUnmerged?: (branchRef: string) => Promise<number | null>;
  now?: () => number;
  /**
   * FNXC:ExpiredClaimScanRotation 2026-12-04-03:35 (RUFU-1298): where the PREVIOUS pass stopped, in candidates.
   * The examined window is taken from this offset (wrapping), so a candidate the budget passed over is not
   * re-passed forever by a head that keeps returning. Without rotation, `budget=10` over 51 candidates means
   * the 11th candidate is never examined by any pass while the first 10 stay lapsed — which is what a fixed
   * `slice(0, budget)` on a `created_at`-ordered scan guarantees.
   */
  scanOffset?: number;
  /** Wall bound for one pass's candidate loop; production reads `EXPIRED_CLAIM_SCAN_WALL_BOUND_MS`. */
  scanWallBoundMs?: number;
  /*
  FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): the caller's pass start, captured BEFORE its own
  pre-scan reads. Without it the sweep's clock starts after `getSettings()` and `resolveIntegrationBranch()`
  have already run, so the budget reads a shorter elapsed time than the batch experienced — and the batch
  killed the pass for work the sweep was never told to price. Production passes this; absent, the sweep keeps
  its own start (tests, and any caller with no pre-scan work).
  */
  passStartedAtMs?: number;
  /** Wall bound for ONE candidate's proof; production reads `EXPIRED_CLAIM_CANDIDATE_BOUND_MS`. */
  candidateBoundMs?: number;
  /*
  FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
  Newest triage-lane agent-log activity timestamp for the card, or `undefined` when the question cannot be
  answered (reader absent, store method absent, throwing read, empty log, unparseable newest row). The answer
  is an EVIDENCE-BASED timestamp, never the row state: `state=running` is not liveness. Production wires this
  to the SAME reader the RUFU-470 abandoned-planning sweep consumes (`getPlanningSessionLastActivityAt`, the
  `createAgentLogLaneActivityReader(store, "triage")` seam), so one reader and one lane-attribution rule answer
  both clocks. An absent dep makes every planning-lane answer unprovable, which withholds via `candidate-gate`
  — the fail-open-to-occupied direction: withholding costs waits, retiring costs in-flight work.
  */
  plannerLogFreshness?: (taskId: string) => Promise<number | undefined>;
  /** Silence floor the freshness leg measures against; defaults to the shared `PLANNER_LOG_SILENCE_FLOOR_MS`. */
  plannerLogSilenceFloorMs?: number;
  /*
  Race one candidate's proof against the candidate bound. Injectable so the test asserts the refusal without a
  timer: production resolves `settled: false` when the bound expires first, and a test resolves it directly.
  */
  raceCandidateProof?: <T>(proof: Promise<T>) => Promise<{ settled: true; value: T } | { settled: false }>;
  log?: { info?: (line: string) => void; warn?: (line: string) => void };
}

export interface ExpiredClaimSweepResult {
  candidates: number;
  resolved: number;
  parked: number;
  /**
   * Candidates the scan found but this pass did not examine, because they sat past
   * `EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS`. Log/disk truth for the operator only: it is deliberately NOT an
   * audit key or enum — the per-claim row already answers "what happened to this claim", and a backlog
   * count would put a variable number into the notice signature that exists to stay stable.
   */
  deferred: number;
  outcomes: ClaimResolutionOutcome[];
  /**
  Claim ids this pass ENTERED, capped at `EXPIRED_CLAIM_EXAMINED_IDS_REPORT_CAP`. The operator's question on a
  pass that reports `deferred` is "did the head of the queue move at all", and an id list answers it while a
  count alone cannot.
  */
  examinedClaimIds?: string[];
  /** Candidate offset the next pass should start from (rotates only by what THIS pass examined). */
  nextScanOffset?: number;
  /** True when the pass stopped on its own wall bound rather than on an empty window. */
  stoppedAtScanBound?: boolean;
}

/** The per-UTC-window notice bucket, imported rather than copied so the row and the notice share one clock. */
function noticeBucket(nowMs: number): string {
  return String(Math.floor(nowMs / WEDGE_RENOTIFY_COOLDOWN_MS));
}

/*
FNXC:WorkItemClaimProofBudget 2026-11-30-23:38 (RUFU-1256):
Why a standing fence needs a WINDOW and not a pass. `already-parked` is not a decision — the decision was made
the first time this claim proved unprovable, and the fence (the card's `externalBlock`) is the durable record
of it. Re-emitting that row on every pass therefore reports a fact that has not changed. At the pre-RUFU-1256
cadence it was invisible; at the new 5-minute cadence, the measured residual of 12 standing fences would write
12 x 12 = 144 rows an hour, which is exactly the RUFU-393 audit-storm shape (a bound whose cadence is the tick
rather than the window). So the row is re-asserted at most once per `WEDGE_RENOTIFY_COOLDOWN_MS` per claim: the
standing fence stays visible in the audit store without one row per pass.

Prune-then-check mirrors `claimSweepFailureEpisode` in `sweep-failure-audit.ts` and shares its honest bound:
the Map is in-process, so a restart inside a window may write one extra row per standing fence — startup
recovery runs a pass anyway, so that row is a true report of a real pass.
*/
const alreadyParkedAuditMemo = new Map<string, number>();

/** True when this claim's `already-parked` re-assert has not been written yet in this window. */
function shouldReassertAlreadyParked(
  claimId: string,
  nowMs: number,
  memo: Map<string, number> = alreadyParkedAuditMemo,
): boolean {
  const key = `${EXPIRED_CLAIM_SWEEP_NAME}:already-parked:${claimId}:${noticeBucket(nowMs)}`;
  for (const [pruneKey, stamp] of memo) {
    if (!Number.isFinite(stamp) || stamp > nowMs || nowMs - stamp >= WEDGE_RENOTIFY_COOLDOWN_MS) {
      memo.delete(pruneKey);
    }
  }
  if (memo.has(key)) return false;
  memo.set(key, nowMs);
  return true;
}

/**
 * One pass over the lapsed claims. Returns counts; writes at most one mutation per claim, under the
 * store's own compare-and-set.
 */
export async function reconcileExpiredWorkItemClaims(
  deps: ReconcileExpiredClaimsDeps,
): Promise<ExpiredClaimSweepResult> {
  const nowMs = deps.now?.() ?? Date.now();
  const now = new Date(nowMs).toISOString();
  const outcomes: ClaimResolutionOutcome[] = [];
  const empty: ExpiredClaimSweepResult = { candidates: 0, resolved: 0, parked: 0, deferred: 0, outcomes };

  const settings = await deps.store.getSettings().catch(() => undefined);
  if (settings?.globalPause || settings?.enginePaused) return empty;

  if (typeof deps.store.listLapsedWorkItemClaims !== "function") {
    // A store without the seam cannot be verified against; report nothing rather than guess.
    return empty;
  }

  let claims: WorkflowWorkItem[] = [];
  try {
    claims = await deps.store.listLapsedWorkItemClaims({
      now,
      graceMs: WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
      // A claim that never carried an expiry is only a candidate once its OWN row clock is old; the
      // scan reads `updated_at`, so the floor is the same constant the classifier uses.
      unattributedFloorMs: WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
      kinds: ["task"],
      limit: EXPIRED_CLAIM_SCAN_LIMIT,
    });
  } catch (error) {
    deps.log?.warn?.(
      `${EXPIRED_CLAIM_SWEEP_NAME}: candidate scan failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return empty;
  }

  if (claims.length === 0) return empty;

  /*
  FNXC:WorkItemClaimProofBudget 2026-11-30-23:38 (RUFU-1256):
  The budget is applied to the scanned list BEFORE the loop, so one pass can never call `gatherClaimEvidence`
  more than `EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS` times — applying it inside the loop would bound the git calls
  only after the cheap guards had already been paid for, and bounding the loop is what keeps a 5-minute cadence
  from being 12 git storms an hour. The bound is deliberately conservative: a candidate released by a cheap
  guard (deleted card, live session, renewed lease, standing fence) still occupies a slot, because the slots
  bound the whole per-candidate pass, not just its git half. `candidates` stays the true scanned count so the
  log line names the backlog the pass chose not to look at.
  */
  /*
  FNXC:ExpiredClaimScanRotation 2026-12-04-03:35 (RUFU-1298): rotate the examined window by the cursor the
  previous pass left, so the budget moves THROUGH the backlog instead of re-reading its head. Wrapping keeps
  the window the same size; the offset advances by candidates actually examined, never by the window size, so
  a pass that stops early resumes where it truly stopped.
  */
  const rotation = claims.length > 0 ? Math.max(0, deps.scanOffset ?? 0) % claims.length : 0;
  const window = [...claims.slice(rotation), ...claims.slice(0, rotation)]
    .slice(0, EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
  let processed = 0;
  let stoppedAtScanBound = false;

  /*
  FNXC:WorkItemClaimProofBudget 2026-12-03-01:01 (RUFU-691):
  A slot is spent on candidates THIS pass could act on, not on candidates that can never be acted on. The
  sentence this replaces claimed a cheap-guard release "still occupies a slot" as if that were free: it is
  free for a live session or a renewed lease, which leave the scan on their own, and it is permanent for a
  deleted card, which returns to the head of a `created_at`-ordered scan on every pass. Retiring a tombstone
  inside the budget is therefore the cheaper design, and the retire costs zero git — no leg probe, no
  delivery tiers — because the card whose work would be measured does not exist.
  */

  const probe = deps.probeUnmerged ?? createUnmergedCommitProbe(deps.rootDir, deps.baseBranch ?? "main");
  const inspectLeg = deps.inspectLeg ?? inspectLaneLegLocal;

  const scanStartedAtMs = deps.passStartedAtMs ?? nowMs;
  const scanBoundMs = deps.scanWallBoundMs ?? EXPIRED_CLAIM_SCAN_WALL_BOUND_MS;
  const candidateBoundMs = deps.candidateBoundMs ?? EXPIRED_CLAIM_CANDIDATE_BOUND_MS;
  const examinedClaimIds: string[] = [];
  /*
  A candidate's WORST case is what the next-candidate check prices, not its average. An average-priced gate
  admits a candidate that then overruns and the batch fuse kills the pass — the exact failure this card removes
  — while a worst-case gate costs the pass at most one unused window per pass and provably returns inside the
  fuse.
  */
  for (const claim of window) {
    /*
    Checked before the expensive half of a candidate, never after it: stopping mid-evidence would pay the git
    probe and write nothing.

    FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): the `processed > 0` exemption is GONE. It made the
    FIRST candidate of every pass unbounded, so a pass whose pre-scan reads had already spent the bound still
    entered a 3-git-read leg probe plus a delivery scan, and the batch then killed a pass whose cost had already
    been incurred. The first candidate is where the overrun actually happened, so it is the one that most needs
    the gate.
    */
    const spentMs = (deps.now?.() ?? Date.now()) - scanStartedAtMs;
    if (spentMs + candidateBoundMs > scanBoundMs) {
      stoppedAtScanBound = true;
      break;
    }
    processed += 1;
    if (examinedClaimIds.length < EXPIRED_CLAIM_EXAMINED_IDS_REPORT_CAP) examinedClaimIds.push(claim.id);
    const task = await deps.store.getTask(claim.taskId).catch(() => null);
    /*
    FNXC:WorkItemClaimProofBudget 2026-12-03-01:01 (RUFU-691):
    The card is gone, so the claim is retired rather than skipped. `getTask` returning nothing and a row
    carrying `deletedAt` are the same disposition for the same reason the sibling sweep's classifier
    answers `task-missing` with a retire: nothing owns this claim and no future pass can produce evidence
    about a card that no board read shows. `retireLapsedWorkItemClaim` is the SAME compare-and-set the
    evidence-backed retire uses, so a holder that somehow renewed between the scan and here wins the race
    and this pass writes nothing. An operator pause is NOT folded in — that claim has a named human exit.
    */
    if (!task || task.deletedAt) {
      if (typeof deps.store.retireLapsedWorkItemClaim !== "function") {
        outcomes.push("candidate-gate");
        continue;
      }
      let retiredTombstone: WorkflowWorkItem | null = null;
      try {
        retiredTombstone = await deps.store.retireLapsedWorkItemClaim({
          itemId: claim.id,
          expectedLeaseOwner: claim.leaseOwner,
          expectedLeaseExpiresAt: claim.leaseExpiresAt,
          lastError: workItemClaimRetirementError("card-absent"),
          at: now,
        });
      } catch (error) {
        deps.log?.warn?.(
          `${EXPIRED_CLAIM_SWEEP_NAME}: retiring tombstone claim ${claim.id} failed:`
          + ` ${error instanceof Error ? error.message : String(error)}`,
        );
        outcomes.push("measurement-failed");
        continue;
      }
      if (!retiredTombstone) {
        outcomes.push("already-settled");
        continue;
      }
      outcomes.push("retired-tombstone");
      /*
      One run-audit row and NO card History line: a soft-deleted row refuses `updateTask`/`logEntry` and a
      vanished row has no card an operator reads, so narrating here would either throw or write to a
      tombstone. The audit row is the durable trace, and the `card-absent` proof names why no History exists.
      */
      await emitClaimAudit(
        deps, claim.taskId, claim, claim.leaseExpiresAt ? "lapsed" : "unattributed",
        "card-absent", "retired-tombstone", nowMs,
      );
      continue;
    }
    if (task.userPaused === true) {
      outcomes.push("candidate-gate");
      continue;
    }

    /*
    Two liveness legs, in this order, and each protects a different thing:
    - the IN-PROCESS leg is the strongest fact available about a claim this very process is running, and
      it is why a legitimately long session (a 90-minute planner, a reviewer on a large diff) is never
      resolved even if its renewal loop hiccuped;
    - the DURABLE leg re-reads the lease, because between the candidate scan and this line the holder may
      simply have renewed. A sweep that acts on a stale read of a live claim is worse than no sweep.
    */
    if (deps.isTaskExecutionLive(task.id)) {
      outcomes.push("live-session");
      continue;
    }
    const liveness = classifyWorkItemClaimLiveness(
      {
        state: (await rereadClaimState(deps, claim)) ?? claim.state,
        leaseOwner: claim.leaseOwner,
        leaseExpiresAt: claim.leaseExpiresAt,
        updatedAt: claim.updatedAt,
      },
      { now: nowMs },
    );
    if (liveness === "live") {
      outcomes.push("lease-renewed");
      continue;
    }

    /*
    FNXC:WorkItemClaimProofBudget 2026-11-30-23:38 (RUFU-1256):
    A claim whose card ALREADY carries this sweep's own fence is answered here, before `gatherClaimEvidence`
    runs, because the fence is the durable record that proof could not be produced. Re-running the leg probe and
    the delivery tiers would spend git to re-derive a verdict an operator has not yet acted on, and at the new
    cadence it would do so twelve times an hour per standing fence. Zero probes, zero writes, and the
    disposition stays `already-parked`: a fence is never a retirement, and this branch must not touch the
    work-item row (see the acceptance note on `parkUnprovableClaim`). The audit re-assert is windowed so the
    fence stays visible in the store without one row per pass.

    FNXC:WorkItemClaimProofBudget 2026-12-01-01:18 (RUFU-1256):
    Stating the disposition this branch CHOOSES, so its cost is on the record rather than implied: the fence is
    terminal until an operator Retry on the parked card clears `externalBlock`, and only after that does
    `gatherClaimEvidence` run again — a claim that later becomes provable (its branch is delivered by another
    card, a gate verdict is recorded, its leg is materialised) is NOT retired automatically. Before this branch
    every pass re-proved a fenced claim, so such a claim could self-retire; that automatic path is deliberately
    traded away here, because keeping it would mean paying git every 5 minutes for the rare re-proof while
    re-deciding a park a human has not yet answered. The residual cost is one planning slot per standing fence
    until Retry, which is the same terminal-until-human contract RUFU-648 gives every operator-closure park.
    */
    if (task.externalBlock?.code === WORK_ITEM_CLAIM_PROOF_UNAVAILABLE) {
      outcomes.push("already-parked");
      if (shouldReassertAlreadyParked(claim.id, nowMs, deps.alreadyParkedMemo)) {
        await emitClaimAudit(deps, task.id, claim, liveness, "proof-unavailable", "already-parked", nowMs);
      }
      continue;
    }

    /*
    FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
    THE PLANNER-LOG FRESHNESS LEG — the evidence leg the in-process liveness triple cannot be.

    Measured (RUFU-1154, 2026-12-03): a planner mid-session with 890 agent-log lines and a last work row
    14 seconds old sat on a claim whose last renewal write was 2h07m earlier, because no renewal write ever
    landed after install (the measured host condition — engine event-loop starvation — is owned by RUFU-1099/
    RUFU-1324). The sweep's verdict for that row shape (no branch named, no lane leg, no terminal gate
    verdict) is `retire` via `lane-leg-clean`, a verdict that cannot distinguish "still working on the spec"
    from "never started", and the in-process liveness triple is provably blind to a worktree-less planner
    (FN-299/RUFU-470: the planner registers no active path and no executing lock). The sweep is the only layer
    that outlives the planner's process, so the sweep is the layer that owns this protection: before deciding
    anything about a planning-lane claim, read the ONE durable fact that survived the incident — the card's
    triage-lane agent-log.

    Placement is the contract: AFTER the cheap guards (tombstone, pause, in-process liveness, durable re-read,
    standing fence) and BEFORE `gatherClaimEvidence`, so a withheld candidate consumes zero git probes and
    zero proof budget beyond being counted `processed` (RUFU-1298/RUFU-1344 accounting). `state=running` is
    never liveness: the answer is an evidence-based timestamp. A silent log past the shared floor falls through
    UNCHANGED, so the dead-holder reclaim (RUFU-1222's population) does not regress — the leg protects liveness,
    it never grants immunity.
    */
    if (isPlanningLaneClaimOwner(claim.leaseOwner)) {
      const freshnessAnswer = deps.plannerLogFreshness
        ? await deps.plannerLogFreshness(task.id).catch(() => undefined)
        : undefined;
      const legVerdict = decidePlannerLogLeg(
        freshnessAnswer,
        nowMs,
        deps.plannerLogSilenceFloorMs ?? PLANNER_LOG_SILENCE_FLOOR_MS,
      );
      if (legVerdict === "fresh") {
        // The planner is producing work right now. Withhold: no probe, no write, no fence, no notice.
        outcomes.push("live-planner-log");
        continue;
      }
      if (legVerdict === "unprovable") {
        // A closed claim is never made on unprovable evidence; withholding costs waits, retiring costs work.
        outcomes.push("candidate-gate");
        deps.log?.warn?.(
          `${EXPIRED_CLAIM_SWEEP_NAME}: ${task.id} claim ${claim.id} planner-log unprovable - withheld,`
          + " nothing written (unprovable is never a closed claim)",
        );
        continue;
      }
      // "silent": the existing evidence/verdict flow runs unchanged below.
    }

    const evidence = await (deps.raceCandidateProof ?? raceWithinCandidateBound(candidateBoundMs))(
      gatherClaimEvidence({ task, claim, inspectLeg, probe }),
    ).then((raced) => {
      if (raced.settled) return raced.value;
      /*
      The abandoned proof is caught, not awaited. Its later rejection would otherwise land as an unhandled
      rejection long after this pass reported the candidate — a slow probe that eventually throws must not
      become a crash in a pass that already moved on.
      */
      outcomes.push("candidate-unpaid");
      deps.log?.warn?.(
        `${EXPIRED_CLAIM_SWEEP_NAME}: ${task.id} claim ${claim.id} proof did not settle within `
        + `${candidateBoundMs}ms — left for the next pass, nothing written.`,
      );
      return null;
    });
    if (evidence === null) continue;
    const verdict = decideClaimVerdict(evidence);

    if (verdict.action === "park") {
      const parked = await parkUnprovableClaim({ deps, task, claim, now, nowMs });
      outcomes.push(parked);
      if (parked === "parked") {
        deps.log?.warn?.(
          `${EXPIRED_CLAIM_SWEEP_NAME}: ${task.id} claim ${claim.id} (${claim.leaseOwner ?? "no owner"}, ${liveness}) `
          + "could not be resolved from any proof; parked for an operator",
        );
      }
      /*
      FNXC:WorkItemClaimProofBudget 2026-11-30-23:38 (RUFU-1256):
      A FIRST park is decision-bearing and always reports. A re-encounter with a fence that already stands is not
      a new decision, so its row is windowed (the RUFU-393 shape). With the pre-proof fenced answer above, this
      `already-parked` leg is defense-in-depth over the same task object rather than the normal path; it stays so
      that no future reordering can put a per-pass row behind a standing fence.
      */
      if (parked !== "already-parked" || shouldReassertAlreadyParked(claim.id, nowMs, deps.alreadyParkedMemo)) {
        await emitClaimAudit(deps, task.id, claim, liveness, verdict.proof, parked, nowMs);
      }
      continue;
    }

    if (typeof deps.store.retireLapsedWorkItemClaim !== "function") {
      outcomes.push("candidate-gate");
      continue;
    }

    const lastError = workItemClaimRetirementError(verdict.proof);
    let retired: WorkflowWorkItem | null = null;
    try {
      retired = await deps.store.retireLapsedWorkItemClaim({
        itemId: claim.id,
        expectedLeaseOwner: claim.leaseOwner,
        expectedLeaseExpiresAt: claim.leaseExpiresAt,
        lastError,
        at: now,
      });
    } catch (error) {
      deps.log?.warn?.(
        `${EXPIRED_CLAIM_SWEEP_NAME}: retiring claim ${claim.id} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      outcomes.push("measurement-failed");
      continue;
    }

    if (!retired) {
      // The CAS lost: somebody renewed, retook, or dispositioned the row between read and write. That is
      // an answer, and the honest one — this pass did not resolve the claim and must not retry harder.
      outcomes.push("already-settled");
      await emitClaimAudit(deps, task.id, claim, liveness, verdict.proof, "already-settled", nowMs);
      continue;
    }

    const outcome: ClaimResolutionOutcome = verdict.proof === "unmerged-branch-work"
      ? "retired-requeued"
      : "retired-clean";
    outcomes.push(outcome);
    /*
    The card's own History line, because a claim that stops asserting liveness changes what the board
    shows and the operator reading the card must be able to see WHY, with the deciding proof named. No
    column is touched: retiring the claim is what makes the owning lane's due-gated releaser reach the
    row (`execution-rearm`, `merge-rearm`, the review re-seed seams each refuse a `running` row and
    consume a `failed` one), so the hand-off happens without this sweep inventing lane state.
    */
    await deps.store.logEntry(
      task.id,
      `${EXPIRED_CLAIM_SWEEP_NAME}: retired an un-renewed claim (${claim.leaseOwner ?? "no owner"}, ${liveness}) `
      + `at node '${claim.nodeId}' — proof: ${verdict.proof}`,
      verdict.proof === "unmerged-branch-work"
        ? "Unmerged commits exist on the card's branch, so the claim was left by a dead holder with work "
          + "outstanding. Retiring it writes `failed`, which is the state the owning lane's releaser consumes "
          + "(`execution-rearm` RUFU-308, `merge-rearm` RUFU-834, the review re-seed seams each refuse a "
          + "`running` row and pick up a `failed` one); this sweep dispatches nothing itself."
        : "No unmerged commits, no pending verdict, and nothing at the recorded leg, so the claim asserted liveness for work that no longer exists.",
    ).catch(() => undefined);
    await emitClaimAudit(deps, task.id, claim, liveness, verdict.proof, outcome, nowMs);
  }

  const resolved = outcomes.filter((o) => o === "retired-clean" || o === "retired-requeued" || o === "retired-tombstone").length;
  const parked = outcomes.filter((o) => o === "parked").length;
  const tombstoned = outcomes.filter((o) => o === "retired-tombstone").length;
  // Candidates the window never reached — budget, or the pass stopping on its own scan bound.
  const deferred = Math.max(0, claims.length - processed);
  /*
  FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): the drain is monotone. A pass that stopped on its own
  bound advances the rotation past the WINDOW it could not pay for, not merely past what it examined. Advancing
  only by `processed` left the same slow candidate at the head of every subsequent window — a permanent dam —
  which is how a 29-card backlog produced `deferred` forever for cards ranked behind it. The skipped candidates
  return after one wrap; the dammed ones never did.
  */
  const drainAdvance = stoppedAtScanBound ? window.length : processed;
  const nextScanOffset = claims.length > 0 ? (rotation + drainAdvance) % claims.length : 0;
  const unpaid = outcomes.filter((o) => o === "candidate-unpaid").length;
  if (resolved > 0 || parked > 0 || stoppedAtScanBound || unpaid > 0) {
    deps.log?.info?.(
      `${EXPIRED_CLAIM_SWEEP_NAME}: ${claims.length} candidate(s), ${resolved} retired with proof`
      + ` (${tombstoned} of them for an absent card), ${parked} parked for an operator, `
      + `${unpaid} abandoned past the ${candidateBoundMs}ms per-candidate bound, `
      + `${deferred} deferred past the per-pass proof budget`
      + (stoppedAtScanBound
        ? ` (the pass stopped on its own ${scanBoundMs}ms scan bound, priced from the pass start it was given`
          + ` — ${examinedClaimIds.length} entered: ${examinedClaimIds.join(", ")})`
        : "")
      + `, scan-offset=${rotation}->${nextScanOffset}`,
    );
  }
  return {
    candidates: claims.length,
    resolved,
    parked,
    deferred,
    outcomes,
    examinedClaimIds,
    nextScanOffset,
    ...(stoppedAtScanBound ? { stoppedAtScanBound: true } : {}),
  };
}

/*
FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): production's race, kept as a small standalone helper so
the sweep's loop reads as a decision and the test injects its own verdict instead of a timer. `unref()` so a
bound timer can never hold the process open, and the cleared handle so a settled proof leaves nothing behind.
*/
function raceWithinCandidateBound(
  boundMs: number,
): <T>(proof: Promise<T>) => Promise<{ settled: true; value: T } | { settled: false }> {
  return async <T>(proof: Promise<T>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guarded = proof.catch(() => undefined as T | undefined);
    try {
      return await Promise.race([
        guarded.then((value) => ({ settled: true as const, value: value as T })),
        new Promise<{ settled: false }>((resolve) => {
          timer = setTimeout(() => resolve({ settled: false }), boundMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

/*
The candidate scan and this line read the same row; the row can move between them only through a real
holder or another lane, so a re-read is not defensive ceremony — it is what keeps a sweep whose own pass
takes milliseconds from acting on a claim that was renewed while it was gathering git facts.
*/
async function rereadClaimState(
  deps: ReconcileExpiredClaimsDeps,
  claim: WorkflowWorkItem,
): Promise<string | null> {
  if (typeof deps.store.getWorkflowWorkItem !== "function") return null;
  const still = await deps.store.getWorkflowWorkItem(claim.id).catch(() => null);
  if (still) return still.state;
  /*
  The row left the ledger (deleted with its card) or left this project's scope. The caller falls back to
  the state it already read, which is safe ONLY because every write this pass makes is the compare-and-set
  on the exact lease it verified: against a vanished row that UPDATE matches nothing, the retirement
  answers `null`, and the outcome is `already-settled`. Inventing a state here would instead let the sweep
  narrate a disposition it never performed.
  */
  return null;
}

interface GatherClaimEvidenceArgs {
  task: Task;
  claim: WorkflowWorkItem;
  inspectLeg: (path: string) => Promise<LaneLegLocalState>;
  probe: (branchRef: string) => Promise<number | null>;
}

async function gatherClaimEvidence(args: GatherClaimEvidenceArgs): Promise<ClaimEvidence> {
  const { task, claim, inspectLeg, probe } = args;

  /* `workflowStepResults` is an ARRAY keyed by `workflowStepId`, not a record, so the claimed node's
  verdict is found by identity rather than by index. */
  const stepResult: WorkflowStepResult | undefined = (task.workflowStepResults ?? []).find(
    (result) => result.workflowStepId === claim.nodeId,
  );
  const gateVerdictTerminal = stepResult ? isTerminalStepResult(stepResult) : null;

  /*
  A workspace card's legs are per-repository and each needs its own ownership proof (`assessLaneLegs`);
  reading `task.worktree` for one would describe the wrong repository, which is the RUFU-425 false green.
  Until this sweep speaks the workspace vocabulary, a workspace claim reports no leg and no branch proof
  and therefore parks. A park is an honest `not provable`, never a close.
  */
  const isWorkspace = task.workspaceWorktrees && Object.keys(task.workspaceWorktrees).length > 0;
  const legPath = isWorkspace ? undefined : task.worktree;
  const branchRef = isWorkspace ? undefined : task.branch;

  let legState: LaneLegLocalState | null = null;
  if (legPath) {
    try {
      legState = await inspectLeg(legPath);
    } catch {
      legState = "unmeasurable";
    }
  }

  let unmergedCommitCount: number | null = null;
  /*
  The branch probe runs ONLY where a leg read established that the checkout is this card's own, or where
  the leg is provably gone (`missing-directory`) and the branch ref in the main checkout is the designed
  refs-only proof mode. A git fact taken at `borrowed-toplevel`/`empty-directory` belongs to the enclosing
  repository and would answer a question nobody asked.
  */
  const probeAllowed = branchRef && (legState === "own-checkout" || legState === "missing-directory" || legState === null);
  if (probeAllowed && branchRef) {
    try {
      unmergedCommitCount = await probe(branchRef);
    } catch {
      unmergedCommitCount = null;
    }
  }

  return { gateVerdictTerminal, legState, unmergedCommitCount, branchNamed: Boolean(branchRef) };
}

interface ParkArgs {
  deps: ReconcileExpiredClaimsDeps;
  task: Task;
  claim: WorkflowWorkItem;
  now: string;
  nowMs: number;
}

async function parkUnprovableClaim(args: ParkArgs): Promise<ClaimResolutionOutcome> {
  const { deps, task, claim, now, nowMs } = args;
  if (task.externalBlock?.code === WORK_ITEM_CLAIM_PROOF_UNAVAILABLE) {
    // A fence with this exact name already stands. Refreshing `blockedAt` would bump the shared row clock
    // for no new information; the notice below keeps re-asserting on its own window.
    return "already-parked";
  }
  const message =
    `Claim '${claim.id}' at node '${claim.nodeId}' asserted liveness with `
    + `${claim.leaseExpiresAt ? `a lease that expired ${claim.leaseExpiresAt}` : "no lease expiry at all"}`
    + ` and no proof of what it left behind: no leg read, no branch-delivery proof, no recorded verdict. `
    + "Nothing was closed and nothing was re-dispatched - an operator must decide. Retry re-admits the card.";
  const patch = buildTaskExternalBlockPatch({
    // `host-environment` + `session-failure`: the honest origin here is that a process died and the
    // evidence it owned cannot be reconstructed. A new origin value would widen a union the dashboard
    // renders; the discriminating fact lives in `code`, which is what every query filters on.
    origin: "host-environment",
    code: WORK_ITEM_CLAIM_PROOF_UNAVAILABLE,
    message,
    source: "session-failure",
    blockedAt: now,
    resume: {
      column: task.column,
      ...(claim.nodeId ? { nodeId: claim.nodeId } : {}),
      currentStep: task.currentStep ?? 0,
      ...(task.worktree ? { worktree: task.worktree } : {}),
      ...(task.branch ? { branch: task.branch } : {}),
    },
  });
  try {
    await deps.store.updateTask(task.id, patch);
  } catch {
    return "measurement-failed";
  }
  await deps.store.logEntry(
    task.id,
    `Claim reconciliation parked this card: no proof existed of what the un-renewed claim left behind (${WORK_ITEM_CLAIM_PROOF_UNAVAILABLE})`,
    message,
  ).catch(() => undefined);
  await notifyOperatorUnprovableClaim({ deps, task, claim, nowMs });
  return "parked";
}

interface NotifyArgs {
  deps: ReconcileExpiredClaimsDeps;
  task: Task;
  claim: WorkflowWorkItem;
  nowMs: number;
}

async function notifyOperatorUnprovableClaim(args: NotifyArgs): Promise<void> {
  const { deps, task, claim, nowMs } = args;
  await deliverMailboxMessageOnce(
    deps.messageStore ?? undefined,
    {
      fromId: "system",
      fromType: "system",
      toId: DASHBOARD_USER_ID,
      toType: "user",
      type: "system",
      content:
        `Card ${task.id} holds a workflow claim nobody is renewing and nothing proves what it left behind: `
        + `claim '${claim.id}' at node '${claim.nodeId}', owner ${claim.leaseOwner ?? "unnamed"}, `
        + `lease ${claim.leaseExpiresAt ?? "never issued"}. `
        + "It was parked rather than closed or re-dispatched because no proof ran - Retry re-admits it.",
      metadata: {
        kind: "work-item-claim-proof-unavailable",
        taskId: task.id,
        workItemId: claim.id,
        nodeId: claim.nodeId,
        column: task.column,
      },
    },
    `system:${EXPIRED_CLAIM_SWEEP_NAME}:${task.id}:${claim.nodeId}:${noticeBucket(nowMs)}`,
  );
}

async function emitClaimAudit(
  deps: ReconcileExpiredClaimsDeps,
  taskId: string,
  claim: WorkflowWorkItem,
  liveness: WorkItemClaimLiveness,
  proof: ClaimVerdictProof,
  outcome: ClaimResolutionOutcome,
  nowMs: number,
): Promise<void> {
  const expiryMs = Date.parse(claim.leaseExpiresAt ?? "");
  await emitBoundedRunAudit(deps.store, {
    taskId,
    agentId: "self-healing",
    runId: generateSyntheticRunId(EXPIRED_CLAIM_SWEEP_NAME, taskId),
    domain: "database",
    mutationType: "task:work-item-claim-reconciled",
    target: claim.id,
    // ids / counts / fixed enums only: the refusal sentence lives on the card and the Mailbox notice,
    // never here. `leaseExpiresAt` is a measurement the verdict rests on, so it rides as an age, not as
    // a timestamp an operator would have to interpret beside a moving clock.
    metadata: {
      taskId,
      workItemId: claim.id,
      nodeId: claim.nodeId,
      leaseOutcome: claim.leaseExpiresAt ? liveness : "unattributed",
      leaseStalenessMs: Number.isFinite(expiryMs) ? Math.max(0, nowMs - expiryMs) : null,
      proof,
      outcome,
      source: "self-healing",
    },
  }).catch(() => undefined);
}
